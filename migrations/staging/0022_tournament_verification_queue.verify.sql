BEGIN READ ONLY;
DO $verify$
DECLARE
  queue regclass := to_regclass('public.tournament_verification_job');
  column_name text;
BEGIN
  IF current_database() <> 'pzd_staging'
     OR current_setting('server_version_num')::int NOT BETWEEN 180000 AND 189999
     OR current_user <> 'pzd_migration_owner' OR queue IS NULL THEN
    RAISE EXCEPTION 'VERIFY_FAIL: verification schema identity';
  END IF;
  IF (SELECT relowner FROM pg_class WHERE oid=queue) <> 'pzd_migration_owner'::regrole
     OR NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname='pzd_verification_worker'
          AND NOT rolcanlogin AND NOT rolsuper AND NOT rolcreatedb AND NOT rolcreaterole
          AND NOT rolinherit AND NOT rolreplication AND NOT rolbypassrls)
     OR pg_has_role('pzd_verification_worker','pzd_app_runtime','MEMBER')
     OR pg_has_role('pzd_app_runtime','pzd_verification_worker','MEMBER')
     OR pg_has_role('pzd_verification_worker','pzd_migration_owner','MEMBER')
     OR EXISTS(SELECT 1 FROM pg_class c CROSS JOIN LATERAL aclexplode(c.relacl) a
         WHERE c.oid=queue AND a.grantee=0)
     OR EXISTS(SELECT 1 FROM pg_attribute c CROSS JOIN LATERAL aclexplode(c.attacl) a
         WHERE c.attrelid=queue AND a.grantee=0) THEN
    RAISE EXCEPTION 'VERIFY_FAIL: verification role ownership';
  END IF;
  IF NOT has_table_privilege('pzd_app_runtime',queue,'SELECT')
     OR NOT has_table_privilege('pzd_settlement_worker',queue,'SELECT')
     OR NOT has_table_privilege('pzd_verification_worker',queue,'SELECT')
     OR has_table_privilege('pzd_app_runtime',queue,'INSERT,UPDATE,DELETE,TRUNCATE,TRIGGER,REFERENCES')
     OR has_table_privilege('pzd_verification_worker',queue,'INSERT,UPDATE,DELETE,TRUNCATE,TRIGGER,REFERENCES')
     OR has_table_privilege('pzd_settlement_worker',queue,'INSERT,UPDATE,DELETE,TRUNCATE,TRIGGER,REFERENCES')
     OR has_any_column_privilege('pzd_app_runtime',queue,'UPDATE')
     OR has_any_column_privilege('pzd_verification_worker',queue,'INSERT')
     OR has_any_column_privilege('pzd_settlement_worker',queue,'INSERT,UPDATE')
     OR has_table_privilege('pzd_leaderboard_reader',queue,'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
     OR has_table_privilege('pzd_audit_admin',queue,'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
  THEN RAISE EXCEPTION 'VERIFY_FAIL: verification role privileges'; END IF;
  FOR column_name IN SELECT attname FROM pg_attribute
     WHERE attrelid=queue AND attnum>0 AND NOT attisdropped LOOP
    IF has_column_privilege('pzd_app_runtime',queue,column_name,'INSERT')
      IS DISTINCT FROM (column_name IN ('series_id','evidence_digest','final_admission_id'))
      OR has_column_privilege('pzd_verification_worker',queue,column_name,'UPDATE')
      IS DISTINCT FROM (column_name IN ('state','attempts','available_at','lease_id','lease_until',
       'certificate_key_id','badge_projection_pending','badge_projection_attempts',
       'badge_projection_available_at','finished_at','failure_code')) THEN
       RAISE EXCEPTION 'VERIFY_FAIL: verification column privileges';
    END IF;
  END LOOP;
  IF (SELECT count(*) FROM pg_trigger t JOIN pg_proc p ON p.oid=t.tgfoid
       WHERE t.tgrelid=queue AND NOT t.tgisinternal AND t.tgenabled IN ('O','A')
       AND ((t.tgname='trg_pzd_verification_job_guard' AND t.tgtype=27)
         OR (t.tgname='trg_pzd_verification_job_no_truncate' AND t.tgtype=34))
       AND p.oid='public.pzd_verification_job_guard()'::regprocedure
       AND p.proowner='pzd_migration_owner'::regrole AND NOT p.prosecdef
       AND 'search_path=pg_catalog'=ANY(p.proconfig)) <> 2
     OR (SELECT count(*) FROM pg_index i JOIN pg_class ix ON ix.oid=i.indexrelid
       WHERE i.indrelid=queue AND i.indisvalid AND i.indisready AND i.indpred IS NOT NULL
         AND ix.relname IN ('tournament_verification_job_ready','tournament_verification_job_expired',
         'tournament_verification_job_badge_ready','tournament_verification_job_open_age')) <> 4
     OR (SELECT count(*) FROM pg_constraint WHERE conrelid=queue AND contype='f' AND convalidated
         AND confrelid IN ('public.tournament_daily_claim'::regclass,'public.tournament_rotatable_evidence_certificate'::regclass)) <> 2
  THEN RAISE EXCEPTION 'VERIFY_FAIL: verification schema constraints'; END IF;
END
$verify$;
SELECT 'PASS';
ROLLBACK;
