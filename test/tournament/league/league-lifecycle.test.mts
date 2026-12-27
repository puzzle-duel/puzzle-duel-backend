import assert from 'node:assert/strict';
import { test } from 'node:test';
import { dueLeagueSettlementWeeks } from '../../../src/tournament/league/league-lifecycle.mts';
import { enqueueLeagueProjectionInTx, readLeagueStandings, readPlayerLeagueMembership } from '../../../src/tournament/league/league-store.mts';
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

test('league is permanent even with a stale OFF environment entry; readiness still fails closed', async (t) => {
  // Compatibility test for a stale deployment environment, not a product gate.
  const retiredKey = 'PZD_ADAPTIVE_LEAGUE_ENABLED';
  const previous = process.env[retiredKey];
  process.env[retiredKey] = 'false';
  t.after(() => {
    if (previous === undefined) delete process.env[retiredKey];
    else process.env[retiredKey] = previous;
  });
  const calls: string[] = [];
  const ready = {
    async query(sql: string, _params?: readonly unknown[]) {
      calls.push(sql);
      if (sql.includes('to_regclass')) return { rows: [{ rel: 'league_season' }] };
      if (sql.includes('SELECT m.league_id')) return {
        rows: [{ league_id: 'iron', division: 1, tier_index: 0 }],
      };
      return { rows: [] };
    },
  };
  await enqueueLeagueProjectionInTx(ready, 'series', 'player', 1);
  assert.ok(calls.some((sql) => sql.includes('INSERT INTO league_score_projection_outbox')));
  assert.deepEqual(await readPlayerLeagueMembership(ready, 'player'), {
    leagueId: 'iron', division: 1, tierIndex: 0,
  });
  await assert.rejects(() => readLeagueStandings(ready, 'player'),
    (error: unknown) => error instanceof Error && 'code' in error && error.code === 'LEAGUE_SEASON_MISSING');

  const missing = { async query() { return { rows: [{ rel: null }] }; } };
  await assert.rejects(() => readLeagueStandings(missing, 'player'),
    (error: unknown) => error instanceof Error && 'code' in error && error.code === 'SCHEMA_NOT_READY');
  assert.equal(await readPlayerLeagueMembership(missing, 'player'), null);
});
