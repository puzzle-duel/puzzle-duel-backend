import assert from 'node:assert/strict';
import test from 'node:test';
import {
  domainSeed,
  generateChallengeV2Raw,
  V4_DIFFICULTIES,
} from '../../src/generator/gen001v2.mts';
import { generateChallengeV2WithOpportunity } from '../../src/generator/opportunity-engine.mts';
import { stateHashV4 } from '../../src/engine/core001v4/canonical.mts';
import { stateToJson } from '../../src/engine/core001v4/types.mts';

test('gen-001.v2 raw easy is deterministic and pins special count 5', () => {
  const a = generateChallengeV2Raw({ profile: 'easy', seed: 42 });
  const b = generateChallengeV2Raw({ profile: 'easy', seed: 42 });
  assert.equal(a.ok, true);
  assert.equal(b.ok, true);
  if (!a.ok || !b.ok) throw new Error('unreachable');
  assert.equal(a.specialIndices.length, 5);
  assert.deepEqual(a.specialIndices, b.specialIndices);
  assert.deepEqual(stateToJson(a.state), stateToJson(b.state));
  for (const idx of a.specialIndices) assert.ok(idx >= 3);
});

test('gen-001.v2 medium/hard special budgets 4/3', () => {
  const m = generateChallengeV2Raw({ profile: 'medium', seed: 7 });
  const h = generateChallengeV2Raw({ profile: 'hard', seed: 7 });
  assert.equal(m.ok, true);
  assert.equal(h.ok, true);
  if (!m.ok || !h.ok) throw new Error('unreachable');
  assert.equal(m.specialIndices.length, 4);
  assert.equal(h.specialIndices.length, 3);
  assert.equal(V4_DIFFICULTIES.easy.specials, 5);
});

test('domain seeds differ by domain', () => {
  assert.notEqual(domainSeed('board', 1), domainSeed('schedule', 1));
});

test('COE selection is deterministic with bounded budget', () => {
  const a = generateChallengeV2WithOpportunity({
    profile: 'easy',
    seed: 42,
    maxCandidates: 4,
    nodeBudget: 200,
  });
  const b = generateChallengeV2WithOpportunity({
    profile: 'easy',
    seed: 42,
    maxCandidates: 4,
    nodeBudget: 200,
  });
  assert.equal(a.ok, true);
  assert.equal(b.ok, true);
  if (!a.ok || !b.ok) throw new Error('unreachable');
  assert.equal(a.specialIndices.length, 5);
  assert.equal(stateHashV4(a.state), stateHashV4(b.state));
});
