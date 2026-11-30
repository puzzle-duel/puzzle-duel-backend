/**
 * PZD-56 idempotent badge award ledger.
 * Never mutates F2-B tournament_on_time_badge rows.
 */
import type pg from 'pg';
import {
  type BadgeId,
  GUEST_ELIGIBLE_BADGES,
  isBadgeId,
} from './badge-catalogue.mts';

export type BadgeAwardProvenance =
  | 'server_award'
  | 'client_reported_guest_sync'
  | 'backfill';

export interface AwardAttempt {
  readonly badgeId: BadgeId;
  readonly evidenceKey: string;
  readonly provenance: BadgeAwardProvenance;
  readonly metadata?: Record<string, unknown>;
}

export interface AwardResult {
  readonly badgeId: BadgeId;
  readonly evidenceKey: string;
  readonly granted: boolean;
  readonly duplicatePrevented: boolean;
}

export async function tryGrantBadgeAward(
  pool: pg.Pool | pg.PoolClient,
  playerId: string,
  attempt: AwardAttempt,
): Promise<AwardResult> {
  if (!playerId || !attempt.evidenceKey || !isBadgeId(attempt.badgeId)) {
    throw new Error('BADGE_AWARD_INVALID');
  }
  if (attempt.evidenceKey.length > 256) {
    throw new Error('BADGE_AWARD_INVALID');
  }
  const result = await pool.query(
    `INSERT INTO player_badge_award
       (player_id, badge_id, evidence_key, provenance, metadata)
     VALUES ($1, $2, $3, $4, $5::jsonb)
     ON CONFLICT (player_id, badge_id, evidence_key) DO NOTHING
     RETURNING badge_id`,
    [
      playerId,
      attempt.badgeId,
      attempt.evidenceKey,
      attempt.provenance,
      JSON.stringify(attempt.metadata ?? {}),
    ],
  );
  const granted = (result.rowCount ?? 0) > 0;
  return {
    badgeId: attempt.badgeId,
    evidenceKey: attempt.evidenceKey,
    granted,
    duplicatePrevented: !granted,
  };
}

export async function countBadgeAwards(
  pool: pg.Pool | pg.PoolClient,
  playerId: string,
  badgeId: BadgeId,
): Promise<number> {
  const result = await pool.query<{ earned_count: string | number }>(
    `SELECT count(*)::int AS earned_count
     FROM player_badge_award
     WHERE player_id = $1 AND badge_id = $2`,
    [playerId, badgeId],
  );
  return Number(result.rows[0]?.earned_count ?? 0);
}

export async function countAllLedgerAwards(
  pool: pg.Pool | pg.PoolClient,
  playerId: string,
): Promise<Map<BadgeId, number>> {
  const result = await pool.query<{
    badge_id: string;
    earned_count: string | number;
  }>(
    `SELECT badge_id, count(*)::int AS earned_count
     FROM player_badge_award
     WHERE player_id = $1
     GROUP BY badge_id`,
    [playerId],
  );
  const map = new Map<BadgeId, number>();
  for (const row of result.rows) {
    if (isBadgeId(row.badge_id)) {
      map.set(row.badge_id, Number(row.earned_count));
    }
  }
  // Unstoppable: prefer stable occurrence indexes; ignore legacy window keys
  // once any occurrence award exists (prevents late-history double-count).
  const unstoppable = await pool.query<{
    occurrence_count: string | number;
    window_count: string | number;
  }>(
    `SELECT
       count(*) FILTER (WHERE evidence_key LIKE 'unstoppable:occurrence:%')::int
         AS occurrence_count,
       count(*) FILTER (WHERE evidence_key LIKE 'unstoppable:window:%')::int
         AS window_count
     FROM player_badge_award
     WHERE player_id = $1 AND badge_id = 'unstoppable'`,
    [playerId],
  );
  const occ = Number(unstoppable.rows[0]?.occurrence_count ?? 0);
  const win = Number(unstoppable.rows[0]?.window_count ?? 0);
  if (occ > 0 || win > 0) {
    map.set('unstoppable', occ > 0 ? occ : win);
  }
  return map;
}

export async function lastAwardedAt(
  pool: pg.Pool | pg.PoolClient,
  playerId: string,
  badgeId: BadgeId,
): Promise<string | null> {
  const result = await pool.query<{ last_earned: string | null }>(
    `SELECT to_char(max(awarded_at) AT TIME ZONE 'UTC', 'YYYY-MM-DD') AS last_earned
     FROM player_badge_award
     WHERE player_id = $1 AND badge_id = $2`,
    [playerId, badgeId],
  );
  return result.rows[0]?.last_earned ?? null;
}

export function assertGuestEligible(badgeId: BadgeId): void {
  if (!GUEST_ELIGIBLE_BADGES.has(badgeId)) {
    throw new Error('BADGE_NOT_GUEST_ELIGIBLE');
  }
}

// Re-export stable evidence helpers used by older call sites / tests.
export {
  loyaltyEvidenceKey,
  practiceMasterEvidenceKey,
  tournamentGuruEvidenceKey,
  unstoppableWindowEvidenceKey as unstoppableEvidenceKey,
} from './badge-milestones.mts';

export function championEvidenceKey(weekId: string, groupId: string): string {
  return `champion:week:${weekId}:group:${groupId}`;
}

export function risingStarEvidenceKey(promotionEventId: string): string {
  return `rising_star:promotion:${promotionEventId}`;
}
