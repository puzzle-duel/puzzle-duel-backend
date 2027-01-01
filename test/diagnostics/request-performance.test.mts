import assert from 'node:assert/strict';
import { test } from 'node:test';
import { PERFORMANCE_STAGES, beginPerformanceStage, withBackgroundPerformance, recordSettlementOutcome, createRequestPerformance, finishRequestPerformance, timeAsync, timeSync, withRequestPerformance } from '../../src/diagnostics/request-performance.mts';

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

test('background performance is isolated, bounded, and never changes outcomes or logs private errors', async () => {
  const http = createRequestPerformance();
  const rows: string[] = [];
  const failure = new Error('private payload');
  await withRequestPerformance(http, async () => {
    await timeAsync('command', async () => {
      const value = await withBackgroundPerformance('league_lifecycle', line => rows.push(line), async () => {
        const finish = beginPerformanceStage('settlement_lock_held');
        await timeAsync('settlement_authorization', async () => 8);
        finish(); finish();
        recordSettlementOutcome('provisional','AUTHORIZATION_FAILED');
        recordSettlementOutcome('error','private payload');
        recordSettlementOutcome('final');
        return 'private result';
      });
      assert.equal(value, 'private result');
      await assert.rejects(withBackgroundPerformance('official_series_recovery', line => rows.push(line),
        async () => { await timeAsync('recovery_batch', async () => { throw failure; }); }), e => e === failure);
      assert.equal(await withBackgroundPerformance('league_lifecycle', () => { throw Error('sink offline'); }, async () => 42), 42);
    });
  });
  assert.deepEqual(Object.keys(finishRequestPerformance(http)), ['command']);
  assert.equal(rows.length,4);
  const events=rows.map(line=>JSON.parse(line));
  assert.equal(events[0].code,'background_started');
  assert.equal(events[1].operation,'league_lifecycle');
  assert.equal(events[1].outcome,'completed');
  assert.equal(events[1].performance.settlement_lock_held.count,1);
  assert.equal(events[1].performance.settlement_authorization.count,1);
  assert.deepEqual(events[1].settlementOutcomes,[{outcome:'provisional',reason:'AUTHORIZATION_FAILED'},{outcome:'error'}]);
  assert.equal(events[3].outcome,'error');
  assert.equal(events[3].performance.recovery_batch.count,1);
  assert.doesNotMatch(rows.join('\n'),/private payload|private result|sink offline/);
});
