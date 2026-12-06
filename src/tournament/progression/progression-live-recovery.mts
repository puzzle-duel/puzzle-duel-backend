/**
 * PZD-63 durable live XP recovery (distinct from historical backfill).
 *
 * After F2-B commit, process crash or award failure may leave a series without
 * an award ledger row. This module:
 * 1) Enqueues a privacy-safe recovery work item (best-effort, never fails F2-B).
 * 2) Drains due items in bounded batches with attempt backoff (no starvation).
 * 3) Reuses the same trusted award path as live grants.
 *
 * Prefer embedding the tick in existing staging/UAT runtime — no new microservice.
 */
import type pg from 'pg';

import { awardOfficialSeriesXp } from './progression-awards.mts';
import { playerProgressionEnabled } from './progression-flag.mts';
import { canonicalizeSeriesUuid } from './progression-uuid.mts';

export type LiveRecoveryOutcomeCode =
  | 'enqueued'
  | 'granted'
  | 'duplicate'
  | 'trust_rejected'
  | 'ownership_rejected'
  | 'source_missing'
  | 'flag_off'
  | 'schema_missing'
  | 'award_error'
  | 'invalid_series';

export interface LiveRecoveryBatchResult {
  readonly scanned: number;
  readonly granted: number;
  readonly duplicates: number;
  readonly deferred: number;
  readonly cleared: number;
  readonly outcomes: ReadonlyArray<{
    readonly seriesId: string;
    readonly outcome: LiveRecoveryOutcomeCode;
  }>;
}

const DEFAULT_LIMIT = 25;
const MAX_LIMIT = 100;
const BASE_BACKOFF_MS = 5_000;
const MAX_BACKOFF_MS = 15 * 60_000;

function clampLimit(limit: number | undefined): number {
  const n = typeof limit === 'number' && Number.isFinite(limit) ? Math.trunc(limit) : DEFAULT_LIMIT;
  if (n < 1) return 1;
  return n > MAX_LIMIT ? MAX_LIMIT : n;
}

function backoffMs(attempts: number): number {
  const exp = Math.min(attempts, 8);
  const ms = BASE_BACKOFF_MS * (2 ** exp);
  return ms > MAX_BACKOFF_MS ? MAX_BACKOFF_MS : ms;
}

/** Best-effort enqueue after F2-B commit. Never throws to callers. */
export async function enqueueOfficialSeriesLiveRecovery(
  pool: pg.Pool,
  seriesId: string,
  playerId: string,
  completedAtMs: number,
): Promise<LiveRecoveryOutcomeCode> {
  const canonical = canonicalizeSeriesUuid(seriesId);
  if (!canonical || !playerId) return 'invalid_series';
  const now = Date.now();
  try {
    await pool.query(
      `INSERT INTO player_progression_live_recovery
         (series_id, player_id, completed_at_ms, attempts, next_attempt_at_ms,
          last_outcome, created_at_ms, updated_at_ms)
       VALUES ($1::uuid, $2, $3, 0, $4, 'enqueued', $4, $4)
       ON CONFLICT (series_id) DO NOTHING`,
      [canonical, playerId, completedAtMs, now],
    );
    return 'enqueued';
  } catch (error) {
    if (isMissingRelation(error)) return 'schema_missing';
    return 'award_error';
  }
}

/**
 * Drain due live-recovery rows. Uses trusted award path.
 * Failed items are deferred with exponential backoff so they cannot starve others.
 */
export async function runOfficialSeriesLiveRecoveryBatch(
  pool: pg.Pool,
  options: {
    readonly limit?: number;
    readonly nowMs?: number;
    readonly provenanceKey: string;
    readonly env?: NodeJS.ProcessEnv;
  },
): Promise<LiveRecoveryBatchResult> {
  const empty: LiveRecoveryBatchResult = {
    scanned: 0,
    granted: 0,
    duplicates: 0,
    deferred: 0,
    cleared: 0,
    outcomes: [],
  };
  if (!playerProgressionEnabled(options.env ?? process.env)) {
    return empty;
  }
  if (typeof options.provenanceKey !== 'string' || options.provenanceKey.length < 32) {
    return empty;
  }

  const limit = clampLimit(options.limit);
  const now = options.nowMs ?? Date.now();
  const claimClient = await pool.connect();
  let dueRows: Array<{
    series_id: string;
    player_id: string;
    completed_at_ms: string | number;
    attempts: string | number;
  }> = [];
  try {
    await claimClient.query('BEGIN');
    const due = await claimClient.query<{
      series_id: string;
      player_id: string;
      completed_at_ms: string | number;
      attempts: string | number;
    }>(
      `SELECT series_id::text AS series_id, player_id, completed_at_ms, attempts
       FROM player_progression_live_recovery
       WHERE next_attempt_at_ms <= $1
       ORDER BY next_attempt_at_ms ASC, attempts ASC
       LIMIT $2
       FOR UPDATE SKIP LOCKED`,
      [now, limit],
    );
    dueRows = due.rows;
    // Bump next_attempt immediately so concurrent workers skip these rows.
    for (const row of dueRows) {
      const attempts = Number(row.attempts);
      await claimClient.query(
        `UPDATE player_progression_live_recovery
         SET next_attempt_at_ms = $2,
             updated_at_ms = $3,
             last_outcome = 'claimed'
         WHERE series_id = $1::uuid`,
        [row.series_id, now + backoffMs(attempts + 1), now],
      );
    }
    await claimClient.query('COMMIT');
  } catch (error) {
    try {
      await claimClient.query('ROLLBACK');
    } catch {
      // ignore
    }
    if (isMissingRelation(error)) return empty;
    throw error;
  } finally {
    claimClient.release();
  }

  let granted = 0;
  let duplicates = 0;
  let deferred = 0;
  let cleared = 0;
  const outcomes: Array<{ seriesId: string; outcome: LiveRecoveryOutcomeCode }> = [];

  for (const row of dueRows) {
    const seriesId = row.series_id;
    const attempts = Number(row.attempts);
    try {
      const result = await awardOfficialSeriesXp(pool, row.player_id, seriesId, {
        provenance: 'live_recovery',
        awardedAtMs: Number(row.completed_at_ms),
        provenanceKey: options.provenanceKey,
        env: options.env ?? process.env,
      });
      if (!result) {
        await markDeferred(pool, seriesId, attempts, 'flag_off', now);
        deferred += 1;
        outcomes.push({ seriesId, outcome: 'flag_off' });
        continue;
      }
      if (result.granted) {
        await clearRecovery(pool, seriesId);
        granted += 1;
        cleared += 1;
        outcomes.push({ seriesId, outcome: 'granted' });
        continue;
      }
      if (result.duplicatePrevented) {
        await clearRecovery(pool, seriesId);
        duplicates += 1;
        cleared += 1;
        outcomes.push({ seriesId, outcome: 'duplicate' });
        continue;
      }
      const code: LiveRecoveryOutcomeCode = result.sourceMissing
        ? 'source_missing'
        : result.ownershipRejected
          ? 'ownership_rejected'
          : result.trustRejected
            ? 'trust_rejected'
            : 'award_error';
      // Terminal trust/ownership failures: clear so they do not starve forever
      // when the series will never become awardable for this claimant.
      if (code === 'ownership_rejected' || code === 'source_missing' || code === 'trust_rejected') {
        await clearRecovery(pool, seriesId);
        cleared += 1;
        outcomes.push({ seriesId, outcome: code });
        continue;
      }
      await markDeferred(pool, seriesId, attempts, code, now);
      deferred += 1;
      outcomes.push({ seriesId, outcome: code });
    } catch {
      await markDeferred(pool, seriesId, attempts, 'award_error', now);
      deferred += 1;
      outcomes.push({ seriesId, outcome: 'award_error' });
    }
  }

  return {
    scanned: dueRows.length,
    granted,
    duplicates,
    deferred,
    cleared,
    outcomes,
  };
}

async function markDeferred(
  pool: pg.Pool,
  seriesId: string,
  attempts: number,
  outcome: LiveRecoveryOutcomeCode,
  now: number,
): Promise<void> {
  const nextAttempts = attempts + 1;
  const nextAt = now + backoffMs(nextAttempts);
  try {
    await pool.query(
      `UPDATE player_progression_live_recovery
       SET attempts = $2,
           next_attempt_at_ms = $3,
           last_outcome = $4,
           updated_at_ms = $5
       WHERE series_id = $1::uuid`,
      [seriesId, nextAttempts, nextAt, outcome, now],
    );
  } catch {
    // Best-effort diagnostics only.
  }
}

async function clearRecovery(pool: pg.Pool, seriesId: string): Promise<void> {
  try {
    await pool.query(
      `DELETE FROM player_progression_live_recovery WHERE series_id = $1::uuid`,
      [seriesId],
    );
  } catch {
    // ignore
  }
}

/**
 * Embeddable runtime loop for staging/UAT processes.
 * Returns a stop handle. No-op when flag OFF.
 */
export function startOfficialSeriesLiveRecoveryLoop(
  pool: pg.Pool,
  options: {
    readonly provenanceKey: string;
    readonly intervalMs?: number;
    readonly limit?: number;
    readonly env?: NodeJS.ProcessEnv;
    readonly onBatch?: (result: LiveRecoveryBatchResult) => void;
  },
): { stop: () => void } {
  const intervalMs = options.intervalMs ?? 15_000;
  let stopped = false;
  let running = false;

  const tick = async (): Promise<void> => {
    if (stopped || running) return;
    if (!playerProgressionEnabled(options.env ?? process.env)) return;
    running = true;
    try {
      const result = await runOfficialSeriesLiveRecoveryBatch(pool, {
        limit: options.limit,
        provenanceKey: options.provenanceKey,
        env: options.env ?? process.env,
      });
      options.onBatch?.(result);
    } catch {
      // Privacy-safe: swallow; next tick retries.
    } finally {
      running = false;
    }
  };

  const handle = setInterval(() => {
    void tick();
  }, intervalMs);
  // Unref so the loop does not keep Node alive alone in tests.
  if (typeof handle.unref === 'function') handle.unref();
  void tick();

  return {
    stop: () => {
      stopped = true;
      clearInterval(handle);
    },
  };
}

function isMissingRelation(error: unknown): boolean {
  return typeof error === 'object'
    && error !== null
    && 'code' in error
    && (error as { code?: string }).code === '42P01';
}
