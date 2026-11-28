import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  DEFAULT_BADGE_THRESHOLDS,
  practiceMasterOccurrences,
  resolvePrestige,
  validateThresholds,
} from '../../../src/tournament/badges/badge-catalogue.mts';
import {
  nonOverlappingSevenDayWindows,
  shiftUtcDate,
  utcWeekId,
  validatePracticeCompletionInput,
} from '../../../src/tournament/badges/badge-milestones.mts';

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

  it('practice master occurrence math', () => {
    assert.equal(practiceMasterOccurrences(9), 0);
    assert.equal(practiceMasterOccurrences(10), 1);
    assert.equal(practiceMasterOccurrences(20), 2);
  });

  it('unstoppable non-overlapping windows across interruptions', () => {
    const seven = Array.from({ length: 7 }, (_, i) =>
      shiftUtcDate('2026-11-01', i),
    );
    assert.equal(nonOverlappingSevenDayWindows(seven).length, 1);

    const fourteen = Array.from({ length: 14 }, (_, i) =>
      shiftUtcDate('2026-11-01', i),
    );
    assert.equal(nonOverlappingSevenDayWindows(fourteen).length, 2);

    const interrupted = [
      ...Array.from({ length: 7 }, (_, i) => shiftUtcDate('2026-11-01', i)),
      ...Array.from({ length: 7 }, (_, i) => shiftUtcDate('2026-11-09', i)),
    ];
    const windows = nonOverlappingSevenDayWindows(interrupted);
    assert.equal(windows.length, 2);
    assert.equal(windows[0]!.startUtcDate, '2026-11-01');
    assert.equal(windows[1]!.startUtcDate, '2026-11-09');
  });

  it('rejects mismatched practice completion utcDate vs completedAtMs', () => {
    assert.throws(
      () =>
        validatePracticeCompletionInput({
          completionId: 'c1',
          completedAtMs: Date.parse('2026-11-20T12:00:00.000Z'),
          utcDate: '2026-11-19',
          difficulty: 'easy',
          rulesVersion: 'core-001.v3',
          generatorVersion: 'gen-001.v1',
        }),
      /MALFORMED_REQUEST|INVALID_UTC_DATE/,
    );
  });

  it('computes utc week id', () => {
    assert.equal(utcWeekId('2026-11-23').includes('W'), true);
  });
});
