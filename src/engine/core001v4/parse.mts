/**
 * Strict parser for core-001.v4 game state and pieces.
 * When `moveLimit` is present it must equal baseMoveLimit + bonusGranted.
 * Spent offers may keep an unused future reserve (v4 terminal budget).
 */

import { V4Issues, V4ValidationFailure, type V4ValidationCode } from './failure.mts';
import { findMatchesV4 } from './match.mts';
import {
  RULES_VERSION_V4,
  bombPiece,
  createV4GameState,
  lightningPiece,
  multiplierPiece,
  normalPiece,
  offerLive,
  offerSpent,
  v4Coord,
  v4Move,
  wildPiece,
  type V4Move,
  type V4Axis,
  type V4Direction,
  type V4GameState,
  type V4GameStatus,
  type V4OfferSlot,
  type V4Piece,
  type V4PieceKind,
  type V4Shape,
  type V4TerminalReason,
} from './types.mts';

const SHAPES = new Set<V4Shape>(['circle', 'diamond', 'triangle']);
const DIRECTIONS = new Set<V4Direction>(['up', 'right', 'down', 'left']);
const KINDS = new Set<V4PieceKind>(['normal', 'wild', 'bomb', 'lightning', 'multiplier']);
const AXES = new Set<V4Axis>(['horizontal', 'vertical']);
const STATUSES = new Set<V4GameStatus>(['in_progress', 'ended']);
const TERMINALS = new Set<V4TerminalReason>(['move_limit_reached', 'no_legal_moves']);

function asRecord(value: unknown): Record<string, unknown> | null {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return null;
  const result = Object.create(null) as Record<string, unknown>;
  for (const key of Object.getOwnPropertyNames(value)) {
    result[key] = (value as Record<string, unknown>)[key];
  }
  return result;
}

function hasOwn(map: Record<string, unknown>, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(map, key);
}

function isSafeInt(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && !Object.is(value, -0);
}

function isNonNegativeInt(value: unknown): value is number {
  return isSafeInt(value) && value >= 0;
}

function parseShape(value: unknown): V4Shape | null {
  return typeof value === 'string' && SHAPES.has(value as V4Shape) ? (value as V4Shape) : null;
}

function parseDirection(value: unknown): V4Direction | null {
  return typeof value === 'string' && DIRECTIONS.has(value as V4Direction)
    ? (value as V4Direction)
    : null;
}

function parseKind(value: unknown): V4PieceKind | null {
  return typeof value === 'string' && KINDS.has(value as V4PieceKind)
    ? (value as V4PieceKind)
    : null;
}

function parseAxis(value: unknown): V4Axis | null {
  return typeof value === 'string' && AXES.has(value as V4Axis) ? (value as V4Axis) : null;
}

const DUMMY_DIRECTION: V4Direction = 'up';

export function parseV4Piece(raw: unknown, issues: V4Issues): V4Piece {
  const map = asRecord(raw);
  if (map === null) {
    issues.add('malformedPiece');
    return normalPiece('circle', DUMMY_DIRECTION);
  }
  const kind = parseKind(map['kind']);
  if (kind === null) {
    issues.add('malformedKind');
    return normalPiece('circle', DUMMY_DIRECTION);
  }
  const direction = parseDirection(map['direction']);
  if (direction === null) {
    issues.add('malformedDirection');
    return normalPiece('circle', DUMMY_DIRECTION);
  }

  if (kind === 'wild') {
    if (hasOwn(map, 'shape') || hasOwn(map, 'axis') || hasOwn(map, 'factor')) {
      issues.add('malformedPiece');
    }
    return wildPiece(direction);
  }

  if (kind === 'normal') {
    const shape = parseShape(map['shape']);
    if (shape === null) {
      issues.add('malformedShape');
      return normalPiece('circle', direction);
    }
    if (hasOwn(map, 'axis') || hasOwn(map, 'factor')) issues.add('malformedPiece');
    return normalPiece(shape, direction);
  }

  if (kind === 'bomb') {
    const shape = parseShape(map['shape']);
    if (shape === null) {
      issues.add('malformedShape');
      return bombPiece('circle', direction);
    }
    if (hasOwn(map, 'axis') || hasOwn(map, 'factor')) issues.add('malformedPiece');
    return bombPiece(shape, direction);
  }

  if (kind === 'lightning') {
    const shape = parseShape(map['shape']);
    const axis = parseAxis(map['axis']);
    if (shape === null) issues.add('malformedShape');
    if (axis === null) issues.add('malformedAxis');
    if (hasOwn(map, 'factor')) issues.add('malformedPiece');
    return lightningPiece(shape ?? 'circle', direction, axis ?? 'horizontal');
  }

  const shape = parseShape(map['shape']);
  if (shape === null) issues.add('malformedShape');
  if (map['factor'] !== 2) issues.add('malformedPiece');
  if (hasOwn(map, 'axis')) issues.add('malformedPiece');
  return multiplierPiece(shape ?? 'circle', direction);
}

export function parseV4Offer(raw: unknown, issues: V4Issues): V4OfferSlot {
  const map = asRecord(raw);
  if (map === null) {
    issues.add('malformedOfferSlot');
    return offerSpent();
  }
  const kind = map['kind'];
  if (kind === 'spent') {
    if (Object.getOwnPropertyNames(map).length !== 1) issues.add('malformedOfferSlot');
    return offerSpent();
  }
  if (kind === 'piece') {
    if (hasOwn(map, 'piece')) {
      return offerLive(parseV4Piece(map['piece'], issues));
    }
    const pieceMap = Object.create(null) as Record<string, unknown>;
    for (const key of Object.getOwnPropertyNames(map)) {
      if (key !== 'kind') pieceMap[key] = map[key];
    }
    if (!hasOwn(pieceMap, 'kind')) {
      issues.add('malformedKind');
      return offerLive(normalPiece('circle', DUMMY_DIRECTION));
    }
    return offerLive(parseV4Piece(pieceMap, issues));
  }
  issues.add('malformedOfferSlot');
  return offerSpent();
}

export function parseState(
  object: unknown,
  options?: { initial?: boolean },
): V4GameState {
  return parseV4GameState(object, options);
}

export function parseV4Move(raw: unknown): V4Move {
  const issues = new V4Issues();
  const map = asRecord(raw);
  if (map === null) throw new V4ValidationFailure(['malformedMove']);
  for (const key of Object.getOwnPropertyNames(map)) {
    if (key !== 'offerIndex' && key !== 'row' && key !== 'col') {
      issues.add('unexpectedProperty');
    }
  }
  if (!hasOwn(map, 'offerIndex') || !hasOwn(map, 'row') || !hasOwn(map, 'col')) {
    issues.add('missingField');
  }
  const offerIndex = map['offerIndex'];
  const row = map['row'];
  const col = map['col'];
  if (!isSafeInt(offerIndex) || offerIndex < 0 || offerIndex > 2) {
    issues.add('illegalOfferIndex');
  }
  if (!isNonNegativeInt(row) || !isNonNegativeInt(col)) issues.add('malformedCoordinate');
  issues.throwIfNeeded();
  return v4Move(offerIndex as number, row as number, col as number);
}

const V4_STATE_KEYS = new Set([
  'rulesVersion',
  'boardSize',
  'moveLimit',
  'baseMoveLimit',
  'bonusCap',
  'bonusGranted',
  'blocked',
  'cells',
  'offers',
  'futurePieces',
  'turnsUsed',
  'score',
  'status',
  'terminalReason',
]);

export function parseV4GameState(
  object: unknown,
  options?: { initial?: boolean },
): V4GameState {
  const issues = new V4Issues();
  const source = asRecord(object);
  if (source === null) {
    throw new V4ValidationFailure(['malformedBoard']);
  }
  for (const key of Object.getOwnPropertyNames(source)) {
    if (!V4_STATE_KEYS.has(key)) issues.add('unexpectedProperty');
  }
  if (source['rulesVersion'] !== RULES_VERSION_V4) {
    issues.add('unknownRulesVersion');
  }

  const reqInt = (key: string): number => {
    const value = source[key];
    if (!isNonNegativeInt(value)) {
      issues.add('integerOutOfRange');
      return 0;
    }
    return value;
  };

  const boardSize = reqInt('boardSize');
  const baseMoveLimit = reqInt('baseMoveLimit');
  const bonusCap = reqInt('bonusCap');
  const bonusGranted = reqInt('bonusGranted');
  if (bonusGranted > bonusCap || bonusCap < 0) issues.add('bonusInvariant');
  if (baseMoveLimit < 1) issues.add('illegalTurnCount');
  if (hasOwn(source, 'moveLimit')) {
    const moveLimit = source['moveLimit'];
    if (!isNonNegativeInt(moveLimit)) issues.add('integerOutOfRange');
    else {
      const sum = baseMoveLimit + bonusGranted;
      if (!Number.isSafeInteger(sum) || sum !== moveLimit) issues.add('bonusInvariant');
    }
  }

  const blockedRaw = source['blocked'];
  const blocked = [];
  if (Array.isArray(blockedRaw)) {
    for (const item of blockedRaw) {
      if (
        Array.isArray(item) &&
        item.length === 2 &&
        isSafeInt(item[0]) &&
        isSafeInt(item[1])
      ) {
        blocked.push(v4Coord(item[0], item[1]));
      } else {
        issues.add('malformedCoordinate');
      }
    }
  } else {
    issues.add('malformedBoard');
  }

  const cellsRaw = source['cells'];
  const cells: (V4Piece | null)[][] = [];
  if (Array.isArray(cellsRaw)) {
    for (const row of cellsRaw) {
      if (!Array.isArray(row)) {
        issues.add('malformedBoard');
        continue;
      }
      const out: (V4Piece | null)[] = [];
      for (const cell of row) {
        if (cell === null) out.push(null);
        else out.push(parseV4Piece(cell, issues));
      }
      cells.push(out);
    }
  } else {
    issues.add('malformedBoard');
  }

  const offersRaw = source['offers'];
  const offers: V4OfferSlot[] = [];
  if (Array.isArray(offersRaw) && offersRaw.length === 3) {
    for (const offer of offersRaw) offers.push(parseV4Offer(offer, issues));
  } else {
    issues.add('malformedOffers');
    offers.push(offerSpent(), offerSpent(), offerSpent());
  }

  const futureRaw = source['futurePieces'];
  const future: V4Piece[] = [];
  if (Array.isArray(futureRaw)) {
    for (const piece of futureRaw) future.push(parseV4Piece(piece, issues));
  } else {
    issues.add('missingField');
  }

  const turnsUsed = reqInt('turnsUsed');
  const score = reqInt('score');
  const statusRaw = source['status'];
  const status =
    typeof statusRaw === 'string' && STATUSES.has(statusRaw as V4GameStatus)
      ? (statusRaw as V4GameStatus)
      : null;
  if (status === null) issues.add('inconsistentStatus');

  let terminal: V4TerminalReason | null = null;
  const terminalRaw = source['terminalReason'];
  if (terminalRaw != null) {
    if (typeof terminalRaw === 'string' && TERMINALS.has(terminalRaw as V4TerminalReason)) {
      terminal = terminalRaw as V4TerminalReason;
    } else {
      issues.add('inconsistentTerminalReason');
    }
  }

  if (boardSize < 1 || cells.length !== boardSize) issues.add('malformedBoard');
  else {
    for (const row of cells) {
      if (row.length !== boardSize) {
        issues.add('malformedBoard');
        break;
      }
    }
  }

  const seenBlocked = new Set<string>();
  for (let index = 0; index < blocked.length; index += 1) {
    const coord = blocked[index];
    if (coord === undefined) continue;
    const key = `${String(coord.row)},${String(coord.column)}`;
    if (seenBlocked.has(key)) issues.add('duplicateBlocked');
    else seenBlocked.add(key);
    if (
      coord.row < 0 ||
      coord.column < 0 ||
      boardSize < 1 ||
      coord.row >= boardSize ||
      coord.column >= boardSize
    ) {
      issues.add('blockedOutOfRange');
      continue;
    }
    const row = cells[coord.row];
    if (row !== undefined && row[coord.column] != null) issues.add('blockedCellOccupied');
    if (index > 0) {
      const previous = blocked[index - 1];
      if (previous !== undefined) {
        const ordered =
          coord.row > previous.row ||
          (coord.row === previous.row && coord.column > previous.column);
        if (!ordered) issues.add('blockedNotRowMajor');
      }
    }
  }

  const budget = baseMoveLimit + bonusGranted;
  if (Number.isSafeInteger(budget) && turnsUsed > budget) issues.add('illegalTurnCount');
  if (status === 'ended' && terminal === null) issues.add('inconsistentTerminalReason');
  if (status === 'in_progress' && terminal !== null) issues.add('inconsistentStatus');

  issues.throwIfNeeded();

  const state = createV4GameState({
    boardSize,
    baseMoveLimit,
    bonusCap,
    bonusGranted,
    blocked,
    cells,
    offers,
    futurePieces: future,
    turnsUsed,
    score,
    status: status ?? 'in_progress',
    terminalReason: terminal,
  });

  if (options?.initial === true) {
    if (
      state.turnsUsed !== 0 ||
      state.score !== 0 ||
      state.status !== 'in_progress' ||
      state.terminalReason !== null ||
      state.bonusGranted !== 0 ||
      state.offers.some((slot) => slot.kind !== 'piece')
    ) {
      throw new V4ValidationFailure(['inconsistentStatus']);
    }
    if (findMatchesV4(state.cells).length > 0) {
      throw new V4ValidationFailure(['unresolvedInitialMatch']);
    }
  }
  return state;
}

export function validationCodes(error: unknown): readonly V4ValidationCode[] | null {
  if (error instanceof V4ValidationFailure) return error.codes;
  return null;
}
