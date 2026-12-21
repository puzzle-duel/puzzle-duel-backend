import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  assignBalancedGroups,
  balancedGroupCountFromTargets,
  countByTier,
  settleLeagueSeason,
  type LeaguePlayerSnapshot,
} from '../../../src/tournament/league/adaptive-league-engine.mts';
import {
  buildPinnedPolicy,
  computeTierTargets,
  recommendPolicy,
  type PinnedLeaguePolicy,
} from '../../../src/tournament/league/league-policy.mts';

const SEED = '22'.repeat(32);

function policyFor(n: number): PinnedLeaguePolicy {
  const rec = recommendPolicy(n);
  return buildPinnedPolicy({
    openMainLeagues: rec.recommended.openMainLeagues,
    subdivisionCount: rec.recommended.subdivisionCount,
    nothingnessOpen: rec.recommended.nothingnessOpen,
    weeklyActivePopulationForQuota: n,
  });
}

function seedIronRoster(n: number, policy: PinnedLeaguePolicy, seasonId: string) {
  const memberships = Array.from({ length: n }, (_, i) => ({
    playerId: `p${String(i).padStart(7, '0')}`,
    tierIndex: 0,
    inactiveStreak: 0,
  }));
  const groups = assignBalancedGroups({ policy, memberships, seasonId });
  const groupByPlayer = new Map<string, string>();
  for (const group of groups) {
    for (const playerId of group.playerIds) groupByPlayer.set(playerId, group.groupId);
  }
  const players: LeaguePlayerSnapshot[] = memberships.map((row, index) => ({
    playerId: row.playerId,
    tierIndex: 0,
    groupId: groupByPlayer.get(row.playerId)!,
    weeklyScore: 1000 - (index % 97),
    active: true,
    inactiveStreak: 0,
  }));
  return { memberships, groups, players };
}

function runSeasons(n: number, seasons: number) {
  const policy = policyFor(Math.max(n, 0));
  if (n === 0) {
    const result = settleLeagueSeason({
      seasonId: 'z0',
      seasonOrdinal: 1,
      policy: policyFor(0),
      lotterySeedHex: SEED,
      players: [],
      groups: [],
    });
    return { policy: policyFor(0), last: result, populations: [[]] as number[][] };
  }
  let roster = seedIronRoster(n, policy, 's0');
  const populations: number[][] = [];
  let last = settleLeagueSeason({
    seasonId: 's0',
    seasonOrdinal: 0,
    policy,
    lotterySeedHex: SEED,
    players: roster.players,
    groups: roster.groups,
  });
  populations.push(countByTier(last.nextMemberships, policy.tiers.length));
  for (let season = 1; season < seasons; season++) {
    const groups = assignBalancedGroups({
      policy,
      memberships: last.nextMemberships,
      seasonId: `s${season}`,
    });
    const groupByPlayer = new Map<string, string>();
    for (const group of groups) {
      for (const playerId of group.playerIds) groupByPlayer.set(playerId, group.groupId);
    }
    const players: LeaguePlayerSnapshot[] = last.nextMemberships.map((row, index) => ({
      playerId: row.playerId,
      tierIndex: row.tierIndex,
      groupId: groupByPlayer.get(row.playerId)!,
      weeklyScore: 500 + ((index * 17 + season * 13) % 200),
      active: true,
      inactiveStreak: row.inactiveStreak,
    }));
    last = settleLeagueSeason({
      seasonId: `s${season}`,
      seasonOrdinal: season,
      policy,
      lotterySeedHex: SEED,
      players,
      groups,
    });
    populations.push(countByTier(last.nextMemberships, policy.tiers.length));
    assert.equal(last.nextMemberships.length, n);
    const ids = new Set(last.nextMemberships.map((row) => row.playerId));
    assert.equal(ids.size, n);
    for (const movement of last.movements) {
      assert.ok(Math.abs(movement.toTierIndex - movement.fromTierIndex) <= 1);
    }
    for (const group of groups) {
      assert.ok(group.playerIds.length <= policy.tiers[group.tierIndex]!.groupCapacity);
    }
  }
  return { policy, last, populations };
}

for (const n of [0, 1, 2, 3, 7, 8, 80, 100, 250, 800, 1000]) {
  test(`multi-season conservation N=${n}`, () => {
    const seasons = n <= 8 ? 6 : 4;
    const { last, populations } = runSeasons(n, seasons);
    if (n === 0) {
      assert.equal(last.weeklyActivePopulation, 0);
      return;
    }
    const total = populations[populations.length - 1]!.reduce((sum, value) => sum + value, 0);
    assert.equal(total, n);
  });
}

test('1K recommended policy opens through Diamond and 80 balanced groups at target', () => {
  const policy = policyFor(1000);
  assert.equal(policy.openMainLeagues.at(-1), 'diamond');
  const targets = computeTierTargets(policy, 1000);
  assert.deepEqual(targets, [263, 220, 187, 143, 110, 77]);
  assert.equal(balancedGroupCountFromTargets(policy, targets), 80);
});

test('10K recommended policy opens through Mythic and 816 balanced groups at target', () => {
  const policy = policyFor(10000);
  assert.equal(policy.openMainLeagues.at(-1), 'mythic');
  const targets = computeTierTargets(policy, 10000);
  assert.equal(balancedGroupCountFromTargets(policy, targets), 816);
});

test('80K opens Infinity without Hiçlik; 800K opens 21 tiers and Hiçlik 80', () => {
  const p80 = policyFor(80_000);
  assert.equal(p80.openMainLeagues.at(-1), 'infinity');
  assert.equal(p80.nothingnessOpen, false);
  const t80 = computeTierTargets(p80, 80_000);
  assert.equal(t80[t80.length - 1], 400);

  const p800 = policyFor(800_000);
  assert.equal(p800.tiers.length, 21);
  assert.equal(p800.nothingnessOpen, true);
  const t800 = computeTierTargets(p800, 800_000);
  assert.equal(t800[t800.length - 1], 80);
});

test('1M and 8M balanced target geometry is modeled, not live census', () => {
  const p1 = policyFor(1_000_000);
  const t1 = computeTierTargets(p1, 1_000_000);
  assert.equal(p1.tiers.length, 21);
  assert.equal(t1[t1.length - 1], 100);
  assert.equal(balancedGroupCountFromTargets(p1, t1), 82089);

  const p8 = policyFor(8_000_000);
  const t8 = computeTierTargets(p8, 8_000_000);
  assert.equal(p8.tiers.length, 41);
  assert.equal(t8[t8.length - 1], 800);
});
