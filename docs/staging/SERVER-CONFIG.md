# Puzzle Duel — Oracle staging server configuration (source of truth)


## PZD-79 required migration-before-deploy gate — owner approved 2026-12-27

- The release candidate must include the full stacked backend source (PR #123 ancestor plus final #126). **Do not merge the intermediate PR by itself into `version/0.0.10`**, because the old version-push CD could deploy partial source without the new gate. Retarget the final candidate directly to the release branch, check the full diff and CI on the release base, and preserve both head ancestries in the merge.
- `staging-cd.yml` runs ordinary source verification on release pushes. Before the deploy job, the dedicated `pzd-staging-migrations` job reads `ops/staging/migrations/required-for-deploy.txt` in order, invokes the existing host migration runner in **verify** mode only, checks the applied history's exact source SQL checksum and exact verification PASS. Missing/unapplied/wrong-checksum/invalid-index/transport/error/skipped gate blocks the deploy job and its credentials. Required list currently contains 0019 then 0020; add future runtime-required migrations to the list with their reviewed SQL and verify twins. Do not rewrite applied source SQL. No product flag, automatic migration, backup during verification or direct operator SSH added.
- After release integration, use the separate **manual** staging database migration workflow: plan each required migration; if not applied, explicitly authorize apply (the existing runner creates and validates the private backup, applies a transaction and records checksum), then verify. If already applied, verify the matching checksum and schema only; do not reapply. Stop on drift. A blocked first CD attempt is expected while a migration is absent. After both verify, start a **fresh** staging CD dispatch on the exact same release branch with confirmation `DEPLOY VERIFIED PZD STAGING`; no rerun can reuse old readiness. Deployment rechecks the release branch tip before accessing the host. Verify the actual deployed SHA, HTTPS health and authenticated route smoke tests. The separately authorized whole-week ranked preparation/activation follows; package release notes must cite real staging evidence.
- Approval in this record covers the new release guard and requested sequencing; the live migration workflow still requires its exact apply confirmation and protected environment approval. No migration, schema mutation, deploy, activation or device package was executed while implementing the guard.

## PZD-79 final game epoch — staging release preflight (2026-12-27)

Source candidate is integrated; **not a live activation or deployment authorization**. No game-feature flag added. New Practice/Wombo use final identities without product opt-in; Tournament is server-authoritative. The existing staging-only exact version pin must be `PZD_RANKED_CELESTIAL_FLOW_RULES=core-001.v3.celestial-flow.geometric.v2` with `PZD_RANKED_CELESTIAL_FLOW_FROM_UTC_DATE` an operator-authorized UTC Monday. Preserve `PZD_RUNTIME_PROFILE=staging`, `PZD_STAGING_TOURNAMENT_ENABLED=true`, production deny and TLS/auth/observability protections. Prepare seven homogeneous unpinned days (42 private row plans) using the reviewed whole-week preparation tool **before** enabling the epoch; do not overwrite pinned days or strip existing obstacles from stored snapshots. If an active/pinned week prevents cutover, record blocker and request explicit owner decision; no unauthorized reset. Wombo v4 requires staging migrations **0019 (Wombo completion/append-only grants) then 0020 (v4 replay uniqueness)**, each applied and verified before deployment. Neither migration pair was present on the previous `version/0.0.10` tip; check the live migration ledger in plan mode, never assume or repeat an application. Verify actual client capability/board contract, zero obstacles, all three modes, exact proof/receipt and Log Gönder 201 + reportId / Inspector on both device packages, same source/configuration. Distribution/manual migration/deploy approvals are separate.

**Updated:** 2026-11-22  
**Environment:** staging only — not production  
**Canonical file:** `puzzle-duel-backend/docs/staging/SERVER-CONFIG.md`  
**Release branch currently in use:** `version/0.0.2`

> READ THIS FIRST before asking for the staging server/IP/domain, issuing an iOS build command, or changing the staging deployment. Never guess a hostname. The configured name `staging.puzzle-duel.app` is **NOT a working public endpoint** at the last verified check.

## 1. Fixed server inventory

| Item | Recorded value | Evidence / caveat |
| --- | --- | --- |
| Cloud | Oracle Cloud Infrastructure (OCI), ARM A1.Flex VM | Existing operator environment |
| VM hostname | `forest-dash-vnic` | Observed Oracle SSH prompt |
| Public IPv4 | **`84.13.66.211`** | Reached on TCP/443 from Mac; IP can change if OCI networking changes |
| OS | Ubuntu 24.04 | Existing provisioning context; verify after OS changes |
| Dedicated Linux account | `pzd-staging` | Separate from Forest Dash |
| Account home | `/home/pzd-staging` | Deployment script |
| Root deployment directory | `/home/pzd-staging/pzd-staging` | Deployment script |
| Active code symlink | `/home/pzd-staging/pzd-staging/current` | Deployment script |
| Immutable releases | `/home/pzd-staging/pzd-staging/releases/<full-commit-sha>` | Deployment script |
| Deployment archive | `/home/pzd-staging/pzd-staging-release.tgz` | Deployment script |
| Runtime env file | `/home/pzd-staging/pzd-staging/staging.env` (private; mode 0600) | Do not print or commit secret values |
| Node executable | `/opt/pzd-node26/bin/node` (Node 26) | systemd and deploy scripts |
| systemd unit | `pzd-staging.service` | Dedicated staging service |
| Node binding | **`127.0.0.1:8787`** — loopback only | `src/staging/staging-server.mts` |
| Database | Local PostgreSQL 18, database **`pzd_staging`** | Isolated; actual credentials private |
| DB URL config name | `PZD_STAGING_DATABASE_URL` | Must refer to localhost and DB `pzd_staging` |
| Forest Dash | Separate co-resident application | **DO NOT** restart/change its service, DB, Caddy routing, or files as part of a Puzzle Duel deploy |

**Mac vs Oracle:** `127.0.0.1:8787` works **only on the Oracle VM**, not in macOS/iPhone. `systemctl`, `/etc/caddy/Caddyfile`, `journalctl` are Linux-server commands. Execute them inside the Oracle SSH session, not in the Mac shell.

## 2. Network and HTTPS: CURRENT BLOCKER

- **Actual server address:** `84.13.66.211`. This is the fixed reference for the present VM; do not ask for it again.
- **`staging.puzzle-duel.app` is a proposed/configured hostname, not a deployed/verified domain.** The Mac test `curl https://staging.puzzle-duel.app/healthz` returned `Could not resolve host` on 2026-11-22.
- Mac test `curl -vk https://84.13.66.211/healthz`: TCP/443 connected, **TLS handshake failed** with `tlsv1 alert internal error`.
- Mac test `curl --resolve staging.puzzle-duel.app:443:84.13.66.211 https://staging.puzzle-duel.app/healthz`: same TLS handshake failure. DNS-only bypass did **not** fix TLS.
- A live Caddy hostname was found later in this same revision; see section 2A. Public HTTPS health/TLS has not yet been verified. **Do not use `https://staging.puzzle-duel.app` or `https://84.13.66.211` as if it worked.**
- Existing `ops/staging/Caddyfile.example` is a **template**, not evidence that the live `/etc/caddy/Caddyfile` includes that site. Existing HTTPS/Forest Dash routing must be inspected read-only on the VM before changes.
- The Flutter `GuestAuthClient` **requires HTTPS**. It also checks the JWT `iss` claim `https://staging.puzzle-duel.app`, matching backend staging guest issuer. If adopting a real IP-based or alternate-domain HTTPS origin, explicitly review trusted TLS certificate, public ingress, and issuer config/contract; changing a `--dart-define` alone is not sufficient.
- Never bind port 8787 to the public interface or expose it directly to the internet as a workaround.
- **Decision outstanding:** configure a secure public HTTPS ingress for this Oracle IP, without modifying Forest Dash routes. When functional, record the verified public origin here AND in the client companion document.

## 2A. LIVE CADDYFILE FOUND — 2026-11-22 (operator output)

The operator read **`/etc/caddy/Caddyfile`** on `forest-dash-vnic`; this is the **actual live hostname** rather than the earlier unverified sample:

```caddyfile
:80 {
    root * /var/www/forest-dash

    handle /ws {
        reverse_proxy 127.0.0.1:3001
    }

    handle {
        try_files {path} /index.html
        file_server
    }
}

84-13-66-211.sslip.io {
    reverse_proxy 127.0.0.1:8787
}
```

- **Configured Puzzle Duel staging public hostname:** `84-13-66-211.sslip.io`
- **Verified HTTPS API origin:** `https://84-13-66-211.sslip.io` — Mac external /healthz passed with trusted TLS on 2026-11-22.
- `staging.puzzle-duel.app` is **NOT** the live Caddy hostname. It appears in app/backend code as a **JWT issuer identifier**, which can remain independent of the HTTPS connection origin as long as both sides expect the same issuer.
- **Do not replace or erase the `:80` Forest Dash block**. Its HTTP paths and websocket proxy target `127.0.0.1:3001` are separate from Puzzle Duel.
- DNS/HTTP/TLS smoke test on the Mac (not Oracle): `curl -i --connect-timeout 5 --max-time 12 https://84-13-66-211.sslip.io/healthz`. Expect `200` with a trusted certificate. Do not use `-k` as evidence that iOS will trust TLS.
- That Mac test succeeded on 2026-11-22; see external verification below.

### External HTTPS verification — PASS (2026-11-22, Mac)

The operator ran `curl -i --connect-timeout 5 --max-time 12 https://84-13-66-211.sslip.io/healthz` **without `-k`** and obtained:

```text
HTTP/2 200
server: Caddy
content-type: application/json
x-request-id: 65fafbc00cb4ff3dc4c14bf2eeeaa713
{"status":"ok","service":"pzd-staging-bootstrap"}
```

**VERIFIED PUBLIC STAGING HTTPS ORIGIN: `https://84-13-66-211.sslip.io`**. TLS validation and the public `/healthz` route pass from Mac. This does not by itself verify guest auth, tournament endpoints, iPhone TLS, or a full cold-start UAT.

## 3. Server runtime configuration — names, not secret values

`src/staging/staging-server.mts` validates:
- `PZD_RUNTIME_PROFILE=staging`
- `PZD_RANKED_HTTP_ENABLED` must **not** be `true` (global production ranked mode is forbidden in staging)
- `PZD_STAGING_HOST=127.0.0.1` (or unset, defaults to loopback)
- `PZD_STAGING_PORT=8787` (or unset)
- `PZD_STAGING_DATABASE_URL` must exist and target local `pzd_staging`
- `PZD_STAGING_GUEST_AUTH_ENABLED=true` required when `PZD_STAGING_TOURNAMENT_ENABLED=true`
- `PZD_STAGING_GUEST_SIGNING_KEY_FILE` and `PZD_STAGING_GUEST_SIGNING_KID` are staging guest signer configuration; values must remain private where appropriate
- `PZD_F2B_PROVENANCE_KEY` is tournament provenance configuration; do not expose value
- `PZD_UAT_APPLY_MIGRATIONS=1` is forbidden: migrations are NEVER automatic on startup/deployment

The last observed local route test on the Oracle VM:
```text
POST http://127.0.0.1:8787/v1/diagnostics/reports
(no Authorization or session secret)
HTTP/1.1 401 Unauthorized
{"error":"UNAUTHENTICATED"}
```
This proves the endpoint was mounted/reached, **not** that authenticated report submission or public HTTPS works. Staging tournament leaderboards and profile require authenticated session/access.

## 4. GitHub deployment — backend only

| Item | Value |
| --- | --- |
| Repository | `puzzle-duel/puzzle-duel-backend` |
| Automatic deployment branches | Every backend `version/**` **push** |
| Workflow | `.github/workflows/staging-cd.yml` |
| GitHub environment | `pzd-staging` |
| Predeploy gate | Node 26 typecheck, staging tests, shell checks |
| Deploy target | OCI via pinned-host SSH and dedicated `pzd-staging` |
| Secret **names** (values never committed) | `PZD_STAGING_HOST`, `PZD_STAGING_USER`, `PZD_STAGING_SSH_PRIVATE_KEY`, `PZD_STAGING_SSH_KNOWN_HOSTS` |
| Deploy operation | SHA-keyed release → `current` symlink → restart only `pzd-staging.service` → local `/healthz` |
| Failure handling | Roll back symlink and restart staging service; **database migrations are not rolled back** |
| CD approvals | The workflow and remote script no longer require the old repository variable/approval sentinel; verify GitHub environment settings independently |
| Confirmed successful CD | `version/0.0.2` SHA `a3b0d34b685c73e582c2a7ebd945d935c1c9f574`; Actions run `45003923513` |
| Last documented backend diagnostic change | Request-ID correlation to `/home/pzd-staging/pzd-staging/http-diagnostics.log` |

Workflow URL: https://github.com/puzzle-duel/puzzle-duel-backend/actions/workflows/staging-cd.yml

**Important:** A push to the CLIENT repository does not automatically trigger backend staging CD. A backend `version/**` push triggers backend CD. Documentation-only backend version-branch pushes also currently trigger deployment.

## 5. Server checks: run ON ORACLE (not on Mac)

Connect from the Mac using the existing SSH key/account configuration:
```sh
ssh pzd-staging@84.13.66.211
```
Then check:
```sh
hostname
systemctl status pzd-staging.service --no-pager -l
readlink -f /home/pzd-staging/pzd-staging/current
curl -i --max-time 5 http://127.0.0.1:8787/healthz
curl -sS -i -X POST http://127.0.0.1:8787/v1/diagnostics/reports -H 'Content-Type: application/json' -d '{}'
tail -n 50 /home/pzd-staging/pzd-staging/http-diagnostics.log
```
No-auth `/v1/diagnostics/reports` returning `401` is expected; `201` needs valid auth, writer/session secret, and valid events payload.

With an **authorized VM administrator** (not the unprivileged Mac shell):
```sh
sudo systemctl status caddy --no-pager -l
sudo caddy validate --config /etc/caddy/Caddyfile
sudo grep -nE 'staging|84\.13\.66\.211|reverse_proxy|tls' /etc/caddy/Caddyfile
```
Read-only checks first; do **not** restart Caddy or change Forest Dash without evaluating shared-host impact. The `pzd-staging` account may lack permission to read `journalctl -u`, which does not mean service failure. The private log file above is an alternative.

## 6. Client/iOS staging counterpart

See `puzzle-duel-client/docs/staging/SERVER-CONFIG.md` on `version/0.0.2`.

- Flutter staging startup must always use the **TournamentUatApp** with backend-backed leaderboard.
- The historical Easy/Medium/Hard standalone offline home has been removed from the `version/0.0.2` release entrypoint; **never** direct owner to build the old offline-only shell.
- `PZD_STAGING_BASE_URL` must be a **verified HTTPS origin**, not just this VM's public IP and not a hostname whose DNS/TLS is broken.
- iOS builds are **local on the owner's Mac** and run on physical device `00008160-001C5C993E80000A`.
- Client iOS CI is separate from a local signed on-device build.

## 7. Safety, restrictions, and unknowns

- No passwords, tokens, TLS private keys, SSH keys, DSNs, signing keys, or session secrets in Git.
- Production ranked mode stays off; do not run migrations/reset staging data casually.
- No changes to board mechanics, game engine, animations, or established tournament look and feel to fix infrastructure.
- Do not call this setup externally healthy until real DNS/IP HTTPS TLS, iOS guest auth, and tournament/leaderboard requests are verified end-to-end.
- **Still unverified from repo/observed outputs:** live `/etc/caddy/Caddyfile`, TLS certificate/SNI configuration, public domain ownership, OCI inbound firewall rules, configured HTTPS external origin, and exact secret values. Inspect on Oracle; do not invent.

## 8. Provider auth / Google staging (2026-11-25)

- Deployed code SHA **`b340f7d1cc63bab2cbdc96dd1c5907f267a697ec`** (PR #74 CD run `45605645083`) — **verified** via `readlink` on Oracle.
- Guest auth remains healthy (`POST /v1/auth/guest` → 201).
- Provider routes **not mounted**: migrations `0005`/`0006`/`0007` not applied; `PZD_STAGING_GOOGLE_AUDIENCES` missing → challenge returns **404**.
- Exact owner plan: `docs/staging/PZD-26-GOOGLE-STAGING-READINESS.md`. Do not apply migrations or edit `staging.env` without owner approval.

## 8B. PZD-69 staging Apple audience (2026-12-21)

Owner approved enabling Sign in with Apple on staging only:

```text
PZD_STAGING_APPLE_AUDIENCES=app.puzzleduel.puzzleDuelMobile.staging
```

`ops/staging/deploy-remote.sh` writes that exact key into private `staging.env` during authorized `version/**` CD, without printing other env values, then restarts only `pzd-staging.service`. Production Bundle ID `app.puzzleduel.puzzleDuelMobile` is rejected at staging startup and is never written. Google audiences, accounts, XP, records and tournament data are unchanged. Empty Apple audiences keep Apple fail-closed (`PROVIDER_CONFIG_MISSING` / HTTP 503 `AUTH_UNAVAILABLE`).

## 8C. PZD-71 permanent league (owner 2026-12-27)

League has no runtime environment flag. The staged application always uses the league lifecycle after migration 0018 and the required policy/season are ready; missing schema/season and unauthorized requests fail closed. The legacy environment entry is ignored by the new runtime and left untouched for release rollback compatibility; do not add it to a new configuration. Existing migration/activation and verified-login guards remain. Do not rerun 0018 or change staging data solely to remove the flag.

## 8A. PZD-61 public profile / provider photo (2026-12-06 scope)

Binding product revision (Jira PZD-61, 2026-12-06): **no in-app avatar picker/upload**. Photo is **read-only Google OIDC `picture`** when consent + gates pass; Apple-only / missing / invalid → omit URL (client shows neutral person icon).

- Active account-scoped routes: `GET/PATCH /v1/profile/me/public-settings`, `DELETE /v1/profile/me/public-data`, `GET /v1/profile/support`, `GET /v1/players/{publicId}/profile`, `POST .../reports`, `PUT/DELETE .../block`, `GET /v1/moderation/reports`, `POST /v1/moderation/reports/{reportId}/resolve`.
- **Retired fail-closed** (always `410 AVATAR_RETIRED`, even if obsolete UGC flags remain enabled): `PUT/DELETE /v1/profile/me/avatar`, `GET /v1/players/{publicId}/avatar`, `GET /v1/moderation/avatars`, pending/resolve avatar moderation routes.
- PATCH never accepts `avatarKey`, `providerPhotoUrl`, `photoUrl`, or `avatarUrl`. Nickname, showcase, and visibility consent remain editable with optimistic `profileRevision`. `acceptVisibilityTerms:false` atomically clears `terms_version`, bumps `profile_revision`, and hides the public provider photo (stored URL metadata is retained).
- Additive nullable `provider_photo_url` is prepared as migration **`0013_provider_photo_url`**. **Do not apply without owner authorization.** Migration **`0012` must not be rewritten, reapplied, or dropped.**
- Google picture sync runs **after** the auth transaction releases its pool connection (login/recover/link/continue). Soft-sync is fail-soft, bounded by `PROVIDER_PHOTO_SYNC_TIMEOUT_MS` (1.5s), abandons late `pool.connect()` completions (destroy, no mutation), and never breaks auth. Apple login never clears a linked Google photo URL.
- Provider photo publication requires stored `terms_version === pzd-61-provider-photo-visibility-v1` (`PROVIDER_PHOTO_VISIBILITY_TERMS_VERSION`). Legacy avatar-era consent never authorizes photos even if nickname/showcase consent is otherwise accepted.
- Inspector route labels stay `public_profile`, `public_profile_avatar` (retired paths), `public_profile_report`, `public_profile_block`. No public id, nickname, photo URL, subject, or token is logged. `AVATAR_RETIRED` is allowlisted.
- `PZD_PUBLIC_PROFILE_ENABLED` defaults off. Routes and leaderboard identity exist only when it is exactly `true`.
- `PZD_AVATAR_UGC_ENABLED` and `PZD_AVATAR_QUARANTINE_DIR` are **obsolete for product acceptance**. Leave unset. Upload routes stay retired regardless.
- Nickname 3–20 and 7-day cooldown remain. Bundled avatar catalogue selection and gallery UGC caps are superseded.
- Oracle storage evaluation, 2026-12-03, from this config only. No SSH and no new service. The host is one ARM A1.Flex VM at `84.13.66.211` with local disk and Caddy. No OCI Object Storage bucket, namespace, or PAR is documented. A private directory is usable only when `PZD_AVATAR_QUARANTINE_DIR` is an absolute path: mode `0700` directories and `0600` JPEG files, keys `sha256(player)/random`, no static route and no `bytea`. Hard cap is 96 KiB per custom avatar, so 10k / 100k / 1m custom avatars are about 0.9 / 9.2 / 92 GiB plus one replaced object. Boot-volume free space is not in this document, so remaining capacity was not measured. No directory backup or snapshot is documented. Orphan files are removable by `sweepUnreferencedAvatarFiles`; replace, reject, and purge delete their own keys. UGC stays disabled until the owner sets the path, confirms free space, and a backup.
- `PZD_VISIBILITY_TERMS_VERSION` is unset. The provisional token `pzd-61-provisional-visibility-v1` is not accepted. Mutations return `TERMS_REQUIRED` until the owner sets the provider-photo wording below.
- **Staging activation order (exact; do not reorder):** (1) deploy backend+client code that includes provider-photo gates; (2) owner-authorized plan/apply of `0012` then `0013` on `pzd_staging` only; (3) set `PZD_VISIBILITY_TERMS_VERSION=pzd-61-provider-photo-visibility-v1` in private `staging.env` (mode `0600`); (4) set `PZD_PUBLIC_PROFILE_ENABLED=true`; (5) restart staging service; (6) verified players must re-accept terms before nickname/showcase/photo publish. Leave UGC flags unset. No automatic apply/restart from this document.
- `PZD_MODERATOR_PLAYER_IDS` and `PZD_SUPPORT_CONTACT` are unset. Resolution and support stay closed.
- Guests receive `403 RANKED_AUTH_REQUIRED` on every public-profile route. Practice profile is unchanged.
- Transport origin is unchanged: `https://84-13-66-211.sslip.io`. Issuer remains `https://staging.puzzle-duel.app`.
- **PZD-73 (2026-12-22):** `GET /v1/players/{publicId}/profile` may include additive `competition` `{ weekStart, state, weeklyScore, leagueRank, summitRank }` when adaptive league is enabled and visibility consent is current. Values are server-authoritative. Missing membership yields null ranks/score. No new route, migration, or env flag. League standings enrichment now preserves `zone` and replaces `self` with the same public identity row used in `rows`, without internal `playerId`. Staging runtime after PR #118: PZD-73 code merge `8088b4dfbd48a0610d73e9f47d57cb6da6aae715`, CD 51086946578 healthy; current healthy SHA after SERVER-CONFIG note `ec2b570b7651bea2e24d3adffd505b7060952b43`, CD 51087906348. Deploy backend before a client that displays competition fields; older clients ignore the additive object.

### Owner approval package (not executed)

Nothing in this package was applied. Flags stay unset and migration `0012` stays unapplied.

Independent read of environment `pzd-staging-migrations` on 2026-12-03: `custom_branch_policies=true`, `protected_branches=false`, allowed branch `version/0.0.2` only, `required_reviewers=false`, `wait_timer_minutes=10`, `can_admins_bypass=true`. `version/0.0.2` and `version/0.0.5` are not protected branches. This change does not edit that environment.

The workflow now accepts only `refs/heads/version/MAJOR.MINOR.PATCH`, then keeps the dedicated environment, pinned migration SSH, `pzd_staging` loopback identity checks, SQL validation, private backup, and exact apply confirmation. `main` and production names are refused. A plan still performs no backup and no SQL.

Initial staging UAT, only after migration apply and a separate owner edit of private `staging.env` (mode `0600`):

```
PZD_PUBLIC_PROFILE_ENABLED=true
```

Leave `PZD_AVATAR_UGC_ENABLED` unset. Leave `PZD_AVATAR_QUARANTINE_DIR` unset. Uploads and photo approval stay `403 AVATAR_UGC_DISABLED`. Rejection and pending-file cleanup stay available. Nickname edits stay `TERMS_REQUIRED` until the owner sets a final `PZD_VISIBILITY_TERMS_VERSION` other than `pzd-61-provisional-visibility-v1`.

Photo UGC, only after the disk inspection below is accepted:

```
PZD_AVATAR_UGC_ENABLED=true
PZD_AVATAR_QUARANTINE_DIR=/home/pzd-staging/avatar-quarantine
PZD_VISIBILITY_TERMS_VERSION=<final wording>
PZD_MODERATOR_PLAYER_IDS=<internal player ids>
PZD_SUPPORT_CONTACT=<support email>
```

The directory is an operator `mkdir -m 0700` outside `current` and outside any Caddy file root.

Migration id: `0012_player_public_profile`. Pair: `migrations/staging/0012_player_public_profile.sql` and `migrations/staging/0012_player_public_profile.verify.sql`.

1. Owner adds the exact branch, without removing `version/0.0.2` and without a wildcard: `gh api --method POST repos/puzzle-duel/puzzle-duel-backend/environments/pzd-staging-migrations/deployment-branch-policies -f name=version/0.0.5 -f type=branch`
2. Re-read with `bash ops/staging/migrations/inspect-release-authorization.sh`. Continue only when `allowed_branches` contains `version/0.0.5` and `exact_release_names=true`.
3. After this file is on `version/0.0.5`, plan with no confirmation: `gh workflow run staging-db-migrations.yml --ref version/0.0.5 -f migration=0012_player_public_profile -f mode=plan`
4. Apply is a separate run after that plan and a restore rehearsal: `-f mode=apply -f confirmation='APPLY pzd_staging 0012_player_public_profile'`. The runner writes a private dump under `/home/pzd-staging/pzd-staging/backups/db/`, then runs the SQL and `0012_player_public_profile.verify.sql` in one transaction. It does not restart the service or turn a flag on.

Historical identity backfill runs on the staging host after `0012`, not from a laptop and not from CI. Plan writes nothing. Apply inserts at most 5000 rows.

```
PZD_BACKFILL_CONFIRM=historical-public-identity-plan \
PZD_BACKFILL_PGSERVICE=pzd_staging_migrate \
PZD_BACKFILL_TARGET=pzd_staging \
node --experimental-strip-types scripts/pzd61-backfill-public-identities.mts
```

Apply uses `PZD_BACKFILL_CONFIRM=historical-public-identity` and the same service and target. `PGSERVICEFILE` must already point at the private mode `0600` service file.

Owner disk inspection, read-only, run from an already authorized SSH session. It does not create a directory, read `staging.env`, or print crontab:

```
python3 -s -c 'import os, shutil
p="/home/pzd-staging"
s=os.statvfs(p)
print("bytes_total", s.f_blocks*s.f_frsize)
print("bytes_available", s.f_bavail*s.f_frsize)
print("inodes_total", s.f_files)
print("inodes_available", s.f_favail)
print("home_mode", oct(os.stat(p).st_mode & 0o777))
q=p+"/avatar-quarantine"
print("proposed_exists", os.path.isdir(q))
print("proposed_mode", oct(os.stat(q).st_mode & 0o777) if os.path.isdir(q) else "absent")
b=p+"/pzd-staging/backups/db"
print("backup_dir_exists", os.path.isdir(b))
names=[n for n in os.listdir(b) if n.endswith(".dump")] if os.path.isdir(b) else []
print("backup_dump_count", len(names))
print("backup_dump_bytes", sum(os.path.getsize(os.path.join(b,n)) for n in names) if names else 0)
print("backup_checksum_count", sum(1 for n in names if os.path.isfile(os.path.join(b,n+".sha256"))))
print("restic", shutil.which("restic") is not None)
print("borg", shutil.which("borg") is not None)
print("duplicity", shutil.which("duplicity") is not None)'
```

Storage numbers remain unmeasured. The server was not contacted for this inspection.

## PZD-79 bounded continuous performance diagnostics

This is staging candidate source only. Existing request correlation, diagnostic
reports and the protected Staging Unified Request Log Inspector are unchanged.
In latest mode (both lookup fields empty), the Inspector additionally shows
the latest performance sample, its age, 5-minute and 1-hour sampled maxima,
5-minute HTTP status counts / percentile buckets, and worker queue/work metrics.
Exact request/report lookup retains its original scope.

The API and isolated verification worker write separate private files under
the existing staging diagnostic directory:

- `performance-api.jsonl` and `performance-api.jsonl.1`
- `performance-worker.jsonl` and `performance-worker.jsonl.1`

Each file is at most 4 MiB (16 MiB combined), mode 0600, rotated by UTC day
or size, whichever comes first. Older segments are removed on subsequent
writes; when stopped, no cleanup runs, and the Inspector never includes
records older than 48 hours. Only one writer per service is supported.
No new PostgreSQL table, migration, endpoint or logging dependency.
Samples run every 10 seconds, asynchronously and without overlapping writes:
slow/unavailable storage drops measurements rather than blocking gameplay.
HTTP aggregation uses fixed latency histogram buckets, not a per-request
list, and excludes health checks just as the existing diagnostic path does.
The displayed P95 is a bucket upper bound, not an exact percentile.

API samples include host busy/IO-wait/steal CPU, available memory, process
CPU/RSS, pool pressure, route group latency/status/backpressure counts, and
PG cluster CPU when readable. One optional startup query identifies the
local PostgreSQL backend PID; only a specifically identified PostgreSQL
systemd service cgroup v2 CPU counter is accepted. No periodic SQL is added
for this monitor. If the CPU counter is inaccessible, missing, reset or
unidentifiable, CPU is unavailable (not zero); restart/re-identify as part
of a separately authorized staging operation if needed. Cluster CPU includes
all work in that cluster, not just Puzzle Duel or HTTP reads. A ratio of
cluster CPU to HTTP completions is mixed work, not route-attributable CPU.
Process/cluster 100% means one CPU core; host percentages are aggregate.

The worker reuses its existing approximately once-per-minute ranked and
Wombo queue observations. Each retains its own observation age; after 90
seconds or a failed queue query, it is unavailable. Work units include
Wombo slices and do not imply finished games. The enforced worker quota is
reported without changing it. Current PostgreSQL lock waiter/disk details
still use the existing authorized on-demand host latency capture; continuous
monitoring does not introduce a repeated pg_stat_activity scan.

Inspector output is bounded and allowlisted, with no raw log lines,
identities, request IDs, absolute timestamps, cgroup paths or credentials.
This instrumentation is not a capacity or alerting SLO. Actual Oracle CPU,
readability of the PG cgroup, file I/O overhead and device UAT must be
verified after separately approved staging activation, with no production
or shared-host configuration change. A single CPU peak is not a sustained
capacity conclusion.

## 9. Change log

- **2026-12-03:** PZD-61 migration workflow accepts exact `version/MAJOR.MINOR.PATCH` refs. The live environment still lists only `version/0.0.2`. No branch was added, no migration was planned or applied, and no flag was set.
- **2026-12-03:** PZD-61 approval now requires `avatarUgcEnabled` before any publication write. Rejection still deletes the pending object when UGC is off. The storage preflight was not run and the server was not changed. Migration `0012` remains unapplied.
- **2026-12-03:** PZD-61 photo publication is only the avatar review route. Report resolve rejects `approve_avatar`. Read-only capacity preflight is `.github/workflows/pzd61-avatar-storage-preflight.yml`. It was not dispatched and creates nothing. Proposed directory: `/home/pzd-staging/avatar-quarantine`, mode `0700`, outside the release tree. Free space, inodes and backup remain unmeasured.
- **2026-12-03:** PZD-61 targeted completion. Pending photos have their own moderator queue. Approval matches object id and revision. Custom bytes require current consent and the UGC flag. Historical backfill is `scripts/pzd61-backfill-public-identities.mts` and was not run. Migration `0012` is still not applied.
- **2026-12-03:** PZD-61 review round 2. Stable ids resolve only after a write-path insert. Avatar approval publishes; the 24-hour due time does not. No paid storage and migration `0012` is still not applied.
- **2026-12-03:** PZD-61 review remediation. Public profile and avatar upload default off. Migration `0012` still not applied. No paid storage. `sharp` re-encodes quarantine JPEG only.
- **2026-12-03:** PZD-61 public profile source added on `feature/PZD-61-player-public-profile`. Migration not applied. No new paid service.

- **2026-11-25:** PZD-26/27 Google staging readiness inspection; provider schema + audiences still pending owner apply.
- **2026-11-22:** `version/0.0.1` backend Oracle CD success: SHA `1508771188487802d7e9ec53c22dfb6eece0bdad`, run `45003330165`.
- **2026-11-22:** `version/0.0.2` backend Oracle CD success: SHA `a3b0d34b685c73e582c2a7ebd945d935c1c9f574`, run `45003923513`.
- **2026-11-22:** Client Mac DNS failure and Oracle public HTTPS TLS handshake failure observed; ingress unresolved.

## Celestial manifest scheduler (PZD-64, 2026-12-12)

Operator-only installer: `ops/staging/install-celestial-manifest-timer.sh` (root on the isolated Oracle staging host, after strict-schema Celestial activation and initial week preparation). It installs root-owned `/usr/local/sbin/pzd-celestial-manifest`, `pzd-celestial-manifest.service` (runs as pzd-staging) and `pzd-celestial-manifest.timer`. The timer is persistent and runs daily at 01:00 and 13:00 UTC (04:00 / 16:00 Türkiye). The latter is a retry opportunity, not a second publication. The reviewed future-week preparation CLI computes/validates all 42 pinned plans and never replaces existing plans; the current UTC week is not republished. Key stays private; no new paid service, schema mutation, runtime guard bypass, or staging service restart. The installer refuses differing existing configuration, verifies unit syntax, runs preparation twice, and enables the timer only after successful runs. Inspect with `systemctl list-timers --all pzd-celestial-manifest.timer` and `journalctl -u pzd-celestial-manifest.service`. Disable timer with `sudo systemctl disable --now pzd-celestial-manifest.timer`; existing manifests remain untouched. Prolonged downtime spanning a missed week requires operator recovery; normal future-week guard is unchanged. Monitor nonzero service exit and missing future-week readiness before week boundary. This is staging-only, not production readiness or an automatic retention policy. Owner terminal evidence 2026-12-12: installed and enabled, active; two successful manual runs for week 2026-12-14 each verified 42 plans and identical seven digests. Next scheduled trigger 13:00 UTC. Actual scheduled firing and reboot NOT_RUN. Host-installed worker is semantically equivalent but has formatting differences; compare before rerunning installer (it refuses differing existing files). Oracle monitoring-agent executable-bit warnings were unrelated and nonblocking.

### PZD-66 rotation schema transition (0017)

`PZD_STAGING_ROTATION_SCHEMA_BRIDGE_ENABLED` defaults off. Only for an explicitly authorized dormant staging migration transition: staging runtime, tournament enabled, non-production NODE_ENV, local PostgreSQL DSN targeting pzd_staging primary, and both predecessor bridge flags off. Disable after migration verification. This flag does not activate certificate writers or readers. No live configuration change is implied.

### PZD-79 read-only ranked epoch observation (2026-12-28)

The existing protected `staging-progression-preflight.yml` has an additional step only on exact `version/0.0.10`. It reads the already deployed isolated staging runtime configuration and uses a PostgreSQL `REPEATABLE READ READ ONLY` transaction, loopback `pzd_staging` primary and runtime-role guard. Output is limited to release SHA, allowlisted pin status, UTC Monday, aggregate pinned/final-day counts, claim-presence boolean, and the deployed whole-week validator's 42-plan readiness result for current/next UTC weeks. No secret, player/claim identifier, manifest/private row-plan contents or digest is printed. `NOT_READY` or immutable conflict is a blocker, not successful activation. This workflow will not prepare, reset, overwrite, migrate, restart, or edit `staging.env`; operator authorization and existing protections remain mandatory. Run via the existing protected environment after successful CD, not as a deployment bypass. Syntax checks only at authoring; live preflight NOT_RUN until the reviewed branch is merged and manually dispatched.
