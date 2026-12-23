/**
 * PZD-71 runtime activation gate.
 * Schema may exist while league reads/settlement remain OFF until owner activation.
 * Default OFF. Old global leaderboard APIs stay available.
 */
export function adaptiveLeagueEnabled(
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  return env.PZD_ADAPTIVE_LEAGUE_ENABLED === 'true';
}
