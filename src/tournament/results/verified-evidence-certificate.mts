/** PZD-66 F2a prototype. NOT wired into any runtime read/write authority.
 * PostgreSQL 18 evidence encoding v1; a major/encoding change requires re-certification.
 * Issue only after strict replay in the same repeatable-read snapshot. */
import { createHmac, timingSafeEqual } from 'node:crypto';
import type pg from 'pg';
import { authorizePublishedSeries } from './f2b-publication.mts';
import type { LeaderboardReadEligibility } from './f2a-publication-schema.mts';

type Eligible = Extract<LeaderboardReadEligibility, { authorized: true }>;
type Db = pg.Pool | pg.PoolClient;
type Certificate = Readonly<{ version: 1; keyId: 'prototype-v1'; evidence: string; result: Eligible; seal: string }>;
const HEX = /^[0-9a-f]{64}$/;

// Single SQL statement snapshot; exact ordered durable read evidence, not a
// count or latest-watermark shortcut. No private plan bytes returned to Node.
// Explicitly omit mutable writer/session fields not used by read authorization.
// Include full selected row JSON for ledger/snapshot/binding/publication and
// explicit journal fields used by loadProof. Hex encode binary plans independent
// of bytea_output. This prototype supports durable Celestial manifests only.
export async function verifiedEvidenceDigest(db: Db, seriesId: string): Promise<string | null> {
  const response = await db.query<{ digest: string }>(`
    SELECT encode(sha256(convert_to(jsonb_build_object(
      'encoding', 'pzd-evidence-pg18-v1',
      'claim', jsonb_build_array(c.series_id, c.player_id, to_char(c.original_utc_date,'YYYY-MM-DD'), c.started_at_ms, c.manifest_digest, c.status),
      'fence', (SELECT jsonb_build_array(f.status, f.writer_generation, f.score, f.results_published) FROM public.series_fence_state f WHERE f.series_key=c.series_id::text),
      'bindings', (SELECT jsonb_agg(to_jsonb(b) ORDER BY b.subgame_ordinal) FROM public.trusted_challenge_binding b WHERE b.series_key=c.series_id::text AND b.player_id=c.player_id),
      'snapshots', (SELECT jsonb_agg(to_jsonb(s) ORDER BY s.subgame_ordinal) FROM public.authoritative_game_snapshot s WHERE s.series_key=c.series_id::text AND s.player_id=c.player_id),
      'ledger', (SELECT jsonb_agg(to_jsonb(l) ORDER BY l.subgame_ordinal,l.admission_seq,l.admission_id) FROM public.accepted_move_ledger l WHERE l.series_key=c.series_id::text AND l.player_id=c.player_id),
      'journal', (SELECT jsonb_agg(jsonb_build_array(j.admission_id,j.outcome,j.command_type,j.admission_seq,j.player_id,j.series_key,j.trusted_received_at_ms) ORDER BY j.admission_id)
        FROM public.command_admission_journal j WHERE j.series_key=c.series_id::text AND j.admission_id IN
          (SELECT l.admission_id FROM public.accepted_move_ledger l WHERE l.series_key=c.series_id::text AND l.player_id=c.player_id)),
      'manifest', (SELECT jsonb_agg(jsonb_build_array(m.manifest_digest,m.content_version,m.manifest_text) ORDER BY m.utc_date) FROM public.tournament_utc_daily_manifest m WHERE m.manifest_digest=c.manifest_digest),
      'plans', (SELECT jsonb_agg(jsonb_build_array(p.subgame_ordinal,p.manifest_id,p.row_plan_version,p.board_size,p.move_limit,p.row_capacity,encode(p.row_payload,'hex'),p.row_plan_digest) ORDER BY p.subgame_ordinal) FROM public.tournament_celestial_row_plan p WHERE p.manifest_digest=c.manifest_digest),
      'completion', (SELECT to_jsonb(x) FROM public.tournament_daily_series_completion x WHERE x.series_id=c.series_id),
      'scores', (SELECT jsonb_agg(to_jsonb(x) ORDER BY x.subgame_ordinal) FROM public.tournament_verified_subgame_score x WHERE x.series_id=c.series_id),
      'categories', (SELECT jsonb_agg(to_jsonb(x) ORDER BY x.category) FROM public.tournament_daily_result_category x WHERE x.series_id=c.series_id),
      'badge', (SELECT to_jsonb(x) FROM public.tournament_on_time_badge x WHERE x.series_id=c.series_id),
      'provenance', (SELECT to_jsonb(x) FROM public.tournament_f2b_trusted_provenance x WHERE x.series_id=c.series_id)
    )::text,'UTF8')), 'hex') AS digest
    FROM public.tournament_daily_claim c
    WHERE c.series_id=$1 AND c.status='COMPLETED'
      AND EXISTS (SELECT 1 FROM public.tournament_utc_daily_manifest m WHERE m.manifest_digest=c.manifest_digest)
      AND (SELECT count(*) FROM public.tournament_celestial_row_plan p WHERE p.manifest_digest=c.manifest_digest)=6
  `, [seriesId]);
  const digest = response.rows[0]?.digest;
  return response.rowCount === 1 && typeof digest === 'string' && HEX.test(digest) ? digest : null;
}

function seal(key: string, evidence: string, result: Eligible): string {
  if (key.length < 32 || !HEX.test(evidence)) throw new Error('CERTIFICATE_INVALID');
  // Fixed ordered tuple, versioned domain; no reliance on object key order.
  return createHmac('sha256', key).update(JSON.stringify([
    'pzd-verified-evidence-certificate', 1, 'prototype-v1', evidence,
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
      version: 1 as const, keyId: 'prototype-v1' as const, evidence,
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
    if (cert.version !== 1 || cert.keyId !== 'prototype-v1' || cert.result.authorized !== true ||
        cert.result.seriesId !== seriesId || !HEX.test(cert.seal) || !HEX.test(cert.evidence)) return false;
    const expected = seal(key, cert.evidence, cert.result);
    if (!timingSafeEqual(Buffer.from(cert.seal,'hex'), Buffer.from(expected,'hex'))) return false;
    return (await verifiedEvidenceDigest(db, seriesId)) === cert.evidence;
  } catch { return false; }
}
