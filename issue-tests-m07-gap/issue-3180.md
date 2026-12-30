# Issue #3180: missing request snapshot traps load-earlier paging (G-M07-08)

- Issue: https://github.com/openJiuwen-ai/sciencediscovery/issues/3180
- File (added by `issue-3180.patch`): `apps/desktop/e2e/m07-gap-issue-08-missing-snapshot.spec.ts`
- Restored strict tests:
  - `G-M07-08 a missing request snapshot is disclosed instead of silently dropped`
  - `G-M07-08 load earlier reaches the end instead of looping on a missing snapshot`
- Observed failures on 2026-12-30 (baseline `be2c21912`):
  - Request 10 returning `missing: true` is silently omitted; board has no missing-snapshot notice.
  - After loading earlier rows, `.trajectory-timeline-earlier` remains (count 1) because `earlierRequestWindow` returns `[]` (still defined), so the control keeps requesting without progress.
- Restore instruction: apply `issue-3180.patch` after the product fix lands; rerun the spec.
