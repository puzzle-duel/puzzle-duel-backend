/**
 * Deterministic core-001.v4 transition replay.
 * Does not consult clocks, databases, or client hashes.
 */

import { V4ValidationFailure, type V4GameplayRejection, type V4MoveSafety } from './failure.mts';
import { parseV4GameState, parseV4Move } from './parse.mts';
import { applyMoveV4, type V4MoveApplied } from './resolution.mts';
import { RULES_VERSION, type V4GameState } from './types.mts';

/** Soft fence for untrusted move ledgers. Not a product move budget. */
export const REPLAY_HARD_MOVE_CEILING = 10_000;

export type ReplaySuccess = Readonly<{
  ok: true;
  finalState: V4GameState;
  applied: readonly V4MoveApplied[];
}>;

export type ReplayFailure = Readonly<{
  ok: false;
  reason:
    | 'invalid_initial'
    | 'rules_version_mismatch'
    | 'invalid_move'
    | 'move_rejected'
    | 'move_unsafe'
    | 'replay_move_limit_exceeded'
    | 'post_terminal_move';
  codes?: readonly string[];
  safety?: V4MoveSafety;
  rejection?: V4GameplayRejection;
  state?: V4GameState;
  moveIndex?: number;
}>;

export type ReplayResult = ReplaySuccess | ReplayFailure;

export function replay(input: {
  initialState: unknown;
  moves: readonly unknown[];
  rulesVersion?: string;
  /**
   * When true, accept a non-initial snapshot. This does not authenticate it.
   */
  allowNonInitialTrustedSnapshot?: boolean;
}): ReplayResult {
  const pinned = input.rulesVersion ?? RULES_VERSION;
  if (pinned !== RULES_VERSION) {
    return {
      ok: false,
      reason: 'rules_version_mismatch',
    };
  }
  if (input.moves.length > REPLAY_HARD_MOVE_CEILING) {
    return { ok: false, reason: 'replay_move_limit_exceeded' };
  }

  let state: V4GameState;
  try {
    state = parseV4GameState(input.initialState, {
      initial: input.allowNonInitialTrustedSnapshot !== true,
    });
  } catch (error) {
    if (error instanceof V4ValidationFailure) {
      return { ok: false, reason: 'invalid_initial', codes: error.codes };
    }
    throw error;
  }

  const applied: V4MoveApplied[] = [];
  for (let moveIndex = 0; moveIndex < input.moves.length; moveIndex += 1) {
    if (state.status === 'ended') {
      return { ok: false, reason: 'post_terminal_move', moveIndex, state };
    }
    let move;
    try {
      move = parseV4Move(input.moves[moveIndex]);
    } catch (error) {
      if (error instanceof V4ValidationFailure) {
        return {
          ok: false,
          reason: 'invalid_move',
          codes: error.codes,
          moveIndex,
          state,
        };
      }
      throw error;
    }
    const result = applyMoveV4(state, move);
    if (result.kind === 'rejected') {
      return {
        ok: false,
        reason: 'move_rejected',
        rejection: result.code,
        moveIndex,
        state: result.state,
      };
    }
    if (result.kind === 'unsafe') {
      return {
        ok: false,
        reason: 'move_unsafe',
        safety: result.reason,
        moveIndex,
        state: result.state,
      };
    }
    applied.push(result);
    state = result.finalState;
  }

  return {
    ok: true,
    finalState: state,
    applied: Object.freeze(applied),
  };
}
