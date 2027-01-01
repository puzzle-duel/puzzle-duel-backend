import { scanGeometricMatches, scanGeometricMatchesV2 } from './geometric-match.mts';
import { freezeCells, freezeCoord, type Piece } from '../core001v3/types.mts';
import type { MatchClearResult } from '../core001v3/match_shift.mts';

export type Cells = readonly (readonly (Piece | null)[])[];

export function scanGeometricPieceGroups(cells: Cells) {
  const n = cells.length;
  const groups = scanGeometricMatches(cells.map(row => row.map(piece => piece?.shape ?? null)));
  const ids = groups.flatMap(group => group.indices).sort((a, b) => a - b);
  return {
    groups: groups.length,
    cleared: new Set(ids.map(i => `${Math.floor(i / n)},${i % n}`)),
    coordinates: Object.freeze(ids.map(i => freezeCoord(Math.floor(i / n), i % n))),
  };
}

export function hasGeometricMatch(cells: Cells): boolean {
  return scanGeometricPieceGroups(cells).groups > 0;
}

export function clearGeometricPieceMatches(cells: Cells): MatchClearResult {
  const scan = scanGeometricPieceGroups(cells);
  const after = cells.map(row => [...row]);
  for (const coord of scan.coordinates) after[coord.row]![coord.column] = null;
  return Object.freeze({
    before: freezeCells(cells),
    cleared: scan.coordinates,
    cells: freezeCells(after),
    uniqueClearedCount: scan.coordinates.length,
    foundMatch: scan.groups > 0,
  });
}

// Only the pure shape scanner is memoized: no scores, replay verdicts, player
// IDs, persisted data, private supply or RNG state. The exact (not hashed)
// shape matrix determines the result, and the scanner deep-freezes its output.
// Keep memory bounded; non-game board dimensions keep the uncached path.
const V2_MATCH_CACHE_LIMIT = 4096;
const v2MatchCache = new Map<string, ReturnType<typeof scanGeometricMatchesV2>>();

function scanV2Shapes(cells: Cells): ReturnType<typeof scanGeometricMatchesV2> {
  const shapes = cells.map(row => row.map(piece => piece?.shape ?? null));
  const n = shapes.length;
  if (n < 5 || n > 8 || shapes.some(row => row.length !== n)) {
    return scanGeometricMatchesV2(shapes);
  }
  const key = JSON.stringify(shapes);
  const cached = v2MatchCache.get(key);
  if (cached !== undefined) {
    v2MatchCache.delete(key);
    v2MatchCache.set(key, cached);
    return cached;
  }
  const result = scanGeometricMatchesV2(shapes);
  v2MatchCache.set(key, result);
  if (v2MatchCache.size > V2_MATCH_CACHE_LIMIT) {
    const oldest = v2MatchCache.keys().next();
    if (!oldest.done) v2MatchCache.delete(oldest.value);
  }
  return result;
}

/** Final candidate adapter; dispatch must pin the new identity explicitly. */
export function scanGeometricPieceGroupsV2(cells: Cells) {
  const n = cells.length;
  const groups = scanV2Shapes(cells);
  const ids = groups.flatMap(group => group.indices).sort((a, b) => a - b);
  return {
    groups: groups.length,
    cleared: new Set(ids.map(i => `${Math.floor(i / n)},${i % n}`)),
    coordinates: Object.freeze(ids.map(i => freezeCoord(Math.floor(i / n), i % n))),
  };
}

export function hasGeometricMatchV2(cells: Cells): boolean {
  return scanV2Shapes(cells).length > 0;
}

export function clearGeometricPieceMatchesV2(cells: Cells): MatchClearResult {
  const scan = scanGeometricPieceGroupsV2(cells);
  const after = cells.map(row => [...row]);
  for (const coord of scan.coordinates) after[coord.row]![coord.column] = null;
  return Object.freeze({
    before: freezeCells(cells),
    cleared: scan.coordinates,
    cells: freezeCells(after),
    uniqueClearedCount: scan.coordinates.length,
    foundMatch: scan.groups > 0,
  });
}
