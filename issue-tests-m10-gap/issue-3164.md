# Issue #3164: OpenEvolve adopt message promises a resume the engine refuses (G-态-01)

- Issue: https://github.com/openJiuwen-ai/sciencediscovery/issues/3164
- File: `services/api/src/evolution/orchestrator.test.ts`
- Restored by `issue-3164.patch`:
  - `an adopted OpenEvolve run does not promise a resume the engine refuses`: after `adoptOrphanedRuns()` the OpenEvolve run is `failed` / `service_restart` and its `error` must not match `/it can be resumed/`.
- Observed failure on 2026-12-30 (baseline `0e7c4a634`):
  - `orchestrator.ts` only special-cases `run.algorithm === "puct"`; OpenEvolve receives `"...; it can be resumed"`.
  - `openevolve_engine.py` `_refuse_unrunnable()` refuses `resume_from_sequence > 0` just like PUCT, and there is no resume route or desktop control.
- Related working coverage added in the test branch: OpenEvolve stop, token-budget stop, and adopt stop/settle lifecycle on the API orchestrator.
- Restore instruction: apply `issue-3164.patch` after the product fix lands; rerun `orchestrator.test.ts`.
