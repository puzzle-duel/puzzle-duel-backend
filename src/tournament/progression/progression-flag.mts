/**
 * PZD-63 runtime activation gate.
 * Schema may exist while awards/API enrichment remain OFF until owner activation.
 */
export function playerProgressionEnabled(
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  return env.PZD_PLAYER_PROGRESSION_ENABLED === 'true';
}

/**
 * Activation fence for live missing-award reconciliation (not historical backfill).
 * Completions strictly before this watermark are never auto-awarded by live recovery.
 * Historical backfill remains a separate owner-gated entrypoint.
 */
export function progressionLiveSinceMs(
  env: NodeJS.ProcessEnv = process.env,
): number | null {
  const raw = env.PZD_PLAYER_PROGRESSION_LIVE_SINCE_MS;
  if (raw == null || raw === '') return null;
  const n = Number(raw);
  if (!Number.isSafeInteger(n) || n < 0) return null;
  return n;
}

export const OFFICIAL_SERIES_SOURCE_TYPE = 'official_series' as const;

/** SafeInteger-aligned upper bound shared by TX guards and DB CHECKs. */
export const PROGRESSION_SAFE_INT_MAX = Number.MAX_SAFE_INTEGER;
