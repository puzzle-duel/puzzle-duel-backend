import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  DEFAULT_BADGE_THRESHOLDS,
  practiceMasterOccurrences,
  resolvePrestige,
  unstoppableOccurrencesFromStreakDays,
  validateThresholds,
} from '../../../src/tournament/badges/badge-catalogue.mts';
import {
  consecutiveStreakEndingAt,
  shiftUtcDate,
  utcWeekId,
} from '../../../src/tournament/badges/badge-evaluators.mts';

describe('PZD-56 badge catalogue', () => {
  it('validates default thresholds', () => {
    for (const thresholds of Object.values(DEFAULT_BADGE_THRESHOLDS)) {
      assert.equal(validateThresholds(thresholds), true);
    }
  });

  it('resolves prestige boundaries and beyond-mythic', () => {
    const t = DEFAULT_BADGE_THRESHOLDS.on_time;
    assert.equal(resolvePrestige(t, 0).isLocked, true);
    assert.equal(resolvePrestige(t, 1).prestige, 'bronze');
    assert.equal(resolvePrestige(t, 10).prestige, 'silver');
    assert.equal(resolvePrestige(t, 1000).prestige, 'mythic');
    assert.equal(resolvePrestige(t, 1500).prestige, 'mythic');
    assert.equal(resolvePrestige(t, 1500).isMaxPrestige, true);
  });

  it('practice master and unstoppable occurrence math', () => {
    assert.equal(practiceMasterOccurrences(9), 0);
    assert.equal(practiceMasterOccurrences(10), 1);
    assert.equal(practiceMasterOccurrences(20), 2);
    assert.equal(unstoppableOccurrencesFromStreakDays(7), 1);
    assert.equal(unstoppableOccurrencesFromStreakDays(14), 2);
  });

  it('streak resets on missed day without clearing prior awards math', () => {
    const active = new Set(['2026-11-20', '2026-11-21', '2026-11-22']);
    assert.equal(consecutiveStreakEndingAt(active, '2026-11-22'), 3);
    assert.equal(consecutiveStreakEndingAt(active, '2026-11-24'), 0);
    assert.equal(shiftUtcDate('2026-11-22', 1), '2026-11-23');
  });

  it('computes utc week id', () => {
    // 2026-11-23 is Monday
    assert.equal(utcWeekId('2026-11-23').includes('W'), true);
  });
});
