/**
 * gen-001.v2 TypeScript port (PZD-64). Does not mutate gen-001.v1.
 * Domain-separated PCG32 streams + S0-gated raw generation.
 * Combo Opportunity Engine lives in opportunity-engine.mts.
 */
import { createHash } from 'node:crypto';
import { findMatchesV4 } from '../engine/core001v4/match.mts';
import {
  applyMoveV4,
  type V4MoveApplied,
} from '../engine/core001v4/resolution.mts';
import {
  blockedKeySet,
  copyCells,
  createV4GameState,
  directionDelta,
  inBounds,
  lightningPiece,
  multiplierPiece,
  bombPiece,
  normalPiece,
  offerLive,
  wildPiece,
  v4Coord,
  v4Move,
  type V4Axis,
  type V4Direction,
  type V4GameState,
  type V4Piece,
  type V4PieceKind,
  type V4Shape,
} from '../engine/core001v4/types.mts';

export const GEN001_V2 = 'gen-001.v2' as const;
export const BALANCE_V1 = 'gameplay2.balance.v1' as const;

export type V4DifficultyWire = 'easy' | 'medium' | 'hard';

export type V4DifficultyProfile = Readonly<{
  wire: V4DifficultyWire;
  boardSize: number;
  baseMoveLimit: number;
  bonusCap: number;
  occupied: number;
  obstacles: number;
  specials: number;
  maxTurns: number;
  supplyLength: number;
}>;

export const V4_DIFFICULTIES: Readonly<Record<V4DifficultyWire, V4DifficultyProfile>> =
  Object.freeze({
    easy: Object.freeze({
      wire: 'easy',
      boardSize: 5,
      baseMoveLimit: 25,
      bonusCap: 8,
      occupied: 10,
      obstacles: 1,
      specials: 5,
      maxTurns: 33,
      supplyLength: 35,
    }),
    medium: Object.freeze({
      wire: 'medium',
      boardSize: 6,
      baseMoveLimit: 22,
      bonusCap: 6,
      occupied: 15,
      obstacles: 2,
      specials: 4,
      maxTurns: 28,
      supplyLength: 30,
    }),
    hard: Object.freeze({
      wire: 'hard',
      boardSize: 7,
      baseMoveLimit: 20,
      bonusCap: 5,
      occupied: 22,
      obstacles: 4,
      specials: 3,
      maxTurns: 25,
      supplyLength: 27,
    }),
  });

const MASK64 = (1n << 64n) - 1n;
const MASK32 = (1n << 32n) - 1n;
const TWO32 = 1n << 32n;
const MULT = 6364136223846793005n;
const INC = 1442695040664678687n;
const SHAPES: readonly V4Shape[] = ['circle', 'diamond', 'triangle'];
const DIRECTIONS: readonly V4Direction[] = ['up', 'right', 'down', 'left'];
const SPECIAL_KINDS: readonly V4PieceKind[] = ['wild', 'bomb', 'lightning', 'multiplier'];

export class V4Pcg32 {
  private state = 0n;
  private step(): void {
    this.state = (this.state * MULT + INC) & MASK64;
  }
  seed32(seed: number): void {
    if (!Number.isInteger(seed) || seed < 0 || seed > 0xffffffff) {
      throw new RangeError('seed');
    }
    this.state = 0n;
    this.step();
    this.state = (this.state + BigInt(seed)) & MASK64;
    this.step();
  }
  nextU32(): number {
    const old = this.state;
    this.step();
    const x = (((old >> 18n) ^ old) >> 27n) & MASK32;
    const rot = Number(old >> 59n);
    return Number(((x >> BigInt(rot)) | (x << BigInt((-rot) & 31))) & MASK32) >>> 0;
  }
  randBound(n: number): number {
    if (!Number.isInteger(n) || n < 1 || n > 4294967296) throw new RangeError('n');
    if (n === 4294967296) return this.nextU32();
    const limit = (TWO32 / BigInt(n)) * BigInt(n);
    for (;;) {
      const u = this.nextU32();
      if (BigInt(u) < limit) return u % n;
    }
  }
}

export function domainSeed(domain: string, seed: number): number {
  const digest = createHash('sha256')
    .update(`PZD|gen-001.v2|${domain}|${seed}`, 'utf8')
    .digest();
  return digest.readUInt32BE(0);
}

export function candidateDomainSeed(seed: number, ordinal: number): number {
  const digest = createHash('sha256')
    .update(`PZD|gen-001.v2|candidate|${seed}|${ordinal}`, 'utf8')
    .digest();
  return digest.readUInt32BE(0);
}

export type GenV2Result =
  | Readonly<{ ok: true; state: V4GameState; specialIndices: readonly number[] }>
  | Readonly<{ ok: false; error: string }>;

function selectK(
  rng: V4Pcg32,
  pool: Array<{ row: number; column: number }>,
  k: number,
): Array<{ row: number; column: number }> {
  const copy = pool.slice();
  const out: Array<{ row: number; column: number }> = [];
  for (let i = 0; i < k; i += 1) {
    const idx = rng.randBound(copy.length);
    out.push(copy.splice(idx, 1)[0]!);
  }
  return out;
}

function normalFromRng(rng: V4Pcg32): V4Piece {
  return normalPiece(SHAPES[rng.randBound(3)]!, DIRECTIONS[rng.randBound(4)]!);
}

function specialFromRng(rng: V4Pcg32, kind: V4PieceKind): V4Piece {
  const dir = DIRECTIONS[rng.randBound(4)]!;
  const shape = SHAPES[rng.randBound(3)]!;
  if (kind === 'wild') return wildPiece(dir);
  if (kind === 'bomb') return bombPiece(shape, dir);
  if (kind === 'lightning') {
    const axis: V4Axis = rng.randBound(2) === 0 ? 'horizontal' : 'vertical';
    return lightningPiece(shape, dir, axis);
  }
  if (kind === 'multiplier') return multiplierPiece(shape, dir);
  return normalPiece(shape, dir);
}

function shuffleKinds(rng: V4Pcg32, items: V4PieceKind[]): void {
  for (let i = items.length - 1; i > 0; i -= 1) {
    const j = rng.randBound(i + 1);
    const tmp = items[i]!;
    items[i] = items[j]!;
    items[j] = tmp;
  }
}

function specialKinds(rng: V4Pcg32, profile: V4DifficultyProfile): V4PieceKind[] {
  const base = SPECIAL_KINDS.slice();
  shuffleKinds(rng, base);
  if (profile.wire === 'easy') {
    return [...base, SPECIAL_KINDS[rng.randBound(SPECIAL_KINDS.length)]!];
  }
  if (profile.wire === 'medium') return base;
  return base.slice(0, 3);
}

function pickSpecialIndices(rng: V4Pcg32, profile: V4DifficultyProfile): number[] {
  const windows =
    profile.wire === 'easy'
      ? [
          [2, 4],
          [6, 8],
          [10, 12],
          [14, 16],
          [18, 20],
        ]
      : profile.wire === 'medium'
        ? [
            [3, 5],
            [7, 9],
            [11, 13],
            [15, 17],
          ]
        : [
            [4, 6],
            [9, 11],
            [14, 16],
          ];
  const indices: number[] = [];
  for (const [lo, hi] of windows) {
    const k = lo! + rng.randBound(hi! - lo! + 1);
    indices.push(k + 2);
  }
  indices.sort((a, b) => a - b);
  return indices;
}

function hasScoringFirstMove(state: V4GameState): boolean {
  const piece = state.offers[0];
  if (piece.kind !== 'piece') return false;
  const obstacles = blockedKeySet(state.blocked);
  for (let r = 0; r < state.boardSize; r += 1) {
    for (let c = 0; c < state.boardSize; c += 1) {
      if (obstacles.has(`${r},${c}`)) continue;
      if (state.cells[r]![c] != null) continue;
      const cells = copyCells(state.cells);
      const [dr, dc] = directionDelta(piece.piece.direction);
      let lr = r;
      let lc = c;
      const fr = r + dr;
      const fc = c + dc;
      if (
        inBounds(fr, fc, state.boardSize) &&
        !obstacles.has(`${fr},${fc}`) &&
        cells[fr]![fc] == null
      ) {
        lr = fr;
        lc = fc;
      }
      cells[lr]![lc] = piece.piece;
      if (findMatchesV4(cells).length > 0) return true;
    }
  }
  return false;
}

export function generateChallengeV2Raw(args: {
  profile: V4DifficultyWire | V4DifficultyProfile;
  seed: number;
  maxAttempts?: number;
}): GenV2Result {
  const profile =
    typeof args.profile === 'string' ? V4_DIFFICULTIES[args.profile] : args.profile;
  const maxAttempts = args.maxAttempts ?? 256;
  const scheduleRng = new V4Pcg32();
  scheduleRng.seed32(domainSeed('schedule', args.seed));
  const typeRng = new V4Pcg32();
  typeRng.seed32(domainSeed('type', args.seed));
  const descRng = new V4Pcg32();
  descRng.seed32(domainSeed('descriptor', args.seed));
  const specialIndices = pickSpecialIndices(scheduleRng, profile);
  if (specialIndices.length !== profile.specials) {
    return { ok: false, error: 'special_schedule_corrupt' };
  }
  const boardRng = new V4Pcg32();

  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    boardRng.seed32(domainSeed(`board|${attempt}`, args.seed));
    const allCells: Array<{ row: number; column: number }> = [];
    for (let r = 0; r < profile.boardSize; r += 1) {
      for (let c = 0; c < profile.boardSize; c += 1) {
        allCells.push({ row: r, column: c });
      }
    }
    const blockedCoords = selectK(boardRng, allCells, profile.obstacles).sort((a, b) =>
      a.row !== b.row ? a.row - b.row : a.column - b.column,
    );
    const blocked = blockedCoords.map((c) => v4Coord(c.row, c.column));
    const cells: (V4Piece | null)[][] = Array.from({ length: profile.boardSize }, () =>
      Array.from({ length: profile.boardSize }, () => null),
    );
    const free = allCells.filter(
      (c) => !blockedCoords.some((b) => b.row === c.row && b.column === c.column),
    );
    if (free.length < profile.occupied + 1) continue;
    for (const cell of selectK(boardRng, free, profile.occupied)) {
      cells[cell.row]![cell.column] = normalFromRng(boardRng);
    }
    if (findMatchesV4(cells).length > 0) continue;

    const supply: V4Piece[] = [];
    for (let i = 0; i < profile.supplyLength; i += 1) supply.push(normalFromRng(descRng));
    const kinds = specialKinds(typeRng, profile);
    for (let i = 0; i < specialIndices.length; i += 1) {
      const idx = specialIndices[i]!;
      if (idx < 3 || idx >= supply.length) {
        return { ok: false, error: 'special_index_out_of_range' };
      }
      supply[idx] = specialFromRng(descRng, kinds[i]!);
    }
    if (supply.filter((p) => p.kind === 'wild').length > 3) continue;

    const state = createV4GameState({
      boardSize: profile.boardSize,
      baseMoveLimit: profile.baseMoveLimit,
      bonusCap: profile.bonusCap,
      bonusGranted: 0,
      blocked,
      cells,
      offers: [offerLive(supply[0]!), offerLive(supply[1]!), offerLive(supply[2]!)],
      futurePieces: supply.slice(3),
      turnsUsed: 0,
      score: 0,
      status: 'in_progress',
      terminalReason: null,
    });
    if (!hasScoringFirstMove(state)) continue;
    return { ok: true, state, specialIndices };
  }
  return { ok: false, error: 'generation_exhausted' };
}

/** Smoke helper used by bots/sims — apply a greedy scoring move if any. */
export function greedyScoringMove(state: V4GameState): V4MoveApplied | null {
  let best: V4MoveApplied | null = null;
  const blocked = blockedKeySet(state.blocked);
  for (let offer = 0; offer < 3; offer += 1) {
    if (state.offers[offer]?.kind !== 'piece') continue;
    for (let row = 0; row < state.boardSize; row += 1) {
      for (let col = 0; col < state.boardSize; col += 1) {
        if (blocked.has(`${row},${col}`)) continue;
        if (state.cells[row]![col] != null) continue;
        const result = applyMoveV4(state, v4Move(offer, row, col));
        if (result.kind !== 'applied') continue;
        if (result.finalState.score <= state.score) continue;
        if (
          best == null ||
          result.waves.length > best.waves.length ||
          (result.waves.length === best.waves.length &&
            result.finalState.score > best.finalState.score)
        ) {
          best = result;
        }
      }
    }
  }
  return best;
}
