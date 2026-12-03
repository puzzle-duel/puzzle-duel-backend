/**
 * Isolated PZD-61 PostgreSQL checks. Refuses any database that is not a
 * disposable pzd_*test* database. Never connects to pzd_staging.
 */
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import pg from 'pg';
import {
  EARNED_LEDGER_SQL,
  EARNED_ON_TIME_SQL,
  earnedCounts,
  backfillPublicIdentities,
  countMissingPublicIdentities,
  enrichLeaderboardRows,
  PublicProfileError,
  purgePlayerPublicData,
  resolveAvatarReview,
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

    await pool.query(
      `INSERT INTO player_public_profile (player_id, public_id, nickname, nickname_key, avatar_key)
       SELECT 'bench-' || i, gen_random_uuid(), 'bn' || i, 'bn' || i, 'avatar_01'
       FROM generate_series(1, 10000) AS series(i)`,
    );
    await pool.query(
      `INSERT INTO player_report (report_id, reporter_player_id, target_public_id, reason_code)
       SELECT gen_random_uuid(), 'bench-1', public_id, 'other'
       FROM player_public_profile
       WHERE player_id LIKE 'bench-%' AND player_id <> 'bench-1'
       LIMIT 2000`,
    );
    await pool.query('ANALYZE player_public_profile, player_report, player_block');
    const playerPlan = await explain(pool, 'SELECT nickname FROM player_public_profile WHERE player_id = $1', ['bench-1']);
    const publicPlan = await explain(
      pool,
      `SELECT player_id FROM player_public_profile
       WHERE public_id = (SELECT public_id FROM player_public_profile WHERE player_id = 'bench-2')`,
    );
    const namePlan = await explain(pool, 'SELECT player_id FROM player_public_profile WHERE nickname_key = $1', ['bn2']);
    const queuePlan = await explain(
      pool,
      `SELECT report_id FROM player_report WHERE status = 'open' ORDER BY review_due_at LIMIT 50`,
    );
    for (const text of [playerPlan, publicPlan, namePlan, queuePlan]) {
      assert.match(text, /Index Scan|Index Only Scan|Bitmap Index Scan/);
      assert.ok(executionMs(text) < 50, text);
    }
    console.log(JSON.stringify({
      playerMs: executionMs(playerPlan),
      publicIdMs: executionMs(publicPlan),
      nicknameMs: executionMs(namePlan),
      reportQueueMs: executionMs(queuePlan),
    }));
    const personalBest = readFileSync(
      new URL('../../migrations/staging/0010_player_personal_best.sql', import.meta.url),
      'utf8',
    ).replaceAll("current_database() <> 'pzd_staging'", `current_database() <> '${isolatedName}'`)
      .replace(/GRANT[\s\S]*$/m, '')
      .replaceAll(/^REVOKE .*pzd_app_runtime;$/gm, '');
    await pool.query(personalBest);
    await pool.query(
      `INSERT INTO player_personal_best (
         player_id, source, difficulty, rules_version, generator_version,
         score, achieved_at_ms, provenance
       ) VALUES
         ('historical-player', 'tournament', 'easy', 'core-001.v3', 'gen-001.v1', 10, 1,
          'tournament_f2b_verified_subgame')`,
    );
    const recordPlan = await explain(
      pool,
      `SELECT difficulty FROM player_personal_best
       WHERE player_id = $1 AND source = 'tournament'
         AND provenance = 'tournament_f2b_verified_subgame'
         AND rules_version = $2 AND generator_version = $3
         AND difficulty IN ('easy', 'medium', 'hard')
       LIMIT 3`,
      ['historical-player', 'core-001.v3', 'gen-001.v1'],
    );
    assert.match(recordPlan, /Index Scan|Index Only Scan|Bitmap Index Scan/);
    assert.ok(executionMs(recordPlan) < 50, recordPlan);
    await pool.query(
      `INSERT INTO player_avatar_object (player_id, object_key, status, byte_size, media_type)
       SELECT 'bench-' || i, 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/' || lpad(i::text, 32, '0'),
              'pending', 100, 'image/jpeg'
       FROM generate_series(1, 1000) AS series(i)
       ON CONFLICT DO NOTHING`,
    );
    await pool.query('ANALYZE player_avatar_object, player_personal_best');
    const pendingPlan = await explain(
      pool,
      `SELECT object_id FROM player_avatar_object WHERE status = 'pending' ORDER BY created_at LIMIT 50`,
    );
    assert.match(pendingPlan, /Index Scan|Index Only Scan|Bitmap Index Scan/);
    assert.ok(executionMs(pendingPlan) < 50, pendingPlan);
    console.log(JSON.stringify({
      recordMs: executionMs(recordPlan),
      pendingQueueMs: executionMs(pendingPlan),
    }));
    const avatarDir = mkdtempSync(join(tmpdir(), 'pzd61-review-'));
    const objectA = randomUUID();
    const objectB = randomUUID();
    const folder = 'd'.repeat(64);
    const keyB = `${folder}/${'e'.repeat(32)}`;
    mkdirSync(join(avatarDir, folder), { recursive: true });
    writeFileSync(join(avatarDir, keyB), Buffer.from([0xff, 0xd8, 0xff, 0xd9]));
    await pool.query(
      `UPDATE player_public_profile SET terms_version = 'visibility-v1' WHERE player_id = $1`,
      [otherId],
    );
    await pool.query(
      `INSERT INTO player_avatar_object (
         player_id, object_key, status, byte_size, media_type, object_id, object_revision
       ) VALUES ($1, $2, 'pending', 4, 'image/jpeg', $3, 1)`,
      [otherId, `${folder}/${'f'.repeat(32)}`, objectA],
    );
    await pool.query(
      `UPDATE player_avatar_object
       SET object_id = $2, object_revision = 2, object_key = $3
       WHERE player_id = $1 AND status = 'pending'`,
      [otherId, objectB, keyB],
    );
    process.env.PZD_MODERATOR_PLAYER_IDS = 'mod-1';
    process.env.PZD_VISIBILITY_TERMS_VERSION = 'visibility-v1';
    process.env.PZD_AVATAR_QUARANTINE_DIR = avatarDir;
    const profileBefore = process.env.PZD_PUBLIC_PROFILE_ENABLED;
    const ugcBefore = process.env.PZD_AVATAR_UGC_ENABLED;
    delete process.env.PZD_AVATAR_UGC_ENABLED;
    await assert.rejects(
      () => resolveAvatarReview(pool, 'mod-1', objectB, 2, 'approve'),
      (error: unknown) => error instanceof PublicProfileError && error.code === 'AVATAR_UGC_DISABLED',
    );
    const unpublished = await pool.query<{ status: string; avatar_kind: string }>(
      `SELECT object.status, profile.avatar_kind
       FROM player_avatar_object AS object
       JOIN player_public_profile AS profile ON profile.player_id = object.player_id
       WHERE object.player_id = $1 AND object.status = 'pending'`,
      [otherId],
    );
    assert.equal(unpublished.rows[0]?.status, 'pending');
    assert.notEqual(unpublished.rows[0]?.avatar_kind, 'custom');
    const rejectPlayer = randomUUID();
    const rejectId = randomUUID();
    const keyR = `${folder}/${'a'.repeat(32)}`;
    await readOwnPublicSettings(pool, rejectPlayer, true, 1_700_000_000_000);
    writeFileSync(join(avatarDir, keyR), Buffer.from([0xff, 0xd8, 0xff, 0xd9]));
    await pool.query(
      `INSERT INTO player_avatar_object (
         player_id, object_key, status, byte_size, media_type, object_id, object_revision
       ) VALUES ($1, $2, 'pending', 4, 'image/jpeg', $3, 1)`,
      [rejectPlayer, keyR, rejectId],
    );
    await resolveAvatarReview(pool, 'mod-1', rejectId, 1, 'reject');
    const rejected = await pool.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM player_avatar_object WHERE object_id = $1`,
      [rejectId],
    );
    assert.equal(rejected.rows[0]?.n, 0);
    assert.equal(existsSync(join(avatarDir, keyR)), false);
    process.env.PZD_PUBLIC_PROFILE_ENABLED = 'true';
    process.env.PZD_AVATAR_UGC_ENABLED = 'true';
    await assert.rejects(
      () => resolveAvatarReview(pool, 'mod-1', objectA, 1, 'approve'),
      (error: unknown) => error instanceof PublicProfileError && error.code === 'REVISION_CONFLICT',
    );
    const pendingStill = await pool.query<{ object_id: string }>(
      `SELECT object_id::text FROM player_avatar_object WHERE player_id = $1 AND status = 'pending'`,
      [otherId],
    );
    assert.equal(pendingStill.rows[0]?.object_id, objectB);
    await resolveAvatarReview(pool, 'mod-1', objectB, 2, 'approve');
    const published = await pool.query<{ avatar_kind: string }>(
      `SELECT avatar_kind FROM player_public_profile WHERE player_id = $1`,
      [otherId],
    );
    assert.equal(published.rows[0]?.avatar_kind, 'custom');
    const audit = await pool.query<{ action: string; object_id: string }>(
      `SELECT action, object_id::text FROM player_avatar_moderation_audit WHERE player_id = $1`,
      [otherId],
    );
    assert.equal(audit.rows.length, 1);
    assert.equal(audit.rows[0]?.action, 'approve');
    assert.equal(audit.rows[0]?.object_id, objectB);
    if (profileBefore === undefined) delete process.env.PZD_PUBLIC_PROFILE_ENABLED;
    else process.env.PZD_PUBLIC_PROFILE_ENABLED = profileBefore;
    if (ugcBefore === undefined) delete process.env.PZD_AVATAR_UGC_ENABLED;
    else process.env.PZD_AVATAR_UGC_ENABLED = ugcBefore;
    const missingBefore = await countMissingPublicIdentities(pool);
    assert.ok(missingBefore >= 1);
    assert.equal(await backfillPublicIdentities(pool, 10), 1);
    assert.ok(await countMissingPublicIdentities(pool) < missingBefore);
    const resolved = await pool.query<{ public_id: string }>(
      `SELECT public_id::text FROM player_public_profile WHERE player_id = 'historical-player'`,
    );
    assert.equal(resolved.rows[0]!.public_id, stablePublicId('historical-player'));
    const previousFlag = process.env.PZD_PUBLIC_PROFILE_ENABLED;
    process.env.PZD_PUBLIC_PROFILE_ENABLED = 'true';
    const before = await pool.query<{ n: number }>('SELECT count(*)::int AS n FROM player_public_profile');
    const page = await enrichLeaderboardRows(pool, 'bench-1', [
      {
        playerId: 'historical-player',
        score: 4,
        rank: 1,
        displayPosition: 1,
        onTimeAwarded: null,
        self: false,
      },
      {
        playerId: 'never-seen',
        score: 3,
        rank: 2,
        displayPosition: 2,
        onTimeAwarded: null,
        self: false,
      },
    ], true);
    const after = await pool.query<{ n: number }>('SELECT count(*)::int AS n FROM player_public_profile');
    if (previousFlag === undefined) delete process.env.PZD_PUBLIC_PROFILE_ENABLED;
    else process.env.PZD_PUBLIC_PROFILE_ENABLED = previousFlag;
    assert.equal(after.rows[0]!.n, before.rows[0]!.n);
    assert.equal(page[0]?.publicId, stablePublicId('historical-player'));
    assert.equal(page[0]?.score, 4);
    assert.equal(page[1]?.publicId, undefined);
    assert.equal(page[1]?.nickname?.length, 20);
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

async function explain(pool: pg.Pool, sql: string, params: readonly unknown[] = []): Promise<string> {
  const result = await pool.query<{ 'QUERY PLAN': string }>(`EXPLAIN (ANALYZE, BUFFERS) ${sql}`, params as unknown[]);
  return result.rows.map((row) => row['QUERY PLAN']).join('\n');
}

function executionMs(plan: string): number {
  const match = plan.match(/Execution Time: ([0-9.]+) ms/);
  assert.ok(match, plan);
  return Number(match[1]);
}
