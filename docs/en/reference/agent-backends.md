# Agent backends

Hyperbot is the default Agent backend for local source and new desktop and binary packages. Local source mode connects to a configured Hyperbot Headless deployment. The existing Docker image uses its bundled JiuwenSwarm runtime. For local JiuwenSwarm, run `scripts/jiuwenswarm.sh setup` once and pass `--jiuwenswarm`. Use `--no-jiuwenswarm` or `SCIENCE_AGENT_EXECUTOR=native` to select the Node loop. A direct API process without a launcher still selects native when `SCIENCE_AGENT_EXECUTOR` is unset.

| Startup | Agent executor | Public `:4310` | API |
| --- | --- | --- | --- |
| `./scripts/start-stack.sh --mode local` | Hyperbot | API | `:4310` |
| `./scripts/start-stack.sh --mode local --jiuwenswarm` | JiuwenSwarm | adapter | `:4410` |
| `./scripts/start-stack.sh --mode docker` | JiuwenSwarm | adapter | `:4410` |
| `./scripts/start-stack.sh --mode local --no-jiuwenswarm` | native | API | `:4310` |

The adapter bridges runs to JiuwenSwarm and proxies remaining HTTP routes to the API. The API still owns Projects, Sessions, permissions, workspace tools, Runner execution, Artifacts, provenance, and run events. JiuwenSwarm holds its own model conversation and context; editing or rolling back the API's visible history does not rewrite that conversation. Model calls pass through the adapter and API model gateway. Check the active public front door with authenticated `GET /agent/info` in JiuwenSwarm mode.

## Use the Hyperbot backend

### Windows x64, macOS ARM64, and Linux Hyperbot packages

Install the Windows Hyperbot installer, the macOS Hyperbot DMG, or the Linux `ScienceDiscovery-…-hyperbot-linux-{x86_64|aarch64}` binary, then start ScienceDiscovery (`serve` on Linux). It starts the bundled Hyperbot headless service and Python Worker automatically. On first launch, it provisions a dedicated Bot and stores its binding under `hyperbot/` in the selected data directory. Later launches reuse that state. Quitting ScienceDiscovery (or Ctrl-C on Linux `serve`) stops the services it started. Configure your model in **System settings → Model registry**.

### Source builds

Source deployments connect to a separately installed Hyperbot headless service unless you already point them at a packaged Hyperbot home. ScienceDiscovery owns sessions, approvals, Runner, research workflows, and artifacts. Hyperbot runs the model and tool loop.

### 1. Install and provision Hyperbot

Use a headless build that supports execution-scoped model routes, host-submitted tool catalogs, native web reading, hosted context windows, Bot memory, and Agent Core Skills. You can build from [Hyperbot commit `e4b6af5`](https://github.com/ThinkFlowLab/hyperbot/tree/e4b6af537c5004fbaf2b94969bd9b08ec8b447b6). The deployment must include `@hyperbot/web-search` and `@hyperbot/skills` (ScienceDiscovery's macOS Hyperbot bundle adds the Skills package to the server deploy). Follow the [headless installation guide](https://github.com/ThinkFlowLab/hyperbot/blob/e4b6af537c5004fbaf2b94969bd9b08ec8b447b6/docs/operations.md#installed-headless-server) to set up Node 24, Python 3.12, Worker dependencies, `HYPERBOT_HOME`, an administrator token, the database path, and the default model.

Start Hyperbot with `HYPERBOT_PROFILE=minimal` for initial provisioning. Follow the [trusted-host provisioning example](https://github.com/ThinkFlowLab/hyperbot/tree/e4b6af537c5004fbaf2b94969bd9b08ec8b447b6/examples/trusted-host) to create the application, service principal, and Bot. The example writes a `binding.json` containing `appId`, `userId`, and `botId`, plus a `token` file with the application credential. Enable `web_search`, `fetch_webpage`, `propose_bot_memory`, and `revise_bot_memory` on that Bot (ScienceDiscovery's desktop provisioner does this and also turns on memory capture). `search_bot_memory` is a scoped Bot-memory tool and does not need a Bot tool grant. Stop the provisioning instance and restart it against the same database with ScienceDiscovery's `config/hyperbot/profile.json` (`base: personal` so private specialists stay available; schedules/webhooks/desktop/app-connections and handoff/steering stay off). That profile keeps `bot-memory` and `local-tools` on, contributes Skills through `@hyperbot/skills`, and enables Hyperbot native `spawn_agent` / `wait_agent` specialists.

#### Hyperbot native memory and Skills vs product tools

- **Memory.** Hyperbot Bot memory (`propose_bot_memory` / `revise_bot_memory` / `search_bot_memory`, automatic capture/recall) is the memory path on the Hyperbot backend. Writes that use the propose/revise tools still require Hyperbot owner approval. Bundled ScienceDiscovery provisions a human owner credential (`SCIENCE_AGENT_HYPERBOT_OWNER_TOKEN`) and surfaces those approvals as permission cards; headless CI without that token should prefer `remember:` commands, capture, or pre-seeded notes.
- **Skills.** The profile contributes bundled ScienceDiscovery Skills as Hyperbot `skillSources` via `nativeSkillsPlugin`. Platform `skillCatalogPlugin` then exposes `read_skill` (and `search_skills` when the catalog is large) with on-demand loading. Oversized Skill bodies are split into `references/part-NN.md` resources. The Hyperbot host catalog **drops** ScienceDiscovery's `read_skill` / `read_skill_resource` so the names do not collide with the native tool (a duplicate would crash the run). Non-Hyperbot executors keep the product Skill tools unchanged.
- **Specialists.** Upstream Hyperbot `#95` private specialists (`spawn_agent`, `fork_agent`, `list_agents`, `wait_agent`, `send_message`, `interrupt_agent`) require the `subagents` feature. The product profile uses `personal` (not `minimal`, which disables specialists) and leaves `subagents` enabled. ScienceDiscovery still owns research delegation through its `task` tool; the native specialist tools are available inside Hyperbot private runs for research/review style work.

### 2. Configure both services

This example uses one host with Hyperbot on port `8701` and the ScienceDiscovery API on port `4310`. Set the variables in each service's environment. Generate a shared gateway token with `openssl rand -hex 32`. Use a separate value for each of the gateway token, application token, and Hyperbot administrator token.

| Variable | Service | Example value |
| --- | --- | --- |
| `HYPERBOT_PROFILE` | Hyperbot | Absolute path to ScienceDiscovery's `config/hyperbot/profile.json` |
| `SCIENCE_HYPERBOT_BINDING_FILE` | Hyperbot | Absolute path to the provisioned `binding.json` |
| `SCIENCE_HYPERBOT_MODEL_GATEWAY_URL` | Hyperbot | `http://127.0.0.1:4310/internal/hyperbot-model` |
| `SCIENCE_HYPERBOT_MODEL_ROUTE_VERSION` | Hyperbot | `1` |
| `SCIENCE_AGENT_HYPERBOT_URL` | ScienceDiscovery | `http://127.0.0.1:8701`. Remote URLs must use HTTPS. |
| `SCIENCE_AGENT_HYPERBOT_TOKEN` | ScienceDiscovery | Provisioned application token |
| `SCIENCE_AGENT_HYPERBOT_BOT_ID` | ScienceDiscovery | `botId` from the binding file, used to check the Bot's native tool grants |
| `SCIENCE_AGENT_HYPERBOT_MODEL_ROUTE` | Both | `science-gateway` |
| `SCIENCE_AGENT_HYPERBOT_GATEWAY_TOKEN` | Both | Same dedicated gateway token |
| `SCIENCE_AGENT_HYPERBOT_TOOL_CATALOG` | Both | `science-tools`, for SD workspace tools, Skill reads, delegation, and MCP |
| `SCIENCE_AGENT_HYPERBOT_TOOL_CATALOG_VERSION` | Both | `1` |

### 2a. Save the connection from the product (optional)

Instead of exporting the ScienceDiscovery variables, you can save them in the app: **Settings → Hyperbot connection**. The page shows whether the connection is usable and which fields are still missing. Saving writes `<dataDir>/hyperbot/connection.json` (mode `0600`) and the next message picks it up without restarting the stack. `GET /api/hyperbot/connection` returns the state without the token; an authenticated `GET /api/health` carries `hyperbotConfigured` and `hyperbotMissing` on the Hyperbot backend.

Resolution order is: non-empty environment variable, then the data-directory file, then a read-only `<install>/config/hyperbot/connection.json` preset. An environment variable therefore still wins for a deployment that manages its own configuration. A malformed file is reported as a readable configuration error rather than stopping the API. On Windows and Linux, a packaged build whose bundled Hyperbot service cannot start now opens this connection guide instead of exiting the whole stack; an unconfigured build cannot send messages but remains usable for settings and the API.

### 3. Start and verify

Start each service in its configured terminal. See [Deployment](../getting-started/deployment.md) for the general source build and first-run prerequisites.

```bash
# In the Hyperbot terminal
node "$HYPERBOT_HOME/server/dist/headless.js" serve

# In the ScienceDiscovery terminal, at the checkout root
./scripts/start-stack.sh --mode local --hyperbot
```

Sign in using the terminal instructions, configure a model in **System settings → Model registry**, and run a test conversation. An authenticated `GET /api/health` should report `"agentExecutor":"hyperbot"`. For a web smoke test, grant the native web tools and enable a free engine or save a DeepSeek search key under **Settings → Web Search**. With the gateway enabled, the selected model also handles Hyperbot's context compaction. Hyperbot counts prior SD turns, the active task, and its tool results in the same model window. It compacts older context as needed while SD retains the full conversation transcript.

### Build a Hyperbot package

In GitHub Actions, dispatch **Package** with `package-backend: hyperbot` and select the target platform. To build locally on the target operating system:

```bash
# Linux (aarch64, x86_64, or all)
bash scripts/package-binary-release.sh --backend hyperbot --arch aarch64 --keep-payload

# macOS ARM64 (bundled Hyperbot runtime)
SD_PACKAGE_BACKEND=hyperbot bash application/scripts/build-mac-from-scratch.sh

# Windows (Git Bash)
SD_PACKAGE_BACKEND=hyperbot bash scripts/package-sd-windows.sh all
```

Windows x64 installers, macOS ARM64 DMGs, and Linux Hyperbot binaries all ship Hyperbot Headless, Node.js, the Python Worker, and its dependencies inside the package. `serve` on Linux starts that runtime the same way the desktop installers do. Build each Linux architecture on a native runner (`--arch x86_64` or `--arch aarch64`); cross-arch Hyperbot bundling is not supported because the bundler must execute the target Node. Use `SD_PACKAGE_BACKEND=jiuwenswarm` or the GitHub Actions input `package-backend: jiuwenswarm` to build a JiuwenSwarm package that does not embed Hyperbot.

To inspect a Linux Hyperbot payload: `./ScienceDiscovery-…-hyperbot-linux-aarch64 extract --to ./sd-payload` and look under `hyperbot/` (runtime) and `app/config/hyperbot/` (profile). Optional: `node application/scripts/verify-packaged-hyperbot.mjs ./sd-payload`. Operators who still want an external Hyperbot can set `SCIENCE_AGENT_HYPERBOT_URL` (and related vars) to skip the bundled service.

### Other configuration and tests

For a fixed OpenAI Chat Completions route, replace the gateway URL and token above with `SCIENCE_HYPERBOT_MODEL_URL` and `SCIENCE_HYPERBOT_MODEL_KEY` on Hyperbot. Set the same `SCIENCE_AGENT_HYPERBOT_MODEL` on both services. Configure `HYPERBOT_WEB_SEARCH_API_KEY` or `DEEPSEEK_API_KEY` on Hyperbot for web search with this route.

Set `SCIENCE_E2E_HYPERBOT_HOME` to the headless deployment and, if using an existing Worker environment, set `SCIENCE_E2E_HYPERBOT_PYTHON`. After building SD, run `node --import tsx test/api/model-protocol-journey.mjs --hyperbot` and `node test/api/direct-execution-journey.mjs --hyperbot`. Use `--local-only` for the local tool and recovery paths on macOS. Remote Runner scenarios require Linux.

## JiuwenSwarm behavior and switches

These switches apply only when `SCIENCE_AGENT_EXECUTOR=jiuwenswarm`. Set them before starting the stack.

| Variable | Default | Effect |
| --- | --- | --- |
| `SCIENCE_AGENT_JIUWENSWARM_PROMPT` | `prepend` | Product prompt precedes JiuwenSwarm's prompt; `replace` uses only the product prompt and explicit run rules. |
| `SCIENCE_AGENT_JIUWENSWARM_TOOLS` | `jiuwenswarm` | Its Web, memory, Skill, and other available tools supplement product tools; `ours` lists product tools instead. Host acting Swarm tools (`bash`, direct file writes/reads, `glob`, `grep`, `read_pdf`) are blocked; use product workspace tools such as `run_shell`. |
| `SCIENCE_AGENT_JIUWENSWARM_WEB_TOOLS` | `ours` | `ours` keeps the product `web_search`/`web_fetch` and hides JiuwenSwarm's, so the product Web settings, cache and audit apply. `jiuwenswarm` restores its own `free_search`/`paid_search` and `fetch_webpage`. Approvals remain JiuwenSwarm's engine: Web access still follows the Session's connector selection, not a per-host card. |
| `SCIENCE_AGENT_JIUWENSWARM_PLANNING` | `todo` | JiuwenSwarm todo tools provide the plan when planning is enabled; `update_plan` selects the product tool. |
| `SCIENCE_AGENT_JIUWENSWARM_SUBAGENTS` | `task` | Platform `task` dispatches an independent child run, also executed by JiuwenSwarm, with product sandbox, permissions, handoff and audit. `jiuwenswarm` opts into native `subagent_spawn`/`subagent_wait`. |
| `SCIENCE_AGENT_JIUWENSWARM_SKILLS` | `jiuwenswarm` | With the default prompt and tools, selected Skills are installed for `skill_tool`; `ours` retains product Skill loading. `read_skill` and `read_skill_resource` are fallback paths when JiuwenSwarm loading fails. |

With the default JiuwenSwarm Skill mechanism, its saved global switches are authoritative: a run never changes them, and a failed switch-state read stops a skill-enabled run. ScienceDiscovery bundled Skills default to enabled. A task imports its selected enabled bundled packages during startup, before the first model turn, unless already disabled globally; imports are not deferred until a skill is loaded. Desktop (`SCIENCE_AGENT_SKILL_SELECTION=desktop`) imports managed catalog packages on first explicit enable; selected Skills in non-Desktop deployments and recalled Skill Library packages retain first-run import. An existing global disable always wins, including for Library packages. These switches do not govern the `ours` Skill/tool modes or `replace` prompt mode. Native mode keeps catalog browsing and creation without JiuwenSwarm switches.

With default JiuwenSwarm tools, the product `web_search`/`web_fetch` stay in the model's tool list and JiuwenSwarm's `free_search`, `paid_search` and `fetch_webpage` are hidden, so the product Web settings take effect under JiuwenSwarm too. `SCIENCE_AGENT_JIUWENSWARM_WEB_TOOLS=jiuwenswarm` restores JiuwenSwarm's Web tools instead. Product tools without a JiuwenSwarm counterpart remain available. Native Swarm subagents have a different boundary: they do not receive the platform task workspace, product tools, approval flow, handoff, provenance, or task cards. Use `task` for those features.

Some implementation pages describe only the **native executor**, including [Agent backend](../developer-docs/agent-backend.md), its context compaction, repeated-tool-call thresholds, and native deferred-tool visibility. Their statements do not automatically apply to JiuwenSwarm. See [runtime architecture](../developer-docs/architecture.md), [subagent orchestration](../developer-docs/subagent-orchestration.md), and the [historical migration record](jiuwenswarm-migration-status.md) for more detail.

## Hyperbot tool discovery

The Hyperbot path uses the executor's own `tool_search`: ScienceDiscovery submits the complete permitted catalog, Hyperbot decides which tools are visible on the first turn, and discovered tools are called by their original names. In gateway mode ScienceDiscovery runs only tools that a model request of this run was offered; rejecting a deferred tool that was never offered returns that tool's schema with the rejection, so the disclosure itself counts as the offer and the retry runs without a second `tool_search`. Each disclosure is recorded as its own `tool.schema_disclosed` run-stream event, and `model.input` reports `disclosedToolCount` alongside `visibleToolCount` and `deferredToolCount`, so the three counts partition the catalog without counting one tool twice. Disclosures are remembered per agent identity for the Session, so a later run of the same Session inherits them instead of paying the same rejection again; a reviewer has a different catalog, so its disclosures never reach the lead agent. That memory is in-process only: losing it after a restart costs one repeated rejection and nothing else. A fixed route bypasses the product model gateway, so the input cannot be checked and Hyperbot's own rail is trusted. The system prompt is fixed at submission, so the rules that belong to a deferred tool travel with that tool's description; the prompt carries only always-on rules and those of first-turn tools. A tool the prompt names explicitly stays eager: deferring `task` or `read_tool_output` while the prompt tells the model to call them only buys a rejection and a retry, which costs more than the schema bytes it saves. Because neither Hyperbot's prompt nor its `tool_search` card lists catalog names, ScienceDiscovery appends a deferred-names block to the prompt: the model can ask for `select:<name>` instead of guessing English keywords, while the schemas still arrive only through discovery. The block is capped at 40 names and stays in the low hundreds of bytes, well below the schemas it replaces. A connector the user mounted stays visible on the first turn, because mounting it already expressed the choice. A connector that is enabled but not authorized contributes deferred placeholders for its declared tools, so the model can find it, learn that it needs access, and ask for it: calling a placeholder returns that guidance and never executes.
