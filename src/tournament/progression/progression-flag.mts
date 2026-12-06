/**
 * PZD-63 runtime activation gate.
 * Schema may exist while awards/API enrichment remain OFF until owner activation.
 *
 * Disable / re-enable semantics (live recovery, not historical backfill):
 * - Flag OFF: no progression writes, no outbox insert, no fence sweep, no drain
 *   grants. Existing outbox rows remain durable for a later ON cycle.
 * - Flag ON requires an explicit positive LIVE_SINCE fence for missing-award
 *   sweep. Absent/invalid/zero fence → fail closed (no sweep). Pending outbox
 *   rows with completed_at_ms < LIVE_SINCE are skipped (not auto-granted).
 * - Re-enable after a disabled period: set LIVE_SINCE to the activation
 *   instant so completions during the OFF window are not auto-awarded.
 *   Historical backfill remains a separate owner-gated entrypoint.
 */
export function playerProgressionEnabled(
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  return env.PZD_PLAYER_PROGRESSION_ENABLED === 'true';
}

/**
 * Activation fence for live missing-award reconciliation (not historical backfill).
 * Completions strictly before this watermark are never auto-awarded by live recovery.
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

export const OFFICIAL_SERIES_SOURCE_TYPE = 'official_series' as const;

/** SafeInteger-aligned upper bound shared by TX guards and DB CHECKs. */
export const PROGRESSION_SAFE_INT_MAX = Number.MAX_SAFE_INTEGER;
