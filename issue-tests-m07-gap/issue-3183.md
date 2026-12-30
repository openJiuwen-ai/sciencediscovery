# Issue #3183: graph-first provenance keeps only one execution run (G-M07-18)

- Issue: https://github.com/openJiuwen-ai/sciencediscovery/issues/3183
- File (added by `issue-3183.patch`): `services/api/src/artifacts/gap-graph-runs.test.ts`
- Restored strict test: `G-M07-18 graph-first provenance returns every execution run's code and log`
- Observed failure on 2026-12-30 (baseline `be2c21912`): with a version carrying `executionRunIds: ["run-current", "run-historical"]`, the graph path returns 1 code entry and 1 executionLog entry while the store path returns 2 (`1 !== 2`).
- Restore instruction: apply `issue-3183.patch` after the product fix lands; run `node --import tsx --test src/artifacts/gap-graph-runs.test.ts` in `services/api`.
