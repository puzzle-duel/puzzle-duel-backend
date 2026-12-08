# ADR-P61 — Player public profile

Status: Proposed

PZD-61 is the product specification. This note records only the implementation choices that differ from an unchecked reading of the live schema.

## Decisions applied

- `player_id` is `text`, matching `player_personal_best` and `player_badge_award`. There is no single `players` table. Showcase, avatar, block and report rows reference `player_public_profile` and cascade on purge.
- Migration `0012_player_public_profile` is additive and has not been applied. Image bytes are not stored. Badge prestige and scores are not copied.
- Every leaderboard row can show a stable UUID v5 public id and system nickname without a write. A stored profile overrides that label. Rank, score, tie and cursor fields are unchanged. Missing schema or a failed identity query returns the plain ranked rows.
- A leaderboard read does not insert a profile. Own `GET /v1/profile/me/public-settings` creates the row only for a verified player, using the same stable id.
- Verified tournament bests are read from `player_personal_best` for `source=tournament`, provenance `tournament_f2b_verified_subgame`, rules `core-001.v3`, generator `gen-001.v1`, at most three rows. Practice `client_reported` scores are not returned on the public profile.
- Guests are rejected with `403` on every public-profile and avatar route. Their Practice profile is unchanged.
- Showcase stores badge ids only. Prestige is resolved from the catalogue thresholds at read time. A slot with zero earned count is omitted and is not deleted on read.
- Gallery bytes are decoded with `sharp`, stripped, and re-encoded to a 256 JPEG (hard 80 KiB) and a 64 JPEG (hard 16 KiB). Input limit is 5 MiB and 4096×4096. Uploads are capped at 3 per account per 24 hours. A pending object does not replace an approved one. Publication is `resolveAvatarReview` for that object id and revision. A user report cannot approve a photo. `GET /v1/players/{publicId}/avatar` returns those bytes to an authenticated, unblocked viewer.
- Owner approval 2026-12-03 makes the nickname rule (3–20, unique, first custom change free, then 7 days), 12 bundled avatars, the image limits, a free showcase of up to 3 earned badges, verified Tournament personal bests only, and a 24-hour manual photo-review target binding. Optional statistics stay omitted: no existing cheap projection supports them. Photos are not auto-published at 24 hours.
- Pending photos are a queue separate from user reports. Approval and rejection match the reviewed object id and revision and write a moderator audit row. Custom bytes are served only when the UGC flag and the current visibility consent are both true. Historical players become addressable through `scripts/pzd61-backfill-public-identities.mts`, which is not run from a leaderboard read and has not been executed.

## Not approved by this change

- Existing Oracle staging is one ARM VM at `84.13.66.211` with local disk and Caddy. No object bucket is documented. Private-directory capacity at the 96 KiB cap is about 0.9 / 9.2 / 92 GiB for 10k / 100k / 1m custom avatars. Free space and backup are not documented, so the directory stays unset and UGC stays disabled. No new bucket or paid service is proposed.
- `sharp` is the decode/re-encode library. No CDN was provisioned. Named moderator accounts, the support contact, final visibility wording, account-deletion integration, and the live directory path remain unset, so UGC stays disabled.
- Optional completion/win/rank statistics stay omitted. No earned-count projection was added. `schemaReady()` is one statement on each profile read and is included in the probe count. Representative `EXPLAIN` runs only in the isolated `pzd_p61_test` database when `PZD_TEST_DATABASE_URL` is set. This workspace had no PostgreSQL, so the measured times are not claimed here.
- `DELETE /v1/profile/me/public-data` removes that player's profile, showcase, blocks, reports and quarantine files. It does not delete competitive history. Apple account deletion remains an owner dependency. The runtime grant includes `DELETE`, but the migration is not applied.
- `PZD_PUBLIC_PROFILE_ENABLED` and `PZD_AVATAR_UGC_ENABLED` default off. Approved visibility terms are whatever `PZD_VISIBILITY_TERMS_VERSION` the owner sets; the provisional string is rejected. Moderator ids and the support contact are empty until configured. Unmoderated photos are not published.
- **2026-12-06 provider-photo revision:** Gallery/UGC avatar routes stay retired (`410 AVATAR_RETIRED`). Public photo is Google OIDC `picture` URL metadata only. Publication requires explicit consent version `pzd-61-provider-photo-visibility-v1`; legacy avatar-era acceptance never authorizes photos. `acceptVisibilityTerms:false` clears terms atomically and hides the public photo. Soft Google picture sync runs only after the auth pool client is released and is latency-bounded.
