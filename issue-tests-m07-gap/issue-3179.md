# Issue #3179: truncated request input is not disclosed in the trajectory UI (G-M07-07)

- Issue: https://github.com/openJiuwen-ai/sciencediscovery/issues/3179
- File (added by `issue-3179.patch`): `apps/desktop/e2e/m07-gap-issue-07-truncated-input.spec.ts`
- Restored strict test: `G-M07-07 a request capped at 100 rows discloses its total and truncation in the UI`
- Observed failure on 2026-12-30 (baseline `be2c21912`): the request inspector shows `100 行新增内容` and no `truncated`/`total: 130` disclosure even though the input-rows response carries `total: 130, truncated: true`.
- Restore instruction: apply `issue-3179.patch` after the product fix lands; rerun the spec.
