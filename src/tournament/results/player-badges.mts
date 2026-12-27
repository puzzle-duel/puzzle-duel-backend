/**
 * PZD-43 / PZD-56 player badge collection read model.
 *
 * On-Time counts derive from immutable F2-B `tournament_on_time_badge` rows.
 * Other badges count idempotent `player_badge_award` evidence.
 * Prestige is derived client-side (and optionally echoed) from thresholds.
 */
import type pg from 'pg';
import {
  BADGE_IDS,
  type BadgeId,
  DEFAULT_BADGE_THRESHOLDS,
  type BadgeThresholds,
  resolvePrestige,
} from '../badges/badge-catalogue.mts';
import {
  countAllLedgerAwards,
  lastAwardedAt,
} from '../badges/badge-awards.mts';
import { awardFinalizedLeagueBadges } from '../badges/league-badge-awards.mts';
import { leagueSchemaReady } from '../league/league-store.mts';

export const ON_TIME_BADGE_ID = 'on_time' as const;

export interface PlayerBadgeGrant {
  readonly seriesId: string;
  readonly originalUtcDate: string;
  readonly awarded: true;
  readonly claimStartedAtMs: number;
}

export interface PlayerBadgeSummary {
  readonly badgeId: BadgeId;
  readonly earnedCount: number;
  readonly lastEarnedAt: string | null;
  readonly repeatable: true;
  readonly provenance:
    | 'f2b_publication'
    | 'server_award'
    | 'unavailable';
  /** False when product lifecycle cannot yet grant this badge. */
  readonly earnable: boolean;
  readonly earnableBlockedReason: string | null;
  readonly prestige: string | null;
  readonly nextThreshold: number | null;
  readonly thresholds: BadgeThresholds;
  readonly grants: readonly PlayerBadgeGrant[];
}

const LEAGUE_BADGES_BLOCKED: Partial<Record<BadgeId, string>> = {
  champion:
    'League settlement schema is not ready; Champion is catalogued but not earnable.',
  rising_star:
    'Adaptive league settlement is not enabled; Rising Star is catalogued but not earnable.',
};

export interface PlayerBadgesResponse {
  readonly playerScoped: true;
  readonly catalogVersion: 2;
  readonly badges: readonly PlayerBadgeSummary[];
}

const DEFAULT_GRANT_LIMIT = 50;
const MAX_GRANT_LIMIT = 100;

export function clampBadgeGrantLimit(raw: number | undefined): number {
  if (raw === undefined) return DEFAULT_GRANT_LIMIT;
  if (!Number.isSafeInteger(raw) || raw < 1) return DEFAULT_GRANT_LIMIT;
  return Math.min(raw, MAX_GRANT_LIMIT);
}

async function loadThresholds(
  pool: pg.Pool,
): Promise<Readonly<Record<BadgeId, BadgeThresholds>>> {
  try {
    const result = await pool.query<{
      badge_id: string;
      bronze: number;
      silver: number;
      gold: number;
      platinum: number;
      diamond: number;
      mythic: number;
    }>(
      `SELECT badge_id, bronze, silver, gold, platinum, diamond, mythic
       FROM badge_prestige_threshold`,
    );
    if (result.rows.length === 0) return DEFAULT_BADGE_THRESHOLDS;
    const map = { ...DEFAULT_BADGE_THRESHOLDS };
    for (const row of result.rows) {
      if ((BADGE_IDS as readonly string[]).includes(row.badge_id)) {
        map[row.badge_id as BadgeId] = {
          bronze: Number(row.bronze),
          silver: Number(row.silver),
          gold: Number(row.gold),
          platinum: Number(row.platinum),
          diamond: Number(row.diamond),
          mythic: Number(row.mythic),
        };
      }
    }
    return map;
  } catch {
    // Table may be absent before migration 0011 — fall back to defaults.
    return DEFAULT_BADGE_THRESHOLDS;
  }
}

async function loadOnTime(
  pool: pg.Pool,
  playerId: string,
  grantLimit: number,
  thresholds: BadgeThresholds,
): Promise<PlayerBadgeSummary> {
  const countResult = await pool.query<{ earned_count: string | number }>(
    `SELECT count(*)::int AS earned_count
     FROM tournament_daily_series_completion AS completion
     INNER JOIN tournament_on_time_badge AS badge
       ON badge.series_id = completion.series_id
      AND badge.claim_started_at_ms = completion.claim_started_at_ms
      AND badge.original_utc_date = completion.original_utc_date
     WHERE completion.player_id = $1
       AND badge.awarded = true`,
    [playerId],
  );
  const earnedCount = Number(countResult.rows[0]?.earned_count ?? 0);

  const grantsResult = await pool.query<{
    series_id: string;
    original_utc_date: string;
    claim_started_at_ms: string | number;
  }>(
    `SELECT completion.series_id,
            to_char(completion.original_utc_date, 'YYYY-MM-DD') AS original_utc_date,
            completion.claim_started_at_ms
     FROM tournament_daily_series_completion AS completion
     INNER JOIN tournament_on_time_badge AS badge
       ON badge.series_id = completion.series_id
      AND badge.claim_started_at_ms = completion.claim_started_at_ms
      AND badge.original_utc_date = completion.original_utc_date
     WHERE completion.player_id = $1
       AND badge.awarded = true
     ORDER BY completion.original_utc_date DESC, completion.claim_started_at_ms DESC
     LIMIT $2`,
    [playerId, grantLimit],
  );

  const grants: PlayerBadgeGrant[] = grantsResult.rows.map((row) => ({
    seriesId: String(row.series_id),
    originalUtcDate: String(row.original_utc_date),
    awarded: true as const,
    claimStartedAtMs: Number(row.claim_started_at_ms),
  }));

  const prestige = resolvePrestige(thresholds, earnedCount);
  return {
    badgeId: ON_TIME_BADGE_ID,
    earnedCount,
    lastEarnedAt: grants[0]?.originalUtcDate ?? null,
    repeatable: true,
    provenance: 'f2b_publication',
    earnable: true,
    earnableBlockedReason: null,
    prestige: prestige.prestige,
    nextThreshold: prestige.nextThreshold,
    thresholds,
    grants,
  };
}

/**
 * Load badge collection for [playerId] only. Never accept a client-supplied
 * player id for authorization — callers must pass the verified session id.
 */
export async function loadPlayerBadgeCollection(
  pool: pg.Pool,
  playerId: string,
  options?: { grantLimit?: number },
): Promise<PlayerBadgesResponse> {
  if (typeof playerId !== 'string' || playerId.length === 0) {
    throw new Error('PLAYER_ID_REQUIRED');
  }
  const grantLimit = clampBadgeGrantLimit(options?.grantLimit);
  const thresholds = await loadThresholds(pool);

  // Recover awards if settlement committed and the badge write was interrupted.
  // Only FINAL league rows are eligible; OPEN weeks and missing seasons award nothing.
  try {
    await awardFinalizedLeagueBadges(pool, { playerId });
  } catch {
    // Badge read stays available; the next settlement retry or read reconciles.
  }

  const onTime = await loadOnTime(
    pool,
    playerId,
    grantLimit,
    thresholds.on_time,
  );

  let ledgerCounts = new Map<BadgeId, number>();
  try {
    ledgerCounts = await countAllLedgerAwards(pool, playerId);
  } catch {
    ledgerCounts = new Map();
  }

  // Operational readiness is not a product toggle. A missing schema cannot grant a badge.
  const leagueReady = await leagueSchemaReady(pool).catch(() => false);
  const badges: PlayerBadgeSummary[] = [];
  for (const badgeId of BADGE_IDS) {
    if (badgeId === 'on_time') {
      badges.push(onTime);
      continue;
    }
    const earnedCount = ledgerCounts.get(badgeId) ?? 0;
    let last: string | null = null;
    if (earnedCount > 0) {
      try {
        last = await lastAwardedAt(pool, playerId, badgeId);
      } catch {
        last = null;
      }
    }
    const prestige = resolvePrestige(thresholds[badgeId], earnedCount);
    const blocked = leagueReady
      ? null
      : (LEAGUE_BADGES_BLOCKED[badgeId] ?? null);
    badges.push({
      badgeId,
      earnedCount,
      lastEarnedAt: last,
      repeatable: true,
      provenance: 'server_award',
      earnable: blocked === null,
      earnableBlockedReason: blocked,
      prestige: prestige.prestige,
      nextThreshold: prestige.nextThreshold,
      thresholds: thresholds[badgeId],
      grants: [],
    });
  }

  return {
    playerScoped: true,
    catalogVersion: 2,
    badges,
  };
}
