# PZD-61 provider-photo cleanup plan (NOT EXECUTED)

Prepared 2026-12-06 (updated with PR #95 body). Owner authorization required before any destructive step.
This document inventories obsolete UGC artifacts after the provider-photo scope change.

## Must preserve

- Applied migration `0012_player_public_profile` (never rewrite / reapply / drop).
- Prepared additive migration `0013_provider_photo_url` until owner-approved apply.
- Nicknames, showcase rows, public ids, profile revisions, report/block rows, badge awards, scores, verified PB, diagnostic logs.
- Player identity links (`pzd_identity_links`) and auth receipts.

## Obsolete runtime surfaces (already fail-closed in code)

- `PUT/DELETE /v1/profile/me/avatar`
- `GET /v1/players/{publicId}/avatar`
- `/v1/moderation/avatars*` review routes
- Client gallery / bundled avatar selection / upload UI

## Staging inventory targets (read-only first)

1. Env flags still set: `PZD_AVATAR_UGC_ENABLED`, `PZD_AVATAR_QUARANTINE_DIR` — leave unset; document current values before any edit.
2. Files under absolute quarantine directory (if present): count, total bytes, newest mtime. Do not `rm` without owner approval + backup confirmation.
3. DB rows (after authorized read-only query): `player_avatar_object`, `player_avatar_moderation_audit` counts; sample object keys only (no bytes).
4. Confirm `player_public_profile` rows and nickname uniqueness remain intact before/after any later cleanup migration.

## Proposed future cleanup (separate owner ticket)

1. Backup `pzd_staging` + quarantine directory snapshot.
2. Optional additive migration to drop avatar object/audit tables **only after** no rollback need and client traffic no longer expects them.
3. Operator removal of quarantine files with verification that referenced keys are empty.
4. Remove obsolete sharp/avatar-image code paths once tables are gone and CI no longer imports them.
5. Update privacy / Store Data Safety statements for provider-photo-only sharing.

## Consent / activation note (non-destructive)

Public provider photo requires `terms_version = pzd-61-provider-photo-visibility-v1`.
Legacy avatar consent must not be treated as photo publication authority.
Staging activation order is binding in `docs/staging/SERVER-CONFIG.md` §8A.

## Explicitly out of scope for this change

- Applying `0013`
- Deleting quarantine files
- Dropping `0012` tables/columns
- Merge/deploy of this branch
