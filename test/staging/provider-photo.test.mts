import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { test } from 'node:test';
import {
  validateGooglePictureUrl,
  GOOGLE_PICTURE_HOSTS,
} from '../../src/staging/provider-photo.mts';
import {
  verifyProviderAssertion,
  type ProviderKey,
} from '../../src/staging/provider-token-verifier.mts';
import {
  handlePublicProfileCall,
  publicConsentProjection,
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

test('consent revocation hides provider photo in public projection', () => {
  const base = {
    nickname: 'Ada',
    publicId: '11111111-1111-4111-8111-111111111111',
    avatarKind: 'bundled',
    avatarKey: 'avatar_01',
    providerPhotoUrl: 'https://lh3.googleusercontent.com/a/ok',
    termsVersion: 'terms-v1',
    showcase: [{ badgeId: 'loyalty' }],
  };
  const shown = publicConsentProjection({ ...base, consented: true });
  assert.equal(shown.providerPhotoUrl, 'https://lh3.googleusercontent.com/a/ok');
  assert.equal(shown.nickname, 'Ada');
  const hidden = publicConsentProjection({ ...base, consented: false });
  assert.equal(hidden.providerPhotoUrl, null);
  assert.notEqual(hidden.nickname, 'Ada');
  assert.deepEqual(hidden.showcase, []);
});
