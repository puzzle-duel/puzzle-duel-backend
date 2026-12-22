import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { mkdtemp, rm, writeFile, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { diagnosticRoute, safeDiagnosticErrorCode } from '../../src/diagnostics/http-correlation.mts';
import { isStagingRankedRoute } from '../../src/staging/staging-server.mts';
import { isAccountScopedReadPath } from '../../src/tournament/auth/tournament-http.mts';
import sharp from 'sharp';
import { AVATAR_MAX_EDGE, reencodeAvatar } from '../../src/tournament/profile/avatar-image.mts';
import {
  cooldownUntil,
  NICKNAME_POLICY_PROVISIONAL,
  nicknameKey,
  validateNickname,
} from '../../src/tournament/profile/nickname-policy.mts';
import {
  applyPublicIdentity,
  approvedVisibilityTermsVersion,
  avatarUgcEnabled,
  nextAvatarPublication,
  publicConsentProjection,
  customAvatarServed,
  visibilityConsentAccepted,
  detectImage,
  handlePublicProfileCall,
  PHOTO_REVIEW_TARGET_MS,
  PUBLIC_PROFILE_SQL,
  publicProfileEnabled,
  sweepUnreferencedAvatarFiles,
  showcasePresentation,
  stablePublicId,
  supportContact,
} from '../../src/tournament/profile/player-public-profile.mts';
import { publicProgressionProjection } from '../../src/tournament/progression/progression-awards.mts';
import { XP_PER_OFFICIAL_SERIES } from '../../src/tournament/progression/progression-math.mts';

test('nickname folds Turkish I pairs and rejects reserved or short names', () => {
  assert.equal(nicknameKey('İsim'), nicknameKey('isim'));
  assert.equal(nicknameKey('ISIM'), nicknameKey('ısım'));
  assert.deepEqual(validateNickname('Ada'), { ok: true, display: 'Ada', key: 'ada' });
  assert.equal(validateNickname('ab').ok, false);
  const reserved = validateNickname('admin');
  assert.equal(reserved.ok, false);
  if (!reserved.ok) {
    assert.equal(reserved.code, 'NICKNAME_RESERVED');
  }
  assert.equal(validateNickname('a'.repeat(21)).ok, false);
  assert.equal(validateNickname('bad\u0000name').ok, false);
  assert.equal(nicknameKey('\u0430dmin'), 'admin');
  assert.equal(validateNickname('\u0430dmin').ok, false);
  assert.equal(validateNickname('puzzle-duel').ok, false);
  assert.equal(validateNickname('adm1n').ok, false);
  assert.equal(validateNickname('ADMIN').ok, false);
  assert.equal(validateNickname('Admin').ok, false);
  assert.equal(validateNickname(`P-${'ab'.repeat(9)}`).ok, false);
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
      {
        playerId: 'c',
        score: 8,
        rank: 3,
        displayPosition: 3,
        onTimeAwarded: null,
        self: false,
      },
    ],
    new Map([
      ['a', { publicId: '11111111-1111-4111-8111-111111111111', nickname: 'Ada', avatarKey: 'avatar_02', avatarRevision: 1, customAvatar: false, providerPhotoUrl: null, hidden: false }],
      ['b', { publicId: '22222222-2222-4222-8222-222222222222', nickname: 'Bea', avatarKey: 'avatar_03', avatarRevision: 0, customAvatar: false, providerPhotoUrl: 'https://lh3.googleusercontent.com/a/ok', hidden: true }],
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
  assert.equal(rows[2]?.score, 8);
  assert.equal(rows[2]?.rank, 3);
  assert.equal(rows[2]?.publicId, undefined);
  assert.equal(rows[2]?.nickname?.length, 20);
  assert.equal(rows[2]?.nickname?.startsWith('P-'), true);
  assert.equal(stablePublicId('c'), stablePublicId('c'));
  assert.notEqual(stablePublicId('c'), stablePublicId('d'));
});

test('leaderboard progression fields are additive when identity is visible', () => {
  const pub = publicProgressionProjection(XP_PER_OFFICIAL_SERIES * 5);
  const rows = applyPublicIdentity(
    [{
      playerId: 'a',
      score: 1,
      rank: 1,
      displayPosition: 1,
      onTimeAwarded: null,
      self: false,
    }],
    new Map([
      ['a', {
        publicId: '11111111-1111-4111-8111-111111111111',
        nickname: 'Ada',
        avatarKey: 'avatar_01',
        avatarRevision: 0,
        customAvatar: false,
        providerPhotoUrl: null,
        hidden: false,
      }],
    ]),
    new Set(),
  );
  const withProgression = {
    ...rows[0]!,
    level: pub.level,
    frameTier: pub.frameTier,
  };
  assert.equal(withProgression.score, 1);
  assert.equal(withProgression.level, pub.level);
  assert.equal(withProgression.frameTier, pub.frameTier);
});

test('image sniff rejects svg and magic bytes are not a publishable avatar', async () => {
  assert.equal(detectImage(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"></svg>')), null);
  const jpeg = Buffer.alloc(64, 0);
  jpeg[0] = 0xff;
  jpeg[1] = 0xd8;
  jpeg[2] = 0xff;
  await assert.rejects(() => reencodeAvatar(jpeg));
  const png = await sharp({
    create: { width: 32, height: 16, channels: 3, background: { r: 20, g: 40, b: 60 } },
  }).png().toBuffer();
  const encoded = await reencodeAvatar(png);
  assert.ok(encoded.profile.length <= 80 * 1024);
  assert.ok(encoded.thumb.length <= 16 * 1024);
  const meta = await sharp(encoded.profile).metadata();
  assert.equal(meta.format, 'jpeg');
  assert.equal(meta.width, 256);
  assert.equal(meta.height, 256);
  assert.equal(meta.exif, undefined);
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
  assert.equal(isStagingRankedRoute(`/v1/players/${publicId}/avatar`, 'GET'), true);
  assert.equal(diagnosticRoute(`/v1/players/${publicId}/avatar`), 'public_profile_avatar');
  assert.equal(safeDiagnosticErrorCode('NICKNAME_TAKEN'), 'NICKNAME_TAKEN');
  assert.equal(safeDiagnosticErrorCode('Ada'), undefined);
  assert.match(PUBLIC_PROFILE_SQL.showcaseLimit, /LIMIT 3/);
  assert.match(PUBLIC_PROFILE_SQL.recordsLimit, /LIMIT 3/);
  assert.match(PUBLIC_PROFILE_SQL.leaderboardBatch, /ANY/);
  assert.equal(isStagingRankedRoute('/v1/profile/me/public-data', 'DELETE'), true);
  assert.equal(isStagingRankedRoute('/v1/profile/support', 'GET'), true);
  assert.equal(diagnosticRoute('/v1/moderation/reports'), 'public_profile_report');
  assert.equal(safeDiagnosticErrorCode('AVATAR_UGC_DISABLED'), 'AVATAR_UGC_DISABLED');
  assert.equal(safeDiagnosticErrorCode('MODERATION_FORBIDDEN'), 'MODERATION_FORBIDDEN');
});

test('public profile and avatar uploads stay disabled until explicitly enabled', () => {
  const previousProfile = process.env.PZD_PUBLIC_PROFILE_ENABLED;
  const previousUgc = process.env.PZD_AVATAR_UGC_ENABLED;
  const previousTerms = process.env.PZD_VISIBILITY_TERMS_VERSION;
  const previousSupport = process.env.PZD_SUPPORT_CONTACT;
  delete process.env.PZD_PUBLIC_PROFILE_ENABLED;
  delete process.env.PZD_AVATAR_UGC_ENABLED;
  delete process.env.PZD_VISIBILITY_TERMS_VERSION;
  delete process.env.PZD_SUPPORT_CONTACT;
  try {
    assert.equal(NICKNAME_POLICY_PROVISIONAL, false);
    assert.equal(AVATAR_MAX_EDGE, 4096);
    assert.equal(PHOTO_REVIEW_TARGET_MS, 24 * 60 * 60 * 1000);
    assert.equal(visibilityConsentAccepted('terms-v1', null, true), false);
    assert.equal(visibilityConsentAccepted('terms-v1', 'terms-v1', false), true);
    assert.equal(customAvatarServed({
      termsVersion: 'terms-v1',
      avatarKind: 'custom',
      env: { PZD_PUBLIC_PROFILE_ENABLED: 'true' },
    }), false);
    assert.equal(nextAvatarPublication({
      objectStatus: 'pending',
      action: 'dismiss',
      reviewDueAtMs: 0,
      nowMs: PHOTO_REVIEW_TARGET_MS,
    }), 'pending');
    assert.equal(nextAvatarPublication({
      objectStatus: 'pending',
      action: 'approve_avatar',
      reviewDueAtMs: 0,
      nowMs: PHOTO_REVIEW_TARGET_MS,
    }), 'pending');
    const hidden = publicConsentProjection({
      consented: false,
      nickname: 'Ada',
      publicId: '11111111-1111-4111-8111-111111111111',
      avatarKind: 'custom',
      avatarKey: 'avatar_07',
      termsVersion: 'terms-v1',
      showcase: [{ badgeId: 'loyalty' }],
      env: {
        PZD_PUBLIC_PROFILE_ENABLED: 'true',
        PZD_AVATAR_UGC_ENABLED: 'true',
        PZD_VISIBILITY_TERMS_VERSION: 'terms-v1',
      },
    });
    assert.equal(hidden.nickname.startsWith('P-'), true);
    assert.notEqual(hidden.nickname, 'Ada');
    assert.equal(hidden.avatarKey, 'avatar_01');
    assert.equal(hidden.avatarKind, 'bundled');
    assert.equal(hidden.customAvatarPublic, false);
    assert.equal(hidden.providerPhotoUrl, null);
    assert.deepEqual(hidden.showcase, []);
    assert.equal(publicProfileEnabled(), false);
    assert.equal(avatarUgcEnabled(), false);
    assert.equal(approvedVisibilityTermsVersion(), null);
    assert.equal(supportContact(), null);
    process.env.PZD_VISIBILITY_TERMS_VERSION = 'pzd-61-provisional-visibility-v1';
    assert.equal(approvedVisibilityTermsVersion(), null);
  } finally {
    restoreEnv('PZD_PUBLIC_PROFILE_ENABLED', previousProfile);
    restoreEnv('PZD_AVATAR_UGC_ENABLED', previousUgc);
    restoreEnv('PZD_VISIBILITY_TERMS_VERSION', previousTerms);
    restoreEnv('PZD_SUPPORT_CONTACT', previousSupport);
  }
});

test('guests and non-moderators cannot mutate public profile or resolve reports', async () => {
  const previous = process.env.PZD_PUBLIC_PROFILE_ENABLED;
  const previousModerators = process.env.PZD_MODERATOR_PLAYER_IDS;
  process.env.PZD_PUBLIC_PROFILE_ENABLED = 'true';
  delete process.env.PZD_MODERATOR_PLAYER_IDS;
  const pool = {
    async query() {
      throw new Error('public profile SQL must not run');
    },
  };
  try {
    const guest = await handlePublicProfileCall({
      pool: pool as never,
      playerId: 'guest',
      verified: false,
      method: 'PUT',
      path: '/v1/profile/me/avatar',
      body: Buffer.from('not-an-image'),
    });
    assert.equal(guest.status, 403);
    assert.deepEqual(guest.body, { error: 'RANKED_AUTH_REQUIRED' });
    const settings = await handlePublicProfileCall({
      pool: pool as never,
      playerId: 'guest',
      verified: false,
      method: 'PATCH',
      path: '/v1/profile/me/public-settings',
      body: Buffer.from('{}'),
    });
    assert.equal(settings.status, 403);
    const moderation = await handlePublicProfileCall({
      pool: pool as never,
      playerId: 'player',
      verified: true,
      method: 'POST',
      path: '/v1/moderation/reports/11111111-1111-4111-8111-111111111111/resolve',
      body: Buffer.from('{"action":"dismiss"}'),
    });
    assert.equal(moderation.status, 403);
    assert.deepEqual(moderation.body, { error: 'MODERATION_FORBIDDEN' });
    process.env.PZD_MODERATOR_PLAYER_IDS = 'mod-1';
    let queried = false;
    const closed = {
      async query() {
        queried = true;
        throw new Error('legacy approve must not query');
      },
    };
    const legacy = await handlePublicProfileCall({
      pool: closed as never,
      playerId: 'mod-1',
      verified: true,
      method: 'POST',
      path: '/v1/moderation/reports/11111111-1111-4111-8111-111111111111/resolve',
      body: Buffer.from('{"action":"approve_avatar"}'),
    });
    assert.equal(legacy.status, 400);
    assert.deepEqual(legacy.body, { error: 'MALFORMED_REQUEST' });
    assert.equal(queried, false);
  } finally {
    restoreEnv('PZD_PUBLIC_PROFILE_ENABLED', previous);
    restoreEnv('PZD_MODERATOR_PLAYER_IDS', previousModerators);
  }
});

test('public profile competition stays read-only and omits private identity fields', () => {
  const root = join(dirname(fileURLToPath(import.meta.url)), '../..');
  const profile = readFileSync(join(root, 'src/tournament/profile/player-public-profile.mts'), 'utf8');
  const league = readFileSync(join(root, 'src/tournament/league/league-store.mts'), 'utf8');
  const http = readFileSync(join(root, 'src/tournament/auth/tournament-http.mts'), 'utf8');
  assert.match(profile, /readPublicLeagueCompetition/);
  assert.match(profile, /RANKED_AUTH_REQUIRED/);
  assert.match(league, /export async function readPublicLeagueCompetition/);
  const competitionFn = league.slice(league.indexOf('export async function readPublicLeagueCompetition'));
  const competitionBody = competitionFn.slice(0, competitionFn.indexOf('export function newLotteryCommitment'));
  assert.doesNotMatch(competitionBody, /\b(INSERT|UPDATE|DELETE)\b/);
  assert.match(http, /zone: rows\[index\]\?\.zone/);
  assert.match(http, /payload\.self = enrichedSelf/);
  assert.match(http, /delete self\.playerId/);
  const publicFn = profile.slice(profile.indexOf('export async function readPublicPlayer'));
  assert.doesNotMatch(publicFn.slice(0, 2500), /email|apple_sub|google_sub|session_secret/);
});

test('orphan avatar files are removed and referenced files stay', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pzd61-avatar-'));
  const folder = 'a'.repeat(64);
  const keep = 'b'.repeat(32);
  const drop = 'c'.repeat(32);
  await mkdir(join(dir, folder), { recursive: true });
  await writeFile(join(dir, folder, keep), Buffer.from('keep'));
  await writeFile(join(dir, folder, `${keep}.thumb`), Buffer.from('keep-thumb'));
  await writeFile(join(dir, folder, drop), Buffer.from('drop'));
  await writeFile(join(dir, folder, `${drop}.thumb`), Buffer.from('drop-thumb'));
  const removed = await sweepUnreferencedAvatarFiles(dir, new Set([`${folder}/${keep}`]));
  assert.equal(removed, 2);
  await assert.rejects(() => rm(join(dir, folder, drop)));
  await rm(dir, { recursive: true, force: true });
});

function restoreEnv(name: string, value: string | undefined): void {
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
}
