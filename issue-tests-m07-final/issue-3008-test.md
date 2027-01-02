# Archived E2E-M07-WIN-17 and E2E-M07-REQ-13 — Windows export filename handling

Issue: #3008 (`Windows export filenames are not sanitized for reserved device names`)

Maintainer request: collaborator `ink999107` asked in
[comment 8170009310](https://github.com/openJiuwen-ai/sciencediscovery/issues/3008#issuecomment-8170009310)
to include the archived hard-assertion cases `E2E-M07-WIN-17` and
`E2E-M07-REQ-13` with the fix PR.

## Source and recovery

The requested archive path `issue-tests-m07-final/issue-3008.patch` (with
`issue-3008-test.md` / `issue-3008-test-block.ts`) does not exist in the
repository tree at base commit `5cc4461c6fafed5a9f6563045f10f78052140968`, nor in
the local refs. The cases were removed from the main test PR #2914 head
`64e327a7c42dfda25c5a46afd3fd1e66681e3bfa`
(`test(e2e): move M07 issue-linked cases to fix PR archives`), so they were
recovered from the immediately preceding tree of that commit:

```bash
git show 64e327a7c42dfda25c5a46afd3fd1e66681e3bfa^:application/e2e/packaged-m07-win-export.spec.ts
```

The recovered cases are preserved verbatim in:

- `issue-3008-test-block.ts` — the `E2E-META` headers and the
  `[windows-amd64] E2E-M07-WIN-17` and `[windows-amd64] E2E-M07-REQ-13` tests
  (lines 336–587 and 1486–1614 of the pre-removal spec).
- `issue-3008.patch` — a unified diff restoring both cases to the historical
  `application/e2e/packaged-m07-win-export.spec.ts` suite (against the same
  suite with those two cases removed).

The full Windows spec also depends on the archived `./packaged-m07-win.ts`
helpers and the installed NSIS Windows client, neither of which is present on
this Linux worktree.

## Execution status

- **Windows installed-client cases (`E2E-M07-WIN-17`, `E2E-M07-REQ-13`):
  BLOCKED in this environment.** Both cases call `requireInstalledWindows(info)`
  and require a HyperBot installed NSIS client plus Windows `userData`/`dataDir`;
  this Linux container cannot execute them. The cases are archived here as
  requested and are not re-added to the main test PR.
- **Linux-runnable equivalent:** `apps/desktop/e2e/export-filenames.spec.ts`
  exercises the same contract against the full Desktop Vite application with
  mocked `/api/**` routes:
  - the trajectory export walks the REQ-13 title matrix (`CON.txt`, `PRN.log`,
    `AUX`, `NUL`, `COM1`, `LPT9`, trailing dot/spaces, leading spaces,
    zero-width/bidi, control characters and extreme Unicode) plus the WIN-17
    long/illegal/spaced/normal titles, asserting the downloaded suggested
    basename keeps its suffix, byte cap, legal characters, non-reserved stem
    and trailing safety, and checks the downloaded NDJSON ends with a complete
    record;
  - the Skill ZIP export walks the same title matrix through
    `设置 › 技能 › 导出`, with `GET /api/skills/:id/package` mocked and the File
    System Access picker captured, asserting each sanitized `<name>.zip`
    suggested filename.

## Archive provenance

- Original PR: #2914 (head `64e327a7c42dfda25c5a46afd3fd1e66681e3bfa`)
- Removal commit: `64e327a7c42dfda25c5a46afd3fd1e66681e3bfa` (`test(e2e): move
  M07 issue-linked cases to fix PR archives`)
- Pre-removal parent: `55799a126007eeb337d9919ce6859a253e27619c`
- Original file: `application/e2e/packaged-m07-win-export.spec.ts`
