/** PZD-64 Phase 1E: immutable, index-addressed row supply preflight.
 * Pure primitive only: not yet a ranked manifest or adjudication contract.
 * Mirrors Dart celestial_flow_transport.dart without any account/time RNG.
 */
import { createHash } from 'node:crypto';
import { Pcg32, type Piece, type Shape, type Direction } from '../../generator.mts';
import { canonicalJsonV3, sha256HexOfUtf8 } from '../core001v3/index.mts';

export const CELESTIAL_RANKED_ROW_PLAN_VERSION = 'celestial-flow.row-plan.v1' as const;
export const CELESTIAL_QUEUE_DEPTH = 4;
export const CELESTIAL_MAX_ROWS_PER_TURN = 64;
export const CELESTIAL_MAX_WAVES_PER_TURN = 128;
const SHAPES: readonly Shape[] = ['circle', 'diamond', 'triangle'];
const DIRECTIONS: readonly Direction[] = ['up', 'right', 'down', 'left'];

export type CelestialRow = readonly (Piece | null)[];
export type CelestialRankedRowPlan = Readonly<{
  version: typeof CELESTIAL_RANKED_ROW_PLAN_VERSION;
  seed: number;
  boardSize: number;
  moveLimit: number;
  rows: readonly CelestialRow[];
}>;

export function celestialRankedRowCapacity(moveLimit: number): number {
  if (!Number.isInteger(moveLimit) || moveLimit < 1 || moveLimit > 25) {
    throw new RangeError('moveLimit');
  }
  return moveLimit * CELESTIAL_MAX_ROWS_PER_TURN + CELESTIAL_QUEUE_DEPTH;
}

export function generateCelestialFlowRow(seed: number, rowIndex: number, boardSize: number): CelestialRow {
  if (!Number.isInteger(seed) || seed < 0 || seed > 0xffffffff ||
      !Number.isSafeInteger(rowIndex) || rowIndex < 0 ||
      !Number.isInteger(boardSize) || boardSize < 5 || boardSize > 7) {
    throw new RangeError('invalid row input');
  }
  const digest = createHash('sha256')
    .update(`pzd.celestial-flow.row.v1:${seed}:${boardSize}:${rowIndex}`)
    .digest();
  const rng = new Pcg32();
  rng.seed32(digest.readUInt32BE(0));
  const columns = Array.from({ length: boardSize }, (_, i) => i);
  for (let i = columns.length - 1; i > 0; i--) {
    const j = rng.randBound(i + 1);
    [columns[i], columns[j]] = [columns[j]!, columns[i]!];
  }
  const occupied = new Set(columns.slice(0, boardSize - 2 + rng.randBound(2)));
  const row: (Piece | null)[] = Array(boardSize).fill(null);
  for (let c = 0; c < boardSize; c++) {
    if (!occupied.has(c)) continue;
    const allowed = SHAPES.filter(shape =>
      c < 2 || row[c - 1]?.shape !== shape || row[c - 2]?.shape !== shape);
    row[c] = Object.freeze({
      shape: allowed[rng.randBound(allowed.length)]!,
      direction: DIRECTIONS[rng.randBound(DIRECTIONS.length)]!,
    });
  }
  return Object.freeze(row);
}

export function generateCelestialRankedRowPlan(seed: number, boardSize: number, moveLimit: number): CelestialRankedRowPlan {
  const capacity = celestialRankedRowCapacity(moveLimit);
  return Object.freeze({
    version: CELESTIAL_RANKED_ROW_PLAN_VERSION,
    seed,
    boardSize,
    moveLimit,
    rows: Object.freeze(Array.from({ length: capacity }, (_, i) =>
      generateCelestialFlowRow(seed, i, boardSize))),
  });
}

export function celestialRankedRowPlanDigest(plan: CelestialRankedRowPlan): string {
  return sha256HexOfUtf8(canonicalJsonV3(plan));
}

/** Cursor counts consumed rows, not the next replenishment index. */
export function celestialRankedPreviewAt(plan: CelestialRankedRowPlan, cursor: number): readonly CelestialRow[] {
  if (!Number.isSafeInteger(cursor) || cursor < 0 ||
      cursor > plan.rows.length - CELESTIAL_QUEUE_DEPTH) {
    throw new RangeError('row plan cursor');
  }
  return Object.freeze(plan.rows.slice(cursor, cursor + CELESTIAL_QUEUE_DEPTH));
}
