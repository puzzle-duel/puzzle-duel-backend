/**
 * Wombo Combo CORE-001.v2 engine. Isolated from Tournament 5/6/7 profiles.
 * Placement, match, shift and scoring reuse the accepted v3 physics helpers.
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
import { Pcg32 } from '../../generator.mts';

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
  reserve: readonly Piece[];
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

function freezeState(state: WomboState): WomboState {
  return Object.freeze({
    ...state,
    blocked: Object.freeze(state.blocked.map((cell) => Object.freeze([...cell]) as readonly [number, number])),
    cells: Object.freeze(state.cells.map((row) => Object.freeze([...row]))),
    offers: Object.freeze([...state.offers]) as readonly [Offer, Offer, Offer],
    futurePieces: Object.freeze(state.futurePieces.map(freezePiece)),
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
    const board = freezeState({
      rulesVersion: WOMBO_RULES,
      boardSize: WOMBO_BOARD_SIZE,
      moveLimit: WOMBO_BASE_MOVES,
      blocked,
      cells: grid,
      offers: [supply[0]!, supply[1]!, supply[2]!],
      futurePieces: supply.slice(3, WOMBO_BASE_MOVES + 2),
      turnsUsed: 0,
      score: 0,
      status: 'in_progress',
    });
    if (emptyPlayableCount(board.cells, blocked.map(([row, column]) => ({ row, column }))) < 1) {
      continue;
    }
    return {
      ok: true,
      seed,
      play: Object.freeze({
        board,
        reserve: Object.freeze(supply.slice(WOMBO_BASE_MOVES + 2)),
        claimedTiers: Object.freeze([]),
        extraMovesGranted: 0,
      }),
    };
  }
  return { ok: false, code: 'generation_exhausted' };
}

function landing(state: WomboState, piece: Piece, tap: Coord): Coord {
  const obstacles = blockedKeys(state.blocked.map(([row, column]) => ({ row, column })));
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

function grantExtra(play: WomboPlay, extra: number): WomboPlay {
  if (extra <= 0) return play;
  const nextLimit = play.board.moveLimit + extra;
  const offers: Offer[] = [...play.board.offers];
  const future = [...play.board.futurePieces];
  const reserve = [...play.reserve];
  const take = () => {
    if (reserve.length === 0) return;
    future.push(reserve.shift()!);
  };
  for (let i = 0; i < extra; i++) take();
  for (let i = 0; i < offers.length; i++) {
    if (offers[i] === null) {
      if (future.length === 0) take();
      if (future.length > 0) offers[i] = future.shift()!;
    }
  }
  const blocked = play.board.blocked.map(([row, column]) => ({ row, column }));
  const boardFull = emptyPlayableCount(play.board.cells, blocked) === 0;
  const ended = boardFull || play.board.turnsUsed >= nextLimit;
  if (!ended && offers.some((slot) => slot === null)) return play;
  return Object.freeze({
    board: freezeState({
      ...play.board,
      moveLimit: nextLimit,
      offers: offers as [Offer, Offer, Offer],
      futurePieces: ended && play.board.turnsUsed >= nextLimit ? [] : future,
      status: ended ? 'ended' : 'in_progress',
    }),
    reserve: Object.freeze(reserve),
    claimedTiers: play.claimedTiers,
    extraMovesGranted: play.extraMovesGranted,
  });
}

export function applyWomboMove(play: WomboPlay, move: WomboMove):
  | { ok: true; play: WomboPlay; comboCount: number; scoreDelta: number }
  | { ok: false; code: string } {
  const state = play.board;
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
    const shifted = applyShift(match.cells, state.blocked.map(([row, column]) => ({ row, column })));
    cells = copyCells(shifted.cells);
  }

  const offers: Offer[] = [...state.offers];
  let future = [...state.futurePieces];
  const budgetExhausted = turnsUsed >= state.moveLimit;
  const boardFull = emptyPlayableCount(cells, state.blocked.map(([row, column]) => ({ row, column }))) === 0;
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
  let next: WomboPlay = Object.freeze({
    board: freezeState({
      ...state,
      cells,
      offers: offers as [Offer, Offer, Offer],
      futurePieces: future,
      turnsUsed,
      score: state.score + scoreDelta,
      status: ended ? 'ended' : 'in_progress',
    }),
    reserve: play.reserve,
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
      Object.freeze({
        ...next,
        claimedTiers: Object.freeze([...claimed].sort((a, b) => a - b)),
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
