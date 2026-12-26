#!/usr/bin/env python3
"""Offline paired calibration evidence; ranking is exploratory, not an acceptance gate."""
import argparse
import hashlib
import json
import math
import re
import statistics
from pathlib import Path

DIFFICULTIES = {"easy": 21, "medium": 18, "hard": 15}
BOTS = ("random", "greedy")
SIDES = ("old", "baseline", "candidate")

def distribution(values):
    values = sorted(values)
    if not values:
        raise ValueError("empty distribution")
    return {
        "mean": statistics.mean(values), "median": statistics.median(values),
        "p90": values[math.ceil(.9 * len(values)) - 1],
        "p95": values[math.ceil(.95 * len(values)) - 1],
        "variance": statistics.pvariance(values), "min": values[0], "max": values[-1],
    }

def summarize(path, offset, count, require_plan_digests=False):
    raw = path.read_bytes()
    rows = [json.loads(line) for line in raw.splitlines() if line.strip()]
    if len(rows) != 2 * count:
        raise ValueError(f"{path}: expected {2 * count}, got {len(rows)}")
    first = rows[0]
    difficulty = first["difficulty"]
    profile = {k: first[k] for k in ("densityTrim", "rowReductionBps")}
    for k in ("initialSelector", "diversifyRows"):
        if k in first:
            profile[k] = first[k]
    table = {}
    plans = {}
    for row in rows:
        key = (row["seed"], row["bot"])
        if key in table or row["difficulty"] != difficulty or any(row[k] != v for k, v in profile.items()):
            raise ValueError(f"{path}: duplicate/mixed profile")
        if row["samePlan"] != (profile["rowReductionBps"] == 0 and not profile.get("diversifyRows", False)):
            raise ValueError(f"{path}: unexpected row plan identity")
        if require_plan_digests or "baselinePlanDigest" in row or "candidatePlanDigest" in row:
            pair = (row.get("baselinePlanDigest"), row.get("candidatePlanDigest"))
            if any(not isinstance(d, str) or not re.fullmatch(r"[0-9a-f]{64}", d) for d in pair):
                raise ValueError(f"{path}: missing/invalid plan digest")
            if row["samePlan"] != (pair[0] == pair[1]):
                raise ValueError(f"{path}: plan digest identity")
            if row["seed"] in plans and plans[row["seed"]] != pair:
                raise ValueError(f"{path}: plan differs between bots")
            plans[row["seed"]] = pair
        for side in SIDES:
            game = row[side]
            if game["status"] != "completed" or not 0 <= game["turns"] <= DIFFICULTIES[difficulty] or game["score"] < 0:
                raise ValueError(f"{path}: non-completed/unsafe game {key}/{side}")
        table[key] = row
    expected = {(seed, bot) for seed in range(offset, offset + count) for bot in BOTS}
    if expected != set(table):
        raise ValueError(f"{path}: seed/bot coverage")
    summary = {}
    for side in SIDES:
        per_bot = {}
        margins = []
        for seed in range(offset, offset + count):
            a, b = (table[(seed, bot)][side] for bot in BOTS)
            if a["boardFingerprint"] != b["boardFingerprint"]:
                raise ValueError(f"{path}: bot start diverged")
            margins.append(b["score"] - a["score"])
        for bot in BOTS:
            games = [table[(seed, bot)][side] for seed in range(offset, offset + count)]
            per_bot[bot] = {
                "score": distribution([g["score"] for g in games]),
                "turns": distribution([g["turns"] for g in games]),
                "early": sum(g["turns"] < DIFFICULTIES[difficulty] for g in games),
                "meanWaves": statistics.mean(g["waves"] for g in games),
                "meanRows": statistics.mean(g["rows"] for g in games),
                "meanInitialLegal": statistics.mean(g["initialLegal"] for g in games),
            }
        summary[side] = {**per_bot, "skillWins": sum(m > 0 for m in margins),
                         "skillTies": sum(m == 0 for m in margins),
                         "skillMargin": distribution(margins)}
    old, cand = summary["old"], summary["candidate"]
    def drift(metric):
        return max(abs(math.log(cand[b]["score"][metric] / old[b]["score"][metric])) for b in BOTS)
    mean_drift = drift("mean")
    variance_drift = drift("variance")
    margin_drift = abs(math.log(cand["skillMargin"]["mean"] / old["skillMargin"]["mean"]))
    early_penalty = max(0, max(cand[b]["early"] - old[b]["early"] for b in BOTS)) / count
    win_penalty = max(0, old["skillWins"] - cand["skillWins"]) / count
    paired = {}
    for bot in BOTS:
        bot_rows = [table[(seed, bot)] for seed in range(offset, offset + count)]
        paired[bot] = {
            "scoreDelta": distribution([r["candidate"]["score"] - r["old"]["score"] for r in bot_rows]),
            "turnDelta": distribution([r["candidate"]["turns"] - r["old"]["turns"] for r in bot_rows]),
        }
    old_margins = [table[(seed, "greedy")]["old"]["score"] - table[(seed, "random")]["old"]["score"] for seed in range(offset, offset + count)]
    candidate_margins = [table[(seed, "greedy")]["candidate"]["score"] - table[(seed, "random")]["candidate"]["score"] for seed in range(offset, offset + count)]
    paired["skill"] = {
        "oldWinToCandidateLoss": sum(a > 0 and b < 0 for a, b in zip(old_margins, candidate_margins)),
        "oldWinToCandidateTie": sum(a > 0 and b == 0 for a, b in zip(old_margins, candidate_margins)),
        "marginDelta": distribution([b - a for a, b in zip(old_margins, candidate_margins)])
    }
    # Pre-declared search objective; this is NOT a fairness acceptance threshold.
    objective = mean_drift + .25 * variance_drift + .25 * margin_drift + 2 * early_penalty + 2 * win_penalty
    return {"file": path.name, "sha256": hashlib.sha256(raw).hexdigest(), "difficulty": difficulty,
            "profile": profile, "offset": offset, "count": count, "unsafe": 0,
            "objective": objective, "summary": summary, "paired": paired}

def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--offset", type=int, required=True)
    parser.add_argument("--count", type=int, required=True)
    parser.add_argument("--require-plan-digests", action="store_true")
    parser.add_argument("files", nargs="+", type=Path)
    args = parser.parse_args()
    entries = [summarize(p, args.offset, args.count, args.require_plan_digests) for p in args.files]
    ranked = {d: sorted((e for e in entries if e["difficulty"] == d), key=lambda e: (e["objective"], e["file"])) for d in DIFFICULTIES}
    print(json.dumps({"rankedAcceptance": "OWNER_REVIEW_REQUIRED", "profiles": ranked}, indent=2))

if __name__ == "__main__":
    main()
