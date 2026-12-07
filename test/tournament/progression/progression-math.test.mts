import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import {
  PROGRESSION_RULE_VERSION,
  XP_PER_OFFICIAL_SERIES,
  frameTierForLevel,
  levelCost,
  levelForXp,
  levelLabel,
  snapshotForXp,
  thresholdXp,
} from '../../../src/tournament/progression/progression-math.mts';

const FIXTURES: ReadonlyArray<readonly [level: number, xp: number]> = [
  [1, 0],
  [2, 100],
  [3, 202],
  [50, 7252],
  [51, 7450],
  [52, 7650],
  [100, 17250],
  [250, 47250],
  [500, 97250],
  [1000, 197250],
  [1001, 197450],
];

describe('progression-001.v1 exact thresholds', () => {
  test('thresholdXp matches owner fixtures', () => {
    for (const [level, xp] of FIXTURES) {
      assert.equal(thresholdXp(level), xp, `T(${level})`);
    }
  });

  test('levelForXp at threshold-1 / exact / +1', () => {
    for (const [level, t] of FIXTURES) {
      if (t === 0) {
        assert.equal(levelForXp(0), 1);
        assert.equal(levelForXp(1), 1);
        continue;
      }
      assert.equal(levelForXp(t - 1), level - 1, `T(${level})-1`);
      assert.equal(levelForXp(t), level, `T(${level})`);
      assert.equal(levelForXp(t + 1), level, `T(${level})+1`);
    }
  });

  test('C(L) equals T(L+1)-T(L) and caps at 200', () => {
    for (let level = 1; level <= 60; level += 1) {
      const cost = levelCost(level);
      const ramp = 100 + 2 * (level - 1);
      const expected = ramp < 200 ? ramp : 200;
      assert.equal(cost, expected, `C(${level})`);
      assert.equal(thresholdXp(level + 1) - thresholdXp(level), cost);
    }
    assert.equal(levelCost(51), 200);
    assert.equal(levelCost(1000), 200);
  });
});

describe('uncapped accumulation', () => {
  test('levels continue past 100 and 1000 without terminal UI state', () => {
    for (const level of [100, 1000, 1001, 5000, 100_000]) {
      const snap = snapshotForXp(thresholdXp(level));
      assert.equal(snap.level, level);
      assert.equal(snap.xpToNextLevel, snap.levelCost);
      assert.ok(snap.nextThresholdXp > snap.thresholdXp);
    }
  });

  test('rejects unsafe or negative XP', () => {
    assert.throws(() => levelForXp(-1));
    assert.throws(() => levelForXp(Number.MAX_SAFE_INTEGER + 1));
    assert.throws(() => levelForXp(1.5));
  });
});

describe('profile frame tiers', () => {
  test('approved thresholds including infinity retention', () => {
    assert.equal(frameTierForLevel(1), 'neutral');
    assert.equal(frameTierForLevel(4), 'neutral');
    assert.equal(frameTierForLevel(5), 'bronze');
    assert.equal(frameTierForLevel(10), 'silver');
    assert.equal(frameTierForLevel(20), 'gold');
    assert.equal(frameTierForLevel(35), 'platinum');
    assert.equal(frameTierForLevel(50), 'diamond');
    assert.equal(frameTierForLevel(100), 'legendary');
    assert.equal(frameTierForLevel(250), 'mythic');
    assert.equal(frameTierForLevel(500), 'immortal');
    assert.equal(frameTierForLevel(1000), 'infinity');
    assert.equal(frameTierForLevel(2500), 'infinity');
  });
});

describe('rule metadata', () => {
  test('version and series award', () => {
    assert.equal(PROGRESSION_RULE_VERSION, 'progression-001.v1');
    assert.equal(XP_PER_OFFICIAL_SERIES, 100);
  });

  test('multi-digit level labels stay plain decimals', () => {
    assert.equal(levelLabel(9999), '9999');
    assert.equal(levelLabel(10000), '10000');
  });
});
