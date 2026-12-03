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
- Gallery bytes are decoded with `sharp`, stripped, and re-encoded to a 256 JPEG (hard 80 KiB) and a 64 JPEG (hard 16 KiB). The previous bundled avatar stays visible. Pending files are never served. Upload requires `PZD_AVATAR_UGC_ENABLED=true` plus an absolute quarantine directory. The 4096-pixel edge is provisional.

## Not approved by this change

- Nickname length 3–20, the 7-day cooldown, the 4096-pixel cap, and in-memory 3 uploads per 24 hours are provisional. No moderation SLA is approved.
- `sharp` is the decode/re-encode library. No object-storage provider, CDN, or paid bucket was provisioned.
- Optional completion/win/rank statistics stay omitted. No earned-count projection was added. `schemaReady()` is one statement on each profile read and is included in the probe count. Representative `EXPLAIN` runs only in the isolated `pzd_p61_test` database when `PZD_TEST_DATABASE_URL` is set. This workspace had no PostgreSQL, so the measured times are not claimed here.
- `DELETE /v1/profile/me/public-data` removes that player's profile, showcase, blocks, reports and quarantine files. It does not delete competitive history. Apple account deletion remains an owner dependency. The runtime grant includes `DELETE`, but the migration is not applied.
- `PZD_PUBLIC_PROFILE_ENABLED` and `PZD_AVATAR_UGC_ENABLED` default off. Approved visibility terms are whatever `PZD_VISIBILITY_TERMS_VERSION` the owner sets; the provisional string is rejected. Moderator ids and the support contact are empty until configured. Unmoderated photos are not published.
