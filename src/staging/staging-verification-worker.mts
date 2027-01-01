/** Dedicated staging-only Node verification process. No HTTP listener,
 * migrations, operator provisioning, or unbounded work. */
import pg from 'pg';
import {claimWomboProof,retryWomboProof,verifyWomboProofLease,type WomboProofLease} from '../wombo/wombo-proof-worker.mts';
import type {VerificationLease} from '../tournament/verification/verification-queue.mts';
import { pathToFileURL } from 'node:url';
import { F2BPublicationService } from '../tournament/results/f2b-publication.mts';
import { CertifiedResultAuthorityCandidate } from '../tournament/results/verified-evidence-certificate.mts';
import { loadUatManifest } from '../tournament/uat/uat-manifest.mts';
import { createCommittedWorkerPortCandidate } from '../tournament/verification/committed-worker-candidate.mts';
import { drainCertifiedBadgeProjectionCandidate } from '../tournament/verification/certified-badge-recovery-candidate.mts';
import { runVerificationWorker } from '../tournament/verification/worker-loop.mts';
import { StagingPerformanceMonitor } from '../diagnostics/staging-performance-monitor.mts';
import { StagingVerificationWorkerAuthority } from '../tournament/verification/staging-verification-authority.mts';
import { assertStagingVerificationProfile,parseVerificationWorkerDatabaseUrl,
  readVerificationCpuQuota,readVerificationKeyConfig } from '../tournament/verification/staging-verification-config.mts';

const log=(event:string,metrics:Record<string,string|number|boolean>={})=>{
  console.log(JSON.stringify({timestamp:new Date().toISOString(),component:'pzd_verification_worker',event,...metrics}));
};

export async function startStagingVerificationWorker(signal:AbortSignal):Promise<void>{
  assertStagingVerificationProfile();
  const quotaCores=readVerificationCpuQuota();
  const databaseUrl=parseVerificationWorkerDatabaseUrl(process.env.PZD_VERIFICATION_DATABASE_URL);
  const provenanceKey=process.env.PZD_F2B_PROVENANCE_KEY??'';
  const {keys,activeKeyId}=readVerificationKeyConfig(process.env.PZD_VERIFICATION_KEY_CONFIG_FILE,provenanceKey);
  const pool=new pg.Pool({connectionString:databaseUrl,max:2,connectionTimeoutMillis:3000,
    statement_timeout:60_000,lock_timeout:10_000,options:'-c role=pzd_verification_worker -c search_path=pg_catalog,public'});
  pool.on('error',()=>log('db_connection_failed'));
  const monitor=new StagingPerformanceMonitor('worker',undefined,undefined,quotaCores);
  try{
    const runtime=await StagingVerificationWorkerAuthority.authorize(pool);
    const publisher=new F2BPublicationService(pool,{
      provenanceKey,manifests:loadUatManifest(),enableUtcDailyManifests:true,
      stagingVerification:{authority:runtime,rotation:keys},
    });
    // Immutable per-publication key identity, not the currently active key.
    const resultAuthority=new CertifiedResultAuthorityCandidate(provenanceKey,keys,activeKeyId,true);
    let nextBadgeAt=0,nextQueueMetricAt=0,nextCleanupAt=0;
    const port=createCommittedWorkerPortCandidate(pool,publisher,(event,cpuMs,elapsedMs)=>{
      log(event,{cpuMs:Math.round(cpuMs),elapsedMs:Math.round(elapsedMs)});
      monitor.recordWorker(event,cpuMs,elapsedMs);
    });
    const womboSchema=await pool.query<{ready:boolean}>(`SELECT
      has_table_privilege(current_user,'public.wombo_proof_chunk','SELECT')
      AND NOT has_any_column_privilege(current_user,'public.wombo_proof_chunk','INSERT,UPDATE')
      AND has_column_privilege(current_user,'public.wombo_verification_job','state','UPDATE')
      AND NOT has_any_column_privilege(current_user,'public.wombo_verification_job','INSERT')
      AND has_table_privilege(current_user,'public.player_progression_award','INSERT')
      AND has_table_privilege(current_user,'public.wombo_completion','INSERT')
      AND has_table_privilege(current_user,'public.wombo_queue_capacity_shard','SELECT')
      AND NOT has_table_privilege(current_user,'public.wombo_queue_capacity_shard','INSERT,UPDATE,DELETE,TRUNCATE')
      AND NOT has_table_privilege(current_user,'public.wombo_proof_chunk','DELETE,TRUNCATE')
      AND has_function_privilege(current_user,'public.pzd_wombo_expire_partial_slice()','EXECUTE')
      AND NOT has_function_privilege(current_user,'public.pzd_wombo_admit_capacity(text,text,integer,integer)','EXECUTE') AS ready`);
    if(womboSchema.rows[0]?.ready!==true)throw new Error('WOMBO_WORKER_SCHEMA_REQUIRED');
    type Work=Readonly<{kind:'ranked';lease:VerificationLease}>|Readonly<{kind:'wombo';lease:WomboProofLease}>;
    let preferWombo=false;
    log('worker_ready',{quotaCores});
    monitor.start();
    await runVerificationWorker<Work>({
      report:port.report,
      verifyAndFinalize:work=>work.kind==='ranked'?port.verifyAndFinalize(work.lease):verifyWomboProofLease(pool,work.lease),
      retry:work=>work.kind==='ranked'?port.retry(work.lease):retryWomboProof(pool,work.lease),
      claim:async()=>{
        // Bounded badge work and queue inspection share the same process and
        // OS quota as replay; no separate unbounded scheduler.
        const now=Date.now();
        if(now>=nextBadgeAt){
          nextBadgeAt=now+15_000;
          try{
            const outcome=await drainCertifiedBadgeProjectionCandidate(pool,resultAuthority);
            if(outcome!=='idle')log('badge_projection',{outcome});
            if(outcome==='projected')nextBadgeAt=now;
          }catch{log('badge_recovery_unavailable');}
        }
        if(now>=nextCleanupAt){
          nextCleanupAt=now+10_000;
          try{
            const c=await pool.query<{removed:number}>('SELECT public.pzd_wombo_expire_partial_slice() AS removed');
            const removed=c.rows[0]?.removed??0;
            if(removed>0)log('wombo_expired_partial_cleanup',{removed});
          }catch{log('wombo_partial_cleanup_unavailable');}
        }
        if(now>=nextQueueMetricAt){
          nextQueueMetricAt=now+60_000;
          try{
          const q=await pool.query<{pending_jobs:string;oldest_ms:string}>(`SELECT sum(pending_jobs)::text AS pending_jobs,
            coalesce((SELECT greatest(0,floor(extract(epoch FROM(clock_timestamp()-enqueued_at)))*1000)::bigint::text
              FROM public.tournament_verification_job WHERE state IN('pending','running') ORDER BY enqueued_at,series_id LIMIT 1),'0') AS oldest_ms
            FROM public.ranked_queue_capacity_shard`);
          const row=q.rows[0];if(row){
            log('queue_age',{openJobs:Number(row.pending_jobs),oldestMs:Number(row.oldest_ms)});
            monitor.recordQueue('ranked',Number(row.pending_jobs),Number(row.oldest_ms));
          }
          const w=await pool.query<{open_uploads:string;pending_jobs:string;oldest_ms:string}>(`SELECT sum(open_uploads)::text AS open_uploads,
            sum(pending_jobs)::text AS pending_jobs,
            coalesce((SELECT greatest(0,floor(extract(epoch FROM(clock_timestamp()-enqueued_at)))*1000)::bigint::text
              FROM public.wombo_verification_job WHERE state IN('pending','running') ORDER BY enqueued_at,completion_id LIMIT 1),'0') AS oldest_ms
            FROM public.wombo_queue_capacity_shard`);
          const wr=w.rows[0];if(wr){
            log('wombo_queue_age',{openUploads:Number(wr.open_uploads),pendingJobs:Number(wr.pending_jobs),oldestMs:Number(wr.oldest_ms)});
            monitor.recordQueue('wombo',Number(wr.pending_jobs),Number(wr.oldest_ms),Number(wr.open_uploads));
          }
          }catch{monitor.invalidateQueues();log('queue_metric_unavailable');}
        }
        // Alternating preference prevents long Wombo chains from starving
        // ranked rewards and vice versa. Both use the SAME CPU budget.
        preferWombo=!preferWombo;
        if(preferWombo){
          const w=await claimWomboProof(pool);
          if(w)return {kind:'wombo',lease:w};
          const r=await port.claim();
          return r?{kind:'ranked',lease:r}:null;
        }
        const r=await port.claim();
        if(r)return {kind:'ranked',lease:r};
        const w=await claimWomboProof(pool);
        return w?{kind:'wombo',lease:w}:null;
      },
    },{signal,cpuFraction:quotaCores,pollMs:2_000});
    log('worker_stopped');
  }finally{await monitor.stop();await pool.end();}
}

if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href){
  const stop=new AbortController();
  process.once('SIGTERM',()=>stop.abort());
  process.once('SIGINT',()=>stop.abort());
  startStagingVerificationWorker(stop.signal).catch(error=>{
    // Never emit untrusted exception text, DB URL, key paths or evidence.
    const allowed=new Set(['VERIFICATION_STAGING_PROFILE_REQUIRED','VERIFICATION_CPU_QUOTA_REQUIRED',
      'VERIFICATION_DATABASE_CONFIG_INVALID','VERIFICATION_KEY_FILE_INVALID','VERIFICATION_WORKER_SCHEMA_OR_ROLE_NOT_READY',
      'VERIFICATION_RUNTIME_AUTHORITY_REQUIRED','F2B_PROVENANCE_KEY_UNCONFIGURED','WOMBO_WORKER_SCHEMA_REQUIRED']);
    const category=error instanceof Error&&allowed.has(error.message)?error.message:'UNCLASSIFIED';
    log('worker_start_or_runtime_failed',{category});process.exitCode=1;
  });
}
