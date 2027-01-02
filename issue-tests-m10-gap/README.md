# M10 phase-6 gap-scan issue-linked strict tests archive (2026-12-30)

Strict tests discovered while implementing the M10 phase-6 seven-dimension gap cases. Each test fails on the current main-PR baseline (`0e7c4a634`) and is isolated here instead of being committed to the test branch; restore it together with the product fix PR.

- Base for patches: the `test/e2e-m10-gap-cases` test branch (applied on top of the phase-6 gap tests; the focused test additions are appended per file).
- Rule: do not add these strict assertions to the main test branch, and do not replace them with relaxed assertions or `test.fail`.
- Patch direction: every `issue-<N>.patch` was verified with `git apply --check` on the base branch and restores that issue's strict test(s). `restore-all-issue-tests.patch` restores all six strict cases from the base branch at once.
- Overlap: `issue-3162.patch` and `issue-3164.patch` both append at the end of `orchestrator.test.ts`, so after applying `issue-3162.patch`, `git apply issue-3164.patch` fails; each applies separately to the base branch, but do not stack them without merging the appended blocks. Use `restore-all-issue-tests.patch` when all three issues are restored on one branch.
- Verification on 2026-12-30: with `restore-all-issue-tests.patch` applied (all six strict cases), `node --import tsx --test src/evolution/store.test.ts src/evolution/routes.test.ts src/evolution/orchestrator.test.ts` (in `services/api`) failed exactly the six issue cases below; all other 97 tests passed.

## Issue → test mapping

| Issue | Gap | File | Strict test(s) | Observed failure |
|---|---|---|---|---|
| #3162 | G-边-01 | `services/api/src/evolution/store.test.ts` | `a corrupt run record is skipped by the run list instead of failing it` | `store.listRuns()` throws `Corrupt evolve run record: run-bad` instead of returning healthy runs |
| #3162 | G-边-01 | `services/api/src/evolution/routes.test.ts` | `a corrupt run record does not make the run list return 500` | `GET /api/evolve/runs` (and `?sessionId=`) returns 500 |
| #3162 | G-边-01 | `services/api/src/evolution/orchestrator.test.ts` | `a corrupt run record does not stop adoption of other orphaned runs` | `adoptOrphanedRuns()` throws before stopping/settling the healthy orphan |
| #3163 | G-边-05 | `services/api/src/evolution/store.test.ts` | `appending after a torn events tail keeps the new event readable` | appended sequence 2 is glued to the torn fragment and `readEvents` returns only `[1]` |
| #3163 | G-存-03 | `services/api/src/evolution/store.test.ts` | `a stale watermark does not duplicate an already-written event` | `readEvents` returns `[1, 2, 2]` after crash between append and watermark write |
| #3164 | G-态-01 | `services/api/src/evolution/orchestrator.test.ts` | `an adopted OpenEvolve run does not promise a resume the engine refuses` | adopted OpenEvolve message says `it can be resumed` while no resume route/engine support exists |

## Files

- `README.md`
- `issue-3162.md`, `issue-3162.patch`
- `issue-3163.md`, `issue-3163.patch`
- `issue-3164.md`, `issue-3164.patch`
- `restore-all-issue-tests.patch`

## Restore requirements

1. Apply the corresponding `issue-<N>.patch` on top of the gap-test branch (or cherry-pick the tests into the fix PR) after the product fix lands.
2. Run the listed test file and require the strict test to pass; keep the assertion text unchanged.
3. Do not merge these patches into the main test PR before the issue is fixed.
