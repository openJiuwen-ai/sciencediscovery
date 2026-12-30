# Issue #3182: SourceFile backslash paths and malformed ids (G-M07-09, G-M07-17)

- Issue: https://github.com/openJiuwen-ai/sciencediscovery/issues/3182
- Files (added by `issue-3182.patch`):
  - `apps/desktop/e2e/m07-gap-issue-09-sourcefile-backslash.spec.ts`
  - `apps/desktop/e2e/m07-gap-issue-17-malformed-sourcefile.spec.ts`
- Restored strict tests:
  - `G-M07-09 a SourceFile with backslash directories resolves its basename and matches the Artifact`
  - `G-M07-17 a malformed SourceFile id cannot read the report Session's same-named file`
- Observed failures on 2026-12-30 (baseline `be2c21912`):
  - `fileNameOf` leaves `subdir\data.csv` as the title and misses the `data.csv` Artifact catalog entry.
  - A `SourceFile` node id `source_file:data.csv` falls back to the report Session and issues `/api/sessions/<report>/file?path=data.csv`.
- Restore instruction: apply `issue-3182.patch` after the product fix lands; rerun both specs.
