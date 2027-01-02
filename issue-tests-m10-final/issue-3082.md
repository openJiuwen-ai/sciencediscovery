# Issue #3082: Evolve draft API readiness gate (M10-B01)

- Case: `E2E-M10-REQ-02` in `application/e2e/packaged-m10-evolve-windows-runtime.spec.ts`
- Archived strict assertion (restored by `issue-3082.patch`):
  - While the Evolve sidecar is killed and `/api/evolve/status` is `error`, `POST /api/sessions/:id/evolve/draft` must return 503 and must not call the provider.
- Observed failure on 2026-12-29 (0.4.4 Windows installed client): draft returned 200 while runtime error and model calls increased (`draft endpoint accepted/answered 200 while runtime error (expected 503); draft endpoint called the model while runtime error`).
- Current main-PR behavior: REQ-02 keeps UI dialog blocking, history readability, tray hide/show and recovery checks; direct draft readiness assertion is archived.
- Restore instruction: on the stripped branch apply `issue-3082.patch` (it also restores the shared `violations` scaffold), rerun REQ-02 against the fixed product and require 503/no provider call. Do not apply #3082 and #3083 patches together without merging their shared scaffold.
