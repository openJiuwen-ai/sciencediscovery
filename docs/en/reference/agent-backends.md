# Agent backends

ScienceDiscovery's launchers use **JiuwenSwarm by default** in local source, Docker, and packaged deployments. The older native Node loop remains available with `--no-jiuwenswarm` (or `SCIENCE_AGENT_EXECUTOR=native`). Install JiuwenSwarm before the first source start with `scripts/jiuwenswarm.sh setup`; the Docker image and packaged launcher provide their own runtime. A direct API process without the launcher still selects native when `SCIENCE_AGENT_EXECUTOR` is unset.

| Startup | Agent executor | Public `:4310` | API |
| --- | --- | --- | --- |
| `./scripts/start-stack.sh --mode local` | JiuwenSwarm | adapter | `:4410` |
| `./scripts/start-stack.sh --mode docker` | JiuwenSwarm | adapter | `:4410` |
| `./scripts/start-stack.sh --mode local --no-jiuwenswarm` | native | API | `:4310` |

The adapter bridges runs to JiuwenSwarm and proxies remaining HTTP routes to the API. The API still owns Projects, Sessions, permissions, workspace tools, Runner execution, Artifacts, provenance, and run events. JiuwenSwarm holds its own model conversation and context; editing or rolling back the API's visible history does not rewrite that conversation. Model calls pass through the adapter and API model gateway. Check the active public front door with authenticated `GET /agent/info` in JiuwenSwarm mode.

## Hyperbot text pilot

Run the source stack with `./scripts/start-stack.sh --mode local --hyperbot`, or set `SCIENCE_AGENT_EXECUTOR=hyperbot` when starting the API directly. Both connect to a separately installed Hyperbot headless service. ScienceDiscovery serves the public API. Authenticated `GET /api/health` reports the selected `agentExecutor`. The adapter sends the prompt, run contract, and model-call budget. It maps model usage and the final reply to ScienceDiscovery run events, and reopens the execution stream at the last cursor after a disconnect. Fixed model routes can include the latest eight text turns in the submission.

Use a Hyperbot archive containing PR #78. Provision a dedicated application with the `bots` scope, service principal, and Bot. Hyperbot's bundled trusted-host example can provision these identities. Run the ScienceDiscovery profile against the same Hyperbot database.

1. In the Hyperbot environment, set `HYPERBOT_HOME` to the archive path and `HYPERBOT_PROFILE` to the absolute path of this checkout's `config/hyperbot/profile.json`. Set `SCIENCE_HYPERBOT_BINDING_FILE` to the JSON file containing `appId`, `userId`, and `botId`. Configure the Hyperbot API token and Worker model as described in its installation guide.
2. Set `SCIENCE_HYPERBOT_MODEL_URL` and `SCIENCE_HYPERBOT_MODEL_KEY` in the Hyperbot environment for an OpenAI Chat Completions endpoint. Set `SCIENCE_HYPERBOT_MODEL_ROUTE_VERSION=1`. Set `SCIENCE_AGENT_HYPERBOT_MODEL_ROUTE=science-text` and the same `SCIENCE_AGENT_HYPERBOT_MODEL` in both environments.
3. Start Hyperbot with `headless serve`. Set `SCIENCE_AGENT_HYPERBOT_URL` and `SCIENCE_AGENT_HYPERBOT_TOKEN` in the ScienceDiscovery environment, using the application token. Start the source stack with `SCIENCE_AGENT_EXECUTOR=hyperbot` and select the configured model in ScienceDiscovery.

ScienceDiscovery remains the authority for Sessions, branches, message history, approvals, Runner, research workflows, and artifacts. The adapter maps a product run, context revision, and authorized history to a Hyperbot execution. Hyperbot stores execution runs and context snapshots; it does not take over the product Session. The adapter no longer silently truncates history to eight turns. A host execution accepts up to 256 turns and 2 MiB per submission; requests beyond those limits are rejected explicitly.

With a Hyperbot build that supports execution-scoped model routes, set `SCIENCE_HYPERBOT_MODEL_GATEWAY_URL` on Hyperbot to the ScienceDiscovery API's `/internal/hyperbot-model` URL and set a distinct `SCIENCE_AGENT_HYPERBOT_GATEWAY_TOKEN` on both services. Main model calls, Agent Core context compaction, and memory extraction must use this run's ScienceDiscovery gateway and its selected model and credentials. OpenAI Chat Completions, OpenAI Responses, and Anthropic Messages are supported for text. The Session trajectory records the inputs, outputs, and usage of main and child model calls.

The current headless profile enables Hyperbot `local-tools`, Bot Memory, and context history. It disables only `bot-handoff` and `run-steering`, whose handoff and control semantics are not yet mapped to ScienceDiscovery product capabilities. Hyperbot Bot Memory provides native preference recall and capture; ScienceMemory Graph remains owned by ScienceDiscovery for research entities, evidence, and provenance. This deployment binds one ScienceDiscovery identity to a dedicated Hyperbot Bot; it does not support multiple product users sharing that Bot.

The production profile loads Hyperbot's `@hyperbot/web-search` plugin. Configure `HYPERBOT_WEB_SEARCH_API_KEY` (or `DEEPSEEK_API_KEY`) and optional `HYPERBOT_WEB_SEARCH_URL`, and enable `web_search` for the Bot. The Hyperbot plugin/provider executes native web search; run-scoped ScienceDiscovery tools still execute through its existing registry, with product approvals and permissions unchanged. Include `@hyperbot/web-search` in the deployed Hyperbot server package.

With a build that supports host-submitted catalogs, set the same `SCIENCE_AGENT_HYPERBOT_TOOL_CATALOG=science-tools` and `SCIENCE_AGENT_HYPERBOT_TOOL_CATALOG_VERSION=1` on both services. ScienceDiscovery submits a run-scoped catalog and uses its existing tool registry for execution and product approvals. Image input remains pending. JiuwenSwarm remains the default; these pilot capabilities do not mean the 18-item migration has passed full acceptance.

Hyperbot keeps tool results paginated by default. Set `SCIENCE_AGENT_HYPERBOT_EXPAND_TOOL_RESULTS=1` on the API to restore verified first pages to the bounded host result on task requests, up to 50 KiB in total per request.

ScienceDiscovery can reconnect across a Hyperbot outage during an approval and deliver the existing tool result. After a ScienceDiscovery API restart, recovery marks the product run interrupted and cancels its orphaned execution when Hyperbot becomes reachable. A follow-up run can use the conversation context saved by ScienceDiscovery.

With the tool catalog enabled, the conversation can show a configuration card to enable an installed MCP connector during a task. The original task waits for the decision. After approval, an independent execution permission still governs the connector call. Dismissing the card lets the task continue with the available connectors. Stopping the task cancels the pending decision. After building the API, run `node test/api/jiuwen-configuration-on-demand.mjs --isolated-hyperbot` to verify these paths locally with the Agent Core Worker.

Point `SCIENCE_E2E_HYPERBOT_HOME` to the unpacked build and set `SCIENCE_E2E_HYPERBOT_PYTHON` for an existing Worker environment. Run `node --import tsx test/api/model-protocol-journey.mjs --hyperbot` for model protocols. After building the API and Runner, run `node test/api/direct-execution-journey.mjs --hyperbot` for tool callbacks and Runner approvals. Add `--hyperbot-recovery` to test transport loss, cancellation, and process restarts. Remote Runner scenarios require Linux. Use `--local-only` on macOS to validate the local path. Add `--ready` to test with a working sandbox, using bubblewrap on Linux or Seatbelt on macOS.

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
