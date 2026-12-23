import os
from pathlib import Path
import subprocess
import tempfile
import unittest
from ci_scope import requires_full, actual_pr_paths

class ScopeTests(unittest.TestCase):
    def test_client_pure_ui_and_metadata(self):
        self.assertFalse(requires_full("client", [
            "apps/mobile/lib/tournament/league_player_row.dart",
            "apps/mobile/test/tournament/league_row_test.dart",
            "docs/releases/0.0.10.json",
            "docs/DEVELOPMENT-HISTORY.md",
        ], "pull_request", "feature/PZD-77-ui"))

    def test_client_native_and_sensitive_paths_fail_closed(self):
        for path in (
            "apps/mobile/ios/Runner/Info.plist",
            "apps/mobile/android/app/build.gradle.kts",
            "apps/mobile/pubspec.yaml",
            "apps/mobile/pubspec.lock",
            "apps/mobile/lib/main.dart",
            "apps/mobile/lib/tournament/auth_coordinator.dart",
            "apps/mobile/lib/tournament/tournament_controller.dart",
            "apps/mobile/lib/diagnostics/diagnostic_runtime.dart",
            "apps/mobile/lib/tutorial/tutorial_flow.dart",
            "packages/puzzle_duel_rules/lib/engine.dart",
            "docs/contracts/gameplay/v2/example.json",
            ".github/workflows/ci-scope.yml",
            "tools/ci_scope.py",
            "apps/mobile/test/app/ios_environment_isolation_test.dart",
            "unknown.txt",
        ):
            with self.subTest(path=path):
                self.assertTrue(requires_full("client", [
                    "apps/mobile/lib/tournament/league_player_row.dart", path
                ], "pull_request", "feature/ui"))

    def test_backend_docs_or_inspector_only(self):
        for path in ("docs/features/ui.md", "tools/staging_advance_inspector.py",
                     "test/diagnostics/test_staging_advance_inspector.py"):
            self.assertFalse(requires_full("backend", [path], "pull_request", "feature/docs"))

    def test_backend_runtime_db_contract_ci_and_unknown(self):
        for path in ("src/diagnostics/http-correlation.mts", "src/engine/core001v3/game.mts",
                     "src/staging/staging-server.mts", "migrations/staging/0019.sql",
                     "package-lock.json", "docs/contracts/gameplay/v2/example.json",
                     ".github/workflows/pzd-39-stage-e-pg.yml", "test/staging/example.test.mts",
                     "unknown.txt"):
            with self.subTest(path=path):
                self.assertTrue(requires_full("backend", [path], "pull_request", "feature/runtime"))

    def test_real_pr_diff_includes_both_rename_paths(self):
        original = Path.cwd()
        with tempfile.TemporaryDirectory() as temp:
            try:
                os.chdir(temp)
                def git(*args):
                    return subprocess.check_output(["git", *args], stderr=subprocess.DEVNULL, text=True).strip()
                git("init")
                git("config", "user.email", "scope@example.test")
                git("config", "user.name", "Scope")
                path = Path("apps/mobile/ios/Runner/Info.plist")
                path.parent.mkdir(parents=True)
                path.write_text("fixture")
                git("add", ".")
                git("commit", "-m", "base")
                base = git("rev-parse", "HEAD")
                target = Path("apps/mobile/lib/tournament/league_player_row.dart")
                target.parent.mkdir(parents=True)
                git("mv", str(path), str(target))
                git("commit", "-m", "rename")
                head = git("rev-parse", "HEAD")
                paths = actual_pr_paths({"pull_request": {"base": {"sha": base}, "head": {"sha": head}}})
                self.assertEqual(set(paths), {str(path), str(target)})
                self.assertTrue(requires_full("client", paths, "pull_request", "feature/ui"))
            finally:
                os.chdir(original)

    def test_release_dispatch_push_missing_empty_and_unknown_full(self):
        for kind in ("client", "backend"):
            doc = ["docs/features/example.md"]
            for event, ref, paths in (
                ("pull_request", "version/0.0.10", doc),
                ("workflow_dispatch", "feature/example", doc),
                ("push", "version/0.0.10", doc),
                ("pull_request", "", doc),
                ("pull_request", "feature/example", []),
            ):
                self.assertTrue(requires_full(kind, paths, event, ref))
        self.assertTrue(requires_full("wrong", ["README.md"], "pull_request", "feature/example"))

if __name__ == "__main__":
    unittest.main()
