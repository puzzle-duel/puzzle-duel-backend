/**
 * PZD-63 initial progression read paths against isolated PostgreSQL + HTTP handlers.
 * Requires PZD_TEST_DATABASE_URL. Never targets pzd_staging / production.
 * CI must configure the URL — SKIPPED is unacceptable in CI.
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it } from 'node:test';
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

const databaseUrl = process.env.PZD_TEST_DATABASE_URL;
const inCi = process.env.CI === 'true' || process.env.GITHUB_ACTIONS === 'true';
if (inCi && !databaseUrl) {
  throw new Error('PZD_TEST_DATABASE_URL must be configured in CI — SKIPPED not accepted');
}
const describePg = databaseUrl ? describe : describe.skip;
const root = join(dirname(fileURLToPath(import.meta.url)), '../../..');
const isolatedName = 'pzd_progression_read_paths_test';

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

describePg('PZD-63 progression read paths PostgreSQL + HTTP', () => {
  it('initial Level 1 / revision 0 on GET with no progression writes; first award revision 1', async (t) => {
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
    const pool = new pg.Pool({ connectionString: url.toString(), max: 4 });
    t.after(async () => {
      await pool.end();
      await admin.query(
        `SELECT pg_terminate_backend(pid) FROM pg_stat_activity
         WHERE datname = $1 AND pid <> pg_backend_pid()`,
        [isolatedName],
      );
      await admin.query(`DROP DATABASE IF EXISTS ${isolatedName}`);
      await admin.end();
    });

    await pool.query(loadMigration('0012_player_public_profile.sql', isolatedName));
    await pool.query(loadMigration('0013_provider_photo_url.sql', isolatedName));
    await pool.query(loadMigration('0014_player_progression.sql', isolatedName));
    await pool.query(`
      CREATE TABLE IF NOT EXISTS public.tournament_daily_series_completion (
        series_id uuid PRIMARY KEY,
        player_id text NOT NULL,
        completed_at_ms bigint NOT NULL
      )
    `);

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
      const playerId = randomUUID();
      const http = await handlePublicProfileCall({
        pool,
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

      const rows = await pool.query<{ n: number }>(
        'SELECT count(*)::int AS n FROM player_progression',
      );
      assert.equal(rows.rows[0]!.n, 0, 'GET must not INSERT player_progression');

      const awards = await pool.query<{ n: number }>(
        'SELECT count(*)::int AS n FROM player_progression_award',
      );
      assert.equal(awards.rows[0]!.n, 0);

      // Direct read path parity with HTTP.
      const own = await readOwnPublicSettings(pool, playerId, true, 1_700_000_000_000);
      assert.equal(own.progression?.revision, 0);
      assert.equal(own.progression?.level, 1);

      const seriesId = randomUUID();
      await pool.query(
        `INSERT INTO tournament_daily_series_completion (series_id, player_id, completed_at_ms)
         VALUES ($1::uuid, $2, $3)`,
        [seriesId, playerId, Date.now()],
      );
      const awarded = await awardOfficialSeriesXp(pool, playerId, seriesId, {
        env: process.env,
        alreadyTrustedPublication: true,
      });
      assert.ok(awarded?.granted);
      assert.equal(awarded?.revision, 1);
      assert.equal(awarded?.xpDelta, 100);
      assert.equal(awarded?.previousLevel, 1);
      assert.equal(awarded?.level, 2);

      const after = await readOwnPublicSettings(pool, playerId, true, 1_700_000_000_001);
      assert.equal(after.progression?.revision, 1);
      assert.equal(after.progression?.totalXP, 100);
      assert.equal(after.progression?.level, 2);

      // Guest HTTP path remains blocked.
      const guest = await handlePublicProfileCall({
        pool,
        playerId: 'guest',
        verified: false,
        method: 'GET',
        path: '/v1/profile/me/public-settings',
        body: null,
      });
      assert.equal(guest.status, 403);

      // Public without consent omits progression.
      const publicId = stablePublicId(playerId);
      const publicHttp = await handlePublicProfileCall({
        pool,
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
