-- PZD-79 runtime-worker publication privilege proposal. Owner approval is
-- required for live apply. No login creation, password, SET ROLE membership,
-- queue insertion, auth/session or settlement-FINAL mutation grants.
DO $guard$
BEGIN
  IF current_database() <> 'pzd_staging' OR pg_is_in_recovery()
     OR current_setting('server_version_num')::int NOT BETWEEN 180000 AND 189999
     OR current_user <> 'pzd_migration_owner'
     OR to_regclass('public.tournament_verification_job') IS NULL
     OR NOT EXISTS(SELECT 1 FROM pg_roles WHERE rolname='pzd_verification_worker'
       AND NOT rolcanlogin AND NOT rolsuper AND NOT rolcreatedb AND NOT rolcreaterole
       AND NOT rolinherit AND NOT rolreplication AND NOT rolbypassrls)
     OR pg_has_role('pzd_verification_worker','pzd_app_runtime','MEMBER')
     OR pg_has_role('pzd_verification_worker','pzd_migration_owner','MEMBER')
     OR pg_has_role('pzd_app_runtime','pzd_verification_worker','MEMBER')
  THEN RAISE EXCEPTION 'VERIFICATION_WORKER_ROLE_REQUIRED'; END IF;
END
$guard$;

-- Replay reads immutable server-owned evidence. Publication may not mutate
-- the board, journal, ledger, writer, private supply or settlement.
GRANT SELECT ON public.command_admission_journal,public.series_fence_state,
  public.trusted_challenge_binding,public.accepted_move_ledger,
  public.authoritative_game_snapshot,public.tournament_series_writer,
  public.tournament_daily_claim,public.tournament_utc_daily_manifest,
  public.tournament_celestial_row_plan,public.tournament_f2c_settlement
  TO pzd_verification_worker;
GRANT SELECT, INSERT ON public.tournament_daily_series_completion,
  public.tournament_verified_subgame_score,public.tournament_daily_result_category,
  public.tournament_on_time_badge,public.tournament_f2b_trusted_provenance,
  public.tournament_rotatable_evidence_certificate TO pzd_verification_worker;
GRANT UPDATE(status,results_published) ON public.series_fence_state TO pzd_verification_worker;
GRANT UPDATE(status) ON public.tournament_daily_claim TO pzd_verification_worker;
GRANT SELECT,INSERT ON public.player_progression_live_recovery,
  public.league_score_projection_outbox TO pzd_verification_worker;

-- The current publication serializes on fence -> writer -> claim. PostgreSQL
-- SELECT FOR UPDATE needs UPDATE privilege on at least one writer column.
-- Do NOT grant that permission: this narrow owner function only takes the
-- canonical row lock, and cannot change a device or generation.
CREATE FUNCTION public.pzd_verification_lock_writer(series UUID)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog
AS $lock$
BEGIN
  PERFORM 1 FROM public.tournament_series_writer WHERE series_key=series::text FOR UPDATE;
  RETURN FOUND;
END
$lock$;
ALTER FUNCTION public.pzd_verification_lock_writer(UUID) OWNER TO pzd_migration_owner;
REVOKE ALL ON FUNCTION public.pzd_verification_lock_writer(UUID) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.pzd_verification_lock_writer(UUID) TO pzd_verification_worker;

-- Max-only personal-best projection is the existing authoritative upsert.
GRANT SELECT ON public.player_personal_best TO pzd_verification_worker;
GRANT INSERT(player_id,source,difficulty,rules_version,generator_version,score,
  achieved_at_ms,provenance,completion_id,series_id,subgame_ordinal)
  ON public.player_personal_best TO pzd_verification_worker;
GRANT UPDATE(score,achieved_at_ms,recorded_at,provenance,completion_id,series_id,subgame_ordinal)
  ON public.player_personal_best TO pzd_verification_worker;
-- Badge recovery only: never create or change practice completions.
GRANT SELECT ON public.player_practice_completion,public.badge_prestige_threshold TO pzd_verification_worker;
GRANT SELECT,INSERT ON public.player_badge_award TO pzd_verification_worker;
