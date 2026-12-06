/**
 * PZD-63 pure progression math — shared semantics with the Flutter client.
 * Rule version: progression-001.v1
 *
 * No DB / HTTP / floating-point inverse / unbounded loop.
 * Product level is uncapped; Number.isSafeInteger is a storage/transport guard.
 */

export const PROGRESSION_RULE_VERSION = 'progression-001.v1' as const;
export const XP_PER_OFFICIAL_SERIES = 100 as const;
export const STARTING_LEVEL = 1 as const;
export const COST_CAP_LEVEL = 51 as const;
export const BASE_LEVEL_COST = 100 as const;
export const LEVEL_COST_SLOPE = 2 as const;
export const MAX_LEVEL_COST = 200 as const;
export const THRESHOLD_AT_COST_CAP_LEVEL = 7450 as const;

export type ProfileFrameTier =
  | 'neutral'
  | 'bronze'
  | 'silver'
  | 'gold'
  | 'platinum'
  | 'diamond'
  | 'legendary'
  | 'mythic'
  | 'immortal'
  | 'infinity';

export const PROFILE_FRAME_TIERS: ReadonlyArray<{
  readonly id: ProfileFrameTier;
  readonly minLevel: number;
}> = Object.freeze([
  { id: 'neutral', minLevel: 1 },
  { id: 'bronze', minLevel: 5 },
  { id: 'silver', minLevel: 10 },
  { id: 'gold', minLevel: 20 },
  { id: 'platinum', minLevel: 35 },
  { id: 'diamond', minLevel: 50 },
  { id: 'legendary', minLevel: 100 },
  { id: 'mythic', minLevel: 250 },
  { id: 'immortal', minLevel: 500 },
  { id: 'infinity', minLevel: 1000 },
]);

export interface ProgressionSnapshot {
  readonly totalXp: number;
  readonly level: number;
  readonly thresholdXp: number;
  readonly nextThresholdXp: number;
  readonly xpIntoLevel: number;
  readonly xpToNextLevel: number;
  readonly levelCost: number;
  readonly frameTier: ProfileFrameTier;
  readonly nextFrameTier: ProfileFrameTier | null;
  readonly nextFrameMinLevel: number | null;
  readonly levelsToNextFrame: number;
}

function assertPositiveLevel(level: number): void {
  if (!Number.isSafeInteger(level) || level < STARTING_LEVEL) {
    throw new Error('INVALID_LEVEL');
  }
}

function normalizeXp(totalXp: number): number {
  if (!Number.isSafeInteger(totalXp) || totalXp < 0) {
    throw new Error('INVALID_TOTAL_XP');
  }
  return totalXp;
}

/** C(L) = min(100 + 2*(L-1), 200) */
export function levelCost(level: number): number {
  assertPositiveLevel(level);
  const ramp = BASE_LEVEL_COST + LEVEL_COST_SLOPE * (level - 1);
  return ramp < MAX_LEVEL_COST ? ramp : MAX_LEVEL_COST;
}

/**
 * T(L) for 1..51: 100*(L-1) + (L-1)*(L-2) = n*(n+99), n=L-1
 * T(L) for L>=51: 7450 + 200*(L-51)
 */
export function thresholdXp(level: number): number {
  assertPositiveLevel(level);
  if (level <= COST_CAP_LEVEL) {
    const n = level - 1;
    return n * (n + 99);
  }
  const steps = level - COST_CAP_LEVEL;
  const threshold = THRESHOLD_AT_COST_CAP_LEVEL + MAX_LEVEL_COST * steps;
  if (!Number.isSafeInteger(threshold)) {
    throw new Error('THRESHOLD_OVERFLOW');
  }
  return threshold;
}

function levelForXpBelowCostCap(xp: number): number {
  let lo: number = STARTING_LEVEL;
  let hi: number = COST_CAP_LEVEL;
  while (lo < hi) {
    const mid = lo + ((hi - lo + 1) >> 1);
    if (thresholdXp(mid) <= xp) lo = mid;
    else hi = mid - 1;
  }
  return lo;
}

export function levelForXp(totalXp: number): number {
  const xp = normalizeXp(totalXp);
  if (xp < THRESHOLD_AT_COST_CAP_LEVEL) {
    return levelForXpBelowCostCap(xp);
  }
  const above = xp - THRESHOLD_AT_COST_CAP_LEVEL;
  const level = COST_CAP_LEVEL + Math.trunc(above / MAX_LEVEL_COST);
  if (!Number.isSafeInteger(level)) {
    throw new Error('LEVEL_OVERFLOW');
  }
  return level;
}

export function frameTierForLevel(level: number): ProfileFrameTier {
  assertPositiveLevel(level);
  let current: ProfileFrameTier = 'neutral';
  for (const tier of PROFILE_FRAME_TIERS) {
    if (level >= tier.minLevel) current = tier.id;
  }
  return current;
}

function nextFrameAfter(
  current: ProfileFrameTier,
): { id: ProfileFrameTier; minLevel: number } | null {
  const index = PROFILE_FRAME_TIERS.findIndex((t) => t.id === current);
  if (index < 0 || index >= PROFILE_FRAME_TIERS.length - 1) return null;
  return PROFILE_FRAME_TIERS[index + 1]!;
}

export function snapshotForXp(totalXp: number): ProgressionSnapshot {
  const xp = normalizeXp(totalXp);
  const level = levelForXp(xp);
  const threshold = thresholdXp(level);
  const cost = levelCost(level);
  const nextThreshold = threshold + cost;
  if (!Number.isSafeInteger(nextThreshold)) {
    throw new Error('NEXT_THRESHOLD_OVERFLOW');
  }
  const into = xp - threshold;
  const frame = frameTierForLevel(level);
  const next = nextFrameAfter(frame);
  const nextMin = next?.minLevel ?? null;
  const levelsToNextFrame =
    nextMin == null ? 0 : Math.max(0, nextMin - level);

  return {
    totalXp: xp,
    level,
    thresholdXp: threshold,
    nextThresholdXp: nextThreshold,
    xpIntoLevel: into,
    xpToNextLevel: cost - into,
    levelCost: cost,
    frameTier: frame,
    nextFrameTier: next?.id ?? null,
    nextFrameMinLevel: nextMin,
    levelsToNextFrame,
  };
}

export function levelLabel(level: number): string {
  assertPositiveLevel(level);
  return String(level);
}
