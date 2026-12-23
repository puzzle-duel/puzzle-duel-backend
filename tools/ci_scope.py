#!/usr/bin/env python3
"""PZD-77: conservative CI scope from the actual PR diff; full is the default."""

import json
import os
from pathlib import Path
import re
import subprocess
import sys

CLIENT_VISUAL_FILES = {
    "apps/mobile/lib/tournament/league_player_row.dart",
    "apps/mobile/lib/tournament/league_leaderboard_view.dart",
    "apps/mobile/lib/tournament/profile_hero.dart",
    "apps/mobile/lib/tournament/profile_celestial_backdrop.dart",
    "apps/mobile/lib/tournament/tournament_copy.dart",
    "apps/mobile/lib/presentation/startup/celestial_fusion_splash.dart",
    "apps/mobile/lib/presentation/game/board/dual_line_led.dart",
    "apps/mobile/lib/presentation/game/board/board_paint_utils.dart",
    "apps/mobile/lib/presentation/gameplay2/celestial_combo_atmosphere_overlay.dart",
    "apps/mobile/lib/presentation/gameplay2/score_flight_overlay.dart",
    "apps/mobile/lib/presentation/gameplay2/gameplay2_combo_overlay.dart",
    "apps/mobile/lib/presentation/gameplay2/gameplay2_explosion_layer.dart",
    "apps/mobile/lib/presentation/gameplay2/gameplay2_shift_layer.dart",
    "apps/mobile/lib/presentation/widgets/arcade_backdrop.dart",
    "apps/mobile/lib/presentation/widgets/piece_glyph.dart",
    "apps/mobile/lib/presentation/widgets/premium_shape_materials.dart",
    "apps/mobile/lib/presentation/widgets/pzd_loading_button.dart",
}

# Only reviewed presentation paths are eligible. No broad "lib/**" or label override.
def client_fast_path(path):
    if path in CLIENT_VISUAL_FILES:
        return True
    if path.startswith(("apps/mobile/lib/theme/", "apps/mobile/lib/presentation/widgets/premium/")) and path.endswith(".dart"):
        return True
    if path.startswith("apps/mobile/test/") and not path.startswith("apps/mobile/test/app/"):
        return True
    if path.startswith("apps/mobile/assets/") and Path(path).suffix.lower() in {".png", ".jpg", ".jpeg", ".webp"}:
        return True
    # Release manifest validators still run in Flutter mobile on Linux.
    return bool(re.fullmatch(r"docs/releases/[0-9]+\.[0-9]+\.[0-9]+\.json", path))


def non_contract_doc(path):
    return path.endswith(".md") and (
        path == "README.md"
        or path.startswith(("docs/features/", "docs/design/"))
        or path == "docs/DEVELOPMENT-HISTORY.md"
    )


def backend_fast_path(path):
    # These tools have independent inspector-specific checks; no server runtime changes.
    return path in {
        "tools/staging_advance_inspector.py",
        "test/diagnostics/test_staging_advance_inspector.py",
    }


def requires_full(kind, paths, event, head_ref):
    if kind not in {"client", "backend"} or event != "pull_request" or not paths:
        return True
    if not head_ref or head_ref.startswith("version/"):
        return True
    safe = client_fast_path if kind == "client" else backend_fast_path
    return not all(non_contract_doc(path) or safe(path) for path in paths)


def actual_pr_paths(payload):
    pr = payload["pull_request"]
    base, head = pr["base"]["sha"], pr["head"]["sha"]
    for sha in (base, head):
        if not re.fullmatch(r"[0-9a-f]{40}", sha):
            raise ValueError("Invalid PR SHA")
    # Three-dot diff of the actual PR, including both sides of renames.
    result = subprocess.run(
        ["git", "diff", "--name-only", "--no-renames", "-z", base + "..." + head, "--"],
        check=True, capture_output=True,
    )
    return [p.decode("utf-8") for p in result.stdout.split(b"\0") if p]


def main():
    kind = sys.argv[1]
    full = True
    event = os.environ.get("GITHUB_EVENT_NAME", "")
    try:
        if event == "pull_request":
            payload = json.loads(Path(os.environ["GITHUB_EVENT_PATH"]).read_text())
            full = requires_full(kind, actual_pr_paths(payload), event, payload["pull_request"]["head"]["ref"])
    except (KeyError, ValueError, OSError, TypeError, subprocess.SubprocessError):
        print("CI scope: diff/classification unavailable; all checks are required.")
    value = str(full).lower()
    print("CI scope: " + ("FULL" if full else "FAST — unrelated native/load checks are NOT_RUN"))
    with open(os.environ["GITHUB_OUTPUT"], "a", encoding="utf-8") as out:
        out.write("full=" + value + "\n")


if __name__ == "__main__":
    main()
