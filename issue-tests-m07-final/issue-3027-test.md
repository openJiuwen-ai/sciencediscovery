# Archived E2E-M07-REQ-07 — Evidence citations stay consistent when sources change

Issue: #3027 (`Evidence source preview silently switches to the latest file without a snapshot/latest indicator`)

Maintainer request: assignee ink999107 asked in
[comment 8170905433](https://github.com/openJiuwen-ai/sciencediscovery/issues/3027#issuecomment-8170905433)
to include the archived hard-assertion case `E2E-M07-REQ-07` with the fix PR.
The maintainer later approved Option A in
[comment 8178466336](https://github.com/openJiuwen-ai/sciencediscovery/issues/3027#issuecomment-8178466336):
snapshot-first preview with an explicitly labeled latest/drift fallback.

## Source and recovery

The requested archive path `issue-tests-m07-final/issue-3027.patch` (with
`issue-3027-test.md` / `issue-3027-test-block.ts`) does not exist in the
repository tree at this task's base commit `5cc4461c6`, nor in any local ref.
The original Windows installed-client case lived in
`application/e2e/packaged-m07-win-evidence.spec.ts` and was removed by
`c9a7b1aa0` (`test(e2e): move remaining M07 issue cases to fix PR archives`) on
PR #2914 head `c9a7b1aa0d020b4783a24ecdcbc3c818d4066245`. The file content at
that removal's parent is identical to commit
`9bb84a59e4d0d02855be6f8233aea7c660443a6e:application/e2e/packaged-m07-win-evidence.spec.ts`
after the REQ-06 removal, so the case was recovered from that pre-removal tree:

```bash
git show 9bb84a59e4d0d02855be6f8233aea7c660443a6e:application/e2e/packaged-m07-win-evidence.spec.ts
```

The recovered case is preserved verbatim in:

- `issue-3027-test-block.ts` — the `E2E-META` header and
  `[windows-amd64] E2E-M07-REQ-07` test (lines 2090–2309 of the pre-removal
  spec).
- `issue-3027.patch` — the reverse of `c9a7b1aa0`'s REQ-07 removal hunk against
  `application/e2e/packaged-m07-win-evidence.spec.ts`, restoring the case to
  that historical Windows suite.

The full Windows spec also depends on the archived `./packaged-m07-win.ts`
helpers and the installed NSIS Windows client, neither of which is present on
this Linux worktree.

## Execution status

- **Windows installed-client case (`E2E-M07-REQ-07`): BLOCKED in this
  environment.** The case calls `requireInstalledWindows(info)`, a HyperBot
  installed NSIS client and Windows `userData`/`dataDir`; this Linux container
  cannot execute it. The case is archived here as requested and is not
  re-added to the main test PR.
- **Linux-runnable equivalent:** `apps/desktop/e2e/evidence-source-preview.spec.ts`
  exercises the Option A contract against the full Desktop Vite application
  with mocked `/api/**` routes: a newer artifact version plus edited workspace
  still previews the cited snapshot bytes with the snapshot indicator; an edited
  workspace with no matching cited snapshot explicitly labels latest/drifted
  content; and a missing workspace source shows the missing state without
  presenting stale bytes.

## Archive provenance

- Original PR: #2914 (head `c9a7b1aa0d020b4783a24ecdcbc3c818d4066245`)
- Removal commit: `c9a7b1aa0d020b4783a24ecdcbc3c818d4066245` (`test(e2e): move
  remaining M07 issue cases to fix PR archives`)
- Pre-removal parent: `c9a7b1aa0d020b4783a24ecdcbc3c818d4066245^`
- Original file: `application/e2e/packaged-m07-win-evidence.spec.ts`
