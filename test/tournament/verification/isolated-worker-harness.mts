/** Standalone worker process used only against UUID-named disposable HTTP E2E
 * databases. Not a staging entrypoint. No credentials/evidence in output. */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import pg from 'pg';
import { performance } from 'node:perf_hooks';
import { F2BPublicationService } from '../../../src/tournament/results/f2b-publication.mts';
import { PinnedManifestRegistry,digestManifestPayload } from '../../../src/tournament/claims/pinned-manifest-registry.mts';
import { createCommittedWorkerPortCandidate } from '../../../src/tournament/verification/committed-worker-candidate.mts';
import { assertVerificationCpuQuota } from '../../../src/tournament/verification/cpu-quota.mts';
import { runVerificationWorker } from '../../../src/tournament/verification/worker-loop.mts';
import { createRequestPerformance,finishRequestPerformance,withRequestPerformance } from '../../../src/diagnostics/request-performance.mts';

async function main(){
  const quota=process.env.PZD_ASYNC_REQUIRE_CPU_QUOTA==='1'
    ?assertVerificationCpuQuota(readFileSync('/sys/fs/cgroup/cpu.max','utf8')):null;
  const raw=process.env.PZD_ASYNC_TEST_DB_URL;
  assert.ok(raw);
  const url=new URL(raw);
  assert.ok(['127.0.0.1','localhost'].includes(url.hostname));
  assert.match(url.pathname,/^\/pzd_celestial_http_[0-9a-f]{32}$/);
  assert.ok(!['staging','production'].includes(process.env.PZD_RUNTIME_PROFILE??''));
  const rawExpected=process.env.PZD_ASYNC_TEST_EXPECTED_ARRIVALS;
  const expected=rawExpected?Number(rawExpected):null;
  if(expected!==null)assert.ok(Number.isSafeInteger(expected)&&expected>0&&expected<=100);
  const pool=new pg.Pool({connectionString:raw,max:2,connectionTimeoutMillis:3000,
    ...(expected===null?{}:{application_name:'pzd79-paced-verification-test'}),
    statement_timeout:60000,lock_timeout:10000});
  try{
    const database=await pool.query('SELECT current_database() AS name, current_setting(\'server_version_num\')::int AS version');
    assert.equal(database.rows[0].name,url.pathname.slice(1));
    assert.ok(database.rows[0].version>=180000&&database.rows[0].version<190000);
    // The parent HTTP fixture must explicitly propagate the approved reward
    // configuration into the independent process. Never silently omit XP.
    assert.equal(process.env.PZD_PLAYER_PROGRESSION_ENABLED,'true','PZD79_TEST_WORKER_XP_CONFIG_REQUIRED');
    const fixture=JSON.parse(readFileSync(new URL('../../../docs/contracts/gameplay/v3/fixtures/V3-01-legal-placement.json',import.meta.url),'utf8'));
    const subgames=Array.from({length:6},(_,i)=>({ordinal:i+1,challengeId:'chal-'+(i+1),
      generatorVersion:'gen-001.v1-adapter-test',contentVersion:'f1-http',initialState:fixture.initialState}));
    const contentVersion='f1-http-manifest';
    const digest=digestManifestPayload(contentVersion,subgames);
    const publisher=new F2BPublicationService(pool,{
      provenanceKey:'test-only-celestial-http-publication-key',
      manifests:new PinnedManifestRegistry([{digest,contentVersion,subgames}],digest),
      enableUtcDailyManifests:true,testOnlyAtomicCertificateCandidate:true,
      testOnlyRotation:[{id:'cert-v1',state:'active',secretHex:'11'.repeat(32)}],
    });
    const stop=new AbortController();
    process.once('SIGTERM',()=>stop.abort());
    process.once('SIGINT',()=>stop.abort());
    let jobs=0,proofs=0,errors=0,maxJobMs=0;
    // Fixed-size windows: distinguish growth within one cohort from differences
    // in workload between cohorts, without logging players or replay payloads.
    type Sample = {cpuMs:number; elapsedMs:number};
    const first25:Sample[]=[],last25:Sample[]=[];
    const summarize=(samples:Sample[])=>({
      count:samples.length,
      cpuMs:samples.reduce((n,sample)=>n+sample.cpuMs,0),
      elapsedMs:samples.reduce((n,sample)=>n+sample.elapsedMs,0),
    });
    const cpu=process.cpuUsage(),started=performance.now();
    const port=createCommittedWorkerPortCandidate(pool,publisher,(event,_cpuMs,elapsedMs)=>{
      if(event==='job_finished'){jobs++;maxJobMs=Math.max(maxJobMs,elapsedMs);if(jobs===expected)stop.abort();}
      else{errors++;stop.abort();}
    });
    await runVerificationWorker({
      ...port,claim:async()=>{
        const lease=await port.claim();
        if(!lease&&expected===null)stop.abort();
        return lease;
      },
      verifyAndFinalize:async lease=>{
        const perf=createRequestPerformance();
        const jobCpu=process.cpuUsage(),jobStarted=performance.now();
        try {
          await withRequestPerformance(perf,()=>port.verifyAndFinalize(lease));
          if(finishRequestPerformance(perf).publication_proof?.count!==1)throw new Error('VERIFICATION_PROOF_COUNT_MISMATCH');
          proofs++;
          const delta=process.cpuUsage(jobCpu);
          const sample={cpuMs:(delta.user+delta.system)/1000,elapsedMs:performance.now()-jobStarted};
          if(first25.length<25)first25.push(sample);
          if(last25.length===25)last25.shift();
          last25.push(sample);
        } catch(error) {
          // Test-only allowlist: never print exception messages, identities,
          // SQL, URLs, transcripts, or secrets.
          const allowed=new Set(['VERIFICATION_LEASE_LOST','VERIFICATION_DEFERRED_EVIDENCE_INVALID',
            'VERIFICATION_DEFERRED_PUBLICATION_FAILED','VERIFICATION_PUBLICATION_ALREADY_EXISTS',
            'VERIFICATION_EVIDENCE_CHANGED','VERIFICATION_XP_INTENT_REQUIRED',
            'VERIFICATION_AWARD_INTENT_REQUIRED','VERIFICATION_RECORD_PROJECTION_REQUIRED','VERIFICATION_PROOF_COUNT_MISMATCH',
            'CERTIFICATE_PUBLICATION_TRANSACTION_REQUIRED','CERTIFICATE_PUBLICATION_MISMATCH',
            'CERTIFICATE_EVIDENCE_MISSING','CERTIFICATE_INSERT_FAILED','CERTIFICATE_SNAPSHOT_REQUIRED',
            'CERTIFICATE_CELESTIAL_UOW_REQUIRED']);
          const category=error instanceof Error&&allowed.has(error.message)?error.message:'UNCLASSIFIED';
          console.log('PZD79_TEST_WORKER_FAILURE '+JSON.stringify({category}));
          throw error;
        }
      },
    },{signal:stop.signal,cpuFraction:0.25,pollMs:100});
    const usage=process.cpuUsage(cpu);
    console.log('PZD79_WORKER_SUMMARY '+JSON.stringify({jobs,proofs,errors,quotaCores:quota,
      cpuMs:(usage.user+usage.system)/1000,elapsedMs:performance.now()-started,maxJobMs,first25:summarize(first25),last25:summarize(last25)}));
    assert.equal(errors,0);
    assert.equal(jobs,proofs);
    if(expected!==null)assert.equal(jobs,expected);
  }finally{await pool.end();}
}
main().catch(error=>{
  const category=error instanceof Error&&error.message==='PZD79_TEST_WORKER_XP_CONFIG_REQUIRED'
    ?'XP_CONFIG_REQUIRED':'WORKER_FAILED';
  console.error('PZD79_ISOLATED_WORKER_FAILED '+category);process.exitCode=1;
});

