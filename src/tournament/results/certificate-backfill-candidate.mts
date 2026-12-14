/** PZD-66 offline candidate only. No HTTP/startup caller and no live execution.
 * Bounded keyset batches; one strict replay/insert transaction per missing series.
 * Coverage is a separate read-only snapshot, not a permanent activation token. */
import type pg from 'pg';
import { CELESTIAL_RANKED_RULES, CELESTIAL_RANKED_GENERATOR } from '../../engine/dynamic-fun/celestial-ranked.mts';
import { evaluateLeaderboardReadEligibility } from './f2a-publication-schema.mts';
import { persistVerifiedCertificateCandidate, readVerifiedCertificateBatchCandidate } from './verified-evidence-certificate.mts';

type Scope = Readonly<{ fromUtcDate: string; throughUtcDate: string }>;
type BatchOptions = Scope & Readonly<{ limit: number; afterSeriesId?: string }>;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
function validate(scope: BatchOptions, key: string): void {
  const date = (v: string) => {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(v)) throw new Error('BACKFILL_SCOPE_INVALID');
    const ms = Date.parse(v+'T00:00:00Z');
    if (!Number.isFinite(ms) || new Date(ms).toISOString().slice(0,10)!==v) throw new Error('BACKFILL_SCOPE_INVALID');
    return ms;
  };
  const days = (date(scope.throughUtcDate)-date(scope.fromUtcDate))/86400000;
  if (days<0 || days>41 || !Number.isSafeInteger(scope.limit) || scope.limit<1 || scope.limit>100 ||
      (scope.afterSeriesId!==undefined && !UUID.test(scope.afterSeriesId)) || key.length<32) throw new Error('BACKFILL_SCOPE_INVALID');
}
type Row = {series_id:string; celestial:boolean; certificate_exists:boolean};
async function page(db: pg.Pool | pg.PoolClient, scope: BatchOptions): Promise<Row[]> {
  const result = await db.query<Row>(`
    SELECT c.series_id::text,
      (SELECT count(*)=6 AND coalesce(bool_and(b.rules_version=$5 AND b.generator_version=$6),false)
         FROM public.trusted_challenge_binding b WHERE b.series_key=c.series_id::text AND b.player_id=c.player_id) AS celestial,
      EXISTS(SELECT 1 FROM public.tournament_verified_evidence_certificate v WHERE v.series_id=c.series_id) AS certificate_exists
    FROM public.tournament_daily_claim c
    WHERE c.status='COMPLETED' AND c.original_utc_date BETWEEN $1::date AND $2::date
      AND ($3::uuid IS NULL OR c.series_id>$3::uuid)
    ORDER BY c.series_id LIMIT $4
  `,[scope.fromUtcDate,scope.throughUtcDate,scope.afterSeriesId??null,scope.limit,CELESTIAL_RANKED_RULES,CELESTIAL_RANKED_GENERATOR]);
  return result.rows;
}

export async function backfillCertificateBatchCandidate(pool: pg.Pool, scope: BatchOptions, key: string) {
  validate(scope,key);
  const rows=await page(pool,scope);
  const counts={scanned:rows.length,inserted:0,existing:0,unsupported:0,rejected:0};
  for(const row of rows){
    if(!row.celestial){counts.unsupported++;continue;}
    // Existing rows are not blindly trusted; the separate coverage audit
    // authenticates them and compares with strict replay in one snapshot.
    if(row.certificate_exists){counts.existing++;continue;}
    const result=await persistVerifiedCertificateCandidate(pool,row.series_id,key);
    if(result==='inserted') counts.inserted++;
    else if(result==='duplicate') counts.existing++;
    else counts.rejected++;
  }
  // Cursor is internal resume state; not a public diagnostic/log field.
  // A fresh audit from the beginning is required even after reaching the end.
  return {...counts,nextAfterSeriesId:rows.length===scope.limit?rows.at(-1)!.series_id:null};
}

/** Bounded coverage audit against strict authorization, including legacy
 * and malformed claims. No missing/invalid certificate can silently pass.
 * Run entire scope again under rollout fencing before enabling fast reads. */
export async function auditCertificateCoverageCandidate(pool:pg.Pool,scope:Scope,key:string) {
  validate({...scope,limit:100},key);
  const client=await pool.connect();
  let destroy=false;
  try{
    await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
    const counts={completed:0,strictEligible:0,certified:0,unsupported:0,missing:0,invalid:0,strictRejected:0,mismatch:0};
    let afterSeriesId:string|undefined;
    do{
      const rows=await page(client,{...scope,limit:100,afterSeriesId});
      const eligible=await readVerifiedCertificateBatchCandidate(client,rows.filter(r=>r.celestial).map(r=>r.series_id),key);
      const byId=new Map(eligible.map(e=>[e.seriesId,e]));
      for(const row of rows){
        counts.completed++;
        const strict=await evaluateLeaderboardReadEligibility(client,row.series_id,{provenanceKey:key});
        if(!strict.authorized){counts.strictRejected++;continue;}
        counts.strictEligible++;
        if(!row.celestial){counts.unsupported++;continue;}
        if(!row.certificate_exists){counts.missing++;continue;}
        const cert=byId.get(row.series_id);
        if(!cert){counts.invalid++;continue;}
        if(cert.seriesId!==strict.seriesId||cert.playerId!==strict.playerId||cert.originalUtcDate!==strict.originalUtcDate||
            cert.revision!==strict.revision||cert.easy!==strict.easy||cert.medium!==strict.medium||cert.hard!==strict.hard||
            cert.all!==strict.all||cert.onTimeAwarded!==strict.onTimeAwarded){counts.mismatch++;continue;}
        counts.certified++;
      }
      afterSeriesId=rows.length===100?rows.at(-1)!.series_id:undefined;
    }while(afterSeriesId);
    await client.query('COMMIT');
    return {...counts,ready:counts.completed===counts.certified && counts.completed===counts.strictEligible};
  }catch(err){
    try{await client.query('ROLLBACK');}catch{destroy=true;}
    throw err;
  }finally{client.release(destroy);}
}
