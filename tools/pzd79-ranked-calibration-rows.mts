/** Offline-only deterministic density adjustment. Never used by a live row-plan generator. */
import { Pcg32 } from '../src/generator.mts';
import type { PrivateCelestialRowPlan } from '../src/engine/dynamic-fun/celestial-row-plan.mts';

export function reduceExperimentRows(
  source: PrivateCelestialRowPlan, seed: number, reductionBps: number,
): PrivateCelestialRowPlan {
  if (!Number.isInteger(seed) || seed < 0 || seed > 0xffffffff ||
      !Number.isInteger(reductionBps) || reductionBps < 0 || reductionBps > 10000) {
    throw new RangeError('invalid offline row calibration');
  }
  if (reductionBps === 0) return source;
  return Object.freeze({ ...source, rows: Object.freeze(source.rows.map((row, i) => {
    const occupied = row.flatMap((p, c) => p ? [c] : []);
    if (occupied.length !== source.boardSize - 1) return row;
    const rng = new Pcg32();
    rng.seed32((seed ^ Math.imul(i + 1, 0x9e3779b9)) >>> 0);
    const removed = occupied[rng.randBound(occupied.length)];
    if (rng.randBound(10000) >= reductionBps) return row;
    return Object.freeze(row.map((p, c) => c === removed ? null : p));
  })) });
}
