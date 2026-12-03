# ADR-P61 — Player public profile

Status: Proposed

PZD-61 is the product specification. This note records only the implementation choices that differ from an unchecked reading of the live schema.

## Decisions applied

- `player_id` is `text`, matching `player_personal_best` and `player_badge_award`. There is no single `players` table, so the new tables do not declare a foreign key.
- Migration `0012_player_public_profile` is additive. Image bytes are not stored. Badge prestige and scores are not copied.
- Public lookup uses `public_id`. Leaderboard pages join identities with one `ANY` query plus one bidirectional block query. Rank, score, tie and cursor fields are unchanged.
- A leaderboard read does not insert a profile. Own `GET /v1/profile/me/public-settings` creates the row only when it is missing.
- Verified tournament bests are read from `player_personal_best` for `source=tournament`, provenance `tournament_f2b_verified_subgame`, rules `core-001.v3`, generator `gen-001.v1`, at most three rows. Practice `client_reported` scores are not returned on the public profile.
- Guests may edit their own bundled identity. They receive no tournament records and cannot open another player's public profile, report, or block.
- Showcase stores badge ids only. Prestige is resolved from the catalogue thresholds at read time. A slot with zero earned count is omitted and is not deleted on read.
- Custom gallery bytes, when a quarantine directory is configured, stay `pending` and are never served. Bundled avatar keys are the only public images.

## Not approved by this change

- Nickname length 3–20 and the 7-day cooldown are the Jira proposal (`nicknamePolicy.provisional: true`). They are not an owner confirmation.
- No object-storage provider, CDN, or image-reencode dependency was added. EXIF/pixel-bomb rejection beyond magic-byte and size checks is not done. Unpublished quarantine is not a moderation SLA.
- Optional completion/win/rank statistics are omitted. No cheap existing projection was verified for them.
- Account-deletion purge of profile, avatar, blocks and reports is not implemented. Runtime is not granted `DELETE` on `player_public_profile` or `player_report`.
- `PZD_PUBLIC_PROFILE_ENABLED=false` returns 404 for the new routes and skips leaderboard identity. Default is enabled.
- Measured `EXPLAIN (ANALYZE, BUFFERS)` at 10k/100k/1m rows was not run in this workspace. Local PostgreSQL `127.0.0.1:55432` was refused.
