# apps/desktop real E2E (tiers L3–L5)

The merge profile runs `.ci/run-desktop-real-isolated.mjs` after the L2 gates.
It creates an empty API catalog, shares the workspace root with the local
Runner, and registers a second Runner through the direct HTTP connection. The
launcher uses temporary directories and loopback ports. It runs the
`e2e.desktop-real` wrapper and publishes the Playwright plan, execution report,
and reconciled summary as `desktop-real-results`.

The desktop counterpart of the `tier:l3` merge-gate journeys: a real API, a
real Runner and a real model, driven through the desktop browser entry instead
of a mock. The mock entry lives in [`../e2e`](../e2e/README.md) and stays the
PR-level (L2) suite.

The two entries are separate on purpose. A mocked case must never be counted
as evidence for a real one, and a real one must not need credentials to be
collected.

## What runs

| File | Tier | Journey |
|---|---|---|
| `setup.real.spec.ts` | L3 | first-run wizard against a real endpoint; needs an **empty** model catalog |
| `models.real.spec.ts` | L3 | 设置 › 模型 › 测试连接 against the real endpoint |
| `conversation.real.spec.ts` | L3 | real stream and persistence; Stop cancels the live Run |
| `permission.real.spec.ts` | L3 | real `run_shell` approval, then the same Run finishes |
| `workspace.real.spec.ts` | L3 | real upload, file list and preview |
| `runner.real.spec.ts` | L3 | real Runner catalog: built-in Runner navigation and a connected Runner's resources |
| `artifact-version-test.real.spec.ts` | L4 | real model artifact v1 generation, v2 revision, and Desktop workspace version visibility |
| `reviewer-test.real.spec.ts` | L4 | real model report delivery triggering Reviewer Specialist automatic audit |

Every test carries the Desktop real-suite metadata for the L3 tier.

This suite is Linux-only. The Windows and macOS journeys are a separate suite
with a stubbed model, the [`native-*.spec.ts` and `macos-*.spec.ts` files](../e2e/README.md#native-platform-journeys),
which Nightly runs on GitHub-hosted Windows and macOS runners; the two macOS
System Events journeys remain manual.
[`.ci/manual-desktop-tests.md`](../../../.ci/manual-desktop-tests.md) says which
platform journeys are scheduled and on which runner.

A journey needs a real model. `E2E_MODEL_ID` reuses one already on the stack
and never deletes it; without it, the suite registers an owned profile from
`E2E_LLM_BASE_URL`/`E2E_LLM_MODEL`/`E2E_LLM_TOKEN` and removes it afterwards.
Reuse is the right mode against a workstation instance whose key is stored
server-side: the probe and the conversation still reach the real endpoint.

## Running it

From the repository root:

```bash
export E2E_API_TOKEN=...           # the token the stack printed on first start
export E2E_BASE_URL=http://127.0.0.1:4410
export E2E_LLM_BASE_URL=https://.../v1
export E2E_LLM_MODEL=...
export E2E_LLM_TOKEN=...

# Or, when the stack already holds a profile whose key cannot be exported:
export E2E_MODEL_ID=...            # id from GET /api/models

PLAYWRIGHT_BROWSERS_PATH="$PWD/.e2e/browsers" \
  apps/desktop/e2e-real/node_modules/.bin/playwright test \
  --config apps/desktop/e2e-real/playwright.config.ts
```

`apps/desktop/e2e-real/node_modules` is a local symlink to `.e2e/node_modules`;
neither it nor `test-results/` is committed.

The config starts the desktop Vite server on **4176** (not the mock suite's
4175) and proxies `/api` and `/health` to `E2E_BASE_URL`. It never falls back to
the product's own 4310 default, so a run cannot write into a person's instance.

## Provisioning the remote-resource case

`runner.real.spec.ts`'s second case needs a connected remote Runner. A Runner
with its **own** `SCIENCE_AGENT_DATA_DIR` is enough: it is a real Runner process
over loopback, not an SSH host, and it never shares the stack's workspaces.

Start it from the same checkout/build as the API under test:

```bash
TOKEN=$(openssl rand -hex 24)
DATA=$(mktemp -d)
SCIENCE_AGENT_RUNNER_TOKEN="$TOKEN" \
SCIENCE_AGENT_RUNNER_PORT=4411 \
SCIENCE_AGENT_DATA_DIR="$DATA" \
SCIENCE_AGENT_NPU_BROKER=0 SCIENTIFIC_ENVS=0 \
  node services/runner/dist/server.js &
```

Register it with the stack, then ask the API to connect it:

```bash
curl -sS -X POST "$E2E_BASE_URL/api/runners" \
  -H "authorization: Bearer $E2E_API_TOKEN" \
  -H "content-type: application/json" \
  -d "{\"alias\":\"desktop-e2e\",\"connectionKind\":\"direct\",
       \"endpoint\":{\"host\":\"127.0.0.1\",\"port\":4411,\"protocol\":\"http\"},
       \"token\":\"$TOKEN\"}"

curl -sS -X POST "$E2E_BASE_URL/api/runners/<id>/connect" \
  -H "authorization: Bearer $E2E_API_TOKEN"
```

`connect` answers `ready` and the catalog then carries the Runner's
`runnerStatus.resources` — the readings the case asserts. Remove it afterwards:

```bash
curl -sS -X DELETE "$E2E_BASE_URL/api/remote-hosts/<id>" \
  -H "authorization: Bearer $E2E_API_TOKEN"
kill %1
rm -rf "$DATA"
```

## Skips

The wrapper reports missing credentials, an absent stack, and a nonempty
catalog for the first-run case as `BLOCKED`. A manually supplied stack without
an eligible remote Runner reports `CAPABILITY_NOT_PRESENT` for the Runner
cases. Authentication failures such as HTTP 401/403 fail the smoke. The merge
job provisions both capabilities and requires all eight identities to pass.

## What is still not covered

- Artifact generation and version switching against a real model. The existing
  real API suite covers backend artifact delivery; here the workspace case stops
  at real upload → list → preview.
- The direct remote Runner fixture uses loopback HTTP. SSH deployment and NPU
  hardware execution need separate evidence.

## Data cleanup

Each test removes the Project, Session and model profile it created in
`finally`, through a fresh request context so a torn-down page cannot leave
records behind. The one exception is `setup.real.spec.ts`, which by definition
writes the first model of a throwaway stack.

## Benchmark journeys

The Desktop real entry also owns the benchmark-specific browser journeys. They use the Desktop sidebar and composer, then keep the existing service polling, artifact collection, and evaluator logic.

| File | Tier | Coverage |
| --- | --- | --- |
| `biomnibench-da.real.spec.ts` | L5 | BiomniBench-DA public task execution, artifact delivery, resource metrics, and rubric scoring |
| `deepresearchbench.real.spec.ts` | L4 | DeepResearchBench samples, final report delivery, and optional RACE/FACT evaluation |
| `research-team.real.spec.ts` | L4 | Research-team extension, Specialist, MCP signoff, delivery, and independent quality scoring |
| `literature-review-immune-liver.real.spec.ts` | L4 | Live literature-only Desktop journey with report, counts, chart, and contradiction checks |
| `evolve-compression.real.spec.ts` | L4 | PUCT text-compression tutorial execution and independent search score recording |
| `evolve-srbench.real.spec.ts` | L4 | LLM-SRBench seeded problem, Desktop evolve design flow, and PUCT result delivery |

These cases are opt-in and can be long-running. The CI wrapper applies the profile-specific grep before collection, so an L4 benchmark cannot enter the merge profile and an L5 Biomni task cannot enter the daily profile.
