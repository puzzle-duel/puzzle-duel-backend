import assert from 'node:assert/strict';
import {test} from 'node:test';
import type pg from 'pg';
import { StagingVerificationApiAuthority } from '../../../src/tournament/verification/staging-verification-api.mts';
import { PostgresTrustedUnitOfWork } from '../../../src/tournament/adjudication/postgres-uow.mts';

test('runtime API capability refuses production, schema drift, legacy rows and another pool', async()=>{
  const env = Object.fromEntries(Object.entries(process.env));
  function restore(){
    for(const k of ['NODE_ENV','PZD_RUNTIME_PROFILE','PZD_STAGING_TOURNAMENT_ENABLED','PZD_PLAYER_PROGRESSION_ENABLED','PZD_RANKED_HTTP_ENABLED']) {
      if(env[k]===undefined)delete process.env[k];
      else process.env[k]=env[k];
    }
  }
  let queries=0;
  let ready=true;
  let legacy=false;
  const pool = {async query(sql:string) {
    queries++;
    if(sql.includes('AS ready'))return {rows:[{ready}]};
    if(sql.includes("verification_protocol <> 'deferred_v1'"))return {rows:legacy?[{}]:[]};
    if(sql.includes('player_id::text<>subject'))return {rows:[]};
    throw new Error('unexpected mock query');
  }} as unknown as pg.Pool;
  try{
    process.env.NODE_ENV='production';
    await assert.rejects(StagingVerificationApiAuthority.authorize(pool),/STAGING_PROFILE_REQUIRED/);
    assert.equal(queries,0);
    process.env.NODE_ENV='test';
    process.env.PZD_RUNTIME_PROFILE='staging';
    process.env.PZD_STAGING_TOURNAMENT_ENABLED='true';
    process.env.PZD_PLAYER_PROGRESSION_ENABLED='true';
    process.env.PZD_RANKED_HTTP_ENABLED='false';
    ready=false;
    await assert.rejects(StagingVerificationApiAuthority.authorize(pool),/SCHEMA_OR_ROLE_NOT_READY/);
    ready=true;
    legacy=true;
    await assert.rejects(StagingVerificationApiAuthority.authorize(pool),/CLEAN_STAGING_REQUIRED/);
    legacy=false;
    const capability=await StagingVerificationApiAuthority.authorize(pool);
    assert.doesNotThrow(()=>capability.assertFor(pool));
    assert.throws(()=>capability.assertFor({} as pg.Pool),/API_AUTHORITY_REQUIRED/);
    const uow=new PostgresTrustedUnitOfWork(pool,capability);
    assert.throws(()=>uow.setTestOnlyDeferredVerificationCandidate(true),/VERIFICATION_TEST_ONLY_REQUIRED/);
    process.env.NODE_ENV='production';
    assert.throws(()=>capability.assertFor(pool),/STAGING_PROFILE_REQUIRED/);
  }finally{restore();}
});
