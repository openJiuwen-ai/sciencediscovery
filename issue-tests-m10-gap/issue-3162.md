# Issue #3162: corrupt run.json breaks run listing and orphan adoption (G-边-01)

- Issue: https://github.com/openJiuwen-ai/sciencediscovery/issues/3162
- Files: `services/api/src/evolution/store.test.ts`, `services/api/src/evolution/routes.test.ts`, `services/api/src/evolution/orchestrator.test.ts`
- Restored by `issue-3162.patch`:
  - `store.test.ts`: a corrupt `run.json` is skipped by `listRuns()` (scoped and cross-session) while healthy runs are returned.
  - `routes.test.ts`: `GET /api/evolve/runs?sessionId=...` and cross-session `GET /api/evolve/runs` return 200 and only healthy runs.
  - `orchestrator.test.ts`: `adoptOrphanedRuns()` still stops/settles a healthy running orphan beside a corrupt record.
- Observed failures on 2026-12-30 (baseline `0e7c4a634`):
  - `listRuns()` threw `EvolutionStoreError: Corrupt evolve run record: run-bad`.
  - The route returned HTTP 500 for both list shapes.
  - `adoptOrphanedRuns()` threw before sending any `/stop`, so the healthy orphan stayed running and the sidecar could keep spending (#1616).
- Working half already covered in the test branch: `listActiveRunsForSessions()` skips the corrupt record, and individual run routes return 404 (not 500).
- Restore instruction: apply `issue-3162.patch` on the test branch after the product fix lands; rerun the three API test files.
