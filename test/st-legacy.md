# Desktop, service and CI ST suites

These five suites add 1,889 registered case IDs in this PR. Several IDs share
a driver and assertions. Each result reports what its driver exercised for
that case ID.

API Reviewer, Agent Runner, Research MCP and Data/CI each run in their own
CI job. The Desktop UI-ST and mocked E2E job runs Client Electron.

Run from the repository root after installing the workspace dependencies and
building the required packages. The manifest-driven Node suites are invoked
explicitly because their identities are loaded from JSON rather than declared
in the test source.

| Suite | IDs | Command |
| --- | ---: | --- |
| Client Electron | 428 | `node .e2e/node_modules/playwright/cli.js test client-electron-manifest.spec.ts --config apps/desktop/e2e/playwright.config.ts` |
| API Reviewer | 280 | `node test/api/run_st_api_reviewer.mjs` |
| Agent Runner | 512 | `node --import tsx --test services/runner/test/agent-runner-st.legacy.ts` |
| Research MCP | 499 | `node --import tsx --test .ci/st-research-mcp.legacy.mjs` |
| Data/CI | 170 | `node --import tsx --test .ci/st-data-ci.legacy.mjs` |

API/Reviewer starts a real JiuwenSwarm and Adapter on Linux and macOS if one
was not supplied. To reuse a running stack, run under
`scripts/with-jiuwenswarm.sh` or pass its public Adapter URL with `--base`.

Use the repository's Desktop Playwright setup for Client Electron. The Agent
Runner suite requires Linux with a working Bubblewrap sandbox. To run
`R2-PY-025` by itself, set `SCIENCE_ST_ANTIBODY_PYTHON` to the prepared
Linux interpreter for its dependency check. Select the case with
`node --test --test-name-pattern=R2-PY-025 .ci/scientific-skill-cli.test.mjs`.
