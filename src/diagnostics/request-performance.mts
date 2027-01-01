import { AsyncLocalStorage } from 'node:async_hooks';
import { performance } from 'node:perf_hooks';

// Fixed, bounded staging HTTP timing metadata. No SQL, arguments or identities.
export const PERFORMANCE_STAGES = ["pool_acquire","weekly_lock_wait","series_lock_wait","engine_replay","publication","publication_proof","post_commit_awards","board_projection","command","results_authorization","ranking_claims","ranking_epoch","ranking_authorization","ranking_compute","ranking_read","ranking_enrichment","admission_pool_acquire","admission_weekly_lock_wait","admission_series_lock_wait","admission_lookup","admission_clock","admission_sequence","admission_insert","admission_commit","advance_authorization","advance_admission","advance_checkpoint_read","advance_transaction","fence_admission_row_lock","fence_state_row_lock","fence_snapshot_materialize","fence_outcome_write","fence_commit","board_projection_receipt","board_projection_fallback","move_authorization","move_admission_gate","move_admission_row","move_fence_row","move_challenge_read","move_history_read","move_snapshot_read","move_plan_load","move_ledger_write","move_snapshot_write","move_fence_write","move_presentation","move_outcome_write","move_commit","request_account_auth","request_session_auth","calendar_overview","claim_bootstrap","claim_pool_acquire","claim_player_lock","claim_manifest_lock","claim_manifest_prepare","claim_plan_verify","claim_writer_bind","claim_commit","results_score_read","results_progression_read","league_read","league_tick_ready","league_tick_open_weeks","league_tick_finalize","league_tick_projection","league_tick_current","league_tick_outbox","settlement_pool_acquire","settlement_lock_held","settlement_sessions","settlement_pending","settlement_authorization","settlement_commit","settlement_provisional","settlement_projection_pending","recovery_batch","recovery_activation_sweep","recovery_award"] as const;
type Stage = typeof PERFORMANCE_STAGES[number];
type Timings = Partial<Record<Stage, { durationMs: number; count: number }>>;
const SETTLEMENT_REASONS = new Set(["CUTOFF_NOT_REACHED","PENDING_ADMISSION","UNKNOWN_OUTCOME","WATERMARK_UNAVAILABLE","AUTHORIZATION_FAILED","ELIGIBLE_SESSION_OPEN","UNCERTAIN_SERIES","UNCERTAIN_TIMESTAMP","INVALID_PERIOD","LOCK_NOT_ACQUIRED","WEEKLY_SCORE_OVERFLOW","DUPLICATE_DAILY_CREDIT","INCOMPLETE_SNAPSHOT","PUBLICATION_UNSETTLED","ORPHAN_ADMISSION","NOT_WRITABLE_PRIMARY"]);
type SettlementOutcome = 'final' | 'provisional' | 'projection_pending' | 'error';
type SettlementDiagnostic = { outcome: SettlementOutcome; reason?: string };
export type RequestPerformance = { timings: Timings; closed: boolean; settlementOutcomes?: SettlementDiagnostic[] };
const storage = new AsyncLocalStorage<RequestPerformance>();
const allowed = new Set<string>(PERFORMANCE_STAGES);

export function createRequestPerformance(): RequestPerformance {
  return { timings: {}, closed: false };
}
export function withRequestPerformance<T>(context: RequestPerformance, work: () => T): T {
  return storage.run(context, work);
}
function record(context: RequestPerformance, stage: Stage, start: number): void {
  if (context.closed || !allowed.has(stage)) return;
  const old = context.timings[stage];
  context.timings[stage] = {
    durationMs: Math.min(120000, (old?.durationMs ?? 0) + Math.max(0, performance.now() - start)),
    count: Math.min(1000000, (old?.count ?? 0) + 1),
  };
}
export async function timeAsync<T>(stage: Stage, work: () => Promise<T>): Promise<T> {
  const context = storage.getStore();
  if (!context || context.closed) return work();
  const start = performance.now();
  try { return await work(); } finally { record(context, stage, start); }
}
export function timeSync<T>(stage: Stage, work: () => T): T {
  const context = storage.getStore();
  if (!context || context.closed) return work();
  const start = performance.now();
  try { return work(); } finally { record(context, stage, start); }
}
export function finishRequestPerformance(context: RequestPerformance): Timings {
  context.closed = true;
  const result: Timings = {};
  for (const stage of PERFORMANCE_STAGES) {
    const value = context.timings[stage];
    if (value) result[stage] = { durationMs: Math.round(value.durationMs), count: value.count };
  }
  return result;
}

/** Measure a transaction hold interval without changing its lifetime. */
export function beginPerformanceStage(stage: Stage): () => void {
  const context = storage.getStore();
  if (!context || context.closed) return () => {};
  const start = performance.now();
  let ended = false;
  return () => {
    if (ended) return;
    ended = true;
    record(context, stage, start);
  };
}

/** At most two scheduled attempts per tick; no week, player or series identifiers. */
export function recordSettlementOutcome(outcome: SettlementOutcome, reason?: unknown): void {
  const context = storage.getStore();
  if (!context || context.closed) return;
  const rows = context.settlementOutcomes ??= [];
  if (rows.length >= 2) return;
  rows.push({
    outcome,
    ...(typeof reason === 'string' && SETTLEMENT_REASONS.has(reason) ? { reason } : {}),
  });
}

export type BackgroundOperation = 'league_lifecycle' | 'official_series_recovery';

/**
 * Separate ALS scope for a staging background tick. The sink is the existing
 * bounded, private staging sink, not the client diagnostic report contract.
 * CPU is process-wide over this interval (other overlapping tasks may contribute).
 * Never serializes exceptions, results, player IDs, arguments or payloads.
 */
export async function withBackgroundPerformance<T>(
  operation: BackgroundOperation,
  sink: ((line: string) => void) | undefined,
  work: () => Promise<T>,
): Promise<T> {
  if (!sink) return work();
  const context = createRequestPerformance();
  const start = performance.now();
  const cpuStart = process.cpuUsage();
  const emit = (entry: Record<string, unknown>) => {
    try { sink(JSON.stringify(entry)); } catch { /* diagnostics must not affect work */ }
  };
  emit({ timestamp: new Date().toISOString(), code: 'background_started', operation });
  let outcome: 'completed' | 'error' = 'error';
  try {
    const result = await withRequestPerformance(context, work);
    outcome = 'completed';
    return result;
  } finally {
    const cpu = process.cpuUsage(cpuStart);
    emit({
      timestamp: new Date().toISOString(), code: 'background_completed', operation,
      outcome,
      durationMs: Math.min(900000, Math.round(performance.now() - start)),
      processCpuMs: Math.min(900000, Math.round((cpu.user + cpu.system) / 1000)),
      performance: finishRequestPerformance(context),
      ...(operation === 'league_lifecycle' && context.settlementOutcomes?.length ? { settlementOutcomes: context.settlementOutcomes } : {}),
    });
  }
}
