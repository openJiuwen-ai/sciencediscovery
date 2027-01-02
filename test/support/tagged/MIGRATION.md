# Shared tagged test plan

The tagged runner is the source of truth for L1, UT, and ST selection. Each
test source declares its category, target, tier, and capability requirements.
The runner freezes the plan before execution and records every planned
identity in its result directory.

Desktop browser specs have separate Playwright plans in `apps/desktop/e2e`,
`apps/desktop/e2e-real`, and `apps/desktop/e2e-stack`. Run tagged layers with
`pnpm ci:l1`, `pnpm ci:ut`, and `pnpm ci:st`. Run Desktop browser checks with
`pnpm ci:e2e`, or `CI_ALLOW_REAL=1 pnpm ci:e2e:real` once the isolated
smoke prerequisites are available.

The gate targets the selected Linux architecture (x86_64 or ARM64). The ST
runner owns an isolated JiuwenSwarm instance for each concurrent Swarm lane.

## Opt-in tagged cases

- `status:external` covers tests needing live services or fixtures, such as
  the memory-graph Neo4j cases and SSH Runner deployment. Nightly and Release
  provision the three Linux external ST fixture groups separately.
- `CI_ALLOW_REAL=1 pnpm ci:st:real` selects the real agent-loop ST. Set
  `SCIENCE_AGENT_LLM_BASE_URL`, `SCIENCE_AGENT_LLM_MODEL`, and
  `SCIENCE_AGENT_LLM_API_TOKEN`.
- `CI_ALLOW_NPU=1 SCIENCE_AGENT_NPU_PYTHON=/path/to/npu/python pnpm ci:st:npu`
  runs the `npu` profile's ST slice on a Linux/amd64 Ascend host.
- Cases tagged `os:macos` select on an eligible macOS target. For example,
  run `pnpm --filter @sciencediscovery/runner test` on macOS to exercise
  Seatbelt.

Collect `plan.json`, `preflight.json`, and `summary.json` under
`.test-runs/<slice>` or the configured `CI_RESULTS_DIR`. The shared runner
treats a missing prerequisite as a failed preflight and reconciles execution
with the frozen plan. See [tagged runner commands](README.md) and
[CI operations](../../../.ci/README.md) for the current entry points.
