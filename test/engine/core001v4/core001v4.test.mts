import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  applyMove,
  applyMoveV4,
  bombPiece,
  createV4GameState,
  findMatchesV4,
  grantBonus,
  lightningPiece,
  multiplierPiece,
  normalPiece,
  offerLive,
  parseState,
  parseV4GameState,
  replay,
  requestedBonusForWaves,
  stateToJson,
  v4Coord,
  v4Move,
  wildPiece,
  ValidationFailure,
  type V4MoveApplied,
  type V4Piece,
} from '../../../src/engine/core001v4/index.mts';

const here = dirname(fileURLToPath(import.meta.url));
const FIXTURES =
  process.env['PZD_V4_FIXTURES'] ??
  join(here, '../../../docs/contracts/gameplay/v4/fixtures');

function loadFixture(name: string): Record<string, unknown> {
  const parsed: unknown = JSON.parse(readFileSync(join(FIXTURES, name), 'utf8'));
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

function applyFixtureMove(name: string): V4MoveApplied {
  const fixture = loadFixture(name);
  const initial = asRecord(fixture['initialState'], `${name} initialState`);
  const moves = fixture['moves'];
  if (!Array.isArray(moves) || moves.length === 0) throw new Error(`${name} has no moves`);
  const move = asRecord(moves[0], `${name} move`);
  const offerIndex = move['offerIndex'];
  const row = move['row'];
  const col = move['col'];
  if (
    typeof offerIndex !== 'number' ||
    typeof row !== 'number' ||
    typeof col !== 'number'
  ) {
    throw new Error(`${name} move is malformed`);
  }
  const state = parseV4GameState(initial, { initial: true });
  const result = applyMoveV4(state, v4Move(offerIndex, row, col));
  assert.equal(result.kind, 'applied');
  if (result.kind !== 'applied') throw new Error('unreachable');
  return result;
}

function emptyRow(): (V4Piece | null)[] {
  return [null, null, null, null, null];
}

test('ENG-04 joker completes horizontal circle run for 300', () => {
  // Wild direction is left; the forward cell is occupied, so it stays on (1,3).
  const applied = applyFixtureMove('ENG-04-joker-single-horizontal.json');
  assert.deepEqual(applied.landing, { row: 1, column: 3 });
  assert.equal(applied.waves.length, 1);
  assert.equal(applied.finalState.score, 300);
  assert.equal(applied.waves[0]?.cleared.length, 3);
  assert.equal(applied.bonusGrantedThisMove, 0);
  assert.equal(applied.finalState.status, 'in_progress');
  assert.equal(applied.finalState.terminalReason, null);
  assert.equal(applied.finalState.bonusGranted, 0);
  assert.deepEqual(applied.waves[0]?.activations, []);
  assert.deepEqual(
    applied.waves[0]?.cleared.map((coord) => [coord.row, coord.column]),
    [
      [1, 1],
      [1, 2],
      [1, 3],
    ],
  );
});

test('ENG-04 style wild horizontal match scores 300 when forward is blocked', () => {
  const state = createV4GameState({
    boardSize: 5,
    baseMoveLimit: 25,
    bonusCap: 8,
    bonusGranted: 0,
    blocked: [v4Coord(0, 0), v4Coord(0, 3)],
    cells: [
      emptyRow(),
      [null, normalPiece('circle', 'down'), normalPiece('circle', 'down'), null, null],
      emptyRow(),
      emptyRow(),
      emptyRow(),
    ],
    offers: [
      offerLive(wildPiece('up')),
      offerLive(normalPiece('diamond', 'left')),
      offerLive(normalPiece('triangle', 'right')),
    ],
    futurePieces: [normalPiece('diamond', 'up')],
    turnsUsed: 0,
    score: 0,
    status: 'in_progress',
  });
  const result = applyMove(state, v4Move(0, 1, 3));
  assert.equal(result.kind, 'applied');
  if (result.kind !== 'applied') return;
  assert.deepEqual(result.landing, { row: 1, column: 3 });
  assert.equal(result.waves.length, 1);
  assert.equal(result.finalState.score, 300);
  assert.equal(result.bonusGrantedThisMove, 0);
  assert.deepEqual(result.waves[0]?.activations, []);
  assert.deepEqual(
    result.waves[0]?.cleared.map((coord) => [coord.row, coord.column]),
    [
      [1, 1],
      [1, 2],
      [1, 3],
    ],
  );
});

test('ENG-05 bomb match expands 3x3 and scores unique clears', () => {
  const applied = applyFixtureMove('ENG-05-bomb-center-3x3.json');
  assert.ok(applied.waves.length > 0);
  assert.equal(
    applied.waves[0]?.activations.some((activation) => activation.kind === 'bomb'),
    true,
  );
  assert.equal(applied.finalState.score, 800);
  assert.equal(applied.waves[0]?.cleared.length, 8);
  assert.equal(applied.waves.length, 1);
  assert.equal(applied.finalState.status, 'in_progress');
  assert.equal(applied.finalState.terminalReason, null);
  assert.equal(applied.finalState.bonusGranted, 0);
  assert.deepEqual(
    applied.waves[0]?.activations.map((activation) => ({
      waveIndex: 1,
      kind: activation.kind,
      row: activation.at.row,
      col: activation.at.column,
    })),
    [{ waveIndex: 1, kind: 'bomb', row: 1, col: 2 }],
  );
  assert.deepEqual(
    applied.waves[0]?.cleared.map((coord) => [coord.row, coord.column]),
    [
      [0, 1],
      [0, 3],
      [1, 1],
      [1, 2],
      [1, 3],
      [2, 1],
      [2, 2],
      [2, 3],
    ],
  );
});

test('lightning clears axis and stops at obstacle', () => {
  const state = createV4GameState({
    boardSize: 5,
    baseMoveLimit: 25,
    bonusCap: 8,
    bonusGranted: 0,
    blocked: [v4Coord(2, 2)],
    cells: [
      emptyRow(),
      [
        null,
        normalPiece('circle', 'down'),
        null,
        normalPiece('circle', 'down'),
        null,
      ],
      [
        null,
        normalPiece('diamond', 'left'),
        null,
        normalPiece('triangle', 'right'),
        null,
      ],
      emptyRow(),
      emptyRow(),
    ],
    offers: [
      offerLive(lightningPiece('circle', 'left', 'horizontal')),
      offerLive(normalPiece('diamond', 'up')),
      offerLive(normalPiece('triangle', 'up')),
    ],
    futurePieces: [],
    turnsUsed: 0,
    score: 0,
    status: 'in_progress',
  });
  const result = applyMoveV4(state, v4Move(0, 1, 2));
  assert.equal(result.kind, 'applied');
  if (result.kind !== 'applied') return;
  assert.equal(
    result.waves[0]?.activations.some((activation) => activation.kind === 'lightning'),
    true,
  );
  assert.deepEqual(result.finalState.blocked, [v4Coord(2, 2)]);
});

test('multiplier doubles wave score once (no stack)', () => {
  const state = createV4GameState({
    boardSize: 5,
    baseMoveLimit: 25,
    bonusCap: 8,
    bonusGranted: 0,
    blocked: [],
    cells: [
      emptyRow(),
      [
        null,
        normalPiece('circle', 'down'),
        null,
        multiplierPiece('circle', 'down'),
        null,
      ],
      emptyRow(),
      emptyRow(),
      emptyRow(),
    ],
    offers: [
      offerLive(normalPiece('circle', 'left')),
      offerLive(normalPiece('diamond', 'up')),
      offerLive(normalPiece('triangle', 'up')),
    ],
    futurePieces: [],
    turnsUsed: 0,
    score: 0,
    status: 'in_progress',
  });
  const result = applyMoveV4(state, v4Move(0, 1, 2));
  assert.equal(result.kind, 'applied');
  if (result.kind !== 'applied') return;
  assert.equal(result.waves[0]?.hasMultiplier, true);
  assert.equal(result.waves[0]?.cleared.length, 3);
  assert.equal(result.finalState.score, 600);
});

test('bonus grant table clamps to remaining cap', () => {
  assert.equal(requestedBonusForWaves(2), 0);
  assert.equal(requestedBonusForWaves(3), 1);
  assert.equal(requestedBonusForWaves(4), 2);
  assert.equal(requestedBonusForWaves(5), 3);
  assert.equal(grantBonus({ waveCount: 5, bonusCap: 8, bonusGranted: 7 }), 1);
  assert.equal(grantBonus({ waveCount: 5, bonusCap: 8, bonusGranted: 8 }), 0);
});

test('all-wild run does not match', () => {
  const cells: (V4Piece | null)[][] = Array.from({ length: 5 }, () =>
    Array.from({ length: 5 }, () => null),
  );
  const row = cells[0];
  if (row === undefined) throw new Error('missing row');
  row[0] = wildPiece('down');
  row[1] = wildPiece('down');
  row[2] = wildPiece('down');
  assert.deepEqual(findMatchesV4(cells), []);
});

test('two multipliers in one wave score x2 once', () => {
  const state = createV4GameState({
    boardSize: 5,
    baseMoveLimit: 25,
    bonusCap: 8,
    bonusGranted: 0,
    blocked: [],
    cells: [
      emptyRow(),
      [
        null,
        multiplierPiece('circle', 'down'),
        null,
        multiplierPiece('circle', 'down'),
        null,
      ],
      emptyRow(),
      emptyRow(),
      emptyRow(),
    ],
    offers: [
      offerLive(normalPiece('circle', 'left')),
      offerLive(normalPiece('diamond', 'up')),
      offerLive(normalPiece('triangle', 'up')),
    ],
    futurePieces: [],
    turnsUsed: 0,
    score: 0,
    status: 'in_progress',
  });
  const result = applyMove(state, v4Move(0, 1, 2));
  assert.equal(result.kind, 'applied');
  if (result.kind !== 'applied') return;
  assert.equal(result.waves.length, 1);
  assert.equal(result.waves[0]?.hasMultiplier, true);
  assert.equal(
    result.waves[0]?.activations.filter((activation) => activation.kind === 'multiplier').length,
    2,
  );
  assert.equal(result.waves[0]?.cleared.length, 3);
  assert.equal(result.finalState.score, 600);
});

test('lightning ray clears through empty cells and stops at an obstacle', () => {
  const state = createV4GameState({
    boardSize: 5,
    baseMoveLimit: 25,
    bonusCap: 8,
    bonusGranted: 0,
    blocked: [v4Coord(2, 3)],
    cells: [
      emptyRow(),
      [null, null, normalPiece('triangle', 'down'), null, null],
      [
        normalPiece('circle', 'down'),
        normalPiece('circle', 'down'),
        null,
        null,
        normalPiece('diamond', 'right'),
      ],
      emptyRow(),
      emptyRow(),
    ],
    offers: [
      offerLive(lightningPiece('circle', 'up', 'horizontal')),
      offerLive(normalPiece('diamond', 'up')),
      offerLive(normalPiece('triangle', 'up')),
    ],
    futurePieces: [],
    turnsUsed: 0,
    score: 0,
    status: 'in_progress',
  });
  const result = applyMove(state, v4Move(0, 2, 2));
  assert.equal(result.kind, 'applied');
  if (result.kind !== 'applied') return;
  assert.deepEqual(result.landing, { row: 2, column: 2 });
  assert.equal(result.waves.length, 1);
  assert.equal(result.waves[0]?.activations[0]?.kind, 'lightning');
  assert.deepEqual(
    result.waves[0]?.cleared.map((coord) => [coord.row, coord.column]),
    [
      [2, 0],
      [2, 1],
      [2, 2],
    ],
  );
  assert.equal(result.finalState.score, 300);
  assert.equal(result.finalState.cells[2]?.[4]?.kind, 'normal');
  assert.deepEqual(result.finalState.blocked, [v4Coord(2, 3)]);
});

test('bomb and lightning chain inside one wave', () => {
  const state = createV4GameState({
    boardSize: 5,
    baseMoveLimit: 25,
    bonusCap: 8,
    bonusGranted: 0,
    blocked: [],
    cells: [
      [
        bombPiece('diamond', 'right'),
        null,
        lightningPiece('circle', 'down', 'horizontal'),
        null,
        normalPiece('triangle', 'right'),
      ],
      [null, normalPiece('circle', 'down'), null, normalPiece('circle', 'down'), null],
      emptyRow(),
      emptyRow(),
      emptyRow(),
    ],
    offers: [
      offerLive(bombPiece('circle', 'up')),
      offerLive(normalPiece('diamond', 'left')),
      offerLive(normalPiece('triangle', 'right')),
    ],
    futurePieces: [normalPiece('diamond', 'down')],
    turnsUsed: 0,
    score: 0,
    status: 'in_progress',
  });
  const result = applyMove(state, v4Move(0, 1, 2));
  assert.equal(result.kind, 'applied');
  if (result.kind !== 'applied') return;
  assert.equal(result.waves.length, 1);
  assert.equal(result.finalState.score, 600);
  assert.deepEqual(
    result.waves[0]?.activations.map((activation) => ({
      kind: activation.kind,
      row: activation.at.row,
      col: activation.at.column,
    })),
    [
      { kind: 'bomb', row: 1, col: 2 },
      { kind: 'lightning', row: 0, col: 2 },
      { kind: 'bomb', row: 0, col: 0 },
    ],
  );
  assert.deepEqual(
    result.waves[0]?.cleared.map((coord) => [coord.row, coord.column]),
    [
      [0, 0],
      [0, 2],
      [0, 4],
      [1, 1],
      [1, 2],
      [1, 3],
    ],
  );
});

test('three real waves grant one bonus move', () => {
  const row0 = emptyRow();
  row0[0] = normalPiece('circle', 'left');
  row0[1] = normalPiece('circle', 'left');
  const row3 = emptyRow();
  row3[2] = normalPiece('triangle', 'down');
  row3[4] = normalPiece('diamond', 'down');
  const row4 = emptyRow();
  row4[0] = normalPiece('triangle', 'down');
  row4[1] = normalPiece('triangle', 'down');
  row4[2] = normalPiece('diamond', 'down');
  row4[3] = normalPiece('diamond', 'down');
  const state = createV4GameState({
    boardSize: 5,
    baseMoveLimit: 5,
    bonusCap: 8,
    bonusGranted: 0,
    blocked: [],
    cells: [row0, emptyRow(), emptyRow(), row3, row4],
    offers: [
      offerLive(normalPiece('circle', 'up')),
      offerLive(normalPiece('diamond', 'down')),
      offerLive(normalPiece('triangle', 'left')),
    ],
    futurePieces: [normalPiece('diamond', 'up')],
    turnsUsed: 0,
    score: 0,
    status: 'in_progress',
  });
  const result = applyMove(state, v4Move(0, 0, 2));
  assert.equal(result.kind, 'applied');
  if (result.kind !== 'applied') return;
  assert.equal(result.waves.length, 3);
  assert.equal(result.finalState.score, 1800);
  assert.equal(result.bonusGrantedThisMove, 1);
  assert.equal(result.finalState.bonusGranted, 1);
  assert.equal(result.finalState.baseMoveLimit + result.finalState.bonusGranted, 6);
  assert.equal(result.finalState.status, 'in_progress');
});

test('bonus cap zero ends on the base limit and keeps the reserve', () => {
  const row0 = emptyRow();
  row0[0] = normalPiece('circle', 'left');
  row0[1] = normalPiece('circle', 'left');
  const row3 = emptyRow();
  row3[2] = normalPiece('triangle', 'down');
  row3[4] = normalPiece('diamond', 'down');
  const row4 = emptyRow();
  row4[0] = normalPiece('triangle', 'down');
  row4[1] = normalPiece('triangle', 'down');
  row4[2] = normalPiece('diamond', 'down');
  row4[3] = normalPiece('diamond', 'down');
  const state = createV4GameState({
    boardSize: 5,
    baseMoveLimit: 1,
    bonusCap: 0,
    bonusGranted: 0,
    blocked: [],
    cells: [row0, emptyRow(), emptyRow(), row3, row4],
    offers: [
      offerLive(normalPiece('circle', 'up')),
      offerLive(normalPiece('diamond', 'down')),
      offerLive(normalPiece('triangle', 'left')),
    ],
    futurePieces: [normalPiece('diamond', 'up'), normalPiece('triangle', 'left')],
    turnsUsed: 0,
    score: 0,
    status: 'in_progress',
  });
  const result = applyMove(state, v4Move(0, 0, 2));
  assert.equal(result.kind, 'applied');
  if (result.kind !== 'applied') return;
  assert.equal(result.waves.length, 3);
  assert.equal(result.bonusGrantedThisMove, 0);
  assert.equal(result.finalState.bonusGranted, 0);
  assert.equal(result.finalState.status, 'ended');
  assert.equal(result.finalState.terminalReason, 'move_limit_reached');
  assert.equal(result.finalState.offers[0]?.kind, 'spent');
  assert.equal(result.finalState.futurePieces.length, 2);
});

test('invalid tap leaves the original state', () => {
  const state = createV4GameState({
    boardSize: 5,
    baseMoveLimit: 25,
    bonusCap: 8,
    bonusGranted: 0,
    blocked: [],
    cells: [
      [normalPiece('circle', 'down'), null, null, null, null],
      emptyRow(),
      emptyRow(),
      emptyRow(),
      emptyRow(),
    ],
    offers: [
      offerLive(normalPiece('diamond', 'right')),
      offerLive(normalPiece('triangle', 'up')),
      offerLive(normalPiece('circle', 'left')),
    ],
    futurePieces: [normalPiece('diamond', 'up')],
    turnsUsed: 0,
    score: 0,
    status: 'in_progress',
  });
  const before = JSON.stringify(stateToJson(state));
  const result = applyMove(state, v4Move(0, 0, 0));
  assert.equal(result.kind, 'rejected');
  if (result.kind !== 'rejected') return;
  assert.equal(result.code, 'occupiedTap');
  assert.equal(JSON.stringify(stateToJson(result.state)), before);
});

test('unknown piece kind fails closed', () => {
  const cells = Array.from({ length: 5 }, () => Array.from({ length: 5 }, () => null));
  cells[0]![0] = { kind: 'mega', direction: 'up' } as unknown as null;
  assert.throws(
    () =>
      parseState({
        rulesVersion: 'core-001.v4',
        boardSize: 5,
        baseMoveLimit: 25,
        bonusCap: 8,
        bonusGranted: 0,
        moveLimit: 25,
        blocked: [],
        cells,
        offers: [
          { kind: 'piece', piece: { kind: 'normal', shape: 'circle', direction: 'right' } },
          { kind: 'piece', piece: { kind: 'normal', shape: 'diamond', direction: 'down' } },
          { kind: 'piece', piece: { kind: 'normal', shape: 'triangle', direction: 'left' } },
        ],
        futurePieces: [],
        turnsUsed: 0,
        score: 0,
        status: 'in_progress',
        terminalReason: null,
      }),
    (error: unknown) => error instanceof ValidationFailure && error.codes.includes('malformedKind'),
  );
});

test('wild assignment prefers more non-wild cells, then circle', () => {
  const preferred: (V4Piece | null)[][] = Array.from({ length: 4 }, () =>
    Array.from({ length: 4 }, () => null),
  );
  preferred[0]![0] = wildPiece('down');
  preferred[0]![1] = wildPiece('down');
  preferred[0]![2] = wildPiece('down');
  preferred[0]![3] = normalPiece('circle', 'down');
  preferred[1]![0] = normalPiece('diamond', 'down');
  preferred[2]![0] = normalPiece('diamond', 'down');
  preferred[3]![0] = normalPiece('diamond', 'down');
  assert.deepEqual(
    findMatchesV4(preferred).map((coord) => [coord.row, coord.column]),
    [
      [0, 0],
      [0, 1],
      [0, 2],
      [0, 3],
      [1, 0],
      [2, 0],
      [3, 0],
    ],
  );

  const lex: (V4Piece | null)[][] = Array.from({ length: 3 }, () =>
    Array.from({ length: 3 }, () => null),
  );
  lex[0]![0] = normalPiece('circle', 'down');
  lex[0]![1] = normalPiece('circle', 'down');
  lex[0]![2] = wildPiece('down');
  lex[1]![2] = normalPiece('diamond', 'down');
  lex[2]![2] = normalPiece('diamond', 'down');
  assert.deepEqual(
    findMatchesV4(lex).map((coord) => [coord.row, coord.column]),
    [
      [0, 0],
      [0, 1],
      [0, 2],
    ],
  );
});

test('replay resolves ENG-05 to 800 and rejects a following move after a 1-move game', () => {
  const fixture = loadFixture('ENG-05-bomb-center-3x3.json');
  const played = replay({
    initialState: fixture['initialState'],
    moves: fixture['moves'] as readonly unknown[],
  });
  assert.equal(played.ok, true);
  if (!played.ok) return;
  assert.equal(played.finalState.score, 800);
  assert.equal(played.applied.length, 1);

  const ended = createV4GameState({
    boardSize: 2,
    baseMoveLimit: 1,
    bonusCap: 0,
    bonusGranted: 0,
    blocked: [],
    cells: [
      [null, null],
      [null, null],
    ],
    offers: [
      offerLive(normalPiece('circle', 'up')),
      offerLive(normalPiece('diamond', 'down')),
      offerLive(normalPiece('triangle', 'left')),
    ],
    futurePieces: [normalPiece('diamond', 'up')],
    turnsUsed: 0,
    score: 0,
    status: 'in_progress',
  });
  const again = replay({
    initialState: stateToJson(ended),
    moves: [
      { offerIndex: 0, row: 0, col: 0 },
      { offerIndex: 1, row: 0, col: 1 },
    ],
  });
  assert.equal(again.ok, false);
  if (again.ok) return;
  assert.equal(again.reason, 'post_terminal_move');
  assert.equal(again.moveIndex, 1);
});
