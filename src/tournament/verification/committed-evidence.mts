/**
 * PZD-79 candidate bridge for already committed Celestial H1 evidence.
 * NOT a client-first admission protocol. Digest is computed from trusted rows,
 * never supplied by the phone. PostgreSQL 18 encoding v1; no private plan
 * bytes are returned to the worker by this identity query.
 */
import type pg from 'pg';
import { enqueueVerification, type VerificationIdentity } from './verification-queue.mts';

export interface CommittedVerificationEvidence extends VerificationIdentity {
  readonly playerId: string;
  readonly writerGeneration: number;
}
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const HEX = /^[0-9a-f]{64}$/;

// Include every durable source read by loadProof(), plus writer/receipt cutoff
// evidence. Date and private bytea encoding are explicit. Only the FINAL
// committed H1 receipt can seed this queue. Never use client result JSON as
// proof; journal entries here are already server-adjudicated records.
const EVIDENCE_IDENTITY_SQL = `
  SELECT c.series_id::text AS series_id,c.player_id,
    f.writer_generation::text AS writer_generation,j.admission_id::text AS final_admission_id,
    encode(sha256(convert_to(jsonb_build_object(
      'encoding','pzd-deferred-committed-celestial-pg18-v1',
      'claim',jsonb_build_array(c.series_id,c.player_id,to_char(c.original_utc_date,'YYYY-MM-DD'),
        c.started_at_ms,c.manifest_digest,c.status),
      'writer',jsonb_build_array(w.player_id,w.writer_generation),
      'fence',jsonb_build_array(f.status,f.writer_generation,f.board_revision,f.score,
        f.results_published,f.last_applied_admission_id,f.hard_cutoff_at_ms),
      'bindings',(SELECT jsonb_agg(to_jsonb(b) ORDER BY b.subgame_ordinal)
        FROM public.trusted_challenge_binding b WHERE b.series_key=c.series_id::text AND b.player_id=c.player_id),
      'snapshots',(SELECT jsonb_agg(to_jsonb(s) ORDER BY s.subgame_ordinal)
        FROM public.authoritative_game_snapshot s WHERE s.series_key=c.series_id::text AND s.player_id=c.player_id),
      'ledger',(SELECT jsonb_agg(to_jsonb(l) ORDER BY l.subgame_ordinal,l.admission_seq,l.admission_id)
        FROM public.accepted_move_ledger l WHERE l.series_key=c.series_id::text AND l.player_id=c.player_id),
      'journal',(SELECT jsonb_agg(jsonb_build_array(a.admission_id,a.outcome,a.command_type,a.admission_seq,
        a.player_id,a.series_key,a.trusted_received_at_ms,a.db_trusted_received_at_ms,
        a.writer_generation,a.expected_board_revision,a.payload_hash,a.idempotency_key)
        ORDER BY a.admission_seq)
        FROM public.command_admission_journal a
        WHERE a.series_key=c.series_id::text AND a.player_id=c.player_id AND
          ((a.outcome='applied' AND a.command_type='advance') OR a.admission_id IN
            (SELECT l.admission_id FROM public.accepted_move_ledger l WHERE l.series_key=c.series_id::text AND l.player_id=c.player_id))),
      'manifest',jsonb_build_array(m.manifest_digest,m.content_version,m.manifest_text),
      'plans',(SELECT jsonb_agg(jsonb_build_array(p.subgame_ordinal,p.manifest_id,p.row_plan_version,
        p.board_size,p.move_limit,p.row_capacity,encode(p.row_payload,'hex'),p.row_plan_digest)
        ORDER BY p.subgame_ordinal) FROM public.tournament_celestial_row_plan p WHERE p.manifest_digest=c.manifest_digest)
    )::text,'UTF8')),'hex') AS evidence_digest
  FROM public.tournament_daily_claim c
  JOIN public.series_fence_state f ON f.series_key=c.series_id::text
  JOIN public.tournament_series_writer w ON w.series_key=c.series_id::text AND w.player_id::text=c.player_id
  JOIN public.command_admission_journal j ON j.admission_id=f.last_applied_admission_id
    AND j.series_key=c.series_id::text AND j.player_id=c.player_id
  JOIN public.authoritative_game_snapshot h ON h.series_key=c.series_id::text
    AND h.player_id=c.player_id AND h.subgame_ordinal=6 AND h.produced_by_admission_id=j.admission_id
  JOIN public.accepted_move_ledger last_move ON last_move.series_key=c.series_id::text
    AND last_move.player_id=c.player_id AND last_move.subgame_ordinal=6 AND last_move.admission_id=j.admission_id
  JOIN public.tournament_utc_daily_manifest m ON m.manifest_digest=c.manifest_digest
  WHERE c.series_id=$1::uuid AND j.admission_id=$2::uuid
    AND c.status IN ('ACTIVE','AWAIT_ADVANCE') AND f.status='AWAIT_ADVANCE'
    AND f.results_published=false AND w.writer_generation=f.writer_generation
    AND j.command_type='move' AND j.outcome='applied'
    AND f.hard_cutoff_at_ms IS NOT NULL
    AND j.trusted_received_at_ms<f.hard_cutoff_at_ms AND j.db_trusted_received_at_ms<f.hard_cutoff_at_ms
    AND last_move.terminal_after=true AND last_move.admission_seq=j.admission_seq
    AND h.status='ended' AND h.ledger_admission_seq=j.admission_seq
    AND (SELECT count(*) FROM public.tournament_celestial_row_plan p WHERE p.manifest_digest=c.manifest_digest)=6
    AND NOT EXISTS (SELECT 1 FROM public.tournament_daily_series_completion x WHERE x.series_id=c.series_id)
`;

export async function readCommittedVerificationEvidence(
  db: pg.PoolClient, seriesId: string, finalAdmissionId: string,
): Promise<CommittedVerificationEvidence> {
  if (!UUID.test(seriesId) || !UUID.test(finalAdmissionId)) throw new Error('VERIFICATION_IDENTITY_INVALID');
  const result = await db.query<{
    series_id:string;player_id:string;writer_generation:string;final_admission_id:string;evidence_digest:string;
  }>(EVIDENCE_IDENTITY_SQL,[seriesId,finalAdmissionId]);
  const row=result.rows[0];
  if(result.rowCount!==1 || !row || row.series_id!==seriesId || row.final_admission_id!==finalAdmissionId ||
    !row.player_id || !HEX.test(row.evidence_digest)) throw new Error('VERIFICATION_COMMITTED_EVIDENCE_UNAVAILABLE');
  const writerGeneration=Number(row.writer_generation);
  if(!Number.isSafeInteger(writerGeneration)||writerGeneration<1) throw new Error('VERIFICATION_COMMITTED_EVIDENCE_UNAVAILABLE');
  return Object.freeze({seriesId,finalAdmissionId,evidenceDigest:row.evidence_digest,
    playerId:row.player_id,writerGeneration});
}

/** Compare all queue identity fields, not just the digest. No raw score input. */
export function assertCommittedEvidenceMatches(expected: VerificationIdentity, actual: VerificationIdentity): void {
  if(expected.seriesId!==actual.seriesId || expected.finalAdmissionId!==actual.finalAdmissionId ||
    expected.evidenceDigest!==actual.evidenceDigest) throw new Error('VERIFICATION_EVIDENCE_CHANGED');
}

/** Candidate ingress seam: only after server H1 outcome is applied in the
 * same open transaction and canonical weekly/series fences are held. */
export async function enqueueCommittedVerificationCandidate(
  tx: pg.PoolClient,seriesId:string,finalAdmissionId:string,
): Promise<'inserted'|'existing'> {
  return enqueueVerification(tx,await readCommittedVerificationEvidence(tx,seriesId,finalAdmissionId));
}
