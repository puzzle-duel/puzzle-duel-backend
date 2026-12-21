import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  buildPinnedPolicy,
  computeTierTargets,
  hamiltonAllocate,
  nothingnessQuotaForPopulation,
  recommendPolicy,
} from '../../../src/tournament/league/league-policy.mts';

test('Hamilton 1K six-league targets match Jira fixture', () => {
  const policy = buildPinnedPolicy({
    openMainLeagues: ['iron', 'bronze', 'silver', 'gold', 'platinum', 'diamond'],
    subdivisionCount: 1,
    nothingnessOpen: false,
    weeklyActivePopulationForQuota: 1000,
  });
  assert.deepEqual(computeTierTargets(policy, 1000), [263, 220, 187, 143, 110, 77]);
});

test('Hamilton 10K eight-league targets match Jira fixture', () => {
  const policy = buildPinnedPolicy({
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
    weeklyActivePopulationForQuota: 10000,
  });
  assert.deepEqual(computeTierTargets(policy, 10000), [2449, 2041, 1735, 1327, 1020, 714, 459, 255]);
});

test('three-league small population uses 40/40/20 not normalized 24/20/17', () => {
  const policy = buildPinnedPolicy({
    openMainLeagues: ['iron', 'bronze', 'silver'],
    subdivisionCount: 1,
    nothingnessOpen: false,
    weeklyActivePopulationForQuota: 8,
  });
  assert.deepEqual(computeTierTargets(policy, 8), [3, 3, 2]);
});

test('80K keeps Hiçlik closed and Infinity 400', () => {
  const rec = recommendPolicy(80000);
  assert.equal(rec.recommended.nothingnessOpen, false);
  assert.equal(rec.autoApply, false);
  const policy = buildPinnedPolicy({
    openMainLeagues: rec.recommended.openMainLeagues,
    subdivisionCount: rec.recommended.subdivisionCount,
    nothingnessOpen: false,
    weeklyActivePopulationForQuota: 80000,
  });
  const targets = computeTierTargets(policy, 80000);
  assert.equal(targets[targets.length - 1], 400);
  assert.equal(targets.reduce((sum, value) => sum + value, 0), 80000);
});

test('1M Hiçlik quota 100 is taken from Infinity share', () => {
  assert.equal(nothingnessQuotaForPopulation(1_000_000), 100);
  const policy = buildPinnedPolicy({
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
      'infinity',
    ],
    subdivisionCount: 2,
    nothingnessOpen: true,
    weeklyActivePopulationForQuota: 1_000_000,
  });
  const targets = computeTierTargets(policy, 1_000_000);
  assert.equal(policy.tiers.length, 21);
  assert.equal(targets[targets.length - 1], 100);
  assert.equal(targets.reduce((sum, value) => sum + value, 0), 1_000_000);
});

test('8M Hiçlik quota 800 and 41 tiers', () => {
  assert.equal(nothingnessQuotaForPopulation(8_000_000), 800);
  const rec = recommendPolicy(8_000_000);
  const policy = buildPinnedPolicy({
    openMainLeagues: rec.recommended.openMainLeagues,
    subdivisionCount: rec.recommended.subdivisionCount,
    nothingnessOpen: true,
    weeklyActivePopulationForQuota: 8_000_000,
  });
  const targets = computeTierTargets(policy, 8_000_000);
  assert.equal(policy.tiers.length, 41);
  assert.equal(targets[targets.length - 1], 800);
  const infinity = targets.slice(36, 40).reduce((sum, value) => sum + value, 0);
  assert.equal(infinity, 39200);
});

test('unlock recommendation never auto-applies and stays at Iron below 8', () => {
  const rec = recommendPolicy(7);
  assert.deepEqual(rec.recommended.openMainLeagues, ['iron']);
  assert.equal(rec.autoApply, false);
});

test('Hamilton remainders are deterministic', () => {
  assert.deepEqual(hamiltonAllocate([1, 1, 1], 5), [2, 2, 1]);
});
