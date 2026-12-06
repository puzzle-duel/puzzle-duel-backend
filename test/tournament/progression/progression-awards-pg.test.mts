/**
 * PZD-63 progression award ledger against isolated PostgreSQL.
 * Requires PZD_TEST_DATABASE_URL. Never targets pzd_staging / production.
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it } from 'node:test';
import pg from 'pg';

import {
  awardOfficialSeriesXp,
  awardProgressionXp,
} from '../../../src/tournament/progression/progression-awards.mts';
import { OFFICIAL_SERIES_SOURCE_TYPE } from '../../../src/tournament/progression/progression-flag.mts';
import { PROGRESSION_RULE_VERSION } from '../../../src/tournament/progression/progression-math.mts';
import {
  backfillOfficialSeriesXpBatch,
  reconcileMissingOfficialSeriesAwards,
} from '../../../src/tournament/progression/progression-reconcile.mts';

const databaseUrl = process.env.PZD_TEST_DATABASE_URL;
const describePg = databaseUrl ? describe : describe.skip;
const root = join(dirname(fileURLToPath(import.meta.url)), '../../..');

function assertIsolatedTestDatabase(name: string): void {
  if (!name || name === 'pzd_staging' || /(?:^|_)(?:prod|production|live|staging)(?:$|_)/i.test(name)) {
    throw new Error(`REFUSING_DESTRUCTIVE_TEST_SETUP:${name}`);
  }
  if (!/^pzd_[a-z0-9_]*test[a-z0-9_]*$/i.test(name) && name !== 'pzd_ci') {
    throw new Error(`REFUSING_DESTRUCTIVE_TEST_SETUP:${name}`);
  }
}

async function applyProgressionMigration(client: pg.PoolClient, dbName: string): Promise<void> {
  const escaped = dbName.replace(/'/g, "''");
  const sql = readFileSync(
    join(root, 'migrations/staging/0014_player_progression.sql'),
    'utf8',
  )
    .replace(/current_database\(\) <> 'pzd_staging'/g, `current_database() <> '${escaped}'`);
  const ddlOnly = sql.replace(/\nREVOKE ALL[\s\S]*$/m, '\n');
  await client.query(ddlOnly);
  // Minimal F2-B completion stub for ownership verification (not full F2 schema).
  await client.query(`
    CREATE TABLE IF NOT EXISTS public.tournament_daily_series_completion (
      series_id uuid PRIMARY KEY,
      player_id text NOT NULL,
      completed_at_ms bigint NOT NULL
    )
  `);
}

async function seedCompletion(
  pool: pg.Pool,
  seriesId: string,
  playerId: string,
  completedAtMs = Date.now(),
): Promise<void> {
  await pool.query(
    `INSERT INTO tournament_daily_series_completion (series_id, player_id, completed_at_ms)
     VALUES ($1::uuid, $2, $3)
     ON CONFLICT (series_id) DO UPDATE SET
       player_id = EXCLUDED.player_id,
       completed_at_ms = EXCLUDED.completed_at_ms`,
    [seriesId, playerId, completedAtMs],
  );
}

async function countXp(pool: pg.Pool, playerId: string): Promise<number> {
  const row = await pool.query<{ xp: string }>(
    `SELECT xp::text FROM player_progression WHERE player_id = $1`,
    [playerId],
  );
  return row.rows[0] ? Number(row.rows[0].xp) : 0;
}

async function countAwardsForSource(pool: pg.Pool, seriesId: string): Promise<number> {
  const row = await pool.query<{ n: string }>(
    `SELECT count(*)::text AS n FROM player_progression_award
     WHERE source_type = $1 AND source_id = $2`,
    [OFFICIAL_SERIES_SOURCE_TYPE, seriesId],
  );
  return Number(row.rows[0]?.n ?? 0);
}

describePg('PZD-63 progression awards PostgreSQL lifecycle', () => {
  const envOn = { ...process.env, PZD_PLAYER_PROGRESSION_ENABLED: 'true' };
  const envOff = { ...process.env, PZD_PLAYER_PROGRESSION_ENABLED: 'false' };

  async function withFreshSchema(
    t: { after: (fn: () => Promise<void>) => void },
  ): Promise<pg.Pool> {
    const pool = new pg.Pool({ connectionString: databaseUrl, max: 8 });
    const admin = await pool.connect();
    let dbName = '';
    try {
      const db = await admin.query<{ current_database: string }>('SELECT current_database()');
      dbName = db.rows[0]!.current_database;
      assertIsolatedTestDatabase(dbName);
      await admin.query('DROP TABLE IF EXISTS public.player_progression_award CASCADE');
      await admin.query('DROP TABLE IF EXISTS public.player_progression CASCADE');
      await admin.query('DROP TABLE IF EXISTS public.tournament_daily_series_completion CASCADE');
      await applyProgressionMigration(admin, dbName);
    } finally {
      admin.release();
    }
    t.after(async () => {
      const c = await pool.connect();
      try {
        await c.query('DROP TABLE IF EXISTS public.player_progression_award CASCADE');
        await c.query('DROP TABLE IF EXISTS public.player_progression CASCADE');
        await c.query('DROP TABLE IF EXISTS public.tournament_daily_series_completion CASCADE');
      } finally {
        c.release();
        await pool.end();
      }
    });
    return pool;
  }

  it('exactly-once under concurrency, replay, and rule_version change', async (t) => {
    const pool = await withFreshSchema(t);
    const playerId = randomUUID();
    const seriesId = randomUUID();
    await seedCompletion(pool, seriesId, playerId);

    const first = await awardOfficialSeriesXp(pool, playerId, seriesId, {
      env: envOn,
      ruleVersion: PROGRESSION_RULE_VERSION,
    });
    assert.ok(first?.granted);
    assert.equal(first?.xpDelta, 100);
    assert.equal(await countXp(pool, playerId), 100);

    const dup = await awardOfficialSeriesXp(pool, playerId, seriesId, {
      env: envOn,
      ruleVersion: 'progression-001.v2-fake',
    });
    assert.equal(dup?.granted, false);
    assert.equal(dup?.duplicatePrevented, true);
    assert.equal(await countXp(pool, playerId), 100);
    assert.equal(await countAwardsForSource(pool, seriesId), 1);

    const concurrent = await Promise.all([
      awardOfficialSeriesXp(pool, playerId, seriesId, { env: envOn }),
      awardOfficialSeriesXp(pool, playerId, seriesId, { env: envOn }),
      awardOfficialSeriesXp(pool, playerId, seriesId, { env: envOn }),
    ]);
    assert.ok(concurrent.every((r) => r?.duplicatePrevented === true));
    assert.equal(await countXp(pool, playerId), 100);

    const flagOff = await awardOfficialSeriesXp(pool, playerId, randomUUID(), { env: envOff });
    assert.equal(flagOff, null);
  });

  it('rejects account-link remapped player_id for the same series (global unique)', async (t) => {
    const pool = await withFreshSchema(t);
    const original = randomUUID();
    const linked = randomUUID();
    const seriesId = randomUUID();
    await seedCompletion(pool, seriesId, original);

    const first = await awardOfficialSeriesXp(pool, original, seriesId, { env: envOn });
    assert.ok(first?.granted);
    assert.equal(await countXp(pool, original), 100);

    // Completion still owned by original; linked claim is ownership-rejected.
    const mismatched = await awardOfficialSeriesXp(pool, linked, seriesId, { env: envOn });
    assert.equal(mismatched?.granted, false);
    assert.equal(mismatched?.ownershipRejected, true);
    assert.equal(await countXp(pool, linked), 0);
    assert.equal(await countXp(pool, original), 100);

    // Even if completion row is rewritten to the linked account (link remap),
    // global (source_type, source_id) uniqueness still blocks a second XP grant.
    await seedCompletion(pool, seriesId, linked);
    const afterRemap = await awardOfficialSeriesXp(pool, linked, seriesId, {
      env: envOn,
      ruleVersion: 'progression-001.v9',
    });
    assert.equal(afterRemap?.granted, false);
    assert.equal(afterRemap?.duplicatePrevented, true);
    assert.equal(afterRemap?.awardedPlayerId, original);
    assert.equal(await countXp(pool, linked), 0);
    assert.equal(await countXp(pool, original), 100);
    assert.equal(await countAwardsForSource(pool, seriesId), 1);
  });

  it('requires authoritative F2-B completion and keeps insert+increment atomic', async (t) => {
    const pool = await withFreshSchema(t);
    const playerId = randomUUID();
    const seriesId = randomUUID();

    const missing = await awardOfficialSeriesXp(pool, playerId, seriesId, { env: envOn });
    assert.equal(missing?.granted, false);
    assert.equal(missing?.sourceMissing, true);
    assert.equal(await countXp(pool, playerId), 0);
    assert.equal(await countAwardsForSource(pool, seriesId), 0);

    await seedCompletion(pool, seriesId, playerId);
    const granted = await awardOfficialSeriesXp(pool, playerId, seriesId, { env: envOn });
    assert.ok(granted?.granted);
    assert.equal(await countXp(pool, playerId), 100);
    assert.equal(await countAwardsForSource(pool, seriesId), 1);

    // Direct generic path with official_series still verifies ownership.
    const again = await awardProgressionXp(pool, playerId, {
      sourceType: OFFICIAL_SERIES_SOURCE_TYPE,
      sourceId: seriesId,
      provenance: 'reconcile',
      ruleVersion: 'progression-001.v2',
    });
    assert.equal(again.duplicatePrevented, true);
    assert.equal(await countXp(pool, playerId), 100);
  });

  it('reconcile/backfill skip already-awarded series even after player remap', async (t) => {
    const pool = await withFreshSchema(t);
    const original = randomUUID();
    const linked = randomUUID();
    const seriesId = randomUUID();
    await seedCompletion(pool, seriesId, original);

    assert.ok(
      (await awardOfficialSeriesXp(pool, original, seriesId, { env: envOn }))?.granted,
    );

    await seedCompletion(pool, seriesId, linked);
    const reconcile = await reconcileMissingOfficialSeriesAwards(pool, {
      env: envOn,
      limit: 50,
    });
    assert.equal(reconcile.scanned, 0);
    assert.equal(reconcile.granted, 0);

    const backfill = await backfillOfficialSeriesXpBatch(pool, {
      env: envOn,
      limit: 50,
    });
    assert.equal(backfill.scanned, 0);
    assert.equal(await countXp(pool, linked), 0);
    assert.equal(await countXp(pool, original), 100);

    const freshSeries = randomUUID();
    await seedCompletion(pool, freshSeries, linked, Date.now() + 1);
    const after = await reconcileMissingOfficialSeriesAwards(pool, {
      env: envOn,
      limit: 50,
    });
    assert.equal(after.scanned, 1);
    assert.equal(after.granted, 1);
    assert.equal(await countXp(pool, linked), 100);
  });
});

if (!databaseUrl) {
  console.log(
    'SKIP: PZD-63 progression PG tests — set PZD_TEST_DATABASE_URL to an isolated pzd_*test* database.',
  );
}
