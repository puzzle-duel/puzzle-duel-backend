-- PZD-79 Wombo partial upload lifecycle and bounded admission. Live apply
-- requires owner approval. Sealed proofs, receipts and XP are never expired.
DO $guard$
BEGIN
  IF current_database() <> 'pzd_staging' OR pg_is_in_recovery()
    OR current_setting('server_version_num')::int NOT BETWEEN 180000 AND 189999
    OR current_user <> 'pzd_migration_owner'
    OR to_regclass('public.wombo_proof_upload') IS NULL
    OR pg_has_role('pzd_app_runtime','pzd_verification_worker','MEMBER')
    OR pg_has_role('pzd_verification_worker','pzd_app_runtime','MEMBER')
    OR pg_has_role('pzd_verification_worker','pzd_migration_owner','MEMBER')
  THEN RAISE EXCEPTION 'WOMBO_CAPACITY_STAGING_ONLY'; END IF;
END
$guard$;
ALTER TABLE public.wombo_proof_upload
  ADD COLUMN last_chunk_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  ADD COLUMN expired_at timestamptz,
  ADD CONSTRAINT wombo_expiry_partial_only CHECK(expired_at IS NULL OR NOT sealed);
-- Existing incomplete proof retains its original inactivity age; sealed
-- history is untouched. The worker is the only role able to expire it.
UPDATE public.wombo_proof_upload SET last_chunk_at=created_at WHERE NOT sealed;
DROP INDEX public.wombo_proof_upload_one_open;
CREATE UNIQUE INDEX wombo_proof_upload_one_open ON public.wombo_proof_upload(player_id)
  WHERE NOT sealed AND expired_at IS NULL;
CREATE INDEX wombo_partial_expiry_idx ON public.wombo_proof_upload(last_chunk_at,completion_id)
  WHERE NOT sealed AND expired_at IS NULL;
CREATE INDEX wombo_partial_cleanup_idx ON public.wombo_proof_upload(expired_at,completion_id)
  WHERE expired_at IS NOT NULL;

CREATE TABLE public.wombo_queue_capacity_shard(
  bucket integer PRIMARY KEY CHECK(bucket BETWEEN 0 AND 63),
  open_uploads bigint NOT NULL CHECK(open_uploads>=0),
  pending_jobs bigint NOT NULL CHECK(pending_jobs>=0)
);
CREATE FUNCTION public.pzd_wombo_capacity_bucket(p text) RETURNS integer
 LANGUAGE sql IMMUTABLE STRICT SET search_path=pg_catalog AS
 $fn$ SELECT ((hashtext(p)::bigint & 2147483647)%64)::integer $fn$;
INSERT INTO public.wombo_queue_capacity_shard SELECT i,0,0 FROM generate_series(0,63) i;
UPDATE public.wombo_queue_capacity_shard b SET open_uploads=s.n
 FROM (SELECT public.pzd_wombo_capacity_bucket(player_id) bucket,count(*) n
   FROM public.wombo_proof_upload WHERE NOT sealed AND expired_at IS NULL GROUP BY 1) s
 WHERE b.bucket=s.bucket;
UPDATE public.wombo_queue_capacity_shard b SET pending_jobs=s.n
 FROM (SELECT public.pzd_wombo_capacity_bucket(player_id) bucket,count(*) n
   FROM public.wombo_verification_job WHERE state IN('pending','running') GROUP BY 1) s
 WHERE b.bucket=s.bucket;

-- Inactivity uses server-owned accepted chunk time. Duplicate HTTP reads
-- never extend it; racing cleanup takes the same account advisory lock.
CREATE FUNCTION public.pzd_wombo_upload_lifecycle() RETURNS trigger
 LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog AS $fn$
BEGIN
  IF OLD.expired_at IS NOT NULL THEN RAISE EXCEPTION 'WOMBO_PARTIAL_EXPIRED'; END IF;
  IF NEW.expired_at IS NOT NULL AND
    (OLD.sealed OR (NEW.next_sequence,NEW.next_turn,NEW.head_digest,NEW.sealed)
      IS DISTINCT FROM (OLD.next_sequence,OLD.next_turn,OLD.head_digest,OLD.sealed))
  THEN RAISE EXCEPTION 'WOMBO_PARTIAL_EXPIRED'; END IF;
  IF NEW.next_sequence>OLD.next_sequence THEN NEW.last_chunk_at:=clock_timestamp(); END IF;
  RETURN NEW;
END
$fn$;
CREATE FUNCTION public.pzd_wombo_upload_count() RETURNS trigger
 LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $fn$
DECLARE was_open integer:=0; is_open integer:=0; player text;
BEGIN
  IF TG_OP<>'INSERT' THEN
    player:=OLD.player_id;
    IF NOT OLD.sealed AND OLD.expired_at IS NULL THEN was_open:=1; END IF;
  END IF;
  IF TG_OP<>'DELETE' THEN
    player:=NEW.player_id;
    IF NOT NEW.sealed AND NEW.expired_at IS NULL THEN is_open:=1; END IF;
  END IF;
  IF was_open<>is_open THEN
    UPDATE public.wombo_queue_capacity_shard SET open_uploads=open_uploads+is_open-was_open
      WHERE bucket=public.pzd_wombo_capacity_bucket(player);
    IF NOT FOUND THEN RAISE EXCEPTION 'WOMBO_CAPACITY_CORRUPT'; END IF;
  END IF;
  IF TG_OP='DELETE' THEN RETURN OLD; END IF;
  RETURN NEW;
END
$fn$;
CREATE FUNCTION public.pzd_wombo_job_count() RETURNS trigger
 LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $fn$
DECLARE was_open integer:=0; is_open integer:=0;
BEGIN
  IF TG_OP='UPDATE' AND OLD.state IN('pending','running') THEN was_open:=1; END IF;
  IF NEW.state IN('pending','running') THEN is_open:=1; END IF;
  IF was_open<>is_open THEN
    UPDATE public.wombo_queue_capacity_shard SET pending_jobs=pending_jobs+is_open-was_open
      WHERE bucket=public.pzd_wombo_capacity_bucket(NEW.player_id);
    IF NOT FOUND THEN RAISE EXCEPTION 'WOMBO_CAPACITY_CORRUPT'; END IF;
  END IF;
  RETURN NEW;
END
$fn$;
CREATE TRIGGER trg_wombo_upload_lifecycle BEFORE UPDATE ON public.wombo_proof_upload
 FOR EACH ROW EXECUTE FUNCTION public.pzd_wombo_upload_lifecycle();
CREATE TRIGGER trg_wombo_upload_count AFTER INSERT OR UPDATE OR DELETE ON public.wombo_proof_upload
 FOR EACH ROW EXECUTE FUNCTION public.pzd_wombo_upload_count();
CREATE TRIGGER trg_wombo_job_count AFTER INSERT OR UPDATE ON public.wombo_verification_job
 FOR EACH ROW EXECUTE FUNCTION public.pzd_wombo_job_count();

-- Soft global watermark (64 counters, not a queue scan), exact per-shard
-- high-water prevents arbitrarily large cross-account admission races.
-- No lock shared by every account and never locks a season. App already
-- owns the per-account lock; final-sealed duplicate does not need a slot.
CREATE FUNCTION public.pzd_wombo_admit_capacity(p text,mode text,player_limit integer,global_limit integer)
 RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $fn$
DECLARE b public.wombo_queue_capacity_shard%ROWTYPE; used bigint; local_used bigint; local_limit integer;
BEGIN
  IF mode NOT IN('open','pending') OR p IS NULL OR char_length(p) NOT BETWEEN 1 AND 128
    OR player_limit NOT BETWEEN 1 AND 64 OR global_limit NOT BETWEEN player_limit AND 10000
  THEN RAISE EXCEPTION 'WOMBO_CAPACITY_REQUEST_INVALID'; END IF;
  SELECT * INTO STRICT b FROM public.wombo_queue_capacity_shard
    WHERE bucket=public.pzd_wombo_capacity_bucket(p) FOR UPDATE;
  local_limit:=(global_limit+63)/64+player_limit;
  IF mode='open' THEN
    local_used:=b.open_uploads;
    SELECT sum(open_uploads) INTO used FROM public.wombo_queue_capacity_shard;
  ELSE
    local_used:=b.pending_jobs;
    SELECT sum(pending_jobs) INTO used FROM public.wombo_queue_capacity_shard;
    IF NOT coalesce((SELECT enqueued_at>statement_timestamp()-interval '5 minutes'
        FROM public.wombo_verification_job WHERE state IN('pending','running')
        ORDER BY enqueued_at,completion_id LIMIT 1),true) THEN RETURN false; END IF;
    IF EXISTS(SELECT 1 FROM public.wombo_verification_job
      WHERE player_id=p AND state IN('pending','running') ORDER BY completion_id OFFSET (player_limit-1) LIMIT 1)
    THEN RETURN false; END IF;
  END IF;
  RETURN used<global_limit AND local_used<local_limit;
END
$fn$;

-- Bounded background slice: choose one expired/inactive unsealed upload,
-- acquire same per-account advisory lock non-blockingly, then remove at most
-- 128 chunks. Never rewrites or deletes a sealed proof, job, receipt or XP.
CREATE FUNCTION public.pzd_wombo_expire_partial_slice() RETURNS integer
 LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $fn$
DECLARE u public.wombo_proof_upload%ROWTYPE; target_id text; removed integer;
BEGIN
  SELECT * INTO u FROM public.wombo_proof_upload WHERE expired_at IS NOT NULL
    ORDER BY expired_at,completion_id LIMIT 1;
  IF NOT FOUND THEN
    SELECT * INTO u FROM public.wombo_proof_upload WHERE NOT sealed AND expired_at IS NULL
      AND last_chunk_at<=statement_timestamp()-interval '24 hours'
      ORDER BY last_chunk_at,completion_id LIMIT 1;
  END IF;
  IF NOT FOUND THEN RETURN 0; END IF;
  IF NOT pg_try_advisory_xact_lock(763982,hashtext(u.player_id)) THEN RETURN 0; END IF;
  target_id:=u.completion_id;
  SELECT * INTO u FROM public.wombo_proof_upload p WHERE p.completion_id=target_id FOR UPDATE;
  IF NOT FOUND OR u.sealed OR (u.expired_at IS NULL AND u.last_chunk_at>statement_timestamp()-interval '24 hours')
  THEN RETURN 0; END IF;
  IF u.expired_at IS NULL THEN
    UPDATE public.wombo_proof_upload SET expired_at=clock_timestamp() WHERE completion_id=u.completion_id;
  END IF;
  DELETE FROM public.wombo_proof_chunk c WHERE c.completion_id=u.completion_id AND c.sequence IN
    (SELECT sequence FROM public.wombo_proof_chunk WHERE completion_id=u.completion_id ORDER BY sequence LIMIT 128);
  GET DIAGNOSTICS removed=ROW_COUNT;
  IF NOT EXISTS(SELECT 1 FROM public.wombo_proof_chunk WHERE completion_id=u.completion_id) THEN
    DELETE FROM public.wombo_proof_upload WHERE completion_id=u.completion_id AND NOT sealed AND expired_at IS NOT NULL;
  END IF;
  RETURN removed;
END
$fn$;
REVOKE ALL ON public.wombo_queue_capacity_shard FROM PUBLIC,pzd_app_runtime,pzd_verification_worker;
GRANT SELECT ON public.wombo_queue_capacity_shard TO pzd_verification_worker;
REVOKE ALL ON FUNCTION public.pzd_wombo_capacity_bucket(text),public.pzd_wombo_upload_lifecycle(),
 public.pzd_wombo_upload_count(),public.pzd_wombo_job_count(),public.pzd_wombo_admit_capacity(text,text,integer,integer),
 public.pzd_wombo_expire_partial_slice() FROM PUBLIC,pzd_app_runtime,pzd_verification_worker;
GRANT EXECUTE ON FUNCTION public.pzd_wombo_admit_capacity(text,text,integer,integer) TO pzd_app_runtime;
GRANT EXECUTE ON FUNCTION public.pzd_wombo_expire_partial_slice() TO pzd_verification_worker;
