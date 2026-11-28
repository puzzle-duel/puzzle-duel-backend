/**
 * PZD-56 server-side award evaluators.
 * Competitive badges never trust client-claimed award keys.
 * Practice sync only accepts completion evidence; awards are derived.
 */
import type pg from 'pg';
import {
  championEvidenceKey,
  countBadgeAwards,
  risingStarEvidenceKey,
  tryGrantBadgeAward,
  type AwardResult,
} from './badge-awards.mts';
import {
  assertUtcDate,
  loyaltyEvidenceKey,
  mondayOfUtcWeek,
  nonOverlappingSevenDayWindows,
  officialWeekUtcDates,
  practiceMasterEvidenceKey,
  practiceMasterOccurrences,
  PRACTICE_BADGE_SYNC_MAX_COMPLETIONS,
  shiftUtcDate,
  totalCompleteSevenDayWindows,
  tournamentGuruEvidenceKey,
  unstoppableOccurrenceEvidenceKey,
  utcDayFromEpochMs,
  utcWeekId,
  validatePracticeCompletionInput,
} from './badge-milestones.mts';

export {
  assertUtcDate,
  mondayOfUtcWeek,
  nonOverlappingSevenDayWindows,
  officialWeekUtcDates,
  PRACTICE_BADGE_SYNC_MAX_COMPLETIONS,
  shiftUtcDate,
  totalCompleteSevenDayWindows,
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

/**
 * Grant Unstoppable via stable lifetime occurrence indexes 1..N.
 * N = total complete non-overlapping 7-day windows across all activity runs.
 * Late historical dates cannot create extra awards when window boundaries shift.
 */
export async function reconcileUnstoppableOccurrences(
  pool: pg.Pool | pg.PoolClient,
  playerId: string,
  activeUtcDates?: Iterable<string>,
): Promise<AwardResult[]> {
  const active =
    activeUtcDates !== undefined
      ? new Set([...activeUtcDates].map(assertUtcDate))
      : await loadPlayerActivityUtcDates(pool, playerId);
  const total = totalCompleteSevenDayWindows(active);
  const awards: AwardResult[] = [];
  for (let i = 1; i <= total; i++) {
    awards.push(
      await tryGrantBadgeAward(pool, playerId, {
        badgeId: 'unstoppable',
        evidenceKey: unstoppableOccurrenceEvidenceKey(i),
        provenance: 'server_award',
        metadata: { occurrence: i, totalWindows: total },
      }),
    );
  }
  return awards;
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
  awards.push(...(await reconcileUnstoppableOccurrences(pool, playerId, active)));
  return awards;
}

/**
 * Tournament Guru — award only when the official week schedule is finalized.
 *
 * Manifests are created incrementally on claim; treating existing rows alone as
 * the full requirement would grant Guru after Monday-only completion.
 *
 * Finalized when:
 * - every calendar day Mon..Sun of the week has a published manifest, OR
 * - the UTC calendar day is after the week's Sunday (week closed).
 *
 * Required set = official week calendar dates (Mon..Sun). Player must have an
 * authoritative series completion for each. Catch-up counts; never invents On-Time.
 */
export async function evaluateTournamentGuruForOfficialWeek(
  pool: pg.Pool | pg.PoolClient,
  playerId: string,
  anyUtcDateInWeek: string,
  options?: { nowUtcDate?: string },
): Promise<AwardResult | null> {
  const weekDates = officialWeekUtcDates(anyUtcDateInWeek);
  const monday = weekDates[0]!;
  const sunday = weekDates[6]!;
  const weekId = utcWeekId(monday);
  const nowUtcDate =
    options?.nowUtcDate ?? new Date().toISOString().slice(0, 10);

  const publishedRes = await pool.query<{ utc_date: string }>(
    `SELECT to_char(utc_date, 'YYYY-MM-DD') AS utc_date
     FROM tournament_utc_daily_manifest
     WHERE utc_date BETWEEN $1::date AND $2::date
     ORDER BY utc_date`,
    [monday, sunday],
  );
  const published = new Set(publishedRes.rows.map((r) => String(r.utc_date)));
  const allWeekManifestsPresent = weekDates.every((d) => published.has(d));
  const weekEnded = nowUtcDate > sunday;
  if (!allWeekManifestsPresent && !weekEnded) {
    return null;
  }

  const requiredDates = weekDates;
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
      weekEnded,
      allWeekManifestsPresent,
    },
  });
}

/**
 * After F2-B publication: loyalty for activity day + unstoppable occurrences + Guru.
 * Avoids full lifetime loyalty re-scan on every completion (perf / latency).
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
  awards.push(...(await reconcileUnstoppableOccurrences(pool, playerId)));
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

/** Advisory-lock namespace for practice badge sync (keeps unrelated players independent). */
export const PRACTICE_BADGE_SYNC_LOCK_NS = 0x505a4436; // 'PZD6'

/**
 * Record practice completions (idempotent) then derive awards.
 * Validates the entire batch before any insert. Rejects conflicting
 * duplicate completionId payloads. Completions only — no award keys.
 *
 * Concurrent disjoint batches for the same player are serialized with a
 * transaction-scoped advisory lock acquired before any evidence read/write.
 */
export async function recordPracticeCompletionsAndEvaluate(
  pool: pg.Pool,
  playerId: string,
  rawCompletions: unknown,
): Promise<{
  insertedCompletions: number;
  completionDuplicates: number;
  awardsGranted: number;
  duplicatesPrevented: number;
  practiceMasterNewlyGranted: number;
  practiceMasterEarnedCount: number;
  lifetimeCompletionCount: number;
  remainingAccepted: boolean;
}> {
  if (!Array.isArray(rawCompletions)) {
    throw new Error('MALFORMED_REQUEST');
  }
  if (rawCompletions.length > PRACTICE_BADGE_SYNC_MAX_COMPLETIONS) {
    throw new Error('BATCH_TOO_LARGE');
  }

  const nowMs = Date.now();
  const validated: Array<ReturnType<typeof validatePracticeCompletionInput>> = [];
  const seenInBatch = new Map<string, ReturnType<typeof validatePracticeCompletionInput>>();
  for (const raw of rawCompletions) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      throw new Error('MALFORMED_REQUEST');
    }
    const row = raw as Record<string, unknown>;
    const input = validatePracticeCompletionInput(
      {
        completionId: row.completionId,
        completedAtMs: row.completedAtMs,
        utcDate: row.utcDate,
        difficulty: row.difficulty,
        rulesVersion: row.rulesVersion,
        generatorVersion: row.generatorVersion,
      },
      { nowMs },
    );
    const prior = seenInBatch.get(input.completionId);
    if (prior) {
      if (
        prior.completedAtMs !== input.completedAtMs ||
        prior.utcDate !== input.utcDate ||
        prior.difficulty !== input.difficulty ||
        prior.rulesVersion !== input.rulesVersion ||
        prior.generatorVersion !== input.generatorVersion
      ) {
        throw new Error('MALFORMED_REQUEST');
      }
      continue;
    }
    seenInBatch.set(input.completionId, input);
    validated.push(input);
  }

  const client = await pool.connect();
  let insertedCompletions = 0;
  let completionDuplicates = 0;
  let awardsGranted = 0;
  let duplicatesPrevented = 0;
  let practiceMasterNewlyGranted = 0;
  let practiceMasterEarnedCount = 0;
  let lifetimeCompletionCount = 0;
  try {
    await client.query('BEGIN');
    // Serialize same-player sync before any evidence read/insert.
    await client.query(
      'SELECT pg_advisory_xact_lock($1::int, hashtext($2::text))',
      [PRACTICE_BADGE_SYNC_LOCK_NS, playerId],
    );
    for (const input of validated) {
      const existing = await client.query<{
        utc_date: string;
        completed_at_ms: string | number;
      }>(
        `SELECT to_char(utc_date, 'YYYY-MM-DD') AS utc_date, completed_at_ms
         FROM player_practice_completion
         WHERE player_id = $1 AND completion_id = $2`,
        [playerId, input.completionId],
      );
      if (existing.rowCount && existing.rows[0]) {
        const row = existing.rows[0];
        if (
          String(row.utc_date) !== input.utcDate ||
          Number(row.completed_at_ms) !== input.completedAtMs
        ) {
          throw new Error('MALFORMED_REQUEST');
        }
        completionDuplicates += 1;
        continue;
      }
      const insert = await client.query(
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
      if ((insert.rowCount ?? 0) > 0) {
        insertedCompletions += 1;
      } else {
        // Concurrent insert won the PK race after our miss — treat as duplicate.
        completionDuplicates += 1;
      }
    }

    const countRes = await client.query<{ c: string | number }>(
      `SELECT count(*)::int AS c FROM player_practice_completion WHERE player_id = $1`,
      [playerId],
    );
    lifetimeCompletionCount = Number(countRes.rows[0]?.c ?? 0);
    for (const award of await evaluatePracticeMasterMilestones(
      client,
      playerId,
      lifetimeCompletionCount,
    )) {
      if (award.granted) {
        awardsGranted += 1;
        practiceMasterNewlyGranted += 1;
      }
      if (award.duplicatePrevented) duplicatesPrevented += 1;
    }
    for (const award of await reconcileLoyaltyAndUnstoppable(client, playerId)) {
      if (award.granted) awardsGranted += 1;
      if (award.duplicatePrevented) duplicatesPrevented += 1;
    }
    practiceMasterEarnedCount = await countBadgeAwards(
      client,
      playerId,
      'practice_master',
    );
    await client.query('COMMIT');
  } catch (err) {
    try {
      await client.query('ROLLBACK');
    } catch {
      // ignore
    }
    throw err;
  } finally {
    client.release();
  }

  return {
    insertedCompletions,
    completionDuplicates,
    awardsGranted,
    duplicatesPrevented,
    practiceMasterNewlyGranted,
    practiceMasterEarnedCount,
    lifetimeCompletionCount,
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
