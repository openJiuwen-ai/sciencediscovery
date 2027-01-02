# Agent backends

Hyperbot is the default Agent backend for local source and new desktop and binary packages. Local source mode connects to a configured Hyperbot Headless deployment. The Docker image starts its bundled Hyperbot runtime by default. For local JiuwenSwarm, run `scripts/jiuwenswarm.sh setup` once and pass `--jiuwenswarm`. Use `--no-jiuwenswarm` or `SCIENCE_AGENT_EXECUTOR=native` to select the Node loop. A direct API process without a launcher still selects native when `SCIENCE_AGENT_EXECUTOR` is unset.

| Startup | Agent executor | Public `:4310` | API |
| --- | --- | --- | --- |
| `./scripts/start-stack.sh --mode local` | Hyperbot | API | `:4310` |
| `./scripts/start-stack.sh --mode local --jiuwenswarm` | JiuwenSwarm | adapter | `:4410` |
| `docker compose up` | Hyperbot | API | `:4310` |
| `./scripts/start-stack.sh --mode local --no-jiuwenswarm` | native | API | `:4310` |

The adapter bridges runs to JiuwenSwarm and proxies remaining HTTP routes to the API. The API still owns Projects, Sessions, permissions, workspace tools, Runner execution, Artifacts, provenance, and run events. JiuwenSwarm holds its own model conversation and context; editing or rolling back the API's visible history does not rewrite that conversation. Model calls pass through the adapter and API model gateway. Check the active public front door with authenticated `GET /agent/info` in JiuwenSwarm mode.

## Use the Hyperbot backend

### Windows x64, macOS ARM64, and Linux packages

Install the Windows installer (`ScienceDiscovery-<version>-win-x64-setup.exe`), the macOS DMG (`ScienceDiscovery-<version>-mac-arm64.dmg`), or the Linux `ScienceDiscovery-<version>-linux-{x86_64|aarch64}` binary, then start ScienceDiscovery (`serve` on Linux). The official 0.4.x Windows, macOS, and Linux packages use Hyperbot by default. It starts the bundled Hyperbot headless service and Python Worker automatically. On first launch, it provisions a dedicated Bot and stores its binding under `hyperbot/` in the selected data directory. Later launches reuse that state. Quitting ScienceDiscovery (or Ctrl-C on Linux `serve`) stops the services it started. Configure your model in **Settings → Models**.

### Docker Compose

Run `docker compose up` from the repository root and open <http://127.0.0.1:4310>. The container starts Hyperbot Headless and the Python Worker automatically and stores the Bot and its credentials in the mounted data directory. Configure a model in the model registry before starting a conversation. Use `docker compose up --build` to update an existing image. To use JiuwenSwarm, set `SCIENCE_AGENT_EXECUTOR=jiuwenswarm` in `.env` and recreate the container.

Settings has no Hyperbot connection page. To use an external Hyperbot instead, give the service a complete connection in `./data/hyperbot/connection.json` or set the corresponding `SCIENCE_AGENT_HYPERBOT_*` environment variables in a Compose override.

### Source builds

Source deployments connect to a separately installed Hyperbot headless service unless you already point them at a packaged Hyperbot home. ScienceDiscovery owns sessions, approvals, Runner, research workflows, and artifacts. Hyperbot runs the model and tool loop.

### 1. Install and provision Hyperbot

Use a headless build that supports execution-scoped model routes, host-submitted tool catalogs, native web reading, hosted context windows, Bot memory, and Agent Core Skills. Build [Hyperbot commit `1f13db3`](https://github.com/ThinkFlowLab/hyperbot/tree/1f13db33df26698a9f89b94243f83f71c2d2a54d). The deployment must include `@hyperbot/web-search` and `@hyperbot/skills` (ScienceDiscovery's macOS Hyperbot bundle adds the Skills package to the server deploy). Follow the [headless installation guide](https://github.com/ThinkFlowLab/hyperbot/blob/1f13db33df26698a9f89b94243f83f71c2d2a54d/docs/operations.md#installed-headless-server) to set up Node 24, Python 3.12, Worker dependencies, `HYPERBOT_HOME`, an administrator token, the database path, and the default model.

Start Hyperbot with `HYPERBOT_PROFILE=minimal` for initial provisioning. Follow the [trusted-host provisioning example](https://github.com/ThinkFlowLab/hyperbot/tree/1f13db33df26698a9f89b94243f83f71c2d2a54d/examples/trusted-host) to create the application, service principal, and Bot. The example writes a `binding.json` containing `appId`, `userId`, and `botId`, plus a `token` file with the application credential. Enable `web_search`, `fetch_webpage`, `propose_bot_memory`, and `revise_bot_memory` on that Bot (ScienceDiscovery's desktop provisioner does this and also turns on memory capture). `search_bot_memory` is a scoped Bot-memory tool and does not need a Bot tool grant. Stop the provisioning instance and restart it against the same database with ScienceDiscovery's `config/hyperbot/profile.json` (`base: personal` so private specialists stay available; schedules/webhooks/desktop/app-connections and handoff/steering stay off). That profile keeps `bot-memory` and `local-tools` on, contributes Skills through `@hyperbot/skills`, and enables Hyperbot native `spawn_agent` / `wait_agent` specialists.

#### Hyperbot native memory and Skills vs product tools

- **Artifacts.** Use Hyperbot's `read_artifact` for native task attachment IDs from tools such as `download_public_file`. Use `read_project_artifact` for versioned ScienceDiscovery Project artifacts when running with the Hyperbot backend.

- **Memory.** Hyperbot Bot memory (`propose_bot_memory` / `revise_bot_memory` / `search_bot_memory`, automatic capture/recall) is the memory path on the Hyperbot backend. Writes that use the propose/revise tools still require Hyperbot owner approval. Bundled ScienceDiscovery provisions a human owner credential (`SCIENCE_AGENT_HYPERBOT_OWNER_TOKEN`) and surfaces those approvals as permission cards; headless CI without that token should prefer `remember:` commands, capture, or pre-seeded notes.
- **Skills.** The profile contributes bundled ScienceDiscovery Skills as Hyperbot `skillSources` via `nativeSkillsPlugin`. Platform `skillCatalogPlugin` then exposes `read_skill` (and `search_skills` when the catalog is large) with on-demand loading. Oversized Skill bodies are split into `references/part-NN.md` resources. The Hyperbot host catalog **drops** ScienceDiscovery's `read_skill` / `read_skill_resource` so the names do not collide with the native tool (a duplicate would crash the run). Non-Hyperbot executors keep the product Skill tools unchanged. The **Skills** page in the left rail lists the skills Hyperbot can load — the bundled skills root (`skills/`) and the managed packages users create or import into the catalog — and switches them through the shared state file at `<dataDir>/hyperbot/skills-state.json`; the extension filters its skill source on every catalog lookup, so switches and package changes apply without restarting Hyperbot. Managed packages are staged by revision from the catalog index under `<dataDir>/skills` and obey the same size and resource limits as bundled skills; a package that breaks Hyperbot's catalog rules (for example a missing description or frontmatter over 2048 bytes) stays stored but is not loaded and has no switch on the Skills page. For a separately launched Hyperbot service, point `SCIENCE_AGENT_HYPERBOT_SKILLS_STATE` on the Hyperbot side at the same file the API uses and `SCIENCE_AGENT_HYPERBOT_MANAGED_SKILLS_ROOT` at the API's skill catalog directory (bundled launches and `start-stack` set both automatically). Hyperbot and the API must be able to reach the same state file and skill directory (same host or a shared mount); when Hyperbot runs on another machine without shared files, switches and newly created managed packages do not take effect.
- **Specialists.** Upstream Hyperbot `#95` private specialists (`spawn_agent`, `fork_agent`, `list_agents`, `wait_agent`, `send_message`, `interrupt_agent`) require the `subagents` feature. The product profile uses `personal` (not `minimal`, which disables specialists) and leaves `subagents` enabled. ScienceDiscovery still owns research delegation through its `task` tool; the native specialist tools are available inside Hyperbot private runs for research/review style work.

### 2. Configure both services

This example uses one host with Hyperbot on port `8701` and the ScienceDiscovery API on port `4310`. Set the variables in each service's environment. Generate a shared gateway token with `openssl rand -hex 32`. Use a separate value for each of the gateway token, application token, and Hyperbot administrator token.

| Variable | Service | Example value |
| --- | --- | --- |
| `HYPERBOT_PROFILE` | Hyperbot | Absolute path to ScienceDiscovery's `config/hyperbot/profile.json` |
| `SCIENCE_HYPERBOT_BINDING_FILE` | Hyperbot | Absolute path to the provisioned `binding.json` |
| `SCIENCE_HYPERBOT_MODEL_GATEWAY_URL` | Hyperbot | `http://127.0.0.1:4310/internal/hyperbot-model` |
| `SCIENCE_HYPERBOT_MODEL_ROUTE_VERSION` | Hyperbot | `1` |
| `SCIENCE_AGENT_HYPERBOT_SKILLS_STATE` | Hyperbot and ScienceDiscovery | Absolute path to the shared skill switch state file, for example `<dataDir>/hyperbot/skills-state.json` (set automatically by bundled launches and `start-stack`) |
| `SCIENCE_AGENT_HYPERBOT_MANAGED_SKILLS_ROOT` | Hyperbot | Absolute path to the managed skill packages directory, for example `<dataDir>/skills` (set automatically by bundled launches and `start-stack`) |
| `SCIENCE_AGENT_HYPERBOT_URL` | ScienceDiscovery | `http://127.0.0.1:8701`. Remote URLs must use HTTPS. |
| `SCIENCE_AGENT_HYPERBOT_TOKEN` | ScienceDiscovery | Provisioned application token |
| `SCIENCE_AGENT_HYPERBOT_BOT_ID` | ScienceDiscovery | `botId` from the binding file, used to check the Bot's native tool grants |
| `SCIENCE_AGENT_HYPERBOT_MODEL_ROUTE` | Both | `science-gateway` |
| `SCIENCE_AGENT_HYPERBOT_GATEWAY_TOKEN` | Both | Same dedicated gateway token |
| `SCIENCE_AGENT_HYPERBOT_TOOL_CATALOG` | Both | `science-tools`, for SD workspace tools, Skill reads, delegation, and MCP |
| `SCIENCE_AGENT_HYPERBOT_TOOL_CATALOG_VERSION` | Both | `1` |

### 2a. Save the connection from the product (optional)

When the Hyperbot connection is incomplete, the app opens a first-run connection guide showing the missing fields. Complete and save the form there, or ask your administrator to configure the environment variables or `<dataDir>/hyperbot/connection.json`. Saving from the guide writes `<dataDir>/hyperbot/connection.json` (mode `0600`) and the next message picks it up without restarting the stack. The authenticated `PUT /api/hyperbot/connection` API also updates the saved connection. `GET /api/hyperbot/connection` returns the state without the token; an authenticated `GET /api/health` carries `hyperbotConfigured` and `hyperbotMissing` on the Hyperbot backend.

Resolution order is: non-empty environment variable, then the data-directory file, then a read-only `<install>/config/hyperbot/connection.json` preset. An environment variable therefore still wins for a deployment that manages its own configuration. A malformed file is reported as a readable configuration error rather than stopping the API. On Windows and Linux, a packaged build whose bundled Hyperbot service cannot start now opens this connection guide instead of exiting the whole stack; an unconfigured build cannot send messages but remains usable for settings and the API.

### 3. Start and verify

Start each service in its configured terminal. See [Deployment](../getting-started/deployment.md) for the general source build and first-run prerequisites.

```bash
# In the Hyperbot terminal
node "$HYPERBOT_HOME/server/dist/headless.js" serve

# In the ScienceDiscovery terminal, at the checkout root
./scripts/start-stack.sh --mode local --hyperbot
```

Sign in using the terminal instructions, configure a model in **Settings → Models**, and run a test conversation. An authenticated `GET /api/health` should report `"agentExecutor":"hyperbot"`. For a web smoke test, grant the native web tools and enable a free engine or save a DeepSeek search key under **Settings → Web search**. With the gateway enabled, the selected model also handles Hyperbot's context compaction. Hyperbot counts prior SD turns, the active task, and its tool results in the same model window. It compacts older context as needed while SD retains the full conversation transcript.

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

Builds using the Hyperbot executor ship Hyperbot Headless, Node.js, the Python Worker, and its dependencies inside the package; the official 0.4.x Windows x64 installers, macOS ARM64 DMGs, and Linux packages use Hyperbot by default. `serve` on Linux starts that runtime the same way the desktop installers do. Build each Linux architecture on a native runner (`--arch x86_64` or `--arch aarch64`); cross-arch Hyperbot bundling is not supported because the bundler must execute the target Node. Use `SD_PACKAGE_BACKEND=jiuwenswarm` or the GitHub Actions input `package-backend: jiuwenswarm` to build a JiuwenSwarm package that does not embed Hyperbot.

To inspect a Linux release payload: `./ScienceDiscovery-<version>-linux-aarch64 extract --to ./sd-payload` (a local `--backend hyperbot` build carries `-hyperbot` in its name; use the actual file name) and look under `hyperbot/` (runtime) and `app/config/hyperbot/` (profile). Optional: `node application/scripts/verify-packaged-hyperbot.mjs ./sd-payload`. Operators who still want an external Hyperbot can set `SCIENCE_AGENT_HYPERBOT_URL` (and related vars) to skip the bundled service.

### Other configuration and tests

For a fixed OpenAI Chat Completions route, replace the gateway URL and token above with `SCIENCE_HYPERBOT_MODEL_URL` and `SCIENCE_HYPERBOT_MODEL_KEY` on Hyperbot. Set the same `SCIENCE_AGENT_HYPERBOT_MODEL` on both services. Configure `HYPERBOT_WEB_SEARCH_API_KEY` or `DEEPSEEK_API_KEY` on Hyperbot for web search with this route.

Set `SCIENCE_E2E_HYPERBOT_HOME` to the headless deployment and, if using an existing Worker environment, set `SCIENCE_E2E_HYPERBOT_PYTHON`. After building SD, run `node --import tsx test/api/model-protocol-journey.mjs --hyperbot` and `node test/api/direct-execution-journey.mjs --hyperbot`. Use `--local-only` for the local tool and recovery paths on macOS. Remote Runner scenarios require Linux.

## JiuwenSwarm behavior and switches

These switches apply only when `SCIENCE_AGENT_EXECUTOR=jiuwenswarm`. Set them before starting the stack.

| Variable | Default | Effect |
| --- | --- | --- |
| `SCIENCE_AGENT_JIUWENSWARM_PROMPT` | `replace` | Uses the product prompt, explicit native-tool rules and globally enabled SDK skill catalog. `prepend` retains the full SDK prompt for compatibility. |
| `SCIENCE_AGENT_JIUWENSWARM_TOOLS` | `jiuwenswarm` | Its Web, memory, Skill, and other available tools supplement product tools; `ours` lists product tools instead. Host acting Swarm tools (`bash`, direct file writes/reads, `glob`, `grep`, `read_pdf`) are blocked; use product workspace tools such as `run_shell`. |
| `SCIENCE_AGENT_JIUWENSWARM_WEB_TOOLS` | `ours` | `ours` keeps the product `web_search`/`web_fetch` and hides JiuwenSwarm's, so the product Web settings, cache and audit apply. `jiuwenswarm` restores its own `free_search`/`paid_search` and `fetch_webpage`. Approvals remain JiuwenSwarm's engine: Web access still follows the Session's connector selection, not a per-host card. |
| `SCIENCE_AGENT_JIUWENSWARM_PLANNING` | `todo` | JiuwenSwarm todo tools provide the plan when planning is enabled; `update_plan` selects the product tool. |
| `SCIENCE_AGENT_JIUWENSWARM_SUBAGENTS` | `task` | Platform `task` dispatches an independent child run, also executed by JiuwenSwarm, with product sandbox, permissions, handoff and audit. `jiuwenswarm` opts into native `subagent_spawn`/`subagent_wait`. |
| `SCIENCE_AGENT_JIUWENSWARM_SKILLS` | `jiuwenswarm` | With the default prompt and tools, globally enabled Skills are available through `skill_tool`; `ours` retains product Skill loading. `read_skill` and `read_skill_resource` are fallback paths when JiuwenSwarm loading fails. |

With JiuwenSwarm's default Skill mechanism, its saved global switches are authoritative: a run never changes them, and a failed switch-state read stops a skill-enabled run. ScienceDiscovery bundled Skills default to enabled. A task imports its selected enabled bundled packages during startup, before the first model turn, unless already disabled globally; imports are not deferred until a skill is loaded. Desktop (`SCIENCE_AGENT_SKILL_SELECTION=desktop`) imports managed catalog packages on first explicit enable; selected Skills in non-Desktop deployments and recalled Skill Library packages retain first-run import. An existing global disable always wins, including for Library packages. These switches do not govern the `ours` Skill/tool modes. Native mode keeps catalog browsing and creation without JiuwenSwarm switches.

With JiuwenSwarm's default tools, the product `web_search`/`web_fetch` stay in the model's tool list and JiuwenSwarm's `free_search`, `paid_search` and `fetch_webpage` are hidden, so the product Web settings take effect under JiuwenSwarm too. `SCIENCE_AGENT_JIUWENSWARM_WEB_TOOLS=jiuwenswarm` restores JiuwenSwarm's Web tools instead. Product tools without a JiuwenSwarm counterpart remain available. Native Swarm subagents have a different boundary: they do not receive the platform task workspace, product tools, approval flow, handoff, provenance, or task cards. Use `task` for those features.

Some implementation pages describe only the **native executor**, including [Agent backend](../developer-docs/agent-backend.md), its context compaction, repeated-tool-call thresholds, and native deferred-tool visibility. Their statements do not automatically apply to JiuwenSwarm or Hyperbot. See [runtime architecture](../developer-docs/architecture.md), [subagent orchestration](../developer-docs/subagent-orchestration.md), and the [historical migration record](jiuwenswarm-migration-status.md) for more detail.

Skills enabled in user settings are available in ordinary JiuwenSwarm sessions, including SDK-native skills. Desktop has no project/session skill selector; ordinary sessions inherit the globally enabled catalog. Legacy explicit backend selections and specific Specialist restrictions retain their existing semantics; no stored settings are migrated or overridden. Skills are loaded directly through `skill_tool`, with `read_skill` as a fallback. Global SDK browsing tools (`skill_index` and `search_skill`) are hidden to avoid exposing unscoped catalogs. Starting a run does not change global skill switches. Explicit `prepend` retains the SDK prompt and its global catalog for compatibility. On the Hyperbot backend, the **Skills** page in the left rail lists and switches the skills Hyperbot can load — the bundled root and managed packages — through the shared state file, applying without a restart; managed packages are staged by revision, and a package that breaks Hyperbot's catalog rules stays stored but is not loaded.

JiuwenSwarm runs register the complete permitted execution catalog once, but the model gateway sends only currently visible tool schemas. `tool_search` reveals deferred tools and their capability-specific rules on subsequent turns. Identity, task constraints, approval boundaries and untrusted-content rules remain in the base prompt. Citation, environment, delegation and network-consent procedures follow their tools; discovery does not grant execution permission. Tool descriptions omit repeated workflow instructions, and native todo and UI goal descriptions are compacted, including repeated parameter descriptions, without changing schema structure or validation constraints. Runner recovery, direct execution, timer and file-transfer rules follow their respective tools; execution and approval safeguards remain available before use.

Skill disclosure follows three stages: names and descriptions in the initial catalog, instructions through the existing loaders when selected, and referenced resources as needed. There is no separate skill-search tool. ScienceDiscovery and user skills use their complete source `description` after whitespace normalization. Product descriptions are kept concise in each skill's `SKILL.md`, preserving purpose, triggers and consequential boundaries; no separate product summary map is maintained. Updating a product description therefore updates its catalog text without a second edit. Nothing is shortened by prefix or character count, and no description is dropped for size. The loaded `SKILL.md` remains authoritative.

Selected SDK builtins retain reviewed semantic summaries because their source descriptions are maintained outside the product. `SDK_BUILTIN_SUMMARIES` in `services/api/src/agent-run/jiuwenswarm-skill-catalog.ts` covers 15 of the 33 packages reviewed in `workswarm0.2.6-ef7e6eb05aae722d6e3e` (`resources/agent/workspace/skills/`): `advanced-daily-report`, `agent-creator`, `baoyu-image-gen`, `doc-update`, `docx-pro`, `dynamic-memory-cli`, `harmonyos-dev-suite`, `project-maintainer`, `rsi-program-dataset-creator`, `skill-creator`, `skill-creator-normal`, `skill-gen-4-enterprise-doc`, `skvm-jit`, `swarmskill-creator` and `xlsx`. These were either very long or too terse for reliable routing. Default-disabled skills are included so that enabling them later retains the reviewed routing information. The other reviewed packages, unknown skills and new SDK skills keep their complete source descriptions.

Each SDK builtin summary stores the SHA-256 of the complete reviewed frontmatter description after whitespace normalization. Only SDK-native entries with builtin source identity and no ScienceDiscovery id are eligible. The installed description must match that digest exactly: keeping the opening wording while changing a trigger or restriction falls back to the new full description, as does a replaced package. A same-named imported or user package keeps its own description. To re-review after an SDK upgrade, normalize the package's frontmatter description and replace both the digest and the summary; summaries do not claim coverage of future builtins.

The catalog omits `name` when it equals `id` and omits the default `skill_tool` loader. An `id` is retained whenever `read_skill` fallback is available; SDK-only entries without an ID have no such fallback. Empty catalogs add no skill section. Disabled skills and skills outside an explicit backend selection or a specific Specialist remain absent. Import failures retain a `read_skill` fallback entry. Skill instructions and resources are never loaded merely by listing the skill. General questions do not by themselves request team orchestration, iterative evolution or skill creation; those workflows require the corresponding user request.

## Tool ownership and discovery decision

### JiuwenSwarm

| Capability | JiuwenSwarm default owner | Rationale and alternative |
| --- | --- | --- |
| Web | `free_search` / `paid_search`, `fetch_webpage` | Reuse SDK retrieval; native or `TOOLS=ours` uses product `web_search` / `web_fetch`. Disabling session Web access removes both. |
| Planning | SDK todo | One plan state; native or `PLANNING=update_plan` uses product `update_plan`. |
| Delegation | Platform `task` | Preserve workspace, approvals, handoff and audit; `SUBAGENTS=jiuwenswarm` explicitly opts into SDK child lifecycles. |
| Visibility | Product model gateway `tool_search` | Register the permitted execution catalog once; expose schemas as discovered. Native uses the product registry's progressive discovery. |
| Blocked SDK host tools | `bash`, `read_file`, `write_file`, `edit_file`, `glob`, `list_files`, `grep`, `read_pdf` | Prevent host access outside product workspace/sandbox policy. Product handlers still own product `read_file` / `list_files`. |

Abbreviated variables have the `SCIENCE_AGENT_JIUWENSWARM_` prefix. Discovery grants no permission: promoted tools retain existing scope, approval, execution and audit paths.

### Hyperbot

The Hyperbot backend has none of the environment switches above; the Bot's grants decide ownership.

| Capability | Hyperbot default owner | Rationale and alternative |
| --- | --- | --- |
| Web | Hyperbot native `web_search`, `fetch_webpage` (when the Bot is granted them) | Reuse the executor's web search and page reader. With session Web access enabled, each native grant replaces its product counterpart: native `web_search` replaces product `web_search`, native `fetch_webpage` replaces product `web_fetch`; a product tool without a matching grant is submitted. |
| Planning | Product `update_plan` | Keeps the run-scoped plan snapshot and `plan.updated` events. Hyperbot has no todo tool, so there is no alternative. |
| Delegation | Product `task` | Preserve workspace, approvals, handoff and audit. Hyperbot private runs also offer native `spawn_agent`, `fork_agent`, `wait_agent` and the other specialist tools; the profile leaves them enabled and the product has no switch to turn them off. |
| Visibility | Hyperbot's own `tool_search` | SD submits the complete permitted catalog and marks deferred tools; Hyperbot decides the first-turn set. SD's `tool_search` is not submitted. In gateway mode SD checks whether a model request was offered the tool. |
| Product tools dropped or renamed in the host catalog | `web_search`, `web_fetch` are not submitted only when the Bot has the matching native grant; `read_skill`, `read_skill_resource`, `tool_search` are never submitted; `read_artifact` is renamed `read_project_artifact` | A name that collides with a native tool breaks the run (Skill reading, web search), or the native tool owns the capability (tool discovery); `read_artifact` is left to Hyperbot's native task-attachment reader. The two web tools are dropped only with session Web access enabled and the matching native grant. Every other product tool is submitted under its own name. |

The Hyperbot path uses the executor's own `tool_search`: ScienceDiscovery submits the complete permitted catalog, Hyperbot decides which tools are visible on the first turn, and discovered tools are called by their original names. In gateway mode ScienceDiscovery runs only tools that a model request of this run was offered; rejecting a deferred tool that was never offered returns that tool's schema with the rejection, so the disclosure itself counts as the offer and the retry runs without a second `tool_search`. Each disclosure is recorded as its own `tool.schema_disclosed` run-stream event, and `model.input` reports `disclosedToolCount` alongside `visibleToolCount` and `deferredToolCount`, so the three counts partition the catalog without counting one tool twice. Disclosures are remembered per agent identity for the Session, so a later run of the same Session inherits them instead of paying the same rejection again; a reviewer has a different catalog, so its disclosures never reach the lead agent. That memory is in-process only: losing it after a restart costs one repeated rejection and nothing else. A fixed route bypasses the product model gateway, so the input cannot be checked and Hyperbot's own rail is trusted. The system prompt is fixed at submission, so the rules that belong to a deferred tool travel with that tool's description; the prompt carries only always-on rules and those of first-turn tools. A tool the prompt names explicitly stays eager: deferring `task` or `read_tool_output` while the prompt tells the model to call them only buys a rejection and a retry, which costs more than the schema bytes it saves. Hyperbot provides the deferred tool catalog. Use `list:all` to browse names and `select:<name>` to load a known schema. Mounted connectors and non-core built-in helpers follow the shared discovery policy and are requested through `tool_search`; a connector that is enabled but not authorized contributes deferred placeholders for its declared tools, so the model can find it, learn that it needs access, and ask for it: calling a placeholder returns that guidance and never executes. Hyperbot keeps the fixed prompt compact: detailed tool-scoped procedures travel with the deferred tool descriptions, the fixed prompt retains concise safety, permission, honesty and delegation/citation cues, and a CI ratchet pins fresh-session `systemPromptBytes`, `toolsSchemaBytes` and eager tool count so the prompt does not regrow. The compact `task` schema keeps specialist and workflow ids selectable while `list_specialists` loads the full catalog through `tool_search`; prompt-named citation tools stay on the compact report-writer prompt.

Keep SDK `progressive_tool_enabled: false`. The product gateway owns the single discovery/promotion state while SDK execution registration stays fixed. `scripts/jiuwenswarm.sh` deliberately resets the setting on setup/start, overriding manual instance edits. This integration choice does not imply missing SDK support. The cost is that SDK-to-gateway requests still carry the full bound schema catalog; only gateway-to-model requests are filtered. Enabling the SDK rail later requires a unified search mapping, source catalog and promotion state, with permission/audit verification, rather than two independent discovery mechanisms.

## Skill validation and fallback records

Retain Specialist and Skill as distinct carriers: dispatch, connectors and runtime configuration belong to the former; methodology and resources belong to the latter. `enabledSkillIds` references the skill catalog, which resolves the run's frozen version; no second Specialist-owned skill body is stored. `pnpm skills:check` validates bundled directories and Specialist mappings through the existing L1 `docs:check` chain. It reads source files directly and needs no workspace build.

Newly imported/edited packages validate frontmatter names against directories, nonblank descriptions up to 1024 characters, Markdown relative resource references and closed fences, plus UTF-8 and structure for Markdown/JSON/YAML. External URLs, anchors and explicit URL templates are not files; code examples are not parsed for links. Stored legacy revisions remain readable; edits must pass current validation. Bundled packages always receive strict validation.

Keep SDK `skill_tool` with `read_skill` / `read_skill_resource` fallback, and native frozen-package `read_file` with compatibility readers. Persisted `skill.fallback` events carry agent ID, skill ID, stage and reason: `available` means import failed or omitted a result; `used` means a compatibility reader succeeded, without inferring an SDK loader failure. Cancelled imports and failed/out-of-scope reads do not report successful fallback. Events contain no raw adapter error text.

## Model input measurements

Lead and platform child runs persist `model.input` events containing `agentId`, `metrics.requestId`, optional `responseId`, `toolsSchemaBytes`, `systemPromptBytes`, `deferredToolCount`, `selectedSkillCount` and `visibleToolCount`. Existing run-event read/export paths expose and replay these records; #1808 can reuse them without another store or public endpoint.

Counts measure compact JSON for the final visible `tools[]` and UTF-8 system prompt bytes before invoking the model client. They are neither characters, provider tokens nor a protocol-specific HTTP request size. Deferred counts include only currently permitted, hidden tools; skill counts use the allowed run catalog. Swarm gateway stream retries receive distinct request IDs; native measures at model-client invoke, not each internal transport retry. On the Hyperbot path the same measurement runs per gateway attempt, with the deferred set taken from the registry; a fixed route bypasses the gateway and records no input measurement. SDK compaction and session naming calls are excluded. Provider usage remains separate, and no hard budget is introduced.
