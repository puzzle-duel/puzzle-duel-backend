/**
 * Wild-aware horizontal/vertical match finder for core-001.v4.
 *
 * Wilds receive a temporary shape assignment for this snapshot only.
 * All-wild runs never match. Priority: max unique cells, then max non-wild
 * cells in the match set, then lexicographic shape vector for wilds in
 * row-major order (circle < diamond < triangle).
 */

import {
  compareRowMajor,
  coordKey,
  isWild,
  pieceAt,
  shapeLexRank,
  v4Coord,
  V4_SHAPES,
  type V4Cells,
  type V4Coord,
  type V4Piece,
  type V4Shape,
} from './types.mts';

export function findMatchesV4(cells: V4Cells): V4Coord[] {
  const size = cells.length;
  if (size === 0) return [];
  for (const row of cells) {
    if (row.length !== size) throw new Error('malformed board');
  }

  const wildCoords: V4Coord[] = [];
  for (let r = 0; r < size; r += 1) {
    for (let c = 0; c < size; c += 1) {
      const piece = pieceAt(cells, r, c);
      if (piece !== null && isWild(piece)) wildCoords.push(v4Coord(r, c));
    }
  }

  if (wildCoords.length === 0) {
    return matchesWithAssignment(cells, new Map());
  }
  // Product supply caps wilds far below this. Larger components fail closed
  // instead of returning a partial match (spec §4.1).
  if (wildCoords.length > 12) {
    throw new Error(`wildSearchLimit:${String(wildCoords.length)}`);
  }

  let bestCells: V4Coord[] = [];
  let bestNonWild = -1;
  let bestAssign: V4Shape[] | null = null;

  const consider = (assign: readonly V4Shape[]): void => {
    const map = new Map<string, V4Shape>();
    for (let i = 0; i < wildCoords.length; i += 1) {
      const coord = wildCoords[i];
      const shape = assign[i];
      if (coord === undefined || shape === undefined) return;
      map.set(coordKey(coord.row, coord.column), shape);
    }
    const matched = matchesWithAssignment(cells, map);
    if (matched.length === 0) return;
    let nonWild = 0;
    for (const coord of matched) {
      const piece = pieceAt(cells, coord.row, coord.column);
      if (piece !== null && !isWild(piece)) nonWild += 1;
    }
    const take =
      matched.length > bestCells.length ||
      (matched.length === bestCells.length && nonWild > bestNonWild) ||
      (matched.length === bestCells.length &&
        nonWild === bestNonWild &&
        (bestAssign === null || lexLess(assign, bestAssign)));
    if (take) {
      bestCells = matched.slice();
      bestNonWild = nonWild;
      bestAssign = assign.slice();
    }
  };

  const rec = (cur: V4Shape[]): void => {
    if (cur.length === wildCoords.length) {
      consider(cur);
      return;
    }
    for (const shape of V4_SHAPES) {
      cur.push(shape);
      rec(cur);
      cur.pop();
    }
  };

  rec([]);
  return bestCells;
}

function lexLess(a: readonly V4Shape[], b: readonly V4Shape[]): boolean {
  for (let i = 0; i < a.length; i += 1) {
    const left = a[i];
    const right = b[i];
    if (left === undefined || right === undefined) return false;
    const cmp = shapeLexRank(left) - shapeLexRank(right);
    if (cmp !== 0) return cmp < 0;
  }
  return false;
}

function effectiveShape(
  piece: V4Piece | null,
  wildAssign: ReadonlyMap<string, V4Shape>,
  row: number,
  col: number,
): V4Shape | null {
  if (piece === null) return null;
  if (isWild(piece)) return wildAssign.get(coordKey(row, col)) ?? null;
  return piece.shape;
}

function matchesWithAssignment(
  cells: V4Cells,
  wildAssign: ReadonlyMap<string, V4Shape>,
): V4Coord[] {
  const size = cells.length;
  const found = new Set<string>();
  const ordered: V4Coord[] = [];

  const add = (row: number, col: number): void => {
    const key = coordKey(row, col);
    if (!found.has(key)) {
      found.add(key);
      ordered.push(v4Coord(row, col));
    }
  };

  const runOk = (cellsInRun: readonly (readonly [number, number])[]): boolean => {
    if (cellsInRun.length < 3) return false;
    let real = 0;
    for (const [r, c] of cellsInRun) {
      const piece = pieceAt(cells, r, c);
      if (piece !== null && !isWild(piece)) real += 1;
    }
    return real >= 1;
  };

  for (let row = 0; row < size; row += 1) {
    let col = 0;
    while (col < size) {
      const shape = effectiveShape(pieceAt(cells, row, col), wildAssign, row, col);
      if (shape === null) {
        col += 1;
        continue;
      }
      let end = col + 1;
      const run: Array<[number, number]> = [[row, col]];
      while (end < size) {
        const next = effectiveShape(pieceAt(cells, row, end), wildAssign, row, end);
        if (next !== shape) break;
        run.push([row, end]);
        end += 1;
      }
      if (runOk(run)) {
        for (const [r, c] of run) add(r, c);
      }
      col = end;
    }
  }

  for (let col = 0; col < size; col += 1) {
    let row = 0;
    while (row < size) {
      const shape = effectiveShape(pieceAt(cells, row, col), wildAssign, row, col);
      if (shape === null) {
        row += 1;
        continue;
      }
      let end = row + 1;
      const run: Array<[number, number]> = [[row, col]];
      while (end < size) {
        const next = effectiveShape(pieceAt(cells, end, col), wildAssign, end, col);
        if (next !== shape) break;
        run.push([end, col]);
        end += 1;
      }
      if (runOk(run)) {
        for (const [r, c] of run) add(r, c);
      }
      row = end;
    }
  }

  ordered.sort(compareRowMajor);
  return ordered;
}
