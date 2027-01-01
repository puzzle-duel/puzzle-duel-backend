BEGIN READ ONLY;
DO $verify$
BEGIN
  IF current_database()<>'pzd_staging' OR current_user<>'pzd_migration_owner'
    OR current_setting('server_version_num')::int NOT BETWEEN 180000 AND 189999
    OR (SELECT count(*) FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
      WHERE n.nspname='public' AND c.relname IN('wombo_proof_upload','wombo_proof_chunk','wombo_verification_job')
        AND c.relowner='pzd_migration_owner'::regrole AND c.relkind='r')<>3
    OR (SELECT count(*) FROM pg_index x JOIN pg_class c ON c.oid=x.indexrelid JOIN pg_namespace n ON n.oid=c.relnamespace
      WHERE n.nspname='public' AND x.indisready AND x.indisvalid AND x.indisunique
      AND ((c.relname IN('wombo_proof_upload_one_open','wombo_proof_upload_player_proof')
         AND x.indrelid='public.wombo_proof_upload'::regclass)
      OR (c.relname='wombo_completion_refill_player_payload_uq' AND x.indrelid='public.wombo_completion'::regclass)))<>3
    OR (SELECT count(*) FROM pg_index x JOIN pg_class c ON c.oid=x.indexrelid JOIN pg_namespace n ON n.oid=c.relnamespace
      WHERE n.nspname='public' AND x.indrelid='public.wombo_verification_job'::regclass
      AND x.indisready AND x.indisvalid AND c.relname IN('wombo_verification_ready','wombo_verification_expired',
       'wombo_verification_open_age','wombo_verification_owner_open'))<>4
    OR NOT EXISTS(SELECT 1 FROM pg_trigger t JOIN pg_proc p ON p.oid=t.tgfoid
      WHERE t.tgrelid='public.wombo_proof_chunk'::regclass AND t.tgname='trg_pzd_wombo_accept_chunk'
      AND NOT t.tgisinternal AND t.tgenabled IN('O','A') AND t.tgtype=5
      AND p.oid='public.pzd_wombo_accept_chunk()'::regprocedure AND p.prosecdef
      AND p.proowner='pzd_migration_owner'::regrole AND 'search_path=pg_catalog'=ANY(p.proconfig))
    OR NOT EXISTS(SELECT 1 FROM pg_trigger t JOIN pg_proc p ON p.oid=t.tgfoid
      WHERE t.tgrelid='public.wombo_verification_job'::regclass AND t.tgname='trg_pzd_wombo_job_guard'
      AND NOT t.tgisinternal AND t.tgenabled IN('O','A') AND t.tgtype=27
      AND p.oid='public.pzd_wombo_job_guard()'::regprocedure AND NOT p.prosecdef
      AND p.proowner='pzd_migration_owner'::regrole AND 'search_path=pg_catalog'=ANY(p.proconfig))
    OR NOT has_column_privilege('pzd_app_runtime','public.wombo_proof_upload','completion_id','INSERT')
    OR has_column_privilege('pzd_app_runtime','public.wombo_proof_upload','sealed','INSERT')
    OR has_any_column_privilege('pzd_app_runtime','public.wombo_proof_upload','UPDATE')
    OR NOT has_table_privilege('pzd_app_runtime','public.wombo_proof_chunk','INSERT')
    OR has_any_column_privilege('pzd_app_runtime','public.wombo_proof_chunk','UPDATE')
    OR has_any_column_privilege('pzd_app_runtime','public.wombo_verification_job','INSERT,UPDATE')
    OR NOT has_column_privilege('pzd_verification_worker','public.wombo_verification_job','state','UPDATE')
    OR has_column_privilege('pzd_verification_worker','public.wombo_verification_job','final_digest','UPDATE')
    OR has_any_column_privilege('pzd_verification_worker','public.wombo_proof_chunk','INSERT,UPDATE')
    OR has_any_column_privilege('pzd_verification_worker','public.wombo_proof_upload','INSERT,UPDATE')
    OR has_table_privilege('pzd_app_runtime','public.wombo_proof_upload','DELETE,TRUNCATE')
    OR has_table_privilege('pzd_app_runtime','public.wombo_proof_chunk','DELETE,TRUNCATE')
    OR has_table_privilege('pzd_app_runtime','public.wombo_verification_job','DELETE,TRUNCATE')
    OR has_table_privilege('pzd_verification_worker','public.wombo_proof_chunk','DELETE,TRUNCATE')
    OR has_table_privilege('pzd_verification_worker','public.wombo_verification_job','DELETE,TRUNCATE')
    OR (SELECT count(*) FROM pg_attribute WHERE NOT attisdropped AND attnotnull AND atttypid='bigint'::regtype
      AND ((attrelid='public.wombo_completion'::regclass AND attname IN('score','bonus_moves'))
      OR (attrelid='public.player_progression_award'::regclass AND attname='xp_delta')))<>3
    OR NOT EXISTS(SELECT 1 FROM pg_constraint WHERE conrelid='public.player_progression_award'::regclass
      AND conname='player_progression_award_source_xp_check' AND convalidated
      AND pg_get_constraintdef(oid) LIKE '%wombo_completion%900719925474%100000%')
  THEN RAISE EXCEPTION 'VERIFY_FAIL: Wombo durable proof schema or privileges'; END IF;
END
$verify$;
SELECT 'PASS';
ROLLBACK;
