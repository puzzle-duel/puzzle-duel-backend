/**
 * PZD-63 ↔ PZD-64 PostgreSQL integration boundary.
 *
 * Proves trusted publication awards +100 exactly once even when hypothetical
 * gameplay-2.0 score / combo / ruleset noise accompanies the series. Does not
 * implement PZD-64.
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
  progressionAwardWire,
  progressionAwardWireForOfficialSeries,
} from '../../../src/tournament/progression/progression-awards.mts';
import { OFFICIAL_SERIES_SOURCE_TYPE } from '../../../src/tournament/progression/progression-flag.mts';
import { PROGRESSION_RULE_VERSION } from '../../../src/tournament/progression/progression-math.mts';

const databaseUrl = process.env.PZD_TEST_DATABASE_URL;
const inCi = process.env.CI === 'true' || process.env.GITHUB_ACTIONS === 'true';
if (inCi && !databaseUrl) {
  throw new Error('PZD_TEST_DATABASE_URL must be configured in CI — SKIPPED not accepted');
}
const describePg = databaseUrl ? describe : describe.skip;
const root = join(dirname(fileURLToPath(import.meta.url)), '../../..');

/** Hypothetical PZD-64 payload that must never mint or mutate XP. */
const PZD64_NOISE = {
  boardSize: '7x7',
  specialStoneTypes: ['joker', 'bomb', 'lightning', 'multiplier'],
  comboWaveCount: 5,
  waveMultiplier: 2,
  clientReportedScore: 999_999,
  rulesetVersion: 'gameplay-2.0.v4',
  generatorId: 'gen-v2',
  bonusMovesGranted: 3,
} as const;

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
  ).replace(/current_database\(\) <> 'pzd_staging'/g, `current_database() <> '${escaped}'`);
  const ddlOnly = sql.replace(/\nREVOKE ALL[\s\S]*$/m, '\n');
  await client.query(ddlOnly);
  await client.query(`
    CREATE TABLE IF NOT EXISTS public.tournament_daily_series_completion (
      series_id uuid PRIMARY KEY,
      player_id text NOT NULL,
      completed_at_ms bigint NOT NULL
    )
  `);
  // Side table holding future-style score noise — progression must ignore it.
  await client.query(`
    CREATE TABLE IF NOT EXISTS public.pzd64_score_noise_fixture (
      series_id uuid PRIMARY KEY,
      payload jsonb NOT NULL
    )
  `);
}

describePg('PZD-63/PZD-64 trusted publication PostgreSQL boundary', () => {
  const envOn = { ...process.env, PZD_PLAYER_PROGRESSION_ENABLED: 'true' };
  const trusted = { alreadyTrustedPublication: true as const };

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
      await admin.query('DROP TABLE IF EXISTS public.pzd64_score_noise_fixture CASCADE');
      await admin.query('DROP TABLE IF EXISTS public.player_progression_live_recovery CASCADE');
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
        await c.query('DROP TABLE IF EXISTS public.pzd64_score_noise_fixture CASCADE');
        await c.query('DROP TABLE IF EXISTS public.player_progression_live_recovery CASCADE');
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

  it('trusted series awards +100 once despite PZD-64 score/ruleset noise + replay', async (t) => {
    const pool = await withFreshSchema(t);
    const playerId = randomUUID();
    const seriesId = randomUUID();

    await pool.query(
      `INSERT INTO tournament_daily_series_completion (series_id, player_id, completed_at_ms)
       VALUES ($1::uuid, $2, $3)`,
      [seriesId, playerId, Date.now()],
    );
    await pool.query(
      `INSERT INTO pzd64_score_noise_fixture (series_id, payload) VALUES ($1::uuid, $2::jsonb)`,
      [seriesId, JSON.stringify(PZD64_NOISE)],
    );

    const first = await awardOfficialSeriesXp(pool, playerId, seriesId, {
      env: envOn,
      ...trusted,
      // Caller cannot invent a parallel economy via rule bump or score coupling.
      ruleVersion: PZD64_NOISE.rulesetVersion,
    });
    assert.equal(first?.granted, true);
    assert.equal(first?.xpDelta, 100);
    assert.equal(first?.totalXp, 100);
    assert.ok((first?.revision ?? 0) >= 1);
    assert.equal(first?.previousLevel, 1);
    assert.equal(first?.level, 2);

    const wire = progressionAwardWire(first);
    assert.ok(wire);
    assert.equal(wire!.ruleVersion, PROGRESSION_RULE_VERSION);
    assert.equal(wire!.sourceType, OFFICIAL_SERIES_SOURCE_TYPE);
    for (const banned of ['score', 'combo', 'stone', 'boardSize', 'generatorId']) {
      assert.equal(
        Object.keys(wire!).some((k) => k.toLowerCase().includes(banned.toLowerCase())),
        false,
      );
    }

    // Noise row still present; XP path did not read or mutate it.
    const noise = await pool.query<{ payload: unknown }>(
      `SELECT payload FROM pzd64_score_noise_fixture WHERE series_id=$1::uuid`,
      [seriesId],
    );
    assert.equal(noise.rowCount, 1);
    assert.equal((noise.rows[0]!.payload as { clientReportedScore: number }).clientReportedScore, 999_999);

    const replay = await awardOfficialSeriesXp(pool, playerId, seriesId, {
      env: envOn,
      ...trusted,
      ruleVersion: 'gameplay-2.0.v4-replay',
    });
    assert.equal(replay?.granted, false);
    assert.equal(replay?.duplicatePrevented, true);
    assert.equal(replay?.totalXp, 100);
    assert.equal(replay?.revision, first?.revision);

    const receipt = await progressionAwardWireForOfficialSeries(
      pool,
      playerId,
      seriesId,
      envOn,
    );
    assert.equal(receipt?.xpDelta, 100);
    assert.equal(receipt?.awardedTotalXP, 100);
    assert.equal(receipt?.revision, first?.revision);
    assert.equal(receipt?.ruleVersion, PROGRESSION_RULE_VERSION);

    const xp = await pool.query<{ xp: string; revision: string }>(
      `SELECT xp::text, revision::text FROM player_progression WHERE player_id=$1`,
      [playerId],
    );
    assert.equal(Number(xp.rows[0]!.xp), 100);
    assert.equal(Number(xp.rows[0]!.revision), first?.revision);

    const awards = await pool.query<{ n: string }>(
      `SELECT count(*)::text AS n FROM player_progression_award
       WHERE source_type=$1 AND source_id=$2`,
      [OFFICIAL_SERIES_SOURCE_TYPE, seriesId.toLowerCase()],
    );
    assert.equal(Number(awards.rows[0]!.n), 1);
  });

  it('second trusted series still +100; cumulative XP ignores score inflation', async (t) => {
    const pool = await withFreshSchema(t);
    const playerId = randomUUID();
    const s1 = randomUUID();
    const s2 = randomUUID();
    for (const seriesId of [s1, s2]) {
      await pool.query(
        `INSERT INTO tournament_daily_series_completion (series_id, player_id, completed_at_ms)
         VALUES ($1::uuid, $2, $3)`,
        [seriesId, playerId, Date.now()],
      );
      await pool.query(
        `INSERT INTO pzd64_score_noise_fixture (series_id, payload) VALUES ($1::uuid, $2::jsonb)`,
        [seriesId, JSON.stringify({ ...PZD64_NOISE, clientReportedScore: 1_500_000 })],
      );
    }

    const a = await awardOfficialSeriesXp(pool, playerId, s1, { env: envOn, ...trusted });
    const b = await awardOfficialSeriesXp(pool, playerId, s2, { env: envOn, ...trusted });
    assert.equal(a?.granted, true);
    assert.equal(b?.granted, true);
    assert.equal(b?.xpDelta, 100);
    assert.equal(b?.totalXp, 200);
    assert.equal(b?.revision, (a?.revision ?? 0) + 1);

    // Inflated client scores did not scale XP.
    assert.notEqual(b?.totalXp, PZD64_NOISE.clientReportedScore);
  });
});
