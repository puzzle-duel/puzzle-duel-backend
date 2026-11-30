/**
 * PZD-56: practice badge sync must never accept arbitrary award keys.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  PRACTICE_BADGE_SYNC_MAX_COMPLETIONS,
  validatePracticeCompletionInput,
} from '../../../src/tournament/badges/badge-milestones.mts';
import { recordPracticeCompletionsAndEvaluate } from '../../../src/tournament/badges/badge-evaluators.mts';

describe('PZD-56 practice badge sync negative contracts', () => {
  it('accepts valid completion evidence fields only', () => {
    const parsed = validatePracticeCompletionInput({
      completionId: 'x',
      completedAtMs: Date.parse('2026-11-20T00:00:00.000Z'),
      utcDate: '2026-11-20',
      difficulty: 'easy',
      rulesVersion: 'core-001.v3',
      generatorVersion: 'gen-001.v1',
    });
    assert.equal(parsed.completionId, 'x');
    assert.equal(parsed.utcDate, '2026-11-20');
  });

  it('rejects invalid difficulty / versions / date mismatch', () => {
    assert.throws(
      () =>
        validatePracticeCompletionInput({
          completionId: 'x',
          completedAtMs: Date.parse('2026-11-20T12:00:00.000Z'),
          utcDate: '2026-11-20',
          difficulty: 'nightmare',
          rulesVersion: 'core-001.v3',
          generatorVersion: 'gen-001.v1',
        }),
      /MALFORMED_REQUEST/,
    );
    assert.throws(
      () =>
        validatePracticeCompletionInput({
          completionId: 'x',
          completedAtMs: Date.parse('2026-11-20T12:00:00.000Z'),
          utcDate: '2026-11-19',
          difficulty: 'easy',
          rulesVersion: 'core-001.v3',
          generatorVersion: 'gen-001.v1',
        }),
      /MALFORMED_REQUEST/,
    );
  });

  it('enforces batch size limit constant', () => {
    assert.equal(PRACTICE_BADGE_SYNC_MAX_COMPLETIONS, 40);
    const oversized = Array.from({ length: 41 }, (_, i) => ({
      completionId: `c-${i}`,
      completedAtMs: Date.parse('2026-11-20T12:00:00.000Z'),
      utcDate: '2026-11-20',
      difficulty: 'easy',
      rulesVersion: 'core-001.v3',
      generatorVersion: 'gen-001.v1',
    }));
    // Pool is unused before batch check — pass a stub that throws if queried.
    const stubPool = {
      query: async () => {
        throw new Error('SHOULD_NOT_QUERY');
      },
    };
    return assert.rejects(
      () =>
        recordPracticeCompletionsAndEvaluate(
          stubPool as never,
          'player',
          oversized,
        ),
      (err: Error) => err.message === 'BATCH_TOO_LARGE',
    );
  });
});
