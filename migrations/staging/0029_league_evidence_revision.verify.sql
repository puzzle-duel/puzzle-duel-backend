BEGIN READ ONLY;
DO $verify$
BEGIN
  IF current_database() <> 'pzd_staging' OR current_user <> 'pzd_migration_owner' OR pg_is_in_recovery()
     OR current_setting('server_version_num')::int NOT BETWEEN 180000 AND 189999
     OR NOT EXISTS(SELECT 1 FROM pg_constraint c WHERE c.conrelid='public.league_evidence_revision'::regclass
        AND c.contype='p' AND c.convalidated AND pg_get_constraintdef(c.oid)='PRIMARY KEY (week_start, player_id)')
     OR NOT EXISTS(SELECT 1 FROM pg_attribute WHERE attrelid='public.league_evidence_revision'::regclass
        AND attname='revision' AND atttypid='uuid'::regtype AND attnotnull AND NOT attisdropped)
     OR (SELECT count(*) FROM pg_trigger t JOIN pg_proc p ON p.oid=t.tgfoid
          WHERE t.tgrelid='public.league_verified_score_projection'::regclass AND NOT t.tgisinternal
            AND t.tgenabled IN('O','A') AND p.proowner='pzd_migration_owner'::regrole
            AND 'search_path=pg_catalog'=ANY(p.proconfig)
            AND ((t.tgname='trg_pzd_league_evidence_revision' AND t.tgtype=29 AND p.prosecdef
                  AND p.oid='public.pzd_league_evidence_revision_touch()'::regprocedure)
              OR (t.tgname='trg_pzd_league_evidence_no_truncate' AND t.tgtype=34 AND NOT p.prosecdef
                  AND p.oid='public.pzd_league_evidence_revision_no_truncate()'::regprocedure)))<>2
     OR NOT has_table_privilege('pzd_app_runtime','public.league_evidence_revision','SELECT')
     OR has_any_column_privilege('pzd_app_runtime','public.league_evidence_revision','INSERT,UPDATE')
     OR has_table_privilege('pzd_app_runtime','public.league_evidence_revision','DELETE,TRUNCATE')
     OR EXISTS(SELECT 1 FROM public.league_verified_score_projection p
       LEFT JOIN public.league_evidence_revision r USING(week_start,player_id)
       WHERE r.revision IS NULL)
  THEN RAISE EXCEPTION 'VERIFY_FAIL: league evidence revision'; END IF;
END
$verify$;
SELECT 'PASS';
ROLLBACK;
