/** Immutable claim protocol: never infer legacy from absence of a certificate
 * or queue row. A validated legacy claim may use the old strict replay path;
 * new deferred claims fail closed on missing or contradictory evidence. */
import type pg from 'pg';
type Db=pg.Pool|pg.PoolClient;
export type VerificationProtocol='legacy_sync'|'deferred_v1';
export type CompletedClaimIdentity=Readonly<{seriesId:string;playerId:string;originalUtcDate:string}>;
export type ProtocolRow=Readonly<{series_id:unknown;player_id:unknown;original_utc_date:unknown;
  verification_protocol:unknown;queue_state:unknown}>;

export function parseVerificationProtocol(value:unknown):VerificationProtocol{
  if(value!=='legacy_sync'&&value!=='deferred_v1')throw new Error('VERIFICATION_PROTOCOL_INVALID');
  return value;
}
export async function readOwnedVerificationProtocol(db:Db,seriesId:string,playerId:string):Promise<VerificationProtocol>{
  const rows=await db.query<{verification_protocol:unknown}>(
    'SELECT verification_protocol FROM public.tournament_daily_claim WHERE series_id=$1::uuid AND player_id=$2',
    [seriesId,playerId]);
  if(rows.rowCount!==1)throw new Error('VERIFICATION_PROTOCOL_UNBOUND');
  return parseVerificationProtocol(rows.rows[0]?.verification_protocol);
}

/** A complete batch is required; never omit a missing/deferred/quarantined
 * completion to produce a plausible but incorrect ranking. */
export function partitionCompletedByProtocol(claims:readonly CompletedClaimIdentity[],rows:readonly ProtocolRow[]):
Readonly<{legacy:CompletedClaimIdentity[];deferred:CompletedClaimIdentity[]}>{
  const expected=new Map(claims.map(c=>[c.seriesId,c]));
  if(expected.size!==claims.length||rows.length!==claims.length)throw new Error('VERIFICATION_PROTOCOL_INCOMPLETE');
  const legacy:CompletedClaimIdentity[]=[],deferred:CompletedClaimIdentity[]=[];
  const seen=new Set<string>();
  for(const row of rows){
    if(typeof row.series_id!=='string'||seen.has(row.series_id))throw new Error('VERIFICATION_PROTOCOL_INCOMPLETE');
    seen.add(row.series_id);
    const claim=expected.get(row.series_id);
    if(!claim||row.player_id!==claim.playerId||row.original_utc_date!==claim.originalUtcDate)
      throw new Error('VERIFICATION_PROTOCOL_UNBOUND');
    const mode=parseVerificationProtocol(row.verification_protocol);
    if(mode==='legacy_sync'){
      if(row.queue_state!==null)throw new Error('VERIFICATION_PROTOCOL_CONFLICT');
      legacy.push(claim);
    }else{
      if(row.queue_state!=='published')throw new Error('VERIFICATION_PUBLICATION_UNSETTLED');
      deferred.push(claim);
    }
  }
  return {legacy,deferred};
}
export async function loadCompletedProtocolPartition(db:Db,claims:readonly CompletedClaimIdentity[]){
  if(claims.length===0)return {legacy:[],deferred:[]};
  const result=await db.query<ProtocolRow>(`
    SELECT c.series_id::text,c.player_id,to_char(c.original_utc_date,'YYYY-MM-DD') AS original_utc_date,
      c.verification_protocol,q.state AS queue_state
    FROM public.tournament_daily_claim c LEFT JOIN public.tournament_verification_job q ON q.series_id=c.series_id
    WHERE c.series_id=ANY($1::uuid[]) AND c.status='COMPLETED'
  `,[claims.map(c=>c.seriesId)]);
  return partitionCompletedByProtocol(claims,result.rows);
}
/** Weekly FINAL holds the existing global + per-series locks before this.
 * Eligible ended H1 without a queue, unfinished/quarantined jobs, or a
 * completion with missing/mismatched protocol must block FINAL. */
export async function assertVerificationSettlementBarrier(db:Db,seriesIds:readonly string[]):Promise<void>{
  if(seriesIds.length===0)return;
  const blocking=await db.query(`
    SELECT 1 FROM public.tournament_daily_claim c
    LEFT JOIN public.tournament_verification_job q ON q.series_id=c.series_id
    LEFT JOIN public.authoritative_game_snapshot h ON h.series_key=c.series_id::text
      AND h.player_id=c.player_id AND h.subgame_ordinal=6
    WHERE c.series_id=ANY($1::uuid[]) AND (
      c.verification_protocol NOT IN ('legacy_sync','deferred_v1') OR
      (c.verification_protocol='legacy_sync' AND q.series_id IS NOT NULL) OR
      (c.verification_protocol='deferred_v1' AND (
        (c.status='COMPLETED' AND q.state IS DISTINCT FROM 'published') OR
        (q.state='published' AND c.status<>'COMPLETED') OR
        q.state IN ('pending','running','quarantined') OR
        (q.state='rejected' AND c.status<>'FORFEITED') OR
        (h.status='ended' AND q.series_id IS NULL)
      ))
    ) LIMIT 1
  `,[seriesIds]);
  if(blocking.rows.length)throw new Error('VERIFICATION_PUBLICATION_UNSETTLED');
}
