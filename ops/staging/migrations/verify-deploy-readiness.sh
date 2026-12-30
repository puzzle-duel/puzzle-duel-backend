#!/usr/bin/env bash
# DB-read-only staging deployment gate with private on-host backup. The existing manual migration workflow
# alone may plan/apply migrations. No deployment credentials or runtime DSN.
set -euo pipefail
umask 077

fail() { echo "BLOCKED: $1"; exit 1; }
[[ "${GITHUB_REPOSITORY:-}" == 'puzzle-duel/puzzle-duel-backend' ]] || fail "wrong repository"
[[ "${GITHUB_REF:-}" =~ ^refs/heads/version/[0-9]+\.[0-9]+\.[0-9]+$ ]] || fail "exact release branch required"
[[ "${GITHUB_WORKFLOW_REF:-}" == "$GITHUB_REPOSITORY/.github/workflows/staging-cd.yml@$GITHUB_REF" ]] || fail "wrong workflow"
[[ "${GITHUB_RUN_ATTEMPT:-}" == 1 ]] || fail "fresh workflow run required"
[[ "${GITHUB_RUN_ID:-}" =~ ^[0-9]+$ ]] || fail "invalid workflow run ID"
[[ "${GITHUB_SHA:-}" =~ ^[0-9a-f]{40}$ ]] || fail "invalid release SHA"
[[ "$(git rev-parse HEAD)" == "$GITHUB_SHA" ]] || fail "release checkout mismatch"
case "${GITHUB_EVENT_NAME:-}" in
  push) ;;
  workflow_dispatch) [[ "${PZD_DEPLOY_CONFIRMATION:-}" == 'DEPLOY VERIFIED PZD STAGING' ]] || fail "explicit deployment confirmation required" ;;
  *) fail "release push or confirmed manual dispatch required" ;;
esac
[[ -n "${PZD_MIGRATION_HOST:-}" && -n "${PZD_MIGRATION_USER:-}" ]] || fail "dedicated migration environment not provisioned"

required=ops/staging/migrations/required-for-deploy.txt
[[ -s "$required" && ! -L "$required" ]] || fail "required migration manifest missing"
mapfile -t migrations < "$required"
(( ${#migrations[@]} > 0 )) || fail "no required migrations"
previous_number=
for migration in "${migrations[@]}"; do
  [[ "$migration" =~ ^[0-9]{4}_[a-z0-9_]+$ ]] || fail "invalid required migration ID"
  number="${migration:0:4}"
  [[ -z "$previous_number" || "$number" > "$previous_number" ]] || fail "required migrations must be unique and ordered"
  previous_number="$number"
  sql="migrations/staging/$migration.sql"
  verify="migrations/staging/$migration.verify.sql"
  [[ -f "$sql" && -f "$verify" && ! -L "$sql" && ! -L "$verify" ]] || fail "reviewed migration pair missing: $migration"
  python3 ops/staging/migrations/validate-sql.py "$sql" || fail "migration SQL safety validation failed"
done

opts=(-o BatchMode=yes -o StrictHostKeyChecking=yes -o IdentitiesOnly=yes -o ConnectTimeout=10)
remote="$PZD_MIGRATION_USER@$PZD_MIGRATION_HOST"
for migration in "${migrations[@]}"; do
  sql="migrations/staging/$migration.sql"
  verify="migrations/staging/$migration.verify.sql"
  sha="$(sha256sum "$sql" | awk '{print $1}')"
  [[ "$sha" =~ ^[0-9a-f]{64}$ ]] || fail "invalid migration checksum"
  # The numeric suffix separates each migration and the manual migration
  # workflow. All workspaces stay private and immutable on the staging host.
  run_id="$GITHUB_RUN_ID-$GITHUB_RUN_ATTEMPT${migration:0:4}"
  dest="/home/pzd-staging/pzd-staging/migration-runs/$run_id"
  ssh "${opts[@]}" "$remote" "umask 077; mkdir -p /home/pzd-staging/pzd-staging/migration-runs; mkdir '$dest'; chmod 700 '$dest'"
  scp "${opts[@]}" ops/staging/migrations/run.sh "$remote:$dest/runner.sh"
  scp "${opts[@]}" ops/staging/migrations/validate-sql.py "$remote:$dest/validate-sql.py"
  scp "${opts[@]}" "$sql" "$remote:$dest/$migration.sql"
  scp "${opts[@]}" "$verify" "$remote:$dest/$migration.verify.sql"
  # The canonical runner refuses missing history, checksum drift and any
  # verification result other than exact PASS. Never call plan or apply here.
  if ! result="$(ssh "${opts[@]}" "$remote" "bash '$dest/runner.sh' 'verify' '$migration' '$sha' '$run_id'")"; then
    printf '%s\n' "$result"
    fail "migration verification failed: $migration"
  fi
  printf '%s\n' "$result"
  grep -Fxq "Migration $migration: ALREADY APPLIED (checksum matches)" <<< "$result" || fail "migration history proof missing: $migration"
  grep -Fxq 'Post-migration verification: PASS' <<< "$result" || fail "migration verification proof missing: $migration"
  if [[ -n "${GITHUB_STEP_SUMMARY:-}" ]]; then
    printf 'Required migration %s verified at release %s (migration SHA-256 %s).\n' "$migration" "$GITHUB_SHA" "$sha" >> "$GITHUB_STEP_SUMMARY"
  fi
done
# The dedicated backup role takes a full staging-only snapshot after all
# required migrations passed. No migration apply, SQL mutation or runtime DSN.
if ! backup_result="$(ssh "${opts[@]}" "$remote" "bash '$dest/runner.sh' 'backup' '$migration' '$sha' '$run_id'")"; then
  printf '%s\n' "$backup_result"
  fail "staging pre-deploy backup failed"
fi
printf '%s\n' "$backup_result"
grep -Fxq 'Post-migration verification: PASS' <<< "$backup_result" || fail "backup verification missing"
grep -Fxq 'On-host backup archive and checksum: CREATED and ARCHIVE LIST VALID' <<< "$backup_result" || fail "backup archive proof missing"
grep -Fxq 'Staging pre-deploy backup: PASS' <<< "$backup_result" || fail "backup success proof missing"
echo "Staging deployment migration readiness: PASS ($GITHUB_SHA)"
