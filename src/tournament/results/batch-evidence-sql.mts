/** PZD-79 batch form of the existing pg18-v2 evidence digest. Set-oriented
 * per-series aggregations let PostgreSQL plan joins across the requested
 * cohort instead of repeatedly rebuilding heavyweight correlated subplans.
 * No evidence field, byte encoding, ordering or missing-row semantics change.
 * Mandatory PostgreSQL parity against the frozen baseline applies before use.
 */
export const BATCH_VERIFIED_EVIDENCE_SQL = `
  WITH selected AS MATERIALIZED (
    SELECT series_id, player_id, original_utc_date, started_at_ms, manifest_digest, status
    FROM public.tournament_daily_claim WHERE series_id=ANY($1::uuid[]) AND status='COMPLETED'
  ), distinct_manifests AS MATERIALIZED (
    SELECT DISTINCT manifest_digest FROM selected
  ), shared_evidence AS MATERIALIZED (
    SELECT d.manifest_digest, encode(sha256(convert_to(jsonb_build_object(
      'encoding', 'pzd-shared-manifest-pg18-v1',
      'manifest', (SELECT jsonb_agg(jsonb_build_array(m.manifest_digest,m.content_version,m.manifest_text) ORDER BY m.utc_date) FROM public.tournament_utc_daily_manifest m WHERE m.manifest_digest=d.manifest_digest),
      'plans', (SELECT jsonb_agg(jsonb_build_array(p.subgame_ordinal,p.manifest_id,p.row_plan_version,p.board_size,p.move_limit,p.row_capacity,encode(p.row_payload,'hex'),p.row_plan_digest) ORDER BY p.subgame_ordinal) FROM public.tournament_celestial_row_plan p WHERE p.manifest_digest=d.manifest_digest)
    )::text,'UTF8')), 'hex') AS digest
    FROM distinct_manifests d
    WHERE (SELECT count(*) FROM public.tournament_utc_daily_manifest m WHERE m.manifest_digest=d.manifest_digest)=1
      AND (SELECT count(*) FROM public.tournament_celestial_row_plan p WHERE p.manifest_digest=d.manifest_digest)=6
  ), binding_evidence AS (
    SELECT c.series_id, jsonb_agg(to_jsonb(b) ORDER BY b.subgame_ordinal) AS value
    FROM selected c JOIN public.trusted_challenge_binding b ON b.series_key=c.series_id::text AND b.player_id=c.player_id
    GROUP BY c.series_id
  ), snapshot_evidence AS (
    SELECT c.series_id, jsonb_agg(to_jsonb(s) ORDER BY s.subgame_ordinal) AS value
    FROM selected c JOIN public.authoritative_game_snapshot s ON s.series_key=c.series_id::text AND s.player_id=c.player_id
    GROUP BY c.series_id
  ), ledger_evidence AS (
    SELECT c.series_id, jsonb_agg(to_jsonb(l) ORDER BY l.subgame_ordinal,l.admission_seq,l.admission_id) AS value
    FROM selected c JOIN public.accepted_move_ledger l ON l.series_key=c.series_id::text AND l.player_id=c.player_id
    GROUP BY c.series_id
  ), journal_keys AS (
    SELECT DISTINCT c.series_id, l.admission_id
    FROM selected c JOIN public.accepted_move_ledger l ON l.series_key=c.series_id::text AND l.player_id=c.player_id
  ), journal_evidence AS (
    SELECT k.series_id, jsonb_agg(jsonb_build_array(j.admission_id,j.outcome,j.command_type,j.admission_seq,j.player_id,j.series_key,j.trusted_received_at_ms) ORDER BY j.admission_id) AS value
    FROM journal_keys k JOIN public.command_admission_journal j ON j.series_key=k.series_id::text AND j.admission_id=k.admission_id
    GROUP BY k.series_id
  ), score_evidence AS (
    SELECT c.series_id, jsonb_agg(to_jsonb(x) ORDER BY x.subgame_ordinal) AS value
    FROM selected c JOIN public.tournament_verified_subgame_score x ON x.series_id=c.series_id
    GROUP BY c.series_id
  ), category_evidence AS (
    SELECT c.series_id, jsonb_agg(to_jsonb(x) ORDER BY x.category) AS value
    FROM selected c JOIN public.tournament_daily_result_category x ON x.series_id=c.series_id
    GROUP BY c.series_id
  )
  SELECT c.series_id::text AS series_id, encode(sha256(convert_to(jsonb_build_object(
    'encoding', 'pzd-evidence-pg18-v2',
    'claim', jsonb_build_array(c.series_id, c.player_id, to_char(c.original_utc_date,'YYYY-MM-DD'), c.started_at_ms, c.manifest_digest, c.status),
    'fence', (SELECT jsonb_build_array(f.status, f.writer_generation, f.score, f.results_published) FROM public.series_fence_state f WHERE f.series_key=c.series_id::text),
    'bindings', binding.value,
    'snapshots', snapshot.value,
    'ledger', ledger.value,
    'journal', journal.value,
    'shared_manifest_evidence', shared.digest,
    'completion', (SELECT to_jsonb(x) FROM public.tournament_daily_series_completion x WHERE x.series_id=c.series_id),
    'scores', scores.value,
    'categories', categories.value,
    'badge', (SELECT to_jsonb(x) FROM public.tournament_on_time_badge x WHERE x.series_id=c.series_id),
    'provenance', (SELECT to_jsonb(x) FROM public.tournament_f2b_trusted_provenance x WHERE x.series_id=c.series_id)
  )::text,'UTF8')), 'hex') AS digest
  FROM selected c JOIN shared_evidence shared ON shared.manifest_digest=c.manifest_digest
  LEFT JOIN binding_evidence binding ON binding.series_id=c.series_id
  LEFT JOIN snapshot_evidence snapshot ON snapshot.series_id=c.series_id
  LEFT JOIN ledger_evidence ledger ON ledger.series_id=c.series_id
  LEFT JOIN journal_evidence journal ON journal.series_id=c.series_id
  LEFT JOIN score_evidence scores ON scores.series_id=c.series_id
  LEFT JOIN category_evidence categories ON categories.series_id=c.series_id
`;
