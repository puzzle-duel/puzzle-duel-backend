import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  DEFAULT_BADGE_THRESHOLDS,
  practiceMasterOccurrences,
  resolvePrestige,
  validateThresholds,
} from '../../../src/tournament/badges/badge-catalogue.mts';
import {
  officialWeekUtcDates,
  totalCompleteSevenDayWindows,
  shiftUtcDate,
  unstoppableOccurrenceEvidenceKey,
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

  it('unstoppable total windows stable under late history', () => {
    const days2to8 = Array.from({ length: 7 }, (_, i) =>
      shiftUtcDate('2026-11-02', i),
    );
    assert.equal(totalCompleteSevenDayWindows(days2to8), 1);
    assert.equal(
      totalCompleteSevenDayWindows([...days2to8, '2026-11-01']),
      1,
    );

    const fourteen = Array.from({ length: 14 }, (_, i) =>
      shiftUtcDate('2026-11-01', i),
    );
    assert.equal(totalCompleteSevenDayWindows(fourteen), 2);

    const interrupted = [
      ...Array.from({ length: 7 }, (_, i) => shiftUtcDate('2026-11-01', i)),
      ...Array.from({ length: 7 }, (_, i) => shiftUtcDate('2026-11-09', i)),
    ];
    assert.equal(totalCompleteSevenDayWindows(interrupted), 2);
    assert.equal(
      totalCompleteSevenDayWindows([...interrupted, '2026-11-08']),
      2,
    );
    assert.equal(
      unstoppableOccurrenceEvidenceKey(1),
      'unstoppable:occurrence:1',
    );
  });

  it('rejects unsupported versions and future timestamps', () => {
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
      /MALFORMED_REQUEST/,
    );
    assert.throws(
      () =>
        validatePracticeCompletionInput({
          completionId: 'c1',
          completedAtMs: Date.parse('2026-11-20T12:00:00.000Z'),
          utcDate: '2026-11-20',
          difficulty: 'easy',
          rulesVersion: 'core-999.v9',
          generatorVersion: 'gen-001.v1',
        }),
      /MALFORMED_REQUEST/,
    );
    const now = Date.parse('2026-11-28T12:00:00.000Z');
    assert.throws(
      () =>
        validatePracticeCompletionInput(
          {
            completionId: 'c1',
            completedAtMs: now + 3 * 24 * 60 * 60 * 1000,
            utcDate: '2026-12-01',
            difficulty: 'easy',
            rulesVersion: 'core-001.v3',
            generatorVersion: 'gen-001.v1',
          },
          { nowMs: now },
        ),
      /MALFORMED_REQUEST/,
    );
  });

  it('official week calendar is Mon..Sun', () => {
    const week = officialWeekUtcDates('2026-11-18');
    assert.equal(week.length, 7);
    assert.equal(week[0], '2026-11-16');
    assert.equal(week[6], '2026-11-22');
  });
});
