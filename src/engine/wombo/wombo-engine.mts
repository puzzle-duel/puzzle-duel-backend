/**
 * Independent core-001.wombo.v1 / gen-001.wombo.v1 engine.
 * Tournament and Practice keep core-001.v3. This module never calls findMatches.
 */
import { Pcg32 } from '../../generator.mts';
import { blockedKey, inBounds } from '../core001v3/board.mts';
import { checkedNonNegAdd } from '../core001v3/checked_int.mts';
import { applyShift } from '../core001v3/match_shift.mts';
import {
  applyPlacement,
  canPlaceAt,
  type PlacementApplied,
} from '../core001v3/placement.mts';
import {
  freezeCells,
  freezeCoord,
  freezePiece,
  isSelectable,
  pieceOrNull,
  type Coordinate,
  type Direction,
  type GameState,
  type Move,
  type MovedPiece,
  type OfferSlot,
  type Piece,
  type Shape,
} from '../core001v3/types.mts';

export const WOMBO_RULESET_ID = 'core-001.wombo.v1' as const;
export const WOMBO_RULESET_VERSION = 1 as const;
export const WOMBO_GENERATOR_ID = 'gen-001.wombo.v1' as const;
export const WOMBO_OFFER_SEED_SALT = 0x9e3779b9;
export const WOMBO_CANDIDATE_INITIAL_MOVES = 18;
export const WOMBO_FUTURE_PIECE_COUNT = 96;
export const WOMBO_GENERATION_ATTEMPTS = 48;
export const WOMBO_XP_DELTA = 20;

export type WomboProfile = Readonly<{
  id: string;
  obstacleCount: number;
  occupiedCount: number;
}>;

export const WOMBO_PROFILES: readonly WomboProfile[] = Object.freeze([
  Object.freeze({ id: 'sparse-4-32', obstacleCount: 4, occupiedCount: 32 }),
  Object.freeze({ id: 'mid-5-40', obstacleCount: 5, occupiedCount: 40 }),
  Object.freeze({ id: 'dense-6-44', obstacleCount: 6, occupiedCount: 44 }),
]);

export const WOMBO_DEFAULT_PROFILE = WOMBO_PROFILES[1]!;

const SHAPES: readonly Shape[] = ['circle', 'diamond', 'triangle'];
const DIRECTIONS: readonly Direction[] = ['up', 'right', 'down', 'left'];
const NEIGHBORS: readonly (readonly [number, number])[] = [
  [-1, 0],
  [0, 1],
  [1, 0],
  [0, -1],
];

export type WomboGroup = Readonly<{
  groupId: string;
  groupSize: number;
  shape: Shape;
  cells: readonly Coordinate[];
}>;

export type WomboWave = Readonly<{
  waveIndex: number;
  matchedGroups: readonly WomboGroup[];
  clearedCells: readonly Coordinate[];
  movedPieces: readonly MovedPiece[];
  scoreDelta: number;
  boardAfterClear: readonly (readonly (Piece | null)[])[];
  boardAfterShift: readonly (readonly (Piece | null)[])[];
}>;

export type WomboState = Readonly<{
  rulesetId: typeof WOMBO_RULESET_ID;
  rulesetVersion: typeof WOMBO_RULESET_VERSION;
  generatorId: typeof WOMBO_GENERATOR_ID;
  profileId: string;
  seed: number;
  boardSize: 8;
  moveLimit: number;
  blocked: readonly Coordinate[];
  cells: readonly (readonly (Piece | null)[])[];
  offers: readonly [OfferSlot, OfferSlot, OfferSlot];
  futurePieces: readonly Piece[];
  turnsUsed: number;
  score: number;
  status: 'in_progress' | 'ended';
  bonusMovesGranted: number;
  bestWaveCount: number;
}>;

export type WomboMoveApplied = Readonly<{
  ok: true;
  landing: Coordinate;
  turnsUsed: number;
  scoreDelta: number;
  waveCount: number;
  bonusMovesAwarded: number;
  comboLevel: string;
  waves: readonly WomboWave[];
  state: WomboState;
}>;

export type WomboMoveRejected = Readonly<{
  ok: false;
  kind: 'rejected' | 'unsafe';
  reason: string;
  state: WomboState;
}>;

export type WomboMoveResult = WomboMoveApplied | WomboMoveRejected;

function live(piece: Piece): OfferSlot {
  return Object.freeze({
    kind: 'piece',
    shape: piece.shape,
    direction: piece.direction,
  });
}

function bonusBp(size: number): number {
  if (size >= 8) return 4000;
  if (size === 7) return 3000;
  if (size === 6) return 2000;
  if (size === 5) return 1000;
  return 0;
}

export function womboGroupScore(groupSize: number, waveIndex: number): number {
  const product = 100 * groupSize * waveIndex * (10000 + bonusBp(groupSize));
  if (product % 10000 !== 0) throw new Error('wombo score is not an integer');
  return product / 10000;
}

export function bonusMovesForWaves(waveCount: number): number {
  if (waveCount < 4) return 0;
  if (waveCount === 4) return 1;
  if (waveCount === 5) return 2;
  return 3;
}

export function comboLevel(waveCount: number): string {
  if (waveCount >= 6) return 'Durdurulamaz';
  if (waveCount === 5) return 'İnanılmaz';
  if (waveCount === 4) return 'Efsane';
  return 'Normal';
}

export function scanWomboGroups(
  cells: readonly (readonly (Piece | null)[])[],
): { groups: readonly WomboGroup[]; clearedCells: readonly Coordinate[] } {
  const size = cells.length;
  const seen = Array.from({ length: size * size }, () => false);
  const groups: WomboGroup[] = [];
  for (let row = 0; row < size; row++) {
    for (let column = 0; column < size; column++) {
      const index = row * size + column;
      if (seen[index]) continue;
      const piece = cells[row]![column];
      if (piece == null) {
        seen[index] = true;
        continue;
      }
      const component: Coordinate[] = [];
      const stack: Coordinate[] = [freezeCoord(row, column)];
      seen[index] = true;
      while (stack.length > 0) {
        const current = stack.pop()!;
        component.push(current);
        for (const [dr, dc] of NEIGHBORS) {
          const nextRow = current.row + dr;
          const nextColumn = current.column + dc;
          if (!inBounds(size, nextRow, nextColumn)) continue;
          const nextIndex = nextRow * size + nextColumn;
          if (seen[nextIndex]) continue;
          const next = cells[nextRow]![nextColumn];
          if (next == null || next.shape !== piece.shape) continue;
          seen[nextIndex] = true;
          stack.push(freezeCoord(nextRow, nextColumn));
        }
      }
      if (component.length < 4) continue;
      component.sort((left, right) =>
        left.row !== right.row ? left.row - right.row : left.column - right.column,
      );
      const origin = component[0]!;
      groups.push(
        Object.freeze({
          groupId: `${origin.row},${origin.column}`,
          groupSize: component.length,
          shape: piece.shape,
          cells: Object.freeze(component),
        }),
      );
    }
  }
  groups.sort((left, right) =>
    left.groupId < right.groupId ? -1 : left.groupId > right.groupId ? 1 : 0,
  );
  const cleared = groups.flatMap((group) => [...group.cells]);
  cleared.sort((left, right) =>
    left.row !== right.row ? left.row - right.row : left.column - right.column,
  );
  const unique = new Set<string>();
  for (const cell of cleared) {
    const key = blockedKey(cell.row, cell.column);
    if (unique.has(key)) throw new Error('wombo group scan double-counted a cell');
    unique.add(key);
  }
  return { groups: Object.freeze(groups), clearedCells: Object.freeze(cleared) };
}

function fingerprint(cells: readonly (readonly (Piece | null)[])[]): string {
  let out = '';
  for (const row of cells) {
    for (const cell of row) {
      out += cell == null ? '.|' : `${cell.shape}/${cell.direction}|`;
    }
  }
  return out;
}

function occupiedCount(cells: readonly (readonly (Piece | null)[])[]): number {
  let count = 0;
  for (const row of cells) for (const cell of row) if (cell != null) count += 1;
  return count;
}

function copyCells(
  cells: readonly (readonly (Piece | null)[])[],
): (Piece | null)[][] {
  return cells.map((row) => row.map((cell) => (cell == null ? null : freezePiece(cell))));
}

function carrier(state: WomboState): GameState {
  const moveLimit = state.moveLimit < 1 ? 1 : state.moveLimit;
  return Object.freeze({
    rulesVersion: 'core-001.v3',
    boardSize: 8,
    moveLimit,
    blocked: state.blocked,
    cells: state.cells,
    offers: state.offers,
    futurePieces: state.futurePieces,
    turnsUsed: state.turnsUsed,
    score: state.score,
    status: state.status,
    terminalReason: null,
  });
}

function hasLegal(state: WomboState): boolean {
  for (const slot of state.offers) {
    const piece = pieceOrNull(slot);
    if (!isSelectable(slot) || piece == null) continue;
    for (let row = 0; row < 8; row++) {
      for (let column = 0; column < 8; column++) {
        if (
          canPlaceAt({
            boardSize: 8,
            cells: state.cells,
            blocked: state.blocked,
            piece,
            tap: freezeCoord(row, column),
          })
        ) {
          return true;
        }
      }
    }
  }
  return false;
}

function freezeState(state: WomboState): WomboState {
  return Object.freeze({
    ...state,
    blocked: Object.freeze(state.blocked.map((cell) => freezeCoord(cell.row, cell.column))),
    cells: freezeCells(state.cells),
    offers: Object.freeze([...state.offers]) as WomboState['offers'],
    futurePieces: Object.freeze(state.futurePieces.map(freezePiece)),
  });
}

export function applyWomboCoreMove(state: WomboState, move: Move): WomboMoveResult {
  if (scanWomboGroups(state.cells).groups.length > 0) {
    return { ok: false, kind: 'unsafe', reason: 'unresolvedPreMoveGroup', state };
  }
  const placement = applyPlacement(carrier(state), move);
  if (!placement.ok) {
    return {
      ok: false,
      kind: placement.kind,
      reason: placement.kind === 'rejected' ? placement.code : placement.reason,
      state,
    };
  }
  return resolveApplied(state, placement);
}

function resolveApplied(original: WomboState, applied: PlacementApplied): WomboMoveResult {
  let board = copyCells(applied.cells);
  const maxWaves = Math.floor(occupiedCount(board) / 4);
  const waves: WomboWave[] = [];
  const seenBoards = new Set<string>([fingerprint(board)]);
  let clearedSinceShift = false;
  let scoreDelta = 0;
  const fail = (reason: string): WomboMoveRejected => ({
    ok: false,
    kind: 'unsafe',
    reason,
    state: original,
  });

  while (true) {
    const scan = scanWomboGroups(board);
    if (scan.groups.length > 0) {
      if (waves.length >= maxWaves) return fail('waveBoundExceeded');
      if (scan.clearedCells.length < 4) return fail('resolutionCorrupt');
      const before = occupiedCount(board);
      const afterClear = copyCells(board);
      for (const cell of scan.clearedCells) {
        if (afterClear[cell.row]![cell.column] == null) return fail('resolutionCorrupt');
        afterClear[cell.row]![cell.column] = null;
      }
      if (occupiedCount(afterClear) !== before - scan.clearedCells.length) {
        return fail('resolutionCorrupt');
      }
      const waveIndex = waves.length + 1;
      let waveScore = 0;
      for (const group of scan.groups) {
        waveScore += womboGroupScore(group.groupSize, waveIndex);
      }
      let overflow = false;
      scoreDelta = checkedNonNegAdd(scoreDelta, waveScore, () => {
        overflow = true;
      });
      if (overflow) return fail('scoreOverflow');
      const frozenClear = freezeCells(afterClear);
      waves.push({
        waveIndex,
        matchedGroups: scan.groups,
        clearedCells: scan.clearedCells,
        movedPieces: Object.freeze([]),
        scoreDelta: waveScore,
        boardAfterClear: frozenClear,
        boardAfterShift: frozenClear,
      });
      board = copyCells(afterClear);
      clearedSinceShift = true;
      continue;
    }
    if (!clearedSinceShift) break;
    let shift;
    try {
      shift = applyShift(board, original.blocked);
    } catch {
      return fail('resolutionCorrupt');
    }
    if (occupiedCount(shift.cells) !== occupiedCount(board)) {
      return fail('resolutionCorrupt');
    }
    const last = waves.pop()!;
    waves.push({
      ...last,
      movedPieces: shift.moved,
      boardAfterShift: shift.cells,
    });
    board = copyCells(shift.cells);
    clearedSinceShift = false;
    const nextPrint = fingerprint(board);
    const postShift = scanWomboGroups(board);
    if (postShift.groups.length === 0 && seenBoards.has(nextPrint)) {
      return fail('repeatedState');
    }
    seenBoards.add(nextPrint);
  }

  if (scanWomboGroups(board).groups.length > 0) return fail('invalidFinalState');

  const offers: OfferSlot[] = [...original.offers];
  let future = [...original.futurePieces];
  if (applied.offerConsumption.kind === 'replace') {
    offers[applied.offerConsumption.offerIndex] = live(applied.offerConsumption.replacement);
    future = [...applied.offerConsumption.remainingFuture];
  } else {
    offers[applied.offerConsumption.offerIndex] = Object.freeze({ kind: 'spent' });
    future = [];
  }

  let overflow = false;
  const score = checkedNonNegAdd(original.score, scoreDelta, () => {
    overflow = true;
  });
  if (overflow) return fail('scoreOverflow');

  const probe = freezeState({
    ...original,
    cells: freezeCells(board),
    offers: offers as unknown as WomboState['offers'],
    futurePieces: future,
    turnsUsed: applied.turnsUsed,
    score,
    status: 'in_progress',
  });
  const ended = applied.turnsUsed >= original.moveLimit || !hasLegal(probe);
  const coreEnded = freezeState({
    ...probe,
    status: ended ? 'ended' : 'in_progress',
  });
  return {
    ok: true,
    landing: applied.landing,
    turnsUsed: applied.turnsUsed,
    scoreDelta,
    waveCount: waves.length,
    bonusMovesAwarded: 0,
    comboLevel: comboLevel(waves.length),
    waves: Object.freeze(waves),
    state: coreEnded,
  };
}

function sampleCells(rng: Pcg32, count: number, excluded: ReadonlySet<string>): Coordinate[] {
  const pool: Coordinate[] = [];
  for (let row = 0; row < 8; row++) {
    for (let column = 0; column < 8; column++) {
      if (!excluded.has(`${row},${column}`)) pool.push(freezeCoord(row, column));
    }
  }
  for (let i = pool.length - 1; i > 0; i--) {
    const j = rng.randBound(i + 1);
    const tmp = pool[i]!;
    pool[i] = pool[j]!;
    pool[j] = tmp;
  }
  return pool.slice(0, count);
}

function shuffle<T>(rng: Pcg32, items: T[]): void {
  for (let i = items.length - 1; i > 0; i--) {
    const j = rng.randBound(i + 1);
    const tmp = items[i]!;
    items[i] = items[j]!;
    items[j] = tmp;
  }
}

function clusterSameShapes(rng: Pcg32, cells: (Piece | null)[][]): void {
  const occupied: Coordinate[] = [];
  for (let row = 0; row < 8; row++) {
    for (let column = 0; column < 8; column++) {
      if (cells[row]![column] != null) occupied.push(freezeCoord(row, column));
    }
  }
  if (occupied.length < 2) return;
  for (let attempt = 0; attempt < 64; attempt++) {
    const left = occupied[rng.randBound(occupied.length)]!;
    const right = occupied[rng.randBound(occupied.length)]!;
    if (left.row === right.row && left.column === right.column) continue;
    const before = opportunityScore(cells);
    const leftPiece = cells[left.row]![left.column];
    cells[left.row]![left.column] = cells[right.row]![right.column] ?? null;
    cells[right.row]![right.column] = leftPiece ?? null;
    const improved =
      scanWomboGroups(cells).groups.length === 0 && opportunityScore(cells) > before;
    if (!improved) {
      cells[right.row]![right.column] = cells[left.row]![left.column] ?? null;
      cells[left.row]![left.column] = leftPiece ?? null;
    }
  }
}

function opportunityScore(cells: readonly (readonly (Piece | null)[])[]): number {
  let score = 0;
  for (let row = 0; row < 8; row++) {
    for (let column = 0; column < 8; column++) {
      const piece = cells[row]![column];
      if (piece == null) continue;
      if (column + 1 < 8 && cells[row]![column + 1]?.shape === piece.shape) score += 1;
      if (row + 1 < 8 && cells[row + 1]![column]?.shape === piece.shape) score += 1;
    }
  }
  return score;
}

export function womboOfferStream(seed: number, count: number): Piece[] {
  const rng = new Pcg32();
  rng.seed32((seed ^ WOMBO_OFFER_SEED_SALT) >>> 0);
  const pieces: Piece[] = [];
  for (let i = 0; i < count; i++) {
    pieces.push(
      freezePiece({
        shape: SHAPES[i % 3]!,
        direction: DIRECTIONS[rng.randBound(4)]!,
      }),
    );
  }
  for (let start = 0; start + 3 <= pieces.length; start += 3) {
    for (let i = 2; i > 0; i--) {
      const j = rng.randBound(i + 1);
      const tmp = pieces[start + i]!;
      pieces[start + i] = pieces[start + j]!;
      pieces[start + j] = tmp;
    }
  }
  return pieces;
}

export function generateWomboChallenge(
  seed: number,
  profile: WomboProfile = WOMBO_DEFAULT_PROFILE,
): WomboState {
  if (!Number.isInteger(seed) || seed < 0 || seed > 0xffffffff) {
    throw new Error('seed');
  }
  const rng = new Pcg32();
  rng.seed32(seed);
  let best: { state: WomboState; opportunity: number } | null = null;
  for (let attempt = 1; attempt <= WOMBO_GENERATION_ATTEMPTS; attempt++) {
    const blocked = sampleCells(rng, profile.obstacleCount, new Set()).sort((a, b) =>
      a.row !== b.row ? a.row - b.row : a.column - b.column,
    );
    const blockedKeysSet = new Set(blocked.map((cell) => `${cell.row},${cell.column}`));
    const occupied = sampleCells(rng, profile.occupiedCount, blockedKeysSet);
    const cells: (Piece | null)[][] = Array.from({ length: 8 }, () =>
      Array.from({ length: 8 }, () => null),
    );
    const shapes: Shape[] = occupied.map((_, index) => SHAPES[index % 3]!);
    shuffle(rng, shapes);
    for (let i = 0; i < occupied.length; i++) {
      const cell = occupied[i]!;
      cells[cell.row]![cell.column] = freezePiece({
        shape: shapes[i]!,
        direction: DIRECTIONS[rng.randBound(4)]!,
      });
    }
    if (scanWomboGroups(cells).groups.length > 0) continue;
    clusterSameShapes(rng, cells);
    if (scanWomboGroups(cells).groups.length > 0) continue;
    const opportunity = opportunityScore(cells);
    const offers = womboOfferStream(seed, 3 + WOMBO_FUTURE_PIECE_COUNT);
    const state = freezeState({
      rulesetId: WOMBO_RULESET_ID,
      rulesetVersion: WOMBO_RULESET_VERSION,
      generatorId: WOMBO_GENERATOR_ID,
      profileId: profile.id,
      seed,
      boardSize: 8,
      moveLimit: WOMBO_CANDIDATE_INITIAL_MOVES,
      blocked,
      cells,
      offers: [live(offers[0]!), live(offers[1]!), live(offers[2]!)],
      futurePieces: offers.slice(3),
      turnsUsed: 0,
      score: 0,
      status: 'in_progress',
      bonusMovesGranted: 0,
      bestWaveCount: 0,
    });
    if (best == null || opportunity > best.opportunity) best = { state, opportunity };
    if (best.opportunity >= 8 && attempt >= 8) break;
  }
  if (best == null) throw new Error('exhausted');
  return best.state;
}

export function applyWomboPlayMove(state: WomboState, move: Move): WomboMoveResult {
  const core = applyWomboCoreMove(state, move);
  if (!core.ok) return core;
  const bonus = bonusMovesForWaves(core.waveCount);
  const nextLimit = state.moveLimit + bonus;
  const reopened = freezeState({
    ...core.state,
    moveLimit: nextLimit,
    status: 'in_progress',
    bonusMovesGranted: state.bonusMovesGranted + bonus,
    bestWaveCount: Math.max(state.bestWaveCount, core.waveCount),
  });
  const ended = reopened.turnsUsed >= nextLimit || !hasLegal(reopened);
  return {
    ...core,
    bonusMovesAwarded: bonus,
    state: freezeState({
      ...reopened,
      status: ended ? 'ended' : 'in_progress',
    }),
  };
}

export function replayWomboMoves(
  seed: number,
  moves: readonly Move[],
  profile: WomboProfile = WOMBO_DEFAULT_PROFILE,
): { ok: true; state: WomboState; waves: readonly WomboWave[][] } | { ok: false; reason: string; state: WomboState } {
  let state = generateWomboChallenge(seed, profile);
  const waves: WomboWave[][] = [];
  for (const move of moves) {
    if (state.status === 'ended') return { ok: false, reason: 'game_ended', state };
    const applied = applyWomboPlayMove(state, move);
    if (!applied.ok) return { ok: false, reason: applied.reason, state };
    state = applied.state;
    waves.push([...applied.waves]);
  }
  return { ok: true, state, waves };
}

export function profileById(id: string): WomboProfile | null {
  return WOMBO_PROFILES.find((profile) => profile.id === id) ?? null;
}

export function stateWire(state: WomboState): Record<string, unknown> {
  return {
    rulesetId: state.rulesetId,
    rulesetVersion: state.rulesetVersion,
    generatorId: state.generatorId,
    profileId: state.profileId,
    seed: state.seed,
    boardSize: state.boardSize,
    moveLimit: state.moveLimit,
    blocked: state.blocked,
    cells: state.cells,
    offers: state.offers.map((offer) => pieceOrNull(offer)),
    futurePieces: state.futurePieces,
    turnsUsed: state.turnsUsed,
    score: state.score,
    status: state.status,
    bonusMovesGranted: state.bonusMovesGranted,
    bestWaveCount: state.bestWaveCount,
  };
}
