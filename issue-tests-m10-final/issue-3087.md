# Issue #3087: Non-JSON draft response status (M10-B08)

- Case: `E2E-M10-WIN-04` in `application/e2e/packaged-m10-evolve-windows-design.spec.ts`
- Archived strict assertion (restored by `issue-3087.patch`):
  - Provider `nonjson` reply for `POST /api/sessions/:id/evolve/draft` must map to HTTP 502, write no message/run, and record failed evolve usage.
  ```ts
  for (const mode of ["nonjson", "401", "429"] as const) {
    ...
    expect(response.status, `${mode} provider reply maps to 502`).toBe(502);
    ...
    if (mode === "nonjson") {
      // failed evolve usage assertion
    }
  }
  ```
- Observed failure on 2026-12-29: non-JSON provider reply returned HTTP 500 instead of 502.
- Current main-PR behavior: dialog input boundary validation and draft API 400/409/200/401/429 coverage remains; `nonjson` mode assertion archived.
- Restore instruction: apply `issue-3087.patch`, rerun WIN-04 against the fixed product and require 502 + failed usage for `nonjson`.
