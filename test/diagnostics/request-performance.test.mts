import assert from 'node:assert/strict';
import { test } from 'node:test';
import { PERFORMANCE_STAGES, createRequestPerformance, finishRequestPerformance, timeAsync, timeSync, withRequestPerformance } from '../../src/diagnostics/request-performance.mts';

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

test('PZD-79 advance timings are bounded, nested and preserve rejected outcomes', async () => {
  const context = createRequestPerformance();
  const stages = ["admission_pool_acquire","admission_weekly_lock_wait","admission_series_lock_wait","admission_lookup","admission_clock","admission_sequence","admission_insert","admission_commit","advance_authorization","advance_admission","advance_checkpoint_read","advance_transaction","fence_admission_row_lock","fence_state_row_lock","fence_snapshot_materialize","fence_outcome_write","fence_commit"] as const;
  await withRequestPerformance(context, async () => {
    await timeAsync('advance_admission', async () => {
      for (const stage of stages) {
        if (stage !== 'advance_admission') await timeAsync(stage, async () => 1);
      }
      await assert.rejects(timeAsync('admission_series_lock_wait', async () => { throw new Error('private'); }));
    });
  });
  const result = finishRequestPerformance(context);
  assert.deepEqual(Object.keys(result).sort(), [...stages].sort());
  assert.equal(result.admission_series_lock_wait?.count, 2);
  for (const stage of stages) {
    assert.ok(PERFORMANCE_STAGES.includes(stage));
    assert.ok(Number.isInteger(result[stage]?.durationMs));
  }
  assert.doesNotMatch(JSON.stringify(result), /private/);
});
