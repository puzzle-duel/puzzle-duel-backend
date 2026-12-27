# Backend quality gates
1. Format/lint/types/tests and migration validation on PR once app scaffolding exists.
2. Canonical replay fixtures shared with client (same results, direction, blocked cells, overlap and wave score).
3. Integration tests with DB: unique identities, concurrent first attempts, idempotent retry, race on score submit.
4. Adversarial tests: forged provider JWT, invalid token audience/issuer, tampered move list, impossible score, replay, DoS-sized payload.
5. Operational checks: isolate SportsDash, verify backup/restore and secret hygiene. Report tests NOT_RUN honestly until runnable.

## PZD-79 final epoch regression (required for impacted source)

- Pattern catalog positives/negatives, subpattern tie-breaking, exhaustive rotation/reflection counts, unique simultaneous clear, directional collisions, no initial match/blocked cells, FIFO seam cascades and fixed budgets.
- Exact historical and final identities: 54 ranked public receipt moves across sizes 5/6/7, Wombo v4 fixture (terminal/bonus/cursor/trace) and v1–v3 replay fenced. Practice tutorial seed 1669: real 1/2/5 waves and 300/1300/6300 scores. Verify both Dart and TypeScript, and actual full Flutter UI flow.
- Backend: six authenticated final-epoch games, legacy-client denial before write, authoritative durable replay/strict publication, duplicate replay/XP fence, final badge identity, isolated PostgreSQL migration 0020 and full load/weekly/daily eligibility. No bypass, no SKIP as PASS; 120k fairness when affected geometry/generator contracts change.
- CI evidence is bound to exact source SHA. Doc-only changes use existing scope classification; runtime/contract/test/CI changes do not weaken full relevant gates. No new product flag. Device UAT and Log Gönder 201 + reportId / Inspector are separate nonwaivable acceptance checks.
