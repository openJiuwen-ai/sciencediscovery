# M10 issue-linked tests archive (2026-12-29)

Issue-linked strict assertions were removed from the M10 main test PR (#2911) and archived here. Restore them together with the fix PR for the corresponding issue; do not add them back into the main test PR, and do not replace them with `test.fail` or relaxed assertions.

- Main test PR: https://github.com/openJiuwen-ai/sciencediscovery/pull/2911
- Branch: `test/e2e-m10-path-state-bound`
- Head before stripping: `6a311557729b019830c3f5a21e137ed28a3b1189`; rebased pre-strip parent on latest `upstream/main` (`5cc4461c6fafed5a9f6563045f10f78052140968`): `684a3c921`
- Stripped head after rebase: `011dc326621385d9b59bb957f37e66834e6041a6` (5 test files changed; no product source, no epoch mapping)
- Rule: issue cases/sub-assertions are archived here; the main PR keeps the remaining non-issue path coverage of the 25 Windows main cases.
- Patch direction: `issue-<N>.patch` applies on the stripped main-PR state and restores that issue's strict assertion(s). Every issue patch was verified with `git apply --check`. `restore-all-removed-tests.patch` restores all removed strict assertions from the stripped state back to the pre-strip head `6a3115577`.
- Overlap: #3082 and #3083 both map `E2E-M10-REQ-02` and both patches restore the shared `violations` scaffold at the start/end of that test; each applies separately to the stripped branch, but do not apply both patches to the same branch without merging the duplicated scaffold.

## Issue → case / file mapping

| Issue | Candidate | Case(s) | File | Archived strict assertion | Current main-PR behavior |
|---|---|---|---|---|---|
| #3082 | M10-B01 | `E2E-M10-REQ-02` | `application/e2e/packaged-m10-evolve-windows-runtime.spec.ts` | Direct draft API while runtime is in `error` must return 503 and make no model call | Remaining REQ-02 flow exercises UI dialog blocking, history readability, tray hide/show and recovery; draft API readiness assertion archived |
| #3083 | M10-B02 | `E2E-M10-REQ-02` | `application/e2e/packaged-m10-evolve-windows-runtime.spec.ts` | Already-filled composer draft and direct message API must not start a paid turn/store a design while runtime is in `error` | UI dialog and recovery path remain; composer/message readiness assertions archived |
| #3084 | M10-B03 | `E2E-M10-REQ-05` | `application/e2e/packaged-m10-evolve-windows-design.spec.ts` | Non-progressing automatic continue sequence must not exceed 8 paid turns | Dedup/malformed fences/stop/reload/search-appearance coverage remains; paid-turn bound archived |
| #3085 | M10-B04 | `E2E-M10-REQ-13` | `application/e2e/packaged-m10-evolve-windows-lifecycle.spec.ts` | Retrying corrupt `run.json` missing `scorecard.criteria` must return a clean 4xx (not 500) and create no dirty retry | No-dirty-run, UI boundary, archive/delete and retry-idempotency coverage remains; clean-4xx response assertion archived |
| #3086 | M10-B07 | `E2E-M10-REQ-06`, `REQ-07`, `RL-01`, `RL-02` | `application/e2e/packaged-m10-evolve-windows-search.spec.ts`, `application/e2e/packaged-m10-evolve-real.spec.ts` | Candidate file on disk must SHA-256 match event `codeHash`, raw disk bytes must equal API source, and the published winner artifact CAS hash must match the best event `codeHash` | API source/scoring/UI/panel/artifact publication existence/refresh/relaunch coverage remains; strict raw disk hash/byte equality and artifact CAS-hash equality archived |
| #3087 | M10-B08 | `E2E-M10-WIN-04` | `application/e2e/packaged-m10-evolve-windows-design.spec.ts` | Non-JSON provider reply to draft API must map to 502 and record failed evolve usage | Dialog input and 400/409/200/401/429 draft API coverage remains; `nonjson` mode assertion archived |
| #3088 | M10-B09 | `E2E-M10-REQ-01` | observation-only (no current failing assertion) | Stopping during initial baseline evaluation must settle as `stopped`, not `failed/search_failed` with `the initial program failed to run: a user stop` | Fixture waits for baseline `expanded` before stop; minimal strict regression snippet in `issue-3088.md` |
| #3089 | M10-B10 | `E2E-M10-REQ-16` | `application/e2e/packaged-m10-evolve-windows-runtime.spec.ts` | Failed imported-snapshot run replayed from events must not show `.evolve-task-stop` (must stay terminal failed) | Read-only archive/snapshot entry refusals, candidate/history readability and side-effect checks remain; stop-control assertion archived |
| #3090 | M10-B11 | `E2E-M10-REQ-15` | `application/e2e/packaged-m10-evolve-windows-runtime.spec.ts` | Double-clicking Send must produce exactly 1 `/evolve-design` message POST | At-most-one active run, concurrent API refusal, next-experiment and archived refusal coverage remains; single-design-post assertion archived |
| #3091 | M10-B12 | `E2E-M10-REQ-13` | observation-only (no current failing assertion) | A fast stub run whose cost event exceeds the token budget must settle with a terminal budget-stop state, not stay `running` | Retry-recover seed uses `maxTokens: 100000`; minimal strict regression snippet in `issue-3091.md` |

Issue numbering: #3082–#3091 on `openJiuwen-ai/sciencediscovery`, all assigned to `ink999107`.

## File list

- `README.md`
- `issue-3082.md`, `issue-3082.patch`
- `issue-3083.md`, `issue-3083.patch`
- `issue-3084.md`, `issue-3084.patch`
- `issue-3085.md`, `issue-3085.patch`
- `issue-3086.md`, `issue-3086.patch`
- `issue-3087.md`, `issue-3087.patch`
- `issue-3088.md` (observation-only, minimal regression snippet)
- `issue-3089.md`, `issue-3089.patch`
- `issue-3090.md`, `issue-3090.patch`
- `issue-3091.md` (observation-only, minimal regression snippet)
- `restore-all-removed-tests.patch`

## Restore requirements for fix PRs

1. Apply the corresponding `issue-<N>.patch` on top of the stripped main test branch (or cherry-pick the strict assertion into the fix PR), then verify it passes against the fixed product.
2. Keep the original strict assertions shown in each `.md`; do not weaken them or add diagnostic-only assertions.
3. Do not put archived issue tests back into the main test PR; fix, strict regression test and evidence belong together in the issue fix PR.
4. For #3088 and #3091, use the minimal snippets in their `.md` as the starting regression assertions; they are intentionally observation-only because current main-PR fixtures avoid the triggering race.
