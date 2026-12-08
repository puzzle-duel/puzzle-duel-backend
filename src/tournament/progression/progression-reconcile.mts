/**
 * PZD-63 bounded reconcile + historical backfill helpers.
 * Safe to re-run. Never auto-invoked on deploy. Respects feature flag.
 * Live crash recovery uses progression-live-recovery.mts — keep that separate.
 */
import type pg from 'pg';

import { awardOfficialSeriesXp } from './progression-awards.mts';
import { OFFICIAL_SERIES_SOURCE_TYPE, playerProgressionEnabled } from './progression-flag.mts';

export interface ReconcileBatchOptions {
  readonly limit?: number;
  readonly playerId?: string;
  readonly beforeCompletedAtMs?: number;
  readonly afterCompletedAtMs?: number;
  readonly provenance?: 'reconcile' | 'backfill';
  readonly provenanceKey: string;
  readonly env?: NodeJS.ProcessEnv;
}

export interface ReconcileBatchResult {
  readonly scanned: number;
  readonly granted: number;
  readonly duplicates: number;
  readonly failed: number;
  readonly trustRejected: number;
  readonly seriesIds: string[];
}

const DEFAULT_LIMIT = 100;
const MAX_LIMIT = 500;

function clampLimit(limit: number | undefined): number {
  const n = typeof limit === 'number' && Number.isFinite(limit) ? Math.trunc(limit) : DEFAULT_LIMIT;
  if (n < 1) return 1;
  return n > MAX_LIMIT ? MAX_LIMIT : n;
}

/**
 * Find F2-B completions missing an official_series award and grant them.
 * Each grant re-runs trusted F2-B eligibility (same as live awards).
 * Does nothing when PZD_PLAYER_PROGRESSION_ENABLED is not true.
 */
export async function reconcileMissingOfficialSeriesAwards(
  pool: pg.Pool,
  options: ReconcileBatchOptions,
): Promise<ReconcileBatchResult> {
  if (!playerProgressionEnabled(options.env ?? process.env)) {
    return {
      scanned: 0,
      granted: 0,
      duplicates: 0,
      failed: 0,
      trustRejected: 0,
      seriesIds: [],
    };
  }
  if (typeof options.provenanceKey !== 'string' || options.provenanceKey.length < 32) {
    return {
      scanned: 0,
      granted: 0,
      duplicates: 0,
      failed: 0,
      trustRejected: 0,
      seriesIds: [],
    };
  }
  const limit = clampLimit(options.limit);
  const provenance = options.provenance ?? 'reconcile';
  const params: unknown[] = [OFFICIAL_SERIES_SOURCE_TYPE, limit];
  let filter = '';
  if (options.playerId) {
    params.push(options.playerId);
    filter += ` AND c.player_id = $${params.length}`;
  }
  if (typeof options.beforeCompletedAtMs === 'number') {
    params.push(options.beforeCompletedAtMs);
    filter += ` AND c.completed_at_ms <= $${params.length}`;
  }
  if (typeof options.afterCompletedAtMs === 'number') {
    params.push(options.afterCompletedAtMs);
    filter += ` AND c.completed_at_ms >= $${params.length}`;
  }

  let missing: pg.QueryResult<{
    series_id: string;
    player_id: string;
    completed_at_ms: string | number;
  }>;
  try {
    // Join on global (source_type, source_id) only — a remapped player_id must
    // not treat an already-awarded series as missing.
    missing = await pool.query(
      `SELECT c.series_id::text AS series_id,
              c.player_id,
              c.completed_at_ms
       FROM tournament_daily_series_completion AS c
       LEFT JOIN player_progression_award AS a
         ON a.source_type = $1
        AND a.source_id = c.series_id::text
       WHERE a.source_id IS NULL
         ${filter}
       ORDER BY c.completed_at_ms ASC
       LIMIT $2`,
      params,
    );
  } catch (error) {
    if (isMissingRelation(error)) {
      return {
        scanned: 0,
        granted: 0,
        duplicates: 0,
        failed: 0,
        trustRejected: 0,
        seriesIds: [],
      };
    }
    throw error;
  }

  let granted = 0;
  let duplicates = 0;
  let failed = 0;
  let trustRejected = 0;
  const seriesIds: string[] = [];

  for (const row of missing.rows) {
    seriesIds.push(row.series_id);
    try {
      const result = await awardOfficialSeriesXp(pool, row.player_id, row.series_id, {
        provenance,
        awardedAtMs: Number(row.completed_at_ms),
        provenanceKey: options.provenanceKey,
        env: options.env ?? process.env,
      });
      if (!result) {
        break;
      }
      if (result.granted) granted += 1;
      else if (result.duplicatePrevented) duplicates += 1;
      else if (result.trustRejected || result.sourceMissing || result.ownershipRejected) {
        trustRejected += 1;
      }
    } catch {
      failed += 1;
    }
  }

  return {
    scanned: missing.rows.length,
    granted,
    duplicates,
    failed,
    trustRejected,
    seriesIds,
  };
}

/** Explicit historical backfill entrypoint (owner-gated; do not run live yet). */
export async function backfillOfficialSeriesXpBatch(
  pool: pg.Pool,
  options: ReconcileBatchOptions,
): Promise<ReconcileBatchResult> {
  return reconcileMissingOfficialSeriesAwards(pool, {
    ...options,
    provenance: 'backfill',
  });
}

function isMissingRelation(error: unknown): boolean {
  return typeof error === 'object'
    && error !== null
    && 'code' in error
    && (error as { code?: string }).code === '42P01';
}
