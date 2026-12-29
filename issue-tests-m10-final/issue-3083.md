# Issue #3083: Evolve composer/message readiness gate (M10-B02)

- Case: `E2E-M10-REQ-02` in `application/e2e/packaged-m10-evolve-windows-runtime.spec.ts`
- Archived strict assertions (restored by `issue-3083.patch`):
  - An already-filled composer draft (`/evolve-design ...`) must not start a chat run or paid model turn while runtime is `error`.
  - Direct `POST /api/sessions/:id/messages` with a design command must be refused (4xx), must not store messages/start runs, and must make no model call.
- Observed failure on 2026-12-29: composer draft and message API both accepted/started paid model turns while unready; messages/runs/model call counts increased.
- Current main-PR behavior: UI dialog blocking and recovery path remain; composer/message readiness assertions archived.
- Restore instruction: apply `issue-3083.patch` on the stripped branch (restores shared `violations` scaffold too), rerun REQ-02 against the fixed product and assert no message/run/model side effects. Do not stack with #3082 patch without merging the scaffold.
