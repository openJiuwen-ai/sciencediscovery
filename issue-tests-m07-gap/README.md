# M07 phase-6 gap-scan issue-linked strict tests archive (2026-12-30)

Strict tests discovered while implementing the M07 phase-6 seven-dimension gap cases. Each test fails on the current `upstream/main` baseline (`be2c219123b3eba60304819c6a2ecb75e91b32ce`) and is isolated here instead of being committed to the gap-test branch; restore it together with the product fix PR.

- Base for patches: the `test/e2e-m07-gap-cases` test branch.
- Rule: do not add these strict assertions to the main test branch, and do not replace them with relaxed assertions or `test.fail`.
- Verification on 2026-12-30 (baseline `be2c219123b3eba60304819c6a2ecb75e91b32ce`): with each patch applied, the listed tests fail exactly as recorded below; all other new gap tests pass locally.

## Issue → test mapping

| Issue | Gap | File (added by patch) | Strict test(s) | Observed failure |
|---|---|---|---|---|
| #3177 | G-M07-03 | `apps/desktop/e2e/m07-gap-issue-03-subagent-refresh.spec.ts` | `G-M07-03 live poll new child records refresh an already expanded sub-agent ledger`, `G-M07-03 manual refresh new child records refresh an already expanded sub-agent ledger` | Main index/record count updates to 2 child records, but the expanded child ledger keeps showing only `子回答 v1`; no `子回答 v2`. |
| #3178 | G-M07-04, G-M07-05 | `apps/desktop/e2e/m07-gap-issue-04-final-read.spec.ts`, `apps/desktop/e2e/m07-gap-issue-05-live-detail.spec.ts` | `G-M07-04 a final trajectory re-read that fails once is retried automatically`, `G-M07-05 a live selected-row detail refresh failure does not leave the inspector stale` | Final read 500 is swallowed and `最终补读记录` never appears; live detail refresh 500 leaves the inspector on `初始详情` with no retry/error. |
| #3179 | G-M07-07 | `apps/desktop/e2e/m07-gap-issue-07-truncated-input.spec.ts` | `G-M07-07 a request capped at 100 rows discloses its total and truncation in the UI` | Request inspector shows only `100 行新增内容`; no truncation/total (`130`) disclosure. |
| #3180 | G-M07-08 | `apps/desktop/e2e/m07-gap-issue-08-missing-snapshot.spec.ts` | `G-M07-08 a missing request snapshot is disclosed instead of silently dropped`, `G-M07-08 load earlier reaches the end instead of looping on a missing snapshot` | Missing request 10 is silently omitted (no notice); after loading earlier requests the timeline `.trajectory-timeline-earlier` control remains (count 1) because `earlier` becomes `[]`. |
| #3181 | G-M07-13 | `apps/desktop/e2e/m07-gap-issue-13-sessions-failure.spec.ts` | `G-M07-13 a Session list read failure is not shown as a deleted source Session` | With `GET /api/projects/:id/sessions` returning 500, `.artifact-dialog-source` shows `更新于会话 已删除会话`. |
| #3182 | G-M07-09, G-M07-17 | `apps/desktop/e2e/m07-gap-issue-09-sourcefile-backslash.spec.ts`, `apps/desktop/e2e/m07-gap-issue-17-malformed-sourcefile.spec.ts` | `G-M07-09 a SourceFile with backslash directories resolves its basename and matches the Artifact`, `G-M07-17 a malformed SourceFile id cannot read the report Session's same-named file` | Backslash title is `subdir\data.csv` instead of `data.csv`; malformed `source_file:data.csv` triggers a report-Session `/file?path=data.csv` read. |
| #3183 | G-M07-18 | `services/api/src/artifacts/gap-graph-runs.test.ts` | `G-M07-18 graph-first provenance returns every execution run's code and log` | Graph-first path returns 1 code/executionLog entry instead of 2 (`1 !== 2`). |
| #3184 | G-M07-10 | `apps/desktop/e2e/m07-gap-issue-10-search-escape.spec.ts` | `G-M07-10 Escape in the focused trajectory search box does not exit the trajectory board` | Pressing Escape with the search box focused calls `onClose`, the board disappears. |
| #3222 | G-M07-20 | `application/e2e/packaged-m07-win-export.spec.ts` (strict assertion added by patch) | `E2E-M07-GAP-20 a renamed save target stays consistent across the file, history and reveal` | After renaming the save target to `用户改名.ndjson`, the toast shows `已导出轨迹：原会话标题_轨迹_<date>_<time>.ndjson` instead of the saved basename. |

## Files

- `README.md`
- `issue-3177.md`, `issue-3177.patch`
- `issue-3178.md`, `issue-3178.patch`
- `issue-3179.md`, `issue-3179.patch`
- `issue-3180.md`, `issue-3180.patch`
- `issue-3181.md`, `issue-3181.patch`
- `issue-3182.md`, `issue-3182.patch`
- `issue-3183.md`, `issue-3183.patch`
- `issue-3184.md`, `issue-3184.patch`
- `issue-3222.md`, `issue-3222.patch`

## Restore requirements

1. Apply the corresponding `issue-<N>.patch` on top of the gap-test branch (or cherry-pick the tests into the fix PR) after the product fix lands.
2. Run the listed test file(s) and require the strict tests to pass; keep the assertion text unchanged.
3. Do not merge these patches into the main test branch before the issue is fixed.
