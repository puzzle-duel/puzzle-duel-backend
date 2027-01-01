"""Regression tests for the read-only staging diagnostic report selection."""
import ast
import os
from pathlib import Path
import re
import tempfile
import unittest
from unittest.mock import patch

WORKFLOW = Path(__file__).resolve().parents[2] / ".github/workflows/staging-diagnostic-status.yml"


def load_selector():
    source = WORKFLOW.read_text(encoding="utf-8")
    match = re.search(r"^          def newest_report_names\(.*?\n(?=          report_files=\[\])", source, re.M | re.S)
    if match is None:
        raise AssertionError("Workflow's report selector is missing")
    import textwrap
    code = textwrap.dedent(match.group(0))
    namespace = {"os": os, "stat": __import__("stat"),
                 "uid": re.compile(r"^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$")}
    exec(compile(ast.parse(code), str(WORKFLOW), "exec"), namespace)
    return namespace["newest_report_names"]


class LatestReportsTest(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.folder = Path(self.temp.name)
        self.select = load_selector()

    def populate(self, count):
        names = []
        for i in range(count):
            # Reverse timestamp relative to lexical order.
            name = f"00000000-0000-0000-0000-{i:012x}.json"
            path = self.folder / name
            path.write_text("{}", encoding="utf-8")
            os.utime(path, ns=(1_000_000_000 + (count-i)*1000,)*2)
            names.append(name)
        return names

    def test_zero_one_hundred_and_one_hundred_fifty(self):
        for count in (0, 1, 100, 150):
            with self.subTest(count=count):
                names = self.populate(count)
                self.assertEqual(self.select(self.folder), names[:100])
                for name in names:
                    (self.folder / name).unlink()

    def test_timestamp_ties_are_deterministic(self):
        names = self.populate(3)
        for name in names:
            os.utime(self.folder / name, ns=(2_000_000_000,)*2)
        self.assertEqual(self.select(self.folder), sorted(names))

    def test_ignores_symlinks_invalid_names_and_directories(self):
        names = self.populate(1)
        (self.folder / "not-a-uuid.json").write_text("{}")
        (self.folder / "00000000-0000-0000-0000-ffffffffffff.json").symlink_to(self.folder / names[0])
        (self.folder / "00000000-0000-0000-0000-eeeeeeeeeeee.json").mkdir()
        self.assertEqual(self.select(self.folder), names)


class PerformanceMetadataTest(unittest.TestCase):
    def test_allowlist_and_numeric_bounds(self):
        import textwrap
        source = WORKFLOW.read_text(encoding="utf-8")
        match = re.search(r"^          def safe_performance\(.*?\n(?=          print\('### Backend performance)", source, re.M | re.S)
        self.assertIsNotNone(match)
        namespace = {}
        exec(textwrap.dedent(match.group(0)), namespace)
        safe = namespace["safe_performance"]
        self.assertEqual(safe({
            "pool_acquire": {"durationMs": 12, "count": 1, "secret": "never"},
            "ranking_read": {"durationMs": True, "count": 1},
            "engine_replay": {"durationMs": 120001, "count": 1},
            "publication": {"durationMs": 1, "count": 0},
            "unknown_token": {"durationMs": 1, "count": 1},
        }), [("pool_acquire", 12, 1)])
        self.assertEqual(safe(None), [])
        self.assertEqual(safe({
            'settlement_lock_held': {'durationMs': 45, 'count': 1, 'playerId': 'never'},
            'claim_plan_verify': {'durationMs': 3, 'count': 1},
            'recovery_award': {'durationMs': 120001, 'count': 1},
        }), [('claim_plan_verify', 3, 1), ('settlement_lock_held', 45, 1)])
        self.assertIn("if recent and e.get('operation') in ('league_lifecycle','official_series_recovery')", source)

    def test_operational_summary_is_bounded_fresh_and_sanitized(self):
        import textwrap
        import json
        import io
        import contextlib
        import stat
        now = 1_800_000_000_000
        source = WORKFLOW.read_text(encoding="utf-8")
        match = re.search(r"^          def performance_rows\(.*?\n(?=          if recent:\n              print_performance)", source, re.M | re.S)
        self.assertIsNotNone(match)
        with tempfile.TemporaryDirectory() as folder:
            def write(name, rows):
                p = Path(folder) / name
                p.write_text("\n".join(json.dumps(r) for r in rows) + "\n")
                p.chmod(0o600)
            base = dict(version=1, service="api", atMs=now-1000,
                        processCpuPctOneCore=12.5, pgCpuPctOneCore=25.0,
                        secret="NEVER_EMIT", http={"all": {
                            "count": 10, "clientErrors": 1, "serverErrors": 0, "busy": 0,
                            "bins": [0,0,0,10] + [0]*12}})
            write("performance-api.jsonl", [base, dict(base, atMs=now-172800001, pgCpuPctOneCore=999)])
            write("performance-worker.jsonl", [dict(version=1, service="worker", atMs=now-1000,
                  quotaCores=0.25, queues={
                      "ranked": {"pending": 7, "oldestMs": 800, "sampledAtMs": now-2000},
                      "wombo": {"pending": 999, "oldestMs": 999, "sampledAtMs": now-90001}})])
            Path(folder, "performance-api.jsonl.1").symlink_to(Path(folder,"performance-api.jsonl"))
            ns = dict(root=folder, os=os, stat=stat, json=json)
            exec(textwrap.dedent(match.group(0)), ns)
            buf = io.StringIO()
            with contextlib.redirect_stdout(buf):
                ns["print_performance"](now)
            output=buf.getvalue()
            self.assertIn("| PG cluster CPU % | 25.0 | 25.0 | 25.0 |", output)
            self.assertIn("| all | 10 | 1 | 0 | 0 | ≤10 ms |", output)
            self.assertIn("| ranked | 7.0 | 800.0 | n/a | 2.0 |", output)
            self.assertIn("| wombo | n/a | n/a | n/a | n/a |", output)
            self.assertNotIn("NEVER_EMIT", output)
            self.assertNotIn("999", output)
            self.assertNotIn(str(now-1000), output)
            self.assertIn("if recent:\n              print_performance", source)


if __name__ == "__main__":
    unittest.main()
