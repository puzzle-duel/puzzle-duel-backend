#!/usr/bin/env bash
# Runs as the isolated pzd-staging deploy account. Requires narrowly scoped passwordless sudo ONLY for pzd-staging.service restart/stop; never touches other services.
set -euo pipefail
sha="${1:?commit sha required}"
[[ "$sha" =~ ^[0-9a-f]{40}$ ]] || { echo "invalid commit SHA" >&2; exit 2; }
base="/home/pzd-staging/pzd-staging"
releases="$base/releases"
current="$base/current"
archive="/home/pzd-staging/pzd-staging-release.tgz"
[[ -d "$base" && -d "$releases" && -f "$archive" ]] || { echo "PZD staging host not provisioned" >&2; exit 3; }
[[ ! -L "$base" ]] || { echo "staging base must not be symlink" >&2; exit 3; }
previous="$(readlink -f "$current" || true)"
release="$releases/$sha"
if [[ -e "$release" ]]; then
  echo "release already exists; refusing to overwrite" >&2
  exit 4
fi
mkdir "$release"
cleanup() { rm -f "$archive"; }
trap cleanup EXIT
tar -xzf "$archive" -C "$release" --no-same-owner --no-same-permissions
cd "$release"
test -x /opt/pzd-node26/bin/node
/opt/pzd-node26/bin/node -e 'if (Number(process.versions.node.split(".")[0]) < 26) process.exit(1)'
/opt/pzd-node26/bin/node /opt/pzd-node26/lib/node_modules/npm/bin/npm-cli.js ci --omit=dev --ignore-scripts
ln -sfn "$release" "$base/current.next"
mv -Tf "$base/current.next" "$current"
# PZD-69: enable the owner-approved staging Apple audience without printing staging.env.
# Google audiences, database URL and other keys stay untouched. Production Bundle ID is never written.
ensure_staging_apple_audience() {
  local envfile="$1"
  local expected='app.puzzleduel.puzzleDuelMobile.staging'
  local tmp count
  [[ -f "$envfile" && ! -L "$envfile" ]] || { echo "staging.env missing or unsafe" >&2; return 1; }
  tmp="$(mktemp "${envfile}.pzd69.XXXXXX")"
  chmod 600 "$tmp"
  if ! awk -v expected="$expected" '
    BEGIN { found=0 }
    /^PZD_STAGING_APPLE_AUDIENCES=/ {
      found += 1
      if (found > 1) exit 2
      print "PZD_STAGING_APPLE_AUDIENCES=" expected
      next
    }
    { print }
    END {
      if (found == 0) print "PZD_STAGING_APPLE_AUDIENCES=" expected
    }
  ' "$envfile" > "$tmp"; then
    rm -f "$tmp"
    echo "staging Apple audience update refused" >&2
    return 1
  fi
  count="$(grep -c '^PZD_STAGING_APPLE_AUDIENCES=app.puzzleduel.puzzleDuelMobile.staging$' "$tmp" || true)"
  if [[ "$count" != "1" ]] || grep -Eq '^PZD_STAGING_APPLE_AUDIENCES=.*app\.puzzleduel\.puzzleDuelMobile([^-.]|$)' "$tmp"; then
    rm -f "$tmp"
    echo "staging Apple audience verification failed" >&2
    return 1
  fi
  mv -f "$tmp" "$envfile"
  chmod 600 "$envfile"
  echo "staging Apple audience configured"
}
if ! ensure_staging_apple_audience "$base/staging.env"; then
  echo "staging Apple audience enablement failed; rolling back application release" >&2
  if [[ -n "$previous" && "$previous" == "$releases/"* ]]; then
    ln -sfn "$previous" "$base/current.next"
    mv -Tf "$base/current.next" "$current"
  fi
  exit 10
fi
# PZD-71: enable the owner-approved staging league flag without printing staging.env.
# Production is never written. Other keys stay untouched. Migration 0018 is not applied.
ensure_staging_adaptive_league_flag() {
  local envfile="$1"
  local tmp count keys
  [[ -f "$envfile" && ! -L "$envfile" ]] || { echo "staging.env missing or unsafe" >&2; return 1; }
  tmp="$(mktemp "${envfile}.pzd71.XXXXXX")"
  chmod 600 "$tmp"
  if ! awk '
    BEGIN { found=0 }
    /^PZD_ADAPTIVE_LEAGUE_ENABLED=/ {
      found += 1
      if (found > 1) exit 2
      print "PZD_ADAPTIVE_LEAGUE_ENABLED=true"
      next
    }
    { print }
    END {
      if (found == 0) print "PZD_ADAPTIVE_LEAGUE_ENABLED=true"
    }
  ' "$envfile" > "$tmp"; then
    rm -f "$tmp"
    echo "staging adaptive league flag update refused" >&2
    return 1
  fi
  count="$(grep -c '^PZD_ADAPTIVE_LEAGUE_ENABLED=true$' "$tmp" || true)"
  keys="$(grep -c '^PZD_ADAPTIVE_LEAGUE_ENABLED=' "$tmp" || true)"
  if [[ "$count" != "1" || "$keys" != "1" ]]; then
    rm -f "$tmp"
    echo "staging adaptive league flag verification failed" >&2
    return 1
  fi
  mv -f "$tmp" "$envfile"
  chmod 600 "$envfile"
  echo "staging adaptive league flag configured"
}
if ! ensure_staging_adaptive_league_flag "$base/staging.env"; then
  echo "staging adaptive league flag enablement failed; rolling back application release" >&2
  if [[ -n "$previous" && "$previous" == "$releases/"* ]]; then
    ln -sfn "$previous" "$base/current.next"
    mv -Tf "$base/current.next" "$current"
  fi
  exit 11
fi
# Dedicated pre-provisioned user service. No privileged systemctl, Forest Dash or Caddy mutations.
if ! sudo -n /usr/bin/systemctl restart pzd-staging.service; then
  echo "staging service restart failed" >&2
  if [[ -n "$previous" && -d "$previous" && "$previous" == "$releases/"* ]]; then
    ln -sfn "$previous" "$base/current.next"
    mv -Tf "$base/current.next" "$current"
    sudo -n /usr/bin/systemctl restart pzd-staging.service || true
  fi
  exit 5
fi
# Must be a dedicated loopback-only health endpoint implemented by the staging runtime.
# Node may need a few seconds after systemd reports the restart successful.
# Retry connection-refused as well as HTTP 5xx before declaring the release unhealthy.
if ! curl --fail --silent --show-error --max-time 5 --retry 12 --retry-delay 2 --retry-connrefused http://127.0.0.1:8787/healthz >/dev/null; then
  echo "staging health check failed; rolling back application release" >&2
  if [[ -n "$previous" && "$previous" == "$releases/"* ]]; then
    ln -sfn "$previous" "$base/current.next"
    mv -Tf "$base/current.next" "$current"
    sudo -n /usr/bin/systemctl restart pzd-staging.service || true
  else
    sudo -n /usr/bin/systemctl stop pzd-staging.service || true
  fi
  exit 6
fi
rollback_release() {
  local code="$1"
  local reason="$2"
  echo "$reason" >&2
  if [[ -n "$previous" && "$previous" == "$releases/"* ]]; then
    ln -sfn "$previous" "$base/current.next"
    mv -Tf "$base/current.next" "$current"
    sudo -n /usr/bin/systemctl restart pzd-staging.service || true
  else
    sudo -n /usr/bin/systemctl stop pzd-staging.service || true
  fi
  exit "$code"
}

# PZD-56: internal Node ingress probe — unauthenticated POST must hit auth (401), not 404.
# No credentials, no player/completion mutation. healthz alone is not proof badge sync is reachable.
badge_sync_status="$(curl --silent --show-error --max-time 5 \
  -o /dev/null -w '%{http_code}' \
  -X POST 'http://127.0.0.1:8787/v1/profile/me/badges/practice/sync' \
  -H 'content-type: application/json' \
  -d '{"completions":[]}' || true)"
if [[ "$badge_sync_status" != "401" ]]; then
  rollback_release 7 "badge sync internal route probe failed: expected 401 got ${badge_sync_status:-none}"
fi

# PZD-56: external TLS/Caddy ingress probe against the configured transport origin.
# Never use curl -k. Never confuse JWT issuer (staging.puzzle-duel.app) with transport.
public_origin=""
if [[ -f "$base/staging.env" ]]; then
  public_origin="$(awk -F= '/^PZD_STAGING_PUBLIC_ORIGIN=/{print substr($0, index($0,$2)); exit}' "$base/staging.env" || true)"
  public_origin="${public_origin%\"}"; public_origin="${public_origin#\"}"
  public_origin="${public_origin%\'}"; public_origin="${public_origin#\'}"
fi
if [[ -z "$public_origin" ]]; then
  # Canonical verified transport from SERVER-CONFIG.md (not the JWT issuer).
  public_origin="https://84-13-66-211.sslip.io"
fi
case "$public_origin" in
  https://*) ;;
  *) rollback_release 8 "badge sync external probe refused non-HTTPS origin" ;;
esac
if [[ "$public_origin" == *"staging.puzzle-duel.app"* ]]; then
  rollback_release 8 "badge sync external probe refused JWT issuer as transport origin"
fi
external_status="$(curl --silent --show-error --max-time 15 \
  -o /dev/null -w '%{http_code}' \
  -X POST "${public_origin%/}/v1/profile/me/badges/practice/sync" \
  -H 'content-type: application/json' \
  -d '{"completions":[]}' || true)"
if [[ "$external_status" != "401" ]]; then
  rollback_release 9 "badge sync external TLS ingress probe failed: expected 401 got ${external_status:-none} via ${public_origin} (live Caddy may omit this exact path — operator must update ingress; Caddyfile.example alone does not change live Caddy)"
fi

# PZD-71: unauthenticated league reads must hit auth (401), not 404.
# No credentials, no player mutation. healthz alone is not proof league routes are reachable.
league_standings_status="$(curl --silent --show-error --max-time 5 \
  -o /dev/null -w '%{http_code}' \
  'http://127.0.0.1:8787/v1/tournament/league/standings' || true)"
if [[ "$league_standings_status" != "401" ]]; then
  rollback_release 12 "league standings internal route probe failed: expected 401 got ${league_standings_status:-none}"
fi
league_summit_status="$(curl --silent --show-error --max-time 5 \
  -o /dev/null -w '%{http_code}' \
  'http://127.0.0.1:8787/v1/tournament/league/summit' || true)"
if [[ "$league_summit_status" != "401" ]]; then
  rollback_release 13 "league summit internal route probe failed: expected 401 got ${league_summit_status:-none}"
fi
external_league_status="$(curl --silent --show-error --max-time 15 \
  -o /dev/null -w '%{http_code}' \
  "${public_origin%/}/v1/tournament/league/standings" || true)"
if [[ "$external_league_status" != "401" ]]; then
  rollback_release 14 "league standings external TLS ingress probe failed: expected 401 got ${external_league_status:-none} via ${public_origin}"
fi
# PZD-79 Wombo replay readiness probe (begin)
# No credentials or player mutation: verify the route reaches auth, not XP/schema readiness.
wombo_replay_internal_status="$(curl --silent --show-error --max-time 5 \
  -o /dev/null -w '%{http_code}' \
  -X POST 'http://127.0.0.1:8787/v1/wombo/replay' \
  -H 'content-type: application/json' -d '{}' || true)"
if [[ "$wombo_replay_internal_status" != "401" ]]; then
  rollback_release 15 "Wombo replay internal route probe failed: expected 401 got ${wombo_replay_internal_status:-none}"
fi
wombo_replay_external_status="$(curl --silent --show-error --max-time 15 \
  -o /dev/null -w '%{http_code}' \
  -X POST "${public_origin%/}/v1/wombo/replay" \
  -H 'content-type: application/json' -d '{}' || true)"
if [[ "$wombo_replay_external_status" != "401" ]]; then
  rollback_release 16 "Wombo replay external TLS ingress probe failed: expected 401 got ${wombo_replay_external_status:-none} (operator must verify exact live staging Caddy route)"
fi
# PZD-79 Wombo replay readiness probe (end)
echo "PZD staging deployment healthy: $sha"
