import assert from 'node:assert/strict';
import { test } from 'node:test';
import { diagnosticRoute, safeDiagnosticErrorCode } from '../../src/diagnostics/http-correlation.mts';
import { isStagingRankedRoute } from '../../src/staging/staging-server.mts';
import { isAccountScopedReadPath } from '../../src/tournament/auth/tournament-http.mts';
import {
  cooldownUntil,
  nicknameKey,
  validateNickname,
} from '../../src/tournament/profile/nickname-policy.mts';
import {
  applyPublicIdentity,
  detectImage,
  PUBLIC_PROFILE_SQL,
  showcasePresentation,
} from '../../src/tournament/profile/player-public-profile.mts';

test('nickname folds Turkish I pairs and rejects reserved or short names', () => {
  assert.equal(nicknameKey('İsim'), nicknameKey('isim'));
  assert.equal(nicknameKey('ISIM'), nicknameKey('ısım'));
  assert.deepEqual(validateNickname('Ada'), { ok: true, display: 'Ada', key: 'ada' });
  assert.equal(validateNickname('ab').ok, false);
  assert.equal(validateNickname('admin').ok, false);
  if (!validateNickname('admin').ok) {
    assert.equal(validateNickname('admin').code, 'NICKNAME_RESERVED');
  }
  assert.equal(validateNickname('a'.repeat(21)).ok, false);
  assert.equal(validateNickname('bad\u0000name').ok, false);
  const first = cooldownUntil(0, null, 1_000);
  assert.equal(first, null);
  const active = cooldownUntil(1, 0, 1_000);
  assert.equal(active, 7 * 24 * 60 * 60 * 1000);
});

test('leaderboard identity is additive and does not change rank or score', () => {
  const rows = applyPublicIdentity(
    [
      {
        playerId: 'a',
        score: 10,
        rank: 1,
        displayPosition: 1,
        onTimeAwarded: true,
        self: false,
      },
      {
        playerId: 'b',
        score: 9,
        rank: 2,
        displayPosition: 2,
        onTimeAwarded: false,
        self: true,
      },
    ],
    new Map([
      ['a', { publicId: '11111111-1111-4111-8111-111111111111', nickname: 'Ada', avatarKey: 'avatar_02', hidden: false }],
      ['b', { publicId: '22222222-2222-4222-8222-222222222222', nickname: 'Bea', avatarKey: 'avatar_03', hidden: true }],
    ]),
    new Set(['a']),
  );
  assert.equal(rows[0]?.score, 10);
  assert.equal(rows[0]?.rank, 1);
  assert.equal(rows[0]?.identityHidden, true);
  assert.equal('publicId' in (rows[0] ?? {}), false);
  assert.equal(rows[1]?.score, 9);
  assert.equal(rows[1]?.nickname, 'Bea');
  assert.equal(rows[1]?.self, true);
});

test('image sniff rejects svg and accepts jpeg magic', () => {
  assert.equal(detectImage(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"></svg>')), null);
  const jpeg = Buffer.alloc(16, 0);
  jpeg[0] = 0xff;
  jpeg[1] = 0xd8;
  jpeg[2] = 0xff;
  assert.equal(detectImage(jpeg), 'image/jpeg');
});

test('showcase presentation does not label practice badges as tournament records', () => {
  assert.equal(showcasePresentation('practice_master'), 'practice');
  assert.equal(showcasePresentation('loyalty'), 'activity');
  assert.equal(showcasePresentation('on_time'), 'tournament');
});

test('public profile routes stay account-scoped and privacy-safe', () => {
  const publicId = '11111111-1111-4111-8111-111111111111';
  assert.equal(isAccountScopedReadPath('/v1/profile/me/public-settings'), true);
  assert.equal(isAccountScopedReadPath(`/v1/players/${publicId}/profile`), true);
  assert.equal(isStagingRankedRoute('/v1/profile/me/public-settings', 'GET'), true);
  assert.equal(isStagingRankedRoute('/v1/profile/me/public-settings', 'PUT'), false);
  assert.equal(isStagingRankedRoute('/v1/profile/me/avatar', 'PUT'), true);
  assert.equal(isStagingRankedRoute(`/v1/players/${publicId}/reports`, 'POST'), true);
  assert.equal(isStagingRankedRoute(`/v1/players/${publicId}/block`, 'PUT'), true);
  assert.equal(isStagingRankedRoute(`/v1/players/${publicId}/profile`, 'POST'), false);
  assert.equal(diagnosticRoute(`/v1/players/${publicId}/profile?x=1`), 'public_profile');
  assert.equal(diagnosticRoute('/v1/profile/me/avatar'), 'public_profile_avatar');
  assert.equal(diagnosticRoute(`/v1/players/${publicId}/reports`), 'public_profile_report');
  assert.equal(diagnosticRoute(`/v1/players/${publicId}/block`), 'public_profile_block');
  assert.equal(safeDiagnosticErrorCode('NICKNAME_TAKEN'), 'NICKNAME_TAKEN');
  assert.equal(safeDiagnosticErrorCode('Ada'), undefined);
  assert.match(PUBLIC_PROFILE_SQL.showcaseLimit, /LIMIT 3/);
  assert.match(PUBLIC_PROFILE_SQL.recordsLimit, /LIMIT 3/);
  assert.match(PUBLIC_PROFILE_SQL.leaderboardBatch, /ANY/);
});
