/** Server-owned runtime capability: no client flag or test seam can enable
 * deferred staging claims. The migration/deploy operator remains separate. */
import type pg from 'pg';
import { assertStagingVerificationProfile } from './staging-verification-config.mts';

const capability = Symbol('pzd79-staging-verification-api');
// Only actual guarded startup may pin capabilities for its exact pool.
// Other pools (legacy test harnesses, different runtime) inspect schema.
const indexedLeaguePools=new WeakSet<pg.Pool>();
export function hasVerifiedLeagueHotPath(pool:unknown):boolean {
  return typeof pool==='object'&&pool!==null&&indexedLeaguePools.has(pool as pg.Pool);
}

export class StagingVerificationApiAuthority {
  readonly #pool: pg.Pool;
  private constructor(token: symbol, pool: pg.Pool) {
    if (token !== capability) throw new Error('VERIFICATION_API_AUTHORITY_REQUIRED');
    this.#pool = pool;
  }

  static async authorize(pool: pg.Pool): Promise<StagingVerificationApiAuthority> {
    assertStagingVerificationProfile();
    const result = await pool.query<{ ready: boolean }>(`
      SELECT current_database()='pzd_staging' AND NOT pg_is_in_recovery()
        AND current_setting('server_version_num')::int BETWEEN 180000 AND 189999
        AND current_user='pzd_app_runtime'
        AND (inet_server_addr() IS NULL OR inet_server_addr() IN ('127.0.0.1'::inet,'::1'::inet))
        AND NOT pg_has_role(current_user,'pzd_migration_owner','MEMBER')
        AND NOT pg_has_role(current_user,'pzd_verification_worker','MEMBER')
        AND NOT has_schema_privilege(current_user,'public','CREATE')
        AND EXISTS(SELECT 1 FROM pg_attribute
          WHERE attrelid='public.tournament_daily_claim'::regclass
            AND attname='verification_protocol' AND attnotnull AND NOT attisdropped)
        AND EXISTS(SELECT 1 FROM pg_trigger
          WHERE tgrelid='public.tournament_daily_claim'::regclass
            AND tgname='trg_pzd_verification_protocol_immutable'
            AND tgenabled IN ('O','A') AND NOT tgisinternal)
        AND EXISTS(SELECT 1 FROM pg_trigger
          WHERE tgrelid='public.tournament_verification_job'::regclass
            AND tgname='trg_pzd_verification_job_requires_protocol'
            AND tgenabled IN ('O','A') AND NOT tgisinternal)
        AND has_column_privilege(current_user,'public.tournament_daily_claim','verification_protocol','INSERT')
        AND has_column_privilege(current_user,'public.tournament_verification_job','series_id','INSERT')
        AND NOT has_any_column_privilege(current_user,'public.tournament_verification_job','UPDATE')
        AND NOT has_table_privilege(current_user,'public.tournament_verification_job','DELETE,TRUNCATE')
        AND has_table_privilege(current_user,'public.tournament_rotatable_evidence_certificate','SELECT')
        AND to_regclass('public.league_weekly_tier_score_idx') IS NOT NULL
        AND to_regclass('public.league_open_seat_idx') IS NOT NULL
        AND (SELECT count(*) FROM pg_index WHERE indisvalid AND indisready AND indexrelid IN
          (to_regclass('public.league_weekly_tier_score_idx'),to_regclass('public.league_open_seat_idx')))=2
        AND (SELECT count(*) FROM pg_trigger WHERE NOT tgisinternal AND tgenabled IN('O','A')
          AND tgname IN('trg_pzd_league_group_seat','trg_pzd_league_member_seat',
            'trg_pzd_league_group_immutable','trg_pzd_league_member_immutable','trg_pzd_league_weekly_tier'))=5
        AND to_regclass('public.league_evidence_revision') IS NOT NULL
        AND has_table_privilege(current_user,'public.league_evidence_revision','SELECT')
        AND NOT has_any_column_privilege(current_user,'public.league_evidence_revision','INSERT,UPDATE')
        AND NOT has_table_privilege(current_user,'public.league_evidence_revision','DELETE,TRUNCATE')
        AND (SELECT count(*) FROM pg_trigger t JOIN pg_proc p ON p.oid=t.tgfoid
          WHERE t.tgrelid='public.league_verified_score_projection'::regclass AND NOT t.tgisinternal
            AND t.tgenabled IN('O','A') AND p.proowner='pzd_migration_owner'::regrole
            AND 'search_path=pg_catalog'=ANY(p.proconfig)
            AND ((t.tgname='trg_pzd_league_evidence_revision' AND t.tgtype=29 AND p.prosecdef
                  AND p.oid='public.pzd_league_evidence_revision_touch()'::regprocedure)
              OR (t.tgname='trg_pzd_league_evidence_no_truncate' AND t.tgtype=34 AND NOT p.prosecdef
                  AND p.oid='public.pzd_league_evidence_revision_no_truncate()'::regprocedure)))=2
        AND to_regclass('public.league_tier_group_cursor') IS NOT NULL
        AND has_table_privilege(current_user,'public.league_group_seat','SELECT')
        AND has_table_privilege(current_user,'public.league_tier_group_cursor','SELECT')
        AND NOT has_any_column_privilege(current_user,'public.league_group_seat','UPDATE,INSERT')
        AND NOT has_any_column_privilege(current_user,'public.league_tier_group_cursor','UPDATE,INSERT')
        AND has_table_privilege(current_user,'public.ranked_queue_capacity_shard','SELECT')
        AND NOT has_table_privilege(current_user,'public.ranked_queue_capacity_shard','INSERT,UPDATE,DELETE,TRUNCATE')
        AND has_function_privilege(current_user,'public.pzd_ranked_queue_has_capacity(integer,integer)','EXECUTE')
        AND EXISTS(SELECT 1 FROM pg_trigger WHERE tgrelid='public.tournament_verification_job'::regclass
          AND tgname='trg_ranked_job_count' AND tgenabled IN('O','A') AND NOT tgisinternal)
        AND to_regclass('public.player_badge_showcase') IS NOT NULL
        AND EXISTS(SELECT 1 FROM pg_attribute WHERE attrelid=to_regclass('public.player_public_profile')
          AND attname='provider_photo_url' AND NOT attisdropped)
        AND has_table_privilege(current_user,'public.player_public_profile','SELECT')
        AND has_table_privilege(current_user,'public.player_block','SELECT')
        AND has_table_privilege(current_user,'public.player_progression','SELECT')
        AND EXISTS(SELECT 1 FROM pg_attribute WHERE attrelid=to_regclass('public.pzd_guest_accounts')
          AND attname='account_class' AND NOT attisdropped)
        AND has_table_privilege(current_user,'public.pzd_guest_accounts','SELECT')
        AND has_table_privilege(current_user,'public.pzd_guest_families','SELECT')
        AND has_table_privilege(current_user,'public.pzd_guest_refresh','SELECT')
        AND has_table_privilege(current_user,'public.tournament_verified_identity','SELECT')
        AS ready
    `);
    if (result.rows[0]?.ready !== true) throw new Error('VERIFICATION_API_SCHEMA_OR_ROLE_NOT_READY');
    // The owner elected a clean isolated staging epoch rather than mixed
    // historical ranking. Never guess legacy from a missing queue row or
    // silently discard prior rewards. A DB operator must separately prepare
    // the isolated environment before this new-runtime startup can succeed.
    const incompatible = await pool.query(`
      SELECT 1 FROM public.tournament_daily_claim
      WHERE verification_protocol <> 'deferred_v1' LIMIT 1
    `);
    if (incompatible.rows.length !== 0) throw new Error('VERIFICATION_CLEAN_STAGING_REQUIRED');
    // Old staging identity split could assign Wombo XP to the auth subject
    // while Tournament used a second UUID. Do not silently merge histories.
    const split=await pool.query(`SELECT 1 FROM public.tournament_verified_identity
       WHERE issuer='https://staging.puzzle-duel.app' AND player_id::text<>subject LIMIT 1`);
    if(split.rows.length!==0)throw new Error('VERIFICATION_CLEAN_STAGING_REQUIRED');
    indexedLeaguePools.add(pool);
    return new StagingVerificationApiAuthority(capability, pool);
  }

  assertFor(pool: pg.Pool): void {
    assertStagingVerificationProfile();
    if (pool !== this.#pool) throw new Error('VERIFICATION_API_AUTHORITY_REQUIRED');
  }
}
