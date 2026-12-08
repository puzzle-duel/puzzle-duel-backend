/**
 * PZD-63 initial progression read paths against isolated PostgreSQL + HTTP handlers.
 * Requires PZD_TEST_DATABASE_URL. Never targets pzd_staging / production.
 * CI must configure the URL — SKIPPED is unacceptable in CI.
 *
 * Suite-scoped disposable DB (same helper as awards/pzd64) so parallel Node test
 * files cannot DROP/CREATE race or terminate this suite's pool mid-query.
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { after, before, describe, it } from 'node:test';
import pg from 'pg';

import { resetProviderPhotoColumnProbe } from '../../../src/staging/provider-photo.mts';
import {
  awardOfficialSeriesXp,
} from '../../../src/tournament/progression/progression-awards.mts';
import { resetProgressionSchemaProbe } from '../../../src/tournament/progression/progression-awards.mts';
import {
  handlePublicProfileCall,
  readOwnPublicSettings,
  resetPublicProfileSchemaProbes,
  stablePublicId,
} from '../../../src/tournament/profile/player-public-profile.mts';
import {
  createDisposableProgressionDatabase,
  destroyDisposableProgressionDatabase,
} from './progression-pg-isolation.mts';

const databaseUrl = process.env.PZD_TEST_DATABASE_URL;
const inCi = process.env.CI === 'true' || process.env.GITHUB_ACTIONS === 'true';
if (inCi && !databaseUrl) {
  throw new Error('PZD_TEST_DATABASE_URL must be configured in CI — SKIPPED not accepted');
}
const describePg = databaseUrl ? describe : describe.skip;
const root = join(dirname(fileURLToPath(import.meta.url)), '../../..');
const ISOLATED_DB = 'pzd_progression_read_paths_test';

function restoreEnv(key: string, previous: string | undefined): void {
  if (previous === undefined) delete process.env[key];
  else process.env[key] = previous;
}

function loadMigration(file: string, dbName: string): string {
  return readFileSync(join(root, 'migrations/staging', file), 'utf8')
    .replaceAll("current_database() <> 'pzd_staging'", `current_database() <> '${dbName}'`)
    .replaceAll(/^GRANT .*$/gm, '')
    .replaceAll(/^REVOKE .*pzd_app_runtime;$/gm, '');
}

describePg('PZD-63 progression read paths PostgreSQL + HTTP', { concurrency: 1 }, () => {
  let suiteAdmin: pg.Pool;
  let suitePool: pg.Pool;

  before(async () => {
    const created = await createDisposableProgressionDatabase(databaseUrl!, ISOLATED_DB);
    suiteAdmin = created.admin;
    suitePool = created.pool;
    suitePool.on('error', () => undefined);

    await suitePool.query(loadMigration('0012_player_public_profile.sql', ISOLATED_DB));
    await suitePool.query(loadMigration('0013_provider_photo_url.sql', ISOLATED_DB));
    await suitePool.query(loadMigration('0014_player_progression.sql', ISOLATED_DB));
    await suitePool.query(`
      CREATE TABLE IF NOT EXISTS public.tournament_daily_series_completion (
        series_id uuid PRIMARY KEY,
        player_id text NOT NULL,
        completed_at_ms bigint NOT NULL
      )
    `);
  });

  after(async () => {
    await destroyDisposableProgressionDatabase(suiteAdmin, suitePool, ISOLATED_DB);
  });

  it('initial Level 1 / revision 0 on GET with no progression writes; first award revision 1', async () => {
    const previousFlag = process.env.PZD_PLAYER_PROGRESSION_ENABLED;
    const previousProfile = process.env.PZD_PUBLIC_PROFILE_ENABLED;
    const previousTerms = process.env.PZD_VISIBILITY_TERMS_VERSION;
    process.env.PZD_PLAYER_PROGRESSION_ENABLED = 'true';
    process.env.PZD_PUBLIC_PROFILE_ENABLED = 'true';
    process.env.PZD_VISIBILITY_TERMS_VERSION = 'visibility-terms-v1';
    resetProgressionSchemaProbe();
    resetPublicProfileSchemaProbes();
    resetProviderPhotoColumnProbe();

    try {
      // Fresh progression ledger without DROP DATABASE mid-suite.
      await suitePool.query(
        'TRUNCATE player_progression_award, player_progression, tournament_daily_series_completion CASCADE',
      );

      const playerId = randomUUID();
      const http = await handlePublicProfileCall({
        pool: suitePool,
        playerId,
        verified: true,
        method: 'GET',
        path: '/v1/profile/me/public-settings',
        body: null,
      });
      assert.equal(http.status, 200);
      const body = http.body as {
        progression?: {
          level: number;
          totalXP: number;
          xpIntoLevel: number;
          xpRequiredForNextLevel: number;
          frameTier: string;
          revision: number;
        };
      };
      assert.deepEqual(body.progression, {
        level: 1,
        frameTier: 'neutral',
        totalXP: 0,
        xpIntoLevel: 0,
        xpRequiredForNextLevel: 100,
        ruleVersion: 'progression-001.v1',
        revision: 0,
      });

      const rows = await suitePool.query<{ n: number }>(
        'SELECT count(*)::int AS n FROM player_progression',
      );
      assert.equal(rows.rows[0]!.n, 0, 'GET must not INSERT player_progression');

      const awards = await suitePool.query<{ n: number }>(
        'SELECT count(*)::int AS n FROM player_progression_award',
      );
      assert.equal(awards.rows[0]!.n, 0);

      const own = await readOwnPublicSettings(suitePool, playerId, true, 1_700_000_000_000);
      assert.equal(own.progression?.revision, 0);
      assert.equal(own.progression?.level, 1);

      const seriesId = randomUUID();
      await suitePool.query(
        `INSERT INTO tournament_daily_series_completion (series_id, player_id, completed_at_ms)
         VALUES ($1::uuid, $2, $3)`,
        [seriesId, playerId, Date.now()],
      );
      const awarded = await awardOfficialSeriesXp(suitePool, playerId, seriesId, {
        env: process.env,
        alreadyTrustedPublication: true,
      });
      assert.ok(awarded?.granted);
      assert.equal(awarded?.revision, 1);
      assert.equal(awarded?.xpDelta, 100);
      assert.equal(awarded?.previousLevel, 1);
      assert.equal(awarded?.level, 2);

      const afterRead = await readOwnPublicSettings(suitePool, playerId, true, 1_700_000_000_001);
      assert.equal(afterRead.progression?.revision, 1);
      assert.equal(afterRead.progression?.totalXP, 100);
      assert.equal(afterRead.progression?.level, 2);

      const guest = await handlePublicProfileCall({
        pool: suitePool,
        playerId: 'guest',
        verified: false,
        method: 'GET',
        path: '/v1/profile/me/public-settings',
        body: null,
      });
      assert.equal(guest.status, 403);

      const publicId = stablePublicId(playerId);
      const publicHttp = await handlePublicProfileCall({
        pool: suitePool,
        playerId: randomUUID(),
        verified: true,
        method: 'GET',
        path: `/v1/players/${publicId}/profile`,
        body: null,
      });
      assert.equal(publicHttp.status, 200);
      assert.equal(
        Object.prototype.hasOwnProperty.call(publicHttp.body as object, 'progression'),
        false,
      );
    } finally {
      restoreEnv('PZD_PLAYER_PROGRESSION_ENABLED', previousFlag);
      restoreEnv('PZD_PUBLIC_PROFILE_ENABLED', previousProfile);
      restoreEnv('PZD_VISIBILITY_TERMS_VERSION', previousTerms);
      resetProgressionSchemaProbe();
      resetPublicProfileSchemaProbes();
      resetProviderPhotoColumnProbe();
    }
  });
});
