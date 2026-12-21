/**
 * PZD-71 Adaptive League Engine — policy, Hamilton targets, unlock recommendations.
 *
 * Policy version `league-001.v1`. Unlock thresholds are owner-approved starting
 * values; recommendations never auto-activate. Live season policy is pinned.
 *
 * Pure math only: no DB / HTTP / Date.now.
 */

export const LEAGUE_RULE_VERSION = 'league-001.v1' as const;

export const MAIN_LEAGUE_IDS = [
  'iron',
  'bronze',
  'silver',
  'gold',
  'platinum',
  'diamond',
  'legendary',
  'mythic',
  'immortal',
  'infinity',
] as const;

export type MainLeagueId = (typeof MAIN_LEAGUE_IDS)[number];
export type LeagueId = MainLeagueId | 'nothingness';

export const LEAGUE_WEIGHT_BPS: Readonly<Record<MainLeagueId, number>> = Object.freeze({
  iron: 2400,
  bronze: 2000,
  silver: 1700,
  gold: 1300,
  platinum: 1000,
  diamond: 700,
  legendary: 450,
  mythic: 250,
  immortal: 150,
  infinity: 50,
});

export const THREE_LEAGUE_WEIGHT_BPS: Readonly<Record<'iron' | 'bronze' | 'silver', number>> =
  Object.freeze({
    iron: 4000,
    bronze: 4000,
    silver: 2000,
  });

export const GROUP_CAPACITY: Readonly<Record<LeagueId, number>> = Object.freeze({
  iron: 20,
  bronze: 20,
  silver: 15,
  gold: 8,
  platinum: 8,
  diamond: 8,
  legendary: 8,
  mythic: 8,
  immortal: 8,
  infinity: 8,
  nothingness: 8,
});

export interface UnlockThreshold {
  readonly minActive: number;
  readonly openMainLeagues: readonly MainLeagueId[];
  readonly subdivisionCount: 1 | 2 | 4;
  readonly nothingnessOpen: boolean;
}

/** Jira PZD-71 starting unlock table. Recommendations only; never auto-applied. */
export const UNLOCK_THRESHOLDS: readonly UnlockThreshold[] = Object.freeze([
  { minActive: 0, openMainLeagues: ['iron'], subdivisionCount: 1, nothingnessOpen: false },
  {
    minActive: 8,
    openMainLeagues: ['iron', 'bronze', 'silver'],
    subdivisionCount: 1,
    nothingnessOpen: false,
  },
  {
    minActive: 100,
    openMainLeagues: ['iron', 'bronze', 'silver', 'gold'],
    subdivisionCount: 1,
    nothingnessOpen: false,
  },
  {
    minActive: 250,
    openMainLeagues: ['iron', 'bronze', 'silver', 'gold', 'platinum'],
    subdivisionCount: 1,
    nothingnessOpen: false,
  },
  {
    minActive: 800,
    openMainLeagues: ['iron', 'bronze', 'silver', 'gold', 'platinum', 'diamond'],
    subdivisionCount: 1,
    nothingnessOpen: false,
  },
  {
    minActive: 2000,
    openMainLeagues: ['iron', 'bronze', 'silver', 'gold', 'platinum', 'diamond', 'legendary'],
    subdivisionCount: 1,
    nothingnessOpen: false,
  },
  {
    minActive: 5000,
    openMainLeagues: [
      'iron',
      'bronze',
      'silver',
      'gold',
      'platinum',
      'diamond',
      'legendary',
      'mythic',
    ],
    subdivisionCount: 1,
    nothingnessOpen: false,
  },
  {
    minActive: 15000,
    openMainLeagues: [
      'iron',
      'bronze',
      'silver',
      'gold',
      'platinum',
      'diamond',
      'legendary',
      'mythic',
      'immortal',
    ],
    subdivisionCount: 1,
    nothingnessOpen: false,
  },
  {
    minActive: 80000,
    openMainLeagues: MAIN_LEAGUE_IDS,
    subdivisionCount: 1,
    nothingnessOpen: false,
  },
  {
    minActive: 800000,
    openMainLeagues: MAIN_LEAGUE_IDS,
    subdivisionCount: 2,
    nothingnessOpen: true,
  },
  {
    minActive: 8000000,
    openMainLeagues: MAIN_LEAGUE_IDS,
    subdivisionCount: 4,
    nothingnessOpen: true,
  },
]);

export interface LeagueTier {
  readonly index: number;
  readonly leagueId: LeagueId;
  /** 1 is the highest subdivision. 0 means the league is a single undivided tier. */
  readonly division: number;
  readonly groupCapacity: number;
}

export interface PinnedLeaguePolicy {
  readonly ruleVersion: typeof LEAGUE_RULE_VERSION;
  readonly openMainLeagues: readonly MainLeagueId[];
  readonly subdivisionCount: 1 | 2 | 4;
  readonly nothingnessOpen: boolean;
  readonly nothingnessQuota: number;
  readonly tiers: readonly LeagueTier[];
}

export interface PolicyRecommendation {
  readonly weeklyActivePopulation: number;
  readonly recommended: UnlockThreshold;
  readonly nothingnessQuota: number;
  readonly autoApply: false;
}

function assertNonNegativeInt(value: number, code: string): void {
  if (!Number.isSafeInteger(value) || value < 0) throw new Error(code);
}

export function nothingnessQuotaForPopulation(weeklyActivePopulation: number): number {
  assertNonNegativeInt(weeklyActivePopulation, 'INVALID_ACTIVE_POPULATION');
  return Math.floor(weeklyActivePopulation / 10000);
}

export function recommendPolicy(weeklyActivePopulation: number): PolicyRecommendation {
  assertNonNegativeInt(weeklyActivePopulation, 'INVALID_ACTIVE_POPULATION');
  let chosen = UNLOCK_THRESHOLDS[0]!;
  for (const row of UNLOCK_THRESHOLDS) {
    if (weeklyActivePopulation >= row.minActive) chosen = row;
  }
  return {
    weeklyActivePopulation,
    recommended: chosen,
    nothingnessQuota: chosen.nothingnessOpen
      ? nothingnessQuotaForPopulation(weeklyActivePopulation)
      : 0,
    autoApply: false,
  };
}

export function buildPinnedPolicy(input: {
  readonly openMainLeagues: readonly MainLeagueId[];
  readonly subdivisionCount: 1 | 2 | 4;
  readonly nothingnessOpen: boolean;
  readonly weeklyActivePopulationForQuota: number;
  readonly pinnedNothingnessQuota?: number;
}): PinnedLeaguePolicy {
  if (input.openMainLeagues.length === 0) throw new Error('NO_OPEN_LEAGUE');
  if (input.openMainLeagues[0] !== 'iron') throw new Error('IRON_MUST_BE_OPEN');
  for (let i = 1; i < input.openMainLeagues.length; i++) {
    const prev = MAIN_LEAGUE_IDS.indexOf(input.openMainLeagues[i - 1]!);
    const cur = MAIN_LEAGUE_IDS.indexOf(input.openMainLeagues[i]!);
    if (cur !== prev + 1) throw new Error('OPEN_LEAGUES_MUST_BE_PREFIX');
  }
  if (input.nothingnessOpen && input.openMainLeagues[input.openMainLeagues.length - 1] !== 'infinity') {
    throw new Error('NOTHINGNESS_REQUIRES_INFINITY');
  }
  const subdivisions = input.subdivisionCount;
  if (subdivisions !== 1 && subdivisions !== 2 && subdivisions !== 4) {
    throw new Error('INVALID_SUBDIVISION_COUNT');
  }
  const tiers: LeagueTier[] = [];
  for (const leagueId of input.openMainLeagues) {
    if (subdivisions === 1) {
      tiers.push({
        index: tiers.length,
        leagueId,
        division: 0,
        groupCapacity: GROUP_CAPACITY[leagueId],
      });
    } else {
      for (let division = subdivisions; division >= 1; division--) {
        tiers.push({
          index: tiers.length,
          leagueId,
          division,
          groupCapacity: GROUP_CAPACITY[leagueId],
        });
      }
    }
  }
  const quota = input.nothingnessOpen
    ? (input.pinnedNothingnessQuota ?? nothingnessQuotaForPopulation(input.weeklyActivePopulationForQuota))
    : 0;
  if (quota < 0 || !Number.isSafeInteger(quota)) throw new Error('INVALID_NOTHINGNESS_QUOTA');
  if (input.nothingnessOpen) {
    tiers.push({
      index: tiers.length,
      leagueId: 'nothingness',
      division: 0,
      groupCapacity: GROUP_CAPACITY.nothingness,
    });
  }
  return {
    ruleVersion: LEAGUE_RULE_VERSION,
    openMainLeagues: input.openMainLeagues,
    subdivisionCount: subdivisions,
    nothingnessOpen: input.nothingnessOpen,
    nothingnessQuota: quota,
    tiers,
  };
}

/** Largest remainder (Hamilton). Equal remainders keep lower index first. */
export function hamiltonAllocate(weights: readonly number[], total: number): number[] {
  assertNonNegativeInt(total, 'INVALID_HAMILTON_TOTAL');
  if (weights.length === 0) throw new Error('EMPTY_HAMILTON_WEIGHTS');
  let weightSum = 0;
  for (const weight of weights) {
    if (!Number.isSafeInteger(weight) || weight < 0) throw new Error('INVALID_HAMILTON_WEIGHT');
    weightSum += weight;
  }
  if (weightSum <= 0) throw new Error('INVALID_HAMILTON_WEIGHT_SUM');
  if (total === 0) return weights.map(() => 0);

  const raw = weights.map((weight) => (total * weight) / weightSum);
  const floors = raw.map((value) => Math.floor(value));
  let remainder = total - floors.reduce((sum, value) => sum + value, 0);
  const order = raw
    .map((value, index) => ({ index, frac: value - floors[index]! }))
    .sort((left, right) => right.frac - left.frac || left.index - right.index);
  const out = floors.slice();
  for (let i = 0; i < remainder; i++) {
    const index = order[i]!.index;
    out[index] = (out[index] ?? 0) + 1;
  }
  return out;
}

export function leagueTargetWeights(policy: PinnedLeaguePolicy): number[] {
  const mains = policy.openMainLeagues;
  if (mains.length === 3 && mains[0] === 'iron' && mains[1] === 'bronze' && mains[2] === 'silver') {
    return [THREE_LEAGUE_WEIGHT_BPS.iron, THREE_LEAGUE_WEIGHT_BPS.bronze, THREE_LEAGUE_WEIGHT_BPS.silver];
  }
  return mains.map((id) => LEAGUE_WEIGHT_BPS[id]);
}

/**
 * Integer targets per open tier. Hiçlik quota is taken from Infinity's share.
 * Targets are balance goals, never an immediate assignment quota.
 */
export function computeTierTargets(
  policy: PinnedLeaguePolicy,
  weeklyActivePopulation: number,
): number[] {
  assertNonNegativeInt(weeklyActivePopulation, 'INVALID_ACTIVE_POPULATION');
  const targets = policy.tiers.map(() => 0);
  if (weeklyActivePopulation === 0) return targets;

  const quota = policy.nothingnessOpen ? policy.nothingnessQuota : 0;
  if (quota > weeklyActivePopulation) throw new Error('NOTHINGNESS_QUOTA_EXCEEDS_POPULATION');
  const mainPopulation = weeklyActivePopulation;
  const mainWeights = leagueTargetWeights(policy);
  const mainLeagueTargets = hamiltonAllocate(mainWeights, mainPopulation);

  if (policy.nothingnessOpen) {
    const infinityLeagueIndex = policy.openMainLeagues.indexOf('infinity');
    if (infinityLeagueIndex < 0) throw new Error('NOTHINGNESS_REQUIRES_INFINITY');
    if (mainLeagueTargets[infinityLeagueIndex]! < quota) {
      throw new Error('NOTHINGNESS_QUOTA_EXCEEDS_INFINITY_SHARE');
    }
    mainLeagueTargets[infinityLeagueIndex] = (mainLeagueTargets[infinityLeagueIndex] ?? 0) - quota;
  }

  let cursor = 0;
  for (let leagueIndex = 0; leagueIndex < policy.openMainLeagues.length; leagueIndex++) {
    const leagueTarget = mainLeagueTargets[leagueIndex]!;
    if (policy.subdivisionCount === 1) {
      targets[cursor] = leagueTarget;
      cursor += 1;
    } else {
      const parts = hamiltonAllocate(
        Array.from({ length: policy.subdivisionCount }, () => 1),
        leagueTarget,
      );
      // Remainder seats go to higher divisions first (division 1 is last in the
      // low-to-high tier list). Reverse so index 0 of `parts` maps to lowest division.
      const lowToHigh = parts.slice().reverse();
      for (let i = 0; i < policy.subdivisionCount; i++) {
        targets[cursor] = lowToHigh[i]!;
        cursor += 1;
      }
    }
  }
  if (policy.nothingnessOpen) {
    targets[cursor] = quota;
    cursor += 1;
  }
  const sum = targets.reduce((acc, value) => acc + value, 0);
  if (sum !== weeklyActivePopulation) throw new Error('TARGET_SUM_MISMATCH');
  return targets;
}

export function lowestTierIndex(): number {
  return 0;
}

export function highestInfinityTierIndex(policy: PinnedLeaguePolicy): number {
  for (let i = policy.tiers.length - 1; i >= 0; i--) {
    if (policy.tiers[i]!.leagueId === 'infinity') return i;
  }
  throw new Error('INFINITY_TIER_MISSING');
}

export function nothingnessTierIndex(policy: PinnedLeaguePolicy): number | null {
  const last = policy.tiers[policy.tiers.length - 1];
  return last?.leagueId === 'nothingness' ? last.index : null;
}

export function frameWireForLeague(leagueId: LeagueId | null): string | null {
  if (leagueId == null) return 'iron';
  if (leagueId === 'nothingness') return null;
  if (leagueId === 'iron') return 'iron';
  return leagueId;
}
