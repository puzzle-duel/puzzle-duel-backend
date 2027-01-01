import assert from 'node:assert/strict';
import { test } from 'node:test';
import { LeagueSettlementRetrySchedule } from '../../../src/tournament/league/league-settlement-retry.mts';

test('automatic settlement failures back off independently and never permanently suppress an OPEN week', () => {
  let clock = 0;
  const schedule = new LeagueSettlementRetrySchedule(() => clock);
  const week = '2026-12-14';
  const otherWeek = '2026-12-21';
  assert.equal(schedule.isReady(week), true);
  for (const delay of [120_000, 240_000, 480_000, 900_000, 900_000]) {
    schedule.failed(week);
    assert.equal(schedule.isReady(week), false);
    assert.equal(schedule.isReady(otherWeek), true);
    clock += delay - 1;
    assert.equal(schedule.isReady(week), false);
    clock += 1;
    assert.equal(schedule.isReady(week), true);
  }
  schedule.failed(week);
  schedule.succeeded(week);
  assert.equal(schedule.isReady(week), true);
  schedule.failed(week);
  schedule.retain([week, otherWeek]);
  assert.equal(schedule.isReady(week), false);
  schedule.retain([otherWeek]);
  assert.equal(schedule.isReady(week), true);
});
