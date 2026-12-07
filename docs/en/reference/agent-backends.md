# Agent backends

ScienceDiscovery's launchers use **JiuwenSwarm by default** in local source, Docker, and packaged deployments. The older native Node loop remains available with `--no-jiuwenswarm` (or `SCIENCE_AGENT_EXECUTOR=native`). Install JiuwenSwarm before the first source start with `scripts/jiuwenswarm.sh setup`; the Docker image and packaged launcher provide their own runtime. A direct API process without the launcher still selects native when `SCIENCE_AGENT_EXECUTOR` is unset.

| Startup | Agent executor | Public `:4310` | API |
| --- | --- | --- | --- |
| `./scripts/start-stack.sh --mode local` | JiuwenSwarm | adapter | `:4410` |
| `./scripts/start-stack.sh --mode docker` | JiuwenSwarm | adapter | `:4410` |
| `./scripts/start-stack.sh --mode local --no-jiuwenswarm` | native | API | `:4310` |

The adapter bridges runs to JiuwenSwarm and proxies remaining HTTP routes to the API. The API still owns Projects, Sessions, permissions, workspace tools, Runner execution, Artifacts, provenance, and run events. JiuwenSwarm holds its own model conversation and context; editing or rolling back the API's visible history does not rewrite that conversation. Model calls pass through the adapter and API model gateway. Check the active public front door with authenticated `GET /agent/info` in JiuwenSwarm mode.

## Use the Hyperbot backend

### macOS ARM64 installer

Install the Hyperbot DMG and open ScienceDiscovery from Applications. It starts the bundled Hyperbot headless service and Python Worker automatically. On first launch, it provisions a dedicated Bot and stores its binding under `hyperbot/` in the selected data directory. Later launches reuse that state. Quitting ScienceDiscovery stops the services it started. Configure your model in **System settings → Model registry**.

### Source, Linux, and Windows

These deployments connect to a separately installed Hyperbot headless service. ScienceDiscovery owns sessions, approvals, Runner, research workflows, and artifacts. Hyperbot runs the model and tool loop.

### 1. Install and provision Hyperbot

Use a headless build that supports execution-scoped model routes, host-submitted tool catalogs, native web reading, and hosted context windows. You can build from [Hyperbot commit `e04410f`](https://github.com/ThinkFlowLab/hyperbot/tree/e04410f2980b20f3b8a4d4190bf48ba8125cad8b). The deployment must include `@hyperbot/web-search`. Follow the [headless installation guide](https://github.com/ThinkFlowLab/hyperbot/blob/e04410f2980b20f3b8a4d4190bf48ba8125cad8b/docs/operations.md#installed-headless-server) to set up Node 24, Python 3.12, Worker dependencies, `HYPERBOT_HOME`, an administrator token, the database path, and the default model.

Start Hyperbot with `HYPERBOT_PROFILE=minimal` for initial provisioning. Follow the [trusted-host provisioning example](https://github.com/ThinkFlowLab/hyperbot/tree/e04410f2980b20f3b8a4d4190bf48ba8125cad8b/examples/trusted-host) to create the application, service principal, and Bot. The example writes a `binding.json` containing `appId`, `userId`, and `botId`, plus a `token` file with the application credential. Enable `web_search` and `fetch_webpage` on that Bot for native web search and reading. Stop the provisioning instance and restart it against the same database with the settings below.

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

The Hyperbot package defaults to the Hyperbot executor and excludes the JiuwenSwarm runtime, its Python adapter, and its patches. The macOS ARM64 build prepares the Hyperbot runtime and Worker dependencies at build time and ships them with the DMG. Regular packages continue to default to JiuwenSwarm.

On Linux, use `./ScienceDiscovery-…-hyperbot-linux-aarch64 extract --to ./sd-payload` and point `HYPERBOT_PROFILE` to `app/config/hyperbot/profile.json` in the extracted payload. Serve the app with `./ScienceDiscovery-…-hyperbot-linux-aarch64 serve --env-file /path/to/sd-hyperbot.env`. The Windows installer puts the profile at `backend/config/hyperbot/profile.json` in the application resources directory. Start the separate Hyperbot service first, then run the installed application from the terminal with the SD environment variables. You can also copy the entire `config/hyperbot/` directory from the matching ScienceDiscovery checkout to the Hyperbot host.

### Other configuration and tests

For a fixed OpenAI Chat Completions route, replace the gateway URL and token above with `SCIENCE_HYPERBOT_MODEL_URL` and `SCIENCE_HYPERBOT_MODEL_KEY` on Hyperbot. Set the same `SCIENCE_AGENT_HYPERBOT_MODEL` on both services. Configure `HYPERBOT_WEB_SEARCH_API_KEY` or `DEEPSEEK_API_KEY` on Hyperbot for web search with this route.

Set `SCIENCE_E2E_HYPERBOT_HOME` to the headless deployment and, if using an existing Worker environment, set `SCIENCE_E2E_HYPERBOT_PYTHON`. After building SD, run `node --import tsx test/api/model-protocol-journey.mjs --hyperbot` and `node test/api/direct-execution-journey.mjs --hyperbot`. Use `--local-only` for the local tool and recovery paths on macOS. Remote Runner scenarios require Linux.

## JiuwenSwarm behavior and switches

These switches apply only when `SCIENCE_AGENT_EXECUTOR=jiuwenswarm`. Set them before starting the stack.

| Variable | Default | Effect |
| --- | --- | --- |
| `SCIENCE_AGENT_JIUWENSWARM_PROMPT` | `prepend` | Product prompt precedes JiuwenSwarm's prompt; `replace` uses only the product prompt and explicit run rules. |
| `SCIENCE_AGENT_JIUWENSWARM_TOOLS` | `jiuwenswarm` | Its Web, memory, Skill, and other available tools supplement product tools; `ours` lists product tools instead. Host acting Swarm tools (`bash`, direct file writes/reads, `glob`, `grep`, `read_pdf`) are blocked; use product workspace tools such as `run_shell`. |
| `SCIENCE_AGENT_JIUWENSWARM_WEB_TOOLS` | `jiuwenswarm` | `jiuwenswarm` uses its own `free_search`/`paid_search` and `fetch_webpage` in place of the product `web_search`/`web_fetch`; `ours` keeps the product Web tools and hides JiuwenSwarm's, so the product Web settings, cache and audit apply. Approvals remain JiuwenSwarm's engine: Web access still follows the Session's connector selection, not a per-host card. |
| `SCIENCE_AGENT_JIUWENSWARM_PLANNING` | `todo` | JiuwenSwarm todo tools provide the plan when planning is enabled; `update_plan` selects the product tool. |
| `SCIENCE_AGENT_JIUWENSWARM_SUBAGENTS` | `task` | Platform `task` dispatches an independent child run, also executed by JiuwenSwarm, with product sandbox, permissions, handoff and audit. `jiuwenswarm` opts into native `subagent_spawn`/`subagent_wait`. |
| `SCIENCE_AGENT_JIUWENSWARM_SKILLS` | `jiuwenswarm` | With the default prompt and tools, selected Skills are installed for `skill_tool`; `ours` retains product Skill loading. `read_skill` and `read_skill_resource` are fallback paths when JiuwenSwarm loading fails. |

With the default JiuwenSwarm Skill mechanism, its saved global switches are authoritative: a run never changes them, and a failed switch-state read stops a skill-enabled run. ScienceDiscovery bundled Skills default to enabled. A task imports its selected enabled bundled packages during startup, before the first model turn, unless already disabled globally; imports are not deferred until a skill is loaded. Desktop (`SCIENCE_AGENT_SKILL_SELECTION=desktop`) imports managed catalog packages on first explicit enable; selected Skills in non-Desktop deployments and recalled Skill Library packages retain first-run import. An existing global disable always wins, including for Library packages. These switches do not govern the `ours` Skill/tool modes or `replace` prompt mode. Native mode keeps catalog browsing and creation without JiuwenSwarm switches.

With default JiuwenSwarm tools and `SCIENCE_AGENT_JIUWENSWARM_WEB_TOOLS=jiuwenswarm`, product `web_search`/`web_fetch` are replaced in the model's tool list by JiuwenSwarm `free_search` or `paid_search` and `fetch_webpage`; setting that variable to `ours` keeps the product Web tools, hides JiuwenSwarm's, and makes the product Web settings effective under JiuwenSwarm. Product tools without a JiuwenSwarm counterpart remain available. Native Swarm subagents have a different boundary: they do not receive the platform task workspace, product tools, approval flow, handoff, provenance, or task cards. Use `task` for those features.

Some implementation pages describe only the **native executor**, including [Agent backend](../developer-docs/agent-backend.md), its context compaction, repeated-tool-call thresholds, and native deferred-tool visibility. Their statements do not automatically apply to JiuwenSwarm. See [runtime architecture](../developer-docs/architecture.md), [subagent orchestration](../developer-docs/subagent-orchestration.md), and the [historical migration record](jiuwenswarm-migration-status.md) for more detail.