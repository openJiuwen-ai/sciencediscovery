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
4. `createWorkspaceTools` marks MCP tools `deferred:true` with keyword/mode/priority routing; built-ins are not deferred.
5. The native loop's `visibleToolSpecs()` sends name/description/schema with each model request; execution `await`s the same handler in-process.

Unavailable or degraded effective sources (including Specialist additions) produce a visible run readiness diagnostic listing omitted tools. Healthy tools remain mounted. The agent assesses task importance with `mcp_readiness`: continue with a recorded reason for nonblocking omissions, or wait on a conversation repair card for important sources. Repair guidance points to MCP settings and catalog reload; rechecking does not grant permissions or modify the host. After repair, the same run can call formerly omitted tools through `mcp_recovered_call`, which retains the original source selection and normal broker authorization. Cancellation or a failed recheck is not successful recovery. This complements connector-picker readiness; it does not diagnose the original 0.2.0 deployment failure.

The connector picker shows catalog errors and omitted tool IDs for selected unavailable or degraded sources, keeping partial availability distinct from total failure. Sources mounted by the selected Specialist are checked and labelled separately; change the Specialist to remove those sources. Plugin-disabled sources stay excluded. Opening the picker checks current status, and Reload MCP catalog retries discovery without changing server configuration or granting permission. MCP settings changes and completed runs also refresh readiness. A failed status request is shown as unknown, never as ready.

JiuwenSwarm checks recovered-call approval at bridge dispatch using the concrete `mcp__<source>__<tool>` resource. Remembering one recovered tool does not authorize another source or tool; the generic recovery entry point never receives a standing grant.

### 3.2 Model visibility (native loop)

Deferred-tool registration lives in `packages/tools/src/deferred-tools.ts` and `registry.ts`; see [Agent backend](agent-backend.md) §6. In the native loop, a catalog adds synthetic `tool_search` and a name-only `<available-deferred-tools>` prompt section. Unpromoted schemas stay out of the model's tool table; direct calls to them return a retryable search-first error. Promotions are run-scoped, and keyword `prefer` routing can promote the three highest-priority matches before the first model call.

JiuwenSwarm fixes its tool list when a run starts, so `jiuwenswarm-agent.ts` promotes every deferred tool before handing the table to Swarm. It keeps `tool_search` available, but MCP schemas are already in the model's table rather than being revealed later. In either executor, catalog availability and Session enablement still gate which MCP tools exist.

## 4. Initial sources

Literature: PubMed, arXiv, Europe PMC, bioRxiv, medRxiv. Databases: UniProt, PDB, Ensembl, Reactome, ClinVar, ChEMBL, GEO. A missing or incompatible tool makes its source degraded and unavailable to the Agent.

## 5. Local LLM Wiki

`llm-wiki` reads an LLM Wiki knowledge base of any domain through the bundled stdio MCP bridge.
Its source kind is `knowledge-base`, with no preset discipline, page categories, or domain labels; the service must conform to the HTTP interface below.
Enablement has two layers: `mcpServers.llm-wiki.enabled` in `extensions_config.json` (default `true`, like other built-in MCPs) allows the bridge process to start when a URL is configured; without a URL it is not spawned. The session data-source switch is off by default (`enabledByDefault: false`), and the Agent can call the tools only after **LLM Wiki** is enabled in the session.
Enter the Wiki HTTP origin (for example `http://127.0.0.1:8100`, without `/api/v1`) and optional Bearer token in System settings → MCP → Built-in. Saving checks the search endpoint. Without a URL the source is marked misconfigured and its tools are unavailable. Alternatively, set `SCIENCE_AGENT_LLM_WIKI_URL` and `SCIENCE_AGENT_LLM_WIKI_TOKEN` in the API environment; settings saved in the UI take precedence.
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

## 6. Local Stevin

`stevin` reaches a Stevin workspace on the same machine through the bundled stdio MCP bridge `sciencediscovery_gateway.stevin_mcp`.
[Stevin](https://github.com/ThinkFlowLab/stevin) is an open-source (Apache-2.0) workspace for mathematics: a page holds rows (claims, definitions, assumptions, questions, notes), a person reads back and signs each Lean statement on Stevin's own page, and only Stevin's Lean kernel marks a row `proved`.
The bridge forwards every call unchanged to Stevin's own MCP server, [`stevin-mcp`](https://github.com/ThinkFlowLab/stevin/blob/main/mcpserver/README.md), which listens on a loopback address behind a bearer token.
Enablement has the same two layers as LLM Wiki: `mcpServers.stevin.enabled` in `extensions_config.json` (default `true`) only controls whether the bridge process is spawned, and the session data-source switch is off by default (`enabledByDefault: false`), so the Agent can call the tools only after **Stevin** is enabled in the session.
To connect a Stevin installation on the same machine:

1. Install and start Stevin 2026.12-rc3 or later ([Trying it](https://github.com/ThinkFlowLab/stevin#trying-it) in its README; [releases](https://github.com/ThinkFlowLab/stevin/releases)). `./stevinctl start` starts its MCP server, `stevin-mcp`, with its other services; earlier releases do not.
2. In Stevin's gear (⚙), **Services** tab: tick **MCP**, then in the **MCP** section below it tick the boards ScienceDiscovery may reach (or **All boards**), and **New boards** if it may make boards of its own. Until then every tool is refused, or reaches no board.
3. In the same section, on the computer that runs Stevin, use **Copy address** and **Copy token**. In a terminal in Stevin's checkout, `./stevinctl mcp url` and `./stevinctl mcp token` print the same.
4. Set `SCIENCE_AGENT_STEVIN_URL` (the address, default `http://127.0.0.1:8620/mcp`) and `SCIENCE_AGENT_STEVIN_TOKEN` (the token) in the API process environment, for example in `.env`, and restart ScienceDiscovery. Keep both `$…` mappings in the config file, because Node validates file addresses against the URL and Python sends the requests.
5. Enable **Stevin** among the session's data sources.

The bridge declares the tools itself instead of mirroring Stevin's `tools/list`, so the source stays `ready` while Stevin is stopped and a call comes back as one sentence the Agent can relay: `Stevin is not running at <url>; start it with ./stevinctl start in Stevin's checkout, which starts its MCP server too`. A missing or wrong token is reported the same way, naming the variable to set and where the token is.

What a program may reach is the Stevin user's choice, made in Stevin's settings (the gear's Services tab, section MCP): MCP itself, the boards opened to programs one by one or all of them (**All boards**), and whether a program may make a board (**New boards**). The check-mark is the switch: a start of Stevin's services leaves it as it is. Starting the server by hand with `./stevinctl mcp start` also turns MCP on and, where nothing was opened yet, opens all boards and new ones. With MCP off every tool is refused; a board that is not open is answered exactly as one that does not exist; `page_list` lists only the open boards; and `page_create` or `formalise` on a board that does not exist yet needs **New boards**. `stevin_status` says whether **All boards** and **New boards** are on and how many boards are open, naming none. The bridge passes each of these refusals to the Agent as one sentence in Stevin's words (`Stevin: MCP is off in Stevin's settings: …`, `Stevin: no board … is open to programs: …`), and the manifest tells the Agent to relay it: no tool opens a board.

Stevin differs from the public sources in three ways, and the manifest says so to the user and to the Agent. It keeps state: pages persist in Stevin and are written to. It starts work that can run for hours: no tool waits for a proof. And that work is paid for by the Stevin installation's own model key and daily limit; ScienceDiscovery's model provider is never handed to it.
The source is declared private with result caching disabled (only `mathlib_search`, whose answer depends on the pinned Mathlib alone, is cached for ten minutes in the session). A tool that writes or starts work is not idempotent, makes one attempt, and never runs in parallel.
Every tool asks for the `connector` permission with the resource `stevin:<tool>`; `row_request` uses `stevin:row_request.<verb>`, so **Allow same type** for `formalise` does not also allow `prove`. No tool signs a statement, sets a mark, lifts a hold, or changes Stevin's consent or daily limit.

| Tool | What it does | Result |
|---|---|---|
| `stevin_status` | Kernel (Lean toolchain, Mathlib revision), consent and what it opens to programs, money against the daily limit, a hold | `data` |
| `page_list`, `page_create` | The boards open to programs and a board's pages; a new page with its `url` for the person's browser | `data` |
| `page_read` | The rows of a page | one record per row; `data.seq` |
| `row_read` | One row in full: statement, signature, certificate, answers, evidence, jobs, costs | one record |
| `row_write` | A claim, definition, assumption, question or note as typed text | the new row as a record |
| `row_request` | Starts a verb on a row: `formalise`, `prove`, `ideas`, `literature`, `attack`, `test`, `compute` | `data.job`, `data.seq` |
| `row_adopt`, `job_stop` | A step of an answer becomes a row; a job is stopped | a record; `data` |
| `page_changes` | What happened after a point of the page's record; waits ten seconds at most | `data.events`; a record per row touched |
| `formalise` | Writes a sentence as a row and asks Stevin's Formaliser for its Lean statement | the row as a record; `data.job` |
| `mathlib_search` | The pinned Mathlib by name, words, type pattern or meaning | `data.hits` |
| `lean_compile` | Compiles Lean text on the pinned Mathlib, confined and without network | `data.messages`, `data.axioms` |
| `row_offer_proof` | Offers a Lean file as a proof of a row's signed statement; Stevin's kernel decides | `data.job` |
| `archive_recheck` | Runs the certificate check again on a page's archive | `data.pairs` |
| `page_export` | The page as files: archive, claims as Markdown, report | artifact candidates |

Work is submitted and then asked about again. `row_request`, `formalise` and `row_offer_proof` return a job at once; `page_changes` (`wait_s` up to 10) follows it from the returned `seq`. `formalise` without a page writes on a new page of its own, on the board named or on `scratch`, and returns that page's `board`, `page` and `url`. `lean_compile`, `page_export` and `archive_recheck` answer `status: "running"` with a `job` when the work has not ended within `wait_s` (up to 40), and are asked again with that `job`; Stevin bounds this work itself (one re-check, four compiles and two exports at once), answers the same work asked again with the running job, and refuses work past the bound at once, naming the running job. After a proof offered with `row_offer_proof` is accepted, Stevin writes its readable breakdown itself; an offer is refused while Stevin's own prover or another offer is at work on the row. Tool timeouts are 30 seconds, and 60 for the tools that take `wait_s` up to 40 and for `mathlib_search`.

A row is a `structured-record`. Its identifier is `<board>/<page>/<ref>`, so that `<source>:<identifier>`, the form a database record is cited in, is Stevin's own id of the row, `stevin:<board>/<page>/<ref>`. The record's `abstract` begins with what Stevin said of the row and when (`[proved; statement signed by …; read at seq 407]`); `structuredData` holds the row as Stevin returned it, including `marks`, `signer` and `statement.lean`; the citation's version is the `seq` it was read at.
`mcp__stevin__page_read` and `mcp__stevin__row_read` are listed in `TOOL_GRAPH_REGISTRY` as `db_record`, so every row read becomes a DbRecord node, and the Agent cites it in `declare_claim` with `cites_dbrecord_aliases: {"dbrecord1": "stevin:<board>/<page>/<ref>"}`. A `proved` row is the evidence; an `open` row supports nothing; a `refuted` row supports the negated claim. A DbRecord node keeps the title and snippet of its first read, so a row first read as `open` keeps that description in the graph after it is proved; the tool result is always current. The graph also stores a row's link normalized as a paper's is (`https`, no query string), which does not open the Stevin page; the `url` in the tool result and in the citation does.
A row's `url` is the page's address in Stevin, which is where the person signs a statement; it is taken as returned when it is an HTTP(S) address without credentials.

A finished `page_export` offers its files as `ArtifactCandidate`s with size and SHA-256, accepted only at `/files/<key>/<name>` on the configured origin, where `<key>` is the export's own key and `<name>` one of `archive.zip`, `claims.md` and `report.zip`. The key in the address is the only permission to fetch the file: `artifact_download` fetches it with a plain GET and no credential, for a day and while its board stays open to programs. No result names the machine that runs Stevin or a local path.

Test entry points are `services/gateway/tests/test_stevin_mcp.py` (the bridge against a fake `stevin-mcp`), `packages/mcp-sources/src/stevin.test.ts` (manifest, input bounds and normalization), and the API journey `test/api/stevin-source.mjs` (an owned fake Stevin and a scripted model through Session enablement, permission decisions and a stopped Stevin).

### 6.1 Keeping the mathematics Skills in step with Stevin

Five bundled Skills are written from Stevin's agents: `derivation-planning`, `adversarial-review`, `verbatim-citation` and `claim-testing` from their prompts, and `stevin-mathematics` from the Chair's prompt, Stevin's notes on the workspace and its MCP tools. They state the method in prose; they are not copies. Each `SKILL.md` names what it was written from, under `metadata` in its frontmatter:

| Key | Holds |
| --- | --- |
| `source` | Stevin's repository |
| `source-commit` | the Stevin commit the Skill was last checked against |
| `source-prompts` | the prompts of `agents/prompts.py` it was written from |
| `source-files` | other Stevin files it was written from (`stevin-mathematics` only) |
| `source-tools` | the `stevin-mcp` tools it describes (`stevin-mathematics` only) |

Whether a Skill needs work is a check without a model. In a Stevin checkout, `scripts/prompt-drift.py` compares the named prompts as Stevin's agents receive them, and the tools as `tools/list` lists them, between two commits; it exits 0 when nothing named moved:

```bash
uv run python scripts/prompt-drift.py --since <source-commit> --until <new commit> <source-prompts…> --tool <tool>…
git diff <source-commit> <new commit> -- <source-files…>
```

When something moved, the Skill is updated with a coding assistant. Give it this prompt, with the Stevin commit to update to:

```text
Update ScienceDiscovery's bundled Skills that were written from Stevin (https://github.com/ThinkFlowLab/stevin) to Stevin
commit <NEW>.

1. Clone Stevin, or fetch it, and check out <NEW>. In ScienceDiscovery, find every skills/*/SKILL.md whose frontmatter
   has metadata.source set to Stevin's repository.
2. For each such Skill, in the Stevin checkout run
   uv run python scripts/prompt-drift.py --since <its source-commit> --until <NEW> <its source-prompts> --tool <each of its source-tools>
   and, if it has source-files, git diff <its source-commit> <NEW> -- <its source-files>.
   If the script exits 0 and the diff is empty, change nothing but source-commit, and go to the next Skill.
3. For each prompt, tool or file that changed, decide from its diff alone whether it changes the method the Skill
   states. Rewrite only the parts of the Skill that the change touches, under these rules:
   - state the method as prose for ScienceDiscovery's agents; do not copy a prompt's text;
   - leave out what Stevin enforces in its own code and anything that exists only inside Stevin (its marks, rows,
     lanes or agents), unless the Skill is stevin-mathematics and the agent reaches it through the Stevin tools;
   - add nothing the changed text does not say; keep the frontmatter name and the description's "NOT" sentence;
   - in stevin-mathematics, name the tools as ScienceDiscovery's agent sees them (mcp__stevin__<tool>), and follow
     services/gateway/src/sciencediscovery_gateway/stevin_mcp.py and packages/mcp-sources/src/stevin.ts: if a tool
     was added, removed or changed its arguments, those two files and their tests change too;
   - keep the closing "Written from the method of …" line, naming the prompts as metadata.source-prompts does.
4. Set metadata.source-commit to <NEW>, and update source-prompts, source-files and source-tools if the Skill now
   rests on different ones. If the Skill's text changed, raise metadata.version and the Skill's entry in
   BUILT_IN_VERSIONS (packages/specialist/src/skills.ts) together: the patch number for a correction, the minor number
   for a new step of the method.
5. Run the tests that read the bundled Skills, then the static layer:
   pnpm build
   (cd packages/specialist && node --import tsx --test src/skills.test.ts src/bundled-references.test.ts)
   (cd services/api && node --import tsx --test src/skills.test.ts)
   pnpm ci:l1
6. Open a pull request whose body lists, per Skill, the prompts, tools and files that changed with the script's output,
   and what was rewritten because of each. A prompt that changed without changing the method is listed with "no
   change to the Skill" and why.
```

The pull request is reviewed against the script's diffs: each rewritten passage should follow from one of them.

## 7. Download and PDF extraction

1. MCP query/prepare returns an `ArtifactCandidate` without downloading.
2. A later `artifact_download` waits for terminal download state.
3. After success, a new model turn invokes `paper_extract_pdf`.
4. The Agent continues from text path, manifest, and warnings.

Independent same-turn tools run concurrently; a download and its dependent extraction cannot share a turn. There is no initial DAG/`dependsOn` API.

## 8. Audit and citation

Every MCP invocation records CAS references for request/raw/normalized response plus source, tool, attempts, cache, permission, license, and error. Candidate source/identifier/citation identity must match and URLs must be HTTPS on manifest-allowed hosts. Database record, abstract, and extracted full text have distinct `contentScope`; full-text claims require successful extraction. Claim/Evidence review accepts only governed MCP or traceable execution.

## 9. UI state

The current UI offers basic candidates, job status, cancel/retry, and invocation count. Legacy connector search/import is removed. Full Source/Tool/Invocation/ExtractionJob/permission UI is not yet implemented. Dangerous actions ask individually by default; Allow same type creates a Session grant and releases matching pending actions; Always allow appends an authorization per action without a wildcard grant.
