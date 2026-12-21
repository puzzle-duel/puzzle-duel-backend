import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  assignBalancedGroups,
  competitionRanks,
  countByTier,
  settleLeagueSeason,
  type LeaguePlayerSnapshot,
} from '../../../src/tournament/league/adaptive-league-engine.mts';
import { buildPinnedPolicy } from '../../../src/tournament/league/league-policy.mts';

const SEED = '11'.repeat(32);

function eightPlayerPolicy() {
  return buildPinnedPolicy({
    openMainLeagues: ['iron', 'bronze', 'silver'],
    subdivisionCount: 1,
    nothingnessOpen: false,
    weeklyActivePopulationForQuota: 8,
  });
}

function roster(
  ids: readonly string[],
  scores: readonly number[],
  tierIndex = 0,
): { players: LeaguePlayerSnapshot[]; groups: ReturnType<typeof assignBalancedGroups> } {
  const policy = eightPlayerPolicy();
  const memberships = ids.map((playerId) => ({ playerId, tierIndex }));
  const groups = assignBalancedGroups({ policy, memberships, seasonId: 's0' });
  const groupByPlayer = new Map<string, string>();
  for (const group of groups) {
    for (const playerId of group.playerIds) groupByPlayer.set(playerId, group.groupId);
  }
  return {
    groups,
    players: ids.map((playerId, index) => ({
      playerId,
      tierIndex,
      groupId: groupByPlayer.get(playerId)!,
      weeklyScore: scores[index]!,
      active: true,
      inactiveStreak: 0,
    })),
  };
}

function applyNext(
  policy: ReturnType<typeof eightPlayerPolicy>,
  memberships: readonly { playerId: string; tierIndex: number; inactiveStreak: number }[],
  scores: ReadonlyMap<string, number>,
  seasonId: string,
) {
  const groups = assignBalancedGroups({
    policy,
    memberships,
    seasonId,
  });
  const groupByPlayer = new Map<string, string>();
  for (const group of groups) {
    for (const playerId of group.playerIds) groupByPlayer.set(playerId, group.groupId);
  }
  const players: LeaguePlayerSnapshot[] = memberships.map((row) => ({
    playerId: row.playerId,
    tierIndex: row.tierIndex,
    groupId: groupByPlayer.get(row.playerId)!,
    weeklyScore: scores.get(row.playerId) ?? 0,
    active: true,
    inactiveStreak: row.inactiveStreak,
  }));
  return { players, groups };
}

test('shared-score competition rank does not use duration or early play', () => {
  const ranks = competitionRanks([
    { playerId: 'b', score: 10 },
    { playerId: 'a', score: 10 },
    { playerId: 'c', score: 7 },
  ]);
  assert.equal(ranks.get('a'), 1);
  assert.equal(ranks.get('b'), 1);
  assert.equal(ranks.get('c'), 3);
});

test('Jira 8-tester fixture: week1 4/4/0, week2 3/3/2, then reciprocal exchange', () => {
  const policy = eightPlayerPolicy();
  const ids = ['p1', 'p2', 'p3', 'p4', 'p5', 'p6', 'p7', 'p8'];
  const week1 = roster(ids, [80, 70, 60, 50, 40, 30, 20, 10]);
  const first = settleLeagueSeason({
    seasonId: 'w1',
    seasonOrdinal: 1,
    policy,
    lotterySeedHex: SEED,
    players: week1.players,
    groups: week1.groups,
  });
  assert.deepEqual(countByTier(first.nextMemberships, 3), [4, 4, 0]);
  assert.equal(first.movements.filter((row) => row.kind === 'promote').length, 4);

  const scores2 = new Map(ids.map((id, index) => [id, 100 - index * 5]));
  const week2 = applyNext(policy, first.nextMemberships, scores2, 'w2');
  const second = settleLeagueSeason({
    seasonId: 'w2',
    seasonOrdinal: 2,
    policy,
    lotterySeedHex: SEED,
    players: week2.players,
    groups: week2.groups,
  });
  assert.deepEqual(countByTier(second.nextMemberships, 3), [3, 3, 2]);

  const scores3 = new Map(ids.map((id, index) => [id, 50 + ((index * 7) % 23)]));
  const week3 = applyNext(policy, second.nextMemberships, scores3, 'w3');
  const third = settleLeagueSeason({
    seasonId: 'w3',
    seasonOrdinal: 3,
    policy,
    lotterySeedHex: SEED,
    players: week3.players,
    groups: week3.groups,
  });
  const moved = third.movements.filter((row) => row.kind === 'promote' || row.kind === 'relegate');
  assert.equal(moved.length, 4);
  assert.deepEqual(countByTier(third.nextMemberships, 3), [3, 3, 2]);
});

test('retry with the same snapshot and seed is identical', () => {
  const policy = eightPlayerPolicy();
  const ids = ['p1', 'p2', 'p3', 'p4', 'p5', 'p6', 'p7', 'p8'];
  const week1 = roster(ids, [8, 8, 8, 8, 8, 8, 8, 8]);
  const input = {
    seasonId: 'tie',
    seasonOrdinal: 1,
    policy,
    lotterySeedHex: SEED,
    players: week1.players,
    groups: week1.groups,
  };
  const a = settleLeagueSeason(input);
  const b = settleLeagueSeason(input);
  assert.deepEqual(a, b);
});

test('single-player group has no competitive movement', () => {
  const policy = eightPlayerPolicy();
  const result = settleLeagueSeason({
    seasonId: 'solo',
    seasonOrdinal: 1,
    policy,
    lotterySeedHex: SEED,
    players: [
      {
        playerId: 'solo',
        tierIndex: 0,
        groupId: 'g0',
        weeklyScore: 10,
        active: true,
        inactiveStreak: 0,
      },
    ],
    groups: [{ groupId: 'g0', tierIndex: 0, playerIds: ['solo'] }],
  });
  assert.equal(result.movements[0]!.kind, 'stay');
});

test('four inactive weeks demote one tier and Iron floor holds', () => {
  const policy = eightPlayerPolicy();
  const players: LeaguePlayerSnapshot[] = [
    {
      playerId: 'idle-bronze',
      tierIndex: 1,
      groupId: 'gb',
      weeklyScore: 0,
      active: false,
      inactiveStreak: 3,
    },
    {
      playerId: 'idle-iron',
      tierIndex: 0,
      groupId: 'gi',
      weeklyScore: 0,
      active: false,
      inactiveStreak: 3,
    },
  ];
  const result = settleLeagueSeason({
    seasonId: 'idle',
    seasonOrdinal: 4,
    policy,
    lotterySeedHex: SEED,
    players,
    groups: [
      { groupId: 'gb', tierIndex: 1, playerIds: ['idle-bronze'] },
      { groupId: 'gi', tierIndex: 0, playerIds: ['idle-iron'] },
    ],
  });
  const bronze = result.nextMemberships.find((row) => row.playerId === 'idle-bronze')!;
  const iron = result.nextMemberships.find((row) => row.playerId === 'idle-iron')!;
  assert.equal(bronze.tierIndex, 0);
  assert.equal(iron.tierIndex, 0);
  assert.equal(result.movements.find((row) => row.playerId === 'idle-bronze')!.kind, 'inactivity_relegate');
});

test('no player occupies two memberships and no multi-step promotion', () => {
  const policy = eightPlayerPolicy();
  const ids = ['p1', 'p2', 'p3', 'p4', 'p5', 'p6', 'p7', 'p8'];
  const week1 = roster(ids, [80, 70, 60, 50, 40, 30, 20, 10]);
  const result = settleLeagueSeason({
    seasonId: 'w1',
    seasonOrdinal: 1,
    policy,
    lotterySeedHex: SEED,
    players: week1.players,
    groups: week1.groups,
  });
  const seen = new Set(result.nextMemberships.map((row) => row.playerId));
  assert.equal(seen.size, 8);
  for (const movement of result.movements) {
    assert.ok(Math.abs(movement.toTierIndex - movement.fromTierIndex) <= 1);
  }
});

test('N=0 settlement preserves empty population', () => {
  const policy = eightPlayerPolicy();
  const result = settleLeagueSeason({
    seasonId: 'empty',
    seasonOrdinal: 1,
    policy,
    lotterySeedHex: SEED,
    players: [],
    groups: [],
  });
  assert.equal(result.weeklyActivePopulation, 0);
  assert.deepEqual(result.nextMemberships, []);
});
