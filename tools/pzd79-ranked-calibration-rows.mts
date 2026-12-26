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

/** Rearrange only existing pieces within each row. Decrease same-shape
 * adjacent occupied neighbours, never create a horizontal run of three.
 * Entire plan remains independent of player inputs, no supply count change. */
export function diversifyExperimentRows(source: PrivateCelestialRowPlan): PrivateCelestialRowPlan {
  const adjacent = (row: PrivateCelestialRowPlan['rows'][number]): number =>
    row.reduce((n, p, i) => n + Number(i > 0 && p !== null && p.shape === row[i - 1]?.shape), 0);
  const hasRun = (row: PrivateCelestialRowPlan['rows'][number]): boolean =>
    row.some((p, i) => i > 1 && p !== null && p.shape === row[i - 1]?.shape && p.shape === row[i - 2]?.shape);
  const rows = source.rows.map(row => {
    let best = adjacent(row);
    if (best === 0) return row;
    const work = [...row];
    // Every accepted swap strictly reduces the non-negative objective.
    for (;;) {
      let choice: [number, number] | undefined;
      let score = best;
      for (let i = 0; i < work.length; i++) for (let j = i + 1; j < work.length; j++) {
        const a = work[i];
        const b = work[j];
        if (a == null || b == null || a.shape === b.shape) continue;
        work[i] = b; work[j] = a;
        const candidate = adjacent(work);
        if (candidate < score && !hasRun(work)) { score = candidate; choice = [i, j]; }
        work[i] = a; work[j] = b;
      }
      if (!choice) break;
      const [i, j] = choice;
      const a = work[i]!;
      work[i] = work[j]!;
      work[j] = a;
      best = score;
    }
    return Object.freeze(work);
  });
  return Object.freeze({ ...source, rows: Object.freeze(rows) });
}
