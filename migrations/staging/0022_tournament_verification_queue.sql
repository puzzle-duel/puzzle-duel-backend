-- PZD-79: append-only staging migration candidate. LIVE APPLY REQUIRES OWNER APPROVAL.
-- The existing dedicated runner owns the transaction and checksum history.
DO $guard$
BEGIN
  IF current_database() <> 'pzd_staging' OR pg_is_in_recovery()
     OR current_setting('server_version_num')::int NOT BETWEEN 180000 AND 189999
     OR current_user <> 'pzd_migration_owner' THEN
    RAISE EXCEPTION 'VERIFICATION_STAGING_IDENTITY_REQUIRED';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_roles
    WHERE rolname='pzd_verification_worker'
      AND NOT rolcanlogin AND NOT rolsuper AND NOT rolcreatedb
      AND NOT rolcreaterole AND NOT rolinherit AND NOT rolreplication AND NOT rolbypassrls
  ) OR pg_has_role('pzd_verification_worker','pzd_migration_owner','MEMBER')
    OR pg_has_role('pzd_verification_worker','pzd_app_runtime','MEMBER')
    OR pg_has_role('pzd_app_runtime','pzd_verification_worker','MEMBER') THEN
    RAISE EXCEPTION 'VERIFICATION_WORKER_ROLE_REQUIRED';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.pzd_schema_migration
      WHERE migration_id='0017_rotatable_evidence_certificate'
        AND checksum='c3e89b85f20b77aa572c68158746acf4a3e3ee570c9465356a56bbc995bc1761'
        AND reversible=false)
      OR to_regclass('public.tournament_rotatable_evidence_certificate') IS NULL THEN
    RAISE EXCEPTION 'VERIFICATION_CERTIFICATE_SCHEMA_REQUIRED';
  END IF;
END
$guard$;

CREATE TABLE public.tournament_verification_job (
  series_id UUID PRIMARY KEY REFERENCES public.tournament_daily_claim(series_id),
  evidence_digest TEXT NOT NULL CHECK (evidence_digest ~ '^[0-9a-f]{64}$'),
  -- Admission is the trusted durable final receipt, not a client timestamp.
  final_admission_id TEXT NOT NULL CHECK (length(final_admission_id) BETWEEN 1 AND 128),
  state TEXT NOT NULL DEFAULT 'pending'
    CHECK (state IN ('pending','running','published','rejected','quarantined')),
  attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts BETWEEN 0 AND 3),
  enqueued_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  available_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  lease_id UUID,
  lease_until TIMESTAMPTZ,
  certificate_key_id TEXT,
  -- Durable trigger for idempotent badge reconciliation outside weekly locks.
  badge_projection_pending BOOLEAN NOT NULL DEFAULT FALSE,
  badge_projection_attempts INTEGER NOT NULL DEFAULT 0 CHECK (badge_projection_attempts BETWEEN 0 AND 3),
  badge_projection_available_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  finished_at TIMESTAMPTZ,
  failure_code TEXT CHECK (failure_code IN ('INVALID_TRANSCRIPT','RETRY_EXHAUSTED')),
  CHECK ((state = 'running') = (lease_id IS NOT NULL AND lease_until IS NOT NULL)),
  CHECK (state = 'running' OR (lease_id IS NULL AND lease_until IS NULL)),
  CHECK ((state = 'published') = (certificate_key_id IS NOT NULL)),
  CHECK (NOT badge_projection_pending OR state = 'published'),
  CHECK ((state IN ('published','rejected','quarantined')) = (finished_at IS NOT NULL)),
  CHECK ((state = 'rejected') = (failure_code IS NOT DISTINCT FROM 'INVALID_TRANSCRIPT')),
  CHECK ((state = 'quarantined') = (failure_code IS NOT DISTINCT FROM 'RETRY_EXHAUSTED')),
  FOREIGN KEY (series_id, certificate_key_id)
    REFERENCES public.tournament_rotatable_evidence_certificate(series_id,key_id)
);
CREATE INDEX tournament_verification_job_ready
  ON public.tournament_verification_job(available_at,enqueued_at,series_id)
  WHERE state = 'pending';
CREATE INDEX tournament_verification_job_expired
  ON public.tournament_verification_job(lease_until,series_id)
  WHERE state = 'running';
CREATE INDEX tournament_verification_job_badge_ready
  ON public.tournament_verification_job(badge_projection_available_at,series_id)
  WHERE state='published' AND badge_projection_pending AND badge_projection_attempts<3;
CREATE INDEX tournament_verification_job_open_age
  ON public.tournament_verification_job(enqueued_at,series_id) WHERE state IN ('pending','running');

-- Protect identity even from accidental worker/operator UPDATE. The owner is
-- outside the runtime trust boundary and must not disable these triggers.
CREATE FUNCTION public.pzd_verification_job_guard()
RETURNS trigger LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog
AS $guard$
BEGIN
  IF TG_OP <> 'UPDATE' THEN
    RAISE EXCEPTION 'VERIFICATION_JOB_IMMUTABLE';
  END IF;
  IF (NEW.series_id,NEW.evidence_digest,NEW.final_admission_id,NEW.enqueued_at)
       IS DISTINCT FROM
     (OLD.series_id,OLD.evidence_digest,OLD.final_admission_id,OLD.enqueued_at)
     OR NEW.attempts < OLD.attempts
     OR NEW.badge_projection_attempts < OLD.badge_projection_attempts
     OR OLD.state IN ('rejected','quarantined')
     OR (OLD.state='published' AND
       (NEW.state,NEW.attempts,NEW.available_at,NEW.lease_id,NEW.lease_until,
        NEW.certificate_key_id,NEW.finished_at,NEW.failure_code)
       IS DISTINCT FROM
       (OLD.state,OLD.attempts,OLD.available_at,OLD.lease_id,OLD.lease_until,
        OLD.certificate_key_id,OLD.finished_at,OLD.failure_code))
     OR (OLD.state='published' AND NOT OLD.badge_projection_pending AND NEW.badge_projection_pending)
     OR (OLD.state='pending' AND NEW.state NOT IN ('pending','running')) THEN
    RAISE EXCEPTION 'VERIFICATION_JOB_IMMUTABLE';
  END IF;
  RETURN NEW;
END
$guard$;
CREATE TRIGGER trg_pzd_verification_job_guard
BEFORE UPDATE OR DELETE ON public.tournament_verification_job
FOR EACH ROW EXECUTE FUNCTION public.pzd_verification_job_guard();
CREATE TRIGGER trg_pzd_verification_job_no_truncate
BEFORE TRUNCATE ON public.tournament_verification_job
FOR EACH STATEMENT EXECUTE FUNCTION public.pzd_verification_job_guard();
ALTER TABLE public.tournament_verification_job OWNER TO pzd_migration_owner;
ALTER FUNCTION public.pzd_verification_job_guard() OWNER TO pzd_migration_owner;
REVOKE ALL ON public.tournament_verification_job FROM PUBLIC,pzd_app_runtime,
  pzd_verification_worker,pzd_settlement_worker,pzd_leaderboard_reader,pzd_audit_admin;
REVOKE ALL ON FUNCTION public.pzd_verification_job_guard() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.pzd_verification_job_guard() TO pzd_verification_worker;
-- HTTP ingress can insert immutable identity ONLY; defaults establish pending.
-- No ability to forge lease, result, certificate pointer or badge completion.
GRANT SELECT ON public.tournament_verification_job TO pzd_app_runtime,pzd_settlement_worker,pzd_verification_worker;
GRANT INSERT(series_id,evidence_digest,final_admission_id)
  ON public.tournament_verification_job TO pzd_app_runtime;
GRANT UPDATE(state,attempts,available_at,lease_id,lease_until,certificate_key_id,
  badge_projection_pending,badge_projection_attempts,badge_projection_available_at,
  finished_at,failure_code) ON public.tournament_verification_job TO pzd_verification_worker;
