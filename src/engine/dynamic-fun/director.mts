/**
 * PZD-64 Phase 1C — TypeScript port of the owner-approved Dart Dynamic Fun
 * Director (Practice candidate E, `practice_dynamic_fun_director.dart`).
 *
 * Constants, evaluation order, integer truncation and tie-breaks mirror the
 * Dart reference exactly. Transcendentals use dfd-math.v1 (canonical-math).
 * Parity is proven by Dart↔TS fixtures, not by reading the code.
 */
import { Pcg32 } from '../../generator.mts';
import {
  applyMove,
  freezeState,
  parseInitialGameState,
  stateToJson,
  statesEqual,
  type Coordinate,
  type Direction,
  type GameState,
  type MoveApplied,
  type OfferSlot,
  type Piece,
  type Shape,
} from '../core001v3/index.mts';
import { emptyPlayableCount, hasOrthogonalRun } from '../core001v3/board.mts';
import { landingCoordinate } from '../core001v3/placement.mts';
import { applyGeometricProbeMove, applyFinalGeometricProbeMove } from '../core001v3/resolution.mts';
import { hasGeometricMatch, scanGeometricPieceGroups, hasGeometricMatchV2, scanGeometricPieceGroupsV2 } from '../shared/geometric-piece.mts';
import {
  comboUtilityMilli,
  dartRound,
  DFD_LN2,
  fatigueWeight,
  fdlibmExp,
  fdlibmLog,
  idiv,
} from './canonical-math.mts';

export const SHAPES: readonly Shape[] = ['circle', 'diamond', 'triangle'];
export const DIRECTIONS: readonly Direction[] = ['up', 'right', 'down', 'left'];

export const DYN_FUN_SCALE = 1000;
export const DENSITY_COMPARABILITY = 2;
export const FATIGUE_HISTORY = 8;

export type DfdSupply = Readonly<{
  sessionSeed: number;
  cycleIndex: number;
  remainingPool: readonly Piece[];
  recentShapes: readonly Shape[];
  generatedCount: number;
}>;

type DifficultyParams = Readonly<{
  betaMilli: number;
  epsilonMilli: number;
  entropyTargetMilli: number;
}>;

const EASY: DifficultyParams = { betaMilli: 2500, epsilonMilli: 200, entropyTargetMilli: 800 };
const MEDIUM: DifficultyParams = { betaMilli: 1800, epsilonMilli: 300, entropyTargetMilli: 850 };
const HARD: DifficultyParams = { betaMilli: 1200, epsilonMilli: 400, entropyTargetMilli: 900 };

function paramsForBoard(boardSize: number): DifficultyParams {
  if (boardSize === 5) return EASY;
  if (boardSize === 6) return MEDIUM;
  return HARD;
}

function u32(...parts: number[]): number {
  let acc = 0;
  for (const p of parts) acc ^= p;
  return acc >>> 0;
}

export function domainSeed(seed: number): number {
  return u32(seed, 0xdf64e001);
}

export function probeSeed(seed: number, candidate: number): number {
  return u32(seed, 0xdf50 ^ (candidate * 0x9e3779b9));
}

export function poolSeed(sessionSeed: number, cycleIndex: number): number {
  return u32(sessionSeed, 0xdf900101, cycleIndex * 0x9e3779b9);
}

export function sampleSeed(
  sessionSeed: number,
  turnsUsed: number,
  offerIndex: number,
  generatedCount: number,
): number {
  return u32(
    sessionSeed,
    0xdf5a3700,
    turnsUsed * 0x9e3779b9,
    offerIndex * 0x85ebca6b,
    generatedCount * 0xc2b2ae35,
  );
}

function seeded(seed: number): Pcg32 {
  const rng = new Pcg32();
  rng.seed32(seed);
  return rng;
}

function clampMilli(v: number): number {
  if (v < 0) return 0;
  if (v > DYN_FUN_SCALE) return DYN_FUN_SCALE;
  return v;
}

function clampInt(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v;
}

export function piecesEqual(a: Piece, b: Piece): boolean {
  return a.shape === b.shape && a.direction === b.direction;
}

export function regularCatalog12(): Piece[] {
  const out: Piece[] = [];
  for (const shape of SHAPES) {
    for (const direction of DIRECTIONS) out.push(Object.freeze({ shape, direction }));
  }
  return out;
}

export function buildPermutationPool(sessionSeed: number, cycleIndex: number): Piece[] {
  const pool = regularCatalog12();
  const rng = seeded(poolSeed(sessionSeed, cycleIndex));
  for (let i = pool.length - 1; i > 0; i--) {
    const j = rng.randBound(i + 1);
    const tmp = pool[i]!;
    pool[i] = pool[j]!;
    pool[j] = tmp;
  }
  return pool;
}

function ensurePoolInventory(supply: DfdSupply): DfdSupply {
  if (supply.remainingPool.length > 0) return supply;
  const nextCycle = supply.cycleIndex + 1;
  return {
    ...supply,
    cycleIndex: nextCycle,
    remainingPool: buildPermutationPool(supply.sessionSeed, nextCycle),
  };
}

function pushRecent(recent: readonly Shape[], shape: Shape): Shape[] {
  const next = [...recent, shape];
  if (next.length <= FATIGUE_HISTORY) return next;
  return next.slice(next.length - FATIGUE_HISTORY);
}

// ---------------------------------------------------------------------------
// Match-group combo counting (mirrors Dart `scanMatchGroups`)
// ---------------------------------------------------------------------------

type Cells = readonly (readonly (Piece | null)[])[];

export function scanMatchGroups(cells: Cells): { cleared: Set<string>; groups: number } {
  const size = cells.length;
  const runs: string[][] = [];
  for (let row = 0; row < size; row++) {
    let column = 0;
    while (column < size) {
      const piece = cells[row]![column];
      if (piece === null || piece === undefined) {
        column += 1;
        continue;
      }
      let end = column + 1;
      while (end < size) {
        const next = cells[row]![end];
        if (next === null || next === undefined || next.shape !== piece.shape) break;
        end += 1;
      }
      if (end - column >= 3) {
        const run: string[] = [];
        for (let i = column; i < end; i++) run.push(`${row},${i}`);
        runs.push(run);
      }
      column = end;
    }
  }
  for (let column = 0; column < size; column++) {
    let row = 0;
    while (row < size) {
      const piece = cells[row]![column];
      if (piece === null || piece === undefined) {
        row += 1;
        continue;
      }
      let end = row + 1;
      while (end < size) {
        const next = cells[end]![column];
        if (next === null || next === undefined || next.shape !== piece.shape) break;
        end += 1;
      }
      if (end - row >= 3) {
        const run: string[] = [];
        for (let i = row; i < end; i++) run.push(`${i},${column}`);
        runs.push(run);
      }
      row = end;
    }
  }
  const parent = runs.map((_, i) => i);
  const find = (i: number): number => {
    while (parent[i] !== i) {
      parent[i] = parent[parent[i]!]!;
      i = parent[i]!;
    }
    return i;
  };
  const owners = new Map<string, number>();
  for (let r = 0; r < runs.length; r++) {
    for (const key of runs[r]!) {
      const prior = owners.get(key);
      if (prior === undefined) owners.set(key, r);
      else {
        const ra = find(prior);
        const rb = find(r);
        if (ra !== rb) parent[rb] = ra;
      }
    }
  }
  const roots = new Set<number>();
  for (let i = 0; i < runs.length; i++) roots.add(find(i));
  return { cleared: new Set(owners.keys()), groups: roots.size };
}

/**
 * Independent match groups per physical wave, reconstructed from the
 * authoritative v3 wave trace (pre-clear board of each wave).
 */
type DfdGeometry = Readonly<{ apply: typeof applyMove; hasMatch: typeof hasOrthogonalRun; scan: typeof scanMatchGroups }>;
const legacyGeometry: DfdGeometry = { apply: applyMove, hasMatch: hasOrthogonalRun, scan: scanMatchGroups };
const finalGeometry: DfdGeometry = { apply: applyFinalGeometricProbeMove, hasMatch: hasGeometricMatchV2, scan: scanGeometricPieceGroupsV2 };
const sharedGeometry: DfdGeometry = { apply: applyGeometricProbeMove, hasMatch: hasGeometricMatch, scan: scanGeometricPieceGroups };

export function waveMatchGroupCounts(
  before: GameState,
  piece: Piece,
  applied: MoveApplied,
): number[] {
  return waveCountsWithGeometry(before, piece, applied, legacyGeometry);
}

function waveCountsWithGeometry(before: GameState, piece: Piece, applied: MoveApplied, geometry: DfdGeometry): number[] {
  const board: (Piece | null)[][] = before.cells.map((row) => [...row]);
  board[applied.landing.row]![applied.landing.column] = piece;
  const counts: number[] = [];
  for (const wave of applied.waves) {
    const scan = geometry.scan(board);
    if (scan.cleared.size !== wave.cleared.length) {
      throw new Error('match_group_trace_mismatch');
    }
    for (const c of wave.cleared) {
      if (!scan.cleared.has(`${c.row},${c.column}`)) {
        throw new Error('match_group_trace_mismatch');
      }
      board[c.row]![c.column] = null;
    }
    for (const m of wave.moved) board[m.from.row]![m.from.column] = null;
    for (const m of wave.moved) {
      board[m.to.row]![m.to.column] = Object.freeze({ shape: m.shape, direction: m.direction });
    }
    counts.push(scan.groups);
  }
  return counts;
}

function comboCountOf(before: GameState, piece: Piece, applied: MoveApplied, geometry: DfdGeometry): number {
  let total = 0;
  for (const g of waveCountsWithGeometry(before, piece, applied, geometry)) total += g;
  return total;
}

// ---------------------------------------------------------------------------
// Board helpers
// ---------------------------------------------------------------------------

function isBlocked(state: GameState, row: number, column: number): boolean {
  return state.blocked.some((b) => b.row === row && b.column === column);
}

function shapeCounts(state: GameState): Map<Shape, number> {
  const counts = new Map<Shape, number>(SHAPES.map((s) => [s, 0]));
  for (const row of state.cells) {
    for (const cell of row) {
      if (cell !== null) counts.set(cell.shape, (counts.get(cell.shape) ?? 0) + 1);
    }
  }
  return counts;
}

function nearMatchScore(state: GameState, shape: Shape): number {
  const cells = state.cells;
  const size = state.boardSize;
  let score = 0;
  for (let row = 0; row < size; row++) {
    for (let col = 0; col < size - 1; col++) {
      const a = cells[row]![col];
      const b = cells[row]![col + 1];
      if (a?.shape === shape && b?.shape === shape) {
        if (col > 0 && cells[row]![col - 1] === null) score += 3;
        if (col + 2 < size && cells[row]![col + 2] === null) score += 3;
        score += 1;
      }
    }
  }
  for (let col = 0; col < size; col++) {
    for (let row = 0; row < size - 1; row++) {
      const a = cells[row]![col];
      const b = cells[row + 1]![col];
      if (a?.shape === shape && b?.shape === shape) {
        if (row > 0 && cells[row - 1]![col] === null) score += 3;
        if (row + 2 < size && cells[row + 2]![col] === null) score += 3;
        score += 1;
      }
    }
  }
  return score * 20;
}

function shapeBoardPotential(state: GameState, shape: Shape): number {
  const counts = shapeCounts(state);
  const playable = state.boardSize * state.boardSize - state.blocked.length;
  const n = counts.get(shape) ?? 0;
  const density = playable <= 0 ? 0 : idiv(n * DYN_FUN_SCALE, playable);
  const near = nearMatchScore(state, shape);
  return clampMilli(idiv(density, 2) + near);
}

function pairCount(cells: Cells): number {
  const size = cells.length;
  let n = 0;
  for (let row = 0; row < size; row++) {
    for (let col = 0; col < size - 1; col++) {
      const a = cells[row]![col];
      const b = cells[row]![col + 1];
      if (a && b && a.shape === b.shape) n += 1;
    }
  }
  for (let col = 0; col < size; col++) {
    for (let row = 0; row < size - 1; row++) {
      const a = cells[row]![col];
      const b = cells[row + 1]![col];
      if (a && b && a.shape === b.shape) n += 1;
    }
  }
  return n;
}

/** Mirrors Dart `_setupPotential` (practice_adaptive_supply.dart). */
function setupPotential(before: GameState, after: GameState): number {
  const cells = after.cells;
  const size = after.boardSize;
  let score = 0;
  for (let row = 0; row < size; row++) {
    for (let col = 0; col < size - 1; col++) {
      const a = cells[row]![col];
      const b = cells[row]![col + 1];
      if (!a || !b || a.shape !== b.shape) continue;
      if (col > 0 && cells[row]![col - 1] === null) score += 2;
      if (col + 2 < size && cells[row]![col + 2] === null) score += 2;
      const left = col > 0 ? cells[row]![col - 1] : null;
      const right = col + 2 < size ? cells[row]![col + 2] : null;
      const leftMore = left !== null && left !== undefined && left.shape === a.shape;
      const rightMore = right !== null && right !== undefined && right.shape === a.shape;
      if (!leftMore && !rightMore) score += 1;
    }
  }
  for (let col = 0; col < size; col++) {
    for (let row = 0; row < size - 1; row++) {
      const a = cells[row]![col];
      const b = cells[row + 1]![col];
      if (!a || !b || a.shape !== b.shape) continue;
      if (row > 0 && cells[row - 1]![col] === null) score += 2;
      if (row + 2 < size && cells[row + 2]![col] === null) score += 2;
      const up = row > 0 ? cells[row - 1]![col] : null;
      const down = row + 2 < size ? cells[row + 2]![col] : null;
      const upMore = up !== null && up !== undefined && up.shape === a.shape;
      const downMore = down !== null && down !== undefined && down.shape === a.shape;
      if (!upMore && !downMore) score += 1;
    }
  }
  if (emptyPlayableCount(after.cells, after.blocked) >= 3) score += 1;
  if (pairCount(after.cells) > pairCount(before.cells)) score += 3;
  return score;
}

function occupiedRegularCount(state: GameState): number {
  let n = 0;
  for (const row of state.cells) for (const cell of row) if (cell !== null) n += 1;
  return n;
}

function occupancyRatio(state: GameState): number {
  const playable = state.boardSize * state.boardSize - state.blocked.length;
  if (playable <= 0) return 0;
  return occupiedRegularCount(state) / playable;
}

type CategoryWeights = Readonly<{ action: number; setup: number; surprise: number; freedom: number }>;

function adaptCategoryWeights(settled: GameState): CategoryWeights {
  const occ = occupancyRatio(settled);
  let action = 30;
  let setup = 35;
  let surprise = 15;
  let freedom = 20;
  if (occ < 0.35) {
    setup += 12;
    action -= 6;
    freedom += 2;
    surprise -= 4;
  } else if (occ > 0.65) {
    action += 12;
    setup -= 8;
    surprise += 2;
    freedom -= 4;
  }
  action = clampInt(action, 5, 60);
  setup = clampInt(setup, 5, 60);
  surprise = clampInt(surprise, 5, 40);
  freedom = clampInt(freedom, 5, 40);
  const s = action + setup + surprise + freedom;
  if (s <= 0) return { action: 30, setup: 35, surprise: 15, freedom: 20 };
  const a = idiv(action * 100, s);
  const b = idiv(setup * 100, s);
  const c = idiv(surprise * 100, s);
  return { action: a, setup: b, surprise: c, freedom: 100 - a - b - c };
}

function recentRepetitionCostMilli(shape: Shape, recent: readonly Shape[]): number {
  if (recent.length === 0) return 0;
  let cost = 0.0;
  let norm = 0.0;
  for (let age = 0; age < recent.length; age++) {
    const shapeAt = recent[recent.length - 1 - age];
    const w = fatigueWeight(age);
    norm += w;
    if (shapeAt === shape) cost += w;
  }
  if (norm <= 0) return 0;
  return clampMilli(dartRound((cost / norm) * DYN_FUN_SCALE));
}

// ---------------------------------------------------------------------------
// Piece features
// ---------------------------------------------------------------------------

export type PieceFeatures = Readonly<{
  piece: Piece;
  legal: number;
  actionValue: number;
  setupValue: number;
  directionalValue: number;
  strategicChoiceValue: number;
  boardPotential: number;
  immediateClear: boolean;
  comboUtility: number;
  cascadeUtility: number;
  altPlacements: number;
}>;

function cappedComboUtilityMilli(k: number): number {
  const capped = k < 0 ? 0 : k > 5 ? 5 : k;
  return comboUtilityMilli(capped);
}

function withOffer(state: GameState, index: number, piece: Piece): OfferSlot[] {
  return state.offers.map((slot, o) =>
    o === index ? { kind: 'piece' as const, shape: piece.shape, direction: piece.direction } : slot,
  );
}

function evaluatePieceFeatures(
  settled: GameState,
  fillOfferIndex: number,
  piece: Piece,
  geometry: DfdGeometry,
): PieceFeatures {
  const probe = freezeState({
    ...settled,
    offers: withOffer(settled, fillOfferIndex, piece) as unknown as GameState['offers'],
    status: 'in_progress',
    terminalReason: null,
  });

  let legal = 0;
  let clearSlots = 0;
  let combo2 = 0;
  let combo3 = 0;
  let bestCombo = 0;
  let bestCascade = 0;
  let bestImmediate = 0;
  let bestSetup = 0;
  let crossColor = 0;
  let meaningful = 0;

  // Final geometry resolves identical landings identically for the same
  // immutable probe and selected offer. Count every legal tap as before;
  // avoid repeating cascade, trace and setup work for the same landing.
  // Keep the historical selectors on their original evaluation path.
  type Evaluation = Readonly<{ combo: number; cascadeDepth: number; immediate: number; setup: number }>;
  const byLanding = geometry === finalGeometry ? new Map<number, Evaluation | null>() : null;
  for (let row = 0; row < probe.boardSize; row++) {
    for (let col = 0; col < probe.boardSize; col++) {
      if (isBlocked(probe, row, col)) continue;
      if (probe.cells[row]![col] !== null) continue;
      const tap = { row, column: col };
      const landing = byLanding === null ? tap : landingCoordinate(probe, piece, tap);
      const key = landing.row * probe.boardSize + landing.column;
      let evaluation = byLanding?.get(key);
      if (evaluation === undefined) {
        const result = geometry.apply(probe, {
          offerIndex: fillOfferIndex as 0 | 1 | 2,
          tap,
        });
        if (result.kind !== 'applied') {
          evaluation = null;
        } else {
          const combo = comboCountOf(probe, piece, result, geometry);
          const cascadeDepth = result.waves.length;
          evaluation = {
            combo,
            cascadeDepth,
            immediate: cappedComboUtilityMilli(combo) + cascadeDepth * 80 + idiv(result.scoreDelta, 80),
            setup: setupPotential(probe, result.finalState),
          };
        }
        byLanding?.set(key, evaluation);
      }
      if (evaluation === null) continue;
      legal += 1;
      const { combo, cascadeDepth, immediate, setup } = evaluation;
      if (immediate > bestImmediate) bestImmediate = immediate;
      if (combo > bestCombo) bestCombo = combo;
      if (cascadeDepth > bestCascade) bestCascade = cascadeDepth;
      if (combo >= 1) {
        clearSlots += 1;
        meaningful += 1;
      }
      if (combo >= 2) combo2 += 1;
      if (combo >= 3) combo3 += 1;
      if (cascadeDepth >= 2) crossColor += 1;
      if (setup > bestSetup) bestSetup = setup;
      if (setup >= 4 && combo === 0) meaningful += 1;
    }
  }

  return {
    piece,
    legal,
    actionValue: clampMilli(clearSlots * 40 + combo2 * 80 + combo3 * 120 + idiv(bestImmediate, 2)),
    setupValue: clampMilli(bestSetup * 35 + (legal > 0 && clearSlots === 0 ? 120 : 0)),
    directionalValue: clampMilli(bestCascade * 150 + crossColor * 100 + combo2 * 40),
    strategicChoiceValue: clampMilli(meaningful * 60 + legal * 8),
    boardPotential: clampMilli(shapeBoardPotential(settled, piece.shape) + legal * 5),
    immediateClear: clearSlots > 0,
    comboUtility: cappedComboUtilityMilli(bestCombo),
    cascadeUtility: clampMilli(bestCascade * 200),
    altPlacements: meaningful,
  };
}

// ---------------------------------------------------------------------------
// Selection model
// ---------------------------------------------------------------------------

function colorUtilities(
  settled: GameState,
  supply: DfdSupply,
  features: readonly PieceFeatures[],
): Map<Shape, number> {
  const counts = shapeCounts(settled);
  const playable = Math.max(1, settled.boardSize * settled.boardSize - settled.blocked.length);
  const offerShapes = new Set<Shape>();
  for (const o of settled.offers) if (o.kind === 'piece') offerShapes.add(o.shape);

  const strategic = new Map<Shape, number>(SHAPES.map((s) => [s, 0]));
  const available = new Set<Shape>();
  for (const f of features) {
    available.add(f.piece.shape);
    const v = idiv(f.actionValue + f.setupValue + f.strategicChoiceValue, 3);
    if (v > (strategic.get(f.piece.shape) ?? 0)) strategic.set(f.piece.shape, v);
  }

  const utils = new Map<Shape, number>();
  for (const shape of SHAPES) {
    if (!available.has(shape)) {
      utils.set(shape, 0);
      continue;
    }
    const dens = idiv((counts.get(shape) ?? 0) * DYN_FUN_SCALE, playable);
    const fatigue = recentRepetitionCostMilli(shape, supply.recentShapes);
    const underrep = DYN_FUN_SCALE - fatigue;
    const offerDiv = offerShapes.has(shape) ? 200 : 800;
    const exploration = 500;
    let rotationBoost = underrep;
    for (const other of SHAPES) {
      if (other === shape || !available.has(other)) continue;
      const dSelf = counts.get(shape) ?? 0;
      const dOther = counts.get(other) ?? 0;
      if (Math.abs(dSelf - dOther) <= DENSITY_COMPARABILITY) {
        const sSelf = strategic.get(shape) ?? 0;
        const sOther = strategic.get(other) ?? 0;
        if (sSelf >= 80 && sOther >= 80) {
          if (fatigue > recentRepetitionCostMilli(other, supply.recentShapes)) {
            rotationBoost = idiv(rotationBoost * 6, 5);
          }
        }
      }
    }
    const u = idiv(
      30 * (strategic.get(shape) ?? 0) +
        25 * rotationBoost +
        20 * dens +
        15 * offerDiv +
        10 * exploration,
      100,
    );
    utils.set(shape, clampMilli(u));
  }
  return utils;
}

export function softmaxMilli(scores: readonly number[], betaMilli: number): number[] {
  if (scores.length === 0) return [];
  if (scores.length === 1) return [DYN_FUN_SCALE];
  const beta = betaMilli / DYN_FUN_SCALE;
  let maxS = scores[0]!;
  for (const s of scores) if (s > maxS) maxS = s;
  const exps = scores.map((s) => fdlibmExp(beta * ((s - maxS) / DYN_FUN_SCALE)));
  let sum = 0.0;
  for (const e of exps) sum += e;
  if (sum <= 0) return scores.map(() => idiv(DYN_FUN_SCALE, scores.length));
  const out = exps.map((e) => Math.max(1, dartRound((e / sum) * DYN_FUN_SCALE)));
  let total = 0;
  for (const v of out) total += v;
  const drift = DYN_FUN_SCALE - total;
  out[0] = clampInt(out[0]! + drift, 1, DYN_FUN_SCALE);
  return out;
}

export function normalizedEntropyMilli(weights: readonly number[]): number {
  const n = weights.length;
  if (n <= 1) return 0;
  let total = 0;
  for (const w of weights) total += w;
  if (total <= 0) return 0;
  let h = 0.0;
  for (const w of weights) {
    if (w <= 0) continue;
    const p = w / total;
    h -= p * (fdlibmLog(p) / DFD_LN2);
  }
  const hMax = fdlibmLog(n) / DFD_LN2;
  if (hMax <= 0) return 0;
  return clampMilli(dartRound((h / hMax) * DYN_FUN_SCALE));
}

type Weights = Readonly<{ weights: number[]; entropyMilli: number; fellBack: boolean }>;

function hierarchicalColorWeights(
  settled: GameState,
  supply: DfdSupply,
  features: readonly PieceFeatures[],
  params: DifficultyParams,
): Weights {
  const n = features.length;
  const colorU = colorUtilities(settled, supply, features);
  const cats = adaptCategoryWeights(settled);
  const shapeList = SHAPES.filter((s) => features.some((f) => f.piece.shape === s));
  const shapeScores = shapeList.map((s) => colorU.get(s) ?? 0);
  const shapeP = softmaxMilli(shapeScores, params.betaMilli);

  const pieceU: number[] = [];
  for (const f of features) {
    const rep = recentRepetitionCostMilli(f.piece.shape, supply.recentShapes);
    const diversity = DYN_FUN_SCALE - rep;
    const u = idiv(
      cats.action * f.actionValue +
        cats.setup * f.setupValue +
        cats.surprise * f.directionalValue +
        cats.freedom * 400 +
        15 * diversity +
        10 * f.strategicChoiceValue +
        8 * f.boardPotential -
        20 * rep,
      100,
    );
    pieceU.push(clampMilli(u));
  }

  const joint: number[] = new Array<number>(n).fill(0);
  for (let si = 0; si < shapeList.length; si++) {
    const shape = shapeList[si]!;
    const idxs: number[] = [];
    for (let i = 0; i < n; i++) if (features[i]!.piece.shape === shape) idxs.push(i);
    const pShape = shapeP[si]!;
    if (idxs.length === 0) continue;
    const dirP = softmaxMilli(idxs.map((i) => pieceU[i]!), params.betaMilli);
    for (let j = 0; j < idxs.length; j++) {
      joint[idxs[j]!] = idiv(pShape * dirP[j]!, DYN_FUN_SCALE);
    }
  }

  const eps = params.epsilonMilli;
  const uniform = idiv(DYN_FUN_SCALE, n);
  const mixed = joint.map(
    (j) => idiv((DYN_FUN_SCALE - eps) * j, DYN_FUN_SCALE) + idiv(eps * uniform, DYN_FUN_SCALE),
  );
  for (let i = 0; i < n; i++) if (mixed[i]! < 1) mixed[i] = 1;
  return { weights: mixed, entropyMilli: normalizedEntropyMilli(mixed), fellBack: false };
}

function computeSelectionWeights(
  settled: GameState,
  supply: DfdSupply,
  features: readonly PieceFeatures[],
): Weights {
  const n = features.length;
  if (n === 0) return { weights: [], entropyMilli: 0, fellBack: true };
  if (n === 1) return { weights: [1], entropyMilli: 0, fellBack: false };
  const params = paramsForBoard(settled.boardSize);
  const first = hierarchicalColorWeights(settled, supply, features, params);
  if (first.entropyMilli >= params.entropyTargetMilli - 150) return first;
  if (params.betaMilli <= 800) return first;
  const softer: DifficultyParams = { ...params, betaMilli: idiv(params.betaMilli * 3, 4) };
  if (softer.betaMilli === params.betaMilli) return first;
  return hierarchicalColorWeights(settled, supply, features, softer);
}

function sampleWeighted(weights: readonly number[], rng: Pcg32): number {
  let total = 0;
  for (const w of weights) total += w;
  if (total <= 0) return rng.randBound(weights.length);
  let roll = rng.randBound(total);
  for (let i = 0; i < weights.length; i++) {
    roll -= weights[i]!;
    if (roll < 0) return i;
  }
  return weights.length - 1;
}

export type DfdPick = Readonly<{
  piece: Piece;
  poolIndex: number;
  evaluated: number;
  entropyMilli: number;
  nextSupply: DfdSupply;
}>;

/** Selects the replenishment for `fillOfferIndex` on the settled board. */
export function selectDynamicFunPiece(
  settled: GameState,
  fillOfferIndex: number,
  supply: DfdSupply,
): DfdPick {
  return selectWithGeometry(settled, fillOfferIndex, supply, legacyGeometry);
}

/** Offline candidate only; the historical selector remains unchanged. */
export function selectGeometricDynamicFunPiece(settled: GameState, fillOfferIndex: number, supply: DfdSupply): DfdPick {
  return selectWithGeometry(settled, fillOfferIndex, supply, sharedGeometry);
}

// Cache only deterministic generator work. Never cache verification,
// authorization, submitted scores, receipts or persistence operations.
// Exact key equality (not a digest) plus an entry/key bound protects against
// collisions and prevents unbounded state retention. All results are copied
// on insertion/hit so callers cannot mutate the stored choice.
const FINAL_PICK_CACHE_LIMIT = 256;
const FINAL_PICK_KEY_LIMIT = 8192;
const finalPickCache = new Map<string, DfdPick>();

function finalPickKey(settled: GameState, fillOfferIndex: number, supply: DfdSupply): string | null {
  if (![settled.boardSize, settled.moveLimit, settled.turnsUsed, settled.score,
    fillOfferIndex, supply.sessionSeed, supply.cycleIndex, supply.generatedCount].every(Number.isSafeInteger)) return null;
  if (settled.boardSize < 5 || settled.boardSize > 7 || fillOfferIndex < 0 || fillOfferIndex > 2 ||
      settled.futurePieces.length > 96 || supply.remainingPool.length > 12 ||
      supply.recentShapes.length > FATIGUE_HISTORY) return null;
  const key = JSON.stringify([stateToJson(settled), fillOfferIndex, supply.sessionSeed,
    supply.cycleIndex, supply.generatedCount,
    supply.remainingPool.map((p) => [p.shape, p.direction]), supply.recentShapes]);
  return key.length <= FINAL_PICK_KEY_LIMIT ? key : null;
}

/** Uncached final-geometry selection for parity/CPU regression tests. */
export function selectFinalGeometricDynamicFunPieceUncached(settled: GameState, fillOfferIndex: number, supply: DfdSupply): DfdPick {
  if (settled.blocked.length !== 0) throw new Error('final_geometry_blocked_board');
  return selectWithGeometry(settled, fillOfferIndex, supply, finalGeometry);
}

/** Explicit final-geometry supply selection. */
export function selectFinalGeometricDynamicFunPiece(settled: GameState, fillOfferIndex: number, supply: DfdSupply): DfdPick {
  if (settled.blocked.length !== 0) throw new Error('final_geometry_blocked_board');
  const key = finalPickKey(settled, fillOfferIndex, supply);
  if (key === null) return selectFinalGeometricDynamicFunPieceUncached(settled, fillOfferIndex, supply);
  const cached = finalPickCache.get(key);
  if (cached !== undefined) {
    finalPickCache.delete(key);
    finalPickCache.set(key, cached);
    return structuredClone(cached);
  }
  const result = selectFinalGeometricDynamicFunPieceUncached(settled, fillOfferIndex, supply);
  if (finalPickCache.size === FINAL_PICK_CACHE_LIMIT) {
    const oldest = finalPickCache.keys().next();
    if (!oldest.done) finalPickCache.delete(oldest.value);
  }
  finalPickCache.set(key, structuredClone(result));
  return result;
}

function selectWithGeometry(settled: GameState, fillOfferIndex: number, supply: DfdSupply, geometry: DfdGeometry): DfdPick {
  const ready = ensurePoolInventory(supply);
  const catalog = ready.remainingPool;
  if (catalog.length === 0) {
    const fallback = regularCatalog12();
    const rng = seeded(sampleSeed(ready.sessionSeed, settled.turnsUsed, fillOfferIndex, ready.generatedCount));
    const piece = fallback[rng.randBound(fallback.length)]!;
    return {
      piece,
      poolIndex: 0,
      evaluated: 0,
      entropyMilli: 0,
      nextSupply: {
        ...ready,
        recentShapes: pushRecent(ready.recentShapes, piece.shape),
        generatedCount: ready.generatedCount + 1,
      },
    };
  }
  if (catalog.length === 1) {
    const piece = catalog[0]!;
    return {
      piece,
      poolIndex: 0,
      evaluated: 1,
      entropyMilli: 0,
      nextSupply: {
        ...ready,
        remainingPool: [],
        recentShapes: pushRecent(ready.recentShapes, piece.shape),
        generatedCount: ready.generatedCount + 1,
      },
    };
  }
  const byPiece = geometry === finalGeometry ? new Map<string, PieceFeatures>() : null;
  const features = catalog.map((piece) => {
    const key = piece.shape + ':' + piece.direction;
    const cached = byPiece?.get(key);
    if (cached !== undefined) return cached;
    const evaluated = evaluatePieceFeatures(settled, fillOfferIndex, piece, geometry);
    byPiece?.set(key, evaluated);
    return evaluated;
  });
  const weights = computeSelectionWeights(settled, ready, features);
  const rng = seeded(sampleSeed(ready.sessionSeed, settled.turnsUsed, fillOfferIndex, ready.generatedCount));
  const idx = sampleWeighted(weights.weights, rng);
  const piece = catalog[idx]!;
  return {
    piece,
    poolIndex: idx,
    evaluated: catalog.length,
    entropyMilli: weights.entropyMilli,
    nextSupply: {
      ...ready,
      remainingPool: catalog.filter((_, i) => i !== idx),
      recentShapes: pushRecent(ready.recentShapes, piece.shape),
      generatedCount: ready.generatedCount + 1,
    },
  };
}

/** Owner-regression probability snapshot (mirrors computePracticeDynamicFunDistribution). */
export function computeDistribution(
  settled: GameState,
  supply: DfdSupply,
  fillOfferIndex: number,
): { pieces: Piece[]; weights: number[]; entropyMilli: number } {
  const ready = ensurePoolInventory(supply);
  const catalog = [...ready.remainingPool];
  if (catalog.length === 0) return { pieces: [], weights: [], entropyMilli: 0 };
  if (catalog.length === 1) return { pieces: catalog, weights: [1], entropyMilli: 0 };
  const features = catalog.map((p) => evaluatePieceFeatures(settled, fillOfferIndex, p, legacyGeometry));
  const w = computeSelectionWeights(settled, ready, features);
  return { pieces: catalog, weights: w.weights, entropyMilli: w.entropyMilli };
}

// ---------------------------------------------------------------------------
// Initial challenge generation
// ---------------------------------------------------------------------------

export type DfdBalance = Readonly<{
  boardSize: number;
  moveLimit: number;
  obstacleCount: number;
  occupiedCount: number;
}>;

function selectK<T>(rng: Pcg32, pool: readonly T[], k: number): T[] {
  const work = [...pool];
  const m = work.length;
  if (k < 0 || k > m) throw new Error('selectK bounds');
  for (let i = 0; i < k; i++) {
    const j = i + rng.randBound(m - i);
    const tmp = work[i]!;
    work[i] = work[j]!;
    work[j] = tmp;
  }
  return work.slice(0, k);
}

function drawPiece(rng: Pcg32): Piece {
  const shape = SHAPES[rng.randBound(3)]!;
  const direction = DIRECTIONS[rng.randBound(4)]!;
  return Object.freeze({ shape, direction });
}

function tryBuildBoard(
  rng: Pcg32,
  balance: DfdBalance,
  geometry: DfdGeometry,
): { blocked: Coordinate[]; cells: (Piece | null)[][] } | null {
  const all: Coordinate[] = [];
  for (let row = 0; row < balance.boardSize; row++) {
    for (let column = 0; column < balance.boardSize; column++) all.push({ row, column });
  }
  const blocked = selectK(rng, all, balance.obstacleCount).sort(
    (a, b) => a.row - b.row || a.column - b.column,
  );
  const blockedKeys = new Set(blocked.map((c) => `${c.row},${c.column}`));
  const free = all.filter((c) => !blockedKeys.has(`${c.row},${c.column}`));
  const occupied = selectK(rng, free, balance.occupiedCount);
  const grid: (Piece | null)[][] = Array.from({ length: balance.boardSize }, () =>
    new Array<Piece | null>(balance.boardSize).fill(null),
  );
  for (const cell of occupied) grid[cell.row]![cell.column] = drawPiece(rng);
  if (geometry.hasMatch(grid)) return null;
  return { blocked, cells: grid };
}

function pickInitialOffer(
  pool: readonly Piece[],
  recent: readonly Shape[],
  sessionSeed: number,
  slot: number,
): { piece: Piece; remaining: Piece[] } {
  if (pool.length === 1) return { piece: pool[0]!, remaining: [] };
  const rng = seeded(u32(sessionSeed, 0xdf111700, slot * 0x9e3779b9, pool.length * 17));
  const present = new Set(recent);
  const preferred: number[] = [];
  const other: number[] = [];
  for (let i = 0; i < pool.length; i++) {
    if (!present.has(pool[i]!.shape)) preferred.push(i);
    else other.push(i);
  }
  const bag = preferred.length > 0 ? preferred : other;
  const usePreferred = preferred.length > 0 && rng.randBound(10) < 7;
  const choices = usePreferred ? preferred : bag;
  const idx = choices[rng.randBound(choices.length)]!;
  return { piece: pool[idx]!, remaining: pool.filter((_, i) => i !== idx) };
}

export function placeholderSupply(moveLimit: number): Piece[] {
  const out: Piece[] = [];
  for (let i = 0; i < moveLimit - 1; i++) {
    out.push(Object.freeze({ shape: SHAPES[i % 3]!, direction: DIRECTIONS[i % 4]! }));
  }
  return out;
}

function buildCandidate(
  domain: Pcg32,
  balance: DfdBalance,
  sessionSeed: number,
  maxAttempts: number,
  geometry: DfdGeometry,
): { state: GameState | null; supply: DfdSupply | null; attempts: number } {
  let attempts = 0;
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    attempts += 1;
    const board = tryBuildBoard(domain, balance, geometry);
    if (board === null) continue;
    let cycle = 0;
    let pool = buildPermutationPool(sessionSeed, cycle);
    const recent: Shape[] = [];
    const initial: Piece[] = [];
    for (let slot = 0; slot < 3; slot++) {
      if (pool.length === 0) {
        cycle += 1;
        pool = buildPermutationPool(sessionSeed, cycle);
      }
      const pick = pickInitialOffer(pool, recent, sessionSeed, slot);
      initial.push(pick.piece);
      pool = pick.remaining;
      recent.push(pick.piece.shape);
    }
    const raw = {
      rulesVersion: 'core-001.v3',
      boardSize: balance.boardSize,
      moveLimit: balance.moveLimit,
      blocked: board.blocked.map((c) => [c.row, c.column]),
      cells: board.cells.map((row) => row.map((p) => (p ? { shape: p.shape, direction: p.direction } : null))),
      offers: initial.map((p) => ({ kind: 'piece', shape: p.shape, direction: p.direction })),
      futurePieces: placeholderSupply(balance.moveLimit).map((p) => ({ shape: p.shape, direction: p.direction })),
      turnsUsed: 0,
      score: 0,
      status: 'in_progress',
      terminalReason: null,
    };
    let state: GameState;
    try {
      state = parseInitialGameState(raw);
      if (!statesEqual(state, parseInitialGameState(stateToJson(state)))) continue;
    } catch {
      continue;
    }
    if (emptyPlayableCount(state.cells, state.blocked) < 1) continue;
    if (state.offers.length !== 3 || state.offers.some((o) => o.kind !== 'piece')) continue;
    if (state.futurePieces.length !== balance.moveLimit - 1) continue;
    return {
      state,
      supply: {
        sessionSeed,
        cycleIndex: cycle,
        remainingPool: pool,
        recentShapes: recent,
        generatedCount: 3,
      },
      attempts,
    };
  }
  return { state: null, supply: null, attempts };
}

function scoreInitialBoard(state: GameState, legalProbeBudget: number, probeRng: Pcg32, geometry: DfdGeometry): number {
  let score = 0;
  let probed = 0;
  let legal = 0;
  let clearAny = 0;
  let combo2 = 0;
  let combo3 = 0;
  let combo5 = 0;
  for (let offer = 0; offer < 3 && probed < legalProbeBudget; offer++) {
    const slot = state.offers[offer]!;
    if (slot.kind !== 'piece') continue;
    const piece: Piece = { shape: slot.shape, direction: slot.direction };
    for (let row = 0; row < state.boardSize && probed < legalProbeBudget; row++) {
      for (let col = 0; col < state.boardSize && probed < legalProbeBudget; col++) {
        if (isBlocked(state, row, col)) continue;
        if (state.cells[row]![col] !== null) continue;
        probed += 1;
        const result = geometry.apply(state, { offerIndex: offer as 0 | 1 | 2, tap: { row, column: col } });
        if (result.kind !== 'applied') continue;
        legal += 1;
        if (result.waves.length === 0) continue;
        clearAny += 1;
        const combo = comboCountOf(state, piece, result, geometry);
        if (combo >= 2) combo2 += 1;
        if (combo >= 3) combo3 += 1;
        if (combo >= 5) combo5 += 1;
        score += combo * 10 + result.waves.length * 3 + idiv(result.scoreDelta, 100);
      }
    }
  }
  score += probeRng.randBound(3);
  if (legal === 0) return -1000;
  if (clearAny === 0) score -= 50;
  score += combo2 * 20 + combo3 * 40 + combo5 * 80;
  return score;
}

export type DfdGenerated = Readonly<{
  state: GameState;
  supply: DfdSupply;
  attempts: number;
  score: number;
  candidateIndex: number;
}>;

/** Mirrors Dart `_generateDynamicFunCore` (256 attempts / 8 candidates / 120 probes). */
export function generateDynamicFunCore(balance: DfdBalance, seed: number): DfdGenerated | null {
  return generateWithGeometry(balance, seed, legacyGeometry);
}

export function generateGeometricDynamicFunCore(balance: DfdBalance, seed: number): DfdGenerated | null {
  return generateWithGeometry(balance, seed, sharedGeometry);
}

/** New generation epoch: no obstacle sampling, same size, occupancy and economy. */
export function generateFinalGeometricDynamicFunCore(balance: DfdBalance, seed: number): DfdGenerated | null {
  return generateWithGeometry({ ...balance, obstacleCount: 0 }, seed, finalGeometry);
}

function generateWithGeometry(balance: DfdBalance, seed: number, geometry: DfdGeometry): DfdGenerated | null {
  if (!Number.isInteger(seed) || seed < 0 || seed > 0xffffffff) return null;
  const maxBoardAttempts = 256;
  const maxCandidates = 8;
  const domain = seeded(domainSeed(seed));
  let best: DfdGenerated | null = null;
  let attempts = 0;
  for (let i = 0; i < maxCandidates && attempts < maxBoardAttempts; i++) {
    const built = buildCandidate(domain, balance, seed, maxBoardAttempts - attempts, geometry);
    attempts += built.attempts;
    if (built.state === null || built.supply === null) continue;
    const score = scoreInitialBoard(built.state, 120, seeded(probeSeed(seed, i)), geometry);
    if (best === null || score > best.score || (score === best.score && i < best.candidateIndex)) {
      best = { state: built.state, supply: built.supply, attempts, score, candidateIndex: i };
    }
  }
  return best;
}

// PZD-79 offline calibration only. No live generator or wire contract selects this.

export function generateMedianGeometricExperimentCore(balance: DfdBalance, seed: number): DfdGenerated | null {
  if (!Number.isInteger(seed) || seed < 0 || seed > 0xffffffff) return null;
  if (!Number.isInteger(balance.occupiedCount) || balance.occupiedCount < 3 ||
      balance.occupiedCount + balance.obstacleCount >= balance.boardSize ** 2) return null;
  const domain = seeded(domainSeed(seed));
  const candidates: DfdGenerated[] = [];
  let attempts = 0;
  for (let i = 0; i < 8 && attempts < 256; i++) {
    const built = buildCandidate(domain, balance, seed, 256 - attempts, sharedGeometry);
    attempts += built.attempts;
    if (built.state === null || built.supply === null) continue;
    const score = scoreInitialBoard(built.state, 120, seeded(probeSeed(seed, i)), sharedGeometry);
    candidates.push({ state: built.state, supply: built.supply, attempts, score, candidateIndex: i });
  }
  candidates.sort((a, b) => a.score - b.score || a.candidateIndex - b.candidateIndex);
  return candidates[Math.floor(candidates.length / 2)] ?? null;
}

