import { AsyncLocalStorage } from 'node:async_hooks';
import { performance } from 'node:perf_hooks';

// Fixed, bounded staging HTTP timing metadata. No SQL, arguments or identities.
export const PERFORMANCE_STAGES = ["pool_acquire","weekly_lock_wait","series_lock_wait","engine_replay","publication","publication_proof","post_commit_awards","board_projection","command","results_authorization","ranking_claims","ranking_epoch","ranking_authorization","ranking_compute","ranking_read","ranking_enrichment","admission_pool_acquire","admission_weekly_lock_wait","admission_series_lock_wait","admission_lookup","admission_clock","admission_sequence","admission_insert","admission_commit","advance_authorization","advance_admission","advance_checkpoint_read","advance_transaction","fence_admission_row_lock","fence_state_row_lock","fence_snapshot_materialize","fence_outcome_write","fence_commit","board_projection_receipt","board_projection_fallback","move_authorization","move_admission_gate","move_admission_row","move_fence_row","move_challenge_read","move_history_read","move_snapshot_read","move_plan_load","move_ledger_write","move_snapshot_write","move_fence_write","move_presentation","move_outcome_write","move_commit"] as const;
type Stage = typeof PERFORMANCE_STAGES[number];
type Timings = Partial<Record<Stage, { durationMs: number; count: number }>>;
export type RequestPerformance = { timings: Timings; closed: boolean };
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
