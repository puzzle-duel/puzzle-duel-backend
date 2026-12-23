import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import {
  ensureLateEntrantMembership,
  projectionDigest,
  readLeagueStandings,
  readPublicLeagueCompetition,
  LeagueReadError,
} from '../../../src/tournament/league/league-store.mts';

const root = join(dirname(fileURLToPath(import.meta.url)), '../../..');
const ADMIN_URL = process.env.PZD_TEST_DATABASE_URL ?? 'postgresql://pzd:pzd@127.0.0.1:55432/postgres';

function isolatedSql(dbName: string): string {
  return readFileSync(join(root, 'migrations/staging/0018_adaptive_league_engine.sql'), 'utf8')
    .replace(/current_database\(\) <> 'pzd_staging'/g, `current_database() <> '${dbName}'`)
    .replace(/\nREVOKE ALL[\s\S]*$/m, '\n');
}

test('league group read uses projection, bounds 20 rows, fail-closed on tamper', async (t) => {
  const admin = new pg.Pool({ connectionString: ADMIN_URL, max: 1 });
  const dbName = 'pzd_league_store_test';
  t.after(async () => {
    await admin.query(
      `SELECT pg_terminate_backend(pid) FROM pg_stat_activity
        WHERE datname = $1 AND pid <> pg_backend_pid()`,
      [dbName],
    );
    await admin.query(`DROP DATABASE IF EXISTS ${dbName}`);
    await admin.end();
  });
  try {
    await admin.query(`DROP DATABASE IF EXISTS ${dbName}`);
    await admin.query(`CREATE DATABASE ${dbName}`);
  } catch (error) {
    t.skip(`PostgreSQL unavailable: ${String(error)}`);
    return;
  }
  const url = new URL(ADMIN_URL);
  url.pathname = `/${dbName}`;
  const pool = new pg.Pool({ connectionString: url.toString(), max: 4 });
  pool.on('error', () => undefined);
  t.after(async () => {
    await pool.end();
  });

  process.env.PZD_ADAPTIVE_LEAGUE_ENABLED = 'true';
  await pool.query(isolatedSql(dbName));
  await pool.query(
    `INSERT INTO league_policy_version (
        policy_id, rule_version, open_main_leagues, subdivision_count,
        nothingness_open, nothingness_quota, owner_approved, created_at_ms
      ) VALUES ('p1','league-001.v1', ARRAY['iron','bronze','silver'], 1, FALSE, 0, TRUE, 1)`,
  );
  await pool.query(
    `INSERT INTO league_season (
        season_id, week_start, policy_id, state, lottery_commitment, created_at_ms
      ) VALUES ('s1','2026-12-21','p1','OPEN', $1, 1)`,
    ['ab'.repeat(32)],
  );
  await pool.query(
    `INSERT INTO league_competition_group (season_id, group_id, tier_index, league_id, division, capacity)
     VALUES ('s1','g1',0,'iron',0,20)`,
  );
  for (let i = 0; i < 8; i++) {
    const playerId = `player-${i}`;
    await pool.query(
      `INSERT INTO league_player_membership (
          season_id, player_id, tier_index, group_id, league_id, division, inactive_streak, assigned_at_ms
        ) VALUES ('s1',$1,0,'g1','iron',0,0,1)`,
      [playerId],
    );
    const seriesId = `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`;
    const seal = `seal-${i}`;
    const digest = projectionDigest({
      seriesId,
      playerId,
      originalUtcDate: '2026-12-21',
      scoreAll: 100 - i,
      provenanceSeal: seal,
    });
    await pool.query(
      `INSERT INTO league_verified_score_projection (
          series_id, player_id, original_utc_date, week_start, score_all,
          score_easy, score_medium, score_hard, on_time_awarded,
          provenance_seal, projection_digest, written_at_ms
        ) VALUES ($1::uuid,$2,'2026-12-21','2026-12-21',$3,1,1,1,TRUE,$4,$5,1)`,
      [seriesId, playerId, 100 - i, seal, digest],
    );
    await pool.query(
      `INSERT INTO league_weekly_score_projection (
          season_id, player_id, group_id, total_score, series_count, projection_digest, updated_at_ms
        ) VALUES ('s1',$1,'g1',$2,1,$3,1)`,
      [playerId, 100 - i, digest],
    );
  }

  const standings = await readLeagueStandings(pool, 'player-0');
  assert.equal((standings.rows as unknown[]).length, 8);
  assert.equal(standings.engineReplayCount, 0);
  assert.equal((standings.self as { rank: number }).rank, 1);
  const competition = await readPublicLeagueCompetition(pool, 'player-0');
  assert.equal(competition?.weeklyScore, 100);
  assert.equal(competition?.leagueRank, 1);
  assert.equal(competition?.summitRank, 1);
  const missing = await readPublicLeagueCompetition(pool, 'missing-player');
  assert.equal(missing?.leagueRank, null);
  assert.equal(missing?.weeklyScore, null);

  const index = await pool.query(
    `SELECT 1 FROM pg_indexes
      WHERE schemaname = 'public' AND indexname = 'league_weekly_group_score_idx'`,
  );
  assert.equal(index.rowCount, 1);
  await pool.query('SET enable_seqscan = off');
  const plan = await pool.query(
    `EXPLAIN SELECT player_id, total_score
       FROM league_weekly_score_projection
      WHERE season_id = 's1' AND group_id = 'g1'
      ORDER BY total_score DESC, player_id
      LIMIT 20`,
  );
  const planText = plan.rows.map((row) => String(row['QUERY PLAN'])).join('\n');
  assert.match(planText, /league_weekly_group_score_idx|Index Scan|Bitmap/);
  await pool.query('SET enable_seqscan = on');

  const samples: number[] = [];
  for (let i = 0; i < 40; i++) {
    const started = process.hrtime.bigint();
    await readLeagueStandings(pool, 'player-0');
    samples.push(Number(process.hrtime.bigint() - started) / 1e6);
  }
  samples.sort((a, b) => a - b);
  const pct = (p: number) => samples[Math.min(samples.length - 1, Math.floor((p / 100) * samples.length))]!;
  console.log(
    JSON.stringify({
      leagueGroupReadMs: { p50: pct(50), p95: pct(95), p99: pct(99), n: samples.length },
      note: 'isolated 8-row fixture; not a production capacity proof',
    }),
  );

  await ensureLateEntrantMembership(pool, 'late-1', '2026-12-21', 2);
  await ensureLateEntrantMembership(pool, 'late-1', '2026-12-21', 3);
  const late = await pool.query(
    `SELECT group_id, tier_index FROM league_player_membership
      WHERE season_id = 's1' AND player_id = 'late-1'`,
  );
  assert.equal(late.rowCount, 1);
  const others = await pool.query(
    `SELECT COUNT(*)::int AS n FROM league_player_membership
      WHERE season_id = 's1' AND player_id <> 'late-1' AND group_id <> 'g1'`,
  );
  assert.equal(Number(others.rows[0]!.n), 0);

  await pool.query(
    `UPDATE league_verified_score_projection SET score_all = 999 WHERE player_id = 'player-0'`,
  );
  await assert.rejects(
    () => readLeagueStandings(pool, 'player-0'),
    (error: unknown) => error instanceof LeagueReadError && error.code === 'PROJECTION_TAMPERED',
  );
});
