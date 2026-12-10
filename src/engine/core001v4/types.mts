/**
 * CORE-001.v4 value types. Independent from the legacy v3 Piece/GameState model.
 */

export const RULES_VERSION = 'core-001.v4' as const;
export const RULES_VERSION_V4 = RULES_VERSION;

export type V4Shape = 'circle' | 'diamond' | 'triangle';
export type V4Direction = 'up' | 'right' | 'down' | 'left';
export type V4PieceKind = 'normal' | 'wild' | 'bomb' | 'lightning' | 'multiplier';
export type V4Axis = 'horizontal' | 'vertical';
export type V4GameStatus = 'in_progress' | 'ended';
export type V4TerminalReason = 'move_limit_reached' | 'no_legal_moves';

/** Lexicographic wild tie-break: circle < diamond < triangle. */
export const V4_SHAPES: readonly V4Shape[] = ['circle', 'diamond', 'triangle'];

const SHAPE_RANK: Record<V4Shape, number> = {
  circle: 0,
  diamond: 1,
  triangle: 2,
};

const DIRECTION_DELTA: Record<V4Direction, readonly [number, number]> = {
  up: [-1, 0],
  right: [0, 1],
  down: [1, 0],
  left: [0, -1],
};

export type V4Coord = Readonly<{ row: number; column: number }>;

export type V4Piece = Readonly<{
  kind: V4PieceKind;
  direction: V4Direction;
  shape: V4Shape | null;
  axis: V4Axis | null;
  factor: number | null;
}>;

export type V4OfferLive = Readonly<{ kind: 'piece'; piece: V4Piece }>;
export type V4OfferSpent = Readonly<{ kind: 'spent' }>;
export type V4OfferSlot = V4OfferLive | V4OfferSpent;

export type V4Move = Readonly<{
  offerIndex: number;
  row: number;
  col: number;
}>;

export type V4Cells = readonly (readonly (V4Piece | null)[])[];
export type MutableV4Cells = (V4Piece | null)[][];

export type V4GameState = Readonly<{
  rulesVersion: typeof RULES_VERSION_V4;
  boardSize: number;
  baseMoveLimit: number;
  bonusCap: number;
  bonusGranted: number;
  blocked: readonly V4Coord[];
  cells: V4Cells;
  offers: readonly [V4OfferSlot, V4OfferSlot, V4OfferSlot];
  futurePieces: readonly V4Piece[];
  turnsUsed: number;
  score: number;
  status: V4GameStatus;
  terminalReason: V4TerminalReason | null;
}>;

export function shapeLexRank(shape: V4Shape): number {
  return SHAPE_RANK[shape];
}

export function directionDelta(direction: V4Direction): readonly [number, number] {
  return DIRECTION_DELTA[direction];
}

export function hasActivationEffect(kind: V4PieceKind): boolean {
  return kind === 'bomb' || kind === 'lightning' || kind === 'multiplier';
}

export function v4Coord(row: number, column: number): V4Coord {
  return Object.freeze({ row, column });
}

export function coordKey(row: number, column: number): string {
  return `${row},${column}`;
}

export function coordKeyOf(coord: V4Coord): string {
  return coordKey(coord.row, coord.column);
}

export function compareRowMajor(a: V4Coord, b: V4Coord): number {
  if (a.row !== b.row) return a.row - b.row;
  return a.column - b.column;
}

function freezePiece(piece: V4Piece): V4Piece {
  return Object.freeze({
    kind: piece.kind,
    direction: piece.direction,
    shape: piece.shape,
    axis: piece.axis,
    factor: piece.factor,
  });
}

function makePiece(args: {
  kind: V4PieceKind;
  direction: V4Direction;
  shape?: V4Shape | null;
  axis?: V4Axis | null;
  factor?: number | null;
}): V4Piece {
  return freezePiece({
    kind: args.kind,
    direction: args.direction,
    shape: args.shape ?? null,
    axis: args.axis ?? null,
    factor: args.factor ?? null,
  });
}

export function normalPiece(shape: V4Shape, direction: V4Direction): V4Piece {
  return makePiece({ kind: 'normal', shape, direction });
}

export function wildPiece(direction: V4Direction): V4Piece {
  return makePiece({ kind: 'wild', direction });
}

export function bombPiece(shape: V4Shape, direction: V4Direction): V4Piece {
  return makePiece({ kind: 'bomb', shape, direction });
}

export function lightningPiece(
  shape: V4Shape,
  direction: V4Direction,
  axis: V4Axis,
): V4Piece {
  return makePiece({ kind: 'lightning', shape, direction, axis });
}

export function multiplierPiece(shape: V4Shape, direction: V4Direction): V4Piece {
  return makePiece({ kind: 'multiplier', shape, direction, factor: 2 });
}

export function isWild(piece: V4Piece): boolean {
  return piece.kind === 'wild';
}

export function requireShape(piece: V4Piece): V4Shape {
  if (piece.shape === null) {
    throw new Error('wild has no persistent shape');
  }
  return piece.shape;
}

export function pieceToJson(piece: V4Piece): Record<string, unknown> {
  const json: Record<string, unknown> = {
    kind: piece.kind,
    direction: piece.direction,
  };
  if (piece.shape !== null) json['shape'] = piece.shape;
  if (piece.axis !== null) json['axis'] = piece.axis;
  if (piece.factor !== null) json['factor'] = piece.factor;
  return json;
}

export function offerLive(piece: V4Piece): V4OfferLive {
  return Object.freeze({ kind: 'piece', piece: freezePiece(piece) });
}

export function offerSpent(): V4OfferSpent {
  return Object.freeze({ kind: 'spent' });
}

export function isSelectable(slot: V4OfferSlot): boolean {
  return slot.kind === 'piece';
}

export function pieceOrNull(slot: V4OfferSlot): V4Piece | null {
  return slot.kind === 'piece' ? slot.piece : null;
}

export function offerToJson(slot: V4OfferSlot): Record<string, unknown> {
  if (slot.kind === 'spent') return { kind: 'spent' };
  return { kind: 'piece', piece: pieceToJson(slot.piece) };
}

export function v4Move(offerIndex: number, row: number, col: number): V4Move {
  if (!Number.isInteger(offerIndex) || offerIndex < 0 || offerIndex > 2) {
    throw new RangeError(`offerIndex: ${String(offerIndex)}`);
  }
  return Object.freeze({ offerIndex, row, col });
}

export function effectiveMoveLimit(state: V4GameState): number {
  return state.baseMoveLimit + state.bonusGranted;
}

export function copyCells(cells: V4Cells): MutableV4Cells {
  return cells.map((row) => row.slice());
}

export function freezeCells(cells: readonly (readonly (V4Piece | null)[])[]): V4Cells {
  return Object.freeze(
    cells.map((row) => Object.freeze(row.map((cell) => (cell === null ? null : freezePiece(cell))))),
  );
}

export function occupiedCount(cells: V4Cells): number {
  let n = 0;
  for (const row of cells) {
    for (const cell of row) {
      if (cell !== null) n += 1;
    }
  }
  return n;
}

export function blockedKeySet(blocked: readonly V4Coord[]): Set<string> {
  const keys = new Set<string>();
  for (const coord of blocked) keys.add(coordKeyOf(coord));
  return keys;
}

export function inBounds(row: number, col: number, size: number): boolean {
  return row >= 0 && col >= 0 && row < size && col < size;
}

export function pieceAt(cells: V4Cells, row: number, col: number): V4Piece | null {
  const line = cells[row];
  if (line === undefined || col < 0 || col >= line.length) {
    throw new Error('malformed board');
  }
  return line[col] ?? null;
}

function freezeOffers(
  offers: readonly V4OfferSlot[],
): readonly [V4OfferSlot, V4OfferSlot, V4OfferSlot] {
  if (offers.length !== 3) {
    throw new Error('offers length must be 3');
  }
  const frozen = offers.map((slot) =>
    slot.kind === 'spent' ? offerSpent() : offerLive(slot.piece),
  );
  const a = frozen[0];
  const b = frozen[1];
  const c = frozen[2];
  if (a === undefined || b === undefined || c === undefined) {
    throw new Error('offers length must be 3');
  }
  return Object.freeze([a, b, c]);
}

export function createV4GameState(args: {
  boardSize: number;
  baseMoveLimit: number;
  bonusCap: number;
  bonusGranted: number;
  blocked: readonly V4Coord[];
  cells: readonly (readonly (V4Piece | null)[])[];
  offers: readonly V4OfferSlot[];
  futurePieces: readonly V4Piece[];
  turnsUsed: number;
  score: number;
  status: V4GameStatus;
  terminalReason?: V4TerminalReason | null;
}): V4GameState {
  return Object.freeze({
    rulesVersion: RULES_VERSION_V4,
    boardSize: args.boardSize,
    baseMoveLimit: args.baseMoveLimit,
    bonusCap: args.bonusCap,
    bonusGranted: args.bonusGranted,
    blocked: Object.freeze(args.blocked.map((coord) => v4Coord(coord.row, coord.column))),
    cells: freezeCells(args.cells),
    offers: freezeOffers(args.offers),
    futurePieces: Object.freeze(args.futurePieces.map((piece) => freezePiece(piece))),
    turnsUsed: args.turnsUsed,
    score: args.score,
    status: args.status,
    terminalReason: args.terminalReason ?? null,
  });
}

export function stateToJson(state: V4GameState): Record<string, unknown> {
  return {
    rulesVersion: state.rulesVersion,
    boardSize: state.boardSize,
    moveLimit: effectiveMoveLimit(state),
    baseMoveLimit: state.baseMoveLimit,
    bonusCap: state.bonusCap,
    bonusGranted: state.bonusGranted,
    blocked: state.blocked.map((coord) => [coord.row, coord.column]),
    cells: state.cells.map((row) => row.map((cell) => (cell === null ? null : pieceToJson(cell)))),
    offers: state.offers.map((slot) => offerToJson(slot)),
    futurePieces: state.futurePieces.map((piece) => pieceToJson(piece)),
    turnsUsed: state.turnsUsed,
    score: state.score,
    status: state.status,
    terminalReason: state.terminalReason,
  };
}
