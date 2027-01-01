-- PZD-79: admin-only staging role preparation (NOT a migration runner action).
-- Run only with explicit owner approval; no login/password/membership provisioned here.
BEGIN;
DO $guard$
BEGIN
  IF current_database() <> 'pzd_staging' OR pg_is_in_recovery()
     OR current_setting('server_version_num')::int NOT BETWEEN 180000 AND 189999
     OR NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname=current_user AND rolsuper) THEN
    RAISE EXCEPTION 'VERIFICATION_STAGING_ADMIN_REQUIRED';
  END IF;
  IF NOT EXISTS(SELECT 1 FROM pg_roles WHERE rolname='pzd_verification_worker') THEN
    CREATE ROLE pzd_verification_worker NOLOGIN NOSUPERUSER NOCREATEDB
      NOCREATEROLE NOINHERIT NOREPLICATION NOBYPASSRLS;
  END IF;
  IF NOT EXISTS(SELECT 1 FROM pg_roles WHERE rolname='pzd_verification_worker'
    AND NOT rolcanlogin AND NOT rolsuper AND NOT rolcreatedb AND NOT rolcreaterole
    AND NOT rolinherit AND NOT rolreplication AND NOT rolbypassrls)
    OR pg_has_role('pzd_verification_worker','pzd_migration_owner','MEMBER')
    OR pg_has_role('pzd_verification_worker','pzd_app_runtime','MEMBER')
    OR pg_has_role('pzd_app_runtime','pzd_verification_worker','MEMBER') THEN
     RAISE EXCEPTION 'VERIFICATION_WORKER_ROLE_CONFLICT';
  END IF;
END
$guard$;
GRANT CONNECT ON DATABASE pzd_staging TO pzd_verification_worker;
GRANT USAGE ON SCHEMA public TO pzd_verification_worker;
COMMIT;
