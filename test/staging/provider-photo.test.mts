import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { test } from 'node:test';
import {
  validateGooglePictureUrl,
  softSyncGoogleProviderPhoto,
  resetProviderPhotoColumnProbe,
  GOOGLE_PICTURE_HOSTS,
  PROVIDER_PHOTO_SYNC_TIMEOUT_MS,
} from '../../src/staging/provider-photo.mts';
import {
  verifyProviderAssertion,
  type ProviderKey,
} from '../../src/staging/provider-token-verifier.mts';
import {
  handlePublicProfileCall,
  publicConsentProjection,
  PROVIDER_PHOTO_VISIBILITY_TERMS_VERSION,
  providerPhotoPublicationAllowed,
} from '../../src/tournament/profile/player-public-profile.mts';
import { safeDiagnosticErrorCode } from '../../src/diagnostics/http-correlation.mts';

test('validateGooglePictureUrl accepts allowlisted https hosts only', () => {
  assert.equal(
    validateGooglePictureUrl('https://lh3.googleusercontent.com/a/AAAA'),
    'https://lh3.googleusercontent.com/a/AAAA',
  );
  assert.equal(validateGooglePictureUrl('http://lh3.googleusercontent.com/a/x'), null);
  assert.equal(validateGooglePictureUrl('https://evil.example/a.png'), null);
  assert.equal(validateGooglePictureUrl('https://lh3.googleusercontent.com.evil/a'), null);
  assert.equal(
    validateGooglePictureUrl('https://user:pass@lh3.googleusercontent.com/a/x'),
    null,
  );
  assert.equal(
    validateGooglePictureUrl('https://lh3.googleusercontent.com/a/x?access_token=secret'),
    null,
  );
  assert.equal(validateGooglePictureUrl('not-a-url'), null);
  assert.equal(validateGooglePictureUrl(null), null);
  assert.equal(validateGooglePictureUrl('https://lh3.googleusercontent.com/' + 'a'.repeat(3000)), null);
  assert.ok(GOOGLE_PICTURE_HOSTS.has('lh3.googleusercontent.com'));
});

test('Google assertion exposes optional picture without failing auth validation', () => {
  const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const jwk = publicKey.export({ format: 'jwk' });
  const key: ProviderKey = { kid: 'test', kty: 'RSA', n: jwk.n!, e: jwk.e! };
  const now = 1700000000;
  const rawNonce = 'challenge-raw-value';
  const encode = (x: object) => Buffer.from(JSON.stringify(x)).toString('base64url');
  const token = (claims: Record<string, unknown>) => {
    const msg = encode({ alg: 'RS256', kid: 'test' }) + '.' + encode(claims);
    return msg + '.' + sign('RSA-SHA256', Buffer.from(msg), privateKey).toString('base64url');
  };
  const base = {
    iss: 'https://accounts.google.com',
    aud: 'test-app',
    sub: 'google-sub',
    iat: now - 10,
    exp: now + 300,
    nonce: rawNonce,
  };
  const withPicture = verifyProviderAssertion({
    provider: 'google',
    token: token({ ...base, picture: 'https://lh3.googleusercontent.com/a/ok' }),
    audiences: ['test-app'],
    keys: [key],
    expectedNonce: rawNonce,
    nowSeconds: now,
  });
  assert.equal(withPicture.provider, 'google');
  assert.equal(withPicture.subject, 'google-sub');
  assert.equal(withPicture.picture, 'https://lh3.googleusercontent.com/a/ok');

  const without = verifyProviderAssertion({
    provider: 'google',
    token: token(base),
    audiences: ['test-app'],
    keys: [key],
    expectedNonce: rawNonce,
    nowSeconds: now,
  });
  assert.equal(without.picture, null);

  const appleNonce = createHash('sha256').update(rawNonce, 'utf8').digest('hex');
  const apple = verifyProviderAssertion({
    provider: 'apple',
    token: token({
      iss: 'https://appleid.apple.com',
      aud: 'test-app',
      sub: 'apple-sub',
      iat: now - 10,
      exp: now + 300,
      nonce: appleNonce,
      picture: 'https://lh3.googleusercontent.com/a/ignored',
    }),
    audiences: ['test-app'],
    keys: [key],
    expectedNonce: rawNonce,
    nowSeconds: now,
  });
  assert.equal(apple.provider, 'apple');
  assert.equal(apple.picture, undefined);
});

test('retired avatar endpoints fail closed even when UGC flags are enabled', async () => {
  const previousProfile = process.env.PZD_PUBLIC_PROFILE_ENABLED;
  const previousUgc = process.env.PZD_AVATAR_UGC_ENABLED;
  process.env.PZD_PUBLIC_PROFILE_ENABLED = 'true';
  process.env.PZD_AVATAR_UGC_ENABLED = 'true';
  const pool = {
    async query() {
      throw new Error('retired avatar routes must not query');
    },
  };
  try {
    const put = await handlePublicProfileCall({
      pool: pool as never,
      playerId: 'player-1',
      verified: true,
      method: 'PUT',
      path: '/v1/profile/me/avatar',
      body: Buffer.from('ffd8ffe0', 'hex'),
    });
    assert.equal(put.status, 410);
    assert.deepEqual(put.body, { error: 'AVATAR_RETIRED' });

    const del = await handlePublicProfileCall({
      pool: pool as never,
      playerId: 'player-1',
      verified: true,
      method: 'DELETE',
      path: '/v1/profile/me/avatar',
      body: null,
    });
    assert.equal(del.status, 410);

    const get = await handlePublicProfileCall({
      pool: pool as never,
      playerId: 'player-1',
      verified: true,
      method: 'GET',
      path: '/v1/players/11111111-1111-4111-8111-111111111111/avatar',
      body: null,
    });
    assert.equal(get.status, 410);

    const mod = await handlePublicProfileCall({
      pool: pool as never,
      playerId: 'mod-1',
      verified: true,
      method: 'GET',
      path: '/v1/moderation/avatars',
      body: null,
    });
    assert.equal(mod.status, 410);
    assert.equal(safeDiagnosticErrorCode('AVATAR_RETIRED'), 'AVATAR_RETIRED');
  } finally {
    if (previousProfile === undefined) delete process.env.PZD_PUBLIC_PROFILE_ENABLED;
    else process.env.PZD_PUBLIC_PROFILE_ENABLED = previousProfile;
    if (previousUgc === undefined) delete process.env.PZD_AVATAR_UGC_ENABLED;
    else process.env.PZD_AVATAR_UGC_ENABLED = previousUgc;
  }
});

test('PATCH refuses avatarKey and client-supplied photo URLs', async () => {
  const previous = process.env.PZD_PUBLIC_PROFILE_ENABLED;
  process.env.PZD_PUBLIC_PROFILE_ENABLED = 'true';
  const pool = {
    async query() {
      throw new Error('rejected photo PATCH must not query');
    },
  };
  try {
    for (const body of [
      { profileRevision: 1, avatarKey: 'avatar_01' },
      { profileRevision: 1, providerPhotoUrl: 'https://lh3.googleusercontent.com/a/x' },
      { profileRevision: 1, photoUrl: 'https://evil.example/x.png' },
    ]) {
      const result = await handlePublicProfileCall({
        pool: pool as never,
        playerId: 'player-1',
        verified: true,
        method: 'PATCH',
        path: '/v1/profile/me/public-settings',
        body: Buffer.from(JSON.stringify(body)),
      });
      assert.equal(result.status, 400);
      assert.deepEqual(result.body, { error: 'AVATAR_RETIRED' });
    }
  } finally {
    if (previous === undefined) delete process.env.PZD_PUBLIC_PROFILE_ENABLED;
    else process.env.PZD_PUBLIC_PROFILE_ENABLED = previous;
  }
});

test('provider-photo consent version required; legacy avatar consent never publishes photo', () => {
  const base = {
    nickname: 'Ada',
    publicId: '11111111-1111-4111-8111-111111111111',
    avatarKind: 'bundled',
    avatarKey: 'avatar_01',
    providerPhotoUrl: 'https://lh3.googleusercontent.com/a/ok',
    showcase: [{ badgeId: 'loyalty' }],
  };
  assert.equal(providerPhotoPublicationAllowed('legacy-avatar-terms-v1'), false);
  assert.equal(providerPhotoPublicationAllowed(PROVIDER_PHOTO_VISIBILITY_TERMS_VERSION), true);
  const legacy = publicConsentProjection({
    ...base,
    consented: true,
    termsVersion: 'legacy-avatar-terms-v1',
  });
  assert.equal(legacy.providerPhotoUrl, null);
  assert.equal(legacy.nickname, 'Ada');
  const shown = publicConsentProjection({
    ...base,
    consented: true,
    termsVersion: PROVIDER_PHOTO_VISIBILITY_TERMS_VERSION,
  });
  assert.equal(shown.providerPhotoUrl, 'https://lh3.googleusercontent.com/a/ok');
  const hidden = publicConsentProjection({
    ...base,
    consented: false,
    termsVersion: PROVIDER_PHOTO_VISIBILITY_TERMS_VERSION,
  });
  assert.equal(hidden.providerPhotoUrl, null);
  assert.notEqual(hidden.nickname, 'Ada');
  assert.deepEqual(hidden.showcase, []);
});

test('softSyncGoogleProviderPhoto bounds latency and destroys hung clients', async () => {
  resetProviderPhotoColumnProbe();
  let released = 0;
  let destroyed = 0;
  const hangingPool = {
    async query() {
      return { rows: [{ ok: true }] };
    },
    async connect() {
      return {
        async query() {
          await new Promise((resolve) => setTimeout(resolve, 800));
          return { rowCount: 1, rows: [{ provider_photo_url: null, profile_revision: 1 }] };
        },
        release(destroy?: boolean) {
          released += 1;
          if (destroy) destroyed += 1;
        },
      };
    },
  };
  const started = Date.now();
  const result = await softSyncGoogleProviderPhoto(
    hangingPool as never,
    '11111111-1111-4111-8111-111111111111',
    'https://lh3.googleusercontent.com/a/ok',
    undefined,
    150,
  );
  const elapsed = Date.now() - started;
  assert.equal(result, 'failed');
  assert.ok(elapsed < 600, `expected bounded failure, took ${elapsed}ms`);
  assert.equal(released, 1);
  assert.equal(destroyed, 1);
  assert.ok(PROVIDER_PHOTO_SYNC_TIMEOUT_MS >= 1_000);
});

test('softSync late pool.connect after timeout destroys client and skips mutation', async () => {
  resetProviderPhotoColumnProbe();
  let connectStarted = 0;
  let released = 0;
  let destroyed = 0;
  let mutations = 0;
  type FakeClient = {
    query: (sql: string) => Promise<{ rowCount: number; rows: unknown[] }>;
    release: (destroy?: boolean) => void;
  };
  let resolveConnect!: (client: FakeClient) => void;
  const connectGate = new Promise<FakeClient>((resolve) => {
    resolveConnect = resolve;
  });

  const pool = {
    async query() {
      return { rows: [{ ok: true }] };
    },
    async connect() {
      connectStarted += 1;
      return connectGate;
    },
  };

  const syncPromise = softSyncGoogleProviderPhoto(
    pool as never,
    '11111111-1111-4111-8111-111111111111',
    'https://lh3.googleusercontent.com/a/late',
    undefined,
    80,
  );

  await new Promise((resolve) => setTimeout(resolve, 120));
  assert.equal(connectStarted, 1);

  resolveConnect({
    async query(sql: string) {
      mutations += 1;
      void sql;
      return { rowCount: 1, rows: [{ provider_photo_url: null, profile_revision: 1 }] };
    },
    release(destroy?: boolean) {
      released += 1;
      if (destroy) destroyed += 1;
    },
  });

  const result = await syncPromise;
  // Allow the abandoned connect continuation to settle.
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(result, 'failed');
  assert.equal(mutations, 0, 'late checkout must not run SQL mutation');
  assert.equal(released, 1);
  assert.equal(destroyed, 1);
});

test('auth-style checkout releases before optional photo sync under constrained pool', async () => {
  resetProviderPhotoColumnProbe();
  let inUse = 0;
  let peak = 0;
  const events: string[] = [];
  const pool = {
    async query() {
      return { rows: [{ ok: true }] };
    },
    async connect() {
      inUse += 1;
      peak = Math.max(peak, inUse);
      return {
        async query(sql: string) {
          if (typeof sql === 'string' && sql.includes('FOR UPDATE')) {
            await new Promise((resolve) => setTimeout(resolve, 40));
            return { rowCount: 1, rows: [{ provider_photo_url: null, profile_revision: 1 }] };
          }
          return { rowCount: 0, rows: [] };
        },
        release() {
          inUse -= 1;
        },
      };
    },
  };

  async function fakeLoginThenSoftSync(label: string, picture: string) {
    const authClient = await pool.connect();
    try {
      events.push(`${label}:auth-begin`);
      await authClient.query('BEGIN');
      await authClient.query('COMMIT');
      events.push(`${label}:auth-commit`);
    } finally {
      authClient.release();
      events.push(`${label}:auth-release`);
    }
    events.push(`${label}:sync-start`);
    const sync = await softSyncGoogleProviderPhoto(
      pool as never,
      '11111111-1111-4111-8111-111111111111',
      picture,
      undefined,
      500,
    );
    events.push(`${label}:sync-${sync}`);
    return sync;
  }

  const results = await Promise.all([
    fakeLoginThenSoftSync('a', 'https://lh3.googleusercontent.com/a/a'),
    fakeLoginThenSoftSync('b', 'https://lh3.googleusercontent.com/a/b'),
  ]);
  assert.ok(results.every((item) => item === 'updated' || item === 'failed'));
  assert.ok(peak <= 2, `pool peak ${peak}`);
  assert.equal(inUse, 0);
  const firstSync = events.findIndex((item) => item.endsWith(':sync-start'));
  const matchingRelease = events.slice(0, firstSync).filter((item) => item.endsWith(':auth-release'));
  assert.ok(matchingRelease.length >= 1, 'auth must release before first soft-sync');
});

test('constrained pool: concurrent soft-sync does not starve a second checkout', async () => {
  resetProviderPhotoColumnProbe();
  let inUse = 0;
  let peak = 0;
  let connects = 0;
  const pool = {
    async query() {
      return { rows: [{ ok: true }] };
    },
    async connect() {
      connects += 1;
      inUse += 1;
      peak = Math.max(peak, inUse);
      await new Promise((resolve) => setTimeout(resolve, 30));
      return {
        async query(sql: string) {
          if (typeof sql === 'string' && sql.includes('BEGIN')) return { rowCount: 0, rows: [] };
          if (typeof sql === 'string' && sql.includes('FOR UPDATE')) {
            return { rowCount: 1, rows: [{ provider_photo_url: null, profile_revision: 1 }] };
          }
          return { rowCount: 1, rows: [] };
        },
        release() {
          inUse -= 1;
        },
      };
    },
  };
  const playerA = '11111111-1111-4111-8111-111111111111';
  const playerB = '22222222-2222-4222-8222-222222222222';
  const results = await Promise.all([
    softSyncGoogleProviderPhoto(pool as never, playerA, 'https://lh3.googleusercontent.com/a/a', undefined, 1_000),
    softSyncGoogleProviderPhoto(pool as never, playerB, 'https://lh3.googleusercontent.com/a/b', undefined, 1_000),
  ]);
  assert.ok(results.every((item) => item === 'updated' || item === 'failed' || item === 'unchanged'));
  assert.equal(connects, 2);
  assert.ok(peak <= 2);
  assert.equal(inUse, 0);
});

test('validateGooglePictureUrl rejects non-443 ports and redirect-shaped queries', () => {
  assert.equal(
    validateGooglePictureUrl('https://lh3.googleusercontent.com:8443/a/x'),
    null,
  );
  assert.equal(
    validateGooglePictureUrl('https://lh3.googleusercontent.com/a/x?redirect=https://evil'),
    null,
  );
});
