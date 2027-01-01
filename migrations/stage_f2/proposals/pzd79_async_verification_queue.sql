-- PZD-79 design candidate, NOT a registered migration.
-- Requires the canonical claim and rotatable certificate schema (0017).
-- No runtime grants or deployment authorization are implied.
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
-- The future registered migration must install narrow grants and enforce immutable
-- admission binding, canonical lock order, retention and settlement barriers.
