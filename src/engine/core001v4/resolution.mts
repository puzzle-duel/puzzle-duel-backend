/**
 * core-001.v4 move resolution: place → wild match → special closure → shift.
 */

import { grantBonus } from './bonus.mts';
import { resolveSpecialClosure, type V4Activation } from './effects.mts';
import type { V4GameplayRejection, V4MoveSafety } from './failure.mts';
import { findMatchesV4 } from './match.mts';
import { applyPlacementV4 } from './placement.mts';
import { applyShiftV4, type V4MovedPiece } from './shift.mts';
import {
  RULES_VERSION_V4,
  copyCells,
  createV4GameState,
  isSelectable,
  occupiedCount,
  offerLive,
  offerSpent,
  pieceAt,
  type V4Cells,
  type V4Coord,
  type V4GameState,
  type V4Move,
  type V4OfferSlot,
} from './types.mts';

export type V4WaveResult = Readonly<{
  wave: number;
  cleared: readonly V4Coord[];
  activations: readonly V4Activation[];
  moved: readonly V4MovedPiece[];
  scoreDelta: number;
  hasMultiplier: boolean;
}>;

export type V4MoveRejected = Readonly<{
  kind: 'rejected';
  code: V4GameplayRejection;
  state: V4GameState;
}>;

export type V4MoveUnsafe = Readonly<{
  kind: 'unsafe';
  reason: V4MoveSafety;
  state: V4GameState;
}>;

export type V4MoveApplied = Readonly<{
  kind: 'applied';
  before: V4GameState;
  finalState: V4GameState;
  waves: readonly V4WaveResult[];
  bonusGrantedThisMove: number;
  landing: V4Coord;
}>;

export type V4MoveResult = V4MoveRejected | V4MoveUnsafe | V4MoveApplied;

function unsafe(reason: V4MoveSafety, state: V4GameState): V4MoveUnsafe {
  return Object.freeze({ kind: 'unsafe', reason, state });
}

function safeProduct(factors: readonly number[]): number | null {
  let product = 1;
  for (const factor of factors) {
    if (!Number.isSafeInteger(factor) || factor < 0) return null;
    product *= factor;
    if (!Number.isSafeInteger(product)) return null;
  }
  return product;
}

function safeAdd(left: number, right: number): number | null {
  if (!Number.isSafeInteger(left) || !Number.isSafeInteger(right)) return null;
  const sum = left + right;
  if (!Number.isSafeInteger(sum)) return null;
  return sum;
}

export function applyMoveV4(state: V4GameState, move: V4Move): V4MoveResult {
  try {
    return resolveMoveV4(state, move);
  } catch {
    return unsafe('invalidFinalState', state);
  }
}

function resolveMoveV4(state: V4GameState, move: V4Move): V4MoveResult {
  if (state.rulesVersion !== RULES_VERSION_V4) {
    return unsafe('rulesVersionMismatch', state);
  }
  if (
    state.bonusGranted < 0 ||
    state.bonusCap < 0 ||
    state.baseMoveLimit < 1 ||
    state.bonusGranted > state.bonusCap
  ) {
    return unsafe('invalidFinalState', state);
  }
  const limitNow = safeAdd(state.baseMoveLimit, state.bonusGranted);
  if (limitNow === null) return unsafe('integerOverflow', state);
  if (state.status === 'in_progress' && state.turnsUsed >= limitNow) {
    return unsafe('invalidFinalState', state);
  }
  if (findMatchesV4(state.cells).length > 0) {
    return unsafe('unresolvedPreMoveMatch', state);
  }

  const placed = applyPlacementV4(state, move);
  if (placed.kind === 'rejected') {
    return Object.freeze({ kind: 'rejected', code: placed.code, state });
  }
  if (placed.kind === 'unsafe') return unsafe(placed.reason, state);

  let board = copyCells(placed.cells);
  const waves: V4WaveResult[] = [];
  const initialOccupied = occupiedCount(board);
  const maxWaves = Math.floor(initialOccupied / 3);

  while (true) {
    const matches = findMatchesV4(board);
    if (matches.length === 0) break;
    if (waves.length >= maxWaves) return unsafe('cascadeBoundExceeded', state);

    const snapshot = copyCells(board);
    const closure = resolveSpecialClosure({
      snapshot,
      matchCells: matches,
      blocked: state.blocked,
    });
    if (closure.cleared.length < 3) return unsafe('cascadeCorrupt', state);

    const beforeOcc = occupiedCount(board);
    const afterClear = copyCells(board);
    for (const cell of closure.cleared) {
      if (pieceAt(afterClear, cell.row, cell.column) === null) {
        return unsafe('cascadeCorrupt', state);
      }
      const row = afterClear[cell.row];
      if (row === undefined) return unsafe('cascadeCorrupt', state);
      row[cell.column] = null;
    }
    if (occupiedCount(afterClear) !== beforeOcc - closure.cleared.length) {
      return unsafe('cascadeCorrupt', state);
    }

    let shift;
    try {
      shift = applyShiftV4(afterClear, state.blocked);
    } catch {
      return unsafe('invalidShiftGeometry', state);
    }
    if (occupiedCount(shift.cells) !== beforeOcc - closure.cleared.length) {
      return unsafe('cascadeCorrupt', state);
    }

    const waveIndex = waves.length + 1;
    const mult = closure.hasMultiplier ? 2 : 1;
    const scoreDelta = safeProduct([closure.cleared.length, 100, waveIndex, mult]);
    if (scoreDelta === null) return unsafe('scoreOverflow', state);
    waves.push(
      Object.freeze({
        wave: waveIndex,
        cleared: closure.cleared,
        activations: closure.activations,
        moved: shift.moved,
        scoreDelta,
        hasMultiplier: closure.hasMultiplier,
      }),
    );
    board = copyCells(shift.cells);
  }

  let totalScore = state.score;
  for (const wave of waves) {
    const next = safeAdd(totalScore, wave.scoreDelta);
    if (next === null) return unsafe('scoreOverflow', state);
    totalScore = next;
  }

  const bonus = grantBonus({
    waveCount: waves.length,
    bonusCap: state.bonusCap,
    bonusGranted: state.bonusGranted,
  });
  const newBonusGranted = safeAdd(state.bonusGranted, bonus);
  if (newBonusGranted === null) return unsafe('integerOverflow', state);
  const effectiveLimit = safeAdd(state.baseMoveLimit, newBonusGranted);
  const turnsUsed = safeAdd(state.turnsUsed, 1);
  if (effectiveLimit === null || turnsUsed === null) return unsafe('integerOverflow', state);

  const offers: [V4OfferSlot, V4OfferSlot, V4OfferSlot] = [
    state.offers[0],
    state.offers[1],
    state.offers[2],
  ];
  const future = placed.remainingFuture.slice();
  let nextSlot: V4OfferSlot;
  if (turnsUsed >= effectiveLimit) {
    nextSlot = offerSpent();
  } else if (placed.replaced) {
    const replacement = state.futurePieces[0];
    nextSlot = replacement === undefined ? offerSpent() : offerLive(replacement);
  } else {
    nextSlot = offerSpent();
  }
  if (placed.offerIndex === 0) offers[0] = nextSlot;
  else if (placed.offerIndex === 1) offers[1] = nextSlot;
  else offers[2] = nextSlot;

  let status = state.status;
  let terminal = state.terminalReason;
  if (turnsUsed >= effectiveLimit) {
    status = 'ended';
    terminal = 'move_limit_reached';
  } else if (!hasLegalMove(board, state.blocked, offers, state.boardSize)) {
    status = 'ended';
    terminal = 'no_legal_moves';
  } else {
    status = 'in_progress';
    terminal = null;
  }

  const finalState = createV4GameState({
    boardSize: state.boardSize,
    baseMoveLimit: state.baseMoveLimit,
    bonusCap: state.bonusCap,
    bonusGranted: newBonusGranted,
    blocked: state.blocked,
    cells: board,
    offers,
    futurePieces: turnsUsed >= effectiveLimit ? state.futurePieces : future,
    turnsUsed,
    score: totalScore,
    status,
    terminalReason: terminal,
  });

  return Object.freeze({
    kind: 'applied',
    before: state,
    finalState,
    waves: Object.freeze(waves.slice()),
    bonusGrantedThisMove: bonus,
    landing: placed.landing,
  });
}

function hasLegalMove(
  cells: V4Cells,
  blocked: readonly V4Coord[],
  offers: readonly V4OfferSlot[],
  boardSize: number,
): boolean {
  let anyOffer = false;
  for (const offer of offers) {
    if (isSelectable(offer)) anyOffer = true;
  }
  if (!anyOffer) return false;
  const obstacles = new Set(blocked.map((coord) => `${coord.row},${coord.column}`));
  for (let r = 0; r < boardSize; r += 1) {
    for (let c = 0; c < boardSize; c += 1) {
      if (obstacles.has(`${r},${c}`)) continue;
      if (pieceAt(cells, r, c) === null) return true;
    }
  }
  return false;
}
