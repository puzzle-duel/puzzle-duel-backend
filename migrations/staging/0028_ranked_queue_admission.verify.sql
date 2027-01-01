BEGIN READ ONLY;
DO $verify$
BEGIN
  IF current_database() <> 'pzd_staging' OR current_user<>'pzd_migration_owner' OR pg_is_in_recovery()
    OR current_setting('server_version_num')::int NOT BETWEEN 180000 AND 189999
    OR (SELECT count(*) FROM public.ranked_queue_capacity_shard)<>64
    OR EXISTS(SELECT 1 FROM public.ranked_queue_capacity_shard b
      LEFT JOIN (SELECT public.pzd_ranked_capacity_bucket(series_id) bucket,count(*) n
        FROM public.tournament_verification_job WHERE state IN('pending','running') GROUP BY 1) j USING(bucket)
      WHERE b.pending_jobs<>coalesce(j.n,0))
    OR NOT EXISTS(SELECT 1 FROM pg_trigger t JOIN pg_proc p ON p.oid=t.tgfoid
      WHERE t.tgname='trg_ranked_job_count' AND t.tgrelid='public.tournament_verification_job'::regclass
      AND t.tgenabled IN('O','A') AND NOT t.tgisinternal AND t.tgtype=21
      AND p.oid='public.pzd_ranked_job_count()'::regprocedure AND p.prosecdef
      AND p.proowner='pzd_migration_owner'::regrole AND 'search_path=pg_catalog'=ANY(p.proconfig))
    OR NOT EXISTS(SELECT 1 FROM pg_proc p WHERE p.oid='public.pzd_ranked_queue_has_capacity(integer,integer)'::regprocedure
      AND NOT p.prosecdef AND p.provolatile='s' AND p.proowner='pzd_migration_owner'::regrole
      AND 'search_path=pg_catalog'=ANY(p.proconfig)
      AND NOT EXISTS(SELECT 1 FROM aclexplode(coalesce(p.proacl,acldefault('f',p.proowner))) a WHERE a.grantee=0 AND a.privilege_type='EXECUTE'))
    OR NOT has_table_privilege('pzd_app_runtime','public.ranked_queue_capacity_shard','SELECT')
    OR NOT has_table_privilege('pzd_verification_worker','public.ranked_queue_capacity_shard','SELECT')
    OR has_table_privilege('pzd_app_runtime','public.ranked_queue_capacity_shard','INSERT,UPDATE,DELETE,TRUNCATE')
    OR has_table_privilege('pzd_verification_worker','public.ranked_queue_capacity_shard','INSERT,UPDATE,DELETE,TRUNCATE')
    OR NOT has_function_privilege('pzd_app_runtime','public.pzd_ranked_queue_has_capacity(integer,integer)','EXECUTE')
    OR NOT has_function_privilege('pzd_verification_worker','public.pzd_ranked_queue_has_capacity(integer,integer)','EXECUTE')
    OR NOT EXISTS(SELECT 1 FROM pg_index WHERE indexrelid='public.tournament_verification_job_open_age'::regclass AND indisvalid AND indisready)
  THEN RAISE EXCEPTION 'VERIFY_FAIL: ranked queue admission counters or privileges'; END IF;
END
$verify$;
SELECT 'PASS';
ROLLBACK;
