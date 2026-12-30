# Scientific MCP and External Data Sources

## 1. Single runtime path

```text
Agent MCP tool → Node MCP Governance Broker → in-process Node MCP client (`mcp/node-client.ts`)
               → Python MCP server → CAS/cache/permission/audit
               → normalized McpToolResult
```

Legacy `invoke_connector`, `ConnectorBroker`, `ScienceSource`, and direct Node-provider paths are removed. See [MCP tool and protocol design](mcp-tool-protocol.md).

## 2. Responsibility boundary

- Python MCP performs provider queries, parameter/response validation, transient retry, and standard result construction.
- Node owns registry, Session authorization, identity/URL allowlist validation, concurrency/rate limiting, cache, CAS, and audit.
- External result content is always untrusted data.
- PDF worker handles only a completed local PDF and never performs retrieval.

Implementations are `packages/mcp-sources`, `packages/data-source`, `packages/artifact-manager`, and `packages/workspace`; the bundled Python MCP servers in gateway `*_mcp.py` (spawned by Node as stdio subprocesses using the gateway venv interpreter); the API's in-process MCP client and composition adapters; and `services/paper`.

## 3. Tool injection and model visibility

Three filters precede deferred model visibility.

### 3.1 Node injection path

1. Registry manifests declare MCP name, schema, permission, cache, routing, and prompt/citation information.
2. `McpSourceCatalog` compares the live server/tool catalog obtained through the in-process MCP client's `listTools` against compatible input schemas. Missing/incompatible tools enter `missingTools` and are hidden.
3. `createMcpWorkspaceTools` keeps only Session-enabled, catalog-available tools, names them `mcp__<sourceId>__<toolId>`, and executes through `McpGovernanceBroker`.
4. `createWorkspaceTools` marks MCP tools `deferred:true` with keyword/mode/priority routing; non-core built-ins follow the shared policy in `packages/tools/src/tool-visibility.ts`, while prompt-named eager tools stay first-turn visible.
5. The native loop's `visibleToolSpecs()` sends name/description/schema with each model request; execution `await`s the same handler in-process.

Unavailable or degraded effective sources (including Specialist additions) produce a visible run readiness diagnostic listing omitted tools. Healthy tools remain mounted. The agent assesses task importance with `mcp_readiness`: continue with a recorded reason for nonblocking omissions, or wait on a conversation repair card for important sources. Repair guidance points to MCP settings and catalog reload; rechecking does not grant permissions or modify the host. After repair, the same run can call formerly omitted tools through `mcp_recovered_call`, which retains the original source selection and normal broker authorization. Cancellation or a failed recheck is not successful recovery. This complements connector-picker readiness; it does not diagnose the original 0.2.0 deployment failure.

The connector picker shows catalog errors and omitted tool IDs for selected unavailable or degraded sources, keeping partial availability distinct from total failure. Sources mounted by the selected Specialist are checked and labelled separately; change the Specialist to remove those sources. Plugin-disabled sources stay excluded. Opening the picker checks current status, and Reload MCP catalog retries discovery without changing server configuration or granting permission. MCP settings changes and completed runs also refresh readiness. A failed status request is shown as unknown, never as ready.

JiuwenSwarm checks recovered-call approval at bridge dispatch using the concrete `mcp__<source>__<tool>` resource. Remembering one recovered tool does not authorize another source or tool; the generic recovery entry point never receives a standing grant.

### 3.2 Model visibility (native loop)

Deferred-tool registration lives in `packages/tools/src/deferred-tools.ts` and `registry.ts`; see [Agent backend](agent-backend.md) §6. In the native loop, a catalog adds synthetic `tool_search` and a name-only `<available-deferred-tools>` prompt section (kept names-only to avoid growing fixed system-prompt bytes). Unpromoted schemas stay out of the model's tool table; direct calls to them return a retryable search-first error. Promotions are run-scoped, and keyword `prefer` routing can promote the three highest-priority matches before the first model call.

JiuwenSwarm keeps SDK `progressive_tool_enabled: false` and filters model-bound tools through `registry.visibleSpecs()` inside its model gateway, so deferred schemas stay hidden until promoted by `tool_search` or routing hints. Hyperbot owns its own native `tool_search` and receives the full permitted catalog with `discover: true` on deferred tools; mounted MCP connectors and non-core built-ins follow the same discovery policy so their schemas load on demand. In every executor, catalog availability and Session enablement still gate which MCP tools exist.

## 4. Initial sources

Literature: PubMed, arXiv, Europe PMC, bioRxiv, medRxiv. Databases: UniProt, PDB, Ensembl, Reactome, ClinVar, ChEMBL, GEO. A missing or incompatible tool makes its source degraded and unavailable to the Agent.

## 5. Local LLM Wiki

`llm-wiki` reads an LLM Wiki knowledge base of any domain through the bundled stdio MCP bridge.
Its source kind is `knowledge-base`, with no preset discipline, page categories, or domain labels; the service must conform to the HTTP interface below.
Enablement has two layers: `mcpServers.llm-wiki.enabled` in `extensions_config.json` (default `true`, like other built-in MCPs) allows the bridge process to start. The session data-source switch is off by default (`enabledByDefault: false`), and the Agent can call the tools only after **LLM Wiki** is enabled in the session.
LLM Wiki needs an LLM Wiki HTTP service running on this machine: with no origin configured the probe targets `http://127.0.0.1:8100`; while that service is not running the source shows "Waiting for local service" and its tools are unavailable, and it becomes connected automatically once the service answers. The current Desktop client exposes no LLM Wiki URL/token editor. Set `SCIENCE_AGENT_LLM_WIKI_URL` (the HTTP origin, for example `http://127.0.0.1:8100`, without `/api/v1`) and optional `SCIENCE_AGENT_LLM_WIKI_TOKEN` in the API environment, or write the same settings through authenticated `PUT /api/mcp/llm-wiki/settings` with `{"url": "...", "token": "..."}` (`GET` returns `{url, hasToken}`; saving does not test the search endpoint). Values saved through the API take precedence over the environment; setting `url` to `""` removes that override and restores the deployment values.
The URL variable is used by both Node citation generation and Python HTTP requests, so keep the `$SCIENCE_AGENT_LLM_WIKI_URL` mapping in the config file. The service address must be reachable from the machine hosting the API/bridge process; `127.0.0.1` inside a container points at the container itself.
Docker Compose forwards both variables. The Wiki origin must be reachable from inside the container.

Three read-only tools:

| Tool | HTTP interface | Parameters |
|---|---|---|
| `search` | `POST /api/v1/query/structured` | `query`, `limit` (default 5, max 25) |
| `get_page` | `GET /api/v1/wiki/{path}` | `path` (relative page path returned by search) |
| `get_pages` | `POST /api/v1/wiki/pages/batch` | `paths` (max 20), `max_tokens` (default 8000, 100–16000) |

Search uses hybrid mode and never calls the knowledge base's answer-generation endpoint. Batch results keep `missing` and budget statistics and add `omitted_paths` for pages not read due to the budget; such pages are not nonexistent. Search sends `question`, `top_k`, `mode: "hybrid"` and consumes the `sources` array; pages are identified by `page_id` or `path`, and body/category/tag fields are passed through in `structuredData`. The single-page endpoint returns the page object; the batch endpoint takes `paths`, `max_tokens`, `token_budget_enabled: true` and returns `pages` and `missing`. Source identifiers come from the page's `source_refs` or `sources` string arrays and may point to any kind of original material. If a batch response lacks sources or update times, use the single-page tool to fetch them.

The Wiki is declared a private source with result caching disabled. Records use `curated-record`, with the Wiki page as the primary citation, original-material identifiers as cross-references, and the SHA-256 of the page response as the citation version. Reading the Wiki does not mean the full text of its referenced material was read. HTTP citations are built only from the configured origin and validated page paths; HTTPS validation for other scientific sources keeps its existing rules. This connector provides retrieval and reading only.

## 6. Download and PDF extraction

1. MCP query/prepare returns an `ArtifactCandidate` without downloading.
2. A later `artifact_download` waits for terminal download state.
3. After success, a new model turn invokes `paper_extract_pdf`.
4. The Agent continues from text path, manifest, and warnings.

Independent same-turn tools run concurrently; a download and its dependent extraction cannot share a turn. There is no initial DAG/`dependsOn` API.

## 7. Audit and citation

Every MCP invocation records CAS references for request/raw/normalized response plus source, tool, attempts, cache, permission, license, and error. Candidate source/identifier/citation identity must match and URLs must be HTTPS on manifest-allowed hosts. Database record, abstract, and extracted full text have distinct `contentScope`; full-text claims require successful extraction. Claim/Evidence review accepts only governed MCP or traceable execution.

## 8. UI state

The current UI offers basic candidates, job status, cancel/retry, and invocation count. Legacy connector search/import is removed. Full Source/Tool/Invocation/ExtractionJob/permission UI is not yet implemented. Dangerous actions ask individually by default; Allow same type creates a Session grant and releases matching pending actions; Always allow appends an authorization per action without a wildcard grant.
