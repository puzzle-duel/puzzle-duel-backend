import assert from 'node:assert/strict';
import { test } from 'node:test';
import { cpuCooldownMs } from '../../../src/tournament/verification/cpu-budget.mts';
import { retryDelayMs, type VerificationLease } from '../../../src/tournament/verification/verification-queue.mts';
import { runVerificationWorker, type VerificationWorkerPort } from '../../../src/tournament/verification/worker-loop.mts';

const lease: VerificationLease = {
  seriesId: '00000000-0000-0000-0000-000000000001',
  evidenceDigest: 'a'.repeat(64),
  finalAdmissionId:'receipt',
  leaseId:'00000000-0000-0000-0000-000000000002',
  attempts:1,
};

test('25% CPU pacing accounts for CPU already spent and natural wait', () => {
  assert.equal(cpuCooldownMs(100,100),300);
  assert.equal(cpuCooldownMs(100,250),150);
  assert.equal(cpuCooldownMs(100,500),0);
  assert.equal(cpuCooldownMs(100,100,1),0);
  for (const bad of [0,-1,1.1,NaN,Infinity]) assert.throws(() => cpuCooldownMs(1,1,bad));
  assert.throws(() => cpuCooldownMs(-1,1));
  assert.throws(() => cpuCooldownMs(1,NaN));
});
test('retry delay is bounded by attempt policy', () => {
  assert.deepEqual([1,2,3].map(retryDelayMs),[1000,2000,4000]);
  assert.throws(() => retryDelayMs(0));
  assert.throws(() => retryDelayMs(4));
});
test('one job at a time, finishes the admitted job on graceful abort', async () => {
  const abort = new AbortController();
  const events: string[] = [];
  let claims = 0;
  const port: VerificationWorkerPort = {
    async claim() { claims++; return lease; },
    async verifyAndFinalize(job) {
      assert.equal(job,lease);
      events.push('start');
      abort.abort();
      await Promise.resolve();
      events.push('committed');
    },
    async retry() { assert.fail('successful handler must not retry'); },
    report(event,cpu,elapsed) {
      assert.ok(cpu >= 0 && elapsed >= 0);
      events.push(event);
    },
  };
  await runVerificationWorker(port,{signal:abort.signal});
  assert.equal(claims,1);
  assert.deepEqual(events,['start','committed','job_finished']);
});
test('unknown failure retries, not a cheat/rejected result; retry outage safely stops', async () => {
  const abort = new AbortController();
  const events: string[] = [];
  const port: VerificationWorkerPort = {
    async claim() { return lease; },
    async verifyAndFinalize() { throw new Error('private payload must never be reported'); },
    async retry(job) { assert.equal(job,lease); events.push('retry'); abort.abort(); throw new Error('db outage'); },
    report(event) { events.push(event); },
  };
  await runVerificationWorker(port,{signal:abort.signal});
  assert.deepEqual(events,['retry','job_failed']);
});
test('claim outage reports only bounded category and stops on abort', async () => {
  const abort = new AbortController();
  const events: string[] = [];
  const port: VerificationWorkerPort = {
    async claim() { throw new Error('private database error'); },
    async verifyAndFinalize() { assert.fail('no lease'); },
    async retry() { assert.fail('no lease'); },
    report(event) { events.push(event); abort.abort(); },
  };
  await runVerificationWorker(port,{signal:abort.signal});
  assert.deepEqual(events,['queue_unavailable']);
});
