/**
 * Independent pure TypeScript CORE-001.v4 gameplay engine (PZD-64).
 *
 * Mirrors the Dart `core001_v4` resolver. Does not import or mutate core-001.v3.
 */

export { grantBonus, requestedBonusForWaves } from './bonus.mts';

export { resolveSpecialClosure, type V4Activation, type V4ClosureResult } from './effects.mts';

export {
  V4Issues,
  V4ValidationFailure,
  V4ValidationFailure as ValidationFailure,
  type V4GameplayRejection,
  type V4MoveSafety,
  type V4ValidationCode,
} from './failure.mts';

export { findMatchesV4 } from './match.mts';

export {
  parseState,
  parseV4GameState,
  parseV4Move,
  parseV4Offer,
  parseV4Piece,
} from './parse.mts';

export {
  applyPlacementV4,
  type V4PlacementApplied,
  type V4PlacementRejected,
  type V4PlacementResult,
  type V4PlacementUnsafe,
} from './placement.mts';

export {
  applyMoveV4,
  applyMoveV4 as applyMove,
  type V4MoveApplied,
  type V4MoveRejected,
  type V4MoveResult,
  type V4MoveUnsafe,
  type V4WaveResult,
} from './resolution.mts';

export { applyShiftV4, type V4MovedPiece, type V4ShiftResult } from './shift.mts';

export { replay, REPLAY_HARD_MOVE_CEILING, type ReplayResult } from './replay.mts';

export {
  canonicalJsonV4,
  sha256HexOfUtf8V4,
  stateHashV4,
  V4CanonicalJsonException,
  V4_JSON_MAX_SAFE_INTEGER,
} from './canonical.mts';

export {
  RULES_VERSION,
  RULES_VERSION_V4,
  V4_SHAPES,
  blockedKeySet,
  bombPiece,
  compareRowMajor,
  coordKey,
  coordKeyOf,
  copyCells,
  createV4GameState,
  directionDelta,
  effectiveMoveLimit,
  freezeCells,
  hasActivationEffect,
  inBounds,
  isSelectable,
  isWild,
  lightningPiece,
  multiplierPiece,
  normalPiece,
  occupiedCount,
  offerLive,
  offerSpent,
  offerToJson,
  pieceAt,
  pieceOrNull,
  pieceToJson,
  requireShape,
  shapeLexRank,
  stateToJson,
  v4Coord,
  v4Move,
  wildPiece,
  type MutableV4Cells,
  type V4Axis,
  type V4Cells,
  type V4Coord,
  type V4Direction,
  type V4GameState,
  type V4GameStatus,
  type V4Move,
  type V4OfferLive,
  type V4OfferSlot,
  type V4OfferSpent,
  type V4Piece,
  type V4PieceKind,
  type V4Shape,
  type V4TerminalReason,
} from './types.mts';
