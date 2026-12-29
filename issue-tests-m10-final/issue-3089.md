# Issue #3089: Failed run replay revives running/stop UI (M10-B10)

- Case: `E2E-M10-REQ-16` in `application/e2e/packaged-m10-evolve-windows-runtime.spec.ts`
- Archived strict assertion (restored by `issue-3089.patch`):
  ```ts
  await expect(win.locator("#evolve-panel-title")).toHaveText("快照失败实验");
  await expect(win.locator(".evolve-task-stop")).toHaveCount(0);
  await expect(win.locator(".evolve-node-row")).toHaveCount(2);
  ```
- Observed failure on 2026-12-29: failed imported-snapshot run's persisted events (no `search_finished`) replay set UI status to `running` and rendered `.evolve-task-stop` (count 1 instead of 0).
- Current main-PR behavior: archived/snapshot read-only refusals, history/candidate readability, no side effects and normal-session checks remain; stop-button assertion archived.
- Restore instruction: apply `issue-3089.patch` (restores shared `violations` scaffold/final assertion), rerun REQ-16 against the fixed event replay and require no `.evolve-task-stop`.
