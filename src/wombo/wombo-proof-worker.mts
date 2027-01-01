/** Single lease = at most one canonical 16-move Wombo slice. No HTTP replay.
 * The caller must run it through the shared verification worker CPU budget.
 * Only the separate staging worker role can claim or publish. */
import {randomUUID} from 'node:crypto';
import type pg from 'pg';
import type {Move} from '../engine/core001v3/types.mts';
import {WOMBO_REFILL_RULESET_ID,WOMBO_REFILL_GENERATOR_ID} from '../engine/wombo/wombo-engine.mts';
import {womboChunkDigest,womboRootDigest,type WomboVerifiedChunk} from './wombo-proof-protocol.mts';
import {startWomboWorkerCheckpoint,verifyWomboReplaySlice,type WomboWorkerCheckpoint} from './wombo-verification-slice.mts';
import {womboXpForVerifiedScore} from './wombo-xp.mts';
import {PROGRESSION_RULE_VERSION,levelForXp,frameTierForLevel} from '../tournament/progression/progression-math.mts';
import {progressionAdvisoryKeys,progressionSourceAdvisoryKeys} from '../tournament/progression/progression-awards.mts';

export type WomboProofLease=Readonly<{completionId:string;leaseId:string}>;
type EvidenceRow={player_id:string;seed:string;sequence:string;checkpoint:WomboWorkerCheckpoint|null;
  root_digest:string;final_digest:string;start_turn:string;previous_digest:string;digest:string; moves:Buffer;
  is_final:boolean;claimed_score:string|null;claimed_bonus:string|null};

export async function claimWomboProof(pool:pg.Pool):Promise<WomboProofLease|null>{
  const leaseId=randomUUID();
  // Quarantine a bounded set of exhausted leases, then pick one ready or
  // expired job. Disjoint predicates + SKIP LOCKED preserve parallel safety.
  const r=await pool.query<{completion_id:string}>(`WITH exhausted AS (
      SELECT completion_id FROM public.wombo_verification_job
       WHERE state='running' AND lease_until<=clock_timestamp() AND attempts>=3
       ORDER BY lease_until,completion_id LIMIT 16 FOR UPDATE SKIP LOCKED
    ), quarantine AS (
      UPDATE public.wombo_verification_job j SET state='quarantined',lease_id=NULL,lease_until=NULL,
        checkpoint=NULL,finished_at=clock_timestamp()
      FROM exhausted e WHERE j.completion_id=e.completion_id RETURNING j.completion_id
    ), expired AS (
      SELECT completion_id,enqueued_at FROM public.wombo_verification_job
       WHERE state='running' AND lease_until<=clock_timestamp() AND attempts<3
       ORDER BY lease_until,completion_id LIMIT 1 FOR UPDATE SKIP LOCKED
    ), ready AS (
      SELECT completion_id,enqueued_at FROM public.wombo_verification_job
       WHERE state='pending' AND available_at<=clock_timestamp() AND attempts<3
       ORDER BY available_at,enqueued_at,completion_id LIMIT 1 FOR UPDATE SKIP LOCKED
    ), selected AS (
      SELECT completion_id FROM (SELECT * FROM expired UNION ALL SELECT * FROM ready) candidates
      ORDER BY enqueued_at,completion_id LIMIT 1
    )
    UPDATE public.wombo_verification_job j SET state='running',attempts=j.attempts+1,
      lease_id=$1,lease_until=clock_timestamp()+interval '120 seconds'
    FROM selected s WHERE j.completion_id=s.completion_id RETURNING j.completion_id`,[leaseId]);
  const row=r.rows[0];return row?{completionId:row.completion_id,leaseId}:null;
}

export async function retryWomboProof(pool:pg.Pool,lease:WomboProofLease):Promise<boolean>{
  const r=await pool.query(`UPDATE public.wombo_verification_job SET
    state=CASE WHEN attempts>=3 THEN 'quarantined' ELSE 'pending' END,
    available_at=clock_timestamp()+interval '5 seconds'*attempts,
    lease_id=NULL,lease_until=NULL,
    finished_at=CASE WHEN attempts>=3 THEN clock_timestamp() ELSE NULL END,
    checkpoint=CASE WHEN attempts>=3 THEN NULL ELSE checkpoint END
    WHERE completion_id=$1 AND state='running' AND lease_id=$2 AND lease_until>clock_timestamp()`,
    [lease.completionId,lease.leaseId]);
  return r.rowCount===1;
}

function chunks(row:EvidenceRow):WomboVerifiedChunk|null {
  if (!Buffer.isBuffer(row.moves)||row.moves.length<3||row.moves.length>48||row.moves.length%3!==0) return null;
  const moves:Move[]=[];
  for(let i=0;i<row.moves.length;i+=3){
    const offerIndex=row.moves[i],r=row.moves[i+1],c=row.moves[i+2];
    if ((offerIndex!==0&&offerIndex!==1&&offerIndex!==2)||r==null||r>7||c==null||c>7)return null;
    moves.push({offerIndex,tap:{row:r,column:c}});
  }
  return {sequence:Number(row.sequence),startTurn:Number(row.start_turn),previousDigest:row.previous_digest,
    moves,final:row.is_final};
}

/** Receipt writes occur in the SAME transaction as final lease/state update.
 * 0 XP uses the already-confirmed profile and does not mint a ledger entry. */
async function commitVerifiedReward(client:pg.PoolClient,lease:WomboProofLease,evidence:EvidenceRow,
  cp:WomboWorkerCheckpoint):Promise<object>{
  const b=cp.state.board;
  if (b.status!=='ended'||b.score!==Number(evidence.claimed_score)||
      b.bonusMovesGranted!==Number(evidence.claimed_bonus)||evidence.claimed_score==null||
      evidence.claimed_bonus==null||cp.digest!==evidence.final_digest) throw new Error('WOMBO_VERIFIED_TERMINAL_REQUIRED');
  const xpDelta=womboXpForVerifiedScore(b.score),playerId=evidence.player_id;
  await client.query('SELECT pg_advisory_xact_lock($1,$2)',progressionSourceAdvisoryKeys('wombo_completion',lease.completionId));
  await client.query('SELECT pg_advisory_xact_lock($1,$2)',progressionAdvisoryKeys(playerId));
  const inserted=await client.query(`INSERT INTO public.wombo_completion(completion_id,player_id,payload_digest,score,bonus_moves,ruleset_id,generator_id,created_at_ms)
    VALUES($1,$2,$3,$4,$5,$6,$7,$8) RETURNING completion_id`,
    [lease.completionId,playerId,cp.digest,b.score,b.bonusMovesGranted,WOMBO_REFILL_RULESET_ID,WOMBO_REFILL_GENERATOR_ID,Date.now()]);
  if(inserted.rowCount!==1)throw new Error('WOMBO_COMPLETION_WRITE_FAILED');
  const before=(await client.query<{xp:string;revision:string;rule_version:string}>(`SELECT xp,revision,rule_version
    FROM public.player_progression WHERE player_id=$1 FOR UPDATE`,[playerId])).rows[0];
  const previousXp=Number(before?.xp??0),previousRevision=Number(before?.revision??0);
  if (!Number.isSafeInteger(previousXp)||!Number.isSafeInteger(previousRevision)||
      (before&&before.rule_version!==PROGRESSION_RULE_VERSION))throw new Error('WOMBO_PROGRESSION_CORRUPT');
  const awardedTotalXP=previousXp+xpDelta,revision=previousRevision+(xpDelta>0?1:0);
  if(!Number.isSafeInteger(awardedTotalXP)||!Number.isSafeInteger(revision))throw new Error('PROGRESSION_AWARD_OVERFLOW');
  const previousLevel=levelForXp(previousXp),awardedLevel=levelForXp(awardedTotalXP);
  const progressionAward={granted:true,sourceType:'wombo_completion',sourceId:lease.completionId,
    ruleVersion:PROGRESSION_RULE_VERSION,xpDelta,previousLevel,awardedLevel,levelsGained:awardedLevel-previousLevel,
    awardedTotalXP,revision,frameTier:frameTierForLevel(awardedLevel)};
  if(xpDelta>0){
    const now=Date.now();
    await client.query(`INSERT INTO public.player_progression_award
      (source_type,source_id,player_id,rule_version,xp_delta,previous_level,awarded_level,levels_gained,
       awarded_total_xp,awarded_revision,frame_tier,awarded_at_ms,provenance)
      VALUES('wombo_completion',$1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,'server_award')`,
      [lease.completionId,playerId,PROGRESSION_RULE_VERSION,xpDelta,previousLevel,awardedLevel,
        progressionAward.levelsGained,awardedTotalXP,revision,progressionAward.frameTier,now]);
    const updated=await client.query<{xp:string;revision:string}>(`INSERT INTO public.player_progression
      (player_id,xp,rule_version,revision,created_at_ms,updated_at_ms)
      VALUES($1,$2,$3,1,$4,$4) ON CONFLICT(player_id) DO UPDATE SET
      xp=player_progression.xp+EXCLUDED.xp, revision=player_progression.revision+1, updated_at_ms=EXCLUDED.updated_at_ms
      RETURNING xp,revision`,[playerId,xpDelta,PROGRESSION_RULE_VERSION,now]);
    if(Number(updated.rows[0]?.xp)!==awardedTotalXP||Number(updated.rows[0]?.revision)!==revision)
      throw new Error('WOMBO_PROGRESSION_PROJECTION_MISMATCH');
  }
  return {verified:true,completionId:lease.completionId,score:b.score,bonusMoves:b.bonusMovesGranted,bestWave:b.bestWaveCount,
    xpDelta,xpGranted:xpDelta>0,progressionAward:xpDelta>0?progressionAward:null,
    confirmedProfile:{totalXP:awardedTotalXP,revision,level:awardedLevel,frameTier:progressionAward.frameTier}};
}

export async function verifyWomboProofLease(pool:pg.Pool,lease:WomboProofLease):Promise<void>{
  // Read immutable chunk + worker-owned checkpoint. Do NOT hold DB locks
  // during CPU replay. A later lease fence makes stale work harmless.
  const row=(await pool.query<EvidenceRow>(`SELECT j.player_id,u.seed,j.sequence,j.checkpoint,
    u.root_digest,j.final_digest,c.start_turn,c.previous_digest,c.digest,c.moves,c.is_final,c.claimed_score,c.claimed_bonus
    FROM public.wombo_verification_job j
    JOIN public.wombo_proof_upload u USING(completion_id)
    JOIN public.wombo_proof_chunk c ON c.completion_id=j.completion_id AND c.sequence=j.sequence
    WHERE j.completion_id=$1 AND j.state='running' AND j.lease_id=$2 AND j.lease_until>clock_timestamp()
      AND u.sealed AND u.player_id=j.player_id AND u.head_digest=j.final_digest`,
    [lease.completionId,lease.leaseId])).rows[0];
  if(!row)throw new Error('WOMBO_LEASE_OR_EVIDENCE_MISSING');
  const chunk=chunks(row), seed=Number(row.seed);
  if(row.root_digest!==womboRootDigest(seed))throw new Error('WOMBO_EVIDENCE_CORRUPT');
  const sequence=Number(row.sequence);
  if ((sequence===0)!==(row.checkpoint===null))throw new Error('WOMBO_CHECKPOINT_MISMATCH');
  const checkpoint=row.checkpoint??startWomboWorkerCheckpoint(seed);
  if(checkpoint.sequence!==sequence||checkpoint.state.board.seed!==seed)throw new Error('WOMBO_CHECKPOINT_MISMATCH');
  const verified=chunk&&womboChunkDigest(chunk)===row.digest?verifyWomboReplaySlice(checkpoint,chunk):null;
  const valid=verified?.ok===true&&(!verified.terminal||
    (row.is_final&&row.claimed_score!==null&&row.claimed_bonus!==null&&
    verified.checkpoint.state.board.score===Number(row.claimed_score)&&
    verified.checkpoint.state.board.bonusMovesGranted===Number(row.claimed_bonus)&&verified.checkpoint.digest===row.final_digest));
  const client=await pool.connect();
  try {
    await client.query('BEGIN');
    const fence=await client.query(`SELECT 1 FROM public.wombo_verification_job
      WHERE completion_id=$1 AND sequence=$2 AND state='running' AND lease_id=$3 AND lease_until>clock_timestamp() FOR UPDATE`,
      [lease.completionId,row.sequence,lease.leaseId]);
    if(fence.rowCount!==1)throw new Error('WOMBO_LEASE_FENCE');
    let result:pg.QueryResult;
    if(!valid||!verified?.ok){
      result=await client.query(`UPDATE public.wombo_verification_job SET state='rejected',
        lease_id=NULL,lease_until=NULL,checkpoint=NULL,finished_at=clock_timestamp()
        WHERE completion_id=$1 AND state='running' AND lease_id=$2 AND lease_until>clock_timestamp()`,
        [lease.completionId,lease.leaseId]);
    }else if(verified.terminal){
      const receipt=await commitVerifiedReward(client,lease,row,verified.checkpoint);
      result=await client.query(`UPDATE public.wombo_verification_job SET state='verified',sequence=sequence+1,
        lease_id=NULL,lease_until=NULL,checkpoint=NULL,finished_at=clock_timestamp(),receipt=$3
        WHERE completion_id=$1 AND state='running' AND lease_id=$2 AND lease_until>clock_timestamp()`,
        [lease.completionId,lease.leaseId,JSON.stringify(receipt)]);
    }else{
      result=await client.query(`UPDATE public.wombo_verification_job SET state='pending',sequence=sequence+1,
        lease_id=NULL,lease_until=NULL,checkpoint=$3,attempts=0,available_at=clock_timestamp()
        WHERE completion_id=$1 AND state='running' AND lease_id=$2 AND lease_until>clock_timestamp()`,
        [lease.completionId,lease.leaseId,JSON.stringify(verified.checkpoint)]);
    }
    if(result.rowCount!==1)throw new Error('WOMBO_LEASE_FENCE');
    await client.query('COMMIT');
  }catch(error){try{await client.query('ROLLBACK');}catch{/* retain original */}throw error;}
  finally{client.release();}
}
