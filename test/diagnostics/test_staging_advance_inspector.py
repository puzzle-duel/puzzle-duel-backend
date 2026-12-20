import importlib.util
import subprocess
import unittest
from pathlib import Path
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[2]
SPEC = importlib.util.spec_from_file_location(
    "advance_inspector", ROOT / "tools/staging_advance_inspector.py"
)
inspector = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(inspector)


class AdvanceInspectorTests(unittest.TestCase):
    def test_valid_calendar_date(self):
        self.assertEqual(inspector.validate_date("2026-12-14"), "2026-12-14")
        self.assertEqual(inspector.validate_date("2028-02-29"), "2028-02-29")

    def test_invalid_inputs_fail_closed(self):
        for value in ("2026-02-29", "2026-12-14' OR 1=1", "2026-12-14\n",
                      "2026-1-4", "", "2026-13-01", "２０２６-１２-１４"):
            with self.subTest(value=value), self.assertRaises(inspector.InspectorBlocked):
                inspector.validate_date(value)

    def test_sql_is_read_only_and_aggregate(self):
        sql = inspector.SQL
        for expected in ("BEGIN READ ONLY;", "ROLLBACK;", "current_database() = 'pzd_staging'",
                         "transaction_read_only", "session_user = 'pzd_staging_backup'",
                         "inet_server_addr()", ":'manifest_date'::date",
                         "j.command_type = 'advance'", "GROUP BY ordinal, outcome, reason, await_advance",
                         "count(*)", "LIMIT 201"):
            self.assertIn(expected, sql)
        for forbidden in ("SELECT *", "INSERT INTO", "UPDATE public.", "DELETE FROM",
                          "ALTER TABLE", "CREATE TABLE", "SELECT j.result_json"):
            self.assertNotIn(forbidden, sql)

    def test_database_identity_required(self):
        for value in ("", "3|rejected|ADVANCE_NOT_ELIGIBLE|true|1"):
            with self.assertRaises(inspector.InspectorBlocked):
                inspector.parse_rows(value)

    def test_success_and_rejected_aggregate(self):
        raw = inspector.IDENTITY_OK + "\n2|applied|none|false|2\n3|rejected|ADVANCE_NOT_ELIGIBLE|true|1\n"
        rows = inspector.parse_rows(raw)
        report = inspector.render("2026-12-14", rows)
        self.assertIn("| 3 | rejected | ADVANCE_NOT_ELIGIBLE | true | 1 |", report)
        self.assertIn("pre-admission", report.lower())
        self.assertNotIn("player_id", report)
        self.assertNotIn("series_key", report)

    def test_empty_is_not_proof_of_health(self):
        report = inspector.render("2026-12-14", inspector.parse_rows(inspector.IDENTITY_OK))
        self.assertIn("No persisted advance outcomes", report)
        self.assertIn("not proof", report)

    def test_unknown_or_raw_output_is_never_rendered(self):
        malformed = (
            "3|rejected|untrusted secret text|true|1",
            "3|rejected|ADVANCE_NOT_ELIGIBLE|true|1|unexpected",
            "3|rejected|none|true|1",
            "3|applied|STALE_WRITER|true|1",
            "7|rejected|STALE_WRITER|true|1",
            "3|rejected|STALE_WRITER|true|-1",
            "3|rejected|STALE_WRITER|true|1\nraw log",
        )
        for value in malformed:
            with self.subTest(value=value), self.assertRaises(inspector.InspectorBlocked):
                inspector.parse_rows(inspector.IDENTITY_OK + "\n" + value)

    def test_row_limit_fails_closed(self):
        raw = inspector.IDENTITY_OK + "\n" + "\n".join(
            "3|rejected|STALE_WRITER|true|1" for _ in range(inspector.ROW_LIMIT + 1)
        )
        with self.assertRaises(inspector.InspectorBlocked):
            inspector.parse_rows(raw)

    @patch.object(inspector, "service_environment", return_value={"PGSERVICE": "pzd_staging_backup"})
    @patch.object(inspector.subprocess, "run")
    def test_parameterized_query_and_no_raw_error(self, run, _env):
        run.return_value = subprocess.CompletedProcess([], 1, "", "raw private details")
        with self.assertRaisesRegex(inspector.InspectorBlocked, "^Staging read-only database query failed.$"):
            inspector.inspect("2026-12-14")
        args, options = run.call_args
        self.assertIn("manifest_date=2026-12-14", args[0])
        self.assertIn("-w", args[0])
        self.assertIn("-X", args[0])
        self.assertNotIn("2026-12-14", options["input"])
        self.assertEqual(options["timeout"], 15)

    @patch.object(inspector, "service_environment", return_value={})
    @patch.object(inspector.subprocess, "run", side_effect=subprocess.TimeoutExpired("psql", 15))
    def test_timeout_is_generic(self, _run, _env):
        with self.assertRaisesRegex(inspector.InspectorBlocked, "^Staging read-only database query unavailable.$"):
            inspector.inspect("2026-12-14")

    def test_workflow_uses_protected_manual_job(self):
        workflow = (ROOT / ".github/workflows/staging-advance-inspector.yml").read_text()
        for expected in ("workflow_dispatch:", "environment: pzd-staging", "needs: validate",
                         "github.event_name == 'workflow_dispatch'", "StrictHostKeyChecking=yes",
                         "persist-credentials: false", "contents: read", "test_staging_advance_inspector.py"):
            self.assertIn(expected, workflow)
        for forbidden in ("pull_request_target:", "systemctl restart", "scp ", "ssh -v", "set -x"):
            self.assertNotIn(forbidden, workflow)


if __name__ == "__main__":
    unittest.main()
