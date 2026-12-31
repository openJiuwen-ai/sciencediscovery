# Issue #3088: Stop during initial baseline evaluation (M10-B09)

- Case: `E2E-M10-REQ-01` in `application/e2e/packaged-m10-evolve-windows-runtime.spec.ts`
- Status: observation-only in this archive; there is no current failing assertion in the stripped main PR because the fixture now waits for the baseline `expanded` before stopping (see existing `await waitForRunExpanded(client, run.id, 180_000)`).
- Observed on 2026-12-29 (REQ-01 attempt1 trace): stopping before the first `expanded` settled the run as:
  - `status: "failed"`, `failure.code: "search_failed"`
  - `error: "the initial program failed to run: a user stop"`
  instead of a user-stopped `status: "stopped"`.
- Product decision: user stopped run during baseline evaluation should settle as `stopped`.
- Minimal strict regression to restore when implementing the fix (do not add to main PR):
  ```ts
  // Start a run whose baseline evaluation is still in progress (no expanded yet),
  // then issue stop immediately and wait for terminal state.
  await stopRunIfActive(client, sessionId, run.id);
  const terminal = await waitForRunTerminal(client, sessionId, run.id, 120_000);
  expect(terminal.status).toBe("stopped");
  ```
- Restore instruction: add a strict assertion like the snippet above to REQ-01 in the fix PR and verify it passes against the fixed product; keep main PR's wait-before-stop fixture unchanged.
