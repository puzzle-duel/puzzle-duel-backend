-- PZD-79 immutable per-claim verification protocol. This is not a
-- client-selectable feature flag. Existing and old-binary inserts default
-- to legacy_sync; the new guarded staging API must explicitly pin deferred_v1.
DO $guard$
BEGIN
  IF current_database() <> 'pzd_staging' OR pg_is_in_recovery()
    OR current_setting('server_version_num')::int NOT BETWEEN 180000 AND 189999
    OR current_user <> 'pzd_migration_owner'
    OR to_regclass('public.tournament_verification_job') IS NULL
    OR EXISTS(SELECT 1 FROM public.tournament_verification_job)
  THEN RAISE EXCEPTION 'VERIFICATION_PROTOCOL_STAGING_REQUIRED'; END IF;
END
$guard$;

ALTER TABLE public.tournament_daily_claim
  ADD COLUMN verification_protocol TEXT NOT NULL DEFAULT 'legacy_sync'
  CHECK (verification_protocol IN ('legacy_sync','deferred_v1'));

CREATE FUNCTION public.pzd_verification_protocol_immutable()
RETURNS trigger LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog
AS $guard$
BEGIN
  IF NEW.verification_protocol IS DISTINCT FROM OLD.verification_protocol
  THEN RAISE EXCEPTION 'VERIFICATION_PROTOCOL_IMMUTABLE'; END IF;
  RETURN NEW;
END
$guard$;

CREATE TRIGGER trg_pzd_verification_protocol_immutable
BEFORE UPDATE OF verification_protocol ON public.tournament_daily_claim
FOR EACH ROW EXECUTE FUNCTION public.pzd_verification_protocol_immutable();

-- A missing queue is not a license to replay a deferred result. Conversely,
-- legacy claims may never be reclassified or enqueue new verification jobs.
CREATE FUNCTION public.pzd_verification_job_requires_protocol()
RETURNS trigger LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog
AS $guard$
BEGIN
  IF NOT EXISTS(SELECT 1 FROM public.tournament_daily_claim c
      WHERE c.series_id=NEW.series_id AND c.verification_protocol='deferred_v1')
  THEN RAISE EXCEPTION 'VERIFICATION_PROTOCOL_REQUIRED'; END IF;
  RETURN NEW;
END
$guard$;

CREATE TRIGGER trg_pzd_verification_job_requires_protocol
BEFORE INSERT ON public.tournament_verification_job
FOR EACH ROW EXECUTE FUNCTION public.pzd_verification_job_requires_protocol();

ALTER FUNCTION public.pzd_verification_protocol_immutable() OWNER TO pzd_migration_owner;
ALTER FUNCTION public.pzd_verification_job_requires_protocol() OWNER TO pzd_migration_owner;
REVOKE ALL ON FUNCTION public.pzd_verification_protocol_immutable() FROM PUBLIC;
REVOKE ALL ON FUNCTION public.pzd_verification_job_requires_protocol() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.pzd_verification_protocol_immutable() TO pzd_app_runtime;
GRANT EXECUTE ON FUNCTION public.pzd_verification_job_requires_protocol() TO pzd_app_runtime;
