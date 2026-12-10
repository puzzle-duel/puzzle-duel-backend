/**
 * Simultaneous one-cell directional shift (legacy rules, v4 descriptors).
 */

import {
  blockedKeySet,
  coordKey,
  copyCells,
  directionDelta,
  freezeCells,
  inBounds,
  pieceAt,
  v4Coord,
  type MutableV4Cells,
  type V4Cells,
  type V4Coord,
  type V4Piece,
} from './types.mts';

export type V4MovedPiece = Readonly<{
  sourceIndex: number;
  from: V4Coord;
  to: V4Coord;
  piece: V4Piece;
}>;

export type V4ShiftResult = Readonly<{
  cells: V4Cells;
  moved: readonly V4MovedPiece[];
}>;

type ShiftItem = {
  row: number;
  col: number;
  piece: V4Piece;
  sourceIndex: number;
  tr: number;
  tc: number;
};

export function applyShiftV4(cells: V4Cells, blocked: readonly V4Coord[]): V4ShiftResult {
  const size = cells.length;
  const obstacles = blockedKeySet(blocked);
  const before = copyCells(cells);
  const pieces: Array<{ row: number; col: number; piece: V4Piece; sourceIndex: number }> = [];
  for (let r = 0; r < size; r += 1) {
    for (let c = 0; c < size; c += 1) {
      const piece = pieceAt(before, r, c);
      if (piece === null) continue;
      if (obstacles.has(coordKey(r, c))) {
        throw new Error('piece on blocked cell');
      }
      pieces.push({ row: r, col: c, piece, sourceIndex: r * size + c });
    }
  }

  const proposals = new Map<string, ShiftItem[]>();
  for (const item of pieces) {
    const delta = directionDelta(item.piece.direction);
    const dr = delta[0];
    const dc = delta[1];
    const tr = item.row + dr;
    const tc = item.col + dc;
    const can =
      inBounds(tr, tc, size) &&
      !obstacles.has(coordKey(tr, tc)) &&
      pieceAt(before, tr, tc) === null;
    const dest = can ? coordKey(tr, tc) : coordKey(item.row, item.col);
    const entry: ShiftItem = {
      row: item.row,
      col: item.col,
      piece: item.piece,
      sourceIndex: item.sourceIndex,
      tr: can ? tr : item.row,
      tc: can ? tc : item.col,
    };
    const bucket = proposals.get(dest);
    if (bucket === undefined) proposals.set(dest, [entry]);
    else bucket.push(entry);
  }

  const after: MutableV4Cells = Array.from({ length: size }, () =>
    Array.from({ length: size }, () => null),
  );
  const moved: V4MovedPiece[] = [];
  for (const claimants of proposals.values()) {
    const first = claimants[0];
    if (first === undefined) continue;
    if (claimants.length !== 1) {
      for (const claimant of claimants) {
        const row = after[claimant.row];
        if (row === undefined) throw new Error('malformed board');
        row[claimant.col] = claimant.piece;
      }
      continue;
    }
    const row = after[first.tr];
    if (row === undefined) throw new Error('malformed board');
    row[first.tc] = first.piece;
    if (first.tr !== first.row || first.tc !== first.col) {
      moved.push(
        Object.freeze({
          sourceIndex: first.sourceIndex,
          from: v4Coord(first.row, first.col),
          to: v4Coord(first.tr, first.tc),
          piece: first.piece,
        }),
      );
    }
  }

  moved.sort((a, b) => a.sourceIndex - b.sourceIndex);
  return Object.freeze({
    cells: freezeCells(after),
    moved: Object.freeze(moved),
  });
}
