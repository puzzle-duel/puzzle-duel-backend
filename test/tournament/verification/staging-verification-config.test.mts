import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtempSync,writeFileSync,symlinkSync,chmodSync,rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { assertStagingVerificationProfile,parseVerificationWorkerDatabaseUrl,
  readVerificationKeyConfig,verificationCgroupCpuMaxPath } from '../../../src/tournament/verification/staging-verification-config.mts';
const staging={PZD_RUNTIME_PROFILE:'staging',PZD_STAGING_TOURNAMENT_ENABLED:'true',
  PZD_PLAYER_PROGRESSION_ENABLED:'true',PZD_RANKED_HTTP_ENABLED:'false'};
test('verification runtime fails closed without staging and enabled rewards',()=>{
  assert.doesNotThrow(()=>assertStagingVerificationProfile(staging));
  for(const env of [{...staging,NODE_ENV:'production'},{...staging,PZD_RUNTIME_PROFILE:'production'},
    {...staging,PZD_PLAYER_PROGRESSION_ENABLED:'false'},{...staging,PZD_UAT_APPLY_MIGRATIONS:'1'},
    {...staging,PZD_RANKED_HTTP_ENABLED:'true'},{...staging,PZD_STAGING_TOURNAMENT_ENABLED:'false'}])
    assert.throws(()=>assertStagingVerificationProfile(env),/VERIFICATION_STAGING_PROFILE_REQUIRED/);
});
test('worker DSN is isolated local staging with separate login and no override options',()=>{
  const valid='postgresql://pzd_staging_verification:fixture-only@127.0.0.1:5432/pzd_staging';
  assert.equal(parseVerificationWorkerDatabaseUrl(valid),valid);
  for(const dsn of [undefined,valid.replace('pzd_staging_verification','pzd_staging_app'),
    valid.replace('127.0.0.1','db.example.invalid'),valid.replace('/pzd_staging','/pzd_production'),
    valid+'?options=-c%20role%3Dpzd_migration_owner',valid.replace('postgresql:','https:')])
    assert.throws(()=>parseVerificationWorkerDatabaseUrl(dsn),/VERIFICATION_DATABASE_CONFIG_INVALID/);
});
test('certificate config needs owned mode-0600 regular file and one active key',()=>{
  const dir=mkdtempSync(join(tmpdir(),'pzd79-worker-key-'));
  try{
    const path=join(dir,'keys.json'),link=join(dir,'link');
    const prior=[{id:'cert-v1',state:'retired',secretHex:'11'.repeat(32)},
      {id:'cert-v2',state:'active',secretHex:'22'.repeat(32)}];
    const key='fixture-only-provenance-key-32-bytes';
    writeFileSync(path,JSON.stringify(prior),{mode:0o600});
    assert.equal(readVerificationKeyConfig(path,key).activeKeyId,'cert-v2');
    symlinkSync(path,link);
    assert.throws(()=>readVerificationKeyConfig(link,key),/VERIFICATION_KEY_FILE_INVALID/);
    chmodSync(path,0o644);
    assert.throws(()=>readVerificationKeyConfig(path,key),/VERIFICATION_KEY_FILE_INVALID/);
    chmodSync(path,0o600);
    writeFileSync(path,JSON.stringify(prior.map(item=>({...item,state:'active'}))));
    assert.throws(()=>readVerificationKeyConfig(path,key),/VERIFICATION_KEY_FILE_INVALID/);
    writeFileSync(path,'{"not":"an array"}');
    assert.throws(()=>readVerificationKeyConfig(path,key),/VERIFICATION_KEY_FILE_INVALID/);
  }finally{rmSync(dir,{recursive:true,force:true});}
});
test('cpu quota is resolved from process v2 cgroup rather than host root',()=>{
  assert.equal(verificationCgroupCpuMaxPath('0::/'),'/sys/fs/cgroup/cpu.max');
  assert.equal(verificationCgroupCpuMaxPath('0::/user.slice/pzd-verification.service\n'),
    '/sys/fs/cgroup/user.slice/pzd-verification.service/cpu.max');
  for(const text of ['1:cpu:/worker','0::/../../etc','0::relative','0::/one\n0::/two'])
    assert.throws(()=>verificationCgroupCpuMaxPath(text),/VERIFICATION_CGROUP_REQUIRED/);
});
