/**
 * PZD-53 personal-record unit tests (no live staging DB).
 * PostgreSQL integration tests live in player-personal-records-pg.test.mts.
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  difficultyForSubgameOrdinal,
  isFatalPersonalBestProjectionError,
  isIsolatablePersonalBestProjectionError,
  parsePracticeSyncBody,
  isSupportedPracticeRecordIdentity,
  practiceRecordIdentityPolicy,
  LEGACY_PRACTICE_RECORD_POLICY,
  PRACTICE_DYNAMIC_FUN_GENERATOR_V1,
  PRACTICE_PROVENANCE,
} from '../../../src/tournament/results/player-personal-records.mts';

test('ordinal maps to difficulty categories', () => {
  assert.equal(difficultyForSubgameOrdinal(1), 'easy');
  assert.equal(difficultyForSubgameOrdinal(2), 'easy');
  assert.equal(difficultyForSubgameOrdinal(3), 'easy');
  assert.equal(difficultyForSubgameOrdinal(4), 'medium');
  assert.equal(difficultyForSubgameOrdinal(5), 'medium');
  assert.equal(difficultyForSubgameOrdinal(6), 'hard');
  assert.equal(difficultyForSubgameOrdinal(0), null);
  assert.equal(difficultyForSubgameOrdinal(7), null);
});

test('practice sync accepts a bounded valid batch', () => {
  const parsed = parsePracticeSyncBody({
    records: [
      {
        difficulty: 'easy',
        score: 24500,
        rulesVersion: 'core-001.v2',
        generatorVersion: 'gen-001.v1',
        achievedAt: '2026-11-27T10:00:00.000Z',
        completionId: 'practice-1',
        localRevision: 1,
      },
    ],
  });
  assert.ok(parsed);
  assert.equal(parsed!.length, 1);
  assert.equal(parsed![0]!.score, 24500);
  assert.equal(parsed![0]!.difficulty, 'easy');
});

test('practice sync rejects tournament provenance or series fields', () => {
  assert.equal(
    parsePracticeSyncBody({
      records: [{
        difficulty: 'easy',
        score: 100,
        rulesVersion: 'core-001.v2',
        generatorVersion: 'gen-001.v1',
        achievedAt: '2026-11-27T10:00:00.000Z',
        completionId: 'x',
        localRevision: 1,
        source: 'tournament',
      }],
    }),
    null,
  );
  assert.equal(
    parsePracticeSyncBody({
      records: [{
        difficulty: 'easy',
        score: 100,
        rulesVersion: 'core-001.v2',
        generatorVersion: 'gen-001.v1',
        achievedAt: '2026-11-27T10:00:00.000Z',
        completionId: 'x',
        localRevision: 1,
        provenance: 'tournament_f2b_verified_subgame',
      }],
    }),
    null,
  );
  assert.equal(
    parsePracticeSyncBody({
      records: [{
        difficulty: 'easy',
        score: 100,
        rulesVersion: 'core-001.v2',
        generatorVersion: 'gen-001.v1',
        achievedAt: '2026-11-27T10:00:00.000Z',
        completionId: 'x',
        localRevision: 1,
        seriesId: '00000000-0000-0000-0000-000000000001',
      }],
    }),
    null,
  );
});

test('practice sync rejects invalid score, difficulty, and unsupported versions', () => {
  const base = {
    difficulty: 'easy',
    score: 100,
    rulesVersion: 'core-001.v2',
    generatorVersion: 'gen-001.v1',
    achievedAt: '2026-11-27T10:00:00.000Z',
    completionId: 'x',
    localRevision: 1,
  };
  assert.equal(parsePracticeSyncBody({ records: [{ ...base, score: -1 }] }), null);
  assert.equal(parsePracticeSyncBody({ records: [{ ...base, difficulty: 'EASY' }] }), null);
  assert.equal(parsePracticeSyncBody({ records: [{ ...base, rulesVersion: 'CORE 999' }] }), null);
  assert.equal(parsePracticeSyncBody({ records: [{ ...base, rulesVersion: '' }] }), null);
  assert.equal(parsePracticeSyncBody({ records: [{ ...base, generatorVersion: '' }] }), null);
  assert.equal(parsePracticeSyncBody({ records: [{ ...base, generatorVersion: 'g'.repeat(65) }] }), null);
  assert.equal(parsePracticeSyncBody({ records: [{ ...base, generatorVersion: 'gen/../x' }] }), null);
  assert.equal(parsePracticeSyncBody({ records: [] }), null);
  assert.equal(parsePracticeSyncBody({ records: Array.from({ length: 17 }, (_, i) => ({
    ...base,
    difficulty: 'easy',
    completionId: `c-${i}`,
    localRevision: i + 1,
  })) }), null);
});

test('practice sync rejects duplicate difficulty keys in one batch', () => {
  const row = {
    difficulty: 'easy',
    score: 100,
    rulesVersion: 'core-001.v2',
    generatorVersion: 'gen-001.v1',
    achievedAt: '2026-11-27T10:00:00.000Z',
    completionId: 'a',
    localRevision: 1,
    provenance: PRACTICE_PROVENANCE,
  };
  assert.equal(
    parsePracticeSyncBody({
      records: [row, { ...row, completionId: 'b', localRevision: 2, score: 200 }],
    }),
    null,
  );
});

test('practice sync allows explicit practice provenance', () => {
  const parsed = parsePracticeSyncBody({
    records: [{
      difficulty: 'medium',
      score: 0,
      rulesVersion: 'core-001.v2',
      generatorVersion: 'gen-001.v1',
      achievedAtMs: 1_732_000_000_000,
      completionId: 'practice-zero',
      localRevision: 2,
      provenance: PRACTICE_PROVENANCE,
      source: 'practice',
    }],
  });
  assert.ok(parsed);
  assert.equal(parsed![0]!.score, 0);
});

test('projection error classification isolates check violations but not connection failures', () => {
  assert.equal(
    isIsolatablePersonalBestProjectionError({ code: '23514' }),
    true,
  );
  assert.equal(
    isIsolatablePersonalBestProjectionError({ code: '42P01' }),
    true,
  );
  assert.equal(
    isFatalPersonalBestProjectionError({ code: '08006' }),
    true,
  );
  assert.equal(
    isIsolatablePersonalBestProjectionError({ code: '08006' }),
    false,
  );
  assert.equal(
    isFatalPersonalBestProjectionError(new Error('Connection terminated unexpectedly')),
    true,
  );
});

test('PZD-64 practice identity policy: Dynamic Fun is staging-only and never production', () => {
  assert.equal(practiceRecordIdentityPolicy({ PZD_RUNTIME_PROFILE: 'staging' }).dynamicFunPractice, true);
  assert.equal(
    practiceRecordIdentityPolicy({ PZD_RUNTIME_PROFILE: 'staging', NODE_ENV: 'production' }).dynamicFunPractice,
    false,
  );
  assert.equal(
    practiceRecordIdentityPolicy({ PZD_RUNTIME_PROFILE: 'staging', NODE_ENV: 'prod' }).dynamicFunPractice,
    false,
  );
  assert.equal(practiceRecordIdentityPolicy({ PZD_RUNTIME_PROFILE: 'production' }).dynamicFunPractice, false);
  assert.equal(practiceRecordIdentityPolicy({}).dynamicFunPractice, false);
});

test('PZD-64 practice identity allowlist is closed and rules-bound', () => {
  const staging = practiceRecordIdentityPolicy({ PZD_RUNTIME_PROFILE: 'staging' });
  for (const rules of ['core-001.v1', 'core-001.v2', 'core-001.v3']) {
    assert.equal(isSupportedPracticeRecordIdentity(rules, 'gen-001.v1', LEGACY_PRACTICE_RECORD_POLICY), true);
    assert.equal(isSupportedPracticeRecordIdentity(rules, 'gen-001.v1', staging), true);
  }
  assert.equal(isSupportedPracticeRecordIdentity('core-001.v2', PRACTICE_DYNAMIC_FUN_GENERATOR_V1, staging), true);
  assert.equal(
    isSupportedPracticeRecordIdentity('core-001.v2', PRACTICE_DYNAMIC_FUN_GENERATOR_V1, LEGACY_PRACTICE_RECORD_POLICY),
    false,
  );
  // Rules/generator pairing is fixed; tournament and other Practice candidates are never accepted.
  for (const [rules, generator] of [
    ['core-001.v3', PRACTICE_DYNAMIC_FUN_GENERATOR_V1],
    ['core-001.v3.dynamic-fun.v1', PRACTICE_DYNAMIC_FUN_GENERATOR_V1],
    ['core-001.v3.dynamic-fun.v1', 'gen-001.tournament.dynamic-fun.v1'],
    ['core-001.v2', 'gen-001.tournament.dynamic-fun.v1'],
    ['core-001.v2', 'gen-001.practice-combo.v1'],
    ['core-001.v2', 'gen-001.practice-combo.adaptive.v1'],
    ['core-001.v2', 'gen-001.practice-combo.adaptive-dense.v1'],
    ['core-001.v4', 'gen-001.v1'],
    ['core-999', 'gen-001.v1'],
  ] as const) {
    assert.equal(isSupportedPracticeRecordIdentity(rules, generator, staging), false, `${rules}|${generator}`);
  }
});

test('PZD-64 parse keeps legacy and Dynamic Fun of one difficulty as distinct identities', () => {
  const base = {
    difficulty: 'easy',
    score: 100,
    rulesVersion: 'core-001.v2',
    achievedAt: '2026-12-10T10:00:00.000Z',
    completionId: 'x',
  };
  const parsed = parsePracticeSyncBody({
    records: [
      { ...base, generatorVersion: 'gen-001.v1', localRevision: 1 },
      { ...base, generatorVersion: PRACTICE_DYNAMIC_FUN_GENERATOR_V1, localRevision: 2, score: 1400 },
    ],
  });
  assert.ok(parsed);
  assert.equal(parsed!.length, 2);
});
