/**
 * PZD-61 provider-photo consent revoke + publication gate.
 * Isolated disposable DB only. Never touches pzd_staging.
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import pg from 'pg';
import {
  PROVIDER_PHOTO_VISIBILITY_TERMS_VERSION,
  patchOwnPublicSettings,
  readOwnPublicSettings,
  readPublicPlayer,
  resetPublicProfileSchemaProbes,
  stablePublicId,
} from '../../src/tournament/profile/player-public-profile.mts';
import {
  resetProviderPhotoColumnProbe,
} from '../../src/staging/provider-photo.mts';
import { softSyncGoogleProviderPhoto } from '../../src/staging/provider-photo.mts';

const databaseUrl = process.env.PZD_TEST_DATABASE_URL;
const describePg = databaseUrl ? test : test.skip;
const isolatedName = 'pzd_p61_photo_consent_test';

describePg('provider photo consent revoke and publication (PG + endpoint)', async () => {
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

  const previousProfile = process.env.PZD_PUBLIC_PROFILE_ENABLED;
  const previousTerms = process.env.PZD_VISIBILITY_TERMS_VERSION;
  process.env.PZD_PUBLIC_PROFILE_ENABLED = 'true';
  process.env.PZD_VISIBILITY_TERMS_VERSION = PROVIDER_PHOTO_VISIBILITY_TERMS_VERSION;

  try {
    const migration = readFileSync(
      new URL('../../migrations/staging/0012_player_public_profile.sql', import.meta.url),
      'utf8',
    )
      .replaceAll("current_database() <> 'pzd_staging'", `current_database() <> '${isolatedName}'`)
      .replaceAll(/^GRANT .*$/gm, '')
      .replaceAll(/^REVOKE .*pzd_app_runtime;$/gm, '');
    await pool.query(migration);
    const photoMigration = readFileSync(
      new URL('../../migrations/staging/0013_provider_photo_url.sql', import.meta.url),
      'utf8',
    )
      .replaceAll("current_database() <> 'pzd_staging'", `current_database() <> '${isolatedName}'`)
      .replaceAll(/^GRANT .*$/gm, '')
      .replaceAll(/^REVOKE .*pzd_app_runtime;$/gm, '');
    await pool.query(photoMigration);

    resetPublicProfileSchemaProbes();
    resetProviderPhotoColumnProbe();

    const playerId = randomUUID();
    const viewerId = randomUUID();
    await readOwnPublicSettings(pool, playerId, true, 1_700_000_000_000);
    await readOwnPublicSettings(pool, viewerId, true, 1_700_000_000_000);

    const sync = await softSyncGoogleProviderPhoto(
      pool,
      playerId,
      'https://lh3.googleusercontent.com/a/consent-pg',
    );
    assert.equal(sync, 'updated');
    const afterSync = await readOwnPublicSettings(pool, playerId, true, 1_700_000_000_000);
    assert.equal(afterSync.providerPhotoUrl, 'https://lh3.googleusercontent.com/a/consent-pg');

    const accepted = await patchOwnPublicSettings(pool, playerId, true, {
      profileRevision: afterSync.profileRevision,
      acceptVisibilityTerms: true,
      nickname: 'ConsentAda',
    });
    assert.equal(accepted.visibilityTermsAccepted, true);
    assert.equal(accepted.visibilityTermsVersion, PROVIDER_PHOTO_VISIBILITY_TERMS_VERSION);
    assert.equal(accepted.providerPhotoUrl, 'https://lh3.googleusercontent.com/a/consent-pg');
    assert.equal(accepted.nickname, 'ConsentAda');

    const publicBefore = await readPublicPlayer(
      pool,
      viewerId,
      stablePublicId(playerId),
      true,
    );
    assert.equal(publicBefore.providerPhotoUrl, 'https://lh3.googleusercontent.com/a/consent-pg');
    assert.equal(publicBefore.nickname, 'ConsentAda');

    const revoked = await patchOwnPublicSettings(pool, playerId, true, {
      profileRevision: accepted.profileRevision,
      acceptVisibilityTerms: false,
    });
    assert.equal(revoked.visibilityTermsAccepted, false);
    assert.equal(revoked.profileRevision, accepted.profileRevision + 1);

    const stored = await pool.query<{
      terms_version: string | null;
      profile_revision: number;
      provider_photo_url: string | null;
    }>(
      `SELECT terms_version, profile_revision, provider_photo_url
       FROM player_public_profile WHERE player_id = $1`,
      [playerId],
    );
    assert.equal(stored.rows[0]!.terms_version, null);
    assert.equal(stored.rows[0]!.profile_revision, revoked.profileRevision);
    // Metadata retained; public projection must hide it.
    assert.equal(stored.rows[0]!.provider_photo_url, 'https://lh3.googleusercontent.com/a/consent-pg');

    const publicAfter = await readPublicPlayer(
      pool,
      viewerId,
      stablePublicId(playerId),
      true,
    );
    assert.equal(publicAfter.providerPhotoUrl, null);
    assert.notEqual(publicAfter.nickname, 'ConsentAda');
    assert.equal(publicAfter.nickname.startsWith('P-'), true);

    // Legacy avatar-era consent must not republish provider photo.
    await pool.query(
      `UPDATE player_public_profile
       SET terms_version = 'legacy-avatar-terms-v1',
           profile_revision = profile_revision + 1
       WHERE player_id = $1`,
      [playerId],
    );
    process.env.PZD_VISIBILITY_TERMS_VERSION = 'legacy-avatar-terms-v1';
    const legacyPublic = await readPublicPlayer(
      pool,
      viewerId,
      stablePublicId(playerId),
      true,
    );
    assert.equal(legacyPublic.providerPhotoUrl, null);
  } finally {
    if (previousProfile === undefined) delete process.env.PZD_PUBLIC_PROFILE_ENABLED;
    else process.env.PZD_PUBLIC_PROFILE_ENABLED = previousProfile;
    if (previousTerms === undefined) delete process.env.PZD_VISIBILITY_TERMS_VERSION;
    else process.env.PZD_VISIBILITY_TERMS_VERSION = previousTerms;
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
