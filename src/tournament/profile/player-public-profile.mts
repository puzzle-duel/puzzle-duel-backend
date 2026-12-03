/**
 * PZD-61 public profile reads and self edits.
 * Leaderboard reads never write. Profile views never write.
 * A custom avatar is served only after moderator approval, and only to an
 * authenticated viewer who is not blocked.
 */
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { mkdir, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import { AvatarImageError, reencodeAvatar } from './avatar-image.mts';
import { insertPublicIdentity, stablePublicId, systemNickname } from './public-id.mts';
import type pg from 'pg';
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

export { stablePublicId };

export const BUNDLED_AVATAR_KEYS = [
  'avatar_01', 'avatar_02', 'avatar_03', 'avatar_04',
  'avatar_05', 'avatar_06', 'avatar_07', 'avatar_08',
  'avatar_09', 'avatar_10', 'avatar_11', 'avatar_12',
] as const;

export const DEFAULT_AVATAR_KEY = 'avatar_01';
/** Not an approved legal text. Mutations require PZD_VISIBILITY_TERMS_VERSION. */
export const VISIBILITY_TERMS_VERSION_UNAPPROVED = 'pzd-61-provisional-visibility-v1';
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

/** Public surfaces keep the system nickname and omit chosen showcase without current consent. */
export function publicConsentProjection(input: {
  consented: boolean;
  nickname: string;
  publicId: string;
  avatarKind: string;
  avatarKey: string;
  termsVersion: string | null;
  showcase: readonly unknown[];
  env?: NodeJS.ProcessEnv;
}): {
  nickname: string;
  avatarKey: string;
  avatarKind: 'bundled' | 'custom';
  customAvatarPublic: boolean;
  showcase: readonly unknown[];
} {
  const served = input.consented && customAvatarServed({
    termsVersion: input.termsVersion,
    avatarKind: input.avatarKind,
    env: input.env,
  });
  return {
    nickname: input.consented ? input.nickname : systemNickname(input.publicId).display,
    avatarKey: input.consented ? input.avatarKey : DEFAULT_AVATAR_KEY,
    avatarKind: served ? 'custom' : 'bundled',
    customAvatarPublic: served,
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
  identityHidden?: boolean;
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

async function loadByPlayer(pool: ProfileDb, playerId: string): Promise<ProfileRow | null> {
  const result = await pool.query<ProfileRow>(
    `SELECT player_id, public_id::text, nickname, nickname_key,
            nickname_changed_at, nickname_change_count, avatar_kind, avatar_key,
            avatar_revision, profile_revision, moderation_status, terms_version
     FROM player_public_profile
     WHERE player_id = $1`,
    [playerId],
  );
  return result.rows[0] ?? null;
}

async function loadByPublicId(pool: ProfileDb, publicId: string): Promise<ProfileRow | null> {
  const result = await pool.query<ProfileRow>(
    `SELECT player_id, public_id::text, nickname, nickname_key,
            nickname_changed_at, nickname_change_count, avatar_kind, avatar_key,
            avatar_revision, profile_revision, moderation_status, terms_version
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
  extras: { pending: boolean; blockedPublicIds: string[] } = { pending: false, blockedPublicIds: [] },
) {
  const until = cooldownUntil(
    row.nickname_change_count,
    changedAtMs(row.nickname_changed_at),
    nowMs,
  );
  const approvedTerms = approvedVisibilityTermsVersion();
  return {
    publicId: row.public_id,
    nickname: row.nickname,
    nicknameChangeCount: row.nickname_change_count,
    nicknameCooldownUntil: until === null ? null : new Date(until).toISOString(),
    avatarKind: customAvatarServed({ termsVersion: row.terms_version, avatarKind: row.avatar_kind })
      ? 'custom' as const
      : 'bundled' as const,
    avatarKey: row.avatar_key,
    customAvatarPending: extras.pending,
    customAvatarPublic: customAvatarServed({ termsVersion: row.terms_version, avatarKind: row.avatar_kind }),
    avatarRevision: row.avatar_revision,
    profileRevision: row.profile_revision,
    showcase,
    tournamentRecords: verified ? records : [],
    tournamentRecordsVisible: verified,
    visibilityTermsApproved: approvedTerms !== null,
    visibilityTermsVersion: approvedTerms,
    visibilityTermsAccepted: approvedTerms !== null && row.terms_version === approvedTerms,
    blockedPublicIds: extras.blockedPublicIds,
    nicknamePolicy: {
      min: 3,
      max: 20,
      cooldownMs: NICKNAME_COOLDOWN_MS,
      provisional: NICKNAME_POLICY_PROVISIONAL,
    },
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
  const pending = await pool.query<{ pending: boolean }>(
    `SELECT EXISTS (
       SELECT 1 FROM player_avatar_object WHERE player_id = $1 AND status = 'pending'
     ) AS pending`,
    [playerId],
  );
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
  return selfDocument(row, showcase, records, verified, nowMs, {
    pending: pending.rows[0]?.pending === true,
    blockedPublicIds: blocks.rows.map((item) => item.public_id),
  });
}

type PatchBody = {
  profileRevision?: unknown;
  nickname?: unknown;
  avatarKey?: unknown;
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
  requireReady(await schemaReady(pool));
  const approvedTerms = approvedVisibilityTermsVersion();
  const revision = body.profileRevision;
  if (typeof revision !== 'number' || !Number.isInteger(revision) || revision < 1) {
    throw new PublicProfileError(400, 'MALFORMED_REQUEST');
  }
  const wantsNick = body.nickname !== undefined;
  const wantsAvatar = body.avatarKey !== undefined;
  const wantsShowcase = body.showcaseBadgeIds !== undefined;
  const wantsTerms = body.acceptVisibilityTerms === true;
  if (!wantsNick && !wantsAvatar && !wantsShowcase && !wantsTerms) {
    throw new PublicProfileError(400, 'MALFORMED_REQUEST');
  }
  let nickname: { display: string; key: string } | null = null;
  if (wantsNick) {
    const decision = validateNickname(body.nickname);
    if (!decision.ok) throw new PublicProfileError(422, decision.code);
    nickname = decision;
  }
  let avatarKey: string | null = null;
  if (wantsAvatar) {
    if (typeof body.avatarKey !== 'string' || !(BUNDLED_AVATAR_KEYS as readonly string[]).includes(body.avatarKey)) {
      throw new PublicProfileError(422, 'AVATAR_INVALID');
    }
    avatarKey = body.avatarKey;
  }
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
    const mutating = wantsNick || wantsAvatar || wantsShowcase;
    if (wantsTerms && approvedTerms === null) throw new PublicProfileError(422, 'TERMS_REQUIRED');
    if (mutating && !visibilityConsentAccepted(row.terms_version, approvedTerms, wantsTerms)) {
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
           terms_version = CASE WHEN $8 THEN $9 ELSE terms_version END,
           updated_at = clock_timestamp()
       WHERE player_id = $1 AND profile_revision = $10`,
      [
        playerId,
        nextNickname,
        nextKey,
        nextCount,
        nextChanged,
        nextAvatar,
        avatarChanged,
        wantsTerms && approvedTerms !== null,
        approvedTerms,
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
    termsVersion: row.terms_version,
    showcase,
  });
  return {
    publicId: row.public_id,
    nickname: visible.nickname,
    avatarKind: visible.avatarKind,
    avatarKey: visible.avatarKey,
    customAvatarPublic: visible.customAvatarPublic,
    avatarRevision: row.avatar_revision,
    profileRevision: row.profile_revision,
    showcase: visible.showcase,
    tournamentRecords: records,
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
  return withAvatarLock(playerId, async () => {
    if (!avatarUgcEnabled(env)) throw new PublicProfileError(403, 'AVATAR_UGC_DISABLED');
    requireReady(await schemaReady(pool));
    const dir = env.PZD_AVATAR_QUARANTINE_DIR;
    if (!dir || !isAbsolute(dir)) {
      throw new PublicProfileError(503, 'AVATAR_STORAGE_UNCONFIGURED');
    }
    if (bytes.length > AVATAR_MAX_BYTES) throw new PublicProfileError(413, 'AVATAR_TOO_LARGE');
    const profile = await ensureProfile(pool, playerId);
    const approvedTerms = approvedVisibilityTermsVersion(env);
    if (!visibilityConsentAccepted(profile.terms_version, approvedTerms, false)) {
      throw new PublicProfileError(422, 'TERMS_REQUIRED');
    }
    if (!allowAvatarUpload(playerId, nowMs)) {
      throw new PublicProfileError(429, 'AVATAR_RATE_LIMITED');
    }
    let encoded: { profile: Buffer; thumb: Buffer };
    try {
      encoded = await reencodeAvatar(bytes);
    } catch (error) {
      if (error instanceof AvatarImageError) throw new PublicProfileError(422, 'AVATAR_INVALID');
      throw error;
    }
    const folder = createHash('sha256').update(playerId).digest('hex');
    const objectKey = `${folder}/${randomBytes(16).toString('hex')}`;
    const objectId = randomUUID();
    inFlightAvatarKeys.add(objectKey);
    try {
      await writePrivateFile(dir, objectKey, encoded.profile);
      await writePrivateFile(dir, `${objectKey}.thumb`, encoded.thumb);
    } catch (error) {
      inFlightAvatarKeys.delete(objectKey);
      await removeObjectFiles(dir, objectKey);
      throw error;
    }
    const client = await pool.connect();
    let replaced: string | undefined;
    let revision = profile.profile_revision;
    let objectRevision = 1;
    try {
      await client.query('BEGIN');
      await client.query(
        `SELECT player_id FROM player_public_profile WHERE player_id = $1 FOR UPDATE`,
        [playerId],
      );
      const previous = await client.query<{ object_key: string }>(
        `SELECT object_key FROM player_avatar_object
         WHERE player_id = $1 AND status = 'pending' FOR UPDATE`,
        [playerId],
      );
      replaced = previous.rows[0]?.object_key;
      const stored = await client.query<{ object_revision: number }>(
        `INSERT INTO player_avatar_object (
           player_id, object_key, status, byte_size, media_type, object_id
         ) VALUES ($1, $2, 'pending', $3, 'image/jpeg', $4)
         ON CONFLICT (player_id, status) DO UPDATE
           SET object_key = EXCLUDED.object_key,
               object_id = EXCLUDED.object_id,
               object_revision = player_avatar_object.object_revision + 1,
               byte_size = EXCLUDED.byte_size,
               media_type = 'image/jpeg',
               created_at = clock_timestamp()
         RETURNING object_revision`,
        [playerId, objectKey, encoded.profile.length, objectId],
      );
      objectRevision = stored.rows[0]?.object_revision ?? 1;
      const bumped = await client.query<{ profile_revision: number }>(
        `UPDATE player_public_profile
         SET avatar_revision = avatar_revision + 1,
             profile_revision = profile_revision + 1,
             updated_at = clock_timestamp()
         WHERE player_id = $1
         RETURNING profile_revision`,
        [playerId],
      );
      revision = bumped.rows[0]?.profile_revision ?? revision + 1;
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK');
      await removeObjectFiles(dir, objectKey);
      if (isMissingRelation(error)) throw new PublicProfileError(503, 'SCHEMA_NOT_READY');
      throw error;
    } finally {
      inFlightAvatarKeys.delete(objectKey);
      client.release();
    }
    if (replaced && replaced !== objectKey) await removeObjectFiles(dir, replaced);
    return {
      accepted: true,
      public: false,
      profileRevision: revision,
      objectId,
      objectRevision,
    };
  });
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
  return withAvatarLock(playerId, () => clearAvatarUnlocked(pool, playerId, env));
}

async function clearAvatarUnlocked(pool: pg.Pool, playerId: string, env: NodeJS.ProcessEnv) {
  requireReady(await schemaReady(pool));
  const client = await pool.connect();
  let keys: string[] = [];
  try {
    await client.query('BEGIN');
    await client.query(
      `SELECT player_id FROM player_public_profile WHERE player_id = $1 FOR UPDATE`,
      [playerId],
    );
    const existing = await client.query<{ object_key: string }>(
      `DELETE FROM player_avatar_object WHERE player_id = $1 RETURNING object_key`,
      [playerId],
    );
    keys = existing.rows.map((row) => row.object_key);
    await client.query(
      `UPDATE player_public_profile
       SET avatar_kind = 'bundled',
           avatar_key = CASE WHEN avatar_kind = 'bundled' THEN avatar_key ELSE $2 END,
           avatar_revision = avatar_revision + 1,
           profile_revision = profile_revision + 1,
           updated_at = clock_timestamp()
       WHERE player_id = $1`,
      [playerId, DEFAULT_AVATAR_KEY],
    );
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
  for (const key of keys) await removeObjectFiles(env.PZD_AVATAR_QUARANTINE_DIR, key);
  return { avatarKey: DEFAULT_AVATAR_KEY, customAvatarPublic: false };
}

export async function enrichLeaderboardRows(
  pool: pg.Pool,
  viewerId: string,
  rows: readonly PlainRow[],
  includeIdentity: boolean,
): Promise<LeaderboardIdentityRow[]> {
  const plain = rows.map((row) => ({
    score: row.score,
    rank: row.rank,
    displayPosition: row.displayPosition,
    onTimeAwarded: row.onTimeAwarded,
    self: row.self,
  }));
  if (!includeIdentity || !publicProfileEnabled() || rows.length === 0) return plain;
  try {
    if (!(await schemaReady(pool))) return plain;
  } catch {
    return plain;
  }
  const ids = rows.map((row) => row.playerId);
  try {
    const profiles = await pool.query<{
      player_id: string;
      public_id: string;
      nickname: string;
      avatar_kind: string;
      avatar_key: string;
      avatar_revision: number;
      terms_version: string | null;
      moderation_status: string;
    }>(
      `SELECT player_id, public_id::text, nickname, avatar_kind, avatar_key,
              avatar_revision, terms_version, moderation_status
       FROM player_public_profile
       WHERE player_id = ANY($1::text[])`,
      [ids],
    );
    const blocks = await pool.query<{ other_id: string }>(
      `SELECT blocked_player_id AS other_id
       FROM player_block
       WHERE blocker_player_id = $1 AND blocked_player_id = ANY($2::text[])
       UNION
       SELECT blocker_player_id AS other_id
       FROM player_block
       WHERE blocked_player_id = $1 AND blocker_player_id = ANY($2::text[])`,
      [viewerId, ids],
    );
    const identities = new Map<string, {
      publicId: string;
      nickname: string;
      avatarKey: string | null;
      avatarRevision: number;
      customAvatar: boolean;
      hidden: boolean;
    }>();
    for (const row of profiles.rows) {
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
        termsVersion: row.terms_version,
        showcase: [],
      });
      identities.set(row.player_id, {
        publicId: row.public_id,
        nickname: visible.nickname,
        avatarKey: visible.avatarKey,
        avatarRevision: row.avatar_revision,
        customAvatar: visible.customAvatarPublic,
        hidden: row.moderation_status !== 'clear',
      });
    }
    return applyPublicIdentity(rows, identities, new Set(blocks.rows.map((row) => row.other_id)));
  } catch {
    return plain;
  }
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
  if (!avatarUgcEnabled(env)) throw new PublicProfileError(404, 'NOT_FOUND');
  if (!PUBLIC_ID_RE.test(publicId)) throw new PublicProfileError(404, 'NOT_FOUND');
  requireReady(await schemaReady(pool));
  const row = await loadByPublicId(pool, publicId);
  if (!row || row.moderation_status !== 'clear' || !customAvatarServed({
    termsVersion: row.terms_version,
    avatarKind: row.avatar_kind,
    env,
  })) {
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
  const object = await pool.query<{ object_key: string }>(
    `SELECT object_key FROM player_avatar_object
     WHERE player_id = $1 AND status = 'approved'`,
    [row.player_id],
  );
  const key = object.rows[0]?.object_key;
  const dir = env.PZD_AVATAR_QUARANTINE_DIR;
  if (!key || !OBJECT_KEY_RE.test(key) || !dir || !isAbsolute(dir)) {
    throw new PublicProfileError(404, 'NOT_FOUND');
  }
  try {
    return await readFile(join(dir, size === 'thumb' ? `${key}.thumb` : key));
  } catch {
    throw new PublicProfileError(404, 'NOT_FOUND');
  }
}

const PLAYER_PATH =
  /^\/v1\/players\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/(profile|reports|block|avatar)$/;
const AVATAR_REVIEW_PATH =
  /^\/v1\/moderation\/avatars\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})(?:\/(resolve))?$/;

export async function listPendingAvatars(
  pool: pg.Pool,
  moderatorId: string,
  env: NodeJS.ProcessEnv = process.env,
) {
  if (!isModerator(moderatorId, env)) throw new PublicProfileError(403, 'MODERATION_FORBIDDEN');
  requireReady(await schemaReady(pool));
  const rows = await pool.query<{
    object_id: string;
    object_revision: number;
    target_public_id: string;
    created_at: Date;
  }>(
    `SELECT object.object_id::text, object.object_revision, profile.public_id::text AS target_public_id,
            object.created_at
     FROM player_avatar_object AS object
     JOIN player_public_profile AS profile ON profile.player_id = object.player_id
     WHERE object.status = 'pending'
     ORDER BY object.created_at
     LIMIT 50`,
  );
  return {
    avatars: rows.rows.map((row) => ({
      objectId: row.object_id,
      objectRevision: row.object_revision,
      targetPublicId: row.target_public_id,
      submittedAt: row.created_at.toISOString(),
    })),
  };
}

export async function readPendingAvatar(
  pool: pg.Pool,
  moderatorId: string,
  objectId: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<Buffer> {
  if (!isModerator(moderatorId, env)) throw new PublicProfileError(403, 'MODERATION_FORBIDDEN');
  requireReady(await schemaReady(pool));
  const row = await pool.query<{ object_key: string }>(
    `SELECT object_key FROM player_avatar_object
     WHERE object_id = $1 AND status = 'pending'`,
    [objectId],
  );
  const key = row.rows[0]?.object_key;
  const dir = env.PZD_AVATAR_QUARANTINE_DIR;
  if (!key || !OBJECT_KEY_RE.test(key) || !dir || !isAbsolute(dir)) {
    throw new PublicProfileError(404, 'NOT_FOUND');
  }
  try {
    return await readFile(join(dir, key));
  } catch {
    throw new PublicProfileError(404, 'NOT_FOUND');
  }
}

export async function resolveAvatarReview(
  pool: pg.Pool,
  moderatorId: string,
  objectId: string,
  objectRevision: unknown,
  action: unknown,
  env: NodeJS.ProcessEnv = process.env,
) {
  if (!isModerator(moderatorId, env)) throw new PublicProfileError(403, 'MODERATION_FORBIDDEN');
  if (action !== 'approve' && action !== 'reject') {
    throw new PublicProfileError(400, 'MALFORMED_REQUEST');
  }
  if (typeof objectRevision !== 'number' || !Number.isInteger(objectRevision) || objectRevision < 1) {
    throw new PublicProfileError(400, 'MALFORMED_REQUEST');
  }
  requireReady(await schemaReady(pool));
  const located = await pool.query<{ player_id: string }>(
    `SELECT player_id FROM player_avatar_object WHERE object_id = $1 AND status = 'pending'`,
    [objectId],
  );
  const playerId = located.rows[0]?.player_id;
  if (!playerId) throw new PublicProfileError(409, 'REVISION_CONFLICT');
  return withAvatarLock(playerId, async () => {
    const client = await pool.connect();
    let removed: string | undefined;
    try {
      await client.query('BEGIN');
      await client.query(
        `SELECT player_id FROM player_public_profile WHERE player_id = $1 FOR UPDATE`,
        [playerId],
      );
      const pending = await client.query<{
        object_key: string;
        object_revision: number;
        terms_version: string | null;
      }>(
        `SELECT object.object_key, object.object_revision, profile.terms_version
         FROM player_avatar_object AS object
         JOIN player_public_profile AS profile ON profile.player_id = object.player_id
         WHERE object.player_id = $1 AND object.status = 'pending'
         FOR UPDATE`,
        [playerId],
      );
      const row = pending.rows[0];
      if (!row || row.object_revision !== objectRevision) {
        throw new PublicProfileError(409, 'REVISION_CONFLICT');
      }
      const current = await client.query<{ object_id: string }>(
        `SELECT object_id::text FROM player_avatar_object
         WHERE player_id = $1 AND status = 'pending' AND object_id = $2`,
        [playerId, objectId],
      );
      if (!current.rows[0]) throw new PublicProfileError(409, 'REVISION_CONFLICT');
      if (action === 'approve' && !visibilityConsentAccepted(
        row.terms_version,
        approvedVisibilityTermsVersion(env),
        false,
      )) {
        throw new PublicProfileError(422, 'TERMS_REQUIRED');
      }
      if (action === 'approve' && !avatarUgcEnabled(env)) {
        throw new PublicProfileError(403, 'AVATAR_UGC_DISABLED');
      }
      if (action === 'approve') {
        const previous = await client.query<{ object_key: string }>(
          `DELETE FROM player_avatar_object
           WHERE player_id = $1 AND status = 'approved'
           RETURNING object_key`,
          [playerId],
        );
        removed = previous.rows[0]?.object_key;
        await client.query(
          `UPDATE player_avatar_object SET status = 'approved'
           WHERE player_id = $1 AND status = 'pending' AND object_id = $2
             AND object_revision = $3`,
          [playerId, objectId, objectRevision],
        );
        await client.query(
          `UPDATE player_public_profile
           SET avatar_kind = 'custom',
               avatar_revision = avatar_revision + 1,
               profile_revision = profile_revision + 1,
               updated_at = clock_timestamp()
           WHERE player_id = $1`,
          [playerId],
        );
      } else {
        const rejected = await client.query<{ object_key: string }>(
          `DELETE FROM player_avatar_object
           WHERE player_id = $1 AND status = 'pending' AND object_id = $2
             AND object_revision = $3
           RETURNING object_key`,
          [playerId, objectId, objectRevision],
        );
        removed = rejected.rows[0]?.object_key;
      }
      await client.query(
        `INSERT INTO player_avatar_moderation_audit (
           audit_id, object_id, player_id, object_revision, moderator_player_id, action
         ) VALUES ($1, $2, $3, $4, $5, $6)`,
        [randomUUID(), objectId, playerId, objectRevision, moderatorId, action],
      );
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
    if (removed && removed !== undefined) await removeObjectFiles(env.PZD_AVATAR_QUARANTINE_DIR, removed);
    return { action, objectId, objectRevision };
  });
}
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
    if (input.path === '/v1/moderation/avatars' && input.method === 'GET') {
      return { status: 200, body: await listPendingAvatars(input.pool, input.playerId) };
    }
    const review = AVATAR_REVIEW_PATH.exec(input.path);
    if (review && input.method === 'GET' && review[2] === undefined) {
      return {
        status: 200,
        body: null,
        bytes: await readPendingAvatar(input.pool, input.playerId, review[1]!),
      };
    }
    if (review && input.method === 'POST' && review[2] === 'resolve') {
      const parsed = parseJson(input.body);
      const body = parsed && typeof parsed === 'object' && !Array.isArray(parsed)
        ? parsed as { action?: unknown; objectRevision?: unknown }
        : {};
      return {
        status: 200,
        body: await resolveAvatarReview(
          input.pool,
          input.playerId,
          review[1]!,
          body.objectRevision,
          body.action,
        ),
      };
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
    if (input.path === '/v1/profile/me/avatar' && input.method === 'PUT') {
      if (!input.body || input.body.length === 0) {
        return { status: 400, body: { error: 'MALFORMED_REQUEST' } };
      }
      return {
        status: 202,
        body: await quarantineAvatar(input.pool, input.playerId, input.body, nowMs),
      };
    }
    if (input.path === '/v1/profile/me/avatar' && input.method === 'DELETE') {
      return {
        status: 200,
        body: await clearAvatar(input.pool, input.playerId),
      };
    }
    const match = PLAYER_PATH.exec(input.path);
    if (!match) return { status: 404, body: { error: 'NOT_FOUND' } };
    const publicId = match[1]!;
    const action = match[2];
    if (action === 'avatar' && input.method === 'GET') {
      return {
        status: 200,
        body: null,
        bytes: await readApprovedAvatar(
          input.pool,
          input.playerId,
          publicId,
          process.env,
          input.avatarSize ?? 'profile',
        ),
      };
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
