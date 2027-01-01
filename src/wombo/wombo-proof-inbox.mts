/** Durable ingress only; no engine execution, no XP writes.
 * Call with an internal player ID after verified-account exact-family auth.
 * The worker recomputes the entire canonical proof and never trusts claims. */
import type pg from 'pg';
import {canonicalWomboMoves,womboChunkDigest,womboRootDigest,type WomboChunkRequest} from './wombo-proof-protocol.mts';

export type WomboProofStatus = Readonly<{
  state:'uploading'|'pending'|'running'|'verified'|'rejected'|'quarantined';
  nextSequence:number; nextTurn:number; headDigest:string; receipt?:unknown;
}>;
export type WomboInboxResult =
  | Readonly<{kind:'accepted'|'duplicate';status:WomboProofStatus}>
  | Readonly<{kind:'conflict'}>
  | Readonly<{kind:'backpressure'}>;
type UploadRow={
  player_id:string; seed:string; next_sequence:string; next_turn:string;
  root_digest:string; head_digest:string|null; sealed:boolean; duplicate_of:string|null; expired_at:Date|null;
  state:Exclude<WomboProofStatus['state'],'uploading'>|null; receipt:unknown;
};
type ChunkRow={
  start_turn:string; previous_digest:string; digest:string; moves:Buffer; is_final:boolean;
  claimed_score:string|null; claimed_bonus:string|null;
};
const findUploadSql=`SELECT u.player_id,u.seed,u.next_sequence,u.next_turn,u.root_digest,
 u.head_digest,u.sealed,u.duplicate_of,u.expired_at,j.state,j.receipt FROM public.wombo_proof_upload u
 LEFT JOIN public.wombo_verification_job j ON j.completion_id=u.completion_id
 WHERE u.completion_id=$1 AND u.player_id=$2`;
function status(row:UploadRow):WomboProofStatus {
  const nextSequence=Number(row.next_sequence), nextTurn=Number(row.next_turn);
  if (!Number.isSafeInteger(nextSequence)||!Number.isSafeInteger(nextTurn)||
      (row.sealed && !row.state && !row.duplicate_of)||(!row.sealed && (row.state||row.duplicate_of))||
      (row.duplicate_of && row.state)) throw new Error('WOMBO_INBOX_CORRUPT');
  return {state:row.duplicate_of?'rejected':row.state??'uploading',nextSequence,nextTurn,headDigest:row.head_digest??row.root_digest,
    ...(row.state==='verified'?{receipt:row.receipt}:{})};
}
export async function readWomboProofStatus(pool:pg.Pool,playerId:string,completionId:string):Promise<WomboProofStatus|null> {
  const row=(await pool.query<UploadRow>(findUploadSql,[completionId,playerId])).rows[0];
  return row&&!row.expired_at?status(row):null;
}
export type WomboInboxLimits = Readonly<{
  /** Per-account exact cap, global soft high-water; both defer upload, never end gameplay. */
  pendingPerPlayer:number; pendingGlobal:number; openGlobal?:number;
}>;
function assertLimits(limits:WomboInboxLimits):void {
  if (!Number.isSafeInteger(limits.pendingPerPlayer)||limits.pendingPerPlayer<1||limits.pendingPerPlayer>64||
      !Number.isSafeInteger(limits.pendingGlobal)||limits.pendingGlobal<limits.pendingPerPlayer||
      limits.pendingGlobal>10000||(limits.openGlobal!==undefined&&(!Number.isSafeInteger(limits.openGlobal)||limits.openGlobal<1||limits.openGlobal>10000))) throw new Error('WOMBO_INBOX_LIMITS_INVALID');
}
function identicalChunk(row:ChunkRow,request:WomboChunkRequest,bytes:Buffer,digest:string):boolean {
  return Number(row.start_turn)===request.startTurn && row.previous_digest===request.previousDigest &&
    row.digest===digest && row.moves.equals(bytes)&&row.is_final===request.final&&
    (request.final ? row.claimed_score===String(request.claimedScore)&&row.claimed_bonus===String(request.claimedBonusMoves)
      : row.claimed_score===null&&row.claimed_bonus===null);
}
export async function acceptWomboProofChunk(pool:pg.Pool,playerId:string,request:WomboChunkRequest,
  limits:WomboInboxLimits):Promise<WomboInboxResult> {
  assertLimits(limits);
  const bytes=canonicalWomboMoves(request),digest=womboChunkDigest(request);
  if (!bytes||!digest||!playerId||playerId.length>128) return {kind:'conflict'};
  const client=await pool.connect();
  try {
    await client.query('BEGIN');
    // Serialize per account only, not the season or global queue. The same
    // compact chunk can be retried regardless of whether it already sealed.
    await client.query("SELECT pg_advisory_xact_lock(763982,hashtext($1))",[playerId]);
    let row=(await client.query<UploadRow>(findUploadSql,[request.completionId,playerId])).rows[0];
    if (row?.expired_at) {
      await client.query('ROLLBACK');
      return {kind:request.sequence===0?'backpressure':'conflict'};
    }
    if (!row) {
      if (request.sequence!==0||request.previousDigest!==womboRootDigest(request.seed)) {
        await client.query('ROLLBACK'); return {kind:'conflict'};
      }
      const openCapacity=(await client.query<{available:boolean}>(
        "SELECT public.pzd_wombo_admit_capacity($1,'open',$2,$3) AS available",
        [playerId,1,limits.openGlobal??limits.pendingGlobal])).rows[0];
      if(openCapacity?.available!==true){await client.query('ROLLBACK');return {kind:'backpressure'};}
      const insert=await client.query(`INSERT INTO public.wombo_proof_upload(completion_id,player_id,seed,root_digest)
        VALUES($1,$2,$3,$4) ON CONFLICT(completion_id) DO NOTHING RETURNING completion_id`,
        [request.completionId,playerId,request.seed,request.previousDigest]);
      if (insert.rowCount!==1) {await client.query('ROLLBACK');return {kind:'conflict'};}
      row=(await client.query<UploadRow>(findUploadSql,[request.completionId,playerId])).rows[0];
      if (!row) throw new Error('WOMBO_INBOX_CORRUPT');
    }
    if (Number(row.seed)!==request.seed || row.root_digest!==womboRootDigest(request.seed)) {
      await client.query('ROLLBACK');return {kind:'conflict'};
    }
    const current=status(row);
    if (request.sequence<current.nextSequence) {
      const prior=(await client.query<ChunkRow>(`SELECT start_turn,previous_digest,digest,moves,is_final,claimed_score,claimed_bonus
        FROM public.wombo_proof_chunk WHERE completion_id=$1 AND sequence=$2`,
        [request.completionId,request.sequence])).rows[0];
      if (!prior||!identicalChunk(prior,request,bytes,digest)) {
        await client.query('ROLLBACK');return {kind:'conflict'};
      }
      await client.query('COMMIT');return {kind:'duplicate',status:current};
    }
    if (row.sealed||request.sequence!==current.nextSequence||request.startTurn!==current.nextTurn||
        request.previousDigest!==current.headDigest) {
      await client.query('ROLLBACK');return {kind:'conflict'};
    }
    if (request.final) {
      // Duplicate canonical proof seals without a new job, even under
      // backpressure. The same account lock protects this decision.
      const capacity=(await client.query<{available:boolean}>(`SELECT CASE WHEN EXISTS(
        SELECT 1 FROM public.wombo_proof_upload WHERE player_id=$1 AND head_digest=$2
          AND sealed AND duplicate_of IS NULL) THEN true
        ELSE public.pzd_wombo_admit_capacity($1,'pending',$3,$4) END AS available`,
        [playerId,digest,limits.pendingPerPlayer,limits.pendingGlobal])).rows[0];
      if(capacity?.available!==true){await client.query('ROLLBACK');return {kind:'backpressure'};}

    }
    await client.query(`INSERT INTO public.wombo_proof_chunk
      (completion_id,sequence,start_turn,previous_digest,digest,moves,is_final,claimed_score,claimed_bonus)
      VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
      [request.completionId,request.sequence,request.startTurn,request.previousDigest,digest,bytes,
       request.final,request.final?request.claimedScore:null,request.final?request.claimedBonusMoves:null]);
    // AFTER INSERT trigger atomically advances the cursor and enqueues final.
    const result=(await client.query<UploadRow>(findUploadSql,[request.completionId,playerId])).rows[0];
    if (!result) throw new Error('WOMBO_INBOX_CORRUPT');
    const next=status(result);
    if (next.nextSequence!==request.sequence+1||next.headDigest!==digest||
      next.nextTurn!==request.startTurn+request.moves.length||
      (request.final ? (next.state!=='pending'&&next.state!=='rejected') : next.state!=='uploading')) throw new Error('WOMBO_INBOX_CORRUPT');
    await client.query('COMMIT');return {kind:'accepted',status:next};
  } catch(error) {
    try{await client.query('ROLLBACK');}catch{/* retain original failure */}
    const pgError=error as {code?:string;constraint?:string};
    if(pgError.code==='23505'&&pgError.constraint==='wombo_proof_upload_one_open')return {kind:'backpressure'};
    if(pgError.code==='23505'&&pgError.constraint==='wombo_proof_upload_player_proof')return {kind:'conflict'};
    throw error;
  } finally {client.release();}
}
