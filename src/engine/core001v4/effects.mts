/**
 * Special-stone activation closure for one wave (same pre-clear snapshot).
 */

import {
  blockedKeySet,
  compareRowMajor,
  coordKey,
  hasActivationEffect,
  inBounds,
  pieceAt,
  v4Coord,
  type V4Axis,
  type V4Cells,
  type V4Coord,
  type V4Piece,
  type V4PieceKind,
} from './types.mts';

export type V4Activation = Readonly<{
  kind: V4PieceKind;
  at: V4Coord;
  targets: readonly V4Coord[];
}>;

export type V4ClosureResult = Readonly<{
  cleared: readonly V4Coord[];
  activations: readonly V4Activation[];
  hasMultiplier: boolean;
}>;

/**
 * Expand match cells with bomb/lightning/multiplier activations.
 * Geometry uses the pre-clear snapshot. Each special activates at most once.
 * Wilds in the clear set do not activate effects.
 */
export function resolveSpecialClosure(args: {
  snapshot: V4Cells;
  matchCells: readonly V4Coord[];
  blocked: readonly V4Coord[];
}): V4ClosureResult {
  const { snapshot, matchCells, blocked } = args;
  const size = snapshot.length;
  const obstacles = blockedKeySet(blocked);
  const clear = new Set<string>();
  for (const cell of matchCells) clear.add(coordKey(cell.row, cell.column));
  const activated = new Set<string>();
  const activations: V4Activation[] = [];
  let hasMultiplier = false;

  const pending: V4Coord[] = [];
  for (const cell of matchCells) {
    if (activatable(pieceAt(snapshot, cell.row, cell.column))) pending.push(cell);
  }
  pending.sort(compareRowMajor);

  while (pending.length > 0) {
    pending.sort(compareRowMajor);
    const cell = pending.shift();
    if (cell === undefined) break;
    if (activated.has(coordKey(cell.row, cell.column))) continue;
    const piece = pieceAt(snapshot, cell.row, cell.column);
    if (piece === null || !hasActivationEffect(piece.kind)) continue;
    activated.add(coordKey(cell.row, cell.column));

    const affected: V4Coord[] = [];
    if (piece.kind === 'bomb') {
      affected.push(...bombArea(cell, size, snapshot, obstacles));
    } else if (piece.kind === 'lightning') {
      if (piece.axis === null) throw new Error('lightning missing axis');
      affected.push(...lightningRay(cell, piece.axis, size, snapshot, obstacles));
    } else if (piece.kind === 'multiplier') {
      hasMultiplier = true;
    }

    activations.push(
      Object.freeze({
        kind: piece.kind,
        at: cell,
        targets: Object.freeze(affected.slice()),
      }),
    );

    for (const target of affected) {
      const key = coordKey(target.row, target.column);
      if (clear.has(key)) continue;
      clear.add(key);
      const targetPiece = pieceAt(snapshot, target.row, target.column);
      if (activatable(targetPiece) && !activated.has(key)) pending.push(target);
    }
  }

  const cleared: V4Coord[] = [];
  for (const key of clear) {
    const parts = key.split(',');
    const row = Number(parts[0]);
    const column = Number(parts[1]);
    cleared.push(v4Coord(row, column));
  }
  cleared.sort(compareRowMajor);

  return Object.freeze({
    cleared: Object.freeze(cleared),
    activations: Object.freeze(activations),
    hasMultiplier,
  });
}

function activatable(piece: V4Piece | null): boolean {
  return piece !== null && hasActivationEffect(piece.kind);
}

function bombArea(
  center: V4Coord,
  size: number,
  snapshot: V4Cells,
  obstacles: ReadonlySet<string>,
): V4Coord[] {
  const out: V4Coord[] = [];
  for (let dr = -1; dr <= 1; dr += 1) {
    for (let dc = -1; dc <= 1; dc += 1) {
      const row = center.row + dr;
      const col = center.column + dc;
      if (!inBounds(row, col, size)) continue;
      const key = coordKey(row, col);
      if (obstacles.has(key)) continue;
      if (pieceAt(snapshot, row, col) === null) continue;
      out.push(v4Coord(row, col));
    }
  }
  out.sort(compareRowMajor);
  return out;
}

function lightningRay(
  origin: V4Coord,
  axis: V4Axis,
  size: number,
  snapshot: V4Cells,
  obstacles: ReadonlySet<string>,
): V4Coord[] {
  const out: V4Coord[] = [];
  const walk = (dr: number, dc: number): void => {
    let row = origin.row + dr;
    let col = origin.column + dc;
    while (inBounds(row, col, size)) {
      const key = coordKey(row, col);
      if (obstacles.has(key)) break;
      if (pieceAt(snapshot, row, col) !== null) out.push(v4Coord(row, col));
      row += dr;
      col += dc;
    }
  };

  if (axis === 'horizontal') {
    walk(0, -1);
    walk(0, 1);
  } else {
    walk(-1, 0);
    walk(1, 0);
  }
  if (pieceAt(snapshot, origin.row, origin.column) !== null) {
    out.push(origin);
  }
  out.sort(compareRowMajor);
  return out;
}
