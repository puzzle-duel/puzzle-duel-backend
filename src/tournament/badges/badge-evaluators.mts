/**
 * PZD-56 server-side award evaluators.
 * Competitive badges never trust client-claimed counts.
 */
import type pg from 'pg';
import {
  practiceMasterOccurrences,
  unstoppableOccurrencesFromStreakDays,
} from './badge-catalogue.mts';
import {
  championEvidenceKey,
  loyaltyEvidenceKey,
  practiceMasterEvidenceKey,
  risingStarEvidenceKey,
  tournamentGuruEvidenceKey,
  tryGrantBadgeAward,
  unstoppableEvidenceKey,
  type AwardResult,
} from './badge-awards.mts';

const UTC_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

export function assertUtcDate(value: string): string {
  if (!UTC_DATE_RE.test(value)) throw new Error('INVALID_UTC_DATE');
  return value;
}

/** ISO week id YYYY-Www for a UTC date (Mon-start weeks). */
export function utcWeekId(utcDate: string): string {
  assertUtcDate(utcDate);
  const [y, m, d] = utcDate.split('-').map(Number);
  const date = new Date(Date.UTC(y!, m! - 1, d!));
  // ISO week date algorithm
  const dayNum = date.getUTCDay() || 7;
  date.setUTCDate(date.getUTCDate() + 4 - dayNum);
  const yearStart = new Date(Date.UTC(date.getUTCFullYear(), 0, 1));
  const weekNo = Math.ceil(
    ((date.getTime() - yearStart.getTime()) / 86400000 + 1) / 7,
  );
  const weekYear = date.getUTCFullYear();
  return `${weekYear}-W${String(weekNo).padStart(2, '0')}`;
}

export async function evaluateLoyaltyForUtcDate(
  pool: pg.Pool | pg.PoolClient,
  playerId: string,
  utcDate: string,
): Promise<AwardResult> {
  return tryGrantBadgeAward(pool, playerId, {
    badgeId: 'loyalty',
    evidenceKey: loyaltyEvidenceKey(assertUtcDate(utcDate)),
    provenance: 'server_award',
    metadata: { utcDate },
  });
}

export async function evaluatePracticeMasterMilestones(
  pool: pg.Pool | pg.PoolClient,
  playerId: string,
  completedPracticeGames: number,
): Promise<AwardResult[]> {
  const occurrences = practiceMasterOccurrences(completedPracticeGames);
  const results: AwardResult[] = [];
  for (let i = 1; i <= occurrences; i++) {
    results.push(
      await tryGrantBadgeAward(pool, playerId, {
        badgeId: 'practice_master',
        evidenceKey: practiceMasterEvidenceKey(i),
        provenance: 'server_award',
        metadata: { occurrence: i, completedPracticeGames },
      }),
    );
  }
  return results;
}

export async function evaluateUnstoppableMilestones(
  pool: pg.Pool | pg.PoolClient,
  playerId: string,
  consecutiveActiveDays: number,
): Promise<AwardResult[]> {
  const occurrences = unstoppableOccurrencesFromStreakDays(consecutiveActiveDays);
  const results: AwardResult[] = [];
  for (let i = 1; i <= occurrences; i++) {
    results.push(
      await tryGrantBadgeAward(pool, playerId, {
        badgeId: 'unstoppable',
        evidenceKey: unstoppableEvidenceKey(i),
        provenance: 'server_award',
        metadata: { occurrence: i, consecutiveActiveDays },
      }),
    );
  }
  return results;
}

/**
 * Tournament Guru: all required official days in the UTC week completed.
 * Required day count comes from distinct completion dates in that week —
 * does not hardcode difficulties; uses completed-day coverage vs expectedDays.
 */
export async function evaluateTournamentGuruForWeek(
  pool: pg.Pool | pg.PoolClient,
  playerId: string,
  weekId: string,
  completedDayCount: number,
  requiredDayCount: number,
): Promise<AwardResult | null> {
  if (requiredDayCount < 1 || completedDayCount < requiredDayCount) {
    return null;
  }
  return tryGrantBadgeAward(pool, playerId, {
    badgeId: 'tournament_guru',
    evidenceKey: tournamentGuruEvidenceKey(weekId),
    provenance: 'server_award',
    metadata: { weekId, completedDayCount, requiredDayCount },
  });
}

/**
 * Champion after authoritative weekly finalization. Temporary ranks must not call this.
 */
export async function evaluateChampionFinalized(
  pool: pg.Pool | pg.PoolClient,
  playerId: string,
  weekId: string,
  groupId: string,
  finalizedRank: number,
): Promise<AwardResult | null> {
  if (finalizedRank !== 1) return null;
  return tryGrantBadgeAward(pool, playerId, {
    badgeId: 'champion',
    evidenceKey: championEvidenceKey(weekId, groupId),
    provenance: 'server_award',
    metadata: { weekId, groupId, finalizedRank },
  });
}

/**
 * Rising Star on finalized promotion events only (not initial assignment).
 * League ladder product is not fully shipped — callers must pass a real
 * promotionEventId only when a higher-league promotion is finalized.
 */
export async function evaluateRisingStarPromotion(
  pool: pg.Pool | pg.PoolClient,
  playerId: string,
  promotionEventId: string,
): Promise<AwardResult> {
  if (!promotionEventId) throw new Error('PROMOTION_EVENT_REQUIRED');
  return tryGrantBadgeAward(pool, playerId, {
    badgeId: 'rising_star',
    evidenceKey: risingStarEvidenceKey(promotionEventId),
    provenance: 'server_award',
    metadata: { promotionEventId },
  });
}

/**
 * Record a practice completion (idempotent by completion_id) then evaluate milestones.
 * Client-reported evidence is not cryptographically trustworthy; document that limitation.
 */
export async function recordPracticeCompletionAndEvaluate(
  pool: pg.Pool,
  playerId: string,
  input: {
    completionId: string;
    completedAtMs: number;
    utcDate: string;
    difficulty: 'easy' | 'medium' | 'hard';
    rulesVersion: string;
    generatorVersion: string;
  },
): Promise<{
  inserted: boolean;
  totalCompletions: number;
  awards: AwardResult[];
}> {
  assertUtcDate(input.utcDate);
  const insert = await pool.query(
    `INSERT INTO player_practice_completion
       (player_id, completion_id, completed_at_ms, utc_date, difficulty,
        rules_version, generator_version, provenance)
     VALUES ($1, $2, $3, $4::date, $5, $6, $7, 'client_reported_practice')
     ON CONFLICT (player_id, completion_id) DO NOTHING
     RETURNING completion_id`,
    [
      playerId,
      input.completionId,
      input.completedAtMs,
      input.utcDate,
      input.difficulty,
      input.rulesVersion,
      input.generatorVersion,
    ],
  );
  const inserted = (insert.rowCount ?? 0) > 0;

  const countRes = await pool.query<{ c: string | number }>(
    `SELECT count(*)::int AS c FROM player_practice_completion WHERE player_id = $1`,
    [playerId],
  );
  const totalCompletions = Number(countRes.rows[0]?.c ?? 0);

  const awards: AwardResult[] = [];
  awards.push(
    ...(await evaluatePracticeMasterMilestones(pool, playerId, totalCompletions)),
  );
  awards.push(await evaluateLoyaltyForUtcDate(pool, playerId, input.utcDate));

  // Recompute consecutive active UTC days ending at input.utcDate for Unstoppable.
  const daysRes = await pool.query<{ utc_date: string }>(
    `SELECT DISTINCT to_char(utc_date, 'YYYY-MM-DD') AS utc_date
     FROM player_practice_completion
     WHERE player_id = $1
     ORDER BY 1 DESC
     LIMIT 400`,
    [playerId],
  );
  // Also include tournament completion days when available.
  let tournamentDays: string[] = [];
  try {
    const tRes = await pool.query<{ utc_date: string }>(
      `SELECT DISTINCT to_char(original_utc_date, 'YYYY-MM-DD') AS utc_date
       FROM tournament_daily_series_completion
       WHERE player_id = $1
       ORDER BY 1 DESC
       LIMIT 400`,
      [playerId],
    );
    tournamentDays = tRes.rows.map((r) => String(r.utc_date));
  } catch {
    tournamentDays = [];
  }
  const active = new Set<string>([
    ...daysRes.rows.map((r) => String(r.utc_date)),
    ...tournamentDays,
  ]);
  const streak = consecutiveStreakEndingAt(active, input.utcDate);
  awards.push(
    ...(await evaluateUnstoppableMilestones(pool, playerId, streak)),
  );

  return { inserted, totalCompletions, awards };
}

export function consecutiveStreakEndingAt(
  activeUtcDates: Set<string>,
  endUtcDate: string,
): number {
  assertUtcDate(endUtcDate);
  let streak = 0;
  let cursor = endUtcDate;
  while (activeUtcDates.has(cursor)) {
    streak += 1;
    cursor = shiftUtcDate(cursor, -1);
  }
  return streak;
}

export function shiftUtcDate(utcDate: string, deltaDays: number): string {
  assertUtcDate(utcDate);
  const [y, m, d] = utcDate.split('-').map(Number);
  const date = new Date(Date.UTC(y!, m! - 1, d! + deltaDays));
  return date.toISOString().slice(0, 10);
}

/**
 * Count distinct completion UTC dates for a Monday–Sunday week and award Guru.
 */
export async function evaluateTournamentGuruFromCompletions(
  pool: pg.Pool,
  playerId: string,
  weekMondayUtc: string,
  requiredDayCount = 7,
): Promise<AwardResult | null> {
  assertUtcDate(weekMondayUtc);
  const sunday = shiftUtcDate(weekMondayUtc, 6);
  const weekId = utcWeekId(weekMondayUtc);
  const result = await pool.query<{ c: string | number }>(
    `SELECT count(DISTINCT original_utc_date)::int AS c
     FROM tournament_daily_series_completion
     WHERE player_id = $1
       AND original_utc_date BETWEEN $2::date AND $3::date`,
    [playerId, weekMondayUtc, sunday],
  );
  const completedDayCount = Number(result.rows[0]?.c ?? 0);
  return evaluateTournamentGuruForWeek(
    pool,
    playerId,
    weekId,
    completedDayCount,
    requiredDayCount,
  );
}
