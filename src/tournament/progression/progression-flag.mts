/**
 * PZD-63 runtime activation gate.
 * Schema may exist while awards/API enrichment remain OFF until owner activation.
 */
export function playerProgressionEnabled(
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  return env.PZD_PLAYER_PROGRESSION_ENABLED === 'true';
}

export const OFFICIAL_SERIES_SOURCE_TYPE = 'official_series' as const;
