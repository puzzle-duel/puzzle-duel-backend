/**
 * Independent core-001.wombo.v1 / gen-001.wombo.v1 engine.
 * Tournament and Practice keep core-001.v3. This module never calls findMatches.
 */
import { createHash } from 'node:crypto';
import { CELESTIAL_MAX_ROWS_PER_TURN, CELESTIAL_MAX_WAVES_PER_TURN, CELESTIAL_QUEUE_DEPTH } from '../dynamic-fun/celestial-row-plan.mts';
import { Pcg32 } from '../../generator.mts';
import { scanGeometricMatches, scanGeometricMatchesV2 } from '../shared/geometric-match.mts';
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
export const WOMBO_SHARED_RULESET_ID = 'core-001.wombo.v3' as const;
export const WOMBO_SHARED_RULESET_VERSION = 3 as const;
export const WOMBO_SHARED_GENERATOR_ID = 'gen-001.wombo.v3' as const;
export const WOMBO_FINAL_RULESET_ID = 'core-001.wombo.v4' as const;
export const WOMBO_FINAL_RULESET_VERSION = 4 as const;
export const WOMBO_FINAL_GENERATOR_ID = 'gen-001.wombo.v4' as const;
export const WOMBO_EXTENDED_RULESET_ID = 'core-001.wombo.v5' as const;
export const WOMBO_EXTENDED_RULESET_VERSION = 5 as const;
// PZD-79: preserve v5 replay, make new Wombo games refill the offer stream.
export const WOMBO_REFILL_RULESET_ID = 'core-001.wombo.v6' as const;
export const WOMBO_REFILL_RULESET_VERSION = 6 as const;
export const WOMBO_REFILL_GENERATOR_ID = 'gen-001.wombo.v5' as const;
export const WOMBO_OFFER_SEED_SALT = 0x9e3779b9;
export const WOMBO_CANDIDATE_INITIAL_MOVES = 18;
export const WOMBO_FUTURE_PIECE_COUNT = 96;
export const WOMBO_GENERATION_ATTEMPTS = 48;
export const WOMBO_XP_DELTA = 20;

export type WomboLayout = 'scatter' | 'nearGroups' | 'chainGroups';

export type WomboProfile = Readonly<{
  id: string;
  obstacleCount: number;
  occupiedCount: number;
  layout: WomboLayout;
  nearGroupCount: number;
  minCompletingCells: number;
  minOpportunityRegions: number;
  minLegalEmpties: number;
}>;

function scatterProfile(id: string, obstacleCount: number, occupiedCount: number): WomboProfile {
  return Object.freeze({
    id,
    obstacleCount,
    occupiedCount,
    layout: 'scatter',
    nearGroupCount: 0,
    minCompletingCells: 0,
    minOpportunityRegions: 0,
    minLegalEmpties: 0,
  });
}

function nearProfile(
  id: string,
  obstacleCount: number,
  occupiedCount: number,
  nearGroupCount: number,
  minCompletingCells: number,
  minOpportunityRegions: number,
  minLegalEmpties: number,
): WomboProfile {
  return Object.freeze({
    id,
    obstacleCount,
    occupiedCount,
    layout: 'nearGroups',
    nearGroupCount,
    minCompletingCells,
    minOpportunityRegions,
    minLegalEmpties,
  });
}

function chainProfile(
  id: string,
  obstacleCount: number,
  occupiedCount: number,
  nearGroupCount: number,
  minCompletingCells: number,
  minOpportunityRegions: number,
  minLegalEmpties: number,
): WomboProfile {
  return Object.freeze({
    id,
    obstacleCount,
    occupiedCount,
    layout: 'chainGroups',
    nearGroupCount,
    minCompletingCells,
    minOpportunityRegions,
    minLegalEmpties,
  });
}

export const WOMBO_PROFILES: readonly WomboProfile[] = Object.freeze([
  scatterProfile('sparse-4-32', 4, 32),
  scatterProfile('mid-5-40', 5, 40),
  scatterProfile('dense-6-44', 6, 44),
  nearProfile('opp-open-3-28', 3, 28, 6, 5, 3, 20),
  nearProfile('opp-compact-4-32', 4, 32, 7, 6, 3, 18),
  nearProfile('opp-mid-4-34', 4, 34, 7, 6, 3, 16),
  nearProfile('opp-balanced-5-36', 5, 36, 8, 6, 3, 14),
  nearProfile('opp-reserve-4-38', 4, 38, 8, 6, 3, 14),
  nearProfile('opp-layout-5-40', 5, 40, 8, 5, 3, 12),
  nearProfile('opp-layout-4-40', 4, 40, 8, 5, 3, 12),
  nearProfile('opp-layout-5-42', 5, 42, 9, 5, 2, 10),
  chainProfile('chain-4-36', 4, 36, 7, 6, 3, 16),
  chainProfile('chain-5-38', 5, 38, 8, 6, 3, 14),
  chainProfile('chain-4-40', 4, 40, 8, 5, 3, 12),
  chainProfile('chain-5-40', 5, 40, 8, 5, 3, 12),
  chainProfile('chain-4-42', 4, 42, 8, 5, 2, 10),
  chainProfile('chain-5-42', 5, 42, 9, 5, 2, 10),
]);

// Preserve 42 initial stones, generator layout, offer and move economy.
export const WOMBO_FINAL_PROFILE = chainProfile('chain-0-42', 0, 42, 8, 5, 2, 10);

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
  rulesetId: typeof WOMBO_RULESET_ID | typeof WOMBO_SHARED_RULESET_ID | typeof WOMBO_FINAL_RULESET_ID | typeof WOMBO_EXTENDED_RULESET_ID | typeof WOMBO_REFILL_RULESET_ID;
  rulesetVersion: typeof WOMBO_RULESET_VERSION | typeof WOMBO_SHARED_RULESET_VERSION | typeof WOMBO_FINAL_RULESET_VERSION | typeof WOMBO_EXTENDED_RULESET_VERSION | typeof WOMBO_REFILL_RULESET_VERSION;
  generatorId: typeof WOMBO_GENERATOR_ID | typeof WOMBO_SHARED_GENERATOR_ID | typeof WOMBO_FINAL_GENERATOR_ID | typeof WOMBO_REFILL_GENERATOR_ID;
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

export function bonusMovesForWaves(waveCount: number, extendedBonus = false): number {
  if (waveCount < 4) return 0;
  if (waveCount === 4) return 1;
  if (waveCount === 5) return 2;
  return extendedBonus ? waveCount - 3 : 3;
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

type WomboScan = typeof scanWomboGroups;

export function scanSharedWomboGroups(cells: readonly (readonly (Piece | null)[])[]): ReturnType<WomboScan> {
  return scanSharedWombo(cells, scanGeometricMatches);
}

export function scanFinalWomboGroups(cells: readonly (readonly (Piece | null)[])[]): ReturnType<WomboScan> {
  return scanSharedWombo(cells, scanGeometricMatchesV2);
}

function scanSharedWombo(cells: readonly (readonly (Piece | null)[])[], matcher: typeof scanGeometricMatches): ReturnType<WomboScan> {
  if (cells.length !== 8 || cells.some(row => row.length !== 8)) throw new Error('invalid_shared_wombo_board');
  const matched = matcher(cells.map(row => row.map(piece => piece?.shape ?? null)));
  const groups = matched.map(group => {
    const coordinates = group.indices.map(i => freezeCoord(Math.floor(i / 8), i % 8));
    const first = coordinates[0]!;
    return Object.freeze({ groupId: `${first.row},${first.column}`, groupSize: coordinates.length,
      shape: cells[first.row]![first.column]!.shape, cells: Object.freeze(coordinates) });
  });
  const clearedCells = groups.flatMap(group => group.cells).sort((a, b) => a.row - b.row || a.column - b.column);
  return { groups: Object.freeze(groups), clearedCells: Object.freeze(clearedCells) };
}

function refillIdentity(state: WomboState): boolean {
  return state.rulesetId === WOMBO_REFILL_RULESET_ID &&
    state.rulesetVersion === WOMBO_REFILL_RULESET_VERSION &&
    state.generatorId === WOMBO_REFILL_GENERATOR_ID;
}

function finalIdentity(state: WomboState): boolean {
  return refillIdentity(state) || ((state.rulesetId === WOMBO_FINAL_RULESET_ID &&
    state.rulesetVersion === WOMBO_FINAL_RULESET_VERSION) ||
    (state.rulesetId === WOMBO_EXTENDED_RULESET_ID &&
    state.rulesetVersion === WOMBO_EXTENDED_RULESET_VERSION)) &&
    state.generatorId === WOMBO_FINAL_GENERATOR_ID;
}

function sharedIdentity(state: WomboState): boolean {
  if (finalIdentity(state)) {
    if (state.blocked.length !== 0 || state.profileId !== WOMBO_FINAL_PROFILE.id) throw new Error('invalid_final_wombo_board');
    return true;
  }
  if (state.rulesetId === WOMBO_SHARED_RULESET_ID &&
      state.rulesetVersion === WOMBO_SHARED_RULESET_VERSION &&
      state.generatorId === WOMBO_SHARED_GENERATOR_ID) return true;
  if (state.rulesetId === WOMBO_RULESET_ID && state.rulesetVersion === WOMBO_RULESET_VERSION &&
      state.generatorId === WOMBO_GENERATOR_ID) return false;
  throw new Error('invalid_wombo_identity');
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
  let shared: boolean;
  try { shared = sharedIdentity(state); } catch { return { ok: false, kind: 'unsafe', reason: 'invalidWomboIdentity', state }; }
  const scan = finalIdentity(state) ? scanFinalWomboGroups : shared ? scanSharedWomboGroups : scanWomboGroups;
  if (scan(state.cells).groups.length > 0) {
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
  return resolveApplied(state, placement, shared);
}

function resolveApplied(original: WomboState, applied: PlacementApplied, shared: boolean): WomboMoveResult {
  const scanGroups = finalIdentity(original) ? scanFinalWomboGroups : shared ? scanSharedWomboGroups : scanWomboGroups;
  const minimumClear = shared ? 3 : 4;
  let board = copyCells(applied.cells);
  const maxWaves = Math.floor(occupiedCount(board) / minimumClear);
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
    const scan = scanGroups(board);
    if (scan.groups.length > 0 && !(shared && clearedSinceShift)) {
      if (waves.length >= maxWaves) return fail('waveBoundExceeded');
      if (scan.clearedCells.length < minimumClear) return fail('resolutionCorrupt');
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
    const postShift = scanGroups(board);
    if (postShift.groups.length === 0 && seenBoards.has(nextPrint)) {
      return fail('repeatedState');
    }
    seenBoards.add(nextPrint);
  }

  if (scanGroups(board).groups.length > 0) return fail('invalidFinalState');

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

function clusterSameShapes(rng: Pcg32, cells: (Piece | null)[][], scan: WomboScan): void {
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
      scan(cells).groups.length === 0 && opportunityScore(cells) > before;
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

/**
 * Each 96-piece refill is independent of earlier batches; batch zero remains the
 * original 99-piece start (3 visible + 96 future). This is arcade-only, not the
 * ranked private supply. Each batch preserves one of each shape per shuffled bag.
 */
export function womboRefillBatch(seed: number, batchIndex: number): readonly Piece[] {
  if (!Number.isSafeInteger(seed) || seed < 0 || seed > 0xffffffff ||
      !Number.isSafeInteger(batchIndex) || batchIndex < 1) {
    throw new Error('invalid_wombo_refill_index');
  }
  const batchSeed = createHash('sha256')
    .update(`pzd.wombo.offer.refill.v1:${seed}:${batchIndex}`)
    .digest().readUInt32BE(0);
  return Object.freeze(womboOfferStream(batchSeed, WOMBO_FUTURE_PIECE_COUNT));
}

/** Refills only before the next accepted placement. No mutation on rejection. */
function refillBeforeMove(board: WomboState): WomboState {
  if (!refillIdentity(board) || board.status === 'ended') return board;
  if (!Number.isSafeInteger(board.turnsUsed) || board.turnsUsed < 0 ||
      board.offers.some(slot => !isSelectable(slot) || pieceOrNull(slot) == null)) {
    throw new Error('invalid_wombo_refill_state');
  }
  const remainder = board.turnsUsed % WOMBO_FUTURE_PIECE_COUNT;
  const expected = board.turnsUsed === 0 ? WOMBO_FUTURE_PIECE_COUNT
    : remainder === 0 ? 0 : WOMBO_FUTURE_PIECE_COUNT - remainder;
  if (board.futurePieces.length !== expected) throw new Error('invalid_wombo_refill_cursor');
  if (expected !== 0) return board;
  return freezeState({ ...board,
    futurePieces: womboRefillBatch(board.seed, board.turnsUsed / WOMBO_FUTURE_PIECE_COUNT),
  });
}

const NEAR_GROUP_TEMPLATES: readonly (readonly (readonly [number, number])[])[] = [
  [
    [0, 0],
    [0, 1],
    [0, 2],
  ],
  [
    [0, 0],
    [1, 0],
    [2, 0],
  ],
  [
    [0, 0],
    [0, 1],
    [1, 0],
  ],
  [
    [0, 0],
    [0, 1],
    [1, 1],
  ],
  [
    [0, 0],
    [1, 0],
    [1, 1],
  ],
  [
    [0, 1],
    [1, 0],
    [1, 1],
  ],
];

function emptyCells(): (Piece | null)[][] {
  return Array.from({ length: 8 }, () => Array.from({ length: 8 }, () => null));
}

function stateFromBoard(
  seed: number,
  profile: WomboProfile,
  cells: (Piece | null)[][],
  blocked: Coordinate[],
  shared: boolean,
  final = false,
): WomboState {
  const offers = womboOfferStream(seed, 3 + WOMBO_FUTURE_PIECE_COUNT);
  return freezeState({
    rulesetId: final ? WOMBO_FINAL_RULESET_ID : shared ? WOMBO_SHARED_RULESET_ID : WOMBO_RULESET_ID,
    rulesetVersion: final ? WOMBO_FINAL_RULESET_VERSION : shared ? WOMBO_SHARED_RULESET_VERSION : WOMBO_RULESET_VERSION,
    generatorId: final ? WOMBO_FINAL_GENERATOR_ID : shared ? WOMBO_SHARED_GENERATOR_ID : WOMBO_GENERATOR_ID,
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
}

type OpportunityMetrics = {
  score: number;
  completingCells: number;
  nearGroups3: number;
  nearGroups2: number;
  regions: number;
  legalEmpties: number;
  shiftHints: number;
  adjacency: number;
};

function measureOpportunity(
  cells: (Piece | null)[][],
  blocked: readonly Coordinate[],
  scan: WomboScan,
): OpportunityMetrics {
  const blockedKeys = new Set(blocked.map((cell) => `${cell.row},${cell.column}`));
  let completingCells = 0;
  let legalEmpties = 0;
  const regionHits = new Set<number>();
  for (let row = 0; row < 8; row++) {
    for (let column = 0; column < 8; column++) {
      if (blockedKeys.has(`${row},${column}`)) continue;
      if (cells[row]![column] != null) continue;
      legalEmpties += 1;
      let completes = false;
      for (const shape of SHAPES) {
        cells[row]![column] = freezePiece({ shape, direction: 'up' });
        const found = scan(cells).groups.length > 0;
        cells[row]![column] = null;
        if (found) {
          completes = true;
          break;
        }
      }
      if (completes) {
        completingCells += 1;
        regionHits.add((row < 4 ? 0 : 2) + (column < 4 ? 0 : 1));
      }
    }
  }

  const seen = Array.from({ length: 64 }, () => false);
  let nearGroups3 = 0;
  let nearGroups2 = 0;
  for (let row = 0; row < 8; row++) {
    for (let column = 0; column < 8; column++) {
      const index = row * 8 + column;
      if (seen[index]) continue;
      const piece = cells[row]![column];
      if (piece == null) {
        seen[index] = true;
        continue;
      }
      let size = 0;
      const stack: Coordinate[] = [freezeCoord(row, column)];
      seen[index] = true;
      while (stack.length > 0) {
        const current = stack.pop()!;
        size += 1;
        for (const [dr, dc] of NEIGHBORS) {
          const nextRow = current.row + dr;
          const nextColumn = current.column + dc;
          if (nextRow < 0 || nextColumn < 0 || nextRow > 7 || nextColumn > 7) continue;
          const nextIndex = nextRow * 8 + nextColumn;
          if (seen[nextIndex]) continue;
          const next = cells[nextRow]![nextColumn];
          if (next == null || next.shape !== piece.shape) continue;
          seen[nextIndex] = true;
          stack.push(freezeCoord(nextRow, nextColumn));
        }
      }
      if (size === 3) nearGroups3 += 1;
      if (size === 2) nearGroups2 += 1;
    }
  }

  let shiftHints = 0;
  let adjacency = 0;
  for (let row = 0; row < 8; row++) {
    for (let column = 0; column < 8; column++) {
      const piece = cells[row]![column];
      if (piece == null) continue;
      if (column + 1 < 8 && cells[row]![column + 1]?.shape === piece.shape) adjacency += 1;
      if (row + 1 < 8 && cells[row + 1]![column]?.shape === piece.shape) adjacency += 1;
      if (
        column + 2 < 8 &&
        cells[row]![column + 1] == null &&
        cells[row]![column + 2]?.shape === piece.shape
      ) {
        shiftHints += 1;
      }
      if (
        row + 2 < 8 &&
        cells[row + 1]![column] == null &&
        cells[row + 2]![column]?.shape === piece.shape
      ) {
        shiftHints += 1;
      }
    }
  }

  return {
    score: 10 * completingCells + 5 * nearGroups3 + 2 * nearGroups2 + 6 * regionHits.size + shiftHints,
    completingCells,
    nearGroups3,
    nearGroups2,
    regions: regionHits.size,
    legalEmpties,
    shiftHints,
    adjacency,
  };
}

function plantNearGroup(
  rng: Pcg32,
  cells: (Piece | null)[][],
  blockedKeys: ReadonlySet<string>,
  shape: Shape,
  preferredQuadrant: number,
  scan: WomboScan,
): boolean {
  for (let attempt = 0; attempt < 24; attempt++) {
    const template = NEAR_GROUP_TEMPLATES[rng.randBound(NEAR_GROUP_TEMPLATES.length)]!;
    const originRow = rng.randBound(8);
    const originColumn = rng.randBound(8);
    if (attempt < 16) {
      const quadrant = (originRow < 4 ? 0 : 2) + (originColumn < 4 ? 0 : 1);
      if (quadrant !== preferredQuadrant) continue;
    }
    const placed: Coordinate[] = [];
    let valid = true;
    for (const [dr, dc] of template) {
      const row = originRow + dr;
      const column = originColumn + dc;
      if (row < 0 || column < 0 || row > 7 || column > 7) {
        valid = false;
        break;
      }
      if (blockedKeys.has(`${row},${column}`) || cells[row]![column] != null) {
        valid = false;
        break;
      }
      placed.push(freezeCoord(row, column));
    }
    if (!valid) continue;
    for (const cell of placed) {
      cells[cell.row]![cell.column] = freezePiece({
        shape,
        direction: DIRECTIONS[rng.randBound(4)]!,
      });
    }
    const grouped = scan(cells).groups.length > 0;
    let hasGap = false;
    for (const cell of placed) {
      for (const [dr, dc] of NEIGHBORS) {
        const row = cell.row + dr;
        const column = cell.column + dc;
        if (row < 0 || column < 0 || row > 7 || column > 7) continue;
        if (blockedKeys.has(`${row},${column}`)) continue;
        if (cells[row]![column] == null) hasGap = true;
      }
    }
    if (grouped || !hasGap) {
      for (const cell of placed) cells[cell.row]![cell.column] = null;
      continue;
    }
    return true;
  }
  return false;
}

function neededShapes(remaining: number, shapeCounts: number[]): Shape[] {
  const occupiedNow = shapeCounts[0]! + shapeCounts[1]! + shapeCounts[2]!;
  const targetTotal = occupiedNow + remaining;
  const base = Math.floor(targetTotal / 3);
  const extra = targetTotal % 3;
  const needed: Shape[] = [];
  for (let i = 0; i < 3; i++) {
    const want = base + (i < extra ? 1 : 0);
    for (let n = shapeCounts[i]!; n < want; n++) needed.push(SHAPES[i]!);
  }
  while (needed.length < remaining) needed.push(SHAPES[needed.length % 3]!);
  if (needed.length > remaining) needed.length = remaining;
  needed.sort((a, b) => SHAPES.indexOf(a) - SHAPES.indexOf(b));
  return needed;
}

function plantPair(
  rng: Pcg32,
  cells: (Piece | null)[][],
  blockedKeys: ReadonlySet<string>,
  shape: Shape,
  scan: WomboScan,
): boolean {
  for (let attempt = 0; attempt < 16; attempt++) {
    const row = rng.randBound(8);
    const column = rng.randBound(8);
    const horizontal = rng.randBound(2) === 0;
    const nextRow = horizontal ? row : row + 1;
    const nextColumn = horizontal ? column + 1 : column;
    if (nextRow > 7 || nextColumn > 7) continue;
    if (blockedKeys.has(`${row},${column}`) || blockedKeys.has(`${nextRow},${nextColumn}`)) continue;
    if (cells[row]![column] != null || cells[nextRow]![nextColumn] != null) continue;
    cells[row]![column] = freezePiece({ shape, direction: DIRECTIONS[rng.randBound(4)]! });
    cells[nextRow]![nextColumn] = freezePiece({
      shape,
      direction: DIRECTIONS[rng.randBound(4)]!,
    });
    if (scan(cells).groups.length > 0) {
      cells[row]![column] = null;
      cells[nextRow]![nextColumn] = null;
      continue;
    }
    return true;
  }
  return false;
}

function fillPairsThenSingles(
  rng: Pcg32,
  cells: (Piece | null)[][],
  blockedKeys: ReadonlySet<string>,
  remaining: number,
  shapeCounts: number[],
  scan: WomboScan,
): boolean {
  if (remaining <= 0) return true;
  const needed = neededShapes(remaining, shapeCounts);
  let index = 0;
  while (index + 1 < needed.length && needed[index] === needed[index + 1]) {
    if (plantPair(rng, cells, blockedKeys, needed[index]!, scan)) index += 2;
    else break;
  }
  const empties: Coordinate[] = [];
  for (let row = 0; row < 8; row++) {
    for (let column = 0; column < 8; column++) {
      if (!blockedKeys.has(`${row},${column}`) && cells[row]![column] == null) {
        empties.push(freezeCoord(row, column));
      }
    }
  }
  shuffle(rng, empties);
  for (; index < needed.length; index++) {
    const shape = needed[index]!;
    let placed = false;
    for (const cell of empties) {
      if (cells[cell.row]![cell.column] != null) continue;
      cells[cell.row]![cell.column] = freezePiece({
        shape,
        direction: DIRECTIONS[rng.randBound(4)]!,
      });
      if (scan(cells).groups.length > 0) {
        cells[cell.row]![cell.column] = null;
        continue;
      }
      placed = true;
      break;
    }
    if (!placed) return false;
  }
  return true;
}

function assignShiftDirections(cells: (Piece | null)[][], blockedKeys: ReadonlySet<string>): void {
  for (let row = 0; row < 8; row++) {
    for (let column = 0; column < 8; column++) {
      const piece = cells[row]![column];
      if (piece == null) continue;
      let bestDir = piece.direction;
      let bestScore = -1;
      for (let d = 0; d < 4; d++) {
        const [dr, dc] = NEIGHBORS[d]!;
        const nextRow = row + dr;
        const nextColumn = column + dc;
        let score = 0;
        if (
          nextRow >= 0 &&
          nextColumn >= 0 &&
          nextRow < 8 &&
          nextColumn < 8 &&
          !blockedKeys.has(`${nextRow},${nextColumn}`) &&
          cells[nextRow]![nextColumn] == null
        ) {
          score += 1;
          for (const [lr, lc] of NEIGHBORS) {
            const lookRow = nextRow + lr;
            const lookColumn = nextColumn + lc;
            if (lookRow < 0 || lookColumn < 0 || lookRow > 7 || lookColumn > 7) continue;
            if (cells[lookRow]![lookColumn]?.shape === piece.shape) score += 3;
          }
        }
        if (score > bestScore) {
          bestScore = score;
          bestDir = DIRECTIONS[d]!;
        }
      }
      cells[row]![column] = freezePiece({ shape: piece.shape, direction: bestDir });
    }
  }
}

function generateScatter(seed: number, profile: WomboProfile, shared: boolean, final = false): WomboState {
  const scan = final ? scanFinalWomboGroups : shared ? scanSharedWomboGroups : scanWomboGroups;
  const rng = new Pcg32();
  rng.seed32(seed);
  let best: { state: WomboState; opportunity: number } | null = null;
  for (let attempt = 1; attempt <= WOMBO_GENERATION_ATTEMPTS; attempt++) {
    const blocked = sampleCells(rng, profile.obstacleCount, new Set()).sort((a, b) =>
      a.row !== b.row ? a.row - b.row : a.column - b.column,
    );
    const blockedKeysSet = new Set(blocked.map((cell) => `${cell.row},${cell.column}`));
    const occupied = sampleCells(rng, profile.occupiedCount, blockedKeysSet);
    const cells = emptyCells();
    const shapes: Shape[] = occupied.map((_, index) => SHAPES[index % 3]!);
    shuffle(rng, shapes);
    for (let i = 0; i < occupied.length; i++) {
      const cell = occupied[i]!;
      cells[cell.row]![cell.column] = freezePiece({
        shape: shapes[i]!,
        direction: DIRECTIONS[rng.randBound(4)]!,
      });
    }
    if (scan(cells).groups.length > 0) continue;
    clusterSameShapes(rng, cells, scan);
    if (scan(cells).groups.length > 0) continue;
    const opportunity = opportunityScore(cells);
    const state = stateFromBoard(seed, profile, cells, blocked, shared, final);
    if (best == null || opportunity > best.opportunity) best = { state, opportunity };
    if (best.opportunity >= 8 && attempt >= 8) break;
  }
  if (best == null) throw new Error('exhausted');
  return best.state;
}

function generateNearGroups(seed: number, profile: WomboProfile, shared: boolean, final = false): WomboState {
  const scan = final ? scanFinalWomboGroups : shared ? scanSharedWomboGroups : scanWomboGroups;
  const rng = new Pcg32();
  rng.seed32(seed);
  let best: { state: WomboState; opportunity: number; completing: number; regions: number } | null =
    null;
  let lastReason = 'exhausted';
  for (let attempt = 1; attempt <= WOMBO_GENERATION_ATTEMPTS; attempt++) {
    const blocked = sampleCells(rng, profile.obstacleCount, new Set()).sort((a, b) =>
      a.row !== b.row ? a.row - b.row : a.column - b.column,
    );
    const blockedKeysSet = new Set(blocked.map((cell) => `${cell.row},${cell.column}`));
    const cells = emptyCells();
    const shapeCounts = [0, 0, 0];
    let remaining = profile.occupiedCount;
    for (let group = 0; group < profile.nearGroupCount; group++) {
      if (remaining < 3) break;
      const shape = SHAPES[group % 3]!;
      if (plantNearGroup(rng, cells, blockedKeysSet, shape, group % 4, scan)) {
        remaining -= 3;
        shapeCounts[group % 3]! += 3;
      }
    }
    if (!fillPairsThenSingles(rng, cells, blockedKeysSet, remaining, shapeCounts, scan)) {
      lastReason = 'fill';
      continue;
    }
    assignShiftDirections(cells, blockedKeysSet);
    if (scan(cells).groups.length > 0) {
      lastReason = 'starting_group';
      continue;
    }
    const metrics = measureOpportunity(cells, blocked, scan);
    if (metrics.completingCells < profile.minCompletingCells) {
      lastReason = 'completing';
      continue;
    }
    if (metrics.regions < profile.minOpportunityRegions) {
      lastReason = 'regions';
      continue;
    }
    if (metrics.legalEmpties < profile.minLegalEmpties) {
      lastReason = 'empties';
      continue;
    }
    if (metrics.completingCells < 2) {
      lastReason = 'single_choice';
      continue;
    }
    const state = stateFromBoard(seed, profile, cells, blocked, shared, final);
    const preview =
      profile.layout === 'chainGroups'
        ? previewWomboChains(state)
        : { bestWaves: 0, chainMoves: 0, explodingMoves: 0 };
    const rankedScore =
      profile.layout === 'chainGroups'
        ? metrics.score + 40 * preview.bestWaves + 8 * preview.chainMoves
        : metrics.score;
    if (best == null || rankedScore > best.opportunity) {
      best = {
        state,
        opportunity: rankedScore,
        completing: metrics.completingCells,
        regions: metrics.regions,
      };
    }
    const chainReady = profile.layout !== 'chainGroups' || preview.bestWaves >= 3;
    if (
      chainReady &&
      best.completing >= profile.minCompletingCells + 2 &&
      best.regions >= profile.minOpportunityRegions &&
      attempt >= 8
    ) {
      break;
    }
  }
  if (best == null) throw new Error(lastReason);
  return best.state;
}

export function generateWomboChallenge(
  seed: number,
  profile: WomboProfile = WOMBO_DEFAULT_PROFILE,
): WomboState {
  if (!Number.isInteger(seed) || seed < 0 || seed > 0xffffffff) {
    throw new Error('seed');
  }
  return generateWithGeometry(seed, profile, false);
}

/** Offline v3 candidate. Existing endpoint remains v1-pinned. */
export function generateSharedWomboChallenge(seed: number, profile: WomboProfile): WomboState {
  if (!Number.isInteger(seed) || seed < 0 || seed > 0xffffffff) throw new Error('seed');
  return generateWithGeometry(seed, profile, true);
}

/** New obstacle-free profile, with immutable v4 identity. */
export function generateFinalWomboChallenge(seed: number): WomboState {
  if (!Number.isInteger(seed) || seed < 0 || seed > 0xffffffff) throw new Error('seed');
  return generateWithGeometry(seed, WOMBO_FINAL_PROFILE, true, true);
}

function generateWithGeometry(seed: number, profile: WomboProfile, shared: boolean, final = false): WomboState {
  if (profile.layout === 'nearGroups' || profile.layout === 'chainGroups') {
    return generateNearGroups(seed, profile, shared, final);
  }
  return generateScatter(seed, profile, shared, final);
}

export function previewWomboChains(state: WomboState): {
  bestWaves: number;
  chainMoves: number;
  explodingMoves: number;
} {
  let bestWaves = 0;
  let chainMoves = 0;
  let explodingMoves = 0;
  let tried = 0;
  for (let offer = 0; offer < 3; offer++) {
    const slot = state.offers[offer]!;
    const piece = pieceOrNull(slot);
    if (piece == null || !isSelectable(slot)) continue;
    for (let row = 0; row < 8; row++) {
      for (let column = 0; column < 8; column++) {
        if (
          !canPlaceAt({
            boardSize: 8,
            cells: state.cells,
            blocked: state.blocked,
            piece,
            tap: { row, column },
          })
        ) {
          continue;
        }
        const probe = state.cells.map((boardRow) => [...boardRow]);
        probe[row]![column] = piece;
        if (!sharedIdentity(state) && scanWomboGroups(probe).groups.length === 0) continue;
        tried += 1;
        const applied = applyWomboCoreMove(state, {
          offerIndex: offer as 0 | 1 | 2,
          tap: { row, column },
        });
        if (applied.ok) {
          if (applied.waveCount > 0) explodingMoves += 1;
          if (applied.waveCount >= 2) chainMoves += 1;
          if (applied.waveCount > bestWaves) bestWaves = applied.waveCount;
        }
        if (tried >= 24 && bestWaves >= 2) {
          return { bestWaves, chainMoves, explodingMoves };
        }
      }
    }
  }
  return { bestWaves, chainMoves, explodingMoves };
}

export function applyWomboPlayMove(state: WomboState, move: Move): WomboMoveResult {
  if (state.rulesetId !== WOMBO_RULESET_ID) return { ok: false, kind: 'unsafe', reason: 'legacyWomboIdentityRequired', state };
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

/** Index-addressed row source, matching Dart generateCelestialFlowRow.
 * This is the arcade seed stream, NOT ranked's private HMAC plan. */
export function sharedWomboRow(seed: number, rowIndex: number): readonly (Piece | null)[] {
  if (!Number.isSafeInteger(seed) || seed < 0 || seed > 0xffffffff ||
      !Number.isSafeInteger(rowIndex) || rowIndex < 0) throw new Error('invalid_wombo_row_index');
  const rng = new Pcg32();
  rng.seed32(createHash('sha256').update(`pzd.celestial-flow.row.v1:${seed}:8:${rowIndex}`).digest().readUInt32BE(0));
  const columns = Array.from({ length: 8 }, (_, i) => i);
  shuffle(rng, columns);
  const occupied = new Set(columns.slice(0, 6 + rng.randBound(2)));
  const row: (Piece | null)[] = Array.from({ length: 8 }, () => null);
  for (let c = 0; c < 8; c++) {
    if (!occupied.has(c)) continue;
    const shapes = SHAPES.filter(shape => c < 2 || row[c - 1]?.shape !== shape || row[c - 2]?.shape !== shape);
    row[c] = freezePiece({ shape: shapes[rng.randBound(shapes.length)]!, direction: DIRECTIONS[rng.randBound(4)]! });
  }
  return Object.freeze(row);
}

export type SharedWomboCelestialState = Readonly<{
  board: WomboState;
  queue: readonly (readonly (Piece | null)[])[];
  nextRowIndex: number;
}>;
export type SharedWomboRowEvent = Readonly<{
  entered: readonly (Piece | null)[];
  exited: readonly (Piece | null)[];
  exitedBlocked: readonly Coordinate[];
  after: SharedWomboCelestialState;
}>;
export type SharedWomboCelestialResult =
  | Readonly<{ ok: true; state: SharedWomboCelestialState; move: WomboMoveApplied; rows: readonly SharedWomboRowEvent[]; preFlowWaves: number }>
  | Readonly<{ ok: false; state: SharedWomboCelestialState; reason: string }>;

function freezeSharedEnvelope(board: WomboState, queue: readonly (readonly (Piece | null)[])[], nextRowIndex: number): SharedWomboCelestialState {
  if (!sharedIdentity(board) || queue.length !== CELESTIAL_QUEUE_DEPTH ||
      queue.some(row => row.length !== 8) || !Number.isSafeInteger(nextRowIndex) ||
      nextRowIndex < queue.length) throw new Error('invalid_shared_wombo_envelope');
  return Object.freeze({ board, queue: freezeCells(queue), nextRowIndex });
}

/** Candidate-only start; legacy replay registry does not call this. */
export function startSharedWomboCelestial(seed: number, profile: WomboProfile): SharedWomboCelestialState {
  const board = generateSharedWomboChallenge(seed, profile);
  if (!hasLegal(board) || scanSharedWomboGroups(board.cells).groups.length > 0) throw new Error('invalid_shared_wombo_start');
  return freezeSharedEnvelope(board, Array.from({ length: CELESTIAL_QUEUE_DEPTH }, (_, i) => sharedWomboRow(seed, i)), CELESTIAL_QUEUE_DEPTH);
}

/** Same FIFO transport and group bonuses, final geometry epoch. */
export function startFinalWomboCelestial(seed: number, extendedBonus = false): SharedWomboCelestialState {
  const generated = generateFinalWomboChallenge(seed);
  const board = extendedBonus ? freezeState({ ...generated,
    rulesetId: WOMBO_EXTENDED_RULESET_ID, rulesetVersion: WOMBO_EXTENDED_RULESET_VERSION,
  }) : generated;
  if (!hasLegal(board) || scanFinalWomboGroups(board.cells).groups.length > 0) throw new Error('invalid_final_wombo_start');
  return freezeSharedEnvelope(board, Array.from({ length: CELESTIAL_QUEUE_DEPTH }, (_, i) => sharedWomboRow(seed, i)), CELESTIAL_QUEUE_DEPTH);
}

/** New Wombo epoch; initial v5 layout/offers and bonus economy are unchanged. */
export function startRefillWomboCelestial(seed: number): SharedWomboCelestialState {
  const prior = startFinalWomboCelestial(seed, true);
  return freezeSharedEnvelope(freezeState({ ...prior.board,
    rulesetId: WOMBO_REFILL_RULESET_ID, rulesetVersion: WOMBO_REFILL_RULESET_VERSION,
    generatorId: WOMBO_REFILL_GENERATOR_ID,
  }), prior.queue, prior.nextRowIndex);
}

function resolveSharedSeam(board: WomboState, cells: readonly (readonly (Piece | null)[])[], blocked: readonly Coordinate[]): WomboMoveApplied {
  const sample = freezePiece({ shape: 'circle', direction: 'up' });
  const temporary = freezeState({
    ...board, cells: emptyCells(), blocked, offers: [live(sample), live(sample), live(sample)],
    futurePieces: [], score: 0, turnsUsed: 0, moveLimit: 1, status: 'in_progress',
  });
  const result = resolveApplied(temporary, {
    ok: true, kind: 'applied', before: carrier(temporary), placedPiece: sample,
    landing: freezeCoord(0, 0), offerIndex: 0, cells, turnsUsed: 1, score: 0,
    offerConsumption: { kind: 'deferred', offerIndex: 0 },
  }, true);
  if (!result.ok) throw new Error('shared_wombo_seam_' + result.reason);
  return result;
}

/** Whole placement + all base waves + FIFO row/seam waves. No player identity, no
 * network or XP mutation; bounds reject atomically rather than trim rewards. */
export function applySharedWomboCelestialMove(
  state:SharedWomboCelestialState,move:Move,
  // Worker-only optimization: presentation continues to request full trace
  // by default. The identical resolver/bonus/limits are used in either mode.
  captureRowTrace=true,
):SharedWomboCelestialResult {
  const fail = (reason: string): SharedWomboCelestialResult => ({ ok: false, state, reason });
  try {
    freezeSharedEnvelope(state.board, state.queue, state.nextRowIndex);
    const base = applyWomboCoreMove(refillBeforeMove(state.board), move);
    if (!base.ok) return fail(base.reason);
    const before = state.board;
    const after = base.state;
    let cells = after.cells, blocked = after.blocked, queue = state.queue, nextRowIndex = state.nextRowIndex;
    const waves = [...base.waves];
    const rowEvents: SharedWomboRowEvent[] = [];
    let enteredRows=0;
    let pending = waves.reduce((n, wave) => n + wave.matchedGroups.length, 0);
    let scoreDelta = base.scoreDelta;
    const add = (a: number, b: number) => checkedNonNegAdd(a, b, () => { throw new Error('scoreOverflow'); });
    while (pending > 0) {
      if (enteredRows >= CELESTIAL_MAX_ROWS_PER_TURN ||
          enteredRows + pending > CELESTIAL_MAX_ROWS_PER_TURN) return fail('waveBoundExceeded');
      pending--;
      const entered = queue[0]!;
      const exited = cells[7]!;
      const exitedBlocked = blocked.filter(coord => coord.row === 7);
      cells = freezeCells([entered, ...cells.slice(0, 7)]);
      blocked = Object.freeze(blocked.filter(coord => coord.row < 7)
        .map(coord => freezeCoord(coord.row + 1, coord.column)));
      queue = freezeCells([...queue.slice(1), sharedWomboRow(before.seed, nextRowIndex)]);
      nextRowIndex++;
      enteredRows++;
      if(captureRowTrace)rowEvents.push(Object.freeze({
        entered, exited, exitedBlocked: Object.freeze(exitedBlocked),
        after: freezeSharedEnvelope(freezeState({ ...after, cells, blocked }), queue, nextRowIndex),
      }));
      const seam = resolveSharedSeam(after, cells, blocked);
      for (const local of seam.waves) {
        if (waves.length >= CELESTIAL_MAX_WAVES_PER_TURN) return fail('waveBoundExceeded');
        const waveIndex = waves.length + 1;
        const delta = local.matchedGroups.reduce((n, group) => n + womboGroupScore(group.groupSize, waveIndex), 0);
        scoreDelta = add(scoreDelta, delta);
        waves.push(Object.freeze({ ...local, waveIndex, scoreDelta: delta }));
        pending += local.matchedGroups.length;
      }
      cells = seam.state.cells;
    }
    if ((finalIdentity(before) ? scanFinalWomboGroups : scanSharedWomboGroups)(cells).groups.length > 0) return fail('invalidFinalState');
    const bonus = bonusMovesForWaves(waves.length, before.rulesetId === WOMBO_EXTENDED_RULESET_ID || refillIdentity(before));
    const moveLimit = add(before.moveLimit, bonus);
    const probe = freezeState({ ...after, cells, blocked, moveLimit, status: 'in_progress',
      score: add(before.score, scoreDelta), bonusMovesGranted: add(before.bonusMovesGranted, bonus),
      bestWaveCount: Math.max(before.bestWaveCount, waves.length) });
    const board = freezeState({ ...probe, status: probe.turnsUsed >= moveLimit || !hasLegal(probe) ? 'ended' : 'in_progress' });
    const result: WomboMoveApplied = Object.freeze({
      ok: true, landing: base.landing, turnsUsed: base.turnsUsed, scoreDelta, waveCount: waves.length,
      bonusMovesAwarded: bonus, comboLevel: comboLevel(waves.length), waves: Object.freeze(waves), state: board,
    });
    return Object.freeze({ ok: true, state: freezeSharedEnvelope(board, queue, nextRowIndex),
      move: result, rows: Object.freeze(rowEvents), preFlowWaves: base.waves.length });
  } catch {
    return fail('resolutionCorrupt');
  }
}


/** Deterministic offline completion replay. This does not admit new requests to
 * the old completion endpoint, nor grant a receipt or XP. */
export function replaySharedWomboCelestial(seed: number, moves: readonly Move[], profile: WomboProfile) {
  let state = startSharedWomboCelestial(seed, profile);
  for (const move of moves) {
    if (state.board.status === 'ended') return { ok: false as const, reason: 'game_ended', state };
    const out = applySharedWomboCelestialMove(state, move);
    if (!out.ok) return out;
    state = out.state;
  }
  return { ok: true as const, state };
}

/** Pure final v4 replay. Legacy v3 proofs retain their original generator. */
export function replayFinalWomboCelestial(seed: number, moves: readonly Move[], extendedBonus = false) {
  let state = startFinalWomboCelestial(seed, extendedBonus);
  for (const move of moves) {
    if (state.board.status === 'ended') return { ok: false as const, reason: 'game_ended', state };
    const out = applySharedWomboCelestialMove(state, move);
    if (!out.ok) return out;
    state = out.state;
  }
  return { ok: true as const, state };
}


/** Pure new-epoch replay; a runtime worker must pace long transcripts. */
export function replayRefillWomboCelestial(seed: number, moves: readonly Move[]) {
  let state = startRefillWomboCelestial(seed);
  for (const move of moves) {
    if (state.board.status === 'ended') return { ok: false as const, reason: 'game_ended', state };
    const out = applySharedWomboCelestialMove(state, move);
    if (!out.ok) return out;
    state = out.state;
  }
  return { ok: true as const, state };
}
