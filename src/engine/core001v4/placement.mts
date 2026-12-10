/**
 * Directional placement for v4 pieces (same geometry as legacy).
 */

import type { V4GameplayRejection, V4MoveSafety } from './failure.mts';
import {
  blockedKeySet,
  coordKey,
  copyCells,
  directionDelta,
  freezeCells,
  inBounds,
  isSelectable,
  pieceAt,
  pieceOrNull,
  v4Coord,
  type V4Cells,
  type V4Coord,
  type V4GameState,
  type V4Move,
  type V4Piece,
} from './types.mts';

export type V4PlacementRejected = Readonly<{
  kind: 'rejected';
  code: V4GameplayRejection;
}>;

export type V4PlacementUnsafe = Readonly<{
  kind: 'unsafe';
  reason: V4MoveSafety;
}>;

export type V4PlacementApplied = Readonly<{
  kind: 'applied';
  landing: V4Coord;
  offerIndex: number;
  placedPiece: V4Piece;
  cells: V4Cells;
  remainingFuture: readonly V4Piece[];
  replaced: boolean;
}>;

export type V4PlacementResult = V4PlacementRejected | V4PlacementUnsafe | V4PlacementApplied;

export function applyPlacementV4(state: V4GameState, move: V4Move): V4PlacementResult {
  if (state.status === 'ended') {
    return Object.freeze({ kind: 'rejected', code: 'gameEnded' });
  }
  if (!Number.isInteger(move.offerIndex) || move.offerIndex < 0 || move.offerIndex > 2) {
    return Object.freeze({ kind: 'unsafe', reason: 'offerUnavailable' });
  }
  if (!inBounds(move.row, move.col, state.boardSize)) {
    return Object.freeze({ kind: 'unsafe', reason: 'tapOutOfBounds' });
  }

  const offer = state.offers[move.offerIndex];
  if (offer === undefined) {
    return Object.freeze({ kind: 'unsafe', reason: 'offerUnavailable' });
  }
  const piece = pieceOrNull(offer);
  if (piece === null || !isSelectable(offer)) {
    return Object.freeze({ kind: 'unsafe', reason: 'offerUnavailable' });
  }

  const obstacles = blockedKeySet(state.blocked);
  if (obstacles.has(coordKey(move.row, move.col))) {
    return Object.freeze({ kind: 'rejected', code: 'blockedTap' });
  }
  if (pieceAt(state.cells, move.row, move.col) !== null) {
    return Object.freeze({ kind: 'rejected', code: 'occupiedTap' });
  }

  const delta = directionDelta(piece.direction);
  const fr = move.row + delta[0];
  const fc = move.col + delta[1];
  let lr = move.row;
  let lc = move.col;
  if (
    inBounds(fr, fc, state.boardSize) &&
    !obstacles.has(coordKey(fr, fc)) &&
    pieceAt(state.cells, fr, fc) === null
  ) {
    lr = fr;
    lc = fc;
  }

  const cells = copyCells(state.cells);
  const landingRow = cells[lr];
  if (landingRow === undefined) throw new Error('malformed board');
  landingRow[lc] = piece;

  const future = state.futurePieces.slice();
  const replaced = future.length > 0;
  if (replaced) future.shift();

  return Object.freeze({
    kind: 'applied',
    landing: v4Coord(lr, lc),
    offerIndex: move.offerIndex,
    placedPiece: piece,
    cells: freezeCells(cells),
    remainingFuture: Object.freeze(future.slice()),
    replaced,
  });
}
