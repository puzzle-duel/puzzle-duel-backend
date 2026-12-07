/**
 * PZD-63 runtime activation gate.
 * Schema may exist while awards/API enrichment remain OFF until owner activation.
 *
 * Disable / re-enable semantics (live recovery, not historical backfill):
 * - Flag OFF: no progression writes, no outbox insert, no fence sweep, no drain
 *   grants. Existing outbox rows remain durable for a later ON cycle.
 * - Flag ON + positive LIVE_SINCE: missing-award *sweep* only considers
 *   completions at/after the fence. Absent/invalid/zero fence → fail closed
 *   (no sweep). In-TX publication outbox and post-commit award still require
 *   flag ON only — fence is a sweep/activation preflight concern.
 * - Already-queued outbox rows are preserved and drained across disable/re-enable
 *   even if LIVE_SINCE later advances past their completed_at_ms.
 * - Re-enable after a disabled period: set LIVE_SINCE to the re-enable instant so
 *   OFF-window completions are not auto-swept; prior pending outbox still drains.
 *   Historical backfill remains a separate owner-gated entrypoint.
 */
export function playerProgressionEnabled(
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  return env.PZD_PLAYER_PROGRESSION_ENABLED === 'true';
}

/**
 * Activation fence for live missing-award reconciliation (not historical backfill).
 * Completions strictly before this watermark are never *swept* into the outbox.
 *
 * Fail closed: missing, empty, non-integer, negative, or zero → null (no sweep).
 * Zero is rejected so operators cannot accidentally sweep the entire history.
 */
export function progressionLiveSinceMs(
  env: NodeJS.ProcessEnv = process.env,
): number | null {
  const raw = env.PZD_PLAYER_PROGRESSION_LIVE_SINCE_MS;
  if (raw == null || raw === '') return null;
  const n = Number(raw);
  // Require a strictly positive SafeInteger fence.
  if (!Number.isSafeInteger(n) || n <= 0) return null;
  return n;
}

/**
 * Operator/activation preflight: flag ON and an explicit positive LIVE_SINCE.
 * Does not mutate state. Use before staging runtime activation — not for DDL.
 */
export function assertProgressionLiveActivationReady(
  env: NodeJS.ProcessEnv = process.env,
): { ok: true; liveSinceMs: number } | { ok: false; reason: string } {
  if (!playerProgressionEnabled(env)) {
    return { ok: false, reason: 'PZD_PLAYER_PROGRESSION_ENABLED_REQUIRED' };
  }
  const since = progressionLiveSinceMs(env);
  if (since == null) {
    return { ok: false, reason: 'PZD_PLAYER_PROGRESSION_LIVE_SINCE_MS_REQUIRED' };
  }
  return { ok: true, liveSinceMs: since };
}

export const OFFICIAL_SERIES_SOURCE_TYPE = 'official_series' as const;

/** SafeInteger-aligned upper bound shared by TX guards and DB CHECKs. */
export const PROGRESSION_SAFE_INT_MAX = Number.MAX_SAFE_INTEGER;
