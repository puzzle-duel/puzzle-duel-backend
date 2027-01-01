/** Private status for a series which has a durable final receipt.
 * No raw queue identity, proof, score, timestamps or operational error text.
 */
import type pg from 'pg';
export type VerificationStatus='pending'|'delayed'|'rejected';
export function publicVerificationStatus(state:unknown):VerificationStatus|null{
  if(state==='pending'||state==='running')return 'pending';
  if(state==='quarantined')return 'delayed';
  if(state==='rejected')return 'rejected';
  return null;
}

export async function readOwnedVerificationStatusCandidate(
  db:pg.Pool|pg.PoolClient,seriesId:string,playerId:string,
):Promise<VerificationStatus|null>{
  const row=await db.query(`
    SELECT q.state FROM public.tournament_verification_job q
    JOIN public.tournament_daily_claim c ON c.series_id=q.series_id
    WHERE c.series_id=$1::uuid AND c.player_id=$2
      AND q.state<>'published'`,[seriesId,playerId]);
  if(row.rows.length>1)throw new Error('VERIFICATION_STATUS_INCONSISTENT');
  return publicVerificationStatus(row.rows[0]?.state);
}
