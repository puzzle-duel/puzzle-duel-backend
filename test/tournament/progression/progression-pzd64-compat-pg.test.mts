/**
 * PZD-63 ↔ PZD-64 PostgreSQL suite (suite-scoped disposable DB).
 *
 * Lower-level award helpers remain here only as smoke coverage.
 * Authoritative trusted publication + score variation lives in
 * `test/tournament/results/f2b-publication.test.mts`
 * (`PZD-63/PZD-64 XP on trusted F2-B publication`).
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, describe, it } from 'node:test';
import pg from 'pg';

import {
  awardOfficialSeriesXp,
  progressionAwardWire,
  progressionAwardWireForOfficialSeries,
} from '../../../src/tournament/progression/progression-awards.mts';
import { OFFICIAL_SERIES_SOURCE_TYPE } from '../../../src/tournament/progression/progression-flag.mts';
import { PROGRESSION_RULE_VERSION } from '../../../src/tournament/progression/progression-math.mts';
import {
  applyProgressionSchema,
  createDisposableProgressionDatabase,
  destroyDisposableProgressionDatabase,
  resetProgressionTables,
} from './progression-pg-isolation.mts';

const databaseUrl = process.env.PZD_TEST_DATABASE_URL;
const inCi = process.env.CI === 'true' || process.env.GITHUB_ACTIONS === 'true';
if (inCi && !databaseUrl) {
  throw new Error('PZD_TEST_DATABASE_URL must be configured in CI — SKIPPED not accepted');
}
const describePg = databaseUrl ? describe : describe.skip;
const ISOLATED_DB = 'pzd_progression_pzd64_test';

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

describePg('PZD-63/PZD-64 award helper smoke (disposable DB)', { concurrency: 1 }, () => {
  const envOn = { ...process.env, PZD_PLAYER_PROGRESSION_ENABLED: 'true' };
  const trusted = { alreadyTrustedPublication: true as const };

  let suiteAdmin: pg.Pool;
  let suitePool: pg.Pool;

  before(async () => {
    const created = await createDisposableProgressionDatabase(databaseUrl!, ISOLATED_DB);
    suiteAdmin = created.admin;
    suitePool = created.pool;
    suitePool.on('error', () => undefined);
  });

  after(async () => {
    await destroyDisposableProgressionDatabase(suiteAdmin, suitePool, ISOLATED_DB);
  });

  async function withFreshSchema(
    t: { after: (fn: () => Promise<void>) => void },
  ): Promise<pg.Pool> {
    const client = await suitePool.connect();
    try {
      await resetProgressionTables(client);
      await applyProgressionSchema(client, ISOLATED_DB, { scoreNoiseFixture: true });
    } finally {
      client.release();
    }
    t.after(async () => {
      const c = await suitePool.connect();
      try {
        await resetProgressionTables(c);
      } finally {
        c.release();
      }
    });
    return suitePool;
  }

  it('helper path awards +100 once with future-style rule bump ignored', async (t) => {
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
      ruleVersion: PZD64_NOISE.rulesetVersion,
    });
    assert.equal(first?.granted, true);
    assert.equal(first?.xpDelta, 100);
    assert.equal(progressionAwardWire(first)?.ruleVersion, PROGRESSION_RULE_VERSION);

    const replay = await awardOfficialSeriesXp(pool, playerId, seriesId, {
      env: envOn,
      ...trusted,
      ruleVersion: 'gameplay-2.0.v4-replay',
    });
    assert.equal(replay?.duplicatePrevented, true);
    assert.equal(replay?.totalXp, 100);

    const receipt = await progressionAwardWireForOfficialSeries(
      pool,
      playerId,
      seriesId,
      envOn,
    );
    assert.equal(receipt?.xpDelta, 100);
    assert.equal(receipt?.awardedTotalXP, 100);
    assert.equal(receipt?.sourceType, OFFICIAL_SERIES_SOURCE_TYPE);
  });
});
