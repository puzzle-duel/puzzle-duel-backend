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
# Roll back both the release pointer and private config, in that order of
# safety: restore config before restarting the previous release.
switched=0
envfile="$base/staging.env"
env_backup=""
env_tmp=""
cleanup() {
  local code=$?
  trap - EXIT
  set +e
  if (( code != 0 )); then
    if [[ -n "$env_backup" && -f "$env_backup" ]]; then
      if ! mv -f "$env_backup" "$envfile"; then
        echo "staging environment restore failed; service stopped" >&2
        sudo -n /usr/bin/systemctl stop pzd-staging.service
        rm -f "$archive" "$env_tmp"
        exit "$code"
      fi
    fi
    if (( switched )); then
      if [[ -n "$previous" && -d "$previous" && "$previous" == "$releases/"* ]]; then
        ln -sfn "$previous" "$base/current.next"
        mv -Tf "$base/current.next" "$current"
        sudo -n /usr/bin/systemctl restart pzd-staging.service
      else
        sudo -n /usr/bin/systemctl stop pzd-staging.service
      fi
    fi
  fi
  rm -f "$archive" "$env_backup" "$env_tmp"
  exit "$code"
}
trap cleanup EXIT
tar -xzf "$archive" -C "$release" --no-same-owner --no-same-permissions
cd "$release"
test -x /opt/pzd-node26/bin/node
/opt/pzd-node26/bin/node -e 'if (Number(process.versions.node.split(".")[0]) < 26) process.exit(1)'
/opt/pzd-node26/bin/node /opt/pzd-node26/lib/node_modules/npm/bin/npm-cli.js ci --omit=dev --ignore-scripts
# PZD-79: fresh migration verification and private backup already passed
# in the protected staging CD job. Prepare the current and next UTC week
# under the runtime identity, without deleting any existing pins or claims.
prepare_staging_v2() {
  local node=/opt/pzd-node26/bin/node
  local values week next pin final
  final=core-001.v3.celestial-flow.geometric.v2
  [[ -f "$envfile" && ! -L "$envfile" && "$(stat -c %a "$envfile")" == 600 &&
     "$(stat -c %u "$envfile")" == "$(id -u)" ]] || return 1
  values="$("$node" --env-file="$envfile" --experimental-strip-types --input-type=module -e '
    import { rankedCelestialActivation } from "./src/tournament/ruleset/ranked-celestial-flag.mts";
    import { isNodeEnvProductionHardDeny } from "./src/tournament/auth/ranked-feature-gate.mts";
    import { celestialWeekStart } from "./src/tournament/uat/celestial-week-preparation.mts";
    const env = process.env;
    if (isNodeEnvProductionHardDeny() || env.PZD_RUNTIME_PROFILE !== "staging" ||
        env.PZD_STAGING_TOURNAMENT_ENABLED !== "true" ||
        (env.PZD_STAGING_CELESTIAL_SCHEMA_BRIDGE_ENABLED !== undefined &&
         env.PZD_STAGING_CELESTIAL_SCHEMA_BRIDGE_ENABLED !== "false")) process.exit(2);
    const current = celestialWeekStart(new Date().toISOString().slice(0,10));
    const next = new Date(Date.parse(current+"T00:00:00Z")+7*86400000).toISOString().slice(0,10);
    const active = rankedCelestialActivation();
    if (env.PZD_RANKED_CELESTIAL_FLOW_RULES && !active.enabled) process.exit(2);
    if (active.enabled && active.fromUtcDate > current) process.exit(2);
    const pin = active.enabled && active.rulesVersion === "core-001.v3.celestial-flow.geometric.v2" ? active.fromUtcDate : current;
    console.log(current, next, pin);
  ')" || return 1
  read -r week next pin <<< "$values"
  [[ "$week" =~ ^[0-9]{4}-[0-9]{2}-[0-9]{2}$ && "$next" =~ ^[0-9]{4}-[0-9]{2}-[0-9]{2}$ &&
     "$pin" =~ ^[0-9]{4}-[0-9]{2}-[0-9]{2}$ ]] || return 1
  "$node" --env-file="$envfile" --experimental-strip-types tools/prepare-celestial-week.mts "--week=$week" "--confirm=INITIALIZE pzd_staging $week" --initialize-current-week || return 1
  "$node" --env-file="$envfile" --experimental-strip-types tools/prepare-celestial-week.mts "--week=$next" "--confirm=PREPARE pzd_staging $next" || return 1
  # No date race across UTC week rollover while preparing the two weeks.
  [[ "$week" == "$("$node" --experimental-strip-types --input-type=module -e 'import {celestialWeekStart} from "./src/tournament/uat/celestial-week-preparation.mts";console.log(celestialWeekStart(new Date().toISOString().slice(0,10)))')" ]] || return 1
  env_tmp="$(mktemp "${envfile}.v2.XXXXXX")"
  chmod 600 "$env_tmp"
  awk -v rules="$final" -v date="$pin" '
    /^PZD_RANKED_CELESTIAL_FLOW_RULES=/ { if (++r > 1) exit 2; print "PZD_RANKED_CELESTIAL_FLOW_RULES=" rules; next }
    /^PZD_RANKED_CELESTIAL_FLOW_FROM_UTC_DATE=/ { if (++d > 1) exit 2; print "PZD_RANKED_CELESTIAL_FLOW_FROM_UTC_DATE=" date; next }
    { print }
    END { if (r == 0) print "PZD_RANKED_CELESTIAL_FLOW_RULES=" rules; if (d == 0) print "PZD_RANKED_CELESTIAL_FLOW_FROM_UTC_DATE=" date }
  ' "$envfile" > "$env_tmp" || return 1
  "$node" --env-file="$env_tmp" --experimental-strip-types --input-type=module -e '
    import { rankedCelestialActivation } from "./src/tournament/ruleset/ranked-celestial-flag.mts";
    const active=rankedCelestialActivation();
    if(!active.enabled || active.rulesVersion!=="core-001.v3.celestial-flow.geometric.v2" || active.fromUtcDate!==process.argv[1]) process.exit(2);
  ' "$pin" || return 1
  env_backup="$(mktemp "${envfile}.rollback.XXXXXX")"
  if ! cp -p "$envfile" "$env_backup"; then rm -f "$env_backup"; env_backup=""; return 1; fi
  mv -f "$env_tmp" "$envfile" || return 1
  env_tmp=""
  echo "Staging Geometric V2 configured from UTC week $pin"
}
if ! prepare_staging_v2; then
  echo "staging V2 initialization blocked; no live release switch" >&2
  exit 15
fi
ln -sfn "$release" "$base/current.next"
mv -Tf "$base/current.next" "$current"
switched=1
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
if ! ensure_staging_apple_audience "$envfile"; then
  echo "staging Apple audience enablement failed; rolling back application release" >&2
  exit 10
fi
# League is part of the application. Old staging.env values are ignored by
# the new runtime; keep the existing file untouched for rollback compatibility.
# Dedicated pre-provisioned user service. No privileged systemctl, Forest Dash or Caddy mutations.
if ! sudo -n /usr/bin/systemctl restart pzd-staging.service; then
  echo "staging service restart failed" >&2
  exit 5
fi
# Must be a dedicated loopback-only health endpoint implemented by the staging runtime.
# Node may need a few seconds after systemd reports the restart successful.
# Retry connection-refused as well as HTTP 5xx before declaring the release unhealthy.
if ! curl --fail --silent --show-error --max-time 5 --retry 12 --retry-delay 2 --retry-connrefused http://127.0.0.1:8787/healthz >/dev/null; then
  echo "staging health check failed; rolling back application release" >&2
  exit 6
fi
rollback_release() {
  local code="$1"
  local reason="$2"
  echo "$reason" >&2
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
echo "PZD staging deployment healthy: $sha"
