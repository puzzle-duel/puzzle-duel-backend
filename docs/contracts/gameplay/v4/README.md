# core-001.v4 backend note

Canonical contract bytes live in the client repo:

`puzzle-duel-client/docs/contracts/gameplay/v4/`

(schema, decision-bound wire, full fixture set). This backend tree mirrors only the ENG-04/ENG-05 review fixtures under `fixtures/` so `test:core001v4` is self-contained in CI (byte-identical SHA to client). The pure engine is `src/engine/core001v4/` (`RULES_VERSION = core-001.v4`). It does not alter `core-001.v3` or legacy fixture checksums, and it is not registered for ranked publish.

Public entry points: `parseState`, `applyMove`, `replay`.

## Oracle notes

Directional placement is the legacy arrow-move rule: a tap lands one cell forward when that cell is in bounds, empty, and not blocked.

| Fixture | Result |
| --- | --- |
| ENG-04 | Wild `direction: left` from `(1,3)` stays, because `(1,2)` is occupied. Unique clear 3. **Score 300**. An earlier draft with `direction: up` would have slid to empty `(0,3)` and scored 0; the current bytes do not. |
| ENG-05 | Chebyshev 3×3 from `(1,2)` clears **8** occupied cells. Obstacle `(0,2)` stays. **Score 800**. The first candidate note said 7 / 700; the fixture expectations now record 800. |

Bonus after the cascade loop: wave count 3 → +1, 4 → +2, 5+ → +3, clamped by `bonusCap - bonusGranted`. Effective move limit is `baseMoveLimit + bonusGranted`. A move that reaches that limit marks the used offer spent and keeps the unused `futurePieces` reserve.
