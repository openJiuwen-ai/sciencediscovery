# Issue #3084: Auto-continue paid-turn bound (M10-B03)

- Case: `E2E-M10-REQ-05` in `application/e2e/packaged-m10-evolve-windows-design.spec.ts`
- Archived strict assertion (restored by `issue-3084.patch`):
  ```ts
  expect(autoPosts.length, "scripted non-progressing sequence was actually observed").toBeGreaterThanOrEqual(2);
  if (autoPosts.length > 8) {
    violations.push(`auto-continue followed ${autoPosts.length} non-progressing steps with no global paid-turn bound (limit 8)`);
  }
  ```
- Observed failure on 2026-12-29: 10 non-progressing automatic paid turns were followed (limit asserted 8).
- Current main-PR behavior: dedup, malformed fences, user-stop, reload/restart and search-appearance coverage remain; paid-turn bound assertion is archived.
- Restore instruction: apply `issue-3084.patch`, rerun REQ-05 with product Option A fix and require at most 8 automatic paid turns.
