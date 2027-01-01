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
  const pool=new pg.Pool({connectionString:raw,max:2,connectionTimeoutMillis:3000,
    statement_timeout:60000,lock_timeout:10000});
  try{
    const database=await pool.query('SELECT current_database() AS name, current_setting(\'server_version_num\')::int AS version');
    assert.equal(database.rows[0].name,url.pathname.slice(1));
    assert.ok(database.rows[0].version>=180000&&database.rows[0].version<190000);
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
    const cpu=process.cpuUsage(),started=performance.now();
    const port=createCommittedWorkerPortCandidate(pool,publisher,(event,_cpuMs,elapsedMs)=>{
      if(event==='job_finished'){jobs++;maxJobMs=Math.max(maxJobMs,elapsedMs);}
      else{errors++;stop.abort();}
    });
    await runVerificationWorker({
      ...port,claim:async()=>{
        const lease=await port.claim();
        if(!lease)stop.abort();
        return lease;
      },
      verifyAndFinalize:async lease=>{
        const perf=createRequestPerformance();
        await withRequestPerformance(perf,()=>port.verifyAndFinalize(lease));
        assert.equal(finishRequestPerformance(perf).publication_proof?.count,1);
        proofs++;
      },
    },{signal:stop.signal,cpuFraction:0.25,pollMs:100});
    const usage=process.cpuUsage(cpu);
    console.log('PZD79_WORKER_SUMMARY '+JSON.stringify({jobs,proofs,errors,quotaCores:quota,
      cpuMs:(usage.user+usage.system)/1000,elapsedMs:performance.now()-started,maxJobMs}));
    assert.equal(errors,0);
    assert.equal(jobs,proofs);
  }finally{await pool.end();}
}
main().catch(()=>{console.error('PZD79_ISOLATED_WORKER_FAILED');process.exitCode=1;});
