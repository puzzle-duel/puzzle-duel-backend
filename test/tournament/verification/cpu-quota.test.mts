import assert from 'node:assert/strict';
import { test } from 'node:test';
import { assertVerificationCpuQuota } from '../../../src/tournament/verification/cpu-quota.mts';
test('worker requires effective finite cgroup bandwidth <=25% of one core',()=>{
  assert.equal(assertVerificationCpuQuota('25000 100000\n'),0.25);
  assert.equal(assertVerificationCpuQuota('10000 100000'),0.1);
  for(const unsafe of ['max 100000','25001 100000','100000 100000','0 100000','25000 0',
    'garbage','25000 100000 extra','99999999999999999 100000','']){
    assert.throws(()=>assertVerificationCpuQuota(unsafe),/VERIFICATION_CPU_QUOTA/);
  }
});
