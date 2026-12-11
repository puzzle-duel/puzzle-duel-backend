/** Coherent, owned public projection. No raw persisted envelope on the wire. */
import type pg from 'pg';
import { PostgresTrustedChallengeStore, PostgresAuthoritativeSnapshotStore, PostgresAcceptedMoveLedger } from './postgres-stores.mts';
import { loadBoundCelestialEngine } from './celestial-plan-binding.mts';
import { CELESTIAL_FLOW_RANKED_RULES } from '../ruleset/ranked-ruleset.mts';
import { celestialRankedStateHash, type BoundCelestialRankedEngine } from '../../engine/dynamic-fun/celestial-ranked.mts';

export async function loadCelestialPublicBoard(
  db: pg.Pool | pg.PoolClient,
  args: { seriesKey: string; playerId: string; ordinal: number; expectedRevision: number; expectedHash: string },
): Promise<ReturnType<BoundCelestialRankedEngine['publicSnapshot']>> {
  const { seriesKey, playerId, ordinal, expectedRevision, expectedHash } = args;
  const binding = await new PostgresTrustedChallengeStore(db).get(seriesKey, playerId, ordinal);
  const snapshot = await new PostgresAuthoritativeSnapshotStore(db).get(seriesKey, playerId, ordinal);
  if (!binding || binding.rulesVersion !== CELESTIAL_FLOW_RANKED_RULES ||
      !snapshot || !snapshot.rankedStateJson || snapshot.challengeId !== binding.challengeId ||
      snapshot.boardRevision !== expectedRevision || snapshot.stateHash !== expectedHash) {
    throw new Error('CELESTIAL_PUBLIC_CHECKPOINT_MISMATCH');
  }
  const engine = await loadBoundCelestialEngine(db, binding);
  const state = engine.restore(snapshot.rankedStateJson, snapshot.moveCursor === 0);
  const history = await new PostgresAcceptedMoveLedger(db).list(seriesKey, playerId, ordinal);
  const last = history[history.length - 1];
  if (snapshot.moveCursor !== history.length || state.board.turnsUsed !== history.length ||
      state.board.status !== snapshot.status || state.board.terminalReason !== snapshot.terminalReason ||
      celestialRankedStateHash(state) !== expectedHash ||
      (last ? last.rulesVersion !== binding.rulesVersion || last.challengeId !== binding.challengeId ||
        last.stateHashAfter !== expectedHash || last.boardRevisionAfter !== expectedRevision ||
        last.scoreAfter !== snapshot.score || last.admissionSeq !== snapshot.ledgerAdmissionSeq ||
        last.admissionId !== snapshot.producedByAdmissionId
        : expectedHash !== binding.initialStateDigest || snapshot.producedByAdmissionId !== null)) {
    throw new Error('CELESTIAL_PUBLIC_LEDGER_MISMATCH');
  }
  return engine.publicSnapshot(state);
}
