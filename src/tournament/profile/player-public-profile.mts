/**
 * PZD-61 public profile reads and self edits.
 * Leaderboard reads never write. Profile views never write.
 * Provider photo is read-only Google OIDC picture metadata (nullable URL).
 * Legacy UGC avatar upload/binary/moderation routes are retired fail-closed.
 */
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { mkdir, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import { insertPublicIdentity, stablePublicId, systemNickname } from './public-id.mts';
import { providerPhotoColumnPresent } from '../../staging/provider-photo.mts';
import type pg from 'pg';
import { hasVerifiedLeagueHotPath } from '../verification/staging-verification-api.mts';
import { BADGE_IDS, GUEST_ELIGIBLE_BADGES, resolvePrestige, type BadgeId } from '../badges/badge-catalogue.mts';
import { DEFAULT_BADGE_THRESHOLDS } from '../badges/badge-catalogue.mts';
import {
  TOURNAMENT_GENERATOR_VERSION,
  TOURNAMENT_RULES_VERSION,
} from '../results/player-personal-records.mts';
import {
  cooldownUntil,
  NICKNAME_COOLDOWN_MS,
  NICKNAME_POLICY_PROVISIONAL,
  validateNickname,
} from './nickname-policy.mts';
import { playerProgressionEnabled } from '../progression/progression-flag.mts';
import {
  privateProgressionProjection,
  publicProgressionProjection,
  progressionSchemaPresent,
  readPlayerProgression,
  readPlayerProgressionBatch,
} from '../progression/progression-awards.mts';
import type { ProfileFrameTier } from '../progression/progression-math.mts';
import {
  leagueSchemaReady,
  readPlayerLeagueMembership,
  readPublicLeagueCompetition,
} from '../league/league-store.mts';

export { stablePublicId };

export const BUNDLED_AVATAR_KEYS = [
  'avatar_01', 'avatar_02', 'avatar_03', 'avatar_04',
  'avatar_05', 'avatar_06', 'avatar_07', 'avatar_08',
  'avatar_09', 'avatar_10', 'avatar_11', 'avatar_12',
] as const;

export const DEFAULT_AVATAR_KEY = 'avatar_01';
/** Not an approved legal text. Mutations require PZD_VISIBILITY_TERMS_VERSION. */
export const VISIBILITY_TERMS_VERSION_UNAPPROVED = 'pzd-61-provisional-visibility-v1';
/** Explicit provider-photo publication consent. Legacy avatar-era terms never authorize photos. */
export const PROVIDER_PHOTO_VISIBILITY_TERMS_VERSION = 'pzd-61-provider-photo-visibility-v1';
export const AVATAR_MAX_BYTES = 5 * 1024 * 1024;
/** Owner-approved 2026-12-03: 3 gallery uploads per account per 24 hours. */
const AVATAR_UPLOADS_PER_DAY = 3;
/** Manual review target. Photos stay unpublished until a moderator acts. */
export const PHOTO_REVIEW_TARGET_MS = 24 * 60 * 60 * 1000;
const AVATAR_WINDOW_MS = 24 * 60 * 60 * 1000;
const PUBLIC_ID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

const REPORT_REASONS = new Set([
  'harassment',
  'cheating',
  'inappropriate_image',
  'inappropriate_name',
  'other',
]);

export class PublicProfileError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(status: number, code: string) {
    super(code);
    this.status = status;
    this.code = code;
  }
}

export type ShowcasePresentation = 'practice' | 'activity' | 'tournament';

export function showcasePresentation(badgeId: BadgeId): ShowcasePresentation {
  if (badgeId === 'practice_master') return 'practice';
  if (badgeId === 'loyalty' || badgeId === 'unstoppable') return 'activity';
  return 'tournament';
}

export function publicProfileEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.PZD_PUBLIC_PROFILE_ENABLED === 'true';
}

export function avatarUgcEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return publicProfileEnabled(env) && env.PZD_AVATAR_UGC_ENABLED === 'true';
}

/** Stored acceptance must match the configured wording. A past due time never grants it. */
export function visibilityConsentAccepted(
  stored: string | null,
  approved: string | null,
  acceptingNow: boolean,
): boolean {
  if (approved === null) return false;
  return stored === approved || acceptingNow;
}

/**
 * Provider photo publication requires the explicit provider-photo consent version.
 * A legacy avatar-era acceptance (or any other terms string) never authorizes photos,
 * even when nickname/showcase consent is otherwise considered accepted.
 */
export function providerPhotoPublicationAllowed(termsVersion: string | null): boolean {
  return termsVersion === PROVIDER_PHOTO_VISIBILITY_TERMS_VERSION;
}

/**
 * reviewDueAtMs is accepted so callers cannot treat the deadline as a publish
 * signal. A user report never publishes a photo. Publication is only
 * resolveAvatarReview for the exact object id and revision.
 */
export function nextAvatarPublication(input: {
  objectStatus: 'pending' | 'approved' | null;
  action: string;
  reviewDueAtMs: number;
  nowMs: number;
}): 'pending' | 'approved' | 'removed' {
  void input.reviewDueAtMs;
  void input.nowMs;
  if (input.action === 'remove_avatar' && input.objectStatus !== null) return 'removed';
  if (input.objectStatus === 'approved' && input.action !== 'remove_avatar') return 'approved';
  return 'pending';
}

/** Public surfaces keep the system nickname and omit chosen showcase / photo without current consent. */
export function publicConsentProjection(input: {
  consented: boolean;
  nickname: string;
  publicId: string;
  avatarKind: string;
  avatarKey: string;
  providerPhotoUrl?: string | null;
  termsVersion: string | null;
  showcase: readonly unknown[];
  env?: NodeJS.ProcessEnv;
}): {
  nickname: string;
  avatarKey: string;
  avatarKind: 'bundled' | 'custom';
  customAvatarPublic: boolean;
  providerPhotoUrl: string | null;
  showcase: readonly unknown[];
} {
  // UGC custom avatars are retired — never project customAvatarPublic.
  void input.avatarKind;
  void input.env;
  const photo = input.consented
    && providerPhotoPublicationAllowed(input.termsVersion)
    && typeof input.providerPhotoUrl === 'string'
    && input.providerPhotoUrl.startsWith('https://')
    ? input.providerPhotoUrl
    : null;
  return {
    nickname: input.consented ? input.nickname : systemNickname(input.publicId).display,
    avatarKey: input.consented ? input.avatarKey : DEFAULT_AVATAR_KEY,
    avatarKind: 'bundled',
    customAvatarPublic: false,
    providerPhotoUrl: photo,
    showcase: input.consented ? input.showcase : [],
  };
}

export function customAvatarServed(input: {
  termsVersion: string | null;
  avatarKind: string;
  env?: NodeJS.ProcessEnv;
}): boolean {
  const env = input.env ?? process.env;
  return input.avatarKind === 'custom'
    && avatarUgcEnabled(env)
    && visibilityConsentAccepted(input.termsVersion, approvedVisibilityTermsVersion(env), false);
}

export function approvedVisibilityTermsVersion(env: NodeJS.ProcessEnv = process.env): string | null {
  const value = env.PZD_VISIBILITY_TERMS_VERSION?.trim() ?? '';
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{2,63}$/.test(value)) return null;
  if (value === VISIBILITY_TERMS_VERSION_UNAPPROVED) return null;
  return value;
}

export function supportContact(env: NodeJS.ProcessEnv = process.env): string | null {
  const value = env.PZD_SUPPORT_CONTACT?.trim() ?? '';
  if (!/^[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}$/.test(value)) return null;
  return value;
}

export function isModerator(playerId: string, env: NodeJS.ProcessEnv = process.env): boolean {
  const allowed = (env.PZD_MODERATOR_PLAYER_IDS ?? '')
    .split(',')
    .map((item) => item.trim())
    .filter((item) => item.length > 0);
  return allowed.includes(playerId);
}

export function isPublicProfilePath(path: string): boolean {
  if (
    path === '/v1/profile/me/public-settings' ||
    path === '/v1/profile/me/avatar' ||
    path === '/v1/profile/me/blocks' ||
    path === '/v1/profile/me/public-data' ||
    path === '/v1/profile/support' ||
    path === '/v1/moderation/reports' ||
    path === '/v1/moderation/avatars'
  ) {
    return true;
  }
  return /^\/v1\/players\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\/(?:profile|reports|block|avatar)$/.test(path)
    || /^\/v1\/moderation\/avatars\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}(?:\/resolve)?$/.test(path)
    || /^\/v1\/moderation\/reports\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\/resolve$/.test(path);
}

type ProfileDb = pg.Pool | pg.PoolClient;

type ProfileRow = {
  player_id: string;
  public_id: string;
  nickname: string;
  nickname_key: string;
  nickname_changed_at: Date | null;
  nickname_change_count: number;
  avatar_kind: string;
  avatar_key: string;
  avatar_revision: number;
  profile_revision: number;
  moderation_status: string;
  terms_version: string | null;
  provider_photo_url: string | null;
};

export type LeaderboardIdentityRow = {
  score: number;
  rank: number;
  displayPosition: number;
  onTimeAwarded: boolean | null;
  self: boolean;
  publicId?: string;
  nickname?: string;
  avatarKey?: string;
  avatarRevision?: number;
  customAvatar?: boolean;
  providerPhotoUrl?: string;
  identityHidden?: boolean;
  level?: number;
  frameTier?: ProfileFrameTier;
};

type PlainRow = {
  playerId: string;
  score: number;
  rank: number;
  displayPosition: number;
  onTimeAwarded: boolean | null;
  self: boolean;
};

export function applyPublicIdentity(
  rows: readonly PlainRow[],
  identities: ReadonlyMap<string, {
    publicId: string;
    nickname: string;
    avatarKey: string | null;
    avatarRevision: number;
    customAvatar: boolean;
    providerPhotoUrl: string | null;
    hidden: boolean;
  }>,
  blocked: ReadonlySet<string>,
): LeaderboardIdentityRow[] {
  return rows.map((row) => {
    const base: LeaderboardIdentityRow = {
      score: row.score,
      rank: row.rank,
      displayPosition: row.displayPosition,
      onTimeAwarded: row.onTimeAwarded,
      self: row.self,
    };
    if (blocked.has(row.playerId)) {
      return { ...base, identityHidden: true };
    }
    const identity = identities.get(row.playerId);
    if (!identity) {
      const fallback = stableIdentity(row.playerId);
      return {
        ...base,
        nickname: fallback.nickname,
        ...(fallback.avatarKey ? { avatarKey: fallback.avatarKey } : {}),
      };
    }
    const photo = identity.providerPhotoUrl
      ? { providerPhotoUrl: identity.providerPhotoUrl }
      : {};
    if (identity.hidden) {
      if (!row.self) return { ...base, identityHidden: true };
      return {
        ...base,
        publicId: identity.publicId,
        nickname: identity.nickname,
        ...(identity.avatarKey ? { avatarKey: identity.avatarKey } : {}),
        ...(identity.customAvatar
          ? { customAvatar: true, avatarRevision: identity.avatarRevision }
          : {}),
        ...photo,
      };
    }
    return {
      ...base,
      publicId: identity.publicId,
      nickname: identity.nickname,
      ...(identity.avatarKey ? { avatarKey: identity.avatarKey } : {}),
      ...(identity.customAvatar
        ? { customAvatar: true, avatarRevision: identity.avatarRevision }
        : {}),
      ...photo,
    };
  });
}

function stableIdentity(playerId: string): {
  publicId: string;
  nickname: string;
  avatarKey: string | null;
  hidden: boolean;
} {
  const publicId = stablePublicId(playerId);
  return {
    publicId,
    nickname: systemNickname(publicId).display,
    avatarKey: DEFAULT_AVATAR_KEY,
    hidden: false,
  };
}

let schemaReadyProbes = 0;

export function publicProfileSchemaProbeCount(): number {
  return schemaReadyProbes;
}

export function resetPublicProfileSchemaProbes(): void {
  schemaReadyProbes = 0;
}

async function schemaReady(pool: ProfileDb): Promise<boolean> {
  schemaReadyProbes += 1;
  const result = await pool.query<{ ready: boolean }>(
    `SELECT to_regclass('public.player_public_profile') IS NOT NULL
        AND to_regclass('public.player_badge_showcase') IS NOT NULL AS ready`,
  );
  return result.rows[0]?.ready === true;
}

function requireReady(ready: boolean): void {
  if (!ready) throw new PublicProfileError(503, 'SCHEMA_NOT_READY');
}

async function ensureProfile(pool: ProfileDb, playerId: string): Promise<ProfileRow> {
  try {
    await insertPublicIdentity(pool, playerId, DEFAULT_AVATAR_KEY);
  } catch (error) {
    if (!isUniqueViolation(error) && !(error instanceof Error && error.message === 'PUBLIC_IDENTITY_CONFLICT')) {
      throw error;
    }
  }
  const row = await loadByPlayer(pool, playerId);
  if (row) return row;
  throw new PublicProfileError(503, 'AUTH_UNAVAILABLE');
}

export async function ensurePublicIdentity(db: ProfileDb, playerId: string): Promise<void> {
  if (!(await schemaReady(db))) return;
  await ensureProfile(db, playerId);
}

async function missingIdentitySourceSql(db: ProfileDb): Promise<string | null> {
  if (!(await schemaReady(db))) return null;
  const sources: string[] = [];
  const tables = await db.query<{ personal_best: boolean; snapshot: boolean }>(
    `SELECT to_regclass('public.player_personal_best') IS NOT NULL AS personal_best,
            to_regclass('public.tournament_f2c_rank_snapshot') IS NOT NULL AS snapshot`,
  );
  if (tables.rows[0]?.personal_best) {
    sources.push(`SELECT player_id FROM player_personal_best WHERE source = 'tournament'`);
  }
  if (tables.rows[0]?.snapshot) {
    sources.push(`SELECT player_id FROM tournament_f2c_rank_snapshot`);
  }
  if (sources.length === 0) return null;
  return `SELECT DISTINCT eligible.player_id
     FROM (${sources.join(' UNION ')}) AS eligible
     WHERE NOT EXISTS (
       SELECT 1 FROM player_public_profile AS profile
       WHERE profile.player_id = eligible.player_id
     )`;
}

export async function countMissingPublicIdentities(db: ProfileDb): Promise<number> {
  const source = await missingIdentitySourceSql(db);
  if (!source) return 0;
  const result = await db.query<{ n: number }>(
    `SELECT count(*)::int AS n FROM (${source}) AS missing`,
  );
  return result.rows[0]?.n ?? 0;
}

export async function backfillPublicIdentities(db: ProfileDb, limit: number): Promise<number> {
  const source = await missingIdentitySourceSql(db);
  if (!source) return 0;
  const bounded = Math.max(0, Math.min(limit, 500));
  const missing = await db.query<{ player_id: string }>(
    `${source}
     LIMIT $1`,
    [bounded],
  );
  for (const row of missing.rows) await ensureProfile(db, row.player_id);
  return missing.rows.length;
}

/** Bounded operator loop. Not called from a leaderboard read. */
export async function backfillHistoricalPublicIdentities(
  db: ProfileDb,
  options: { batchSize?: number; maxPlayers?: number } = {},
): Promise<number> {
  const batch = Math.min(Math.max(options.batchSize ?? 200, 1), 500);
  const max = Math.min(Math.max(options.maxPlayers ?? 5000, 1), 20_000);
  let created = 0;
  while (created < max) {
    const count = await backfillPublicIdentities(db, Math.min(batch, max - created));
    created += count;
    if (count === 0) break;
  }
  return created;
}

async function profileSelectList(pool: ProfileDb): Promise<string> {
  const photo = await providerPhotoColumnPresent(pool);
  return `player_id, public_id::text, nickname, nickname_key,
            nickname_changed_at, nickname_change_count, avatar_kind, avatar_key,
            avatar_revision, profile_revision, moderation_status, terms_version` + (
    photo ? ', provider_photo_url' : ', NULL::text AS provider_photo_url'
  );
}

async function loadByPlayer(pool: ProfileDb, playerId: string): Promise<ProfileRow | null> {
  const cols = await profileSelectList(pool);
  const result = await pool.query<ProfileRow>(
    `SELECT ${cols}
     FROM player_public_profile
     WHERE player_id = $1`,
    [playerId],
  );
  return result.rows[0] ?? null;
}

async function loadByPublicId(pool: ProfileDb, publicId: string): Promise<ProfileRow | null> {
  const cols = await profileSelectList(pool);
  const result = await pool.query<ProfileRow>(
    `SELECT ${cols}
     FROM player_public_profile
     WHERE public_id = $1`,
    [publicId],
  );
  return result.rows[0] ?? null;
}

function isUniqueViolation(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'code' in error
    && (error as { code?: string }).code === '23505';
}

function changedAtMs(value: Date | null): number | null {
  if (!value) return null;
  const ms = value.getTime();
  return Number.isFinite(ms) ? ms : null;
}

export const EARNED_LEDGER_SQL = `SELECT badge_id, count(*)::int AS earned_count
     FROM player_badge_award
     WHERE player_id = $1 AND badge_id = ANY($2::text[])
     GROUP BY badge_id`;

export const EARNED_ON_TIME_SQL = `SELECT count(*)::int AS earned_count
       FROM tournament_daily_series_completion AS completion
       INNER JOIN tournament_on_time_badge AS badge
         ON badge.series_id = completion.series_id
        AND badge.claim_started_at_ms = completion.claim_started_at_ms
        AND badge.original_utc_date = completion.original_utc_date
       WHERE completion.player_id = $1
         AND badge.awarded = true`;

export async function earnedCounts(
  client: pg.Pool | pg.PoolClient,
  playerId: string,
  badgeIds: readonly string[],
): Promise<Map<string, number>> {
  const counts = new Map<string, number>();
  if (badgeIds.length === 0) return counts;
  const ledger = await client.query<{ badge_id: string; earned_count: number }>(
    EARNED_LEDGER_SQL,
    [playerId, badgeIds],
  );
  for (const row of ledger.rows) counts.set(row.badge_id, Number(row.earned_count));
  if (badgeIds.includes('on_time')) {
    const onTime = await client.query<{ earned_count: number }>(
      EARNED_ON_TIME_SQL,
      [playerId],
    );
    counts.set('on_time', Number(onTime.rows[0]?.earned_count ?? 0));
  }
  return counts;
}

function showcaseDto(
  slot: number,
  badgeId: BadgeId,
  earnedCount: number,
) {
  const prestige = resolvePrestige(DEFAULT_BADGE_THRESHOLDS[badgeId], earnedCount);
  return {
    slot,
    badgeId,
    earnedCount,
    prestige: prestige.prestige,
    presentation: showcasePresentation(badgeId),
  };
}

async function readShowcase(pool: pg.Pool, playerId: string) {
  const slots = await pool.query<{ slot: number; badge_key: string }>(
    `SELECT slot, badge_key
     FROM player_badge_showcase
     WHERE player_id = $1
     ORDER BY slot
     LIMIT 3`,
    [playerId],
  );
  const ids = slots.rows.map((row) => row.badge_key);
  let counts = new Map<string, number>();
  try {
    counts = await earnedCounts(pool, playerId, ids);
  } catch (error) {
    if (!isMissingRelation(error)) throw error;
    counts = new Map();
  }
  const visible = [];
  for (const row of slots.rows) {
    if (!(BADGE_IDS as readonly string[]).includes(row.badge_key)) continue;
    const badgeId = row.badge_key as BadgeId;
    const earned = counts.get(badgeId) ?? 0;
    if (earned < 1) continue;
    visible.push(showcaseDto(Number(row.slot), badgeId, earned));
  }
  return visible;
}

async function readTournamentRecords(pool: pg.Pool, playerId: string, verifiedViewer: boolean) {
  if (!verifiedViewer) return [];
  try {
    const result = await pool.query<{
      difficulty: string;
      score: string | number;
      achieved_at_ms: string | number;
      rules_version: string;
      generator_version: string;
    }>(
      `SELECT difficulty, score, achieved_at_ms, rules_version, generator_version
       FROM player_personal_best
       WHERE player_id = $1
         AND source = 'tournament'
         AND provenance = 'tournament_f2b_verified_subgame'
         AND rules_version = $2
         AND generator_version = $3
         AND difficulty IN ('easy', 'medium', 'hard')
       ORDER BY CASE difficulty
         WHEN 'easy' THEN 1 WHEN 'medium' THEN 2 ELSE 3 END
       LIMIT 3`,
      [playerId, TOURNAMENT_RULES_VERSION, TOURNAMENT_GENERATOR_VERSION],
    );
    return result.rows.map((row) => ({
      difficulty: row.difficulty,
      score: Number(row.score),
      rulesVersion: row.rules_version,
      generatorVersion: row.generator_version,
      achievedAtMs: Number(row.achieved_at_ms),
      provenance: 'tournament_f2b_verified_subgame' as const,
    }));
  } catch (error) {
    if (isMissingRelation(error)) return [];
    throw error;
  }
}

function isMissingRelation(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'code' in error
    && (error as { code?: string }).code === '42P01';
}

function selfDocument(
  row: ProfileRow,
  showcase: unknown[],
  records: unknown[],
  verified: boolean,
  nowMs: number,
  extras: {
    pending: boolean;
    blockedPublicIds: string[];
    progression?: ReturnType<typeof privateProgressionProjection>;
    league?: { leagueId: string; division: number } | null;
  } = { pending: false, blockedPublicIds: [] },
) {
  const until = cooldownUntil(
    row.nickname_change_count,
    changedAtMs(row.nickname_changed_at),
    nowMs,
  );
  const approvedTerms = approvedVisibilityTermsVersion();
  const consented = approvedTerms !== null && row.terms_version === approvedTerms;
  const providerPhotoUrl = typeof row.provider_photo_url === 'string'
    && row.provider_photo_url.startsWith('https://')
    ? row.provider_photo_url
    : null;
  return {
    publicId: row.public_id,
    nickname: row.nickname,
    nicknameChangeCount: row.nickname_change_count,
    nicknameCooldownUntil: until === null ? null : new Date(until).toISOString(),
    // Legacy avatar fields retained for wire compatibility; UGC is retired.
    avatarKind: 'bundled' as const,
    avatarKey: row.avatar_key,
    customAvatarPending: false,
    customAvatarPublic: false,
    avatarRevision: row.avatar_revision,
    profileRevision: row.profile_revision,
    providerPhotoUrl,
    showcase,
    tournamentRecords: verified ? records : [],
    tournamentRecordsVisible: verified,
    visibilityTermsApproved: approvedTerms !== null,
    visibilityTermsVersion: approvedTerms,
    visibilityTermsAccepted: consented,
    blockedPublicIds: extras.blockedPublicIds,
    nicknamePolicy: {
      min: 3,
      max: 20,
      cooldownMs: NICKNAME_COOLDOWN_MS,
      provisional: NICKNAME_POLICY_PROVISIONAL,
    },
    ...(extras.progression === undefined ? {} : { progression: extras.progression }),
    ...(extras.league === undefined ? {} : { league: extras.league }),
  };
}

export async function readOwnPublicSettings(
  pool: pg.Pool,
  playerId: string,
  verified: boolean,
  nowMs = Date.now(),
) {
  if (!verified) throw new PublicProfileError(403, 'RANKED_AUTH_REQUIRED');
  requireReady(await schemaReady(pool));
  const row = await loadByPlayer(pool, playerId) ?? await ensureProfile(pool, playerId);
  const showcase = await readShowcase(pool, playerId);
  const records = await readTournamentRecords(pool, playerId, verified);
  const blocks = await pool.query<{ public_id: string }>(
    `SELECT profile.public_id::text
     FROM player_block AS block
     INNER JOIN player_public_profile AS profile
       ON profile.player_id = block.blocked_player_id
     WHERE block.blocker_player_id = $1
     ORDER BY block.created_at DESC
     LIMIT 50`,
    [playerId],
  );
  // Flag OFF / schema missing → omit. Successful no-row → revision=0 initial (no GET write).
  let progression: ReturnType<typeof privateProgressionProjection> | undefined;
  if (playerProgressionEnabled() && (await progressionSchemaPresent(pool))) {
    progression = privateProgressionProjection(await readPlayerProgression(pool, playerId));
  }
  let league: { leagueId: string; division: number } | null | undefined;
  if (await leagueSchemaReady(pool)) {
    const membership = await readPlayerLeagueMembership(pool, playerId);
    league = membership
      ? { leagueId: membership.leagueId, division: membership.division }
      : null;
  }
  return selfDocument(row, showcase, records, verified, nowMs, {
    pending: false,
    blockedPublicIds: blocks.rows.map((item) => item.public_id),
    ...(progression === undefined ? {} : { progression }),
    ...(league === undefined ? {} : { league }),
  });
}

type PatchBody = {
  profileRevision?: unknown;
  nickname?: unknown;
  avatarKey?: unknown;
  providerPhotoUrl?: unknown;
  photoUrl?: unknown;
  avatarUrl?: unknown;
  showcaseBadgeIds?: unknown;
  acceptVisibilityTerms?: unknown;
};

export async function patchOwnPublicSettings(
  pool: pg.Pool,
  playerId: string,
  verified: boolean,
  body: PatchBody,
  nowMs = Date.now(),
) {
  if (!verified) throw new PublicProfileError(403, 'RANKED_AUTH_REQUIRED');
  // Provider photo is read-only server metadata. Never accept client photo fields.
  if (
    body.avatarKey !== undefined
    || body.providerPhotoUrl !== undefined
    || body.photoUrl !== undefined
    || body.avatarUrl !== undefined
  ) {
    throw new PublicProfileError(400, 'AVATAR_RETIRED');
  }
  requireReady(await schemaReady(pool));
  const approvedTerms = approvedVisibilityTermsVersion();
  const revision = body.profileRevision;
  if (typeof revision !== 'number' || !Number.isInteger(revision) || revision < 1) {
    throw new PublicProfileError(400, 'MALFORMED_REQUEST');
  }
  const wantsNick = body.nickname !== undefined;
  const wantsShowcase = body.showcaseBadgeIds !== undefined;
  const wantsTermsAccept = body.acceptVisibilityTerms === true;
  const wantsTermsRevoke = body.acceptVisibilityTerms === false;
  const wantsTerms = wantsTermsAccept || wantsTermsRevoke;
  if (!wantsNick && !wantsShowcase && !wantsTerms) {
    throw new PublicProfileError(400, 'MALFORMED_REQUEST');
  }
  let nickname: { display: string; key: string } | null = null;
  if (wantsNick) {
    const decision = validateNickname(body.nickname);
    if (!decision.ok) throw new PublicProfileError(422, decision.code);
    nickname = decision;
  }
  const avatarKey: string | null = null;
  let showcase: BadgeId[] | null = null;
  if (wantsShowcase) {
    if (!Array.isArray(body.showcaseBadgeIds) || body.showcaseBadgeIds.length > 3) {
      throw new PublicProfileError(422, 'SHOWCASE_INVALID');
    }
    const next: BadgeId[] = [];
    for (const value of body.showcaseBadgeIds) {
      if (typeof value !== 'string' || !(BADGE_IDS as readonly string[]).includes(value)) {
        throw new PublicProfileError(422, 'SHOWCASE_INVALID');
      }
      const badgeId = value as BadgeId;
      if (!verified && !GUEST_ELIGIBLE_BADGES.has(badgeId)) {
        throw new PublicProfileError(422, 'SHOWCASE_INVALID');
      }
      if (next.includes(badgeId)) throw new PublicProfileError(422, 'SHOWCASE_INVALID');
      next.push(badgeId);
    }
    showcase = next;
  }

  await ensureProfile(pool, playerId);
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const locked = await client.query<ProfileRow>(
      `SELECT player_id, public_id::text, nickname, nickname_key,
              nickname_changed_at, nickname_change_count, avatar_kind, avatar_key,
              avatar_revision, profile_revision, moderation_status, terms_version
       FROM player_public_profile
       WHERE player_id = $1
       FOR UPDATE`,
      [playerId],
    );
    const row = locked.rows[0];
    if (!row || row.profile_revision !== revision) {
      throw new PublicProfileError(409, 'REVISION_CONFLICT');
    }
    const mutating = wantsNick || wantsShowcase;
    if (wantsTermsAccept && approvedTerms === null) {
      throw new PublicProfileError(422, 'TERMS_REQUIRED');
    }
    if (mutating && !visibilityConsentAccepted(row.terms_version, approvedTerms, wantsTermsAccept)) {
      throw new PublicProfileError(422, 'TERMS_REQUIRED');
    }

    let nextCount = row.nickname_change_count;
    let nextChanged = row.nickname_changed_at;
    let nextNickname = row.nickname;
    let nextKey = row.nickname_key;
    if (nickname && nickname.key !== row.nickname_key) {
      const until = cooldownUntil(row.nickname_change_count, changedAtMs(row.nickname_changed_at), nowMs);
      if (until !== null) throw new PublicProfileError(422, 'NICKNAME_COOLDOWN');
      nextNickname = nickname.display;
      nextKey = nickname.key;
      nextCount += 1;
      nextChanged = new Date(nowMs);
    }
    const nextAvatar = avatarKey ?? (row.avatar_kind === 'bundled' ? row.avatar_key : DEFAULT_AVATAR_KEY);
    const avatarChanged = avatarKey !== null && (row.avatar_kind !== 'bundled' || row.avatar_key !== avatarKey);
    if (showcase) {
      const counts = await earnedCounts(client, playerId, showcase);
      for (const badgeId of showcase) {
        if ((counts.get(badgeId) ?? 0) < 1) {
          throw new PublicProfileError(422, 'SHOWCASE_INVALID');
        }
      }
      await client.query(`DELETE FROM player_badge_showcase WHERE player_id = $1`, [playerId]);
      for (let index = 0; index < showcase.length; index += 1) {
        await client.query(
          `INSERT INTO player_badge_showcase (player_id, slot, badge_key)
           VALUES ($1, $2, $3)`,
          [playerId, index + 1, showcase[index]],
        );
      }
    }
    let nextTerms = row.terms_version;
    if (wantsTermsAccept && approvedTerms !== null) {
      nextTerms = approvedTerms;
    } else if (wantsTermsRevoke) {
      nextTerms = null;
    }
    await client.query(
      `UPDATE player_public_profile
       SET nickname = $2,
           nickname_key = $3,
           nickname_change_count = $4,
           nickname_changed_at = $5,
           avatar_kind = CASE WHEN $7 THEN 'bundled' ELSE avatar_kind END,
           avatar_key = CASE WHEN $7 THEN $6 ELSE avatar_key END,
           avatar_revision = avatar_revision + CASE WHEN $7 THEN 1 ELSE 0 END,
           profile_revision = profile_revision + 1,
           terms_version = $8,
           updated_at = clock_timestamp()
       WHERE player_id = $1 AND profile_revision = $9`,
      [
        playerId,
        nextNickname,
        nextKey,
        nextCount,
        nextChanged,
        nextAvatar,
        avatarChanged,
        nextTerms,
        revision,
      ],
    );
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK');
    if (error instanceof PublicProfileError) throw error;
    if (isUniqueViolation(error)) throw new PublicProfileError(409, 'NICKNAME_TAKEN');
    if (isMissingRelation(error)) throw new PublicProfileError(503, 'SCHEMA_NOT_READY');
    throw error;
  } finally {
    client.release();
  }
  return readOwnPublicSettings(pool, playerId, verified, nowMs);
}

export async function readPublicPlayer(
  pool: pg.Pool,
  viewerId: string,
  publicId: string,
  verified: boolean,
) {
  if (!verified) throw new PublicProfileError(403, 'RANKED_AUTH_REQUIRED');
  if (!PUBLIC_ID_RE.test(publicId)) throw new PublicProfileError(404, 'NOT_FOUND');
  requireReady(await schemaReady(pool));
  const row = await loadByPublicId(pool, publicId);
  if (!row || row.moderation_status !== 'clear') {
    throw new PublicProfileError(404, 'NOT_FOUND');
  }
  const hidden = await pool.query<{ blocked: boolean }>(
    `SELECT EXISTS (
       SELECT 1 FROM player_block
       WHERE (blocker_player_id = $1 AND blocked_player_id = $2)
          OR (blocker_player_id = $2 AND blocked_player_id = $1)
     ) AS blocked`,
    [viewerId, row.player_id],
  );
  if (hidden.rows[0]?.blocked && row.player_id !== viewerId) {
    throw new PublicProfileError(404, 'NOT_FOUND');
  }
  const showcase = await readShowcase(pool, row.player_id);
  const records = await readTournamentRecords(pool, row.player_id, true);
  const consented = visibilityConsentAccepted(
    row.terms_version,
    approvedVisibilityTermsVersion(),
    false,
  );
  const visible = publicConsentProjection({
    consented,
    nickname: row.nickname,
    publicId: row.public_id,
    avatarKind: row.avatar_kind,
    avatarKey: row.avatar_key,
    providerPhotoUrl: row.provider_photo_url,
    termsVersion: row.terms_version,
    showcase,
  });
  let progression: { level: number; frameTier: ProfileFrameTier } | undefined;
  if (playerProgressionEnabled() && consented && (await progressionSchemaPresent(pool))) {
    // Successful no-row → Level 1 / neutral (read-only). Flag OFF / schema missing omit.
    const prog = await readPlayerProgression(pool, row.player_id);
    progression = publicProgressionProjection(prog?.xp ?? 0);
  }
  let league: { leagueId: string; division: number } | null | undefined;
  let competition:
    | {
        weekStart: string;
        state: string;
        weeklyScore: number | null;
        leagueRank: number | null;
        summitRank: number | null;
      }
    | undefined;
  if (consented && (await leagueSchemaReady(pool))) {
    const membership = await readPlayerLeagueMembership(pool, row.player_id);
    league = membership
      ? { leagueId: membership.leagueId, division: membership.division }
      : null;
    try {
      competition = (await readPublicLeagueCompetition(pool, row.player_id)) ?? undefined;
    } catch {
      competition = undefined;
    }
  }
  return {
    publicId: row.public_id,
    nickname: visible.nickname,
    avatarKind: visible.avatarKind,
    avatarKey: visible.avatarKey,
    customAvatarPublic: false,
    providerPhotoUrl: visible.providerPhotoUrl,
    avatarRevision: row.avatar_revision,
    profileRevision: row.profile_revision,
    showcase: visible.showcase,
    tournamentRecords: records,
    ...(progression === undefined ? {} : { progression }),
    ...(league === undefined ? {} : { league }),
    ...(competition === undefined ? {} : { competition }),
  };
}

export async function reportPlayer(
  pool: pg.Pool,
  reporterId: string,
  publicId: string,
  reasonCode: unknown,
  verified: boolean,
) {
  if (!verified) throw new PublicProfileError(403, 'RANKED_AUTH_REQUIRED');
  if (typeof reasonCode !== 'string' || !REPORT_REASONS.has(reasonCode)) {
    throw new PublicProfileError(400, 'MALFORMED_REQUEST');
  }
  if (!PUBLIC_ID_RE.test(publicId)) throw new PublicProfileError(404, 'NOT_FOUND');
  requireReady(await schemaReady(pool));
  const target = await loadByPublicId(pool, publicId);
  if (!target || target.player_id === reporterId) {
    throw new PublicProfileError(404, 'NOT_FOUND');
  }
  await ensureProfile(pool, reporterId);
  try {
    await pool.query(
      `INSERT INTO player_report (
         report_id, reporter_player_id, target_public_id, reason_code, review_due_at
       ) VALUES ($1, $2, $3, $4, to_timestamp($5 / 1000.0))`,
      [randomUUID(), reporterId, publicId, reasonCode, Date.now() + PHOTO_REVIEW_TARGET_MS],
    );
  } catch (error) {
    if (isUniqueViolation(error)) throw new PublicProfileError(409, 'ALREADY_REPORTED');
    throw error;
  }
  return { accepted: true };
}

export async function setBlock(
  pool: pg.Pool,
  blockerId: string,
  publicId: string,
  blocked: boolean,
  verified: boolean,
) {
  if (!verified) throw new PublicProfileError(403, 'RANKED_AUTH_REQUIRED');
  if (!PUBLIC_ID_RE.test(publicId)) throw new PublicProfileError(404, 'NOT_FOUND');
  requireReady(await schemaReady(pool));
  const target = await loadByPublicId(pool, publicId);
  if (!target || target.player_id === blockerId) {
    throw new PublicProfileError(404, 'NOT_FOUND');
  }
  if (blocked) {
    await ensureProfile(pool, blockerId);
    await pool.query(
      `INSERT INTO player_block (blocker_player_id, blocked_player_id)
       VALUES ($1, $2)
       ON CONFLICT DO NOTHING`,
      [blockerId, target.player_id],
    );
  } else {
    await pool.query(
      `DELETE FROM player_block
       WHERE blocker_player_id = $1 AND blocked_player_id = $2`,
      [blockerId, target.player_id],
    );
  }
  return { blocked };
}

const avatarBuckets = new Map<string, { count: number; resetAt: number }>();

export function resetAvatarRateLimits(): void {
  avatarBuckets.clear();
}

const MAX_AVATAR_BUCKETS = 10_000;

function allowAvatarUpload(playerId: string, nowMs: number): boolean {
  if (avatarBuckets.size >= MAX_AVATAR_BUCKETS && !avatarBuckets.has(playerId)) {
    for (const [id, bucket] of avatarBuckets) {
      if (nowMs >= bucket.resetAt) avatarBuckets.delete(id);
      if (avatarBuckets.size < MAX_AVATAR_BUCKETS) break;
    }
    if (avatarBuckets.size >= MAX_AVATAR_BUCKETS) return false;
  }
  const bucket = avatarBuckets.get(playerId);
  if (!bucket || nowMs >= bucket.resetAt) {
    avatarBuckets.set(playerId, { count: 1, resetAt: nowMs + AVATAR_WINDOW_MS });
    return true;
  }
  if (bucket.count >= AVATAR_UPLOADS_PER_DAY) return false;
  bucket.count += 1;
  return true;
}

export function detectImage(bytes: Buffer): 'image/jpeg' | 'image/png' | 'image/webp' | null {
  if (bytes.length < 12 || bytes.length > AVATAR_MAX_BYTES) return null;
  const head = bytes.subarray(0, 64).toString('utf8').trimStart().toLowerCase();
  if (head.startsWith('<svg') || head.startsWith('<?xml') || head.startsWith('<!doctype')) {
    return null;
  }
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg';
  if (bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) {
    return 'image/png';
  }
  if (bytes.subarray(0, 4).toString('ascii') === 'RIFF'
    && bytes.subarray(8, 12).toString('ascii') === 'WEBP') {
    return 'image/webp';
  }
  return null;
}

async function removeObjectFiles(dir: string | undefined, key: string | undefined): Promise<void> {
  if (!dir || !isAbsolute(dir) || !key || key.includes('..')) return;
  if (inFlightAvatarKeys.has(key)) return;
  await rm(join(dir, key), { force: true });
  await rm(join(dir, `${key}.partial`), { force: true });
  await rm(join(dir, `${key}.thumb`), { force: true });
  await rm(join(dir, `${key}.thumb.partial`), { force: true });
}

const avatarWrites = new Map<string, Promise<unknown>>();
const inFlightAvatarKeys = new Set<string>();
const OBJECT_KEY_RE = /^[0-9a-f]{64}\/[0-9a-f]{32}$/;

export function avatarCleanupProtected(key: string): boolean {
  return inFlightAvatarKeys.has(key);
}

function withAvatarLock<T>(playerId: string, task: () => Promise<T>): Promise<T> {
  const previous = avatarWrites.get(playerId) ?? Promise.resolve();
  const run = previous.then(task, task);
  const settled = run.then(() => undefined, () => undefined);
  avatarWrites.set(playerId, settled);
  return run.finally(() => {
    if (avatarWrites.get(playerId) === settled) avatarWrites.delete(playerId);
  });
}

export async function sweepUnreferencedAvatarFiles(
  dir: string,
  referenced: ReadonlySet<string>,
): Promise<number> {
  if (!dir || !isAbsolute(dir)) return 0;
  let removed = 0;
  const folders = await readdir(dir, { withFileTypes: true });
  for (const folder of folders) {
    if (!folder.isDirectory() || !/^[0-9a-f]{64}$/.test(folder.name)) continue;
    const files = await readdir(join(dir, folder.name));
    for (const file of files) {
      if (!/^[0-9a-f]{32}(?:\.thumb)?$/.test(file)) continue;
      const key = file.endsWith('.thumb')
        ? `${folder.name}/${file.slice(0, -'.thumb'.length)}`
        : `${folder.name}/${file}`;
      if (referenced.has(key) || inFlightAvatarKeys.has(key)) continue;
      await rm(join(dir, folder.name, file), { force: true });
      removed += 1;
    }
  }
  return removed;
}

export async function quarantineAvatar(
  pool: pg.Pool,
  playerId: string,
  bytes: Buffer,
  nowMs = Date.now(),
  env: NodeJS.ProcessEnv = process.env,
) {
  void pool; void playerId; void bytes; void nowMs; void env;
  throw new PublicProfileError(410, 'AVATAR_RETIRED');
}

async function writePrivateFile(dir: string, key: string, bytes: Buffer): Promise<void> {
  const target = join(dir, key);
  const partial = `${target}.partial`;
  await mkdir(join(dir, key.slice(0, key.lastIndexOf('/'))), { recursive: true, mode: 0o700 });
  try {
    await writeFile(partial, bytes, { mode: 0o600 });
    await rename(partial, target);
  } catch (error) {
    await rm(partial, { force: true });
    await rm(target, { force: true });
    throw error;
  }
}

export async function clearAvatar(pool: pg.Pool, playerId: string, env: NodeJS.ProcessEnv = process.env) {
  void pool; void playerId; void env;
  throw new PublicProfileError(410, 'AVATAR_RETIRED');
}

/** League reads use one fresh viewer-specific SQL snapshot for profile,
 * reciprocal blocks and progression. Never cache visibility or consent. */
export async function enrichLeaderboardRows(
  pool: pg.Pool,
  viewerId: string,
  rows: readonly PlainRow[],
  includeIdentity: boolean,
  leagueSnapshot = false,
): Promise<LeaderboardIdentityRow[]> {
  const plain = rows.map((row) => ({
    score: row.score,
    rank: row.rank,
    displayPosition: row.displayPosition,
    onTimeAwarded: row.onTimeAwarded,
    self: row.self,
  }));
  if (!includeIdentity || !publicProfileEnabled() || rows.length === 0) return plain;
  const ids = rows.map((row) => row.playerId);
  type IdentityDbRow={
    player_id:string;public_id:string|null;nickname:string|null;avatar_kind:string|null;avatar_key:string|null;
    avatar_revision:number|null;terms_version:string|null;moderation_status:string|null;
    provider_photo_url:string|null;blocked?:boolean;xp?:string|number|null;
  };
  try {
    let profiles:IdentityDbRow[];
    let blocked:Set<string>;
    let progressionRows:Map<string,{xp:number}>|null=null;
    if(leagueSnapshot){
      // The already verified staging pool has the required columns/tables.
      // Compatibility/test pools re-check actual capabilities in ONE probe.
      let photoCol=true,progression=playerProgressionEnabled();
      if(!hasVerifiedLeagueHotPath(pool)){
        const ready=await pool.query<{ready:boolean;photo:boolean;progression:boolean}>(`SELECT
          to_regclass('public.player_public_profile') IS NOT NULL
          AND to_regclass('public.player_badge_showcase') IS NOT NULL AS ready,
          EXISTS(SELECT 1 FROM pg_attribute WHERE attrelid=to_regclass('public.player_public_profile')
            AND attname='provider_photo_url' AND NOT attisdropped) AS photo,
          to_regclass('public.player_progression') IS NOT NULL AS progression`);
        if(ready.rows[0]?.ready!==true)return plain;
        photoCol=ready.rows[0].photo===true;
        progression=progression&&ready.rows[0].progression===true;
      }
      const result=await pool.query<IdentityDbRow>(`SELECT i.player_id,p.public_id::text,p.nickname,p.avatar_kind,p.avatar_key,
          p.avatar_revision,p.terms_version,p.moderation_status,
          ${photoCol?'p.provider_photo_url':'NULL::text AS provider_photo_url'},
          EXISTS(SELECT 1 FROM public.player_block b WHERE b.blocker_player_id=$2 AND b.blocked_player_id=i.player_id)
          OR EXISTS(SELECT 1 FROM public.player_block b WHERE b.blocker_player_id=i.player_id AND b.blocked_player_id=$2) AS blocked,
          ${progression?'x.xp':'NULL::bigint AS xp'}
        FROM (SELECT DISTINCT unnest($1::text[]) AS player_id) i
        LEFT JOIN public.player_public_profile p USING(player_id)
        ${progression?'LEFT JOIN public.player_progression x USING(player_id)':''}`,[ids,viewerId]);
      profiles=result.rows;
      blocked=new Set(profiles.filter(row=>row.blocked===true).map(row=>row.player_id));
      if(progression)progressionRows=new Map(profiles.map(row=>[row.player_id,{xp:Number(row.xp??0)}]));
    }else{
      // Historical global ranking route keeps its existing behavior.
      if (!(await schemaReady(pool))) return plain;
      const photoCol=await providerPhotoColumnPresent(pool);
      profiles=(await pool.query<IdentityDbRow>(`SELECT player_id, public_id::text, nickname, avatar_kind, avatar_key,
          avatar_revision, terms_version, moderation_status,
          ${photoCol ? 'provider_photo_url' : 'NULL::text AS provider_photo_url'}
        FROM player_public_profile WHERE player_id = ANY($1::text[])`,[ids])).rows;
      const blocks=await pool.query<{other_id:string}>(`SELECT blocked_player_id AS other_id FROM player_block
        WHERE blocker_player_id = $1 AND blocked_player_id = ANY($2::text[])
        UNION SELECT blocker_player_id AS other_id FROM player_block
        WHERE blocked_player_id = $1 AND blocker_player_id = ANY($2::text[])`,[viewerId,ids]);
      blocked=new Set(blocks.rows.map(row=>row.other_id));
    }
    const identities = new Map<string, {
      publicId: string;nickname: string;avatarKey: string | null;avatarRevision: number;
      customAvatar: boolean;providerPhotoUrl: string | null;hidden: boolean;consented: boolean;
    }>();
    for (const row of profiles) {
      // LEFT JOIN absent profile: preserve the existing deterministic fallback.
      if(row.public_id===null)continue;
      if(row.nickname===null||row.avatar_kind===null||row.avatar_key===null||row.avatar_revision===null)return plain;
      const consented = visibilityConsentAccepted(row.terms_version,approvedVisibilityTermsVersion(),false);
      const visible = publicConsentProjection({
        consented,nickname:row.nickname,publicId:row.public_id,avatarKind:row.avatar_kind,avatarKey:row.avatar_key,
        providerPhotoUrl:row.provider_photo_url,termsVersion:row.terms_version,showcase:[],
      });
      identities.set(row.player_id,{
        publicId:row.public_id,nickname:visible.nickname,avatarKey:visible.avatarKey,avatarRevision:row.avatar_revision,
        customAvatar:false,providerPhotoUrl:visible.providerPhotoUrl,hidden:row.moderation_status!=='clear',consented,
      });
    }
    const enriched=applyPublicIdentity(rows,identities,blocked);
    if(!leagueSnapshot&&playerProgressionEnabled()&&await progressionSchemaPresent(pool)){
      progressionRows=await readPlayerProgressionBatch(pool,ids);
    }
    if(!progressionRows)return enriched;
    return enriched.map((row,index)=>{
      const source=rows[index]!;
      if(blocked.has(source.playerId))return row;
      const identity=identities.get(source.playerId);
      if(!identity?.consented||(identity.hidden&&!source.self))return row;
      const prog=progressionRows!.get(source.playerId);
      const pub=publicProgressionProjection(prog?.xp??0);
      return {...row,level:pub.level,frameTier:pub.frameTier};
    });
  }catch{return plain;}
}

export async function purgePlayerPublicData(
  pool: pg.Pool,
  playerId: string,
  env: NodeJS.ProcessEnv = process.env,
) {
  return withAvatarLock(playerId, () => purgePlayerPublicDataUnlocked(pool, playerId, env));
}

async function purgePlayerPublicDataUnlocked(
  pool: pg.Pool,
  playerId: string,
  env: NodeJS.ProcessEnv,
) {
  requireReady(await schemaReady(pool));
  const objects = await pool.query<{ object_key: string }>(
    `SELECT object_key FROM player_avatar_object WHERE player_id = $1`,
    [playerId],
  );
  await pool.query(
    `DELETE FROM player_report
     WHERE reporter_player_id = $1
        OR target_public_id = (
          SELECT public_id FROM player_public_profile WHERE player_id = $1
        )`,
    [playerId],
  );
  await pool.query(
    `DELETE FROM player_block
     WHERE blocker_player_id = $1 OR blocked_player_id = $1`,
    [playerId],
  );
  await pool.query(`DELETE FROM player_badge_showcase WHERE player_id = $1`, [playerId]);
  await pool.query(`DELETE FROM player_avatar_object WHERE player_id = $1`, [playerId]);
  await pool.query(`DELETE FROM player_public_profile WHERE player_id = $1`, [playerId]);
  for (const row of objects.rows) {
    await removeObjectFiles(env.PZD_AVATAR_QUARANTINE_DIR, row.object_key);
  }
  return { purged: true };
}

export async function listOpenReports(
  pool: pg.Pool,
  moderatorId: string,
  env: NodeJS.ProcessEnv = process.env,
) {
  if (!isModerator(moderatorId, env)) {
    throw new PublicProfileError(403, 'MODERATION_FORBIDDEN');
  }
  requireReady(await schemaReady(pool));
  const rows = await pool.query<{
    report_id: string;
    reason_code: string;
    target_public_id: string;
    review_due_at: Date;
    avatar_status: string;
  }>(
    `SELECT report.report_id::text, report.reason_code, report.target_public_id::text,
            report.review_due_at,
            COALESCE(object.status, 'none') AS avatar_status
     FROM player_report AS report
     JOIN player_public_profile AS profile
       ON profile.public_id = report.target_public_id
     LEFT JOIN player_avatar_object AS object
       ON object.player_id = profile.player_id AND object.status = 'pending'
     WHERE report.status = 'open'
     ORDER BY report.review_due_at
     LIMIT 50`,
  );
  return {
    reports: rows.rows.map((row) => ({
      reportId: row.report_id,
      reasonCode: row.reason_code,
      targetPublicId: row.target_public_id,
      reviewDueAt: row.review_due_at.toISOString(),
      avatarStatus: row.avatar_status,
    })),
  };
}

export async function resolveReport(
  pool: pg.Pool,
  moderatorId: string,
  reportId: string,
  action: unknown,
  env: NodeJS.ProcessEnv = process.env,
) {
  if (!isModerator(moderatorId, env)) {
    throw new PublicProfileError(403, 'MODERATION_FORBIDDEN');
  }
  if (action !== 'dismiss' && action !== 'hide_profile' && action !== 'remove_avatar') {
    throw new PublicProfileError(400, 'MALFORMED_REQUEST');
  }
  requireReady(await schemaReady(pool));
  const report = await pool.query<{
    target_public_id: string;
    status: string;
    review_due_at: Date;
  }>(
    `SELECT target_public_id::text, status, review_due_at
     FROM player_report WHERE report_id = $1`,
    [reportId],
  );
  const row = report.rows[0];
  if (!row || row.status !== 'open') throw new PublicProfileError(404, 'NOT_FOUND');
  const target = await loadByPublicId(pool, row.target_public_id);
  if (!target) throw new PublicProfileError(404, 'NOT_FOUND');
  const client = await pool.connect();
  const removedKeys: string[] = [];
  let decision: 'pending' | 'approved' | 'removed' = 'pending';
  try {
    await client.query('BEGIN');
    await client.query(
      `SELECT player_id FROM player_public_profile WHERE player_id = $1 FOR UPDATE`,
      [target.player_id],
    );
    const object = await client.query<{ status: string; object_key: string }>(
      `SELECT status, object_key FROM player_avatar_object
       WHERE player_id = $1 FOR UPDATE`,
      [target.player_id],
    );
    const pending = object.rows.find((item) => item.status === 'pending') ?? null;
    const approved = object.rows.find((item) => item.status === 'approved') ?? null;
    decision = nextAvatarPublication({
      objectStatus: pending ? 'pending' : approved ? 'approved' : null,
      action,
      reviewDueAtMs: row.review_due_at.getTime(),
      nowMs: Date.now(),
    });
    if (action === 'hide_profile') {
      await client.query(
        `UPDATE player_public_profile
         SET moderation_status = 'hidden',
             profile_revision = profile_revision + 1,
             updated_at = clock_timestamp()
         WHERE player_id = $1`,
        [target.player_id],
      );
    }
    if (action === 'remove_avatar') {
      const removed = await client.query<{ object_key: string }>(
        `DELETE FROM player_avatar_object WHERE player_id = $1 RETURNING object_key`,
        [target.player_id],
      );
      removedKeys.push(...removed.rows.map((item) => item.object_key));
      await client.query(
        `UPDATE player_public_profile
         SET avatar_kind = 'bundled',
             avatar_revision = avatar_revision + 1,
             profile_revision = profile_revision + 1,
             updated_at = clock_timestamp()
         WHERE player_id = $1`,
        [target.player_id],
      );
    }
    const status = action === 'dismiss' ? 'dismissed' : 'actioned';
    await client.query(
      `UPDATE player_report
       SET status = $2, resolved_at = clock_timestamp()
       WHERE report_id = $1 AND status = 'open'`,
      [reportId, status],
    );
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
  for (const key of removedKeys) {
    await removeObjectFiles(env.PZD_AVATAR_QUARANTINE_DIR, key);
  }
  return {
    status: action === 'dismiss' ? 'dismissed' : 'actioned',
    publication: decision,
  };
}

export async function readApprovedAvatar(
  pool: pg.Pool,
  viewerId: string,
  publicId: string,
  env: NodeJS.ProcessEnv = process.env,
  size: 'profile' | 'thumb' = 'profile',
): Promise<Buffer> {
  void pool; void viewerId; void publicId; void env; void size;
  throw new PublicProfileError(410, 'AVATAR_RETIRED');
}

export async function listPendingAvatars(
  pool: pg.Pool,
  moderatorId: string,
  env: NodeJS.ProcessEnv = process.env,
) {
  void pool; void moderatorId; void env;
  throw new PublicProfileError(410, 'AVATAR_RETIRED');
}

export async function readPendingAvatar(
  pool: pg.Pool,
  moderatorId: string,
  objectId: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<Buffer> {
  void pool; void moderatorId; void objectId; void env;
  throw new PublicProfileError(410, 'AVATAR_RETIRED');
}

export async function resolveAvatarReview(
  pool: pg.Pool,
  moderatorId: string,
  objectId: string,
  objectRevision: unknown,
  action: unknown,
  env: NodeJS.ProcessEnv = process.env,
) {
  void pool; void moderatorId; void objectId; void objectRevision; void action; void env;
  throw new PublicProfileError(410, 'AVATAR_RETIRED');
}

const PLAYER_PATH =
  /^\/v1\/players\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/(profile|reports|block|avatar)$/;
const AVATAR_REVIEW_PATH =
  /^\/v1\/moderation\/avatars\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})(?:\/(resolve))?$/;
const RESOLVE_PATH =
  /^\/v1\/moderation\/reports\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/resolve$/;

export async function handlePublicProfileCall(input: {
  pool: pg.Pool;
  playerId: string;
  verified: boolean;
  method: string;
  path: string;
  body: Buffer | null;
  nowMs?: number;
  avatarSize?: 'profile' | 'thumb';
}): Promise<{ status: number; body: unknown; bytes?: Buffer }> {
  if (!publicProfileEnabled()) {
    return { status: 404, body: { error: 'NOT_FOUND' } };
  }
  if (!input.verified) {
    return { status: 403, body: { error: 'RANKED_AUTH_REQUIRED' } };
  }
  const nowMs = input.nowMs ?? Date.now();
  try {
    // Legacy UGC avatar moderation — fail-closed regardless of UGC flags.
    if (input.path === '/v1/moderation/avatars' && input.method === 'GET') {
      throw new PublicProfileError(410, 'AVATAR_RETIRED');
    }
    const review = AVATAR_REVIEW_PATH.exec(input.path);
    if (review && (input.method === 'GET' || input.method === 'POST')) {
      throw new PublicProfileError(410, 'AVATAR_RETIRED');
    }
    if (input.path === '/v1/moderation/reports' && input.method === 'GET') {
      return { status: 200, body: await listOpenReports(input.pool, input.playerId) };
    }
    if (input.path === '/v1/profile/support' && input.method === 'GET') {
      const contact = supportContact();
      if (!contact) return { status: 404, body: { error: 'SUPPORT_UNCONFIGURED' } };
      return { status: 200, body: { contact } };
    }
    if (input.path === '/v1/profile/me/public-data' && input.method === 'DELETE') {
      return {
        status: 200,
        body: await purgePlayerPublicData(input.pool, input.playerId),
      };
    }
    const resolve = RESOLVE_PATH.exec(input.path);
    if (resolve && input.method === 'POST') {
      const parsed = parseJson(input.body);
      const action = parsed && typeof parsed === 'object' && !Array.isArray(parsed)
        ? (parsed as { action?: unknown }).action
        : undefined;
      return {
        status: 200,
        body: await resolveReport(input.pool, input.playerId, resolve[1]!, action),
      };
    }
    if (input.path === '/v1/profile/me/public-settings' && input.method === 'GET') {
      return {
        status: 200,
        body: await readOwnPublicSettings(input.pool, input.playerId, input.verified, nowMs),
      };
    }
    if (input.path === '/v1/profile/me/public-settings' && input.method === 'PATCH') {
      const parsed = parseJson(input.body);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        return { status: 400, body: { error: 'MALFORMED_REQUEST' } };
      }
      return {
        status: 200,
        body: await patchOwnPublicSettings(
          input.pool,
          input.playerId,
          input.verified,
          parsed as PatchBody,
          nowMs,
        ),
      };
    }
    if (input.path === '/v1/profile/me/avatar') {
      throw new PublicProfileError(410, 'AVATAR_RETIRED');
    }
    const match = PLAYER_PATH.exec(input.path);
    if (!match) return { status: 404, body: { error: 'NOT_FOUND' } };
    const publicId = match[1]!;
    const action = match[2];
    if (action === 'avatar') {
      throw new PublicProfileError(410, 'AVATAR_RETIRED');
    }
    if (action === 'profile' && input.method === 'GET') {
      return {
        status: 200,
        body: await readPublicPlayer(input.pool, input.playerId, publicId, input.verified),
      };
    }
    if (action === 'reports' && input.method === 'POST') {
      const parsed = parseJson(input.body);
      const reason = parsed && typeof parsed === 'object' && !Array.isArray(parsed)
        ? (parsed as { reasonCode?: unknown }).reasonCode
        : undefined;
      return {
        status: 201,
        body: await reportPlayer(input.pool, input.playerId, publicId, reason, input.verified),
      };
    }
    if (action === 'block' && (input.method === 'PUT' || input.method === 'DELETE')) {
      return {
        status: 200,
        body: await setBlock(
          input.pool,
          input.playerId,
          publicId,
          input.method === 'PUT',
          input.verified,
        ),
      };
    }
    return { status: 404, body: { error: 'NOT_FOUND' } };
  } catch (error) {
    if (error instanceof PublicProfileError) {
      return { status: error.status, body: { error: error.code } };
    }
    throw error;
  }
}

function parseJson(body: Buffer | null): unknown {
  if (!body || body.length === 0) return null;
  try {
    return JSON.parse(body.toString('utf8'));
  } catch {
    return null;
  }
}

export const PUBLIC_PROFILE_SQL = {
  profileByPublicId: 'player_public_profile WHERE public_id',
  showcaseLimit: 'LIMIT 3',
  recordsLimit: 'LIMIT 3',
  leaderboardBatch: 'player_id = ANY',
} as const;

