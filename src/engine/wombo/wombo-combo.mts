/**
 * Wombo Combo CORE-001.v2 engine on the shared celestial Practice envelope.
 * Placement, match, shift, spawn queue and Dynamic Fun refill reuse accepted helpers.
 */
import {
  blockedKey,
  blockedKeys,
  copyCells,
  directionDelta,
  emptyPlayableCount,
  hasOrthogonalRun,
  inBounds,
  occupiedCount,
} from '../core001v3/board.mts';
import { applyShift, clearMatches } from '../core001v3/match_shift.mts';
import { freezeState, type GameState, type OfferSlot } from '../core001v3/index.mts';
import { Pcg32 } from '../../generator.mts';
import {
  CELESTIAL_MAX_ROWS_PER_TURN,
  CELESTIAL_MAX_WAVES_PER_TURN,
  CELESTIAL_QUEUE_DEPTH,
  generateCelestialFlowRow,
  type CelestialRow,
} from '../dynamic-fun/celestial-row-plan.mts';
import {
  buildPermutationPool,
  selectDynamicFunPiece,
  type DfdSupply,
} from '../dynamic-fun/director.mts';

export const WOMBO_RULES = 'core-001.v2' as const;
export const WOMBO_GENERATOR = 'gen-001.wombo-combo.v1' as const;
export const WOMBO_BOARD_SIZE = 8;
export const WOMBO_BASE_MOVES = 18;
export const WOMBO_OBSTACLES = 5;
export const WOMBO_OCCUPIED = 40;
export const WOMBO_MAX_EXTRA = 6;
export const WOMBO_XP_PERCENT = 20;
export const WOMBO_TOURNAMENT_XP = 100;

export function womboXpAward(tournamentXp = WOMBO_TOURNAMENT_XP): number {
  return Math.trunc((tournamentXp * WOMBO_XP_PERCENT) / 100);
}

export type Shape = 'circle' | 'diamond' | 'triangle';
export type Direction = 'up' | 'right' | 'down' | 'left';
export type Piece = Readonly<{ shape: Shape; direction: Direction }>;
export type Coord = Readonly<{ row: number; column: number }>;
export type Offer = Piece | null;

export type WomboState = Readonly<{
  rulesVersion: typeof WOMBO_RULES;
  boardSize: number;
  moveLimit: number;
  blocked: readonly (readonly [number, number])[];
  cells: readonly (readonly (Piece | null)[])[];
  offers: readonly [Offer, Offer, Offer];
  futurePieces: readonly Piece[];
  turnsUsed: number;
  score: number;
  status: 'in_progress' | 'ended';
}>;

export type WomboMove = Readonly<{
  offerIndex: 0 | 1 | 2;
  tap: Coord;
}>;

export type WomboPlay = Readonly<{
  board: WomboState;
  queue: readonly CelestialRow[];
  nextRowIndex: number;
  queueSeed: number;
  supply: DfdSupply;
  claimedTiers: readonly number[];
  extraMovesGranted: number;
}>;

const SHAPES: readonly Shape[] = ['circle', 'diamond', 'triangle'];
const DIRECTIONS: readonly Direction[] = ['up', 'right', 'down', 'left'];
const REWARDS = [
  { tier: 4, extra: 1 },
  { tier: 5, extra: 2 },
  { tier: 6, extra: 3 },
] as const;

function freezePiece(piece: Piece): Piece {
  return Object.freeze({ shape: piece.shape, direction: piece.direction });
}

function drawPiece(rng: Pcg32): Piece {
  return freezePiece({
    shape: SHAPES[rng.randBound(3)]!,
    direction: DIRECTIONS[rng.randBound(4)]!,
  });
}

function selectK<T>(rng: Pcg32, pool: readonly T[], k: number): T[] {
  const copy = [...pool];
  for (let i = 0; i < k; i++) {
    const j = i + rng.randBound(copy.length - i);
    [copy[i], copy[j]] = [copy[j]!, copy[i]!];
  }
  return copy.slice(0, k);
}

function freezeStateWombo(state: WomboState): WomboState {
  return Object.freeze({
    ...state,
    blocked: Object.freeze(state.blocked.map((cell) => Object.freeze([...cell]) as readonly [number, number])),
    cells: Object.freeze(state.cells.map((row) => Object.freeze([...row]))),
    offers: Object.freeze([...state.offers]) as readonly [Offer, Offer, Offer],
    futurePieces: Object.freeze(state.futurePieces.map(freezePiece)),
  });
}

function placeholderFuture(moveLimit: number, turnsUsed: number): Piece[] {
  const remaining = moveLimit - turnsUsed - 1;
  if (remaining <= 0) return [];
  return Array.from({ length: remaining }, (_, i) =>
    freezePiece({ shape: SHAPES[i % 3]!, direction: DIRECTIONS[i % 4]! }),
  );
}

function freezeQueue(queue: readonly CelestialRow[]): readonly CelestialRow[] {
  return Object.freeze(queue.map((row) => Object.freeze([...row])));
}

function freezeSupply(supply: DfdSupply): DfdSupply {
  return Object.freeze({
    sessionSeed: supply.sessionSeed,
    cycleIndex: supply.cycleIndex,
    remainingPool: Object.freeze(supply.remainingPool.map(freezePiece)),
    recentShapes: Object.freeze([...supply.recentShapes]),
    generatedCount: supply.generatedCount,
  });
}

function freezePlay(play: WomboPlay): WomboPlay {
  return Object.freeze({
    board: freezeStateWombo(play.board),
    queue: freezeQueue(play.queue),
    nextRowIndex: play.nextRowIndex,
    queueSeed: play.queueSeed,
    supply: freezeSupply(play.supply),
    claimedTiers: Object.freeze([...play.claimedTiers]),
    extraMovesGranted: play.extraMovesGranted,
  });
}

function blockedCoords(blocked: WomboState['blocked']): Coord[] {
  return blocked.map(([row, column]) => ({ row, column }));
}

function toV3(board: WomboState): GameState {
  const offers = board.offers.map((piece) =>
    piece == null
      ? ({ kind: 'spent' } as const)
      : ({ kind: 'piece', shape: piece.shape, direction: piece.direction } as const),
  ) as [OfferSlot, OfferSlot, OfferSlot];
  return freezeState({
    rulesVersion: 'core-001.v3',
    boardSize: board.boardSize,
    moveLimit: board.moveLimit,
    blocked: blockedCoords(board.blocked),
    cells: board.cells,
    offers,
    futurePieces: [],
    turnsUsed: board.turnsUsed,
    score: board.score,
    status: board.status,
    terminalReason: board.status === 'ended' ? 'move_limit_reached' : null,
  });
}

export function generateWomboChallenge(seed: number):
  | { ok: true; play: WomboPlay; seed: number }
  | { ok: false; code: 'invalid_config' | 'generation_exhausted' } {
  if (!Number.isInteger(seed) || seed < 0 || seed > 4294967295) {
    return { ok: false, code: 'invalid_config' };
  }
  const rng = new Pcg32();
  rng.seed32(seed);
  const all: Array<readonly [number, number]> = [];
  for (let row = 0; row < WOMBO_BOARD_SIZE; row++) {
    for (let col = 0; col < WOMBO_BOARD_SIZE; col++) all.push([row, col]);
  }
  for (let attempt = 0; attempt < 256; attempt++) {
    const blocked = selectK(rng, all, WOMBO_OBSTACLES);
    blocked.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
    const blockedKeysSet = new Set(blocked.map(([r, c]) => `${r},${c}`));
    const free = all.filter(([r, c]) => !blockedKeysSet.has(`${r},${c}`));
    const selected = selectK(rng, free, WOMBO_OCCUPIED);
    const grid: (Piece | null)[][] = Array.from({ length: WOMBO_BOARD_SIZE }, () =>
      Array<Piece | null>(WOMBO_BOARD_SIZE).fill(null),
    );
    for (const [r, c] of selected) grid[r]![c] = drawPiece(rng);
    if (hasOrthogonalRun(grid)) continue;
    const playLimit = WOMBO_BASE_MOVES + WOMBO_MAX_EXTRA;
    const supply = Array.from({ length: playLimit + 2 }, () => drawPiece(rng));
    const board = freezeStateWombo({
      rulesVersion: WOMBO_RULES,
      boardSize: WOMBO_BOARD_SIZE,
      moveLimit: WOMBO_BASE_MOVES,
      blocked,
      cells: grid,
      offers: [supply[0]!, supply[1]!, supply[2]!],
      futurePieces: placeholderFuture(WOMBO_BASE_MOVES, 0),
      turnsUsed: 0,
      score: 0,
      status: 'in_progress',
    });
    if (emptyPlayableCount(board.cells, blockedCoords(blocked)) < 1) {
      continue;
    }
    return {
      ok: true,
      seed,
      play: freezePlay({
        board,
        queue: Array.from({ length: CELESTIAL_QUEUE_DEPTH }, (_, i) =>
          generateCelestialFlowRow(seed, i, WOMBO_BOARD_SIZE),
        ),
        nextRowIndex: CELESTIAL_QUEUE_DEPTH,
        queueSeed: seed,
        supply: {
          sessionSeed: seed,
          cycleIndex: 0,
          remainingPool: buildPermutationPool(seed, 0),
          recentShapes: [],
          generatedCount: 0,
        },
        claimedTiers: [],
        extraMovesGranted: 0,
      }),
    };
  }
  return { ok: false, code: 'generation_exhausted' };
}

function landing(state: WomboState, piece: Piece, tap: Coord): Coord {
  const obstacles = blockedKeys(blockedCoords(state.blocked));
  const [dr, dc] = directionDelta(piece.direction);
  const row = tap.row + dr;
  const column = tap.column + dc;
  if (
    inBounds(state.boardSize, row, column) &&
    !obstacles.has(blockedKey(row, column)) &&
    state.cells[row]![column] === null
  ) {
    return { row, column };
  }
  return { row: tap.row, column: tap.column };
}

function matchGroupCount(cells: readonly (readonly (Piece | null)[])[]): number {
  const size = cells.length;
  const runs: Array<Array<string>> = [];
  const addRun = (keys: string[]) => {
    if (keys.length >= 3) runs.push(keys);
  };
  for (let row = 0; row < size; row++) {
    let column = 0;
    while (column < size) {
      const piece = cells[row]![column];
      if (piece == null) {
        column += 1;
        continue;
      }
      let end = column + 1;
      while (end < size && cells[row]![end]?.shape === piece.shape) end += 1;
      addRun(Array.from({ length: end - column }, (_, i) => `${row},${column + i}`));
      column = end;
    }
  }
  for (let column = 0; column < size; column++) {
    let row = 0;
    while (row < size) {
      const piece = cells[row]![column];
      if (piece == null) {
        row += 1;
        continue;
      }
      let end = row + 1;
      while (end < size && cells[end]![column]?.shape === piece.shape) end += 1;
      addRun(Array.from({ length: end - row }, (_, i) => `${row + i},${column}`));
      row = end;
    }
  }
  const parent = runs.map((_, i) => i);
  const find = (i: number): number => (parent[i] === i ? i : (parent[i] = find(parent[i]!)));
  const owners = new Map<string, number>();
  for (let i = 0; i < runs.length; i++) {
    for (const key of runs[i]!) {
      const prior = owners.get(key);
      if (prior === undefined) owners.set(key, i);
      else {
        const a = find(prior);
        const b = find(i);
        if (a !== b) parent[b] = a;
      }
    }
  }
  return new Set(runs.map((_, i) => find(i))).size;
}

function applyBaseMove(state: WomboState, move: WomboMove):
  | { ok: true; board: WomboState; comboCount: number; scoreDelta: number; waves: number }
  | { ok: false; code: string } {
  if (state.status !== 'in_progress') return { ok: false, code: 'game_ended' };
  if (!inBounds(state.boardSize, move.tap.row, move.tap.column)) {
    return { ok: false, code: 'tap_out_of_bounds' };
  }
  const obstacles = new Set(state.blocked.map(([r, c]) => `${r},${c}`));
  if (obstacles.has(`${move.tap.row},${move.tap.column}`)) {
    return { ok: false, code: 'blocked_tap' };
  }
  if (state.cells[move.tap.row]![move.tap.column] !== null) {
    return { ok: false, code: 'occupied_tap' };
  }
  const selected = state.offers[move.offerIndex];
  if (selected == null) return { ok: false, code: 'offer_unavailable' };
  if (hasOrthogonalRun(state.cells)) return { ok: false, code: 'unresolved_pre_move_match' };

  const land = landing(state, selected, move.tap);
  let cells = copyCells(state.cells);
  cells[land.row]![land.column] = freezePiece(selected);
  const turnsUsed = state.turnsUsed + 1;
  let comboCount = 0;
  let scoreDelta = 0;
  const maxWaves = Math.floor(occupiedCount(cells) / 3);
  let waves = 0;
  for (;;) {
    const groups = matchGroupCount(cells);
    const match = clearMatches(cells);
    if (!match.foundMatch) break;
    waves += 1;
    if (waves > maxWaves) return { ok: false, code: 'cascade_bound_exceeded' };
    comboCount += groups;
    scoreDelta += match.uniqueClearedCount * 100 * waves;
    const shifted = applyShift(match.cells, blockedCoords(state.blocked));
    cells = copyCells(shifted.cells);
  }

  const offers: Offer[] = [...state.offers];
  let future = [...state.futurePieces];
  const budgetExhausted = turnsUsed >= state.moveLimit;
  const boardFull = emptyPlayableCount(cells, blockedCoords(state.blocked)) === 0;
  if (future.length > 0) {
    offers[move.offerIndex] = future.shift()!;
  } else if (budgetExhausted) {
    offers[move.offerIndex] = null;
    future = [];
  } else {
    return { ok: false, code: boardFull ? 'early_board_end_empty_stream' : 'empty_stream_not_terminal' };
  }
  const ended = budgetExhausted || boardFull;
  if (!ended && offers.some((slot) => slot === null)) {
    return { ok: false, code: 'invalid_final_state' };
  }
  return {
    ok: true,
    board: freezeStateWombo({
      ...state,
      cells,
      offers: offers as [Offer, Offer, Offer],
      futurePieces: future,
      turnsUsed,
      score: state.score + scoreDelta,
      status: ended ? 'ended' : 'in_progress',
    }),
    comboCount,
    scoreDelta,
    waves,
  };
}

function refillOffer(
  board: WomboState,
  offerIndex: number,
  supply: DfdSupply,
): { board: WomboState; supply: DfdSupply } {
  if (board.offers[offerIndex] == null) return { board, supply };
  const pick = selectDynamicFunPiece(toV3(board), offerIndex, supply);
  const offers: Offer[] = [...board.offers];
  offers[offerIndex] = freezePiece(pick.piece);
  return {
    board: freezeStateWombo({
      ...board,
      offers: offers as [Offer, Offer, Offer],
    }),
    supply: pick.nextSupply,
  };
}

function grantExtra(play: WomboPlay, extra: number): WomboPlay {
  if (extra <= 0) return play;
  const nextLimit = play.board.moveLimit + extra;
  const offers: Offer[] = [...play.board.offers];
  let supply = play.supply;
  const boardFull = emptyPlayableCount(play.board.cells, blockedCoords(play.board.blocked)) === 0;
  const budgetExhausted = play.board.turnsUsed >= nextLimit;
  const ended = boardFull || budgetExhausted;
  let board = freezeStateWombo({
    ...play.board,
    moveLimit: nextLimit,
    offers: offers as [Offer, Offer, Offer],
    futurePieces: ended && budgetExhausted ? [] : placeholderFuture(nextLimit, play.board.turnsUsed),
    status: ended ? 'ended' : 'in_progress',
  });
  if (!ended) {
    for (let i = 0; i < offers.length; i++) {
      if (offers[i] != null) continue;
      offers[i] = freezePiece({ shape: 'circle', direction: 'up' });
      board = freezeStateWombo({
        ...board,
        offers: offers as [Offer, Offer, Offer],
        status: 'in_progress',
      });
      const filled = refillOffer(board, i, supply);
      board = filled.board;
      supply = filled.supply;
      offers[i] = board.offers[i]!;
    }
  }
  return freezePlay({
    ...play,
    board,
    supply,
  });
}

export function applyWomboMove(play: WomboPlay, move: WomboMove):
  | { ok: true; play: WomboPlay; comboCount: number; scoreDelta: number }
  | { ok: false; code: string } {
  const base = applyBaseMove(play.board, move);
  if (!base.ok) return base;

  let cells = copyCells(base.board.cells);
  let blocked = [...base.board.blocked];
  let queue = play.queue.map((row) => [...row]);
  let nextRowIndex = play.nextRowIndex;
  let pending = base.comboCount;
  let comboCount = base.comboCount;
  let scoreDelta = base.scoreDelta;
  let waves = base.waves;
  let rowsEntered = 0;

  while (pending > 0) {
    if (rowsEntered >= CELESTIAL_MAX_ROWS_PER_TURN || rowsEntered + pending > CELESTIAL_MAX_ROWS_PER_TURN) {
      return { ok: false, code: 'cascade_bound_exceeded' };
    }
    pending -= 1;
    const entered = queue[0];
    if (!entered) return { ok: false, code: 'invalid_final_state' };
    cells = [entered.map((piece) => (piece == null ? null : freezePiece(piece))), ...cells.slice(0, -1)];
    blocked = blocked
      .filter(([row]) => row + 1 < base.board.boardSize)
      .map(([row, column]) => [row + 1, column] as [number, number]);
    queue = [...queue.slice(1), [...generateCelestialFlowRow(play.queueSeed, nextRowIndex, base.board.boardSize)]];
    nextRowIndex += 1;
    rowsEntered += 1;

    const maxSeamWaves = Math.floor(occupiedCount(cells) / 3);
    let localWaves = 0;
    for (;;) {
      const groups = matchGroupCount(cells);
      const match = clearMatches(cells);
      if (!match.foundMatch) break;
      if (waves >= CELESTIAL_MAX_WAVES_PER_TURN || localWaves >= maxSeamWaves) {
        return { ok: false, code: 'cascade_bound_exceeded' };
      }
      waves += 1;
      localWaves += 1;
      comboCount += groups;
      scoreDelta += match.uniqueClearedCount * 100 * waves;
      pending += groups;
      const shifted = applyShift(match.cells, blockedCoords(blocked));
      cells = copyCells(shifted.cells);
    }
  }

  const boardFull = emptyPlayableCount(cells, blockedCoords(blocked)) === 0;
  const ended = base.board.turnsUsed >= base.board.moveLimit || boardFull;
  let board = freezeStateWombo({
    ...base.board,
    cells,
    blocked,
    score: play.board.score + scoreDelta,
    status: ended ? 'ended' : 'in_progress',
    futurePieces: ended && base.board.turnsUsed >= base.board.moveLimit ? [] : base.board.futurePieces,
    offers: ended && base.board.turnsUsed >= base.board.moveLimit
      ? ([
          move.offerIndex === 0 ? null : base.board.offers[0],
          move.offerIndex === 1 ? null : base.board.offers[1],
          move.offerIndex === 2 ? null : base.board.offers[2],
        ] as [Offer, Offer, Offer])
      : base.board.offers,
  });
  let supply = play.supply;
  if (board.offers[move.offerIndex] != null) {
    const filled = refillOffer(board, move.offerIndex, supply);
    board = filled.board;
    supply = filled.supply;
  }

  let next = freezePlay({
    board,
    queue,
    nextRowIndex,
    queueSeed: play.queueSeed,
    supply,
    claimedTiers: play.claimedTiers,
    extraMovesGranted: play.extraMovesGranted,
  });

  const claimed = new Set(play.claimedTiers);
  let extra = 0;
  for (const reward of REWARDS) {
    if (comboCount >= reward.tier && !claimed.has(reward.tier)) {
      claimed.add(reward.tier);
      extra += reward.extra;
    }
  }
  if (extra > 0) {
    next = grantExtra(
      freezePlay({
        ...next,
        claimedTiers: [...claimed].sort((a, b) => a - b),
        extraMovesGranted: play.extraMovesGranted + extra,
      }),
      extra,
    );
  }
  return { ok: true, play: next, comboCount, scoreDelta };
}

export function replayWomboMoves(seed: number, moves: readonly WomboMove[]):
  | { ok: true; play: WomboPlay }
  | { ok: false; code: string } {
  const generated = generateWomboChallenge(seed);
  if (!generated.ok) return generated;
  let play = generated.play;
  for (const move of moves) {
    if (play.board.status === 'ended') return { ok: false, code: 'move_after_terminal' };
    const applied = applyWomboMove(play, move);
    if (!applied.ok) return applied;
    play = applied.play;
  }
  return { ok: true, play };
}

export function parseWomboMove(value: unknown): WomboMove | null {
  if (value === null || typeof value !== 'object') return null;
  const object = value as Record<string, unknown>;
  const offerIndex = object.offerIndex;
  const tap = object.tap;
  if (offerIndex !== 0 && offerIndex !== 1 && offerIndex !== 2) return null;
  if (!Array.isArray(tap) || tap.length !== 2) return null;
  const row = tap[0];
  const column = tap[1];
  if (!Number.isInteger(row) || !Number.isInteger(column) || (row as number) < 0 || (column as number) < 0) {
    return null;
  }
  return Object.freeze({
    offerIndex,
    tap: Object.freeze({ row: row as number, column: column as number }),
  });
}
