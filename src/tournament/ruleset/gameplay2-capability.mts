/**
 * PZD-64 Gameplay 2.0 capability gate (candidate).
 * Default OFF — never activates ranked v4 without owner flag + registry pin.
 */

export const CORE001_V4 = 'core-001.v4' as const;
export const GEN001_V2 = 'gen-001.v2' as const;
export const BALANCE_V1 = 'gameplay2.balance.v1' as const;

export type ScoreEpoch = 'legacy' | 'gameplay2';

export function gameplay2Enabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.PZD_GAMEPLAY2_ENABLED === 'true';
}

export function supportedRankedRulesVersions(
  env: NodeJS.ProcessEnv = process.env,
): readonly string[] {
  const base = ['core-001.v3'] as const;
  if (!gameplay2Enabled(env)) return base;
  return ['core-001.v3', CORE001_V4];
}

export function scoreEpochForRulesVersion(rulesVersion: string): ScoreEpoch {
  if (rulesVersion === CORE001_V4) return 'gameplay2';
  return 'legacy';
}

/** Fail closed: v4 claim bootstrap refused while flag OFF. */
export function assertRankedRulesAllowed(
  rulesVersion: string,
  env: NodeJS.ProcessEnv = process.env,
): void {
  const allowed = supportedRankedRulesVersions(env);
  if (!allowed.includes(rulesVersion)) {
    throw new Error('RULES_VERSION_UNSUPPORTED');
  }
}
