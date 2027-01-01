/** Dedicated staging-only Node verification process. No HTTP listener,
 * migrations, operator provisioning, or unbounded work. */
import pg from 'pg';
import { pathToFileURL } from 'node:url';
import { F2BPublicationService } from '../tournament/results/f2b-publication.mts';
import { CertifiedResultAuthorityCandidate } from '../tournament/results/verified-evidence-certificate.mts';
import { loadUatManifest } from '../tournament/uat/uat-manifest.mts';
import { createCommittedWorkerPortCandidate } from '../tournament/verification/committed-worker-candidate.mts';
import { drainCertifiedBadgeProjectionCandidate } from '../tournament/verification/certified-badge-recovery-candidate.mts';
import { runVerificationWorker } from '../tournament/verification/worker-loop.mts';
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
  try{
    const runtime=await StagingVerificationWorkerAuthority.authorize(pool);
    const publisher=new F2BPublicationService(pool,{
      provenanceKey,manifests:loadUatManifest(),enableUtcDailyManifests:true,
      stagingVerification:{authority:runtime,rotation:keys},
    });
    // Immutable per-publication key identity, not the currently active key.
    const resultAuthority=new CertifiedResultAuthorityCandidate(provenanceKey,keys,activeKeyId,true);
    let nextBadgeAt=0,nextQueueMetricAt=0;
    const port=createCommittedWorkerPortCandidate(pool,publisher,(event,cpuMs,elapsedMs)=>{
      log(event,{cpuMs:Math.round(cpuMs),elapsedMs:Math.round(elapsedMs)});
    });
    log('worker_ready',{quotaCores});
    await runVerificationWorker({
      ...port,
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
        if(now>=nextQueueMetricAt){
          nextQueueMetricAt=now+60_000;
          try{
          const q=await pool.query<{sample_count:number;oldest_ms:string}>(
            `SELECT count(*)::int AS sample_count,
                coalesce(floor(extract(epoch FROM(clock_timestamp()-min(enqueued_at)))*1000),0)::bigint::text AS oldest_ms
             FROM (SELECT enqueued_at FROM public.tournament_verification_job
               WHERE state IN ('pending','running') ORDER BY enqueued_at,series_id LIMIT 1001) bounded`);
          const row=q.rows[0];
          if(row)log('queue_age',{openSampleCount:row.sample_count,atLeast:row.sample_count===1001,
            oldestMs:Math.max(0,Number(row.oldest_ms))});
          }catch{log('queue_metric_unavailable');}
        }
        return port.claim();
      },
    },{signal,cpuFraction:quotaCores,pollMs:2_000});
    log('worker_stopped');
  }finally{await pool.end();}
}

if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href){
  const stop=new AbortController();
  process.once('SIGTERM',()=>stop.abort());
  process.once('SIGINT',()=>stop.abort());
  startStagingVerificationWorker(stop.signal).catch(error=>{
    // Never emit untrusted exception text, DB URL, key paths or evidence.
    const allowed=new Set(['VERIFICATION_STAGING_PROFILE_REQUIRED','VERIFICATION_CPU_QUOTA_REQUIRED',
      'VERIFICATION_DATABASE_CONFIG_INVALID','VERIFICATION_KEY_FILE_INVALID','VERIFICATION_WORKER_SCHEMA_OR_ROLE_NOT_READY',
      'VERIFICATION_RUNTIME_AUTHORITY_REQUIRED','F2B_PROVENANCE_KEY_UNCONFIGURED']);
    const category=error instanceof Error&&allowed.has(error.message)?error.message:'UNCLASSIFIED';
    log('worker_start_or_runtime_failed',{category});process.exitCode=1;
  });
}
