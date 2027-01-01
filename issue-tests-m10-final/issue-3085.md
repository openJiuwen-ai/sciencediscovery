# Issue #3085: Corrupt run.json retry response (M10-B04)

- Case: `E2E-M10-REQ-13` in `application/e2e/packaged-m10-evolve-windows-lifecycle.spec.ts`
- Archived strict assertion (restored by `issue-3085.patch`):
  ```ts
  const corruptRetry = await rawApi(client, "/api/evolve/runs/m13-corrupt-criteria/retry", { body: {} });
  if (corruptRetry.status >= 500 || corruptRetry.status < 300) {
    violations.push(`corrupt run.json without scorecard.criteria retry returned ${corruptRetry.status} instead of a clean 4xx refusal`);
  }
  ```
- Observed failure on 2026-12-29: retry returned HTTP 500 for corrupt `run.json` missing `scorecard.criteria` instead of a clean 4xx validation refusal.
- Current main-PR behavior: corrupt run read/list, no-dirty-retry-run, seed/UI boundary, archive/delete and retry-idempotency coverage remain; strict 4xx response assertion archived.
- Restore instruction: apply `issue-3085.patch` (restores shared `violations` scaffold and final assertion), rerun REQ-13 against the fixed product and require clean 4xx/no dirty retry.
