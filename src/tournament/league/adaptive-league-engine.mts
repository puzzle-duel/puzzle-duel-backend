/**
 * PZD-71 Adaptive League Engine — one algorithm for 8 and 8,000,000 players.
 *
 * Current-week FINAL ranking and next-week membership are distinct outputs.
 * Retry/restart with the same snapshot, policy and revealed seed is identical.
 *
 * Display rank remains shared-score competition rank. Equal-score quota cuts
 * use a precommitted season seed; duration / early play / playerId are never
 * competitive tie-breakers.
 */
import { createHmac } from 'node:crypto';
import {
  computeTierTargets,
  hamiltonAllocate,
  highestInfinityTierIndex,
  nothingnessTierIndex,
  type PinnedLeaguePolicy,
} from './league-policy.mts';

export const INACTIVITY_DEMOTION_WEEKS = 4;

export interface LeaguePlayerSnapshot {
  readonly playerId: string;
  readonly tierIndex: number;
  readonly groupId: string;
  readonly weeklyScore: number;
  readonly active: boolean;
  readonly inactiveStreak: number;
}

export interface LeagueGroupSnapshot {
  readonly groupId: string;
  readonly tierIndex: number;
  readonly playerIds: readonly string[];
}

export interface SettlementInput {
  readonly seasonId: string;
  readonly seasonOrdinal: number;
  readonly policy: PinnedLeaguePolicy;
  readonly lotterySeedHex: string;
  readonly players: readonly LeaguePlayerSnapshot[];
  readonly groups: readonly LeagueGroupSnapshot[];
}

export type MovementKind =
  | 'stay'
  | 'promote'
  | 'relegate'
  | 'inactivity_relegate'
  | 'late_entry';

export interface PlayerMovement {
  readonly playerId: string;
  readonly fromTierIndex: number;
  readonly toTierIndex: number;
  readonly kind: MovementKind;
  readonly groupId: string;
  readonly weeklyScore: number;
  readonly competitionRank: number;
  readonly active: boolean;
}

export interface SettlementResult {
  readonly weeklyActivePopulation: number;
  readonly targets: readonly number[];
  readonly actualActive: readonly number[];
  readonly movements: readonly PlayerMovement[];
  readonly nextMemberships: readonly {
    readonly playerId: string;
    readonly tierIndex: number;
    readonly inactiveStreak: number;
  }[];
  readonly residualDemand: readonly number[];
}

interface MutablePlayer {
  playerId: string;
  tierIndex: number;
  groupId: string;
  weeklyScore: number;
  active: boolean;
  inactiveStreak: number;
  moved: boolean;
  competitionRank: number;
}

interface GroupBudget {
  groupId: string;
  tierIndex: number;
  size: number;
  upCap: number;
  downCap: number;
  totalCap: number;
  upUsed: number;
  downUsed: number;
}

function lotteryKey(seedHex: string, seasonId: string, groupId: string, purpose: string, playerId: string): string {
  return createHmac('sha256', Buffer.from(seedHex, 'hex'))
    .update(`${seasonId}|${groupId}|${purpose}|${playerId}`)
    .digest('hex');
}

export function competitionRanks(
  rows: readonly { playerId: string; score: number }[],
): Map<string, number> {
  const sorted = rows.slice().sort((left, right) => right.score - left.score || (left.playerId < right.playerId ? -1 : 1));
  const ranks = new Map<string, number>();
  for (let i = 0; i < sorted.length; i++) {
    const score = sorted[i]!.score;
    let rank = i + 1;
    if (i > 0 && sorted[i - 1]!.score === score) {
      rank = ranks.get(sorted[i - 1]!.playerId)!;
    } else {
      rank = 1 + sorted.filter((row) => row.score > score).length;
    }
    ranks.set(sorted[i]!.playerId, rank);
  }
  return ranks;
}

function groupCaps(size: number): { upCap: number; downCap: number; totalCap: number } {
  if (size <= 1) return { upCap: 0, downCap: 0, totalCap: 0 };
  return {
    upCap: Math.floor(size / 2),
    downCap: Math.floor(size / 2),
    totalCap: size - 1,
  };
}

function remainingUp(budget: GroupBudget): number {
  return Math.max(0, Math.min(budget.upCap - budget.upUsed, budget.totalCap - budget.upUsed - budget.downUsed));
}

function remainingDown(budget: GroupBudget): number {
  return Math.max(0, Math.min(budget.downCap - budget.downUsed, budget.totalCap - budget.upUsed - budget.downUsed));
}

function rankedActiveInGroup(
  players: readonly MutablePlayer[],
  groupId: string,
  seedHex: string,
  seasonId: string,
  purpose: string,
  preferTop: boolean,
): MutablePlayer[] {
  const members = players.filter((player) => player.groupId === groupId && player.active && !player.moved);
  return members.slice().sort((left, right) => {
    if (left.weeklyScore !== right.weeklyScore) {
      return preferTop ? right.weeklyScore - left.weeklyScore : left.weeklyScore - right.weeklyScore;
    }
    const leftKey = lotteryKey(seedHex, seasonId, groupId, purpose, left.playerId);
    const rightKey = lotteryKey(seedHex, seasonId, groupId, purpose, right.playerId);
    if (leftKey !== rightKey) return leftKey < rightKey ? -1 : 1;
    return left.playerId < right.playerId ? -1 : 1;
  });
}

function allocateGroupQuotas(
  demand: number,
  groups: readonly GroupBudget[],
  remainingOf: (group: GroupBudget) => number,
  eligibleOf: (group: GroupBudget) => number,
): Map<string, number> {
  const assigned = new Map<string, number>();
  if (demand <= 0) {
    for (const group of groups) assigned.set(group.groupId, 0);
    return assigned;
  }
  const eligible = groups.map((group) => Math.max(0, eligibleOf(group)));
  const caps = groups.map((group) => Math.max(0, remainingOf(group)));
  const totalEligible = eligible.reduce((sum, value) => sum + value, 0);
  if (totalEligible === 0) {
    for (const group of groups) assigned.set(group.groupId, 0);
    return assigned;
  }
  const feasible = Math.min(
    demand,
    caps.reduce((sum, value) => sum + value, 0),
    totalEligible,
  );
  const raw = hamiltonAllocate(
    eligible.map((value) => (value === 0 ? 0 : value)),
    feasible,
  );
  const taken = raw.map((value, index) => Math.min(value, caps[index]!, eligible[index]!));
  let leftover = feasible - taken.reduce((sum, value) => sum + value, 0);
  const order = groups
    .map((group, index) => ({ index, eligible: eligible[index]! }))
    .sort((left, right) => right.eligible - left.eligible || left.index - right.index);
  let guard = 0;
  while (leftover > 0 && guard < groups.length * (feasible + 1)) {
    const slot = order[guard % order.length]!;
    const index = slot.index;
    const current = taken[index] ?? 0;
    if (current < (caps[index] ?? 0) && current < (eligible[index] ?? 0)) {
      taken[index] = current + 1;
      leftover -= 1;
    }
    guard += 1;
  }
  for (let i = 0; i < groups.length; i++) assigned.set(groups[i]!.groupId, taken[i]!);
  return assigned;
}

function applyMoves(
  selected: readonly MutablePlayer[],
  toTierIndex: number,
  kind: MovementKind,
): void {
  for (const player of selected) {
    player.tierIndex = toTierIndex;
    player.moved = true;
    player.inactiveStreak = 0;
    void kind;
  }
}

export function settleLeagueSeason(input: SettlementInput): SettlementResult {
  if (!/^[a-f0-9]{64}$/.test(input.lotterySeedHex)) throw new Error('INVALID_LOTTERY_SEED');
  const policy = input.policy;
  const players: MutablePlayer[] = input.players.map((player) => ({
    ...player,
    moved: false,
    competitionRank: 0,
  }));
  const byId = new Map(players.map((player) => [player.playerId, player]));
  if (byId.size !== players.length) throw new Error('DUPLICATE_PLAYER_MEMBERSHIP');

  const groupsByTier: GroupBudget[][] = policy.tiers.map(() => []);
  for (const group of input.groups) {
    if (group.tierIndex < 0 || group.tierIndex >= policy.tiers.length) {
      throw new Error('GROUP_TIER_OUT_OF_RANGE');
    }
    const caps = groupCaps(group.playerIds.length);
    groupsByTier[group.tierIndex]!.push({
      groupId: group.groupId,
      tierIndex: group.tierIndex,
      size: group.playerIds.length,
      upCap: caps.upCap,
      downCap: caps.downCap,
      totalCap: caps.totalCap,
      upUsed: 0,
      downUsed: 0,
    });
    const ranks = competitionRanks(
      group.playerIds.map((playerId) => {
        const player = byId.get(playerId);
        if (!player) throw new Error('GROUP_PLAYER_MISSING');
        return { playerId, score: player.active ? player.weeklyScore : -1 };
      }),
    );
    for (const playerId of group.playerIds) {
      byId.get(playerId)!.competitionRank = ranks.get(playerId) ?? 0;
    }
  }

  const weeklyActivePopulation = players.filter((player) => player.active).length;
  const targets = computeTierTargets(policy, weeklyActivePopulation);
  const actualActive = policy.tiers.map(
    (tier) => players.filter((player) => player.tierIndex === tier.index && player.active).length,
  );

  const prefix: number[] = [];
  let running = 0;
  for (let i = 0; i < policy.tiers.length; i++) {
    running += actualActive[i]! - targets[i]!;
    prefix.push(running);
  }

  const residualDemand = prefix.slice();
  const nothingnessIndex = nothingnessTierIndex(policy);
  const infinityTop = policy.nothingnessOpen ? highestInfinityTierIndex(policy) : -1;

  const boundaryOrder = policy.tiers
    .slice(0, -1)
    .map((_, index) => index)
    .sort((left, right) => {
      const mag = Math.abs(prefix[right]!) - Math.abs(prefix[left]!);
      if (mag !== 0) return mag;
      const rotate = input.seasonOrdinal % Math.max(1, policy.tiers.length - 1);
      return ((left + rotate) % (policy.tiers.length - 1)) - ((right + rotate) % (policy.tiers.length - 1));
    });

  const remainingUnmovedActive = (tierIndex: number): number =>
    players.filter((player) => player.tierIndex === tierIndex && player.active && !player.moved).length;

  const remainingUpCapacity = (tierIndex: number): number =>
    groupsByTier[tierIndex]!.reduce((sum, group) => sum + remainingUp(group), 0);

  const remainingDownCapacity = (tierIndex: number): number =>
    groupsByTier[tierIndex]!.reduce((sum, group) => sum + remainingDown(group), 0);

  const nothingnessSeats = (plannedExits: number): number => {
    if (nothingnessIndex == null) return 0;
    const incumbents = players.filter((player) => {
      const before = input.players.find((row) => row.playerId === player.playerId);
      return before?.tierIndex === nothingnessIndex;
    }).length;
    return Math.max(0, policy.nothingnessQuota - incumbents + plannedExits);
  };

  const promoteAcross = (fromTier: number, count: number, purpose: string, plannedNothingnessExits = 0): number => {
    if (count <= 0) return 0;
    const toTier = fromTier + 1;
    if (toTier >= policy.tiers.length) return 0;
    if (nothingnessIndex != null && toTier === nothingnessIndex && fromTier !== infinityTop) {
      return 0;
    }
    let allowed = count;
    if (nothingnessIndex != null && toTier === nothingnessIndex) {
      allowed = Math.min(allowed, nothingnessSeats(plannedNothingnessExits));
    }
    const sourceGroups = groupsByTier[fromTier]!;
    const quotas = allocateGroupQuotas(
      allowed,
      sourceGroups,
      remainingUp,
      (group) =>
        players.filter((player) => player.groupId === group.groupId && player.active && !player.moved).length,
    );
    let moved = 0;
    for (const group of sourceGroups) {
      const quota = quotas.get(group.groupId) ?? 0;
      if (quota <= 0) continue;
      const ranked = rankedActiveInGroup(
        players,
        group.groupId,
        input.lotterySeedHex,
        input.seasonId,
        purpose,
        true,
      );
      const chosen = ranked.slice(0, quota);
      applyMoves(chosen, toTier, 'promote');
      group.upUsed += chosen.length;
      moved += chosen.length;
    }
    return moved;
  };

  const relegateAcross = (fromTier: number, count: number, purpose: string): number => {
    if (count <= 0 || fromTier <= 0) return 0;
    const toTier = fromTier - 1;
    const sourceGroups = groupsByTier[fromTier]!;
    const quotas = allocateGroupQuotas(
      count,
      sourceGroups,
      remainingDown,
      (group) =>
        players.filter((player) => player.groupId === group.groupId && player.active && !player.moved).length,
    );
    let moved = 0;
    for (const group of sourceGroups) {
      const quota = quotas.get(group.groupId) ?? 0;
      if (quota <= 0) continue;
      const ranked = rankedActiveInGroup(
        players,
        group.groupId,
        input.lotterySeedHex,
        input.seasonId,
        purpose,
        false,
      );
      const chosen = ranked.slice(0, quota);
      applyMoves(chosen, toTier, 'relegate');
      group.downUsed += chosen.length;
      moved += chosen.length;
    }
    return moved;
  };

  // Phase A — population balancing. Targets are never direct assignment.
  for (const boundary of boundaryOrder) {
    const demand = prefix[boundary]!;
    if (demand > 0) {
      const moved = promoteAcross(boundary, demand, `net-up-${boundary}`);
      residualDemand[boundary] = demand - moved;
    } else if (demand < 0) {
      const moved = relegateAcross(boundary + 1, -demand, `net-down-${boundary}`);
      residualDemand[boundary] = demand + moved;
    }
  }

  // Recompute Hiçlik inbound after planned exits: first apply Hiçlik relegation
  // demand if prefix says so — already handled in the loop above.

  // Phase B — reciprocal competitive exchange. Snapshot eligibility uses original
  // active counts; already-moved players cannot move again this settlement.
  for (let boundary = 0; boundary < policy.tiers.length - 1; boundary++) {
    const lowerActive = actualActive[boundary]!;
    const upperActive = actualActive[boundary + 1]!;
    if (lowerActive < 2 || upperActive < 2) continue;
    let exchange = Math.max(1, Math.floor(0.2 * Math.min(lowerActive, upperActive)));
    const upPossible = Math.min(
      exchange,
      remainingUpCapacity(boundary),
      remainingUnmovedActive(boundary),
    );
    const downPossible = Math.min(
      exchange,
      remainingDownCapacity(boundary + 1),
      remainingUnmovedActive(boundary + 1),
    );
    let paired = Math.min(upPossible, downPossible);
    if (nothingnessIndex != null && boundary + 1 === nothingnessIndex) {
      paired = Math.min(paired, nothingnessSeats(paired));
    }
    if (paired <= 0) continue;
    const plannedExits = nothingnessIndex != null && boundary + 1 === nothingnessIndex ? paired : 0;
    const upMoved = promoteAcross(boundary, paired, `ex-up-${boundary}`, plannedExits);
    const downMoved = relegateAcross(boundary + 1, upMoved, `ex-down-${boundary}`);
    if (downMoved !== upMoved) {
      throw new Error('UNPAIRED_EXCHANGE');
    }
  }

  // Inactivity demotion after competitive movement. Iron floor preserved.
  for (const player of players) {
    if (player.active) {
      player.inactiveStreak = 0;
      continue;
    }
    const nextStreak = player.inactiveStreak + 1;
    player.inactiveStreak = nextStreak;
    if (player.moved) continue;
    if (nextStreak >= INACTIVITY_DEMOTION_WEEKS && player.tierIndex > 0) {
      player.tierIndex -= 1;
      player.moved = true;
      player.inactiveStreak = 0;
    }
  }

  const original = new Map(input.players.map((player) => [player.playerId, player]));
  const movements: PlayerMovement[] = players.map((player) => {
    const before = original.get(player.playerId)!;
    let kind: MovementKind = 'stay';
    if (player.tierIndex > before.tierIndex) kind = 'promote';
    else if (player.tierIndex < before.tierIndex) {
      kind = player.active ? 'relegate' : 'inactivity_relegate';
    }
    return {
      playerId: player.playerId,
      fromTierIndex: before.tierIndex,
      toTierIndex: player.tierIndex,
      kind,
      groupId: before.groupId,
      weeklyScore: player.weeklyScore,
      competitionRank: player.competitionRank,
      active: player.active,
    };
  });

  for (const movement of movements) {
    if (Math.abs(movement.toTierIndex - movement.fromTierIndex) > 1) {
      throw new Error('MULTI_STEP_MOVEMENT');
    }
  }

  return {
    weeklyActivePopulation,
    targets,
    actualActive,
    movements,
    nextMemberships: players.map((player) => ({
      playerId: player.playerId,
      tierIndex: player.tierIndex,
      inactiveStreak: player.inactiveStreak,
    })),
    residualDemand,
  };
}

export function assignBalancedGroups(input: {
  readonly policy: PinnedLeaguePolicy;
  readonly memberships: readonly { playerId: string; tierIndex: number }[];
  readonly seasonId: string;
}): LeagueGroupSnapshot[] {
  const groups: LeagueGroupSnapshot[] = [];
  for (const tier of input.policy.tiers) {
    const members = input.memberships
      .filter((row) => row.tierIndex === tier.index)
      .map((row) => row.playerId)
      .sort((left, right) => (left < right ? -1 : 1));
    if (members.length === 0) continue;
    const capacity = tier.groupCapacity;
    const groupCount = Math.ceil(members.length / capacity);
    const base = Math.floor(members.length / groupCount);
    let extra = members.length % groupCount;
    let cursor = 0;
    for (let g = 0; g < groupCount; g++) {
      const size = base + (extra > 0 ? 1 : 0);
      if (extra > 0) extra -= 1;
      const playerIds = members.slice(cursor, cursor + size);
      cursor += size;
      groups.push({
        groupId: `${input.seasonId}:${tier.index}:${g}`,
        tierIndex: tier.index,
        playerIds,
      });
    }
  }
  return groups;
}

export function countByTier(
  memberships: readonly { tierIndex: number }[],
  tierCount: number,
): number[] {
  const counts = Array.from({ length: tierCount }, () => 0);
  for (const row of memberships) {
    counts[row.tierIndex] = (counts[row.tierIndex] ?? 0) + 1;
  }
  return counts;
}

/** Steady-state balanced group count from integer targets. Not a live census. */
export function balancedGroupCountFromTargets(
  policy: PinnedLeaguePolicy,
  targets: readonly number[],
): number {
  let groups = 0;
  for (let i = 0; i < policy.tiers.length; i++) {
    const n = targets[i] ?? 0;
    if (n <= 0) continue;
    groups += Math.ceil(n / policy.tiers[i]!.groupCapacity);
  }
  return groups;
}
