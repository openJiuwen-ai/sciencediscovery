# Configuration, Ports, Quotas, and Storage Reference

This page lists local and Docker environment variables, default ports, workspace-related quotas, and storage locations. See [Deployment](../getting-started/deployment.md) for operational steps.

## Environment variables (local mode)

```bash
cp .env.example .env
set -a && source .env && set +a
./scripts/run-local.sh
```

| Variable | Default | Purpose |
|---|---|---|
| `SCIENCE_AGENT_HOST` | `127.0.0.1` | HTTP bind address; another interface requires explicit configuration |
| `SCIENCE_AGENT_PORT` | `4310` | HTTP port |
| `SCIENCE_AGENT_AUTH_TOKEN` | generated on first start | Browser/API bearer token; unset means the value stored in `<data-dir>/secrets/auth-token` |
| `SCIENCE_DISCOVERY_DATA_DIR` | `.sciencediscovery-data`, resolved from the repository root or from the working directory of the single-file launcher | Projects, sessions, workspaces, keys, and service environments. The former `SCIENCE_AGENT_DATA_DIR` remains a logged compatibility fallback. |
| `SCIENCE_AGENT_DATA_DIR` | `.sciencediscovery-data` | Legacy compatibility alias for `SCIENCE_DISCOVERY_DATA_DIR`; when both are set `SCIENCE_DISCOVERY_DATA_DIR` wins and the choice is logged. Read by the API and launcher at startup. |
| `SCIENCE_AGENT_LOG_LEVEL` | `INFO` | `DEBUG`, `INFO`, `WARNING`, or `ERROR` threshold |
| `SCIENCE_AGENT_LOG_DIR` | `<data-dir>/logs` | Optional log directory override |
| `SCIENCE_AGENT_LOG_MAX_BYTES` | `10485760` | Maximum bytes in one category log before rotation |
| `SCIENCE_AGENT_LOG_BACKUP_COUNT` | `5` | Rotated files retained per category |
| `SCIENCE_AGENT_EXECUTOR` | Determined by the launch path when unset: `hyperbot` for `start-stack.sh`, Docker, and official installers, `native` for a directly started API | Selects `hyperbot`, `jiuwenswarm`, or `native`. See [Agent backends](agent-backends.md). |
| `SCIENCE_AGENT_JIUWENSWARM_PROMPT` | `replace` | JiuwenSwarm prompt handling; `replace` selects the product prompt instead. |
| `SCIENCE_AGENT_JIUWENSWARM_TOOLS` | `jiuwenswarm` | JiuwenSwarm tools plus product tools; `ours` selects the product tool list. |
| `SCIENCE_AGENT_JIUWENSWARM_WEB_TOOLS` | `ours` | Whose Web tools the model gets under Swarm; `ours` keeps the product `web_search`/`web_fetch` and hides Swarm's, `jiuwenswarm` restores Swarm's own. |
| `SCIENCE_AGENT_JIUWENSWARM_PLANNING` | `todo` | JiuwenSwarm todo tools; `update_plan` selects the product planning tool. |
| `SCIENCE_AGENT_JIUWENSWARM_SUBAGENTS` | `task` | Platform task bridge (children still use Swarm); `jiuwenswarm` selects native Swarm subagents. |
| `SCIENCE_AGENT_JIUWENSWARM_SKILLS` | `jiuwenswarm` | Install selected Skills into Swarm when default prompt/tools are used; `ours` uses product loading. |
| `SCIENCE_AGENT_GATEWAY_IDLE_TIMEOUT_MS` | `900000` | Initial no-output/no-progress timeout (`0` is unlimited) |
| `SCIENCE_AGENT_GATEWAY_TURN_TIMEOUT_MS` | `0` | Initial whole-turn timeout (`0` is unlimited) |
| `SCIENCE_AGENT_MODEL_CONNECTIVITY_TIMEOUT_MS` | `30000` | Model-provider connectivity probe timeout in milliseconds. Values are clamped to 1–60000. A per-model value in Settings › Models takes precedence over this one; in the compatibility matrix each check has its own limit. |
| `SCIENCE_AGENT_MAX_PARALLEL_TOOL_CALLS` | `10` | Maximum concurrency for explicitly parallel-safe tool calls in one Agent step; positive integer, and `1` makes tool execution serial |
| `SCIENCE_AGENT_RUNNER_HOST` | `127.0.0.1` | Runner bind address |
| `SCIENCE_AGENT_RUNNER_PORT` | `4311` | Runner port |
| `SCIENCE_AGENT_RUNNER_URL` | `http://127.0.0.1:4311` | Runner endpoint used by the API |
| `SCIENCE_AGENT_RUNNER_TOKEN` | `sciencediscovery-runner-local` | API-to-runner token |
| `SCIENCE_AGENT_BWRAP_PATH` | `bwrap` resolved from `PATH` | Bubblewrap executable; runner startup validates required options |
| `SCIENCE_AGENT_NPU_BROKER` | `0` | Enables the host Ascend NPU Broker. Disabled by default; only `1`, `true`, or `yes` exposes `run_npu_job` to the Agent |
| `SCIENCE_AGENT_NPU_WORKLOAD_CONFIG` | empty | NPU workload allowlist JSON; empty uses `services/runner/workloads/npu-workloads.default.json` |
| `SCIENCE_AGENT_NPU_PYTHON` | `python3` | Compatibility Python only for custom allowlisted workloads that explicitly use `${python}`; built-in NPU workloads use the Agent-selected scientific environment revision instead |
| `SCIENCE_AGENT_NPU_SMOKE_SCRIPT` | empty | Optional administrator-owned Ascend smoke probe; empty uses `services/runner/workloads/npu-smoke-test.py` |
| `SCIENCE_AGENT_NPU_PROTENIX_SCRIPT` | empty | Host manager entry point for the Protenix antibody pipeline, usually a deployed skill `scripts/antibody_pipeline_manager.py`. The manager is launched with the Python resolved from the ScienceDiscovery scientific environment revision |
| `SCIENCE_AGENT_NPM_REGISTRY` | empty (official registry) | Build-only registry passed to `pnpm install --registry`; does not alter user/global npm configuration |
| `SCIENCE_AGENT_PYPI_INDEX` | empty (official PyPI) | Default index for online Runner pip installations and `UV_DEFAULT_INDEX` for `uv sync`; the script backs up and restores `uv.lock` if the mirror causes re-resolution |
| `SCIENCE_AGENT_MEMORY_GRAPH_HOST` | `127.0.0.1` | Memory-graph service bind address |
| `SCIENCE_AGENT_MEMORY_GRAPH_AVAILABLE` | `1` with a bundled sidecar; `0` for older single-file payloads without it | Whether the API exposes ScienceMemory on a new data directory; `0` skips the bundled sidecar. Single-file sidecar startup failure sets this to `0` for that run. |
| `SCIENCE_AGENT_MEMORY_GRAPH_PORT` | `17674` | Memory-graph port |
| `SCIENCE_AGENT_MEMORY_GRAPH_URL` | `http://127.0.0.1:17674` | Memory-graph endpoint used by the API |
| `SCIENCE_AGENT_MEMORY_GRAPH_INTERNAL_TOKEN` | `sciencediscovery-memory-graph-local` | API-to-memory-graph token |
| `SCIENCE_AGENT_MEMORY_GRAPH_LOG_LEVEL` | `INFO` | Memory-graph log level |
| `SCIENCE_AGENT_MEMORY_GRAPH_BACKEND` | `local` | Storage backend the memory-graph service starts with (`local` or `neo4j`); the API overrides it from stored memory settings (`PUT /api/memory/settings`) |
| `SCIENCE_AGENT_MEMORY_GRAPH_NEO4J_HTTP` | `http://127.0.0.1:7474` | Neo4j HTTP endpoint (not Bolt) for the `neo4j` backend |
| `SCIENCE_AGENT_MEMORY_GRAPH_NEO4J_USER` | `neo4j` | Neo4j user for the `neo4j` backend |
| `SCIENCE_AGENT_MEMORY_GRAPH_NEO4J_PASSWORD` | — | Neo4j password seed for a new data directory; the API stores it encrypted and later `PUT /api/memory/settings` values take precedence |
| `SCIENCE_AGENT_MEMORY_GRAPH_DATA_DIR` | `<data-dir>/memory-graph` under `scripts/start-stack.mjs` and the single-file launcher; `~/.science-agent/memory-graph` under `scripts/start-stack.sh` or a directly launched service | Where the local backend keeps `nodes.jsonl` and `edges.jsonl`; an explicit value wins verbatim, and an existing store is not moved automatically |
| `SCIENCE_AGENT_EXEC_TIMEOUT_MS` | `0` | Initial sandbox wall-clock timeout (`0` is unlimited) |
| `SCIENCE_AGENT_MAX_WORKSPACE_BYTES` | `10737418240` (10 GiB) | Runner workspace quota (`0` is unlimited); also seeds system settings |
| `SCIENCE_AGENT_MAX_OUTPUT_BYTES` | `1073741824` (1 GiB) | Retained stdout+stderr per execution; excess is truncated (`0` disables truncation) |
| `SCIENCE_AGENT_MAX_CPU_CORES` | `0` | Runner CPU core count limit (first N allowed cores); `0` is unset; mutually exclusive with `SCIENCE_AGENT_CPU_CORE_IDS` |
| `SCIENCE_AGENT_CPU_CORE_IDS` | empty | Runner CPU core ID list (for example `0-1,4`); empty is unset; mutually exclusive with `SCIENCE_AGENT_MAX_CPU_CORES > 0` |
| `SCIENCE_AGENT_WORKSPACE_MAX_BYTES` | `10737418240` (10 GiB) | API cumulative upload-workspace limit |
| `SCIENCE_AGENT_WORKSPACE_UPLOAD_MAX_FILE_BYTES` | `1073741824` (1 GiB) | API per-uploaded-file limit, independent of runner output |
| `SCIENCE_AGENT_WORKSPACE_UPLOAD_MAX_REQUEST_BYTES` | `10737418240` (10 GiB) | API multipart request limit |
| `SCIENCE_AGENT_PERMISSION_WAIT_TIMEOUT_MS` | `0` | Initial permission-decision timeout (`0` is unlimited) |
| `SCIENTIFIC_ENVS` | `1` | Expose managed Python/R and persistent kernels; runner can start before setup completes |
| `SCIENCE_AGENT_PROVISIONER_PATH` | — | Optional administrator provisioner override |
| `SCIENCE_AGENT_MICROMAMBA_BASE_URL` | — | Optional mirror directory URL serving the pinned micromamba release under the same file names; empty uses the upstream release host. The pinned SHA-256 is enforced wherever the file comes from |
| `SCIENCE_AGENT_NPU_PYTHON_PATH` | auto-detected | Host Python used to read NPU state through the driver's DCMI interface; empty tries `/usr/bin/python3` then `/usr/local/bin/python3`, and falls back to `npu-smi` when neither works |
| `SCIENCE_AGENT_PACKAGE_CACHE_DIR` | — | Optional pre-populated offline cache; source safety checks still apply. Also the only knob that relocates the package cache: on Windows the cache does not follow the data directory, because a member path has to stay at or under 259 characters. Re-seed it with the current starter-package set (including `pysocks`) before upgrading: a starter upgrade that cannot be served from the cache is skipped with a setup message, and SOCKS-routed pip installs into old task environments expect the package in the cache |
| `SCIENCE_AGENT_SCIENTIFIC_CHANNELS` | `conda-forge` | Comma-separated allowed channels; built-in TUNA/USTC presets are always recognized |
| `SCIENCE_AGENT_KERNEL_IDLE_MS` | `0` | Initial persistent-kernel idle timeout (`0` is unlimited) |
| `SCIENCE_AGENT_WEB_DIR` | `apps/desktop/dist` | Static Desktop UI assets served by the API |
| `SCIENCE_AGENT_SKILL_HUB_URL` | unset | Skill hub the Skill marketplace reads its catalog from. The desktop shell and the Docker image default to the public hub; unset or empty elsewhere hides the marketplace |
| `SCIENCE_AGENT_SAMPLE_SESSION` | `1` | Seed one sample Project and Session — a finished analysis with its transcript, runs and workspace — into a data directory that has no conversation of its own. A marker in the data directory keeps a deleted sample from coming back; a data directory that already has conversations is never touched. Set to `0` to start empty |
| `SCIENCE_AGENT_PAPER_PYTHON_PATH` | `<data-dir>/envs/paper/bin/python` | PDF-worker Python |
| `SCIENCE_AGENT_PAPER_WORKER_PATH` | `services/paper/paper_worker.py` | PDF-worker entry point |
| `SCIENCE_AGENT_ACCOUNTS_URL` | `https://sciencediscovery.openjiuwen.com/accounts` | HUAWEI account service base URL. The local API verifies a presented account token against it when handing out the local control-plane token; empty disables sign-in (the custom-model path still works) and fails the token route closed. Read at API startup. |
| `VITE_ACCOUNTS_API` | `https://sciencediscovery.openjiuwen.com/accounts` (Desktop production build default) | Build-time account service base URL inlined into the `apps/desktop` bundle; point it at the same deployment as `SCIENCE_AGENT_ACCOUNTS_URL`. An explicitly empty value produces a sign-in-disabled build; changing it requires rebuilding `apps/desktop` (Docker: `--build-arg VITE_ACCOUNTS_API=...`). |
| `SCIENCE_AGENT_PUBLIC_PORT` | `SCIENCE_AGENT_PORT` (`4310`) | Public port users open when another process fronts the API (for example the JiuwenSwarm adapter moves the API to port + 100); only the sign-in link uses it. Integer 1–65535; read at API startup. |
| `SCIENCE_AGENT_LEGACY_PORT` | API HTTP port + 100 (`4410` with the default `4310`) | Internal API port used by the JiuwenSwarm adapter/launcher when the adapter takes the public port; read by the adapter and launcher at startup. |
| `SCIENCE_AGENT_MODEL_CATALOG_PATH` | `resources/model-catalog/models-dev.json` (relative to the repository root) | Model catalog JSON snapshot used as the offline fallback before the first catalog refresh and in packaged builds; the Docker image fixes it to `/opt/sciencediscovery/resources/model-catalog/models-dev.json`. Read at API startup. |
| `SCIENCE_AGENT_GATEWAY_PYTHON_PATH` | empty (auto-detected) | Interpreter for the bundled Python MCP servers (biomed, UniProt, LLM Wiki) spawned over stdio by the API. Empty probes `<data-dir>/envs/gateway` (or `envs/sd-services` for the Node launcher), then legacy `data/` and `services/gateway/.venv` layouts, then `python` on `PATH`; if none is runnable the API refuses to start those servers and explains how to provision the environment. Set at API startup and resolved at spawn. |
| `SCIENCE_AGENT_API_MAX_OLD_SPACE_MB` | `3072` (integer 256–32768) | Old-space heap budget in MiB passed as `--max-old-space-size` by the launch scripts and packaged launcher to the API Node process; reported at boot in the `api_heap_budget` log line. Read by the launch paths, not by the API itself to change its heap. |
| `SCIENCE_AGENT_TRACE_CHAT_TIMING` | `0` | When `1`, each phase of a run's HTTP entry to `run.completed` path logs one `chat.timing` line to `run.log` with phase, category (`code` / `queue` / `model` / `network`), `ms`, and `sinceEntryMs`; no prompts, answers, tool arguments, or credentials are recorded. Checked at runtime. |
| `SCIENCE_AGENT_TRAJECTORY_MAX_EVENTS` | `120000` (integer 1000–5000000) | Maximum recorded Run events a trajectory view may hold; older events are dropped and the view reports how many were omitted. Read when building a trajectory view. |
| `SCIENCE_AGENT_LLM_MAX_TOKENS` | `65536` | Default output-token ceiling (`max_tokens` / `max_output_tokens`) for model calls through the model gateway, built-in agent loops, and auxiliary callers that omit an explicit budget; must be a positive integer. Raise it for reasoning models; explicit caller budgets are honored within the ceiling. Read when resolving model client policy. |
| `SCIENCE_AGENT_LLM_WIKI_URL` | empty (bundled bridge falls back to `http://127.0.0.1:8100`) | Optional LLM Wiki HTTP origin reachable from the API host (for example `http://127.0.0.1:8100`, without `/api/v1`). Empty keeps the local default origin, and the source remains unavailable until a Wiki service answers; also enable LLM Wiki in the session's data sources. Values saved through `PUT /api/mcp/llm-wiki/settings` override the environment, and clearing the saved URL restores the deployment values. |
| `SCIENCE_AGENT_LLM_WIKI_TOKEN` | empty | Optional bearer token for the LLM Wiki HTTP service; sent by the API and bundled bridge when set. API-saved LLM Wiki settings take precedence over the environment. |
| `SCIENCE_AGENT_CONTEXT_SECTION_MAX_CHARS` | `100000` | Maximum characters for one non-protected dynamic-context section (native Node loop). Positive integer; protected Identity, Governance, and RunContract sections are never truncated. |
| `SCIENCE_AGENT_CONTEXT_DATA_BUDGET_CHARS` | `500000` | Total character budget for attachment/data context in dynamic assembly (native Node loop). Positive integer. |
| `SCIENCE_AGENT_CONTEXT_ATTACHMENT_MAX_CHARS` | `200000` | Maximum characters for one attachment in dynamic context (native Node loop). Positive integer. |
| `SCIENCE_AGENT_CONTEXT_CONTRIBUTED_MESSAGE_BUDGET_CHARS` | `100000` | Total string-content character budget for Contributor-contributed messages (native Node loop). Positive integer. |
| `SCIENCE_AGENT_CONTEXT_MAX_CONTRIBUTED_MESSAGES` | `50` | Maximum number of Contributor-contributed messages in one invocation (native Node loop). Positive integer. |
| `SCIENCE_AGENT_CONTEXT_MODEL_MAX_TOKENS` | resolved model context; `131072` fallback | Override for the model context capacity in tokens, including reserved output (native Node loop). Positive integer; when unset, the configured model or catalog context window is used, falling back to `131072`. |
| `SCIENCE_AGENT_CONTEXT_OUTPUT_RESERVE_TOKENS` | model policy `maxTokens` (`65536` by default) | Tokens kept free for the next model response in dynamic-context budgets (native Node loop). Positive integer and smaller than the effective model context capacity. |
| `SCIENCE_AGENT_CONTEXT_COMPACTION_PRESSURE_PERCENT` | `80` | Percentage of effective input capacity at which history pressure handling starts (old tool bodies projected out, old closed steps summarized; native Node loop). Integer 1–100. |
| `SCIENCE_AGENT_CONTEXT_COMPACTION_RETAIN_PERCENT` | `16` | Percentage of recent canonical-history tail retained verbatim during summarization (native Node loop). Integer 1–100 and smaller than the pressure percent. |
| `SCIENCE_AGENT_CONTEXT_COMPACTION_TOOL_PREVIEW_BYTES` | `2048` | Total head/tail preview bytes retained when compacting a stored tool result (native Node loop). Positive integer. |
| `SCIENCE_AGENT_CONTEXT_COMPACTION_SUMMARY_RETRIES` | `1` | Additional retry attempts after a non-shrinking model checkpoint before deterministic trimming (native Node loop). Non-negative integer. |
| `SCIENCE_AGENT_CONTEXT_WINDOW_MESSAGES` | unset | Optional maximum invocation messages in the history window (native Node loop). Positive integer; blank means no explicit limit, and the round limit takes precedence when both are set. |
| `SCIENCE_AGENT_CONTEXT_WINDOW_ROUNDS` | unset | Optional maximum recent user rounds in the history window (native Node loop). Positive integer; takes precedence over the message limit when both are set. |
| `SCIENCE_AGENT_CONTEXT_WINDOW_TOKENS` | unset | Optional approximate complete-input token limit covering System Prompt, tools, and history (native Node loop). Positive integer; combined with the model context minus output reserve to determine the effective input limit. |
| `SCIENCE_AGENT_TOOL_OUTPUT_RETENTION_BYTES` | `8192` | Unified tool-output boundary: results above this many bytes receive a durable reference; positive integer. |
| `SCIENCE_AGENT_TOOL_OUTPUT_MAX_BYTES` | `51200` | Tool results above this many bytes are immediately returned as a head/tail preview plus reference; positive integer. |
| `SCIENCE_AGENT_TOOL_OUTPUT_MAX_LINES` | `2000` | Tool results above this many lines are immediately returned as a head/tail preview plus reference; positive integer. |
| `SCIENCE_AGENT_TOOL_OUTPUT_READ_ADVISORY_BYTES` | `65536` | Cumulative-read threshold for advisory messages when re-reading stored tool output; positive integer, and must not exceed the strong advisory threshold. Re-reading remains allowed. |
| `SCIENCE_AGENT_TOOL_OUTPUT_READ_STRONG_ADVISORY_BYTES` | `98304` | Cumulative-read threshold for strong advisory messages when re-reading stored tool output; positive integer and at least the advisory threshold. Re-reading remains allowed. |
| `SCIENCE_AGENT_HYPERBOT_URL` | `http://127.0.0.1:8701` (external connection example) | Hyperbot Headless service URL used when `SCIENCE_AGENT_EXECUTOR=hyperbot`; bundled launchers inject their own loopback URL. Remote URLs must use HTTPS, loopback HTTP is allowed, and credentials in the URL are rejected. Environment variables override saved connection settings. |
| `SCIENCE_AGENT_HYPERBOT_TOKEN` | empty | Provisioned Hyperbot application token for the connection above. Environment variables override saved connection settings. |
| `SCIENCE_AGENT_HYPERBOT_BOT_ID` | empty | Hyperbot `botId` from the binding, used to check the Bot's native tool grants. Optional; environment variables override saved connection settings. |
| `SCIENCE_AGENT_HYPERBOT_MODEL_ROUTE` | `science-gateway` (bundled default; required for an external connection) | Model route used for Hyperbot runs. Environment variables override saved connection settings. |
| `SCIENCE_AGENT_HYPERBOT_GATEWAY_TOKEN` | empty | Dedicated gateway token shared between ScienceDiscovery and Hyperbot for the model gateway; used instead of a fixed `SCIENCE_AGENT_HYPERBOT_MODEL` when set. Must be at least 24 printable non-whitespace characters and differ from the application token. |
| `SCIENCE_AGENT_HYPERBOT_TOOL_CATALOG` | unset (`science-tools` is injected by bundled launchers) | Tool catalog ID submitted to Hyperbot so both services share ScienceDiscovery's tool catalog; set together with the catalog version, and must be a valid reference. |
| `SCIENCE_AGENT_HYPERBOT_TOOL_CATALOG_VERSION` | `1` | Version paired with `SCIENCE_AGENT_HYPERBOT_TOOL_CATALOG`; must be a valid reference when a catalog ID is set. |
| `SCIENCE_AGENT_JIUWENSWARM_OVERRIDES` | unset | Set to `1` to let the adapter accept explicitly configured `JIUWENSWARM_*` endpoints and runtime root; required for a directly started JiuwenSwarm adapter, and normally set by the launcher. Use only SD-owned directories and endpoints. Read at adapter startup. |
| `JIUWENSWARM_HOME` | `$HOME/.sciencediscovery/jiuwenswarm` (relative paths resolve from the repository root); packaged launcher uses `<data-dir>/jiuwenswarm-home` | Embedded JiuwenSwarm runtime root for its registry, named workspaces, and logs; must be an SD-owned directory and is accepted with `SCIENCE_AGENT_JIUWENSWARM_OVERRIDES=1`. Read at startup. |
| `JIUWENSWARM_GATEWAY_URL` | launcher-resolved, for example `ws://127.0.0.1:20001/tui` | JiuwenSwarm TUI gateway WebSocket endpoint used by the adapter; normally resolved by the stack launcher after port selection and accepted as an explicit override only with `SCIENCE_AGENT_JIUWENSWARM_OVERRIDES=1`. Read at adapter startup. |
| `JIUWENSWARM_MGMT_URL` | launcher-resolved, for example `ws://127.0.0.1:20000/ws` | JiuwenSwarm management WebSocket endpoint used by the adapter; normally resolved by the stack launcher after port selection and accepted as an explicit override only with `SCIENCE_AGENT_JIUWENSWARM_OVERRIDES=1`. Read at adapter startup. |
| `SCIENCE_AGENT_ADAPTER_TOOL_TIMEOUT_S` | `3600` | Longest one tool call may take through the JiuwenSwarm adapter, in seconds (JiuwenSwarm's own limit is 30 seconds). Read by the adapter at startup; integer. |
| `SCIENCE_AGENT_ADAPTER_DEBUG` | `0` | Adapter diagnostics: `1` logs every tool event of every run plus a short llm-proxy message summary to stderr; `2` enables the llm-proxy full model-request dump (system prompt in full, other messages up to the first 1500 characters, plus tool names) and the short summary, but does not print tool events. Other values disable it. Read by the adapter at startup. |
| `SCIENCE_AGENT_JIUWENSWARM_DEBUG` | `0` | When `1`, the API's JiuwenSwarm tool bridge logs each tool call and response summary to the API console. Checked at runtime. |
| `SCIENCE_AGENT_EVOLVE_URL` | empty (local launcher starts the bundled sidecar and injects its loopback URL) | Loopback URL of the Evolve search sidecar used by the API; set it explicitly to use an external Evolve service. Empty lets the local launcher manage and start the bundled sidecar. Read at API startup. |
| `SCIENCE_AGENT_EVOLVE_INTERNAL_TOKEN` | empty in the API loader (the local stack sets `sciencediscovery-evolve-local`; the packaged launcher generates one) | Shared bearer token between the API and the Evolve sidecar. When unset, the sidecar treats the loopback binding as the boundary for local development. Read by the API and sidecar at startup. |
| `SCIENCE_AGENT_EVOLVE_UNISOLATED` | `0` | Boolean flag (`1`, `true`, `yes`, or `on`) allowing Evolve candidate execution without an isolation backend. The Windows desktop sets it by default; the macOS desktop injects it per stack spawn when the installation opted into direct execution or the session's Seatbelt probe failed (and leaves it unset when Seatbelt works). A run still requires the user's confirmation, other boolean spellings are rejected, and absent or false requires sandbox isolation. Read at API startup. |

The Ascend NPU Broker is for deployments that need host Ascend devices, and administrators must enable it explicitly. Keep `SCIENCE_AGENT_NPU_BROKER=0` when the host has no Ascend NPU, lacks CANN/MindSpore, or should not expose NPU jobs to the Agent; then `run_npu_job` is absent from the tool table. Enabling it does not change the normal local-mode startup command. Before enabling the Broker, create and verify at least one ScienceDiscovery managed scientific environment with Python that can import the required CANN/MindSpore stack. For built-in NPU workloads, including `npu.smoke_test`, select `environment_id` from `environment_list`; when omitted, the API resolves the Session-selected environment. The API selects that environment's latest Revision for the Broker's internal execution/audit receipt. The Agent cannot select a historical revision: `environment_revision_id` is rejected. When `SCIENCE_AGENT_NPU_WORKLOAD_CONFIG` is empty, the built-in allowlist currently contains `npu.smoke_test` and `antibody.protenix.v1`. Add models through a custom JSON allowlist with fixed entry points, not arbitrary Agent-supplied commands. `SCIENCE_AGENT_NPU_PYTHON` is kept only for custom allowlists that explicitly use `${python}`; the built-in allowlist uses `${managedPython}` and ignores it. Changing the allowlist is equivalent to changing executable host-code entry points and should be reviewed as a deployment change. Model weights, databases, HMMER, CANN, MindScience checkouts, and similar site assets stay outside the repository and are normally referenced through the environment variables or workload configuration above.

Build-time and internal variables are intentionally not listed as user configuration in the tables above: `SD_BUILD_APP_VERSION`, `SD_BUILD_COMMIT`, and `SD_BUILD_AT` are build identity injected by the desktop shell and packaged launcher from the build manifest; `SD_SD_SERVICES_FREEZE` and `SCIENCE_AGENT_SD_SERVICES_EXE` are packaging and verification internals for the frozen services rail; `SCIENCE_AGENT_EVOLVE_CONTROL_URL` and `SCIENCE_AGENT_EVOLVE_CONTROL_TOKEN` form the launcher-owned loopback control channel for the bundled Evolve sidecar; and `SCIENCE_AGENT_LLM_BASE_URL`, `SCIENCE_AGENT_LLM_MODEL`, and `SCIENCE_AGENT_LLM_API_TOKEN` are used only by real-model smoke tests and CI harnesses, not by the application, which takes model profiles from the Model registry.

The browser stores only the local service access token in local storage. Model credentials stay in backend storage.

### Quota levels

These defaults come from `services/api/src/workspace-upload.ts`, `services/runner/src/executor.ts`, and `.env.example`. They have different meanings and are not interchangeable:

| Level | Default | Scope |
|---|---|---|
| API uploaded file | 1 GiB | Each multipart file at the upload boundary |
| API upload request | 10 GiB | Combined multipart request body |
| API cumulative upload workspace | 10 GiB | Workspace total checked before accepting another upload |
| Runner workspace | 10 GiB | Workspace before and after execution, including uploads and generated files |
| Runner stdout + stderr | 1 GiB | Combined retained output for one execution; excess is truncated |
| Runner execution file | no separate limit | `MAX_RUNNER_FILE_BYTES=0`; files still count against the runner workspace total |

In `GET /health`, `workspace.maxFileBytes`, `maxRequestBytes`, and `maxWorkspaceBytes` report the API file, API request, and runner workspace limits. The endpoint does not report the stdout/stderr limit.

## Docker environment variables

Compose reads the root `.env` (template: `.env.docker.example`) and interpolates the keys below into `docker-compose.yml`. They form two layers: the orchestration layer only affects how Compose starts the container; the container layer is forwarded into the container, key by key, through the service's `environment` block, and an empty value means the built-in default.

### Orchestration layer

| Variable | Default | Purpose |
|---|---|---|
| `COMPOSE_PROJECT_NAME` | current directory name | Prefix of the container and default network names; what keeps several instances apart, equivalent to `docker compose -p` |
| `SCIENCE_AGENT_IMAGE` | `sciencediscovery:local` | Image tag that is built and run |
| `SCIENCE_AGENT_DATA_HOST_DIR` | `./data` | Host directory bind-mounted at `/app/data`; create it first |
| `SCIENCE_AGENT_UID` / `SCIENCE_AGENT_GID` | `1000` | Container uid/gid; must be able to write the host data directory |
| `SCIENCE_AGENT_PUBLISH_HOST` | `127.0.0.1` | Host interface publishing the UI/API |
| `SCIENCE_AGENT_PUBLISH_PORT` | `4310` | Host port mapped to container `4310` |

### Container layer

| Variable | Default | Purpose |
|---|---|---|
| `SCIENCE_AGENT_AUTH_TOKEN` | generated on first start | Browser/API bearer token; unset means the value stored in `/app/data/secrets/auth-token` (`./data/secrets/auth-token` on the host) |
| `SCIENCE_AGENT_LOG_LEVEL` | `INFO` | Operational log threshold (`DEBUG` / `INFO` / `WARNING` / `ERROR`) |
| `SCIENCE_AGENT_LOG_DIR` | `/app/data/logs` | Log directory; the default keeps logs inside the data directory |
| `SCIENCE_AGENT_LOG_MAX_BYTES` | `10485760` | Maximum bytes per log category before rotation |
| `SCIENCE_AGENT_LOG_BACKUP_COUNT` | `5` | Rotated files kept per category |
| `SCIENCE_AGENT_EXECUTOR` | `hyperbot` | Starts the bundled Hyperbot. Set `jiuwenswarm` to use the adapter or `native` to use the Node loop. |
| `SCIENCE_AGENT_JIUWENSWARM_PROMPT` / `SCIENCE_AGENT_JIUWENSWARM_TOOLS` / `SCIENCE_AGENT_JIUWENSWARM_WEB_TOOLS` / `SCIENCE_AGENT_JIUWENSWARM_PLANNING` / `SCIENCE_AGENT_JIUWENSWARM_SUBAGENTS` / `SCIENCE_AGENT_JIUWENSWARM_SKILLS` | `replace` / `jiuwenswarm` / `ours` / `todo` / `task` / `jiuwenswarm` | JiuwenSwarm-specific behavior; see [Agent backends](agent-backends.md). Compose forwards these keys from `.env`. |
| `SCIENCE_AGENT_CONTEXT_MODE` | `dynamic` | Native-loop context-assembly mode; `legacy` and `shadow` exist for debugging and regression comparison. JiuwenSwarm owns its own model context. |
| `SCIENCE_AGENT_CONTEXT_PROMPT_BUDGET_CHARS`, `…_SECTION_MAX_CHARS`, `…_DATA_BUDGET_CHARS`, `…_ATTACHMENT_MAX_CHARS`, `…_CONTRIBUTED_MESSAGE_BUDGET_CHARS`, `…_MAX_CONTRIBUTED_MESSAGES`, `…_WINDOW_MESSAGES`, `…_WINDOW_ROUNDS`, `…_WINDOW_TOKENS` | see `.env.docker.example` | Native-loop context-assembly budgets and windows; see [Context assembly](../developer-docs/context-assembly.md) |
| `SCIENCE_AGENT_CONTEXT_TRACE` / `SCIENCE_AGENT_CONTEXT_TRACE_DIR` | `0` / `/app/data/context-traces` | Context-assembly tracing switch and output directory |
| `SCIENCE_AGENT_RUNNER_TOKEN` | `sciencediscovery-runner-local` | API-to-runner token on container loopback |
| `SCIENTIFIC_ENVS` | `1` | Managed Python/R environments and persistent kernels; the first start creates the starter Python automatically |
| `SCIENCE_AGENT_EXEC_TIMEOUT_MS` | `7200000` | Sandbox wall-clock timeout |
| `SCIENCE_AGENT_KERNEL_IDLE_MS` | `1800000` | Persistent-kernel idle timeout (minimum 1000 ms) |
| `SCIENCE_AGENT_SCIENTIFIC_CHANNELS` | `conda-forge` | Comma-separated channel allowlist |
| `SCIENCE_AGENT_PROVISIONER_PATH` | — | Optional administrator micromamba path; empty uses the verified copy baked into the image and seeded into the data directory |
| `SCIENCE_AGENT_PACKAGE_CACHE_DIR` | — | Optional pre-populated offline cache |
| `SCIENCE_AGENT_BWRAP_PATH` | `/usr/bin/bwrap` | Bubblewrap in the image |
| `SCIENCE_AGENT_SSH_CONFIG_PATH` | — | SSH configuration for remote runners (a container path); files under host `./data/ssh` are already visible at `/app/data/ssh` |
| `SCIENCE_AGENT_USAGE_EXCHANGE_RATES_ENABLED` | `true` | Enables usage-dashboard display currency conversion; disabled keeps each model's original estimate currency |
| `SCIENCE_AGENT_USAGE_EXCHANGE_RATE_URL` | `https://api.frankfurter.dev/v2/rate/USD/CNY` | USD/CNY source for the usage dashboard; default is no-key Frankfurter; custom URLs are labeled by their host |
| `SCIENCE_AGENT_USAGE_EXCHANGE_RATE_TTL_MS` | `21600000` | Usage-dashboard exchange-rate cache TTL; defaults to 6 hours |
| `SCIENCE_AGENT_USAGE_EXCHANGE_RATE_TIMEOUT_MS` | `2500` | Usage-dashboard exchange-rate request timeout |

Values fixed in the image are not changed through `.env`: `SCIENCE_AGENT_DATA_DIR=/app/data`, `SCIENCE_AGENT_HOST=0.0.0.0`, `SCIENCE_AGENT_PORT=4310`, `SCIENCE_AGENT_RUNNER_HOST=127.0.0.1`, `SCIENCE_AGENT_RUNNER_PORT=4311`, `SCIENCE_AGENT_RUNNER_URL`, and the paths of the baked Python environments, the model catalog snapshot, and the micromamba seed. In the default Hyperbot mode and in native mode, the API listens directly on `0.0.0.0:4310`. If you select JiuwenSwarm, the adapter listens there and the API moves to internal `:4410`. Runner `4311` remains on container loopback; only `4310` is published. Local mode's `SCIENCE_AGENT_MICROMAMBA_BASE_URL` is not needed under Docker: the image carries and seeds the pinned micromamba, so nothing is downloaded at run time. Other local-mode variables (such as `HTTP_PROXY`) are not forwarded; add them to the service's `environment` block in a `docker-compose.override.yml` when needed.

## Storage layout

Unless overridden, persistent application data is kept in the repository:

| Location | Contents |
|---|---|
| `.sciencediscovery-data/` (`SCIENCE_DISCOVERY_DATA_DIR`) | All runtime state; back it up as a unit |
| `.sciencediscovery-data/catalog.sqlite` | Projects, sessions, settings, model configuration, permissions, and specialists; legacy `catalog.json` is imported |
| `.sciencediscovery-data/mcp-result-cache.sqlite` | MCP result cache |
| `.sciencediscovery-data/web-cache.sqlite`, `.sciencediscovery-data/web-audit.sqlite` | Web cache and `WebInvocation` audit |
| `.sciencediscovery-data/model-secrets.key` | Owner-readable AES-256-GCM key for provider tokens |
| `.sciencediscovery-data/exchange-rates/usage-display-rates.json` | Display exchange-rate cache for the usage dashboard; refresh failures can fall back to stale cache and the page labels stale-cache use |
| `.sciencediscovery-data/projects/<project-id>/sessions/<session-id>/workspace/` | Per-session uploaded/generated files and `papers/<paper-id>/` extraction results |
| `.sciencediscovery-data/cas/`, `execution-runs/`, `prompt-manifests/`, `reviews/`, `messages/` | Content-addressed blobs, execution records, prompt manifests, reviews, and chat |
| `.sciencediscovery-data/claims/`, `evidence-items/`, `evidence-links/`, `mcp-invocations/`, `artifact-derivations/` | Claim/evidence provenance and MCP audit |
| `.sciencediscovery-data/session-runs/`, `run-events/<session>/<run>/main.jsonl` plus tool/subagent streams, `model-usage/`, `connector-invocations/` | Run records, lossless append-only timelines, usage, and connector audit |
| `.sciencediscovery-data/artifact-plans/`, `artifact-jobs/`, `artifact-extraction-jobs/` | Download and PDF-extraction job state |
| `.sciencediscovery-data/scientific-envs/`, `runner-runtime/` | Managed environments and runner temporary state |
| `.sciencediscovery-data/skills/` | Managed skill packages and revisions |
| `.sciencediscovery-data/envs/{paper,gateway,adapter,memory-graph,evolve}/` | Rebuildable uv service environments in local source mode; the Docker image carries them under `/opt/sciencediscovery/envs/` |
| `.sciencediscovery-data/logs/{api,run,gateway,runner,memory-graph}.log` | Rotating category logs; ScienceMemory exists only when enabled |
| Browser local storage | Local service access token only; model credentials never leave the backend |

If a run scheduler cannot read or save state, the API logs `run_scheduler_failed` and retries recovery after 500 ms, doubling the delay up to 30 seconds. A selected run affected by the failure receives an interruption diagnostic over its event stream, including when reconnecting to the same API process while storage is unavailable. After storage recovers, the interruption is persisted before queued work continues; tools from the interrupted turn are not automatically replayed. Check disk space and data-directory permissions before retrying the run. Until recovery succeeds, run-list responses still reflect the last state saved on disk; the live diagnostic is held in memory and does not survive an API restart. Already persisted terminal outcomes are preserved.

The data directory is the only runtime root. `SCIENCE_DISCOVERY_DATA_DIR=/srv/science-discovery ./scripts/run-local.sh` moves state and service environments together. The former `SCIENCE_AGENT_DATA_DIR` is still read as a compatibility fallback and produces a log; when both are set, `SCIENCE_DISCOVERY_DATA_DIR` wins and the choice is logged. For the repository launcher, an existing default `data` directory is moved once into `.sciencediscovery-data`. For the single-file launcher, an existing default `./science-discovery-data` or the older `./science-agent-data` is imported once into `./.sciencediscovery-data`, newest first; an existing target is never overwritten and the skip is logged. Deleting the active data directory removes projects, sessions, credentials, and audit records. Under a Docker deployment, it is the host `./data` bind mount; only service `envs/` live in the image. `services/paper/.venv` and `services/gateway/.venv` are used only by standalone development or smoke commands.

The single-file payload overrides follow the same naming and precedence rule: use `SCIENCE_DISCOVERY_PAYLOAD_CACHE_DIR` for the extraction cache or `SCIENCE_DISCOVERY_PAYLOAD_DIR` for a pre-extracted payload. The corresponding `SCIENCE_AGENT_*` names remain logged compatibility fallbacks.
