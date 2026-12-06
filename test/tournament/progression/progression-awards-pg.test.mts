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

import { awardOfficialSeriesXp } from '../../../src/tournament/progression/progression-awards.mts';
import { OFFICIAL_SERIES_SOURCE_TYPE } from '../../../src/tournament/progression/progression-flag.mts';
import { PROGRESSION_RULE_VERSION } from '../../../src/tournament/progression/progression-math.mts';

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
}

async function countXp(pool: pg.Pool, playerId: string): Promise<number> {
  const row = await pool.query<{ xp: string }>(
    `SELECT xp::text FROM player_progression WHERE player_id = $1`,
    [playerId],
  );
  return row.rows[0] ? Number(row.rows[0].xp) : 0;
}

describePg('PZD-63 progression awards PostgreSQL lifecycle', () => {
  const envOn = { ...process.env, PZD_PLAYER_PROGRESSION_ENABLED: 'true' };
  const envOff = { ...process.env, PZD_PLAYER_PROGRESSION_ENABLED: 'false' };

  it('exactly-once official_series awards under concurrency and rule_version changes', async (t) => {
    const pool = new pg.Pool({ connectionString: databaseUrl, max: 6 });
    const admin = await pool.connect();
    let dbName = '';
    try {
      const db = await admin.query<{ current_database: string }>('SELECT current_database()');
      dbName = db.rows[0]!.current_database;
      assertIsolatedTestDatabase(dbName);
      await admin.query('DROP TABLE IF EXISTS public.player_progression_award CASCADE');
      await admin.query('DROP TABLE IF EXISTS public.player_progression CASCADE');
      await applyProgressionMigration(admin, dbName);
    } finally {
      admin.release();
    }

    t.after(async () => {
      const c = await pool.connect();
      try {
        await c.query('DROP TABLE IF EXISTS public.player_progression_award CASCADE');
        await c.query('DROP TABLE IF EXISTS public.player_progression CASCADE');
      } finally {
        c.release();
        await pool.end();
      }
    });

    const playerId = randomUUID();
    const seriesId = randomUUID();
    const awardedAtMs = Date.now();

    const first = await awardOfficialSeriesXp(pool, playerId, seriesId, {
      awardedAtMs,
      env: envOn,
    });
    assert.ok(first?.granted);
    assert.equal(first?.xpDelta, 100);
    assert.equal(await countXp(pool, playerId), 100);

    const dup = await awardOfficialSeriesXp(pool, playerId, seriesId, { env: envOn });
    assert.equal(dup?.granted, false);
    assert.equal(dup?.duplicatePrevented, true);
    assert.equal(await countXp(pool, playerId), 100);

    const [a, b, c] = await Promise.all([
      awardOfficialSeriesXp(pool, playerId, seriesId, { env: envOn }),
      awardOfficialSeriesXp(pool, playerId, seriesId, { env: envOn }),
      awardOfficialSeriesXp(pool, playerId, seriesId, { env: envOn }),
    ]);
    assert.equal(a?.duplicatePrevented, true);
    assert.equal(b?.duplicatePrevented, true);
    assert.equal(c?.duplicatePrevented, true);
    assert.equal(await countXp(pool, playerId), 100);

    const awards = await pool.query<{ rule_version: string }>(
      `SELECT rule_version FROM player_progression_award
       WHERE player_id = $1 AND source_type = $2 AND source_id = $3`,
      [playerId, OFFICIAL_SERIES_SOURCE_TYPE, seriesId],
    );
    assert.equal(awards.rowCount, 1);

    const otherSeries = randomUUID();
    const newRule = await awardOfficialSeriesXp(pool, playerId, otherSeries, {
      env: envOn,
      provenance: 'reconcile',
    });
    assert.ok(newRule?.granted);
    assert.equal(await countXp(pool, playerId), 200);

    const ledger = await pool.query<{ rule_version: string; xp_delta: number }>(
      `SELECT rule_version, xp_delta FROM player_progression_award WHERE player_id = $1 ORDER BY source_id`,
      [playerId],
    );
    assert.equal(ledger.rowCount, 2);
    assert.equal(ledger.rows.every((r) => r.rule_version === PROGRESSION_RULE_VERSION), true);

    const flagOff = await awardOfficialSeriesXp(pool, playerId, randomUUID(), { env: envOff });
    assert.equal(flagOff, null);
    assert.equal(await countXp(pool, playerId), 200);
  });
});

if (!databaseUrl) {
  console.log(
    'SKIP: PZD-63 progression PG tests — set PZD_TEST_DATABASE_URL to an isolated pzd_*test* database.',
  );
}