#!/usr/bin/env python3
"""Staging-only, aggregate advance journal diagnostics. No raw records leave Oracle."""

import datetime
import os
import re
import stat
import subprocess
import sys
from pathlib import Path

SERVICE_FILE = Path("/home/pzd-staging/pzd-staging/migration-services.conf")
SERVICE = "pzd_staging_backup"
ROW_LIMIT = 200
IDENTITY_OK = "PZD_STAGING_IDENTITY_OK"
REASONS = frozenset({
    "ADVANCE_NOT_ELIGIBLE", "NO_NEXT_ORDINAL", "STALE_WRITER",
    "SERIES_TERMINAL", "HARD_CUTOFF_EXPIRED", "IDEMPOTENCY_PAYLOAD_CONFLICT",
    "WRITER_NOT_AUTHORIZED", "SERIES_STATE_CORRUPT", "SERIES_STATE_INCONSISTENT",
    "STATE_CONFLICT", "SERIES_NOT_OWNED", "PLAYER_MISMATCH", "AUTH_REQUIRED",
    "COMMAND_NOT_ENTITLED", "IDLE_EXPIRED", "NOT_ACTIVE_WRITER",
    "CHECKPOINT_OVERWRITE_REJECTED", "CHALLENGE_NOT_FOUND",
    "CHALLENGE_BINDING_MISMATCH", "POST_TERMINAL",
})
REASON_SQL = ", ".join("'" + item + "'" for item in sorted(REASONS))
SQL = r"""
BEGIN READ ONLY;
SELECT (
    current_database() = 'pzd_staging'
    AND session_user = 'pzd_staging_backup'
    AND current_setting('server_version_num')::integer BETWEEN 180000 AND 189999
    AND (inet_server_addr() IS NULL OR inet_server_addr() IN
         ('127.0.0.1'::inet, '::1'::inet))
    AND current_setting('transaction_read_only') = 'on'
) AS staging_ok
\gset
\if :staging_ok
\echo PZD_STAGING_IDENTITY_OK
WITH classified AS (
    SELECT
        CASE WHEN j.result_json->>'subgameOrdinal' IN ('1','2','3','4','5','6')
             THEN j.result_json->>'subgameOrdinal' ELSE 'not_recorded' END AS ordinal,
        CASE WHEN j.outcome IN ('applied','rejected','pending')
             THEN j.outcome ELSE 'not_recorded' END AS outcome,
        CASE WHEN j.outcome <> 'rejected' THEN 'none'
             WHEN j.result_json->>'rejectReason' IN (__REASONS__)
             THEN j.result_json->>'rejectReason' ELSE 'not_recorded' END AS reason,
        CASE WHEN j.result_json->>'awaitAdvance' IN ('true','false')
             THEN j.result_json->>'awaitAdvance' ELSE 'not_recorded' END AS await_advance
    FROM public.tournament_daily_claim c
    JOIN public.command_admission_journal j
      ON j.series_key = c.series_id::text AND j.player_id = c.player_id
    WHERE c.original_utc_date = :'manifest_date'::date
      AND j.command_type = 'advance'
)
SELECT ordinal, outcome, reason, await_advance, count(*)
FROM classified
GROUP BY ordinal, outcome, reason, await_advance
ORDER BY ordinal, outcome, reason, await_advance
LIMIT __LIMIT__;
\endif
ROLLBACK;
""".replace("__REASONS__", REASON_SQL).replace("__LIMIT__", str(ROW_LIMIT + 1))


class InspectorBlocked(Exception):
    """A safe, fixed operator failure (never raw PostgreSQL diagnostics)."""


def validate_date(value):
    if not re.fullmatch(r"[0-9]{4}-[0-9]{2}-[0-9]{2}", value):
        raise InspectorBlocked("Invalid UTC manifest date; expected YYYY-MM-DD.")
    try:
        return datetime.date.fromisoformat(value).isoformat()
    except ValueError:
        raise InspectorBlocked("Invalid UTC manifest date; expected YYYY-MM-DD.") from None


def service_environment():
    try:
        metadata = SERVICE_FILE.lstat()
    except OSError:
        raise InspectorBlocked("Staging backup service config unavailable.") from None
    if (not stat.S_ISREG(metadata.st_mode) or stat.S_IMODE(metadata.st_mode) != 0o600
            or metadata.st_uid != os.getuid()):
        raise InspectorBlocked("Staging backup service config unsafe.")
    # Do not read, echo or pass any credential value in process arguments.
    return {
        "PATH": os.environ.get("PATH", "/usr/bin:/bin"),
        "HOME": os.environ["HOME"],
        "LC_ALL": "C",
        "PGSERVICEFILE": str(SERVICE_FILE),
        "PGSERVICE": SERVICE,
        "PGCONNECT_TIMEOUT": "5",
        "PGAPPNAME": "pzd_staging_advance_inspector",
        "PGOPTIONS": "-c default_transaction_read_only=on -c statement_timeout=5000 -c lock_timeout=1000",
    }


def parse_rows(raw):
    lines = raw.splitlines()
    if not lines or lines[0] != IDENTITY_OK:
        raise InspectorBlocked("Staging database identity/read-only check failed.")
    if len(lines) - 1 > ROW_LIMIT:
        raise InspectorBlocked("Aggregate result exceeds safety limit.")
    rows = []
    for line in lines[1:]:
        cells = line.split("|")
        if len(cells) != 5:
            raise InspectorBlocked("Unexpected aggregate result format.")
        ordinal, outcome, reason, await_advance, count = cells
        valid = (
            ordinal in {"1","2","3","4","5","6","not_recorded"}
            and outcome in {"applied","rejected","pending","not_recorded"}
            and reason in REASONS | {"none","not_recorded"}
            and await_advance in {"true","false","not_recorded"}
            and re.fullmatch(r"[1-9][0-9]{0,11}", count)
            and (reason != "none" if outcome == "rejected" else reason == "none")
        )
        if not valid:
            raise InspectorBlocked("Unexpected aggregate result value.")
        rows.append(cells)
    return rows


def inspect(manifest_date):
    manifest_date = validate_date(manifest_date)
    try:
        result = subprocess.run(
            ["psql", "-X", "-w", "-qAt", "-F", "|", "-v", "ON_ERROR_STOP=1",
             "-v", "manifest_date=" + manifest_date],
            input=SQL, env=service_environment(), capture_output=True, text=True,
            timeout=15, check=False,
        )
    except (OSError, subprocess.TimeoutExpired):
        raise InspectorBlocked("Staging read-only database query unavailable.") from None
    if result.returncode != 0:
        # PostgreSQL messages may contain query context or credentials.
        raise InspectorBlocked("Staging read-only database query failed.")
    return parse_rows(result.stdout)


def render(manifest_date, rows):
    lines = [
        "## Staging Advance Diagnostic Inspector",
        "UTC manifest date: " + manifest_date,
        "",
        "Aggregate persisted advance outcomes only; no account or request correlation.",
        "| Ordinal | Outcome | Reject reason | Await advance | Count |",
        "| ---: | --- | --- | --- | ---: |",
    ]
    lines.extend("| " + " | ".join(row) + " |" for row in rows)
    if not rows:
        lines.append("| — | — | No persisted advance outcomes | — | 0 |")
    lines.extend([
        "",
        "A duplicate retry returns the original stored outcome; counts are durable admissions, not HTTP attempts.",
        "Pre-admission rejections (including some idempotency conflicts) may have no journal row.",
        "No match is not proof that no error occurred. No identifiers, payloads, scores or raw errors are exported.",
    ])
    return "\n".join(lines)


def main():
    try:
        if len(sys.argv) != 2:
            raise InspectorBlocked("Provide exactly one UTC manifest date.")
        manifest_date = validate_date(sys.argv[1])
        rows = inspect(manifest_date)
        print(render(manifest_date, rows))
        return 0
    except InspectorBlocked as error:
        print("BLOCKED: " + str(error))
        return 1
    except Exception:
        print("BLOCKED: unexpected inspector failure (details not exported).")
        return 1


if __name__ == "__main__":
    sys.exit(main())
