BEGIN READ ONLY;
DO $verify$
DECLARE relation text;
BEGIN
  IF current_database() <> 'pzd_staging' OR current_user <> 'pzd_migration_owner'
     OR current_setting('server_version_num')::int NOT BETWEEN 180000 AND 189999
     OR pg_has_role('pzd_verification_worker','pzd_app_runtime','MEMBER')
     OR pg_has_role('pzd_verification_worker','pzd_migration_owner','MEMBER')
     OR pg_has_role('pzd_app_runtime','pzd_verification_worker','MEMBER')
     OR NOT EXISTS(SELECT 1 FROM pg_proc p WHERE
       p.oid=to_regprocedure('public.pzd_verification_lock_writer(uuid)')
       AND p.prosecdef AND p.proowner='pzd_migration_owner'::regrole
       AND 'search_path=pg_catalog'=ANY(p.proconfig)
       AND NOT EXISTS(SELECT 1 FROM aclexplode(p.proacl) a WHERE a.grantee=0))
     OR NOT has_function_privilege('pzd_verification_worker','public.pzd_verification_lock_writer(uuid)','EXECUTE')
     OR has_function_privilege('pzd_app_runtime','public.pzd_verification_lock_writer(uuid)','EXECUTE')
  THEN RAISE EXCEPTION 'VERIFY_FAIL: worker authority'; END IF;
  FOREACH relation IN ARRAY ARRAY['command_admission_journal','trusted_challenge_binding',
    'accepted_move_ledger','authoritative_game_snapshot','tournament_series_writer',
    'tournament_utc_daily_manifest','tournament_celestial_row_plan','tournament_f2c_settlement',
    'player_practice_completion','badge_prestige_threshold'] LOOP
    IF NOT has_table_privilege('pzd_verification_worker','public.'||relation,'SELECT')
       OR has_table_privilege('pzd_verification_worker','public.'||relation,
         'INSERT,UPDATE,DELETE,TRUNCATE,TRIGGER,REFERENCES')
       OR has_any_column_privilege('pzd_verification_worker','public.'||relation,'INSERT,UPDATE')
    THEN RAISE EXCEPTION 'VERIFY_FAIL: worker evidence read only'; END IF;
  END LOOP;
  FOREACH relation IN ARRAY ARRAY['tournament_daily_series_completion','tournament_verified_subgame_score',
    'tournament_daily_result_category','tournament_on_time_badge','tournament_f2b_trusted_provenance',
    'tournament_rotatable_evidence_certificate','player_progression_live_recovery',
    'league_score_projection_outbox','player_badge_award'] LOOP
    IF NOT has_table_privilege('pzd_verification_worker','public.'||relation,'SELECT')
       OR NOT has_table_privilege('pzd_verification_worker','public.'||relation,'INSERT')
       OR has_table_privilege('pzd_verification_worker','public.'||relation,'UPDATE,DELETE,TRUNCATE,TRIGGER,REFERENCES')
       OR has_any_column_privilege('pzd_verification_worker','public.'||relation,'UPDATE')
    THEN RAISE EXCEPTION 'VERIFY_FAIL: worker append only'; END IF;
  END LOOP;
  FOREACH relation IN ARRAY ARRAY['series_fence_state','tournament_daily_claim','player_personal_best'] LOOP
    IF NOT has_table_privilege('pzd_verification_worker','public.'||relation,'SELECT')
       OR has_table_privilege('pzd_verification_worker','public.'||relation,'INSERT,UPDATE,DELETE,TRUNCATE,TRIGGER,REFERENCES')
    THEN RAISE EXCEPTION 'VERIFY_FAIL: worker column rights'; END IF;
    IF EXISTS(SELECT 1 FROM pg_attribute a
       WHERE a.attrelid=to_regclass('public.'||relation) AND a.attnum>0 AND NOT a.attisdropped
       AND has_column_privilege('pzd_verification_worker','public.'||relation,a.attname,'UPDATE')
        IS DISTINCT FROM (CASE relation WHEN 'series_fence_state' THEN a.attname IN ('status','results_published')
          WHEN 'tournament_daily_claim' THEN a.attname='status'
          ELSE a.attname IN ('score','achieved_at_ms','recorded_at','provenance','completion_id','series_id','subgame_ordinal') END))
    THEN RAISE EXCEPTION 'VERIFY_FAIL: worker update column rights'; END IF;
    IF EXISTS(SELECT 1 FROM pg_attribute a
       WHERE a.attrelid=to_regclass('public.'||relation) AND a.attnum>0 AND NOT a.attisdropped
       AND has_column_privilege('pzd_verification_worker','public.'||relation,a.attname,'INSERT')
        IS DISTINCT FROM (relation='player_personal_best' AND a.attname IN ('player_id','source','difficulty',
          'rules_version','generator_version','score','achieved_at_ms','provenance','completion_id','series_id','subgame_ordinal')))
    THEN RAISE EXCEPTION 'VERIFY_FAIL: worker insert column rights'; END IF;
  END LOOP;
END
$verify$;
SELECT 'PASS';
ROLLBACK;
