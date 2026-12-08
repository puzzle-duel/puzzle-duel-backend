import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { applyMoveV4, parseV4GameState, v4Move } from '../../../src/engine/core001v4/index.mts';

const here = dirname(fileURLToPath(import.meta.url));
const fixtures =
  process.env['PZD_V4_FIXTURES'] ??
  join(here, '../../../docs/contracts/gameplay/v4/fixtures');

function load(name: string): Record<string, unknown> {
  const parsed: unknown = JSON.parse(readFileSync(join(fixtures, name), 'utf8'));
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`fixture ${name} is not an object`);
  }
  return parsed as Record<string, unknown>;
}

function asRecord(value: unknown, label: string): Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(`${label} is not an object`);
  }
  return value as Record<string, unknown>;
}

test('ENG-04 joker horizontal → score 300', () => {
  const fixture = load('ENG-04-joker-single-horizontal.json');
  const state = parseV4GameState(asRecord(fixture['initialState'], 'initialState'), {
    initial: true,
  });
  const moves = fixture['moves'];
  if (!Array.isArray(moves)) throw new Error('moves');
  const move = asRecord(moves[0], 'move');
  const offerIndex = move['offerIndex'];
  const row = move['row'];
  const col = move['col'];
  if (typeof offerIndex !== 'number' || typeof row !== 'number' || typeof col !== 'number') {
    throw new Error('move fields');
  }
  const outcome = applyMoveV4(state, v4Move(offerIndex, row, col));
  assert.equal(outcome.kind, 'applied');
  if (outcome.kind !== 'applied') return;
  assert.equal(outcome.finalState.score, 300);
  assert.equal(outcome.waves.length, 1);
  assert.deepEqual(outcome.landing, { row: 1, column: 3 });
});

test('ENG-05 bomb 3x3 → score 800', () => {
  const fixture = load('ENG-05-bomb-center-3x3.json');
  const state = parseV4GameState(asRecord(fixture['initialState'], 'initialState'), {
    initial: true,
  });
  const moves = fixture['moves'];
  if (!Array.isArray(moves)) throw new Error('moves');
  const move = asRecord(moves[0], 'move');
  const offerIndex = move['offerIndex'];
  const row = move['row'];
  const col = move['col'];
  if (typeof offerIndex !== 'number' || typeof row !== 'number' || typeof col !== 'number') {
    throw new Error('move fields');
  }
  const outcome = applyMoveV4(state, v4Move(offerIndex, row, col));
  assert.equal(outcome.kind, 'applied');
  if (outcome.kind !== 'applied') return;
  assert.equal(outcome.finalState.score, 800);
  assert.equal(outcome.waves[0]?.cleared.length, 8);
});
