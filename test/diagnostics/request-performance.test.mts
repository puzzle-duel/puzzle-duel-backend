import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createRequestPerformance, finishRequestPerformance, timeAsync, timeSync, withRequestPerformance } from '../../src/diagnostics/request-performance.mts';

test('PZD-66 timings isolate overlapping requests and preserve failures', async () => {
  const a = createRequestPerformance();
  const b = createRequestPerformance();
  const failure = new Error('private test error');
  await Promise.all([
    withRequestPerformance(a, async () => {
      await timeAsync('command', async () => {
        await Promise.resolve();
        assert.equal(timeSync('engine_replay', () => 7), 7);
        await assert.rejects(timeAsync('pool_acquire', async () => { throw failure; }), error => error === failure);
      });
    }),
    withRequestPerformance(b, async () => {
      await timeAsync('ranking_read', async () => { await Promise.resolve(); });
    }),
  ]);
  const first = finishRequestPerformance(a);
  const second = finishRequestPerformance(b);
  assert.deepEqual(Object.keys(first).sort(), ['command', 'engine_replay', 'pool_acquire']);
  assert.deepEqual(Object.keys(second), ['ranking_read']);
  assert.equal(first.pool_acquire?.count, 1);
  assert.ok(!JSON.stringify(first).includes(failure.message));
  withRequestPerformance(a, () => timeSync('command', () => 1));
  assert.deepEqual(finishRequestPerformance(a), first);
  assert.equal(await timeAsync('command', async () => 42), 42);
});
