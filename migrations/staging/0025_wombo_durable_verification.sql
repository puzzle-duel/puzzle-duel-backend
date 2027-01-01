-- PZD-79: versioned Wombo v6 bounded proof inbox and separate leased work.
-- Review candidate only. LIVE APPLY REQUIRES OWNER APPROVAL.
DO $guard$
BEGIN
  IF current_database() <> 'pzd_staging' OR pg_is_in_recovery()
    OR current_setting('server_version_num')::int NOT BETWEEN 180000 AND 189999
    OR current_user <> 'pzd_migration_owner'
    OR to_regclass('public.tournament_verification_job') IS NULL
    OR pg_has_role('pzd_app_runtime','pzd_verification_worker','MEMBER')
    OR pg_has_role('pzd_verification_worker','pzd_app_runtime','MEMBER')
    OR pg_has_role('pzd_verification_worker','pzd_migration_owner','MEMBER')
  THEN RAISE EXCEPTION 'WOMBO_STAGING_ONLY'; END IF;
END
$guard$;

CREATE TABLE public.wombo_proof_upload (
  completion_id TEXT PRIMARY KEY CHECK (completion_id ~ '^[A-Za-z0-9._:-]{8,128}$'),
  player_id TEXT NOT NULL CHECK (char_length(player_id) BETWEEN 1 AND 128),
  seed BIGINT NOT NULL CHECK (seed BETWEEN 0 AND 4294967295),
  root_digest TEXT NOT NULL CHECK (root_digest ~ '^[a-f0-9]{64}$'),
  next_sequence BIGINT NOT NULL DEFAULT 0 CHECK (next_sequence BETWEEN 0 AND 562949953421312),
  next_turn BIGINT NOT NULL DEFAULT 0 CHECK (next_turn BETWEEN 0 AND 9007199254740991),
  head_digest TEXT CHECK (head_digest ~ '^[a-f0-9]{64}$'),
  sealed BOOLEAN NOT NULL DEFAULT false,
  duplicate_of TEXT REFERENCES public.wombo_proof_upload(completion_id),
  created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  CHECK ((next_sequence=0) = (head_digest IS NULL)),
  CHECK (sealed OR next_turn=next_sequence*16),
  CHECK (duplicate_of IS NULL OR (sealed AND duplicate_of<>completion_id))
);
-- One incomplete upload per account; additional local completed games wait
-- in the durable outbox, not in a request or Node memory.
CREATE UNIQUE INDEX wombo_proof_upload_one_open ON public.wombo_proof_upload(player_id) WHERE NOT sealed;
CREATE UNIQUE INDEX wombo_proof_upload_player_proof ON public.wombo_proof_upload(player_id,head_digest) WHERE sealed AND duplicate_of IS NULL;

CREATE TABLE public.wombo_proof_chunk (
  completion_id TEXT NOT NULL REFERENCES public.wombo_proof_upload(completion_id),
  sequence BIGINT NOT NULL CHECK (sequence BETWEEN 0 AND 562949953421311),
  start_turn BIGINT NOT NULL CHECK (start_turn=sequence*16),
  previous_digest TEXT NOT NULL CHECK (previous_digest ~ '^[a-f0-9]{64}$'),
  digest TEXT NOT NULL CHECK (digest ~ '^[a-f0-9]{64}$'),
  moves BYTEA NOT NULL CHECK (octet_length(moves) BETWEEN 3 AND 48 AND octet_length(moves)%3=0),
  is_final BOOLEAN NOT NULL,
  claimed_score BIGINT CHECK (claimed_score BETWEEN 0 AND 9007199254740991),
  claimed_bonus BIGINT CHECK (claimed_bonus BETWEEN 0 AND 9007199254740991),
  PRIMARY KEY(completion_id,sequence),
  CHECK (is_final OR octet_length(moves)=48),
  CHECK (is_final=(claimed_score IS NOT NULL) AND is_final=(claimed_bonus IS NOT NULL)),
  CHECK (start_turn+octet_length(moves)/3<=9007199254740991)
);

CREATE TABLE public.wombo_verification_job (
  completion_id TEXT PRIMARY KEY REFERENCES public.wombo_proof_upload(completion_id),
  player_id TEXT NOT NULL,
  final_digest TEXT NOT NULL CHECK (final_digest ~ '^[a-f0-9]{64}$'),
  state TEXT NOT NULL DEFAULT 'pending' CHECK (state IN ('pending','running','verified','rejected','quarantined')),
  sequence BIGINT NOT NULL DEFAULT 0 CHECK (sequence BETWEEN 0 AND 562949953421312),
  checkpoint JSONB CHECK (checkpoint IS NULL OR octet_length(checkpoint::text)<=65536),
  attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts BETWEEN 0 AND 3),
  available_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  enqueued_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  lease_id UUID,
  lease_until TIMESTAMPTZ,
  finished_at TIMESTAMPTZ,
  -- Verified terminal can legitimately have zero XP and no positive ledger row.
  receipt JSONB CHECK (receipt IS NULL OR octet_length(receipt::text)<=8192),
  CHECK ((state='running')=(lease_id IS NOT NULL AND lease_until IS NOT NULL)),
  CHECK ((lease_id IS NULL)=(lease_until IS NULL)),
  CHECK ((state IN ('verified','rejected','quarantined'))=(finished_at IS NOT NULL)),
  CHECK ((state='verified')=(receipt IS NOT NULL)),
  CHECK ((sequence=0 OR state IN ('verified','rejected','quarantined')) OR checkpoint IS NOT NULL)
);
CREATE INDEX wombo_verification_ready ON public.wombo_verification_job(available_at,enqueued_at,completion_id) WHERE state='pending';
CREATE INDEX wombo_verification_expired ON public.wombo_verification_job(lease_until,completion_id) WHERE state='running';
CREATE INDEX wombo_verification_open_age ON public.wombo_verification_job(enqueued_at,completion_id) WHERE state IN('pending','running');
CREATE INDEX wombo_verification_owner_open ON public.wombo_verification_job(player_id,completion_id) WHERE state IN('pending','running');

-- Only the narrow trigger can advance the upload or seal its job; app role
-- cannot change a cursor, job or already-inserted proof directly.
CREATE FUNCTION public.pzd_wombo_accept_chunk()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog
AS $guard$
DECLARE u public.wombo_proof_upload%ROWTYPE;
DECLARE canonical_id TEXT;
BEGIN
  SELECT * INTO STRICT u FROM public.wombo_proof_upload WHERE completion_id=NEW.completion_id;
  PERFORM pg_advisory_xact_lock(763982,hashtext(u.player_id));
  SELECT * INTO STRICT u FROM public.wombo_proof_upload
    WHERE completion_id=NEW.completion_id FOR UPDATE;
  IF u.sealed OR NEW.sequence<>u.next_sequence OR NEW.start_turn<>u.next_turn OR
     NEW.previous_digest<>coalesce(u.head_digest,u.root_digest)
  THEN RAISE EXCEPTION 'WOMBO_CHUNK_CURSOR_MISMATCH'; END IF;
  IF NEW.is_final THEN
    SELECT completion_id INTO canonical_id FROM public.wombo_proof_upload
      WHERE player_id=u.player_id AND head_digest=NEW.digest AND sealed AND duplicate_of IS NULL;
  END IF;
  UPDATE public.wombo_proof_upload SET
    next_sequence=NEW.sequence+1,next_turn=NEW.start_turn+octet_length(NEW.moves)/3,
    head_digest=NEW.digest,sealed=NEW.is_final,duplicate_of=canonical_id WHERE completion_id=NEW.completion_id;
  IF NEW.is_final AND canonical_id IS NULL THEN
    INSERT INTO public.wombo_verification_job(completion_id,player_id,final_digest)
      VALUES(NEW.completion_id,u.player_id,NEW.digest);
  END IF;
  RETURN NEW;
END
$guard$;
ALTER FUNCTION public.pzd_wombo_accept_chunk() OWNER TO pzd_migration_owner;
REVOKE ALL ON FUNCTION public.pzd_wombo_accept_chunk() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.pzd_wombo_accept_chunk() TO pzd_app_runtime;
CREATE TRIGGER trg_pzd_wombo_accept_chunk AFTER INSERT ON public.wombo_proof_chunk
  FOR EACH ROW EXECUTE FUNCTION public.pzd_wombo_accept_chunk();

CREATE FUNCTION public.pzd_wombo_job_guard()
RETURNS trigger LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog
AS $guard$
BEGIN
  IF TG_OP<>'UPDATE' THEN RAISE EXCEPTION 'WOMBO_JOB_IMMUTABLE'; END IF;
  IF (NEW.completion_id,NEW.player_id,NEW.final_digest,NEW.enqueued_at)
    IS DISTINCT FROM (OLD.completion_id,OLD.player_id,OLD.final_digest,OLD.enqueued_at)
    OR OLD.state IN ('verified','rejected','quarantined')
    OR NEW.sequence<OLD.sequence OR NEW.sequence>OLD.sequence+1
    OR (NEW.sequence=OLD.sequence AND NEW.attempts<OLD.attempts)
    OR (OLD.state='pending' AND NEW.state NOT IN ('pending','running'))
  THEN RAISE EXCEPTION 'WOMBO_JOB_IMMUTABLE'; END IF;
  RETURN NEW;
END
$guard$;
ALTER FUNCTION public.pzd_wombo_job_guard() OWNER TO pzd_migration_owner;
REVOKE ALL ON FUNCTION public.pzd_wombo_job_guard() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.pzd_wombo_job_guard() TO pzd_verification_worker;
CREATE TRIGGER trg_pzd_wombo_job_guard BEFORE UPDATE OR DELETE ON public.wombo_verification_job
  FOR EACH ROW EXECUTE FUNCTION public.pzd_wombo_job_guard();

REVOKE ALL ON public.wombo_proof_upload,public.wombo_proof_chunk,public.wombo_verification_job
  FROM PUBLIC,pzd_app_runtime,pzd_verification_worker;
GRANT SELECT ON public.wombo_proof_upload,public.wombo_proof_chunk,public.wombo_verification_job TO pzd_app_runtime,pzd_verification_worker;
GRANT INSERT(completion_id,player_id,seed,root_digest) ON public.wombo_proof_upload TO pzd_app_runtime;
GRANT INSERT ON public.wombo_proof_chunk TO pzd_app_runtime;
GRANT UPDATE(state,sequence,checkpoint,attempts,available_at,lease_id,lease_until,finished_at,receipt)
  ON public.wombo_verification_job TO pzd_verification_worker;

-- Wombo v6 can exceed the historical int32 and fixed 100000 XP bounds.
-- Preserve the existing cap for all OTHER sources. Score is replay-derived;
-- maximum Wombo XP is exactly round-half-up(Number.MAX_SAFE_INTEGER/10000).
ALTER TABLE public.wombo_completion ALTER COLUMN score TYPE BIGINT, ALTER COLUMN bonus_moves TYPE BIGINT;
ALTER TABLE public.wombo_completion ADD CONSTRAINT wombo_completion_safe_int
  CHECK (score<=9007199254740991 AND bonus_moves<=9007199254740991);
CREATE UNIQUE INDEX wombo_completion_refill_player_payload_uq
  ON public.wombo_completion(player_id,payload_digest) WHERE ruleset_id='core-001.wombo.v6';
ALTER TABLE public.player_progression_award DROP CONSTRAINT player_progression_award_xp_delta_check;
ALTER TABLE public.player_progression_award ALTER COLUMN xp_delta TYPE BIGINT;
ALTER TABLE public.player_progression_award ADD CONSTRAINT player_progression_award_source_xp_check
  CHECK (xp_delta>0 AND ((source_type='wombo_completion' AND xp_delta<=900719925474) OR
    (source_type<>'wombo_completion' AND xp_delta<=100000)));
GRANT SELECT,INSERT ON public.wombo_completion,public.player_progression_award TO pzd_verification_worker;
GRANT SELECT,INSERT,UPDATE ON public.player_progression TO pzd_verification_worker;
