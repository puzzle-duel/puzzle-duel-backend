import assert from 'node:assert/strict';
import test from 'node:test';
import {
  CELESTIAL_PRACTICE_RULES,
  CELESTIAL_PRACTICE_GENERATOR,
  SHARED_PRACTICE_RULES,
  FINAL_PRACTICE_RULES,
  FINAL_PRACTICE_GENERATOR,
  SHARED_PRACTICE_GENERATOR,
  validatePracticeCompletionInput,
} from '../../../src/tournament/badges/badge-milestones.mts';

const now = Date.parse('2026-12-26T12:00:00Z');
const evidence = { completionId: 'practice-shared-42', completedAtMs: now, utcDate: '2026-12-26', difficulty: 'hard' };
const validate = (rulesVersion: string, generatorVersion: string) =>
  validatePracticeCompletionInput({ ...evidence, rulesVersion, generatorVersion }, { nowMs: now });

test('PZD-79 Practice accepts exact shared pair and preserves historical pairs', () => {
  assert.equal(validate(FINAL_PRACTICE_RULES, FINAL_PRACTICE_GENERATOR).rulesVersion, FINAL_PRACTICE_RULES);
  assert.equal(validate(SHARED_PRACTICE_RULES, SHARED_PRACTICE_GENERATOR).rulesVersion, SHARED_PRACTICE_RULES);
  assert.equal(validate(CELESTIAL_PRACTICE_RULES, CELESTIAL_PRACTICE_GENERATOR).rulesVersion, CELESTIAL_PRACTICE_RULES);
  assert.equal(validate('core-001.v3', 'gen-001.v1').generatorVersion, 'gen-001.v1');
});

test('PZD-79 Practice rejects cross-epoch and Wombo evidence pairs', () => {
  for (const [rules, generator] of [
    [SHARED_PRACTICE_RULES, CELESTIAL_PRACTICE_GENERATOR],
    [FINAL_PRACTICE_RULES, SHARED_PRACTICE_GENERATOR],
    [SHARED_PRACTICE_RULES, FINAL_PRACTICE_GENERATOR],
    [CELESTIAL_PRACTICE_RULES, SHARED_PRACTICE_GENERATOR],
    ['core-001.v3', SHARED_PRACTICE_GENERATOR],
    ['core-001.wombo.v3', 'gen-001.wombo.v3'],
    [SHARED_PRACTICE_RULES, 'gen-001.v1'],
  ] as const) {
    assert.throws(() => validate(rules, generator), /MALFORMED_REQUEST/);
  }
});
