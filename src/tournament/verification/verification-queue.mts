/**
 * PZD-79 queue foundation. Not mounted by any HTTP handler or worker entrypoint.
 * Ingress must supply an already durable, ownership-checked, final transcript
 * identity. Never accept a client-provided score, digest or receipt as authority.
 */
import { randomUUID } from 'node:crypto';
import type pg from 'pg';

type Db = pg.Pool | pg.PoolClient;
export const MAX_ATTEMPTS = 3;
export const LEASE_MS = 120_000;
const DIGEST = /^[0-9a-f]{64}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
export type VerificationIdentity = Readonly<{
  seriesId: string;
  evidenceDigest: string;
  finalAdmissionId: string;
}>;
export type VerificationLease = VerificationIdentity & Readonly<{
  leaseId: string;
  attempts: number;
}>;
type JobRow = {
  series_id: string; evidence_digest: string; final_admission_id: string;
  lease_id: string; attempts: number;
};

function assertIdentity(input: VerificationIdentity): void {
  if (!UUID.test(input.seriesId) || !DIGEST.test(input.evidenceDigest)
      || !input.finalAdmissionId || input.finalAdmissionId.length > 128) {
    throw new Error('VERIFICATION_IDENTITY_INVALID');
  }
}
function leaseParams(lease: VerificationLease): string[] {
  assertIdentity(lease);
  if (!UUID.test(lease.leaseId)) throw new Error('VERIFICATION_LEASE_INVALID');
  return [lease.seriesId, lease.leaseId, lease.evidenceDigest, lease.finalAdmissionId];
}
const OWNED_LEASE = `series_id = $1 AND lease_id = $2 AND evidence_digest = $3
  AND final_admission_id = $4 AND state = 'running' AND lease_until > clock_timestamp()`;

/** Must be called within the transaction committing trusted final ingress. */
export async function enqueueVerification(
  tx: pg.PoolClient, input: VerificationIdentity,
): Promise<'inserted' | 'existing'> {
  assertIdentity(input);
  const parameters = [input.seriesId, input.evidenceDigest, input.finalAdmissionId];
  const inserted = await tx.query(
    `INSERT INTO public.tournament_verification_job(series_id,evidence_digest,final_admission_id)
      VALUES ($1,$2,$3) ON CONFLICT (series_id) DO NOTHING RETURNING series_id`, parameters,
  );
  if (inserted.rowCount === 1) return 'inserted';
  const existing = await tx.query(
    `SELECT series_id FROM public.tournament_verification_job
      WHERE series_id=$1 AND evidence_digest=$2 AND final_admission_id=$3`, parameters,
  );
  if (existing.rowCount !== 1) throw new Error('VERIFICATION_ADMISSION_CONFLICT');
  return 'existing';
}

/** Atomic, bounded expiry cleanup and claim. No replay or engine work in this transaction. */
export async function claimVerification(db: Db): Promise<VerificationLease | null> {
  // One round trip. Pending ready and expired retryable jobs use their
  // separate partial indexes; each candidate scan locks at most one row.
  // Exhausted and retryable attempt predicates are disjoint, so the
  // quarantine UPDATE cannot target the row chosen by the claim UPDATE.
  const result=await db.query<JobRow>(
    `WITH expired AS MATERIALIZED (
      SELECT series_id FROM public.tournament_verification_job
      WHERE state='running' AND lease_until<=statement_timestamp() AND attempts >= $1
      ORDER BY lease_until,series_id FOR UPDATE SKIP LOCKED LIMIT 32
    ), quarantined AS (
      UPDATE public.tournament_verification_job j SET state='quarantined',
        failure_code='RETRY_EXHAUSTED',finished_at=clock_timestamp(),lease_id=NULL,lease_until=NULL
      FROM expired WHERE j.series_id=expired.series_id RETURNING j.series_id
    ), ready AS MATERIALIZED (
      SELECT series_id,available_at,enqueued_at FROM public.tournament_verification_job
      WHERE state='pending' AND available_at<=statement_timestamp() AND attempts<$1
      ORDER BY available_at,enqueued_at,series_id FOR UPDATE SKIP LOCKED LIMIT 1
    ), recoverable AS MATERIALIZED (
      SELECT series_id,available_at,enqueued_at FROM public.tournament_verification_job
      WHERE state='running' AND lease_until<=statement_timestamp() AND attempts<$1
      ORDER BY lease_until,series_id FOR UPDATE SKIP LOCKED LIMIT 1
    ), candidate AS (
      SELECT series_id FROM (
        SELECT * FROM ready UNION ALL SELECT * FROM recoverable
      ) eligible ORDER BY available_at,enqueued_at,series_id LIMIT 1
    )
    UPDATE public.tournament_verification_job j SET state='running',attempts=j.attempts+1,
      lease_id=$2,lease_until=clock_timestamp()+($3::integer * interval '1 millisecond')
    FROM candidate WHERE j.series_id=candidate.series_id
    RETURNING j.series_id,j.evidence_digest,j.final_admission_id,j.lease_id,j.attempts`,
    [MAX_ATTEMPTS,randomUUID(),LEASE_MS],
  );
  const row = result.rows[0];
  return row ? {
    seriesId:row.series_id, evidenceDigest:row.evidence_digest,
    finalAdmissionId:row.final_admission_id,leaseId:row.lease_id,attempts:row.attempts,
  } : null;
}

/** A worker with an expired/replaced lease cannot renew or publish. */
export async function renewVerification(db: Db, lease: VerificationLease): Promise<boolean> {
  const result = await db.query(
    `UPDATE public.tournament_verification_job
      SET lease_until=clock_timestamp()+($5::integer * interval '1 millisecond')
      WHERE ${OWNED_LEASE}`, [...leaseParams(lease),LEASE_MS],
  );
  return result.rowCount === 1;
}

/**
 * Call from the authoritative publication transaction, AFTER acquiring canonical
 * weekly/series fences and writing validated publication + existing certificate.
 * Throw on lease loss: caller MUST roll back ALL writes. No standalone publication.
 * This only marks the queue: the authoritative publisher must independently
 * validate the existing certificate and rebind the replay to sealed evidence.
 */
export async function markVerificationPublished(
  tx: pg.PoolClient, lease: VerificationLease, certificateKeyId: string,
): Promise<void> {
  if (!/^cert-v[1-9][0-9]{0,8}$/.test(certificateKeyId)) {
    throw new Error('VERIFICATION_CERTIFICATE_INVALID');
  }
  const result = await tx.query(
    `UPDATE public.tournament_verification_job SET state='published',
      certificate_key_id=$5,badge_projection_pending=TRUE,
      finished_at=clock_timestamp(),lease_id=NULL,lease_until=NULL
      WHERE ${OWNED_LEASE}`, [...leaseParams(lease),certificateKeyId],
  );
  if (result.rowCount !== 1) throw new Error('VERIFICATION_LEASE_LOST');
}

/**
 * Only a definitive canonical replay invalidity may trigger rejection. Called
 * with the authoritative rejection/claim transition in the same transaction.
 * Infrastructure, missing evidence, timeout and unknown engine errors are NOT
 * invalidity; they use retry or quarantine instead.
 */
export async function markVerificationRejected(
  tx: pg.PoolClient, lease: VerificationLease,
): Promise<void> {
  const result = await tx.query(
    `UPDATE public.tournament_verification_job SET state='rejected',
      failure_code='INVALID_TRANSCRIPT',finished_at=clock_timestamp(),lease_id=NULL,lease_until=NULL
      WHERE ${OWNED_LEASE}`, leaseParams(lease),
  );
  if (result.rowCount !== 1) throw new Error('VERIFICATION_LEASE_LOST');
}

export function retryDelayMs(attempts: number): number {
  if (!Number.isInteger(attempts) || attempts < 1 || attempts > MAX_ATTEMPTS) {
    throw new Error('VERIFICATION_ATTEMPT_INVALID');
  }
  return Math.min(60_000, 1_000 * 2 ** (attempts - 1));
}

/** Generic worker failure; no exception text or payload leaks into persistent logs. */
export async function retryVerification(db: Db, lease: VerificationLease): Promise<boolean> {
  const result = await db.query(
    `UPDATE public.tournament_verification_job SET
      state=CASE WHEN attempts >= $5 THEN 'quarantined' ELSE 'pending' END,
      failure_code=CASE WHEN attempts >= $5 THEN 'RETRY_EXHAUSTED' ELSE NULL END,
      finished_at=CASE WHEN attempts >= $5 THEN clock_timestamp() ELSE NULL END,
      available_at=clock_timestamp()+($6::integer * interval '1 millisecond'),
      lease_id=NULL,lease_until=NULL
      WHERE ${OWNED_LEASE}`, [...leaseParams(lease),MAX_ATTEMPTS,retryDelayMs(lease.attempts)],
  );
  return result.rowCount === 1;
}
