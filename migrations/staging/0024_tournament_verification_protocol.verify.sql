BEGIN READ ONLY;
DO $verify$
BEGIN
  IF current_database() <> 'pzd_staging' OR current_user <> 'pzd_migration_owner'
     OR current_setting('server_version_num')::int NOT BETWEEN 180000 AND 189999
     OR NOT EXISTS(SELECT 1 FROM pg_attribute a JOIN pg_attrdef d
       ON d.adrelid=a.attrelid AND d.adnum=a.attnum
       WHERE a.attrelid='public.tournament_daily_claim'::regclass
         AND a.attname='verification_protocol' AND a.attnotnull
         AND a.atttypid='text'::regtype AND NOT a.attisdropped
         AND pg_get_expr(d.adbin,d.adrelid)='''legacy_sync''::text')
     OR NOT EXISTS(SELECT 1 FROM pg_constraint
       WHERE conrelid='public.tournament_daily_claim'::regclass AND contype='c'
         AND convalidated AND pg_get_constraintdef(oid) LIKE '%verification_protocol%legacy_sync%deferred_v1%')
     OR (SELECT count(*) FROM pg_trigger t JOIN pg_proc p ON t.tgfoid=p.oid
       WHERE NOT t.tgisinternal AND t.tgenabled IN('O','A') AND NOT p.prosecdef
         AND p.proowner='pzd_migration_owner'::regrole AND 'search_path=pg_catalog'=ANY(p.proconfig)
         AND ((t.tgrelid='public.tournament_daily_claim'::regclass
           AND t.tgname='trg_pzd_verification_protocol_immutable' AND t.tgtype=19
           AND p.oid='public.pzd_verification_protocol_immutable()'::regprocedure)
          OR (t.tgrelid='public.tournament_verification_job'::regclass
           AND t.tgname='trg_pzd_verification_job_requires_protocol' AND t.tgtype=7
           AND p.oid='public.pzd_verification_job_requires_protocol()'::regprocedure)))<>2
     OR EXISTS(SELECT 1 FROM public.tournament_verification_job j
        JOIN public.tournament_daily_claim c ON c.series_id=j.series_id
        WHERE c.verification_protocol<>'deferred_v1')
  THEN RAISE EXCEPTION 'VERIFY_FAIL: immutable verification protocol'; END IF;
END
$verify$;
SELECT 'PASS';
ROLLBACK;
