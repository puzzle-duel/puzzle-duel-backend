/** Explicit staging-only opt-in. No header or test injection can enable this. */
import { CELESTIAL_RANKED_RULES, FINAL_CELESTIAL_RANKED_RULES, isCelestialRankedRules } from '../../engine/dynamic-fun/celestial-ranked.mts';
import { parseUtcDateMs, utcWeekMondayMs } from '../claims/hard-cutoff.mts';
import { isNodeEnvProductionHardDeny } from '../auth/ranked-feature-gate.mts';

export type RankedCelestialActivation = Readonly<{enabled:false;reason:string}> |
  Readonly<{enabled:true;fromUtcDate:string;rulesVersion:typeof CELESTIAL_RANKED_RULES | typeof FINAL_CELESTIAL_RANKED_RULES}>;

export function rankedCelestialActivation(env:NodeJS.ProcessEnv=process.env):RankedCelestialActivation {
  if (isNodeEnvProductionHardDeny(process.env) || isNodeEnvProductionHardDeny(env))
    return {enabled:false,reason:'production_denied'};
  if (env.PZD_RUNTIME_PROFILE !== 'staging' || env.PZD_STAGING_TOURNAMENT_ENABLED !== 'true')
    return {enabled:false,reason:'non_staging'};
  const rules=env.PZD_RANKED_CELESTIAL_FLOW_RULES;
  if (!rules) return {enabled:false,reason:'flag_off'};
  if (!isCelestialRankedRules(rules)) return {enabled:false,reason:'rules_not_pinned'};
  const date=env.PZD_RANKED_CELESTIAL_FLOW_FROM_UTC_DATE??'';
  const ms=parseUtcDateMs(date);
  if(ms===null||utcWeekMondayMs(ms)!==ms) return {enabled:false,reason:'cutover_not_utc_monday'};
  return {enabled:true,fromUtcDate:date,rulesVersion:rules};
}

export function stagingCelestialWireEnabled():boolean {
  return rankedCelestialActivation().enabled;
}
