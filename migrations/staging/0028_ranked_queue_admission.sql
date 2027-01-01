-- PZD-79: bounded soft admission, only for NEW daily claims. Live apply
-- requires separate owner approval. Already accepted H1 always enqueues.
DO $guard$
BEGIN
  IF current_database() <> 'pzd_staging' OR pg_is_in_recovery()
    OR current_setting('server_version_num')::int NOT BETWEEN 180000 AND 189999
    OR current_user <> 'pzd_migration_owner'
    OR to_regclass('public.tournament_verification_job') IS NULL
    OR pg_has_role('pzd_app_runtime','pzd_verification_worker','MEMBER')
    OR pg_has_role('pzd_verification_worker','pzd_app_runtime','MEMBER')
    OR pg_has_role('pzd_verification_worker','pzd_migration_owner','MEMBER')
  THEN RAISE EXCEPTION 'RANKED_CAPACITY_STAGING_ONLY'; END IF;
END
$guard$;
CREATE TABLE public.ranked_queue_capacity_shard(
  bucket integer PRIMARY KEY CHECK(bucket BETWEEN 0 AND 63),
  pending_jobs bigint NOT NULL CHECK(pending_jobs>=0)
);
CREATE FUNCTION public.pzd_ranked_capacity_bucket(p uuid) RETURNS integer
 LANGUAGE sql IMMUTABLE STRICT SET search_path=pg_catalog AS
 $fn$ SELECT ((hashtext(p::text)::bigint & 2147483647)%64)::integer $fn$;
INSERT INTO public.ranked_queue_capacity_shard SELECT i,0 FROM generate_series(0,63) i;
UPDATE public.ranked_queue_capacity_shard b SET pending_jobs=s.n
 FROM (SELECT public.pzd_ranked_capacity_bucket(series_id) bucket,count(*) n
  FROM public.tournament_verification_job WHERE state IN('pending','running') GROUP BY 1) s
 WHERE b.bucket=s.bucket;
CREATE FUNCTION public.pzd_ranked_job_count() RETURNS trigger
 LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $fn$
DECLARE was_open integer:=0; is_open integer:=0;
BEGIN
  IF TG_OP='UPDATE' AND OLD.state IN('pending','running') THEN was_open:=1; END IF;
  IF NEW.state IN('pending','running') THEN is_open:=1; END IF;
  IF was_open<>is_open THEN
    UPDATE public.ranked_queue_capacity_shard SET pending_jobs=pending_jobs+is_open-was_open
      WHERE bucket=public.pzd_ranked_capacity_bucket(NEW.series_id);
    IF NOT FOUND THEN RAISE EXCEPTION 'RANKED_CAPACITY_CORRUPT'; END IF;
  END IF;
  RETURN NEW;
END
$fn$;
CREATE TRIGGER trg_ranked_job_count AFTER INSERT OR UPDATE ON public.tournament_verification_job
 FOR EACH ROW EXECUTE FUNCTION public.pzd_ranked_job_count();
-- A fixed-size read and indexed oldest row. No global locks, no full queue
-- aggregates, no blocking worker lease or already authorized finish.
CREATE FUNCTION public.pzd_ranked_queue_has_capacity(max_jobs integer,max_age_seconds integer)
 RETURNS boolean LANGUAGE sql STABLE SECURITY INVOKER SET search_path=pg_catalog AS $fn$
 SELECT max_jobs BETWEEN 1 AND 10000 AND max_age_seconds BETWEEN 1 AND 3600
   AND (SELECT count(*)=64 AND coalesce(sum(pending_jobs),0)<max_jobs
        FROM public.ranked_queue_capacity_shard)
   AND coalesce((SELECT enqueued_at>statement_timestamp()-make_interval(secs=>max_age_seconds)
     FROM public.tournament_verification_job WHERE state IN('pending','running')
     ORDER BY enqueued_at,series_id LIMIT 1),true)
 $fn$;
REVOKE ALL ON public.ranked_queue_capacity_shard FROM PUBLIC,pzd_app_runtime,pzd_verification_worker;
GRANT SELECT ON public.ranked_queue_capacity_shard TO pzd_app_runtime,pzd_verification_worker;
REVOKE ALL ON FUNCTION public.pzd_ranked_capacity_bucket(uuid),public.pzd_ranked_job_count(),
  public.pzd_ranked_queue_has_capacity(integer,integer) FROM PUBLIC,pzd_app_runtime,pzd_verification_worker;
GRANT EXECUTE ON FUNCTION public.pzd_ranked_queue_has_capacity(integer,integer) TO pzd_app_runtime,pzd_verification_worker;
