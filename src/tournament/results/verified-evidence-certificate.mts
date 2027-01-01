/** PZD-66 F2a prototype. NOT wired into any runtime read/write authority.
 * PostgreSQL 18 evidence encoding v2; a major/encoding change requires re-certification.
 * Issue only after strict replay in the same repeatable-read snapshot. */
import { createHmac, timingSafeEqual } from 'node:crypto';
import { CertificateKeyPolicy, type CertificateKeyConfig } from './certificate-key-policy.mts';
import { BATCH_VERIFIED_EVIDENCE_SQL } from './batch-evidence-sql.mts';
import { decodeStoredCertificate, rotationPayload, decodeCertifiedResultSnapshot, type CertifiedResultSnapshot } from './certificate-codec.mts';
import type pg from 'pg';
import { authorizePublishedSeries } from './f2b-publication.mts';
import { evaluateLeaderboardReadEligibility, type LeaderboardReadEligibility } from './f2a-publication-schema.mts';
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
const VERIFIED_EVIDENCE_SQL = `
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
        FROM (SELECT DISTINCT l.admission_id FROM public.accepted_move_ledger l
          WHERE l.series_key=c.series_id::text AND l.player_id=c.player_id) k
        JOIN public.command_admission_journal j ON j.series_key=c.series_id::text AND j.admission_id=k.admission_id),
      'shared_manifest_evidence', shared.digest,
      'completion', (SELECT to_jsonb(x) FROM public.tournament_daily_series_completion x WHERE x.series_id=c.series_id),
      'scores', (SELECT jsonb_agg(to_jsonb(x) ORDER BY x.subgame_ordinal) FROM public.tournament_verified_subgame_score x WHERE x.series_id=c.series_id),
      'categories', (SELECT jsonb_agg(to_jsonb(x) ORDER BY x.category) FROM public.tournament_daily_result_category x WHERE x.series_id=c.series_id),
      'badge', (SELECT to_jsonb(x) FROM public.tournament_on_time_badge x WHERE x.series_id=c.series_id),
      'provenance', (SELECT to_jsonb(x) FROM public.tournament_f2b_trusted_provenance x WHERE x.series_id=c.series_id)
    )::text,'UTF8')), 'hex') AS digest
    FROM selected c JOIN shared_evidence shared ON shared.manifest_digest=c.manifest_digest
  `;

// Frozen pre-optimization query, used only by explicit CI parity diagnostics.
const BASELINE_EVIDENCE_SQL = `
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
  `;

export async function assertEvidenceQueryParityCandidate(client:pg.PoolClient,seriesIds:readonly string[]):Promise<void>{
  const baseline=await client.query(BASELINE_EVIDENCE_SQL,[seriesIds]);
  const candidate=await verifiedEvidenceDigests(client,seriesIds);
  if(baseline.rows.length!==candidate.size||baseline.rows.some(row=>candidate.get(row.series_id)!==row.digest))throw new Error('CERTIFICATE_DIGEST_PARITY_MISMATCH');
  // Compare the actual batch plan for every input size, including singletons
  // and missing/unpublished evidence, with the original exact digest.
  if(seriesIds.length<=1){
    const batch=await client.query(BATCH_VERIFIED_EVIDENCE_SQL,[seriesIds]);
    if(batch.rows.length!==candidate.size||new Set(batch.rows.map(row=>row.series_id)).size!==batch.rows.length||
       batch.rows.some(row=>candidate.get(row.series_id)!==row.digest))throw new Error('CERTIFICATE_BATCH_DIGEST_PARITY_MISMATCH');
  }
}

/** Diagnostic only: executes the identical digest query, never changes authority. */
export async function explainVerifiedEvidenceCandidate(client:pg.PoolClient,seriesIds:readonly string[]):Promise<unknown>{
  if(!seriesIds.length||seriesIds.length>1000||new Set(seriesIds).size!==seriesIds.length)throw new Error('CERTIFICATE_BATCH_INVALID');
  const isolation=await client.query("SELECT current_setting('transaction_isolation') AS isolation, current_setting('transaction_read_only') AS read_only");
  if(isolation.rows[0]?.isolation!=='repeatable read'||isolation.rows[0]?.read_only!=='on')throw new Error('CERTIFICATE_SNAPSHOT_REQUIRED');
  const result=await client.query('EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON, TIMING OFF) '+evidenceSql(seriesIds.length),[seriesIds]);
  return result.rows[0]?.['QUERY PLAN'];
}

function evidenceSql(count:number):string {
  return count>1?BATCH_VERIFIED_EVIDENCE_SQL:VERIFIED_EVIDENCE_SQL;
}

export async function verifiedEvidenceDigests(db: Db, seriesIds: readonly string[]): Promise<Map<string, string>> {
  if (seriesIds.length > 1000 || new Set(seriesIds).size !== seriesIds.length) throw new Error('CERTIFICATE_BATCH_INVALID');
  if (seriesIds.length === 0) return new Map();
  const response = await db.query<{ series_id: string; digest: string }>(evidenceSql(seriesIds.length), [seriesIds]);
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


/** Dormant v3 rotation candidate. Explicit key selection, no fallback to
 * prototype or another epoch. Existing v2 certificates remain untouched. */


/** Offline re-certification only. Never accept a caller-provided result/digest.
 * Capture independent validated key material before the first await. */
export async function persistRotatedCertificateCandidate(pool:pg.Pool,seriesId:string,
  provenanceKey:string,config:readonly CertificateKeyConfig[]):Promise<'inserted'|'duplicate'|'rejected'>{
  const snapshot=config.map(k=>({...k}));
  const policy=new CertificateKeyPolicy(snapshot,provenanceKey);
  const keyId=policy.activeKeyId;
  const secret=Buffer.from(snapshot.find(k=>k.id===keyId)!.secretHex!,'hex');
  const client=await pool.connect();
  let destroy=false;
  try{
    await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ');
    await lockWeeklySettlement(client);
    await lockSeriesForTransaction(client,seriesId);
    const result=await evaluateLeaderboardReadEligibility(client,seriesId,{provenanceKey});
    const evidence=result.authorized?await verifiedEvidenceDigest(client,seriesId):null;
    if(!result.authorized||!evidence){await client.query('ROLLBACK');return 'rejected';}
    const signature=createHmac('sha256',secret).update(JSON.stringify([
      'pzd-certificate-key-policy-v1',keyId,rotationPayload(evidence,result)
    ]),'utf8').digest('hex');
    const params=[seriesId,result.revision,keyId,evidence,JSON.stringify(result),signature];
    const inserted=await client.query(`
      INSERT INTO public.tournament_rotatable_evidence_certificate
        (series_id,revision,certificate_version,key_id,evidence_digest,result_json,certificate_seal)
      VALUES ($1,$2,3,$3,$4,$5::jsonb,$6)
      ON CONFLICT (series_id,key_id) DO NOTHING
    `,params);
    if(inserted.rowCount===1){await client.query('COMMIT');return 'inserted';}
    const existing=await client.query(`
      SELECT 1 FROM public.tournament_rotatable_evidence_certificate
      WHERE series_id=$1 AND revision=$2 AND certificate_version=3 AND key_id=$3
        AND evidence_digest=$4 AND result_json=$5::jsonb AND certificate_seal=$6
    `,params);
    if(existing.rowCount!==1){await client.query('ROLLBACK');return 'rejected';}
    await client.query('COMMIT');return 'duplicate';
  }catch(err){
    try{await client.query('ROLLBACK');}catch{destroy=true;}
    throw err;
  }finally{secret.fill(0);client.release(destroy);}
}

/** Read exactly one explicitly selected epoch in the caller's coherent
 * snapshot. A revoked/unknown key or absent row never falls back. */
export async function readRotatedCertificateBatchCandidate(client:pg.PoolClient,
  seriesIds:readonly string[],policy:CertificateKeyPolicy,keyId:string):Promise<Eligible[]>{
  if(seriesIds.length>1000||new Set(seriesIds).size!==seriesIds.length)throw new Error('CERTIFICATE_BATCH_INVALID');
  if(!seriesIds.length||!policy.canVerifyWith(keyId))return [];
  const isolation=await client.query("SELECT current_setting('transaction_isolation') AS isolation, current_setting('transaction_read_only') AS read_only");
  if(isolation.rows[0]?.isolation!=='repeatable read'||isolation.rows[0]?.read_only!=='on')throw new Error('CERTIFICATE_SNAPSHOT_REQUIRED');
  const rows=await client.query(`
    SELECT series_id::text,revision,certificate_version,key_id,evidence_digest,result_json,certificate_seal
    FROM public.tournament_rotatable_evidence_certificate
    WHERE series_id=ANY($1::uuid[]) AND key_id=$2
  `,[seriesIds,keyId]);
  const requested=new Set(seriesIds);
  const seen=new Set<string>();
  const valid:Certificate[]=[];
  for(const row of rows.rows){
    if(typeof row.series_id!=='string'||!requested.has(row.series_id)||seen.has(row.series_id))throw new Error('CERTIFICATE_BATCH_INVALID');
    seen.add(row.series_id);
    if(row.certificate_version!==3||row.key_id!==keyId)continue;
    // Reuse the exact v2 result shape decoder; v3 envelope checked above.
    const cert=decodeStoredCertificate({...row,certificate_version:2,key_id:'prototype-v1'});
    if(cert&&policy.verify(keyId,rotationPayload(cert.evidence,cert.result),cert.seal))valid.push(cert);
  }
  const digests=await verifiedEvidenceDigests(client,valid.map(c=>c.result.seriesId));
  return valid.filter(c=>digests.get(c.result.seriesId)===c.evidence).map(c=>c.result);
}


/**
 * PZD-79 test-only one-statement certificate read authority. The certificate,
 * its exact current evidence digest and the consumed completion/score fields
 * come from the SAME PostgreSQL statement snapshot. No separate replay,
 * client attestation, cross-snapshot cache or fallback. Existing read-only
 * batch APIs retain their snapshot restrictions.
 *
 * The returned projection is for immediate use by server-owned paths; it is
 * not an authorization token that a caller can store and later submit.
 */
const certifiedResultSnapshotSql=(publishedQueue:boolean, count:number)=>`
  WITH evidence AS MATERIALIZED (
    ${evidenceSql(count)}
  )
  SELECT e.series_id,e.digest,c.revision,c.certificate_version,c.key_id,
    c.evidence_digest,c.result_json,c.certificate_seal,
    done.player_id AS completion_player_id,
    to_char(done.original_utc_date,'YYYY-MM-DD') AS completion_utc_date,
    done.revision AS completion_revision,done.completed_at_ms::text AS completed_at_ms,
    p.provenance_seal,
    (SELECT jsonb_agg(jsonb_build_array(x.subgame_ordinal,x.score::text) ORDER BY x.subgame_ordinal)
       FROM public.tournament_verified_subgame_score x WHERE x.series_id=done.series_id) AS subgame_scores
  FROM evidence e
  ${publishedQueue?`JOIN public.tournament_verification_job q ON q.series_id=e.series_id::uuid AND q.state='published'`:''}
  JOIN public.tournament_rotatable_evidence_certificate c
    ON c.series_id=e.series_id::uuid AND c.key_id=${publishedQueue?'q.certificate_key_id':'$2'}
  JOIN public.tournament_daily_series_completion done ON done.series_id=c.series_id
  JOIN public.tournament_f2b_trusted_provenance p ON p.series_id=done.series_id AND p.revision=done.revision
`;
const CANONICAL_UUID=/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export class CertifiedResultAuthorityCandidate {
  readonly #policy:CertificateKeyPolicy;
  readonly #keyId:string;
  readonly #publishedQueue:boolean;
  get usesPublishedQueue(): boolean { return this.#publishedQueue; }
  /** Existing fixed-key path remains for historical test fixtures. Runtime
   * reads the immutable published queue's exact key epoch, in one snapshot. */
  constructor(provenanceKey:string,config:readonly CertificateKeyConfig[],keyId:string,publishedQueue=false){
    this.#policy=new CertificateKeyPolicy(config,provenanceKey);
    if(!/^cert-v[1-9][0-9]{0,8}$/.test(keyId))throw new Error('CERTIFICATE_KEY_CONFIG_INVALID');
    this.#keyId=keyId;
    this.#publishedQueue=publishedQueue;
  }

  async readBatch(db:Db,seriesIds:readonly string[]):Promise<CertifiedResultSnapshot[]>{
    if(seriesIds.length>1000||new Set(seriesIds).size!==seriesIds.length||
       seriesIds.some(id=>typeof id!=='string'||!CANONICAL_UUID.test(id)))throw new Error('CERTIFICATE_BATCH_INVALID');
    if(!seriesIds.length||(!this.#publishedQueue&&!this.#policy.canVerifyWith(this.#keyId)))return [];
    const requested=new Set(seriesIds);
    const seen=new Set<string>();
    const rows=await db.query<Record<string,unknown>>(certifiedResultSnapshotSql(this.#publishedQueue,seriesIds.length),
      this.#publishedQueue?[seriesIds]:[seriesIds,this.#keyId]);
    const valid:CertifiedResultSnapshot[]=[];
    for(const row of rows.rows){
      if(typeof row.series_id!=='string'||!requested.has(row.series_id)||seen.has(row.series_id))
        throw new Error('CERTIFICATE_BATCH_INVALID');
      seen.add(row.series_id);
      const expectedKeyId=this.#publishedQueue?row.key_id:this.#keyId;
      if(typeof expectedKeyId!=='string'||!this.#policy.canVerifyWith(expectedKeyId))continue;
      const snapshot=decodeCertifiedResultSnapshot(row,this.#policy,expectedKeyId);
      if(snapshot)valid.push(snapshot);
    }
    return valid;
  }

  async readOne(db:Db,seriesId:string):Promise<CertifiedResultSnapshot|null>{
    return (await this.readBatch(db,[seriesId]))[0]??null;
  }
}

