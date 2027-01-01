/**
 * PZD-79 badge recovery candidate. One durable published-job row per call,
 * no weekly/series publication lock and no engine replay. The existing
 * badge ledger/evaluators own reward definitions and idempotent evidence keys.
 * No live scheduler or permission grants are installed here.
 */
import type pg from 'pg';
import { onTournamentSeriesCompleted } from '../badges/badge-evaluators.mts';
import { CertifiedResultAuthorityCandidate } from '../results/verified-evidence-certificate.mts';

export type BadgeRecoveryOutcome='idle'|'projected'|'deferred'|'quarantined';

export async function drainCertifiedBadgeProjectionCandidate(
  pool:pg.Pool,authority:CertifiedResultAuthorityCandidate,
):Promise<BadgeRecoveryOutcome>{
  if(!(authority instanceof CertifiedResultAuthorityCandidate))throw new Error('CERTIFICATE_TEST_ONLY_REQUIRED');
  const client=await pool.connect();
  let destroy=false;
  try {
    await client.query('BEGIN');
    const ready=await client.query<{series_id:string}>(
      `SELECT series_id::text FROM public.tournament_verification_job
        WHERE state='published' AND badge_projection_pending AND badge_projection_attempts<3
          AND badge_projection_available_at<=clock_timestamp()
        ORDER BY badge_projection_available_at,series_id LIMIT 1 FOR UPDATE SKIP LOCKED`);
    const job=ready.rows[0];
    if(!job){await client.query('COMMIT');return 'idle';}
    // Lock held outside savepoint: a failed evaluator rolls back ALL its badge
    // writes but cannot hand the job to another consumer before backoff is saved.
    await client.query('SAVEPOINT pzd79_badge_projection');
    let outcome:BadgeRecoveryOutcome;
    try{
      const certified=await authority.readOne(client,job.series_id);
      if(!certified)throw new Error('CERTIFICATE_UNVERIFIED');
      await onTournamentSeriesCompleted(client,certified.result.playerId,{
        originalUtcDate:certified.result.originalUtcDate,completedAtMs:certified.completedAtMs,
      });
      const updated=await client.query(
        `UPDATE public.tournament_verification_job SET badge_projection_pending=false
          WHERE series_id=$1::uuid AND state='published' AND badge_projection_pending`,[job.series_id]);
      if(updated.rowCount!==1)throw new Error('BADGE_PROJECTION_LOST');
      await client.query('RELEASE SAVEPOINT pzd79_badge_projection');
      outcome='projected';
    }catch{
      await client.query('ROLLBACK TO SAVEPOINT pzd79_badge_projection');
      // Retain pending evidence after exhaustion for audited recovery. Never log
      // player/series IDs, certificate bytes or exception text.
      const retry=await client.query<{badge_projection_attempts:number}>(
        `UPDATE public.tournament_verification_job
            SET badge_projection_attempts=badge_projection_attempts+1,
                badge_projection_available_at=clock_timestamp()+
                  (CASE badge_projection_attempts WHEN 0 THEN interval '1 second' WHEN 1 THEN interval '2 seconds' ELSE interval '4 seconds' END)
          WHERE series_id=$1::uuid AND badge_projection_pending AND badge_projection_attempts<3
          RETURNING badge_projection_attempts`,[job.series_id]);
      if(retry.rowCount!==1)throw new Error('BADGE_PROJECTION_LOST');
      outcome=retry.rows[0]!.badge_projection_attempts>=3?'quarantined':'deferred';
    }
    await client.query('COMMIT');
    return outcome;
  }catch(error){
    try{await client.query('ROLLBACK');}catch{destroy=true;}
    throw error;
  }finally{client.release(destroy);}
}

