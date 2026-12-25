-- Wombo Combo session lifecycle + exactly-once result/XP binding.
-- Additive. Does not alter official_series awards, F2-B, badges, or league.
-- LIVE APPLY REQUIRES OWNER APPROVAL.
DO $guard$
BEGIN
  IF current_database() <> 'pzd_staging' THEN
    RAISE EXCEPTION 'WOMBO_COMBO_STAGING_ONLY';
  END IF;
END;
$guard$;

CREATE TABLE IF NOT EXISTS public.wombo_combo_session (
  session_id TEXT PRIMARY KEY,
  player_id TEXT NOT NULL,
  seed INTEGER NOT NULL CHECK (seed >= 0 AND seed <= 4294967295),
  rules_version TEXT NOT NULL,
  generator_version TEXT NOT NULL,
  board_size INTEGER NOT NULL CHECK (board_size = 8),
  status TEXT NOT NULL CHECK (status IN ('open', 'completed', 'abandoned')),
  created_at_ms BIGINT NOT NULL,
  completed_at_ms BIGINT,
  CONSTRAINT wombo_combo_session_id_nonempty
    CHECK (char_length(session_id) BETWEEN 8 AND 128),
  CONSTRAINT wombo_combo_session_player_nonempty
    CHECK (char_length(player_id) BETWEEN 1 AND 128)
);

CREATE UNIQUE INDEX IF NOT EXISTS wombo_combo_session_player_open
  ON public.wombo_combo_session (player_id)
  WHERE status = 'open';

CREATE TABLE IF NOT EXISTS public.wombo_combo_result (
  session_id TEXT PRIMARY KEY REFERENCES public.wombo_combo_session (session_id),
  player_id TEXT NOT NULL,
  score INTEGER NOT NULL CHECK (score >= 0),
  turns_used INTEGER NOT NULL CHECK (turns_used >= 0 AND turns_used <= 24),
  extra_moves INTEGER NOT NULL CHECK (extra_moves >= 0 AND extra_moves <= 6),
  move_count INTEGER NOT NULL CHECK (move_count >= 0 AND move_count <= 24),
  xp_delta INTEGER NOT NULL CHECK (xp_delta >= 0 AND xp_delta <= 20),
  payload_sha256 TEXT NOT NULL,
  created_at_ms BIGINT NOT NULL,
  CONSTRAINT wombo_combo_result_player_nonempty
    CHECK (char_length(player_id) BETWEEN 1 AND 128),
  CONSTRAINT wombo_combo_result_payload_sha
    CHECK (payload_sha256 ~ '^[a-f0-9]{64}$')
);

GRANT SELECT, INSERT, UPDATE ON public.wombo_combo_session TO pzd_app_runtime;
GRANT SELECT, INSERT ON public.wombo_combo_result TO pzd_app_runtime;
