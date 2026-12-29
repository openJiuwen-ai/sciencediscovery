# Desktop MCP stack journey

This browser journey drives the desktop UI against a running, isolated API and
Runner. It starts its own deterministic local model stub and uses the SDK STDIO
Echo fixture on the API host. API responses and MCP tool calls use the product.

The journey covers checking the add form defaults, uploading JSON and confirming
its import (the server remains disabled), discovering two tools, enabling and selecting the source,
editing the description and reloading, calling Echo from chat and checking
the successful invocation and model-visible tool result, and cancelling then
confirming deletion. It verifies that deletion persists and removes the
default connector reference. Temporary project, session, model and server
records are removed in teardown.

## Running

Start an isolated product stack from the candidate checkout, with its own data
directory, ports and token. The API and this test must share the checkout so
the STDIO fixture path is available on the API host. Use the existing
`scripts/start-stack.sh --mode local --no-jiuwenswarm` entry point for the
native agent backend.

With `E2E_BASE_URL` pointing at that loopback API and `E2E_API_TOKEN` set to
its local access token, run from the repository root.

```bash
node test/sync-e2e.mjs --write
npm ci --prefix .e2e
node test/sync-e2e.mjs --link
.e2e/node_modules/.bin/playwright install chromium
.e2e/node_modules/.bin/playwright test \
  --config apps/desktop/e2e-stack/playwright.config.ts
```

The config reuses the desktop Vite entry on port 4176 and proxies it to
`E2E_BASE_URL`, whose fallback is the test-stack port 4410. Each step writes
a screenshot and a journey report. Reports and results go under the ignored
`.e2e/` directory.

The test requires no external model credentials. It registers and removes its
own local model profile. Missing stack credentials or unhealthy required services
fail the journey. The default desktop mock suite and this stack entry are run
locally and have not been added to the repository CI catalog.

## Migrated service journeys

The stack entry also drives the migrated deterministic research journeys through the Desktop frontend. They use the isolated API and Runner with local model scripts, and keep the original tool, artifact, source, cancellation, compression, and Specialist assertions.

| File group | Coverage |
| --- | --- |
| `literature-review-artifacts.spec.ts` | Artifact isolation, version identity, reload persistence, and delivery |
| `literature-review-context.spec.ts` | Bounded output recovery and Swarm context compression evidence |
| `literature-review-lifecycle.spec.ts` | Malformed model output, queueing, failure, deadline, and cancellation recovery |
| `literature-review-sources.spec.ts` | Offline literature source fallback, governed PDF handling, and source identity |
| `literature-methods-disclosure.spec.ts` | Brief-scan Methods/Search disclosure, provider failure/fallback/empty counts, and desktop language policy in saved and visible reports (mocked fixture only; real-provider verification is separate) |
| `swarm-research.spec.ts` | Child tool failure recovery and parent artifact delivery |
| `swarm-tool-failure.spec.ts` | Validation, HTTP 503, and disconnect recovery with concurrent child survival |
| `swarm-specialist-mcp.spec.ts` | Custom Specialist instructions, dedicated MCP access, and citation isolation |
| `idea-tree-race.spec.ts` | R layer: Idea Tree double-submit, pause/end/continue race, late response isolation across Sessions, and duplicate terminal SSE de-duplication under Hyperbot with a local deterministic model |
| `idea-tree-state.spec.ts` | R layer: IDEA-LIFE-02 budget exhaustion is terminal, preserves nodes, refuses continue, and stays stopped across reopen and stack restart under Hyperbot with a local deterministic model |
| `research-package-fault.spec.ts` | Package fault recovery: an interrupted import leaves no half session and retry creates one read-only snapshot |

The `idea-tree-race.spec.ts` R-layer journey requires the Hyperbot backend and a provisioned Hyperbot runtime (`SCIENCE_E2E_HYPERBOT_HOME`). Its `requireStack()` gate also requires `agentExecutor=hyperbot`, a configured and enabled HyperBot connection with a Bot and tool catalog, `backend=hyperbot` skills, and a ready Runner. With that runtime available, run it through the isolated stack wrapper:

```bash
CI_E2E_BACKEND=hyperbot bash .ci/run-desktop-research.sh --mocked \
  node .e2e/node_modules/playwright/cli.js test \
  --config apps/desktop/e2e-stack/playwright.config.ts \
  apps/desktop/e2e-stack/idea-tree-race.spec.ts
```

The `idea-tree-state.spec.ts` R-layer journey requires the Hyperbot backend and a provisioned Hyperbot runtime (`SCIENCE_E2E_HYPERBOT_HOME`). With that runtime available, run it once through the isolated stack wrapper:

```bash
CI_E2E_BACKEND=hyperbot bash .ci/run-desktop-research.sh --mocked \
  node .e2e/node_modules/playwright/cli.js test \
  --config apps/desktop/e2e-stack/playwright.config.ts \
  apps/desktop/e2e-stack/idea-tree-state.spec.ts
```

The benchmark-specific real journeys live in `../e2e-real`. This stack entry is the manual service-backed Desktop path for deterministic cases and is separate from the in-browser API-mocked suite.
