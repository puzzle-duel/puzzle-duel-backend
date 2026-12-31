#!/usr/bin/env bash
# Explicit Oracle staging operator installation; never called by CD.
set -euo pipefail
umask 077
[[ "$(id -u)" == 0 ]] || { echo 'Run as root on isolated staging'; exit 1; }
base=/home/pzd-staging/pzd-staging
service=pzd-celestial-manifest.service
timer=pzd-celestial-manifest.timer
systemctl is-active --quiet pzd-staging.service
test -f "$base/current/tools/prepare-celestial-week.mts"
work=$(mktemp -d)
trap 'rm -rf -- "$work"' EXIT
cat >"$work/pzd-celestial-manifest" <<'RUN'
#!/usr/bin/env bash
set -euo pipefail
umask 077
base=/home/pzd-staging/pzd-staging
node=/opt/pzd-node26/bin/node
cd "$base/current"
week=$( "$node" --env-file="$base/staging.env" --experimental-strip-types --input-type=module -e '
import { rankedCelestialActivation } from "./src/tournament/ruleset/ranked-celestial-flag.mts";
import { celestialWeekStart } from "./src/tournament/uat/celestial-week-preparation.mts";
const activation=rankedCelestialActivation();
const today=new Date().toISOString().slice(0,10);
if (!activation.enabled || activation.fromUtcDate>today || (process.env.PZD_STAGING_CELESTIAL_SCHEMA_BRIDGE_ENABLED !== undefined && process.env.PZD_STAGING_CELESTIAL_SCHEMA_BRIDGE_ENABLED !== "false") || !process.env.PZD_CELESTIAL_ROW_PLAN_KEY_FILE) process.exit(2);
const monday=celestialWeekStart(today);
console.log(new Date(Date.parse(monday+"T00:00:00Z")+7*86400000).toISOString().slice(0,10));
')
[[ "$week" =~ ^[0-9]{4}-[0-9]{2}-[0-9]{2}$ ]]
exec "$node" --env-file="$base/staging.env" --experimental-strip-types tools/prepare-celestial-week.mts "--week=$week" "--confirm=PREPARE pzd_staging $week"
RUN
cat >"$work/$service" <<'UNIT'
[Unit]
Description=Puzzle Duel Celestial next UTC week manifest preparation
After=network.target postgresql.service

[Service]
Type=oneshot
User=pzd-staging
WorkingDirectory=/home/pzd-staging/pzd-staging/current
ExecStart=/usr/local/sbin/pzd-celestial-manifest
UMask=0077
NoNewPrivileges=true
PrivateTmp=true
TimeoutStartSec=180
UNIT
cat >"$work/$timer" <<'UNIT'
[Unit]
Description=Prepare Puzzle Duel next UTC week automatically

[Timer]
OnCalendar=*-*-* 01:00:00 UTC
OnCalendar=*-*-* 13:00:00 UTC
Persistent=true
Unit=pzd-celestial-manifest.service

[Install]
WantedBy=timers.target
UNIT
# Refuse silent changes to pre-existing local operator configuration.
for entry in "pzd-celestial-manifest:/usr/local/sbin/pzd-celestial-manifest" "$service:/etc/systemd/system/$service" "$timer:/etc/systemd/system/$timer"; do
  name=${entry%%:*}; dest=${entry#*:}
  if [[ -e "$dest" || -L "$dest" ]]; then
    [[ -f "$dest" && ! -L "$dest" ]] && cmp -s "$work/$name" "$dest" || { echo "BLOCKED: existing $dest differs"; exit 1; }
  fi
done
install -o root -g root -m 0755 "$work/pzd-celestial-manifest" /usr/local/sbin/pzd-celestial-manifest
install -o root -g root -m 0644 "$work/$service" "/etc/systemd/system/$service"
install -o root -g root -m 0644 "$work/$timer" "/etc/systemd/system/$timer"
systemd-analyze verify "/etc/systemd/system/$service" "/etc/systemd/system/$timer"
systemctl daemon-reload
# Same reviewed tool verifies all 42 plans, and returns pinned digests on retry.
systemctl start "$service"
systemctl start "$service"
systemctl enable --now "$timer"
systemctl is-enabled "$timer"
systemctl is-active "$timer"
systemctl list-timers --all "$timer" --no-pager
journalctl -u "$service" -n 12 --no-pager
echo "CELESTIAL MANIFEST TIMER: INSTALLED"
