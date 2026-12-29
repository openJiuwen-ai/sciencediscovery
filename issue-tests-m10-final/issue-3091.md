# Issue #3091: Fast cost event budget stop leaves run running (M10-B12)

- Case: `E2E-M10-REQ-13` in `application/e2e/packaged-m10-evolve-windows-lifecycle.spec.ts`
- Status: observation-only in this archive; there is no current failing assertion in the stripped main PR because the retry-recover seed now uses `maxTokens: 100000` (instead of the fixture default 1000) to avoid a stub-cost budget stop during the fixture setup.
- Observed on 2026-12-29 (REQ-13 attempt2): seeded failed stub run retried with `maxTokens: 1000`; first `cost` event reported 1460 tokens and tripped `checkSpendBudget`/`tripBudget` (budget stop sent), but the run remained `status: "running"`, `lastSeq: 7`, and UI/list showed no terminal state until the 120s test timeout.
- Product decision: budget stop must settle the run in a terminal budget state (e.g. `budget_exhausted`/terminal), never leave it `running`.
- Minimal strict regression to restore when implementing the fix (do not add to main PR):
  ```ts
  // Seed a failed stub run with goal.budget.maxTokens = 1000, then retry it.
  const retried = await rawApi(client, "/api/evolve/runs/<failed-stub-run>/retry", { body: {} });
  expect(retried.status).toBe(201);
  const terminal = await waitForRunTerminal(client, sessionId, retried.body.id, 120_000);
  expect(["budget_exhausted", "stopped", "failed"]).toContain(terminal.status);
  expect(terminal.status).not.toBe("running");
  ```
- Restore instruction: add this strict regression in the fix PR; keep main PR's realistic `maxTokens: 100000` fixture unchanged.
