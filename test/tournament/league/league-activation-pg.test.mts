import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import {
  bootstrapInitialLeagueSeason,
  preflightLeagueActivation,
} from '../../../src/tournament/league/league-activation.mts';
import {
  persistLeagueSettlement,
  readLeagueStandings,
  readLeagueSummit,
  settleLeagueAfterTrustedFinal,
  writeVerifiedLeagueProjection,
} from '../../../src/tournament/league/league-store.mts';
import { reconcileCurrentWeekVerifiedScores } from '../../../src/tournament/league/league-activation.mts';

const root = join(dirname(fileURLToPath(import.meta.url)), '../../..');
const ADMIN_URL = process.env.PZD_TEST_DATABASE_URL ?? 'postgresql://pzd:pzd@127.0.0.1:55432/postgres';

function isolatedSql(dbName: string): string {
  return readFileSync(join(root, 'migrations/staging/0018_adaptive_league_engine.sql'), 'utf8')
    .replace(/current_database\(\) <> 'pzd_staging'/g, `current_database() <> '${dbName}'`)
    .replace(/\nREVOKE ALL[\s\S]*$/m, '\n');
}

function commitment(seedHex: string): string {
  return createHash('sha256').update(Buffer.from(seedHex, 'hex')).digest('hex');
}

test('activation bootstrap, 8-player finals, restart and read-only GET', async (t) => {
  const admin = new pg.Pool({ connectionString: ADMIN_URL, max: 1 });
  const dbName = 'pzd_league_activation_test';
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
  const previousFlag = process.env.PZD_ADAPTIVE_LEAGUE_ENABLED;
  process.env.PZD_ADAPTIVE_LEAGUE_ENABLED = 'true';
  t.after(() => {
    if (previousFlag === undefined) delete process.env.PZD_ADAPTIVE_LEAGUE_ENABLED;
    else process.env.PZD_ADAPTIVE_LEAGUE_ENABLED = previousFlag;
  });
  await pool.query(isolatedSql(dbName));
  await pool.query(
    `CREATE TABLE tournament_f2c_settlement (
        week_start date PRIMARY KEY,
        settlement_id uuid NOT NULL
      )`,
  );

  const first = await bootstrapInitialLeagueSeason(pool, {
    weekStart: '2026-12-14',
    nowMs: 1,
  });
  const second = await bootstrapInitialLeagueSeason(pool, {
    weekStart: '2026-12-14',
    nowMs: 2,
  });
  assert.equal(second.createdSeason, false);
  assert.equal(second.seasonId, first.seasonId);
  assert.equal(second.playersInserted, 0);
  const members = await pool.query(
    `SELECT COUNT(*)::int AS n FROM league_player_membership`,
  );
  assert.equal(members.rows[0]?.n, 0);
  const past = await pool.query(
    `SELECT COUNT(*)::int AS n FROM league_season WHERE week_start < '2026-12-14'`,
  );
  assert.equal(past.rows[0]?.n, 0);

  const ids = ['p1', 'p2', 'p3', 'p4', 'p5', 'p6', 'p7', 'p8'];
  const scores = [80, 70, 60, 50, 40, 30, 20, 10];
  for (let i = 0; i < ids.length; i++) {
    await pool.query(
      `INSERT INTO league_competition_group (
          season_id, group_id, tier_index, league_id, division, capacity
        ) VALUES ($1,'g1',0,'iron',0,20)
        ON CONFLICT DO NOTHING`,
      [first.seasonId],
    );
    await pool.query(
      `INSERT INTO league_player_membership (
          season_id, player_id, tier_index, group_id, league_id, division, inactive_streak, assigned_at_ms
        ) VALUES ($1,$2,0,'g1','iron',0,0,1)`,
      [first.seasonId, ids[i]],
    );
    await pool.query(
      `INSERT INTO league_weekly_score_projection (
          season_id, player_id, group_id, total_score, series_count, projection_digest, updated_at_ms
        ) VALUES ($1,$2,'g1',$3,1,'digest',1)`,
      [first.seasonId, ids[i], scores[i]],
    );
  }
  await pool.query(
    `INSERT INTO tournament_f2c_settlement (week_start, settlement_id)
     VALUES ('2026-12-14', '11111111-1111-4111-8111-111111111111')`,
  );
  const settled = await persistLeagueSettlement(pool, first.seasonId);
  assert.equal(settled.alreadyFinal, false);
  const week2 = await pool.query(
    `SELECT league_id, COUNT(*)::int AS n
       FROM league_player_membership m
       JOIN league_season s ON s.season_id = m.season_id
      WHERE s.week_start = '2026-12-21'
      GROUP BY league_id
      ORDER BY league_id`,
  );
  const week2Counts = Object.fromEntries(
    week2.rows.map((row) => [String(row.league_id), Number(row.n)]),
  );
  assert.deepEqual(week2Counts, { bronze: 4, iron: 4 });

  const again = await persistLeagueSettlement(pool, first.seasonId);
  assert.equal(again.alreadyFinal, true);
  assert.equal(again.settlementId, settled.settlementId);
  assert.equal(await settleLeagueAfterTrustedFinal(pool, '2026-12-14'), 'already_final');
  const resultCount = await pool.query(
    `SELECT COUNT(*)::int AS n FROM league_season_result WHERE season_id = $1`,
    [first.seasonId],
  );
  assert.equal(resultCount.rows[0]?.n, 8);

  const season2 = await pool.query(
    `SELECT season_id FROM league_season WHERE week_start = '2026-12-21'`,
  );
  const season2Id = String(season2.rows[0]?.season_id);
  const roster = await pool.query(
    `SELECT player_id, tier_index, group_id FROM league_player_membership WHERE season_id = $1`,
    [season2Id],
  );
  for (const row of roster.rows) {
    await pool.query(
      `INSERT INTO league_weekly_score_projection (
          season_id, player_id, group_id, total_score, series_count, projection_digest, updated_at_ms
        ) VALUES ($1,$2,$3,$4,1,'digest-2',2)`,
      [
        season2Id,
        row.player_id,
        row.group_id,
        100 - ids.indexOf(String(row.player_id)) * 5,
      ],
    );
  }
  await pool.query(
    `INSERT INTO tournament_f2c_settlement (week_start, settlement_id)
     VALUES ('2026-12-21', '22222222-2222-4222-8222-222222222222')`,
  );
  await persistLeagueSettlement(pool, season2Id);
  const week3 = await pool.query(
    `SELECT league_id, COUNT(*)::int AS n
       FROM league_player_membership m
       JOIN league_season s ON s.season_id = m.season_id
      WHERE s.week_start = '2026-12-28'
      GROUP BY league_id
      ORDER BY league_id`,
  );
  const week3Counts = Object.fromEntries(
    week3.rows.map((row) => [String(row.league_id), Number(row.n)]),
  );
  assert.deepEqual(week3Counts, { bronze: 3, iron: 3, silver: 2 });

  const delayedSeed = randomBytes(32).toString('hex');
  await pool.query(
    `INSERT INTO league_season (
        season_id, week_start, policy_id, state, lottery_commitment, lottery_seed_hex, created_at_ms
      ) VALUES ('old','2026-11-30',$1,'OPEN',$2,$3,1)`,
    [first.policyId, commitment(delayedSeed), delayedSeed],
  );
  await pool.query(
    `INSERT INTO league_competition_group (
        season_id, group_id, tier_index, league_id, division, capacity
      ) VALUES ('old','old-g',0,'iron',0,20)`,
  );
  await pool.query(
    `INSERT INTO league_player_membership (
        season_id, player_id, tier_index, group_id, league_id, division, inactive_streak, assigned_at_ms
      ) VALUES ('old','late',0,'old-g','iron',0,0,1)`,
  );
  await pool.query(
    `INSERT INTO league_season (
        season_id, week_start, policy_id, state, lottery_commitment, lottery_seed_hex, created_at_ms
      ) VALUES ('frozen','2026-12-07',$1,'OPEN',$2,$3,1)`,
    [first.policyId, commitment(randomBytes(32).toString('hex')), randomBytes(32).toString('hex')],
  );
  await pool.query(
    `INSERT INTO league_competition_group (
        season_id, group_id, tier_index, league_id, division, capacity
      ) VALUES ('frozen','kept-g',0,'iron',0,20)`,
  );
  await pool.query(
    `INSERT INTO league_player_membership (
        season_id, player_id, tier_index, group_id, league_id, division, inactive_streak, assigned_at_ms
      ) VALUES ('frozen','kept',0,'kept-g','iron',0,0,1)`,
  );
  await pool.query(
    `INSERT INTO tournament_f2c_settlement (week_start, settlement_id)
     VALUES ('2026-11-30', '33333333-3333-4333-8333-333333333333')`,
  );
  await persistLeagueSettlement(pool, 'old');
  const frozen = await pool.query(
    `SELECT player_id FROM league_player_membership WHERE season_id = 'frozen'`,
  );
  assert.deepEqual(frozen.rows.map((row) => row.player_id), ['kept']);

  await pool.query(
    `CREATE TABLE tournament_daily_claim (
        series_id uuid PRIMARY KEY,
        player_id text NOT NULL,
        original_utc_date date NOT NULL,
        status text NOT NULL
      )`,
  );
  await pool.query(
    `CREATE TABLE tournament_daily_series_completion (series_id uuid PRIMARY KEY)`,
  );
  await pool.query(
    `CREATE TABLE tournament_f2b_trusted_provenance (
        series_id uuid PRIMARY KEY,
        provenance_seal text NOT NULL
      )`,
  );
  await pool.query(
    `CREATE TABLE tournament_daily_result_category (
        series_id uuid NOT NULL,
        category text NOT NULL,
        score int NOT NULL,
        PRIMARY KEY (series_id, category)
      )`,
  );
  await pool.query(
    `CREATE TABLE tournament_on_time_badge (series_id uuid PRIMARY KEY, on_time_awarded boolean)`,
  );
  const seriesId = '44444444-4444-4444-8444-444444444444';
  await pool.query(
    `INSERT INTO tournament_daily_claim (series_id, player_id, original_utc_date, status)
     VALUES ($1::uuid,'p1','2026-12-14','COMPLETED')`,
    [seriesId],
  );
  await pool.query(
    `INSERT INTO tournament_daily_series_completion (series_id) VALUES ($1::uuid)`,
    [seriesId],
  );
  await pool.query(
    `INSERT INTO tournament_f2b_trusted_provenance (series_id, provenance_seal)
     VALUES ($1::uuid,'seal-restart')`,
    [seriesId],
  );
  for (const category of ['ALL', 'EASY', 'MEDIUM', 'HARD']) {
    await pool.query(
      `INSERT INTO tournament_daily_result_category (series_id, category, score)
       VALUES ($1::uuid,$2,9)`,
      [seriesId, category],
    );
  }
  const { projectionDigest } = await import(
    '../../../src/tournament/league/league-store.mts'
  );
  const digest = projectionDigest({
    seriesId,
    playerId: 'p1',
    originalUtcDate: '2026-12-14',
    scoreAll: 9,
    provenanceSeal: 'seal-restart',
  });
  await pool.query(
    `INSERT INTO league_verified_score_projection (
        series_id, player_id, original_utc_date, week_start, score_all,
        score_easy, score_medium, score_hard, on_time_awarded,
        provenance_seal, projection_digest, written_at_ms
      ) VALUES ($1::uuid,'p1','2026-12-14','2026-12-14',9,9,9,9,FALSE,'seal-restart',$2,1)`,
    [seriesId, digest],
  );
  await pool.query(
    `DELETE FROM league_weekly_score_projection WHERE season_id = $1 AND player_id = 'p1'`,
    [first.seasonId],
  );
  await pool.query(
    `INSERT INTO league_score_projection_outbox (series_id, player_id, enqueued_at_ms)
     VALUES ($1::uuid,'p1',1)`,
    [seriesId],
  );
  const recovered = await writeVerifiedLeagueProjection(pool, seriesId);
  assert.equal(recovered, 'duplicate');
  const restored = await pool.query(
    `SELECT series_count FROM league_weekly_score_projection
      WHERE season_id = $1 AND player_id = 'p1'`,
    [first.seasonId],
  );
  assert.equal(Number(restored.rows[0]?.series_count), 1);
  const outbox = await pool.query(
    `SELECT COUNT(*)::int AS n FROM league_score_projection_outbox WHERE series_id = $1::uuid`,
    [seriesId],
  );
  assert.equal(outbox.rows[0]?.n, 0);

  const writes: string[] = [];
  const original = pool.query.bind(pool);
  pool.query = ((text: string, params?: unknown[]) => {
    if (/^\s*(insert|update|delete)/i.test(text)) writes.push(text);
    return original(text, params);
  }) as typeof pool.query;
  await readLeagueStandings(pool, 'p1');
  await readLeagueSummit(pool, 'p1', null);
  assert.deepEqual(writes, []);
  pool.query = original;

  const standingsPlan = await pool.query(
    `EXPLAIN SELECT m.player_id, COALESCE(w.total_score, 0) AS total_score
       FROM league_player_membership m
       LEFT JOIN league_weekly_score_projection w
         ON w.season_id = m.season_id AND w.player_id = m.player_id
      WHERE m.season_id = $1 AND m.group_id = 'g1'
      ORDER BY COALESCE(w.total_score, 0) DESC, m.player_id ASC
      LIMIT 20`,
    [first.seasonId],
  );
  const standingsPlanText = standingsPlan.rows.map((row) => String(row['QUERY PLAN'])).join('\n');
  assert.match(standingsPlanText, /Limit/);
  assert.doesNotMatch(standingsPlanText, /tournament_daily_claim|replay/i);

  const summitPlan = await pool.query(
    `EXPLAIN SELECT m.player_id, w.total_score
       FROM league_player_membership m
       JOIN league_weekly_score_projection w
         ON w.season_id = m.season_id AND w.player_id = m.player_id
      WHERE m.season_id = $1 AND m.tier_index = 0 AND w.series_count > 0
      ORDER BY w.total_score DESC, m.player_id ASC
      LIMIT 21`,
    [season2Id],
  );
  const summitPlanText = summitPlan.rows.map((row) => String(row['QUERY PLAN'])).join('\n');
  assert.match(summitPlanText, /Limit/);
  assert.doesNotMatch(summitPlanText, /tournament_daily_claim|replay|GROUP BY/i);

  const rankPlan = await pool.query(
    `EXPLAIN SELECT COUNT(*)::int AS n
       FROM league_player_membership m
       JOIN league_weekly_score_projection w
         ON w.season_id = m.season_id AND w.player_id = m.player_id
      WHERE m.season_id = $1
        AND m.tier_index = 0
        AND w.series_count > 0
        AND w.total_score > $2`,
    [season2Id, 50],
  );
  const rankPlanText = rankPlan.rows.map((row) => String(row['QUERY PLAN'])).join('\n');
  assert.doesNotMatch(rankPlanText, /GROUP BY|tournament_daily_claim|replay/i);

  const pastSeries = '55555555-5555-4555-8555-555555555555';
  await pool.query(
    `INSERT INTO tournament_daily_claim (series_id, player_id, original_utc_date, status)
     VALUES ($1::uuid,'p2','2026-12-07','COMPLETED')`,
    [pastSeries],
  );
  await pool.query(
    `INSERT INTO tournament_daily_series_completion (series_id) VALUES ($1::uuid)`,
    [pastSeries],
  );
  await pool.query(
    `INSERT INTO tournament_f2b_trusted_provenance (series_id, provenance_seal)
     VALUES ($1::uuid,'seal-past')`,
    [pastSeries],
  );
  for (const category of ['ALL', 'EASY', 'MEDIUM', 'HARD']) {
    await pool.query(
      `INSERT INTO tournament_daily_result_category (series_id, category, score)
       VALUES ($1::uuid,$2,3)`,
      [pastSeries, category],
    );
  }
  const reconciled = await reconcileCurrentWeekVerifiedScores(pool, '2026-12-14');
  assert.equal(reconciled.historicalWeeksTouched, 0);
  assert.equal(reconciled.scanned, 1);
  const pastProjection = await pool.query(
    `SELECT COUNT(*)::int AS n FROM league_verified_score_projection WHERE series_id = $1::uuid`,
    [pastSeries],
  );
  assert.equal(pastProjection.rows[0]?.n, 0);

  const preflight = await preflightLeagueActivation(pool, '2026-12-14');
  assert.equal(preflight.policyPresent, true);
  assert.equal(preflight.seasonPresent, true);
});
