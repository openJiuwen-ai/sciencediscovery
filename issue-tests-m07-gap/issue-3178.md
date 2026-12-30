# Issue #3178: trajectory live refresh failures are dropped (G-M07-04, G-M07-05)

- Issue: https://github.com/openJiuwen-ai/sciencediscovery/issues/3178
- Files (added by `issue-3178.patch`):
  - `apps/desktop/e2e/m07-gap-issue-04-final-read.spec.ts`
  - `apps/desktop/e2e/m07-gap-issue-05-live-detail.spec.ts`
- Restored strict tests:
  - `G-M07-04 a final trajectory re-read that fails once is retried automatically`
  - `G-M07-05 a live selected-row detail refresh failure does not leave the inspector stale`
- Observed failures on 2026-12-30 (baseline `be2c21912`):
  - Final read returns 500 once after `running: false`; no retry follows and `最终补读记录` never appears.
  - Live selected-row detail refresh returns 500 once; `.catch(() => undefined)` swallows it and the inspector remains on `初始详情` with no retry/error after later ticks.
- Restore instruction: apply `issue-3178.patch` after the product fix lands; rerun both specs.
