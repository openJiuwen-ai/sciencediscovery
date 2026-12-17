# Desktop, service and CI ST suites

The inventory records 1,889 case IDs across five suites. The four service
and CI drivers account for 1,461 IDs. The remaining 428 IDs belong to the
Client Electron manifest delivered by the Desktop change. Its dedicated
Playwright entry runs shared browser probes separately from the mocked gate.
These observations are recorded as `WEAK` for the named scenarios. A
scenario needs its own final-state assertion to count as `PASS`.

A registered ID identifies a scenario in the inventory. A passing driver
establishes only the behavior its assertions exercise. API Reviewer makes
endpoint-specific assertions where supported. Agent Runner and Research MCP
reuse product-backed probes across IDs. Data/CI distinguishes direct proxy
policy assertions from fixture-only results. The latter retain their smoke
assertions and report `NOT_IMPLEMENTED` for the named product scenario.
Use the recorded evidence scope when interpreting the results.

Run from the repository root after installing the workspace dependencies and
building the required packages. The manifest-driven Node suites are invoked
explicitly because their identities are loaded from JSON rather than declared
in the test source.

| Suite | IDs | Command |
| --- | ---: | --- |
| Client Electron | 428 | `node .e2e/node_modules/playwright/cli.js test --config apps/desktop/e2e/client-electron-manifest.config.ts` (arrives with #2244) |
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
