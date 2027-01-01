import type pg from 'pg';
/** Soft admission only. A preexisting owned date is never rejected on queue
 * pressure, and the durable H1 publisher does not call this function. */
export async function rankedClaimAdmission(
  db:Pick<pg.PoolClient,'query'>,playerId:string,utcDate:string,
):Promise<boolean>{
  const r=await db.query<{available:boolean}>(`SELECT CASE WHEN EXISTS(
    SELECT 1 FROM public.tournament_daily_claim WHERE player_id=$1 AND original_utc_date=$2::date)
    THEN true ELSE public.pzd_ranked_queue_has_capacity(256,300) END AS available`,[playerId,utcDate]);
  return r.rows[0]?.available===true;
}
