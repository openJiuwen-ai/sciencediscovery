# Issue #3177: expanded sub-agent trajectory ledger stays stale (G-M07-03)

- Issue: https://github.com/openJiuwen-ai/sciencediscovery/issues/3177
- File (added by `issue-3177.patch`): `apps/desktop/e2e/m07-gap-issue-03-subagent-refresh.spec.ts`
- Restored strict tests:
  - `G-M07-03 live poll new child records refresh an already expanded sub-agent ledger`
  - `G-M07-03 manual refresh new child records refresh an already expanded sub-agent ledger`
- Observed failures on 2026-12-30 (baseline `be2c21912`):
  - After the next poll/manual refresh includes a new child reply, the summary row reports `2 条记录` for the child but the expanded ledger still shows only `子回答 v1` (`子回答 v2` absent).
  - Cause: `loadSubagent` returns early when a ledger exists; `poll`/`reload` update `index` but never rebuild `subLedgers`.
- Restore instruction: apply `issue-3177.patch` after the product fix lands; rerun the spec.
