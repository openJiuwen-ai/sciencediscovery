# Issue #3222: Trajectory export success toast shows suggested filename after rename (G-M07-20)

- Issue: https://github.com/openJiuwen-ai/sciencediscovery/issues/3222
- File (modified by `issue-3222.patch`): `application/e2e/packaged-m07-win-export.spec.ts`
- Restored strict test: `E2E-M07-GAP-20 a renamed save target stays consistent across the file, history and reveal` (adds the toast assertion that names the saved basename)
- Observed failure on 2026-12-30 (head `509b6c2fc`): after the save target was renamed to `用户改名.ndjson`, the file, history and reveal target were correct, but the success toast showed `已导出轨迹：原会话标题_轨迹_<date>_<time>.ndjson` instead of `已导出轨迹：用户改名.ndjson`. The branch test passed only because it pinned the suggested-name toast text pending this product decision.
- Restore instruction: apply `issue-3222.patch` after the product fix lands; rerun `E2E-M07-GAP-20` on the Windows installed client and require the toast assertion to pass.
