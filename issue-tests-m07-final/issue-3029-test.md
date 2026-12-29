# Archived E2E-M07-REQ-11 — second-level sub-agent trajectory timeline

Issue: #3029 (`Second-level sub-agents are omitted from the trajectory ledger and timeline`)

Maintainer request: collaborator/assignee ink999107 asked in
[comment 8170906672](https://github.com/openJiuwen-ai/sciencediscovery/issues/3029#issuecomment-8170906672)
to include the archived hard-assertion case `E2E-M07-REQ-11` with the fix PR.

## Source and recovery

The requested archive path `issue-tests-m07-final/issue-3029.patch` (with
`issue-3029-test.md` / `issue-3029-test-block.ts`) does not exist in the
repository tree at PR #2914 head `c9a7b1aa0d020b4783a24ecdcbc3c818d4066245`
(`ink999107/sciencediscovery` branch `test/e2e-m07-path-state-bound`), nor in
any local ref. That head commit only removed the case from
`application/e2e/packaged-m07-win-trajectory.spec.ts` (`test(e2e): move
remaining M07 issue cases to fix PR archives`), so the case was recovered from
the immediately preceding tree of the same PR branch:

```bash
git show c9a7b1aa0d020b4783a24ecdcbc3c818d4066245^:application/e2e/packaged-m07-win-trajectory.spec.ts
```

The recovered case is preserved verbatim in:

- `issue-3029-test-block.ts` — the `E2E-META` header and
  `[windows-amd64] E2E-M07-REQ-11` test (lines 1899–2065 of the pre-removal
  spec).
- `issue-3029.patch` — the reverse of `c9a7b1aa0d02`'s removal hunk against
  `application/e2e/packaged-m07-win-trajectory.spec.ts`, restoring the case to
  that historical Windows suite.

The full Windows spec also depends on the archived `./packaged-m07-win.ts`
helpers and the installed NSIS Windows client, neither of which is present on
this Linux worktree.

## Execution status

- **Windows installed-client case (`E2E-M07-REQ-11`): BLOCKED in this
  environment.** The case calls `requireInstalledWindows(info)`, a HyperBot
  installed NSIS client and Windows `userData`/`dataDir`; this Linux container
  cannot execute it. The case is archived here as requested and is not
  re-added to the main test PR.
- **Linux-runnable equivalent:** `apps/desktop/e2e/trajectory-nested-agents.spec.ts`
  exercises the same contract against the full Desktop Vite application with
  mocked `/api/**` routes: a `main -> child -> grandchild` index, nested
  expansion, attributable timeline lanes (`↳ 二级子任务`, hover title `核查结构 / 二级子任务`), nested
  block selection, zoom/drag focus, nested search auto-open, and reload
  persistence.

## Archive provenance

- Original PR: #2914 (head `c9a7b1aa0d020b4783a24ecdcbc3c818d4066245`)
- Removal commit: `c9a7b1aa0d020b4783a24ecdcbc3c818d4066245` (`test(e2e): move
  remaining M07 issue cases to fix PR archives`)
- Pre-removal parent: `c9a7b1aa0d020b4783a24ecdcbc3c818d4066245^`
- Original file: `application/e2e/packaged-m07-win-trajectory.spec.ts`
