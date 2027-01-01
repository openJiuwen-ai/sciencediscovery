# Issue #3090: Double-click send creates two design messages (M10-B11)

- Case: `E2E-M10-REQ-15` in `application/e2e/packaged-m10-evolve-windows-runtime.spec.ts`
- Archived strict assertion (restored by `issue-3090.patch`):
  ```ts
  const designPosts = messagePostsA.filter((body) => (JSON.parse(body) as { content?: string }).content?.includes("/evolve-design") === true);
  if (designPosts.length !== 1) violations.push(`double-click produced ${designPosts.length} design message posts`);
  ```
- Observed failure on 2026-12-29: double-clicking Send produced 2 `/evolve-design` message POSTs (only one run was created).
- Current main-PR behavior: at-most-one active run, concurrent API refusal, next-experiment and archived refusal checks remain; single-design-post assertion archived.
- Restore instruction: apply `issue-3090.patch`, rerun REQ-15 against the fixed send guard and require exactly 1 design message POST.
