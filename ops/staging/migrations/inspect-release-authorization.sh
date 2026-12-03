#!/usr/bin/env bash
# Read-only check of the dedicated migration environment. Prints no secrets.
set -euo pipefail

repo="puzzle-duel/puzzle-duel-backend"
environment="pzd-staging-migrations"
command -v gh >/dev/null || { echo "BLOCKED: gh required"; exit 2; }

env_json="$(gh api "repos/$repo/environments/$environment")"
policy_json="$(gh api "repos/$repo/environments/$environment/deployment-branch-policies")"

python3 - "$env_json" "$policy_json" <<'PY'
import json, sys
env = json.loads(sys.argv[1])
policies = json.loads(sys.argv[2])
rules = env.get("protection_rules") or []
names = [item.get("name", "") for item in policies.get("branch_policies") or []]
types = sorted({item.get("type", "") for item in rules})
reviewers = any(item.get("type") == "required_reviewers" for item in rules)
wait = next((item.get("wait_timer") for item in rules if item.get("type") == "wait_timer"), None)
branch_policy = env.get("deployment_branch_policy") or {}
print(f"custom_branch_policies={str(bool(branch_policy.get('custom_branch_policies'))).lower()}")
print(f"protected_branches_only={str(bool(branch_policy.get('protected_branches'))).lower()}")
print(f"required_reviewers={str(reviewers).lower()}")
print(f"wait_timer_minutes={wait if wait is not None else 'absent'}")
print(f"can_admins_bypass={str(bool(env.get('can_admins_bypass'))).lower()}")
print("protection_types=" + ",".join(types))
print("allowed_branches=" + ",".join(names))
exact = all(name.count("/") == 1 and name.startswith("version/") and name.split("/", 1)[1].replace(".", "", 2).isdigit() and name.count(".") == 2 for name in names)
print(f"exact_release_names={'true' if names and exact else 'false'}")
PY
