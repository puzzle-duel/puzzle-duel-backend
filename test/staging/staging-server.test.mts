import { test } from 'node:test';
import assert from 'node:assert/strict';
import { stagingConfig, isStagingRankedRoute } from '../../src/staging/staging-server.mts';

const base = {
  PZD_RUNTIME_PROFILE: 'staging',
  PZD_STAGING_DATABASE_URL: 'postgresql://pzd_staging_app:placeholder@127.0.0.1:5432/pzd_staging',
};
test('staging binds to loopback and isolated database', () => {
  const config = stagingConfig(base);
  assert.equal(config.host, '127.0.0.1');
  assert.equal(config.port, 8787);
});
test('rejects non-loopback bind', () => {
  assert.throws(() => stagingConfig({ ...base, PZD_STAGING_HOST: '0.0.0.0' }));
});
test('rejects production or UAT databases', () => {
  assert.throws(() => stagingConfig({ ...base, PZD_STAGING_DATABASE_URL: 'postgresql://localhost:5432/pzd_ingress' }));
});
test('rejects ranked gate and automatic migrations', () => {
  assert.throws(() => stagingConfig({ ...base, PZD_RANKED_HTTP_ENABLED: 'true' }));
  assert.throws(() => stagingConfig({ ...base, PZD_UAT_APPLY_MIGRATIONS: '1' }));
});
test('recovery cannot opt in without authenticated staging tournament', () => {
  assert.throws(() => stagingConfig({
    ...base, PZD_STAGING_SAME_DEVICE_RECOVERY_ENABLED: 'true',
  }), /Staging recovery requires staging tournament/);
});

test('rejects missing runtime profile', () => {
  assert.throws(() => stagingConfig({ ...base, PZD_RUNTIME_PROFILE: undefined }));
});

test('guest auth remains disabled by default', () => {
  assert.equal(stagingConfig(base).guestAuthEnabled, false);
});
test('staging Apple audiences accept only the staging Bundle ID', () => {
  assert.deepEqual(stagingConfig(base).appleAudiences, []);
  const config = stagingConfig({
    ...base,
    PZD_STAGING_APPLE_AUDIENCES: 'app.puzzleduel.puzzleDuelMobile.staging',
  });
  assert.deepEqual(config.appleAudiences, ['app.puzzleduel.puzzleDuelMobile.staging']);
});
test('staging Apple audiences reject production Bundle ID and mixed lists', () => {
  assert.throws(() => stagingConfig({
    ...base,
    PZD_STAGING_APPLE_AUDIENCES: 'app.puzzleduel.puzzleDuelMobile',
  }));
  assert.throws(() => stagingConfig({
    ...base,
    PZD_STAGING_APPLE_AUDIENCES: 'app.puzzleduel.puzzleDuelMobile.staging,app.puzzleduel.puzzleDuelMobile',
  }));
});
test('guest auth requires explicit private key path and key ID', () => {
  assert.throws(() => stagingConfig({ ...base, PZD_STAGING_GUEST_AUTH_ENABLED: 'true' }));
  assert.throws(() => stagingConfig({
    ...base, PZD_STAGING_GUEST_AUTH_ENABLED: 'true',
    PZD_STAGING_GUEST_SIGNING_KEY_FILE: 'relative.pem',
    PZD_STAGING_GUEST_SIGNING_KID: 'staging-1',
  }));
  const config = stagingConfig({
    ...base, PZD_STAGING_GUEST_AUTH_ENABLED: 'true',
    PZD_STAGING_GUEST_SIGNING_KEY_FILE: '/etc/pzd/guest-private.pem',
    PZD_STAGING_GUEST_SIGNING_KID: 'staging-1',
  });
  assert.equal(config.guestAuthEnabled, true);
});


test('staging diagnostic report POST reaches authenticated ranked handler', () => {
  assert.equal(isStagingRankedRoute('/v1/diagnostics/reports', 'POST'), true);
  assert.equal(isStagingRankedRoute('/v1/diagnostics/reports', 'GET'), false);
  assert.equal(isStagingRankedRoute('/v1/diagnostics/reports-extra', 'POST'), false);
  assert.equal(isStagingRankedRoute('/v1/tournament/series/abc/commands', 'POST'), true);
  assert.equal(isStagingRankedRoute('/v1/tournament/session', 'POST'), false);
  assert.equal(isStagingRankedRoute('/v1/auth/guest', 'POST'), false);
  assert.equal(isStagingRankedRoute('/v1/wombo/sessions', 'POST'), true);
  assert.equal(isStagingRankedRoute('/v1/wombo/sessions', 'GET'), false);
  assert.equal(
    isStagingRankedRoute(
      '/v1/wombo/sessions/11111111-1111-4111-8111-111111111111/results',
      'POST',
    ),
    true,
  );
});

test('staging personal-records routes use exact method+path matching', () => {
  assert.equal(isStagingRankedRoute('/v1/profile/me/personal-records', 'GET'), true);
  assert.equal(
    isStagingRankedRoute('/v1/profile/me/personal-records/practice/sync', 'POST'),
    true,
  );
  // Wrong methods must not forward.
  assert.equal(isStagingRankedRoute('/v1/profile/me/personal-records', 'POST'), false);
  assert.equal(isStagingRankedRoute('/v1/profile/me/personal-records', 'PUT'), false);
  assert.equal(
    isStagingRankedRoute('/v1/profile/me/personal-records/practice/sync', 'GET'),
    false,
  );
  // No broad profile wildcard.
  assert.equal(isStagingRankedRoute('/v1/profile/me', 'GET'), false);
  assert.equal(isStagingRankedRoute('/v1/profile/me/personal-records/extra', 'GET'), false);
  assert.equal(isStagingRankedRoute('/v1/profile/me/personal-records-extra', 'GET'), false);
  assert.equal(
    isStagingRankedRoute('/v1/profile/me/personal-records/practice/sync/extra', 'POST'),
    false,
  );
  // Existing badge route remains forwarded.
  assert.equal(isStagingRankedRoute('/v1/profile/me/badges', 'GET'), true);
});

test('staging practice badge sync route uses exact method+path matching', () => {
  assert.equal(
    isStagingRankedRoute('/v1/profile/me/badges/practice/sync', 'POST'),
    true,
  );
  // Query string must not change path matching.
  assert.equal(
    isStagingRankedRoute('/v1/profile/me/badges/practice/sync?x=1', 'POST'),
    true,
  );
  for (const verb of ['GET', 'PUT', 'PATCH', 'DELETE']) {
    assert.equal(
      isStagingRankedRoute('/v1/profile/me/badges/practice/sync', verb),
      false,
      `unexpected forward for ${verb}`,
    );
  }
  assert.equal(
    isStagingRankedRoute('/v1/profile/me/badges/practice/sync/extra', 'POST'),
    false,
  );
  assert.equal(
    isStagingRankedRoute('/v1/profile/me/badges/practice', 'POST'),
    false,
  );
  assert.equal(
    isStagingRankedRoute('/v1/profile/me/badges-practice/sync', 'POST'),
    false,
  );
  // Adjacent existing routes remain functional.
  assert.equal(isStagingRankedRoute('/v1/profile/me/badges', 'GET'), true);
  assert.equal(isStagingRankedRoute('/v1/profile/me/personal-records', 'GET'), true);
  assert.equal(
    isStagingRankedRoute('/v1/profile/me/personal-records/practice/sync', 'POST'),
    true,
  );
});
