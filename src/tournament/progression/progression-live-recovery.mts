import { StagingVerificationApiAuthority } from '../verification/staging-verification-api.mts';
/**
 * PZD-63 durable live XP recovery (distinct from historical backfill).
 *
 * Publication-linked outbox is inserted INSIDE the F2-B publication transaction
 * (savepoint-fenced) so COMMIT→enqueue crashes cannot lose work. Post-commit
 * award clears the outbox on success. A separate activation-fenced reconcile
 * covers enqueue-savepoint failure for completions at/after LIVE_SINCE only.
 *
 * Terminal trust/ownership/source rejects are quarantined (not deleted) so the
 * activation fence cannot immediately re-enqueue them and starve later work.
 */
import type pg from 'pg';
import { timeAsync, withBackgroundPerformance } from '../../diagnostics/request-performance.mts';

import { awardOfficialSeriesXp } from './progression-awards.mts';
import type { CertifiedResultAuthorityCandidate } from '../results/verified-evidence-certificate.mts';
import {
  OFFICIAL_SERIES_SOURCE_TYPE,
  playerProgressionEnabled,
  progressionLiveSinceMs,
} from './progression-flag.mts';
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
  | 'invalid_series'
  | 'skipped_pre_activation'
  | 'quarantined'
  | 'batch_error';

export interface LiveRecoveryBatchResult {
  readonly scanned: number;
  readonly granted: number;
  readonly duplicates: number;
  readonly deferred: number;
  readonly cleared: number;
  readonly quarantined: number;
  readonly enqueuedFromFence: number;
  readonly outcomes: ReadonlyArray<{
    readonly seriesId: string;
    readonly outcome: LiveRecoveryOutcomeCode;
  }>;
}

/** Privacy-safe aggregate for runtime logs (no raw series/player ids). */
export type LiveRecoveryBatchDiagnostic = {
  readonly code: 'progression_live_recovery_batch';
  readonly scanned: number;
  readonly granted: number;
  readonly duplicates: number;
  readonly deferred: number;
  readonly cleared: number;
  readonly quarantined: number;
  readonly enqueuedFromFence: number;
  readonly outcomeCounts: Readonly<Record<string, number>>;
};

export type LiveRecoveryDiagnostic = {
  readonly code: string;
  readonly outcome: LiveRecoveryOutcomeCode;
  readonly seriesIdHash?: string;
};

const DEFAULT_LIMIT = 25;
const MAX_LIMIT = 100;
const BASE_BACKOFF_MS = 5_000;
const MAX_BACKOFF_MS = 15 * 60_000;
/** Bounded quarantine so terminal rejects do not hot-loop the fence. */
export const TERMINAL_QUARANTINE_MS = 7 * 24 * 60 * 60 * 1000;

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

/** Privacy-safe series token (never log raw UUID in diagnostics). */
export function hashSeriesIdForDiagnostic(seriesId: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < seriesId.length; i += 1) {
    h = Math.imul(h ^ seriesId.charCodeAt(i), 0x01000193) >>> 0;
  }
  return h.toString(16).padStart(8, '0');
}

export function summarizeLiveRecoveryBatch(
  result: LiveRecoveryBatchResult,
): LiveRecoveryBatchDiagnostic {
  const outcomeCounts: Record<string, number> = {};
  for (const row of result.outcomes) {
    outcomeCounts[row.outcome] = (outcomeCounts[row.outcome] ?? 0) + 1;
  }
  return {
    code: 'progression_live_recovery_batch',
    scanned: result.scanned,
    granted: result.granted,
    duplicates: result.duplicates,
    deferred: result.deferred,
    cleared: result.cleared,
    quarantined: result.quarantined,
    enqueuedFromFence: result.enqueuedFromFence,
    outcomeCounts,
  };
}

/**
 * Insert outbox row on an open publication transaction.
 * Flag OFF / missing schema → no-op (no progression write).
 * Uses SAVEPOINT so failure never aborts competitive publication.
 */
export async function enqueueOfficialSeriesLiveRecoveryInTx(
  client: pg.PoolClient,
  seriesId: string,
  playerId: string,
  completedAtMs: number,
  env: NodeJS.ProcessEnv = process.env,
): Promise<LiveRecoveryOutcomeCode> {
  if (!playerProgressionEnabled(env)) return 'flag_off';
  const canonical = canonicalizeSeriesUuid(seriesId);
  if (!canonical || !playerId) return 'invalid_series';
  const now = Date.now();
  try {
    await client.query('SAVEPOINT pzd63_xp_outbox');
    await client.query(
      `INSERT INTO player_progression_live_recovery
         (series_id, player_id, completed_at_ms, attempts, next_attempt_at_ms,
          last_outcome, created_at_ms, updated_at_ms)
       VALUES ($1::uuid, $2, $3, 0, $4, 'enqueued', $4, $4)
       ON CONFLICT (series_id) DO NOTHING`,
      [canonical, playerId, completedAtMs, now],
    );
    await client.query('RELEASE SAVEPOINT pzd63_xp_outbox');
    return 'enqueued';
  } catch (error) {
    try {
      await client.query('ROLLBACK TO SAVEPOINT pzd63_xp_outbox');
    } catch {
      // ignore
    }
    if (isMissingRelation(error)) return 'schema_missing';
    return 'award_error';
  }
}

/** Best-effort post-commit enqueue (legacy/tests). Prefer InTx. Flag OFF = no-op. */
export async function enqueueOfficialSeriesLiveRecovery(
  pool: pg.Pool,
  seriesId: string,
  playerId: string,
  completedAtMs: number,
  env: NodeJS.ProcessEnv = process.env,
): Promise<LiveRecoveryOutcomeCode> {
  if (!playerProgressionEnabled(env)) return 'flag_off';
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const outcome = await enqueueOfficialSeriesLiveRecoveryInTx(
      client,
      seriesId,
      playerId,
      completedAtMs,
      env,
    );
    await client.query('COMMIT');
    return outcome;
  } catch {
    try {
      await client.query('ROLLBACK');
    } catch {
      // ignore
    }
    return 'award_error';
  } finally {
    client.release();
  }
}

/**
 * Activation-fenced: enqueue missing awards only for completions at/after
 * PZD_PLAYER_PROGRESSION_LIVE_SINCE_MS. Never historical backfill.
 * Fail closed when fence absent/invalid/zero.
 */
export async function enqueueActivationFencedMissingAwards(
  pool: pg.Pool,
  options: {
    readonly limit?: number;
    readonly env?: NodeJS.ProcessEnv;
    readonly onDiagnostic?: (d: LiveRecoveryDiagnostic) => void;
  } = {},
): Promise<{ scanned: number; enqueued: number }> {
  const env = options.env ?? process.env;
  if (!playerProgressionEnabled(env)) return { scanned: 0, enqueued: 0 };
  const since = progressionLiveSinceMs(env);
  if (since == null) return { scanned: 0, enqueued: 0 };

  const limit = clampLimit(options.limit);
  let missing: pg.QueryResult<{
    series_id: string;
    player_id: string;
    completed_at_ms: string | number;
  }>;
  try {
    // Quarantined/pending outbox rows keep r.series_id set → excluded here.
    missing = await pool.query(
      `SELECT c.series_id::text AS series_id, c.player_id, c.completed_at_ms
       FROM tournament_daily_series_completion AS c
       LEFT JOIN player_progression_award AS a
         ON a.source_type = $1 AND a.source_id = c.series_id::text
       LEFT JOIN player_progression_live_recovery AS r
         ON r.series_id = c.series_id
       WHERE a.source_id IS NULL
         AND r.series_id IS NULL
         AND c.completed_at_ms >= $2
       ORDER BY c.completed_at_ms ASC
       LIMIT $3`,
      [OFFICIAL_SERIES_SOURCE_TYPE, since, limit],
    );
  } catch (error) {
    if (isMissingRelation(error)) return { scanned: 0, enqueued: 0 };
    throw error;
  }

  let enqueued = 0;
  for (const row of missing.rows) {
    const outcome = await enqueueOfficialSeriesLiveRecovery(
      pool,
      row.series_id,
      row.player_id,
      Number(row.completed_at_ms),
      env,
    );
    options.onDiagnostic?.({
      code: 'progression_live_fence_enqueue',
      outcome,
      seriesIdHash: hashSeriesIdForDiagnostic(row.series_id),
    });
    if (outcome === 'enqueued') enqueued += 1;
  }
  return { scanned: missing.rows.length, enqueued };
}

/**
 * Drain due live-recovery rows. Uses trusted award path.
 * Terminal rejects are quarantined (bounded) so they cannot starve newer work.
 */
export async function runOfficialSeriesLiveRecoveryBatch(
  pool: pg.Pool,
  options: {
    readonly limit?: number;
    readonly nowMs?: number;
    readonly provenanceKey: string;
    readonly testOnlyCertificateAuthorityCandidate?: CertifiedResultAuthorityCandidate;
    readonly env?: NodeJS.ProcessEnv;
    readonly onDiagnostic?: (d: LiveRecoveryDiagnostic) => void;
  },
): Promise<LiveRecoveryBatchResult> {
  const empty: LiveRecoveryBatchResult = {
    scanned: 0,
    granted: 0,
    duplicates: 0,
    deferred: 0,
    cleared: 0,
    quarantined: 0,
    enqueuedFromFence: 0,
    outcomes: [],
  };
  const env = options.env ?? process.env;
  if (!playerProgressionEnabled(env)) return empty;
  if (typeof options.provenanceKey !== 'string' || options.provenanceKey.length < 32) {
    return empty;
  }

  const fenced = await timeAsync('recovery_activation_sweep', () => enqueueActivationFencedMissingAwards(pool, {
    limit: options.limit,
    env,
    onDiagnostic: options.onDiagnostic,
  }));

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
    if (isMissingRelation(error)) {
      return { ...empty, enqueuedFromFence: fenced.enqueued };
    }
    throw error;
  } finally {
    claimClient.release();
  }

  let granted = 0;
  let duplicates = 0;
  let deferred = 0;
  let cleared = 0;
  let quarantined = 0;
  const outcomes: Array<{ seriesId: string; outcome: LiveRecoveryOutcomeCode }> = [];

  for (const row of dueRows) {
    const seriesId = row.series_id;
    const attempts = Number(row.attempts);
    // LIVE_SINCE gates only the missing-award *sweep* (enqueueActivationFenced…).
    // Already-queued outbox rows are previously qualified work (publication-linked
    // or prior live fence). Preserve and drain them across disable/re-enable even
    // when LIVE_SINCE later advances past completed_at_ms — never delete them here.
    try {
      const result = await timeAsync('recovery_award', () => awardOfficialSeriesXp(pool, row.player_id, seriesId, {
        provenance: 'live_recovery',
        awardedAtMs: Number(row.completed_at_ms),
        provenanceKey: options.provenanceKey,
        testOnlyCertificateAuthorityCandidate: options.testOnlyCertificateAuthorityCandidate,
        env,
      }));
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
        options.onDiagnostic?.({
          code: 'progression_live_recovery',
          outcome: 'granted',
          seriesIdHash: hashSeriesIdForDiagnostic(seriesId),
        });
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
      if (
        code === 'ownership_rejected'
        || code === 'source_missing'
        || code === 'trust_rejected'
      ) {
        // Quarantine — do NOT delete. Fence excludes rows still in outbox,
        // preventing immediate re-enqueue starvation of later valid work.
        await markTerminalQuarantine(pool, seriesId, attempts, code, now);
        quarantined += 1;
        outcomes.push({ seriesId, outcome: 'quarantined' });
        options.onDiagnostic?.({
          code: 'progression_live_recovery',
          outcome: code,
          seriesIdHash: hashSeriesIdForDiagnostic(seriesId),
        });
        continue;
      }
      await markDeferred(pool, seriesId, attempts, code, now);
      deferred += 1;
      outcomes.push({ seriesId, outcome: code });
    } catch {
      await markDeferred(pool, seriesId, attempts, 'award_error', now);
      deferred += 1;
      outcomes.push({ seriesId, outcome: 'award_error' });
      options.onDiagnostic?.({
        code: 'progression_live_recovery',
        outcome: 'award_error',
        seriesIdHash: hashSeriesIdForDiagnostic(seriesId),
      });
    }
  }

  return {
    scanned: dueRows.length,
    granted,
    duplicates,
    deferred,
    cleared,
    quarantined,
    enqueuedFromFence: fenced.enqueued,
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
    // Best-effort.
  }
}

async function markTerminalQuarantine(
  pool: pg.Pool,
  seriesId: string,
  attempts: number,
  outcome: LiveRecoveryOutcomeCode,
  now: number,
): Promise<void> {
  const nextAttempts = attempts + 1;
  const nextAt = now + TERMINAL_QUARANTINE_MS;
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
    // Best-effort.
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

export function startOfficialSeriesLiveRecoveryLoop(
  pool: pg.Pool,
  options: {
    readonly provenanceKey: string;
    readonly intervalMs?: number;
    readonly limit?: number;
    readonly env?: NodeJS.ProcessEnv;
    readonly onBatch?: (result: LiveRecoveryBatchResult) => void;
    readonly onDiagnostic?: (d: LiveRecoveryDiagnostic) => void;
    readonly onBatchDiagnostic?: (d: LiveRecoveryBatchDiagnostic) => void;
    readonly diagnosticSink?: (line: string) => void;
    readonly stagingVerification?: Readonly<{authority:StagingVerificationApiAuthority;certificates:CertifiedResultAuthorityCandidate}>;
  },
): { stop: () => void } {
  if (options.stagingVerification) {
    if (!(options.stagingVerification.authority instanceof StagingVerificationApiAuthority) ||
        !options.stagingVerification.certificates.usesPublishedQueue) throw new Error('VERIFICATION_API_AUTHORITY_REQUIRED');
    options.stagingVerification.authority.assertFor(pool);
  }
  const intervalMs = options.intervalMs ?? 15_000;
  let stopped = false;
  let running = false;

  const tick = async (): Promise<void> => {
    if (stopped || running) return;
    if (!playerProgressionEnabled(options.env ?? process.env)) return;
    running = true;
    try {
      const result = await withBackgroundPerformance('official_series_recovery', options.diagnosticSink, () =>
        timeAsync('recovery_batch', () => runOfficialSeriesLiveRecoveryBatch(pool, {
          limit: options.limit,
          provenanceKey: options.provenanceKey,
          env: options.env ?? process.env,
          onDiagnostic: options.onDiagnostic,
          testOnlyCertificateAuthorityCandidate: options.stagingVerification?.certificates,
        })));
      options.onBatch?.(result);
      const summary = summarizeLiveRecoveryBatch(result);
      options.onBatchDiagnostic?.(summary);
    } catch {
      options.onBatchDiagnostic?.({
        code: 'progression_live_recovery_batch',
        scanned: 0,
        granted: 0,
        duplicates: 0,
        deferred: 0,
        cleared: 0,
        quarantined: 0,
        enqueuedFromFence: 0,
        outcomeCounts: { batch_error: 1 },
      });
      options.onDiagnostic?.({
        code: 'progression_live_recovery',
        outcome: 'batch_error',
      });
    } finally {
      running = false;
    }
  };

  const handle = setInterval(() => {
    void tick();
  }, intervalMs);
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

