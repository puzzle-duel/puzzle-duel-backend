/**
 * PZD-56 server-side award evaluators.
 * Competitive badges never trust client-claimed award keys.
 * Practice sync only accepts completion evidence; awards are derived.
 */
import type pg from 'pg';
import {
  championEvidenceKey,
  risingStarEvidenceKey,
  tryGrantBadgeAward,
  type AwardResult,
} from './badge-awards.mts';
import {
  assertUtcDate,
  loyaltyEvidenceKey,
  mondayOfUtcWeek,
  nonOverlappingSevenDayWindows,
  practiceMasterEvidenceKey,
  practiceMasterOccurrences,
  PRACTICE_BADGE_SYNC_MAX_COMPLETIONS,
  shiftUtcDate,
  tournamentGuruEvidenceKey,
  unstoppableWindowEvidenceKey,
  utcDayFromEpochMs,
  utcWeekId,
  validatePracticeCompletionInput,
} from './badge-milestones.mts';

export {
  assertUtcDate,
  mondayOfUtcWeek,
  nonOverlappingSevenDayWindows,
  PRACTICE_BADGE_SYNC_MAX_COMPLETIONS,
  shiftUtcDate,
  utcDayFromEpochMs,
  utcWeekId,
  validatePracticeCompletionInput,
};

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

/**
 * Load all distinct activity UTC days for Loyalty / Unstoppable.
 * Practice: stored utc_date (validated at insert against completed_at_ms).
 * Tournament: UTC calendar day of completed_at_ms (NOT original_utc_date).
 * DB errors propagate — never silently empty tournament activity.
 */
export async function loadPlayerActivityUtcDates(
  pool: pg.Pool | pg.PoolClient,
  playerId: string,
): Promise<Set<string>> {
  const practice = await pool.query<{ utc_date: string }>(
    `SELECT DISTINCT to_char(utc_date, 'YYYY-MM-DD') AS utc_date
     FROM player_practice_completion
     WHERE player_id = $1`,
    [playerId],
  );
  const tournament = await pool.query<{ utc_date: string }>(
    `SELECT DISTINCT to_char(
        (to_timestamp(completed_at_ms / 1000.0) AT TIME ZONE 'UTC')::date,
        'YYYY-MM-DD'
      ) AS utc_date
     FROM tournament_daily_series_completion
     WHERE player_id = $1`,
    [playerId],
  );
  return new Set([
    ...practice.rows.map((r) => String(r.utc_date)),
    ...tournament.rows.map((r) => String(r.utc_date)),
  ]);
}

export async function reconcileLoyaltyAndUnstoppable(
  pool: pg.Pool | pg.PoolClient,
  playerId: string,
): Promise<AwardResult[]> {
  const active = await loadPlayerActivityUtcDates(pool, playerId);
  const awards: AwardResult[] = [];
  for (const day of active) {
    awards.push(await evaluateLoyaltyForUtcDate(pool, playerId, day));
  }
  const windows = nonOverlappingSevenDayWindows(active);
  for (const window of windows) {
    awards.push(
      await tryGrantBadgeAward(pool, playerId, {
        badgeId: 'unstoppable',
        evidenceKey: unstoppableWindowEvidenceKey(window),
        provenance: 'server_award',
        metadata: {
          startUtcDate: window.startUtcDate,
          endUtcDate: window.endUtcDate,
        },
      }),
    );
  }
  return awards;
}

/**
 * Tournament Guru: all official weekly challenges completed.
 * Required days = distinct UTC dates in the week that have a pinned daily
 * manifest (canonical configuration — not a hardcoded 7).
 * A day counts only with an authoritative series completion row.
 */
export async function evaluateTournamentGuruForOfficialWeek(
  pool: pg.Pool | pg.PoolClient,
  playerId: string,
  anyUtcDateInWeek: string,
): Promise<AwardResult | null> {
  const monday = mondayOfUtcWeek(anyUtcDateInWeek);
  const sunday = shiftUtcDate(monday, 6);
  const weekId = utcWeekId(monday);

  const requiredRes = await pool.query<{ utc_date: string }>(
    `SELECT to_char(utc_date, 'YYYY-MM-DD') AS utc_date
     FROM tournament_utc_daily_manifest
     WHERE utc_date BETWEEN $1::date AND $2::date
     ORDER BY utc_date`,
    [monday, sunday],
  );
  const requiredDates = requiredRes.rows.map((r) => String(r.utc_date));
  if (requiredDates.length === 0) {
    // No official manifests for this week → not earnable.
    return null;
  }

  const completedRes = await pool.query<{ utc_date: string }>(
    `SELECT DISTINCT to_char(original_utc_date, 'YYYY-MM-DD') AS utc_date
     FROM tournament_daily_series_completion
     WHERE player_id = $1
       AND original_utc_date = ANY($2::date[])`,
    [playerId, requiredDates],
  );
  const completed = new Set(completedRes.rows.map((r) => String(r.utc_date)));
  if (requiredDates.some((d) => !completed.has(d))) {
    return null;
  }

  return tryGrantBadgeAward(pool, playerId, {
    badgeId: 'tournament_guru',
    evidenceKey: tournamentGuruEvidenceKey(weekId),
    provenance: 'server_award',
    metadata: {
      weekId,
      requiredDayCount: requiredDates.length,
      completedDayCount: completed.size,
    },
  });
}

/**
 * Called after authoritative F2-B series publication / completion.
 * Catch-up completions count toward Guru; never invent On-Time here.
 */
export async function onTournamentSeriesCompleted(
  pool: pg.Pool | pg.PoolClient,
  playerId: string,
  input: {
    originalUtcDate: string;
    completedAtMs: number;
  },
): Promise<AwardResult[]> {
  const awards: AwardResult[] = [];
  const activityDay = utcDayFromEpochMs(input.completedAtMs);
  awards.push(await evaluateLoyaltyForUtcDate(pool, playerId, activityDay));
  awards.push(...(await reconcileLoyaltyAndUnstoppable(pool, playerId)));
  const guru = await evaluateTournamentGuruForOfficialWeek(
    pool,
    playerId,
    assertUtcDate(input.originalUtcDate),
  );
  if (guru) awards.push(guru);
  return awards;
}

/**
 * Champion after authoritative weekly league-group finalization.
 * Temporary ranks / weekly ALL boards must not call this.
 * NOT auto-wired: league group product identity is not shipped (see limitations doc).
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
 * Rising Star — league promotion product is not shipped.
 * Do not call unless a real finalized promotionEventId exists.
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

export const RISING_STAR_STATUS = {
  earnable: false as const,
  reason:
    'No finalized league-promotion event source exists yet. Badge remains catalogued but not earnable.',
};

/**
 * Record practice completions (idempotent) then derive awards.
 * Rejects arbitrary award keys — completions only.
 */
export async function recordPracticeCompletionsAndEvaluate(
  pool: pg.Pool,
  playerId: string,
  rawCompletions: unknown,
): Promise<{
  insertedCompletions: number;
  awardsGranted: number;
  duplicatesPrevented: number;
  remainingAccepted: boolean;
}> {
  if (!Array.isArray(rawCompletions)) {
    throw new Error('MALFORMED_REQUEST');
  }
  if (rawCompletions.length > PRACTICE_BADGE_SYNC_MAX_COMPLETIONS) {
    throw new Error('BATCH_TOO_LARGE');
  }

  let insertedCompletions = 0;
  let awardsGranted = 0;
  let duplicatesPrevented = 0;

  for (const raw of rawCompletions) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      throw new Error('MALFORMED_REQUEST');
    }
    const row = raw as Record<string, unknown>;
    const input = validatePracticeCompletionInput({
      completionId: row.completionId,
      completedAtMs: row.completedAtMs,
      utcDate: row.utcDate,
      difficulty: row.difficulty,
      rulesVersion: row.rulesVersion,
      generatorVersion: row.generatorVersion,
    });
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
    if ((insert.rowCount ?? 0) > 0) insertedCompletions += 1;
  }

  const countRes = await pool.query<{ c: string | number }>(
    `SELECT count(*)::int AS c FROM player_practice_completion WHERE player_id = $1`,
    [playerId],
  );
  const totalCompletions = Number(countRes.rows[0]?.c ?? 0);
  for (const award of await evaluatePracticeMasterMilestones(
    pool,
    playerId,
    totalCompletions,
  )) {
    if (award.granted) awardsGranted += 1;
    if (award.duplicatePrevented) duplicatesPrevented += 1;
  }
  for (const award of await reconcileLoyaltyAndUnstoppable(pool, playerId)) {
    if (award.granted) awardsGranted += 1;
    if (award.duplicatePrevented) duplicatesPrevented += 1;
  }

  return {
    insertedCompletions,
    awardsGranted,
    duplicatesPrevented,
    remainingAccepted: true,
  };
}

/** @deprecated Use recordPracticeCompletionsAndEvaluate */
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
  const result = await recordPracticeCompletionsAndEvaluate(pool, playerId, [
    input,
  ]);
  const countRes = await pool.query<{ c: string | number }>(
    `SELECT count(*)::int AS c FROM player_practice_completion WHERE player_id = $1`,
    [playerId],
  );
  return {
    inserted: result.insertedCompletions > 0,
    totalCompletions: Number(countRes.rows[0]?.c ?? 0),
    awards: [],
  };
}
