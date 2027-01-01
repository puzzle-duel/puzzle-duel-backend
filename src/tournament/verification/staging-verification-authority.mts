/** Runtime capability, issued only after the real staging DB and separate
 * worker login/effective role are verified. Never accept request input. */
import type pg from 'pg';
import { assertStagingVerificationProfile } from './staging-verification-config.mts';
const runtimeToken=Symbol('pzd79-runtime-worker');

export class StagingVerificationWorkerAuthority {
  readonly #pool:pg.Pool;
  private constructor(token:symbol,pool:pg.Pool){
    if(token!==runtimeToken)throw new Error('VERIFICATION_RUNTIME_AUTHORITY_REQUIRED');
    this.#pool=pool;
  }
  static async authorize(pool:pg.Pool):Promise<StagingVerificationWorkerAuthority>{
    assertStagingVerificationProfile();
    const check=await pool.query<{ready:boolean}>(`
      SELECT current_database()='pzd_staging' AND NOT pg_is_in_recovery()
        AND current_setting('server_version_num')::int BETWEEN 180000 AND 189999
        AND current_user='pzd_verification_worker' AND session_user='pzd_staging_verification'
        AND (inet_server_addr() IN ('127.0.0.1'::inet,'::1'::inet))
        AND EXISTS(SELECT 1 FROM pg_roles WHERE rolname=session_user
          AND rolcanlogin AND NOT rolsuper AND NOT rolcreatedb AND NOT rolcreaterole
          AND NOT rolreplication AND NOT rolbypassrls)
        AND NOT pg_has_role(session_user,'pzd_migration_owner','MEMBER')
        AND NOT pg_has_role(session_user,'pzd_app_runtime','MEMBER')
        AND NOT has_schema_privilege(current_user,'public','CREATE')
        AND EXISTS(SELECT 1 FROM pg_attribute WHERE attrelid='public.tournament_daily_claim'::regclass
          AND attname='verification_protocol' AND attnotnull AND NOT attisdropped)
        AND EXISTS(SELECT 1 FROM pg_trigger WHERE tgrelid='public.tournament_verification_job'::regclass
          AND tgname='trg_pzd_verification_job_requires_protocol' AND tgenabled IN ('O','A') AND NOT tgisinternal)
        AND NOT has_any_column_privilege(current_user,'public.tournament_verification_job','INSERT')
        AND has_column_privilege(current_user,'public.tournament_verification_job','state','UPDATE')
        AND NOT has_column_privilege(current_user,'public.tournament_verification_job','evidence_digest','UPDATE')
        AND NOT has_any_column_privilege(current_user,'public.tournament_series_writer','UPDATE')
        AND has_function_privilege(current_user,'public.pzd_verification_lock_writer(uuid)','EXECUTE')
        AND has_table_privilege(current_user,'public.tournament_rotatable_evidence_certificate','INSERT')
        AND has_table_privilege(current_user,'public.player_progression_live_recovery','INSERT')
        AND has_table_privilege(current_user,'public.league_score_projection_outbox','INSERT')
        AND has_column_privilege(current_user,'public.player_personal_best','score','UPDATE')
        AND has_table_privilege(current_user,'public.player_badge_award','INSERT')
        AND NOT has_table_privilege(current_user,'public.tournament_f2c_settlement','INSERT,UPDATE,DELETE')
        AND has_table_privilege(current_user,'public.ranked_queue_capacity_shard','SELECT')
        AND NOT has_table_privilege(current_user,'public.ranked_queue_capacity_shard','INSERT,UPDATE,DELETE,TRUNCATE')
        AND has_function_privilege(current_user,'public.pzd_ranked_queue_has_capacity(integer,integer)','EXECUTE')
        AND EXISTS(SELECT 1 FROM pg_trigger WHERE tgrelid='public.tournament_verification_job'::regclass
          AND tgname='trg_ranked_job_count' AND tgenabled IN('O','A') AND NOT tgisinternal)
        AS ready
    `);
    if(check.rows[0]?.ready!==true)throw new Error('VERIFICATION_WORKER_SCHEMA_OR_ROLE_NOT_READY');
    return new StagingVerificationWorkerAuthority(runtimeToken,pool);
  }
  assertFor(pool:pg.Pool):void{
    assertStagingVerificationProfile();
    if(pool!==this.#pool)throw new Error('VERIFICATION_RUNTIME_AUTHORITY_REQUIRED');
  }
}
