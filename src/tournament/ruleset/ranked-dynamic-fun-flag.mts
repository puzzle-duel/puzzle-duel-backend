/**
 * PZD-64 Phase 1C — server-side ranked Dynamic Fun activation (default OFF).
 *
 * Separate from `PZD_GAMEPLAY2_ENABLED` (core-001.v4). Enabled only when:
 *  - the process is not production (NODE_ENV and PZD_RUNTIME_PROFILE),
 *  - PZD_RUNTIME_PROFILE === 'staging',
 *  - PZD_RANKED_DYNAMIC_FUN_RULES pins exactly `core-001.v3.dynamic-fun.v1`,
 *  - PZD_RANKED_DYNAMIC_FUN_FROM_UTC_DATE is a valid UTC Monday.
 *
 * Applies to UTC days >= the cutover date whose manifest is not yet pinned.
 * An already-pinned day keeps its stored manifest/rules (never regenerated).
 */
import { DYNAMIC_FUN_RANKED_RULES } from './ranked-ruleset.mts';

export type RankedDynamicFunActivation =
  | Readonly<{ enabled: false; reason: string }>
  | Readonly<{ enabled: true; rulesVersion: typeof DYNAMIC_FUN_RANKED_RULES; fromUtcDate: string }>;

function isUtcMonday(day: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) return false;
  const ms = Date.parse(day + 'T00:00:00.000Z');
  if (!Number.isFinite(ms) || new Date(ms).toISOString().slice(0, 10) !== day) return false;
  return new Date(ms).getUTCDay() === 1;
}

export function rankedDynamicFunActivation(
  env: NodeJS.ProcessEnv = process.env,
): RankedDynamicFunActivation {
  const nodeEnv = (env.NODE_ENV ?? '').trim();
  if (nodeEnv === 'production' || nodeEnv === 'prod') {
    return { enabled: false, reason: 'production_process_denied' };
  }
  const profile = (env.PZD_RUNTIME_PROFILE ?? '').trim();
  if (profile !== 'staging') {
    return { enabled: false, reason: profile === '' ? 'missing_runtime_profile' : 'non_staging_profile' };
  }
  const pinned = (env.PZD_RANKED_DYNAMIC_FUN_RULES ?? '').trim();
  if (pinned === '') return { enabled: false, reason: 'flag_off' };
  if (pinned !== DYNAMIC_FUN_RANKED_RULES) return { enabled: false, reason: 'rules_version_not_pinned' };
  const from = (env.PZD_RANKED_DYNAMIC_FUN_FROM_UTC_DATE ?? '').trim();
  if (!isUtcMonday(from)) return { enabled: false, reason: 'cutover_not_utc_monday' };
  return { enabled: true, rulesVersion: DYNAMIC_FUN_RANKED_RULES, fromUtcDate: from };
}

/** Rules for generating a NEW (not yet pinned) manifest for `utcDate`. */
export function rulesForNewDailyManifest(
  utcDate: string,
  activation: RankedDynamicFunActivation,
): 'core-001.v3' | typeof DYNAMIC_FUN_RANKED_RULES {
  if (!activation.enabled) return 'core-001.v3';
  return utcDate >= activation.fromUtcDate ? activation.rulesVersion : 'core-001.v3';
}
