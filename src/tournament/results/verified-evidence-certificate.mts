/** PZD-66 F2a prototype. NOT wired into any runtime read/write authority.
 * PostgreSQL 18 evidence encoding v2; a major/encoding change requires re-certification.
 * Issue only after strict replay in the same repeatable-read snapshot. */
import { createHmac, timingSafeEqual } from 'node:crypto';
import type pg from 'pg';
import { authorizePublishedSeries } from './f2b-publication.mts';
import { evaluateLeaderboardReadEligibility, evaluateStructuralReadiness, type LeaderboardReadEligibility } from './f2a-publication-schema.mts';
import { lockWeeklySettlement, lockSeriesForTransaction } from '../ingress/series-fence.mts';

type Eligible = Extract<LeaderboardReadEligibility, { authorized: true }>;
type Db = pg.Pool | pg.PoolClient;
type Certificate = Readonly<{ version: 2; keyId: 'prototype-v1'; evidence: string; result: Eligible; seal: string }>;
const HEX = /^[0-9a-f]{64}$/;

// Single SQL statement snapshot; exact ordered durable read evidence, not a
// count or latest-watermark shortcut. No private plan bytes returned to Node.
// Explicitly omit mutable writer/session fields not used by read authorization.
// Include full selected row JSON for ledger/snapshot/binding/publication and
// explicit journal fields used by loadProof. Hex encode binary plans independent
// of bytea_output. This prototype supports durable Celestial manifests only.
export async function verifiedEvidenceDigests(db: Db, seriesIds: readonly string[]): Promise<Map<string, string>> {
  if (seriesIds.length > 1000 || new Set(seriesIds).size !== seriesIds.length) throw new Error('CERTIFICATE_BATCH_INVALID');
  if (seriesIds.length === 0) return new Map();
  const response = await db.query<{ series_id: string; digest: string }>(`
    WITH selected AS MATERIALIZED (
      SELECT series_id, player_id, original_utc_date, started_at_ms, manifest_digest, status
      FROM public.tournament_daily_claim WHERE series_id=ANY($1::uuid[]) AND status='COMPLETED'
    ), distinct_manifests AS MATERIALIZED (
      SELECT DISTINCT manifest_digest FROM selected
    ), shared_evidence AS MATERIALIZED (
      SELECT d.manifest_digest, encode(sha256(convert_to(jsonb_build_object(
        'encoding', 'pzd-shared-manifest-pg18-v1',
        'manifest', (SELECT jsonb_agg(jsonb_build_array(m.manifest_digest,m.content_version,m.manifest_text) ORDER BY m.utc_date) FROM public.tournament_utc_daily_manifest m WHERE m.manifest_digest=d.manifest_digest),
        'plans', (SELECT jsonb_agg(jsonb_build_array(p.subgame_ordinal,p.manifest_id,p.row_plan_version,p.board_size,p.move_limit,p.row_capacity,encode(p.row_payload,'hex'),p.row_plan_digest) ORDER BY p.subgame_ordinal) FROM public.tournament_celestial_row_plan p WHERE p.manifest_digest=d.manifest_digest)
      )::text,'UTF8')), 'hex') AS digest
      FROM distinct_manifests d
      WHERE (SELECT count(*) FROM public.tournament_utc_daily_manifest m WHERE m.manifest_digest=d.manifest_digest)=1
        AND (SELECT count(*) FROM public.tournament_celestial_row_plan p WHERE p.manifest_digest=d.manifest_digest)=6
    )
    SELECT c.series_id::text AS series_id, encode(sha256(convert_to(jsonb_build_object(
      'encoding', 'pzd-evidence-pg18-v2',
      'claim', jsonb_build_array(c.series_id, c.player_id, to_char(c.original_utc_date,'YYYY-MM-DD'), c.started_at_ms, c.manifest_digest, c.status),
      'fence', (SELECT jsonb_build_array(f.status, f.writer_generation, f.score, f.results_published) FROM public.series_fence_state f WHERE f.series_key=c.series_id::text),
      'bindings', (SELECT jsonb_agg(to_jsonb(b) ORDER BY b.subgame_ordinal) FROM public.trusted_challenge_binding b WHERE b.series_key=c.series_id::text AND b.player_id=c.player_id),
      'snapshots', (SELECT jsonb_agg(to_jsonb(s) ORDER BY s.subgame_ordinal) FROM public.authoritative_game_snapshot s WHERE s.series_key=c.series_id::text AND s.player_id=c.player_id),
      'ledger', (SELECT jsonb_agg(to_jsonb(l) ORDER BY l.subgame_ordinal,l.admission_seq,l.admission_id) FROM public.accepted_move_ledger l WHERE l.series_key=c.series_id::text AND l.player_id=c.player_id),
      'journal', (SELECT jsonb_agg(jsonb_build_array(j.admission_id,j.outcome,j.command_type,j.admission_seq,j.player_id,j.series_key,j.trusted_received_at_ms) ORDER BY j.admission_id)
        FROM public.command_admission_journal j WHERE j.series_key=c.series_id::text AND j.admission_id IN
          (SELECT l.admission_id FROM public.accepted_move_ledger l WHERE l.series_key=c.series_id::text AND l.player_id=c.player_id)),
      'shared_manifest_evidence', shared.digest,
      'completion', (SELECT to_jsonb(x) FROM public.tournament_daily_series_completion x WHERE x.series_id=c.series_id),
      'scores', (SELECT jsonb_agg(to_jsonb(x) ORDER BY x.subgame_ordinal) FROM public.tournament_verified_subgame_score x WHERE x.series_id=c.series_id),
      'categories', (SELECT jsonb_agg(to_jsonb(x) ORDER BY x.category) FROM public.tournament_daily_result_category x WHERE x.series_id=c.series_id),
      'badge', (SELECT to_jsonb(x) FROM public.tournament_on_time_badge x WHERE x.series_id=c.series_id),
      'provenance', (SELECT to_jsonb(x) FROM public.tournament_f2b_trusted_provenance x WHERE x.series_id=c.series_id)
    )::text,'UTF8')), 'hex') AS digest
    FROM selected c JOIN shared_evidence shared ON shared.manifest_digest=c.manifest_digest
  `, [seriesIds]);
  const digests = new Map<string,string>();
  const requested = new Set(seriesIds);
  for (const row of response.rows) {
    if (!requested.has(row.series_id) || digests.has(row.series_id) || typeof row.digest !== 'string' || !HEX.test(row.digest)) throw new Error('CERTIFICATE_BATCH_INVALID');
    digests.set(row.series_id,row.digest);
  }
  return digests;
}
export async function verifiedEvidenceDigest(db: Db, seriesId: string): Promise<string | null> {
  return (await verifiedEvidenceDigests(db,[seriesId])).get(seriesId) ?? null;
}

function seal(key: string, evidence: string, result: Eligible): string {
  if (key.length < 32 || !HEX.test(evidence)) throw new Error('CERTIFICATE_INVALID');
  // Fixed ordered tuple, versioned domain; no reliance on object key order.
  return createHmac('sha256', key).update(JSON.stringify([
    'pzd-verified-evidence-certificate', 2, 'prototype-v1', evidence,
    result.seriesId,result.playerId,result.originalUtcDate,result.revision,
    result.easy,result.medium,result.hard,result.all,result.onTimeAwarded,
  ]), 'utf8').digest('hex');
}

/** Backfill feasibility prototype only: strict proof and digest see the same
 * committed MVCC snapshot. No signing from caller-supplied result or digest. */
export async function issuePrototypeCertificate(pool: pg.Pool, seriesId: string, key: string): Promise<Certificate | null> {
  const client = await pool.connect();
  let destroy = false;
  try {
    await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
    const result = await authorizePublishedSeries(client, seriesId, key);
    const evidence = result.authorized ? await verifiedEvidenceDigest(client, seriesId) : null;
    const certificate = result.authorized && evidence ? Object.freeze({
      version: 2 as const, keyId: 'prototype-v1' as const, evidence,
      result: Object.freeze(result), seal: seal(key, evidence, result),
    }) : null;
    await client.query('COMMIT');
    return certificate;
  } catch {
    try { await client.query('ROLLBACK'); } catch { destroy = true; }
    return null;
  } finally { client.release(destroy); }
}

/** Test-only verification. Never use as public ranking authority yet. */
export async function verifyPrototypeCertificate(db: Db, seriesId: string, key: string, cert: Certificate): Promise<boolean> {
  try {
    if (cert.version !== 2 || cert.keyId !== 'prototype-v1' || cert.result.authorized !== true ||
        cert.result.seriesId !== seriesId || !HEX.test(cert.seal) || !HEX.test(cert.evidence)) return false;
    const expected = seal(key, cert.evidence, cert.result);
    if (!timingSafeEqual(Buffer.from(cert.seal,'hex'), Buffer.from(expected,'hex'))) return false;
    return (await verifiedEvidenceDigest(db, seriesId)) === cert.evidence;
  } catch { return false; }
}

/** Prototype batch verification; one coherent statement for all signed
 * evidence. No certificate can authorize another series; absent rows deny.
 * The caller must not treat this as ranking authority until rollout gates. */
export async function verifyPrototypeCertificates(db: Db, key: string, certs: readonly Certificate[]): Promise<Map<string, boolean>> {
  const results = new Map<string, boolean>();
  try {
    if (certs.length > 1000) throw new Error('CERTIFICATE_BATCH_INVALID');
    const valid = new Map<string, Certificate>();
    for (const cert of certs) {
      const id = cert.result.seriesId;
      if (results.has(id)) return new Map();
      results.set(id,false);
      if (cert.version !== 2 || cert.keyId !== 'prototype-v1' || cert.result.authorized !== true ||
          !HEX.test(cert.seal) || !HEX.test(cert.evidence)) continue;
      const expected = seal(key,cert.evidence,cert.result);
      if (timingSafeEqual(Buffer.from(cert.seal,'hex'),Buffer.from(expected,'hex'))) valid.set(id,cert);
    }
    const digests = await verifiedEvidenceDigests(db,[...valid.keys()]);
    for (const [id,cert] of valid) results.set(id,digests.get(id) === cert.evidence);
    return results;
  } catch { return new Map(); }
}

/** F2b.1 candidate historical certificate persistence, NOT a runtime caller.
 * A committed certificate can only be issued from strict F2A/F2B authorization
 * and the exact evidence snapshot on the same client. Never replace a seal.
 * Serializable retry is deliberately delegated to the offline caller. */
export async function persistVerifiedCertificateCandidate(pool: pg.Pool, seriesId: string, key: string): Promise<'inserted' | 'duplicate' | 'rejected'> {
  const client = await pool.connect();
  let destroy = false;
  try {
    await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ');
    await lockWeeklySettlement(client);
    await lockSeriesForTransaction(client,seriesId);
    const result = await evaluateLeaderboardReadEligibility(client,seriesId,{provenanceKey:key});
    const evidence = result.authorized ? await verifiedEvidenceDigest(client,seriesId) : null;
    if (!result.authorized || !evidence) {
      await client.query('ROLLBACK');
      return 'rejected';
    }
    const signature = seal(key,evidence,result);
    const parameters = [seriesId,result.revision,evidence,JSON.stringify(result),signature];
    const inserted = await client.query(`
      INSERT INTO public.tournament_verified_evidence_certificate
        (series_id,revision,certificate_version,key_id,evidence_digest,result_json,certificate_seal)
      VALUES ($1,$2,2,'prototype-v1',$3,$4::jsonb,$5)
      ON CONFLICT (series_id) DO NOTHING
    `,parameters);
    if (inserted.rowCount === 1) {
      await client.query('COMMIT');
      return 'inserted';
    }
    const existing = await client.query(`
      SELECT 1 FROM public.tournament_verified_evidence_certificate
      WHERE series_id=$1 AND revision=$2 AND certificate_version=2 AND key_id='prototype-v1'
        AND evidence_digest=$3 AND result_json=$4::jsonb AND certificate_seal=$5
    `,parameters);
    if (existing.rowCount !== 1) {
      await client.query('ROLLBACK');
      return 'rejected';
    }
    await client.query('COMMIT');
    return 'duplicate';
  } catch (err) {
    try { await client.query('ROLLBACK'); } catch { destroy = true; }
    throw err;
  } finally { client.release(destroy); }
}

/** Strictly decode persisted data, before doing any cryptographic work.
 * Reject unknown/missing fields, wrong types, unsafe numbers and cross-row IDs.
 * A parsed JSON object is never itself authorization. */
function decodeStoredCertificate(row: Record<string,unknown>): Certificate | null {
  const value = row.result_json;
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const x = value as Record<string,unknown>;
  const fields = ['authorized','seriesId','playerId','originalUtcDate','revision','easy','medium','hard','all','onTimeAwarded'];
  if (Object.keys(x).length !== fields.length || fields.some(f=>!Object.hasOwn(x,f))) return null;
  if (x.authorized !== true || typeof x.seriesId !== 'string' || x.seriesId !== row.series_id ||
      typeof x.playerId !== 'string' || !x.playerId ||
      typeof x.originalUtcDate !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(x.originalUtcDate) ||
      x.revision !== 1 || String(row.revision) !== '1' || typeof x.onTimeAwarded !== 'boolean' ||
      row.certificate_version !== 2 || row.key_id !== 'prototype-v1' ||
      typeof row.evidence_digest !== 'string' || !HEX.test(row.evidence_digest) ||
      typeof row.certificate_seal !== 'string' || !HEX.test(row.certificate_seal)) return null;
  const nums = [x.easy,x.medium,x.hard,x.all];
  if (nums.some(n=>typeof n !== 'number' || !Number.isSafeInteger(n) || n<0)) return null;
  const total = Number(x.easy)+Number(x.medium)+Number(x.hard);
  if (!Number.isSafeInteger(total) || total !== x.all) return null;
  return {version:2,keyId:'prototype-v1',evidence:row.evidence_digest,
    result:{authorized:true,seriesId:x.seriesId,playerId:x.playerId,originalUtcDate:x.originalUtcDate,
      revision:1,easy:Number(x.easy),medium:Number(x.medium),hard:Number(x.hard),all:Number(x.all),onTimeAwarded:x.onTimeAwarded},
    seal:row.certificate_seal};
}

/** F2b.2 candidate persisted read. Caller MUST own a coherent repeatable-read
 * snapshot encompassing claim/epoch checks and all batches. No runtime use yet.
 * Return only authenticated, freshly verified results; no strict fallback.
 * Query failures propagate rather than masquerade as an empty leaderboard. */
export async function readVerifiedCertificateBatchCandidate(client: pg.PoolClient, seriesIds: readonly string[], key: string): Promise<Eligible[]> {
  if (key.length<32 || seriesIds.length>1000 || new Set(seriesIds).size!==seriesIds.length) throw new Error('CERTIFICATE_BATCH_INVALID');
  if (!seriesIds.length) return [];
  const isolation = await client.query("SELECT current_setting('transaction_isolation') AS isolation, current_setting('transaction_read_only') AS read_only");
  if (isolation.rows[0]?.isolation!=='repeatable read' || isolation.rows[0]?.read_only!=='on') throw new Error('CERTIFICATE_SNAPSHOT_REQUIRED');
  const requested = new Set(seriesIds);
  const rows = await client.query(`
    SELECT series_id::text,revision,certificate_version,key_id,evidence_digest,result_json,certificate_seal
    FROM public.tournament_verified_evidence_certificate
    WHERE series_id=ANY($1::uuid[])
  `,[seriesIds]);
  const seen = new Set<string>();
  const valid: Certificate[] = [];
  for (const row of rows.rows) {
    const id = row.series_id;
    if (typeof id!=='string' || !requested.has(id) || seen.has(id)) throw new Error('CERTIFICATE_BATCH_INVALID');
    seen.add(id);
    const cert = decodeStoredCertificate(row);
    if (!cert) continue;
    const expected = seal(key,cert.evidence,cert.result);
    if (timingSafeEqual(Buffer.from(cert.seal,'hex'),Buffer.from(expected,'hex'))) valid.push(cert);
  }
  const digests = await verifiedEvidenceDigests(client,valid.map(c=>c.result.seriesId));
  return valid.filter(c=>digests.get(c.result.seriesId)===c.evidence).map(c=>c.result);
}

/** Test-only internal handoff from the F2B private replay/write path.
 * No HTTP or untrusted input may call this. The publisher captures its own
 * verified result and transaction ID, and the UoW calls the closure only
 * after the final admission outcome has been written. */
export async function persistFreshPublicationCertificateCandidate(
  client: pg.PoolClient, transactionId: string, h1AdmissionId: string,
  result: Eligible, publicationSeal: string, key: string,
): Promise<void> {
  const guard = await client.query(`
    SELECT pg_current_xact_id()::text AS xid,
      current_setting('transaction_isolation') AS isolation,
      j.outcome, p.provenance_seal
    FROM public.command_admission_journal j
    JOIN public.tournament_daily_series_completion c ON c.h1_admission_id=j.admission_id
    JOIN public.tournament_f2b_trusted_provenance p ON p.series_id=c.series_id AND p.revision=c.revision
    WHERE c.series_id=$1 AND c.player_id=$2 AND j.admission_id=$3
      AND j.series_key=c.series_id::text AND j.player_id=c.player_id
  `,[result.seriesId,result.playerId,h1AdmissionId]);
  if (guard.rowCount!==1 || guard.rows[0]?.xid!==transactionId ||
      guard.rows[0]?.isolation!=='repeatable read' || guard.rows[0]?.outcome!=='applied' || guard.rows[0]?.provenance_seal!==publicationSeal) throw new Error('CERTIFICATE_PUBLICATION_TRANSACTION_REQUIRED');
  const structural = await evaluateStructuralReadiness(client,result.seriesId);
  if (!structural.structurallyComplete || structural.seriesId!==result.seriesId || structural.playerId!==result.playerId ||
      structural.originalUtcDate!==result.originalUtcDate || structural.revision!==result.revision || structural.easy!==result.easy ||
      structural.medium!==result.medium || structural.hard!==result.hard || structural.all!==result.all || structural.onTimeAwarded!==result.onTimeAwarded) throw new Error('CERTIFICATE_PUBLICATION_MISMATCH');
  const evidence = await verifiedEvidenceDigest(client,result.seriesId);
  if (!evidence) throw new Error('CERTIFICATE_EVIDENCE_MISSING');
  const inserted=await client.query(`
    INSERT INTO public.tournament_verified_evidence_certificate
      (series_id,revision,certificate_version,key_id,evidence_digest,result_json,certificate_seal)
    VALUES ($1,$2,2,'prototype-v1',$3,$4::jsonb,$5)
  `,[result.seriesId,result.revision,evidence,JSON.stringify(result),seal(key,evidence,result)]);
  if (inserted.rowCount!==1) throw new Error('CERTIFICATE_INSERT_FAILED');
}
