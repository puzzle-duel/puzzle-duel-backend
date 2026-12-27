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

/** Final candidate adapter; dispatch must pin the new identity explicitly. */
export function scanGeometricPieceGroupsV2(cells: Cells) {
  const n = cells.length;
  const groups = scanGeometricMatchesV2(cells.map(row => row.map(piece => piece?.shape ?? null)));
  const ids = groups.flatMap(group => group.indices).sort((a, b) => a - b);
  return {
    groups: groups.length,
    cleared: new Set(ids.map(i => `${Math.floor(i / n)},${i % n}`)),
    coordinates: Object.freeze(ids.map(i => freezeCoord(Math.floor(i / n), i % n))),
  };
}

export function hasGeometricMatchV2(cells: Cells): boolean {
  return scanGeometricPieceGroupsV2(cells).groups > 0;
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
