/**
 * Isolated PZD-61 PostgreSQL checks. Refuses any database that is not a
 * disposable pzd_*test* database. Never connects to pzd_staging.
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import pg from 'pg';
import {
  EARNED_LEDGER_SQL,
  EARNED_ON_TIME_SQL,
  earnedCounts,
  purgePlayerPublicData,
  readOwnPublicSettings,
  resetPublicProfileSchemaProbes,
  publicProfileSchemaProbeCount,
  stablePublicId,
} from '../../src/tournament/profile/player-public-profile.mts';

const databaseUrl = process.env.PZD_TEST_DATABASE_URL;
const describePg = databaseUrl ? test : test.skip;
const isolatedName = 'pzd_p61_test';

describePg('public profile migration, purge and earned-count plans', async () => {
  const admin = new pg.Pool({ connectionString: databaseUrl, max: 1 });
  const current = await admin.query<{ current_database: string }>('SELECT current_database()');
  const sourceName = current.rows[0]!.current_database;
  if (!/^pzd_[a-z0-9_]*test[a-z0-9_]*$/i.test(sourceName) && sourceName !== 'pzd_ci') {
    await admin.end();
    throw new Error(`REFUSING_DESTRUCTIVE_TEST_SETUP:${sourceName}`);
  }
  await admin.query(
    `SELECT pg_terminate_backend(pid) FROM pg_stat_activity
     WHERE datname = $1 AND pid <> pg_backend_pid()`,
    [isolatedName],
  );
  await admin.query(`DROP DATABASE IF EXISTS ${isolatedName}`);
  await admin.query(`CREATE DATABASE ${isolatedName}`);
  const url = new URL(databaseUrl!);
  url.pathname = `/${isolatedName}`;
  const pool = new pg.Pool({ connectionString: url.toString(), max: 2 });
  try {
    const name = await pool.query<{ current_database: string }>('SELECT current_database()');
    assert.equal(name.rows[0]!.current_database, isolatedName);
    const migration = readFileSync(
      new URL('../../migrations/staging/0012_player_public_profile.sql', import.meta.url),
      'utf8',
    )
      .replaceAll("current_database() <> 'pzd_staging'", `current_database() <> '${isolatedName}'`)
      .replaceAll(/^GRANT .*$/gm, '')
      .replaceAll(/^REVOKE .*pzd_app_runtime;$/gm, '');
    await pool.query(migration);
    await pool.query(`
      CREATE TABLE player_badge_award (
        player_id text NOT NULL,
        badge_id text NOT NULL,
        evidence_key text NOT NULL,
        PRIMARY KEY (player_id, badge_id, evidence_key)
      );
      CREATE INDEX player_badge_award_player_badge_idx
        ON player_badge_award (player_id, badge_id);
      CREATE TABLE tournament_daily_series_completion (
        series_id uuid PRIMARY KEY,
        player_id text NOT NULL,
        claim_started_at_ms bigint NOT NULL,
        original_utc_date date NOT NULL
      );
      CREATE INDEX tournament_daily_series_completion_player_idx
        ON tournament_daily_series_completion (player_id);
      CREATE TABLE tournament_on_time_badge (
        series_id uuid NOT NULL,
        claim_started_at_ms bigint NOT NULL,
        original_utc_date date NOT NULL,
        awarded boolean NOT NULL,
        PRIMARY KEY (series_id, claim_started_at_ms, original_utc_date)
      );
    `);

    const bytes = await pool.query<{ blocked: number }>(
      `SELECT count(*)::int AS blocked
       FROM information_schema.columns
       WHERE table_schema = 'public'
         AND table_name LIKE 'player_%'
         AND data_type = 'bytea'`,
    );
    assert.equal(bytes.rows[0]!.blocked, 0);

    await assert.rejects(
      () => pool.query(
        `INSERT INTO player_badge_showcase (player_id, slot, badge_key)
         VALUES ('missing-player', 1, 'loyalty')`,
      ),
      (error: { code?: string }) => error.code === '23503',
    );

    const playerId = randomUUID();
    const otherId = randomUUID();
    resetPublicProfileSchemaProbes();
    const own = await readOwnPublicSettings(pool, playerId, true, 1_700_000_000_000);
    assert.equal(own.publicId, stablePublicId(playerId));
    assert.equal(own.customAvatarPublic, false);
    assert.ok(publicProfileSchemaProbeCount() >= 1);
    await readOwnPublicSettings(pool, otherId, true, 1_700_000_000_000);
    await pool.query(
      `INSERT INTO player_block (blocker_player_id, blocked_player_id) VALUES ($1, $2)`,
      [playerId, otherId],
    );
    await pool.query(
      `INSERT INTO player_report (report_id, reporter_player_id, target_public_id, reason_code)
       VALUES ($1, $2, $3, 'harassment')`,
      [randomUUID(), playerId, stablePublicId(otherId)],
    );
    await purgePlayerPublicData(pool, playerId);
    const gone = await pool.query(
      `SELECT
         (SELECT count(*) FROM player_public_profile WHERE player_id = $1) AS profile,
         (SELECT count(*) FROM player_block WHERE blocker_player_id = $1 OR blocked_player_id = $1) AS blocks,
         (SELECT count(*) FROM player_report WHERE reporter_player_id = $1) AS reports`,
      [playerId],
    );
    assert.equal(Number(gone.rows[0]!.profile), 0);
    assert.equal(Number(gone.rows[0]!.blocks), 0);
    assert.equal(Number(gone.rows[0]!.reports), 0);
    const kept = await pool.query(
      `SELECT count(*)::int AS n FROM player_public_profile WHERE player_id = $1`,
      [otherId],
    );
    assert.equal(kept.rows[0]!.n, 1);

    await pool.query(
      `INSERT INTO player_badge_award (player_id, badge_id, evidence_key)
       SELECT 'other-' || (i % 400), 'loyalty', 'e' || i
       FROM generate_series(1, 20000) AS series(i)`,
    );
    await pool.query(
      `INSERT INTO player_badge_award (player_id, badge_id, evidence_key)
       VALUES ($1, 'loyalty', 'self'), ($1, 'on_time', 'ignored')`,
      [playerId],
    );
    await pool.query(
      `INSERT INTO tournament_daily_series_completion
         (series_id, player_id, claim_started_at_ms, original_utc_date)
       SELECT gen_random_uuid(), 'other-' || (i % 400), i, DATE '2026-01-01'
       FROM generate_series(1, 20000) AS series(i)`,
    );
    await pool.query(
      `INSERT INTO tournament_on_time_badge
         (series_id, claim_started_at_ms, original_utc_date, awarded)
       SELECT series_id, claim_started_at_ms, original_utc_date, true
       FROM tournament_daily_series_completion`,
    );
    await pool.query(
      `INSERT INTO tournament_daily_series_completion
         (series_id, player_id, claim_started_at_ms, original_utc_date)
       SELECT gen_random_uuid(), $1, i, DATE '2026-02-01'
       FROM generate_series(1, 30) AS series(i)`,
      [playerId],
    );
    await pool.query(
      `INSERT INTO tournament_on_time_badge
         (series_id, claim_started_at_ms, original_utc_date, awarded)
       SELECT series_id, claim_started_at_ms, original_utc_date, true
       FROM tournament_daily_series_completion
       WHERE player_id = $1`,
      [playerId],
    );
    const counts = await earnedCounts(pool, playerId, ['loyalty', 'on_time']);
    assert.equal(counts.get('loyalty'), 1);
    assert.equal(counts.get('on_time'), 30);
    const ledgerPlan = await pool.query<{ 'QUERY PLAN': string }>(
      `EXPLAIN (ANALYZE, BUFFERS) ${EARNED_LEDGER_SQL}`,
      [playerId, ['loyalty', 'on_time']],
    );
    const onTimePlan = await pool.query<{ 'QUERY PLAN': string }>(
      `EXPLAIN (ANALYZE, BUFFERS) ${EARNED_ON_TIME_SQL}`,
      [playerId],
    );
    const ledgerText = ledgerPlan.rows.map((row) => row['QUERY PLAN']).join('\n');
    const onTimeText = onTimePlan.rows.map((row) => row['QUERY PLAN']).join('\n');
    const ledgerMs = executionMs(ledgerText);
    const onTimeMs = executionMs(onTimeText);
    console.log(JSON.stringify({
      schemaReadyProbes: publicProfileSchemaProbeCount(),
      ledgerMs,
      onTimeMs,
      ledgerPlan: ledgerText,
      onTimePlan: onTimeText,
    }));
    assert.match(EARNED_LEDGER_SQL, /player_id = \$1/);
    assert.match(EARNED_ON_TIME_SQL, /completion\.player_id = \$1/);
    assert.ok(ledgerMs < 250, ledgerText);
    assert.ok(onTimeMs < 250, onTimeText);
  } finally {
    await pool.end();
    await admin.query(
      `SELECT pg_terminate_backend(pid) FROM pg_stat_activity
       WHERE datname = $1 AND pid <> pg_backend_pid()`,
      [isolatedName],
    );
    await admin.query(`DROP DATABASE IF EXISTS ${isolatedName}`);
    await admin.end();
  }
});

function executionMs(plan: string): number {
  const match = plan.match(/Execution Time: ([0-9.]+) ms/);
  assert.ok(match, plan);
  return Number(match[1]);
}
