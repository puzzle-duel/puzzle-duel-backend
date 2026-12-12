/**
 * PZD-64 Phase 1C — single authoritative per-move transition for both
 * ranked rulesets. Legacy `core-001.v3` keeps full ledger replay per move.
 * Dynamic Fun resumes from the server-written snapshot only after its
 * recomputed envelope hash matches the ledger watermark; publication
 * re-verifies by full replay.
 */
import {
  replayCore001V3,
  stateToJson,
  type Move,
  type MoveApplied,
} from '../../engine/core001v3/index.mts';
import {
  applyRankedMove,
  LEGACY_RANKED_RULES,
  CELESTIAL_FLOW_RANKED_RULES,
  rankedHash,
  rankedToJson,
  resumeRankedFromSnapshot,
  type RankedRuntime,
} from '../ruleset/ranked-ruleset.mts';
import type { BoundCelestialRankedEngine, CelestialRankedEvent } from '../../engine/dynamic-fun/celestial-ranked.mts';
import type { DynamicFunMoveTrace } from '../../engine/dynamic-fun/ranked.mts';
import type { AcceptedMoveLedgerEntry, AuthoritativeGameSnapshot } from './move-ledger.mts';
import type { TrustedChallengeBinding } from './trusted-challenge.mts';

export type RankedMoveRejection = 'REPLAY_MISMATCH' | 'POST_TERMINAL' | 'MOVE_REJECTED' | 'MOVE_UNSAFE';

export type PreparedRankedMove =
  | Readonly<{ ok: false; reason: RankedMoveRejection }>
  | Readonly<{
      ok: true;
      beforeHash: string;
      afterHash: string;
      applied: MoveApplied;
      next: RankedRuntime;
      /** Snapshot `state_json` payload for Dynamic Fun; undefined for legacy. */
      rankedStateJson: Record<string, unknown> | undefined;
      trace: DynamicFunMoveTrace | null;
      celestialEvents?: readonly CelestialRankedEvent[];
      celestialComboCount?: number;
    }>;

export function prepareRankedMove(args: {
  challenge: TrustedChallengeBinding;
  history: readonly AcceptedMoveLedgerEntry[];
  snapshot: AuthoritativeGameSnapshot | null;
  move: Move;
  celestialEngine?: BoundCelestialRankedEngine;
}): PreparedRankedMove {
  const { challenge, history, snapshot, move, celestialEngine } = args;
  if (challenge.rulesVersion === CELESTIAL_FLOW_RANKED_RULES && !celestialEngine) {
    return { ok: false, reason: 'REPLAY_MISMATCH' };
  }
  let current: RankedRuntime;
  let beforeHash: string;
  if (challenge.rulesVersion === LEGACY_RANKED_RULES) {
    const replayed = replayCore001V3({
      initialState: stateToJson(challenge.initialState),
      moves: history.map((h) => ({
        offerIndex: h.move.offerIndex,
        tap: [h.move.tap.row, h.move.tap.column],
      })),
    });
    if (!replayed.ok) return { ok: false, reason: 'REPLAY_MISMATCH' };
    if (snapshot && snapshot.stateHash !== replayed.stateHash) {
      return { ok: false, reason: 'REPLAY_MISMATCH' };
    }
    current = { rulesVersion: LEGACY_RANKED_RULES, board: replayed.finalState, dynamicFun: null };
    beforeHash = replayed.stateHash;
  } else {
    if (history.some((h) => h.rulesVersion !== challenge.rulesVersion)) {
      return { ok: false, reason: 'REPLAY_MISMATCH' };
    }
    if (!snapshot || !snapshot.rankedStateJson) return { ok: false, reason: 'REPLAY_MISMATCH' };
    const last = history[history.length - 1];
    const expectedHash = last ? last.stateHashAfter : challenge.initialStateDigest;
    const resumed = resumeRankedFromSnapshot({
      rules: challenge.rulesVersion,
      snapshotStateJson: snapshot.rankedStateJson,
      snapshotStateHash: snapshot.stateHash,
      snapshotMoveCursor: snapshot.moveCursor,
      ledgerLength: history.length,
      expectedHash,
    });
    if (resumed === null) return { ok: false, reason: 'REPLAY_MISMATCH' };
    if (challenge.rulesVersion === CELESTIAL_FLOW_RANKED_RULES) {
      // All rows must belong to this exact game; the cumulative score column
      // is a series score, while the inner board score is subgame-local.
      if (!celestialEngine || !challenge.rankedInitialJson ||
          snapshot.seriesKey !== challenge.seriesKey || snapshot.playerId !== challenge.playerId ||
          snapshot.subgameOrdinal !== challenge.subgameOrdinal || snapshot.challengeId !== challenge.challengeId ||
          resumed.board.turnsUsed !== history.length ||
          snapshot.status !== resumed.board.status || snapshot.terminalReason !== resumed.board.terminalReason) {
        return { ok: false, reason: 'REPLAY_MISMATCH' };
      }
      let hash = challenge.initialStateDigest;
      let score = 0;
      let revision = -1;
      let seq = -1;
      for (const entry of history) {
        if (entry.seriesKey !== challenge.seriesKey || entry.playerId !== challenge.playerId ||
            entry.subgameOrdinal !== challenge.subgameOrdinal || entry.challengeId !== challenge.challengeId ||
            entry.stateHashBefore !== hash || !Number.isSafeInteger(entry.scoreDelta) ||
            entry.scoreDelta < 0 || entry.boardRevisionAfter <= revision || entry.admissionSeq <= seq) {
          return { ok: false, reason: 'REPLAY_MISMATCH' };
        }
        hash = entry.stateHashAfter;
        score += entry.scoreDelta;
        revision = entry.boardRevisionAfter;
        seq = entry.admissionSeq;
      }
      if (score !== resumed.board.score ||
          (last && (last.scoreAfter !== snapshot.score || last.boardRevisionAfter !== snapshot.boardRevision ||
            last.admissionSeq !== snapshot.ledgerAdmissionSeq ||
            last.admissionId !== snapshot.producedByAdmissionId))) {
        return { ok: false, reason: 'REPLAY_MISMATCH' };
      }
      try {
        const initial = celestialEngine.restore(challenge.rankedInitialJson, true);
        const restored = celestialEngine.restore(snapshot.rankedStateJson);
        if (rankedHash({ rulesVersion: CELESTIAL_FLOW_RANKED_RULES, board: initial.board,
              dynamicFun: null, celestial: initial }) !== challenge.initialStateDigest ||
            rankedHash({ rulesVersion: CELESTIAL_FLOW_RANKED_RULES, board: restored.board,
              dynamicFun: null, celestial: restored }) !== expectedHash) {
          return { ok: false, reason: 'REPLAY_MISMATCH' };
        }
      } catch { return { ok: false, reason: 'REPLAY_MISMATCH' }; }
    }
    current = resumed;
    beforeHash = expectedHash;
  }
  if (current.board.status === 'ended') return { ok: false, reason: 'POST_TERMINAL' };
  const applied = applyRankedMove(current, move, celestialEngine);
  if (applied.kind === 'rejected') return { ok: false, reason: 'MOVE_REJECTED' };
  if (applied.kind !== 'applied') return { ok: false, reason: 'MOVE_UNSAFE' };
  return {
    ok: true,
    beforeHash,
    afterHash: rankedHash(applied.next),
    applied: applied.applied,
    next: applied.next,
    rankedStateJson: applied.next.rulesVersion !== LEGACY_RANKED_RULES ? rankedToJson(applied.next) : undefined,
    trace: applied.trace,
    ...(applied.celestialEvents ? { celestialEvents: applied.celestialEvents, celestialComboCount: applied.celestialComboCount } : {}),
  };
}