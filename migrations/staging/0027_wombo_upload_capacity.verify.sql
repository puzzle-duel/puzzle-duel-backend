BEGIN READ ONLY;
DO $verify$
BEGIN
  IF current_database()<>'pzd_staging' OR current_user<>'pzd_migration_owner' OR pg_is_in_recovery()
    OR current_setting('server_version_num')::int NOT BETWEEN 180000 AND 189999
    OR (SELECT count(*) FROM public.wombo_queue_capacity_shard)<>64
    OR EXISTS(
      SELECT 1 FROM public.wombo_queue_capacity_shard b
      LEFT JOIN (SELECT public.pzd_wombo_capacity_bucket(player_id) bucket,count(*) n
        FROM public.wombo_proof_upload WHERE NOT sealed AND expired_at IS NULL GROUP BY 1) u USING(bucket)
      LEFT JOIN (SELECT public.pzd_wombo_capacity_bucket(player_id) bucket,count(*) n
        FROM public.wombo_verification_job WHERE state IN('pending','running') GROUP BY 1) j USING(bucket)
      WHERE b.open_uploads<>coalesce(u.n,0) OR b.pending_jobs<>coalesce(j.n,0))
    OR (SELECT count(*) FROM pg_index i JOIN pg_class c ON c.oid=i.indexrelid
      WHERE i.indrelid='public.wombo_proof_upload'::regclass AND i.indisvalid AND i.indisready
      AND ((c.relname='wombo_proof_upload_one_open' AND i.indisunique AND pg_get_expr(i.indpred,i.indrelid) LIKE '%expired_at IS NULL%')
      OR (c.relname='wombo_partial_expiry_idx' AND pg_get_expr(i.indpred,i.indrelid) LIKE '%expired_at IS NULL%')
      OR (c.relname='wombo_partial_cleanup_idx' AND pg_get_expr(i.indpred,i.indrelid) LIKE '%expired_at IS NOT NULL%')))<>3
    OR (SELECT count(*) FROM pg_trigger t JOIN pg_proc p ON p.oid=t.tgfoid
      WHERE t.tgenabled IN('O','A') AND NOT t.tgisinternal
      AND p.proowner='pzd_migration_owner'::regrole AND 'search_path=pg_catalog'=ANY(p.proconfig)
      AND ((t.tgname='trg_wombo_upload_lifecycle' AND t.tgrelid='public.wombo_proof_upload'::regclass
        AND p.oid='public.pzd_wombo_upload_lifecycle()'::regprocedure AND NOT p.prosecdef)
      OR (t.tgname='trg_wombo_upload_count' AND t.tgrelid='public.wombo_proof_upload'::regclass
        AND p.oid='public.pzd_wombo_upload_count()'::regprocedure AND p.prosecdef)
      OR (t.tgname='trg_wombo_job_count' AND t.tgrelid='public.wombo_verification_job'::regclass
        AND p.oid='public.pzd_wombo_job_count()'::regprocedure AND p.prosecdef)))<>3
    OR (SELECT count(*) FROM pg_proc p WHERE p.oid IN(
      'public.pzd_wombo_admit_capacity(text,text,integer,integer)'::regprocedure,
      'public.pzd_wombo_expire_partial_slice()'::regprocedure) AND p.prosecdef
      AND p.proowner='pzd_migration_owner'::regrole AND 'search_path=pg_catalog'=ANY(p.proconfig)
      AND NOT EXISTS(SELECT 1 FROM aclexplode(coalesce(p.proacl,acldefault('f',p.proowner))) a WHERE a.grantee=0 AND a.privilege_type='EXECUTE'))<>2
    OR NOT has_function_privilege('pzd_app_runtime','public.pzd_wombo_admit_capacity(text,text,integer,integer)','EXECUTE')
    OR has_function_privilege('pzd_verification_worker','public.pzd_wombo_admit_capacity(text,text,integer,integer)','EXECUTE')
    OR NOT has_function_privilege('pzd_verification_worker','public.pzd_wombo_expire_partial_slice()','EXECUTE')
    OR has_function_privilege('pzd_app_runtime','public.pzd_wombo_expire_partial_slice()','EXECUTE')
    OR NOT has_table_privilege('pzd_verification_worker','public.wombo_queue_capacity_shard','SELECT')
    OR has_table_privilege('pzd_app_runtime','public.wombo_queue_capacity_shard','SELECT,INSERT,UPDATE,DELETE,TRUNCATE')
    OR has_table_privilege('pzd_verification_worker','public.wombo_queue_capacity_shard','INSERT,UPDATE,DELETE,TRUNCATE')
    OR has_table_privilege('pzd_app_runtime','public.wombo_proof_upload','DELETE,TRUNCATE')
    OR has_table_privilege('pzd_verification_worker','public.wombo_proof_upload','DELETE,TRUNCATE')
    OR has_table_privilege('pzd_app_runtime','public.wombo_proof_chunk','DELETE,TRUNCATE')
    OR has_table_privilege('pzd_verification_worker','public.wombo_proof_chunk','DELETE,TRUNCATE')
  THEN RAISE EXCEPTION 'VERIFY_FAIL: Wombo bounded admission or expiry schema'; END IF;
END
$verify$;
SELECT 'PASS';
ROLLBACK;
