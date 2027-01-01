import assert from 'node:assert/strict';
import test from 'node:test';
import { parseGameState, stateToJson } from '../../../src/engine/core001v3/index.mts';
import { freezePiece } from '../../../src/engine/core001v3/types.mts';
import { ValidationFailure } from '../../../src/engine/core001v3/failure.mts';
import { emptyPlayableCount } from '../../../src/engine/core001v3/board.mts';

const stone = { shape: 'circle', direction: 'up' } as const;
function boardWith(piece: unknown) {
  const cells: unknown[][] = Array.from({ length: 5 }, () => Array(5).fill(null));
  cells[0]![0] = piece;
  return {
    rulesVersion: 'core-001.v3', boardSize: 5, moveLimit: 21,
    blocked: [], cells, offers: Array.from({ length: 3 }, () => ({ kind: 'piece', ...stone })),
    futurePieces: [], turnsUsed: 0, score: 0, status: 'in_progress', terminalReason: null,
  };
}

test('immutable piece values preserve canonical roundtrip and obstacle counts', () => {
  const state = parseGameState(boardWith(stone));
  assert.deepEqual(stateToJson(state), boardWith(stone));
  assert.equal(Object.isFrozen(freezePiece(stone)), true);
  assert.throws(() => Object.assign(freezePiece(stone), { direction: 'down' }), TypeError);
  assert.deepEqual(freezePiece(stone), stone);
  assert.equal(emptyPlayableCount(state.cells, []), 24);
  assert.equal(emptyPlayableCount(state.cells, [{ row: 1, column: 1 }]), 23);
});

test('closed piece schema rejects missing, inherited, malformed and extra own keys', () => {
  for (const [value, code] of [
    [{ shape: 'circle' }, 'missing_field'],
    [Object.create(stone), 'missing_field'],
    [{ shape: 'star', direction: 'up' }, 'malformed_shape'],
    [{ shape: 'circle', direction: 'diagonal' }, 'malformed_direction'],
    [{ ...stone, extra: true }, 'unexpected_property'],
    [JSON.parse('{"shape":"circle","direction":"up","__proto__":{}}'), 'unexpected_property'],
  ] as const) {
    assert.throws(
      () => parseGameState(boardWith(value)),
      (e) => e instanceof ValidationFailure && e.codes.includes(code),
    );
  }
});
