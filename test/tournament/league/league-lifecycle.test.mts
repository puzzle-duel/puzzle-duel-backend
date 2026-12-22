import assert from 'node:assert/strict';
import { test } from 'node:test';
import { dueLeagueSettlementWeeks } from '../../../src/tournament/league/league-lifecycle.mts';
import { weeklyFinalCutoffMs } from '../../../src/tournament/results/f2c-rankings.mts';

test('UTC Monday grace keeps previous week closed until 01:00 and delayed OPEN weeks stay due', () => {
  const previous = '2026-12-14';
  const older = '2026-12-07';
  const currentMonday = '2026-12-21';
  const graceStart = Date.parse('2026-12-21T00:30:00.000Z');
  const afterGrace = weeklyFinalCutoffMs(previous);
  assert.deepEqual(
    dueLeagueSettlementWeeks(graceStart, [older, previous, currentMonday], currentMonday),
    [older],
  );
  assert.deepEqual(
    dueLeagueSettlementWeeks(afterGrace, [older, previous, currentMonday], currentMonday),
    [older, previous],
  );
  const nextMondayGrace = Date.parse('2026-12-28T00:30:00.000Z');
  assert.deepEqual(
    dueLeagueSettlementWeeks(nextMondayGrace, [previous, '2026-12-21'], '2026-12-28'),
    [previous],
  );
  assert.deepEqual(
    dueLeagueSettlementWeeks(weeklyFinalCutoffMs('2026-12-21'), ['2026-12-21'], '2026-12-28'),
    ['2026-12-21'],
  );
});
