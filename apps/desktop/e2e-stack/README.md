# Desktop Full-Stack E2E (`apps/desktop/e2e-stack`)

Browser journeys that drive the **Desktop UI** (`apps/desktop`) against a **real, isolated local API and Runner** with a deterministic local stub model (no `/api/**` memory mocks and no external LLM credentials required).

## Specs

| File | Coverage |
| --- | --- |
| `custom-mcp.spec.ts` | Custom STDIO MCP import, tool discovery, enablement, chat invocation, and deletion |
| `global-search-test.spec.ts` | Global search (`Ctrl+K`), real API/CAS indexing, and archived-session exclusion |
| `structure-viewer-test.spec.ts` | Real `.pdb` workspace upload and Mol* 3D structure viewer rendering vs plain text |
| `scientific-memory-test.spec.ts` | Scientific Memory settings write-through across reload and traceable stub-model turn |
| `evolve-and-idea-tree-test.spec.ts` | Desktop Idea Tree & Evolve live API connectivity and slash palette entry |
| `skill-marketplace-and-package-test.spec.ts` | Desktop Settings → Skills live catalog and Research Package export/import round-trip |
| `usage-archive-and-reviewer-test.spec.ts` | Model Usage accounting, Session archive/unarchive lifecycle, and Reviewer auto-audit setting persistence |
| `recovery-and-isolation-test.spec.ts` | Desktop full-stack Run reload recovery (GJ-02) and two-Session workspace/transcript isolation (GJ-06) |

## CI entry

Catalogued as `e2e.desktop-stack` in `.ci/test-catalog.mjs` and driven by:

```bash
node test/sync-e2e.mjs --write
npm ci --prefix .e2e
node test/sync-e2e.mjs --link
.e2e/node_modules/.bin/playwright install chromium
.e2e/node_modules/.bin/playwright test \
  --config apps/desktop/e2e-stack/playwright.config.ts
```

## Running locally

The test requires no external model credentials. It registers and removes its
own local model profile. Missing stack credentials or unhealthy required services
fail the journey. The client workflow runs this suite against an isolated JiuwenSwarm stack.

## Migrated service journeys

The stack entry also drives the migrated deterministic research journeys through the Desktop frontend. They use the isolated API and Runner with local model scripts, and keep the original tool, artifact, source, cancellation, compression, and Specialist assertions.

| File group | Coverage |
| --- | --- |
| `literature-review-artifacts.spec.ts` | Artifact isolation, version identity, reload persistence, and delivery |
| `literature-review-context.spec.ts` | Bounded output recovery and Swarm context compression evidence |
| `literature-review-lifecycle.spec.ts` | Malformed model output, queueing, failure, deadline, and cancellation recovery |
| `literature-review-sources.spec.ts` | Offline literature source fallback, governed PDF handling, and source identity |
| `swarm-research.spec.ts` | Child tool failure recovery and parent artifact delivery |
| `swarm-tool-failure.spec.ts` | Validation, HTTP 503, and disconnect recovery with concurrent child survival |
| `swarm-specialist-mcp.spec.ts` | Custom Specialist instructions, dedicated MCP access, and citation isolation |

The benchmark-specific real journeys live in `../e2e-real`. This stack entry is the manual service-backed Desktop path for deterministic cases and is separate from the in-browser API-mocked suite.
