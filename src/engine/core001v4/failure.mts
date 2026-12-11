/**
 * Validation and move-safety codes for core-001.v4 only.
 * Identifiers match the Dart enum names.
 */

export type V4ValidationCode =
  | 'missingField'
  | 'unexpectedProperty'
  | 'unknownRulesVersion'
  | 'malformedBoard'
  | 'malformedCoordinate'
  | 'blockedOutOfRange'
  | 'duplicateBlocked'
  | 'blockedNotRowMajor'
  | 'blockedCellOccupied'
  | 'malformedPiece'
  | 'malformedShape'
  | 'malformedDirection'
  | 'malformedAxis'
  | 'malformedKind'
  | 'malformedOffers'
  | 'illegalTurnCount'
  | 'malformedScore'
  | 'inconsistentStatus'
  | 'unresolvedInitialMatch'
  | 'malformedMove'
  | 'illegalOfferIndex'
  | 'malformedOfferSlot'
  | 'inconsistentTerminalReason'
  | 'spentWithFuturePieces'
  | 'integerOutOfRange'
  | 'bonusInvariant';

export class V4ValidationFailure extends Error {
  readonly codes: readonly V4ValidationCode[];

  constructor(codes: readonly V4ValidationCode[]) {
    const unique: V4ValidationCode[] = [];
    for (const code of codes) {
      if (!unique.includes(code)) unique.push(code);
    }
    super(`V4ValidationFailure(${unique.join(', ')})`);
    this.name = 'V4ValidationFailure';
    this.codes = Object.freeze(unique);
  }
}

export type V4GameplayRejection = 'blockedTap' | 'occupiedTap' | 'gameEnded';

export type V4MoveSafety =
  | 'tapOutOfBounds'
  | 'offerUnavailable'
  | 'unresolvedPreMoveMatch'
  | 'cascadeCorrupt'
  | 'cascadeBoundExceeded'
  | 'invalidShiftGeometry'
  | 'invalidFinalState'
  | 'scoreOverflow'
  | 'integerOverflow'
  | 'rulesVersionMismatch';

export class V4Issues {
  readonly codes: V4ValidationCode[] = [];

  add(code: V4ValidationCode): void {
    if (!this.codes.includes(code)) this.codes.push(code);
  }

  get isEmpty(): boolean {
    return this.codes.length === 0;
  }

  throwIfNeeded(): void {
    if (this.codes.length > 0) throw new V4ValidationFailure(this.codes);
  }
}
