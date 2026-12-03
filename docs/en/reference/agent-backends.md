# Agent backends

ScienceDiscovery's launchers use **JiuwenSwarm by default** in local source, Docker, and packaged deployments. The older native Node loop remains available with `--no-jiuwenswarm` (or `SCIENCE_AGENT_EXECUTOR=native`). Install JiuwenSwarm before the first source start with `scripts/jiuwenswarm.sh setup`; the Docker image and packaged launcher provide their own runtime. A direct API process without the launcher still selects native when `SCIENCE_AGENT_EXECUTOR` is unset.

| Startup | Agent executor | Public `:4310` | API |
| --- | --- | --- | --- |
| `./scripts/start-stack.sh --mode local` | JiuwenSwarm | adapter | `:4410` |
| `./scripts/start-stack.sh --mode docker` | JiuwenSwarm | adapter | `:4410` |
| `./scripts/start-stack.sh --mode local --no-jiuwenswarm` | native | API | `:4310` |

The adapter bridges runs to JiuwenSwarm and proxies remaining HTTP routes to the API. The API still owns Projects, Sessions, permissions, workspace tools, Runner execution, Artifacts, provenance, and run events. JiuwenSwarm holds its own model conversation and context; editing or rolling back the API's visible history does not rewrite that conversation. Model calls pass through the adapter and API model gateway. Check the active public front door with authenticated `GET /agent/info` in JiuwenSwarm mode.

## JiuwenSwarm behavior and switches

These switches apply only when `SCIENCE_AGENT_EXECUTOR=jiuwenswarm`. Set them before starting the stack.

| Variable | Default | Effect |
| --- | --- | --- |
| `SCIENCE_AGENT_JIUWENSWARM_PROMPT` | `replace` | Uses the product prompt, explicit native-tool rules and globally enabled SDK skill catalog. `prepend` retains the full SDK prompt for compatibility. |
| `SCIENCE_AGENT_JIUWENSWARM_TOOLS` | `jiuwenswarm` | Its Web, memory, Skill, and other available tools supplement product tools; `ours` lists product tools instead. Host acting Swarm tools (`bash`, direct file writes/reads, `glob`, `grep`, `read_pdf`) are blocked; use product workspace tools such as `run_shell`. |
| `SCIENCE_AGENT_JIUWENSWARM_PLANNING` | `todo` | JiuwenSwarm todo tools provide the plan when planning is enabled; `update_plan` selects the product tool. |
| `SCIENCE_AGENT_JIUWENSWARM_SUBAGENTS` | `task` | Platform `task` dispatches an independent child run, also executed by JiuwenSwarm, with product sandbox, permissions, handoff and audit. `jiuwenswarm` opts into native `subagent_spawn`/`subagent_wait`. |
| `SCIENCE_AGENT_JIUWENSWARM_SKILLS` | `jiuwenswarm` | With the default prompt and tools, globally enabled Skills are available through `skill_tool`; `ours` retains product Skill loading. `read_skill` and `read_skill_resource` are fallback paths when JiuwenSwarm loading fails. |

With the default JiuwenSwarm Skill mechanism, its saved global switches are authoritative: a run never changes them, and a failed switch-state read stops a skill-enabled run. ScienceDiscovery bundled Skills default to enabled. A task imports its selected enabled bundled packages during startup, before the first model turn, unless already disabled globally; imports are not deferred until a skill is loaded. Desktop (`SCIENCE_AGENT_SKILL_SELECTION=desktop`) imports managed catalog packages on first explicit enable; selected Skills in non-Desktop deployments and recalled Skill Library packages retain first-run import. An existing global disable always wins, including for Library packages. These switches do not govern the `ours` Skill/tool modes. Native mode keeps catalog browsing and creation without JiuwenSwarm switches.

With default JiuwenSwarm tools, product `web_search`/`web_fetch` are replaced in the model's tool list by JiuwenSwarm `free_search` or `paid_search` and `fetch_webpage`. Product tools without a JiuwenSwarm counterpart remain available. Native Swarm subagents have a different boundary: they do not receive the platform task workspace, product tools, approval flow, handoff, provenance, or task cards. Use `task` for those features.

Some implementation pages describe only the **native executor**, including [Agent backend](../developer-docs/agent-backend.md), its context compaction, repeated-tool-call thresholds, and native deferred-tool visibility. Their statements do not automatically apply to JiuwenSwarm. See [runtime architecture](../developer-docs/architecture.md), [subagent orchestration](../developer-docs/subagent-orchestration.md), and the [historical migration record](jiuwenswarm-migration-status.md) for more detail.

Skills enabled in user settings are available in ordinary JiuwenSwarm sessions, including SDK-native skills. Desktop has no project/session skill selector; ordinary sessions inherit the globally enabled catalog. Legacy explicit backend selections and specific Specialist restrictions retain their existing semantics; no stored settings are migrated or overridden. Skills are loaded directly through `skill_tool`, with `read_skill` as a fallback. Global SDK browsing tools (`skill_index` and `search_skill`) are hidden to avoid exposing unscoped catalogs. Starting a run does not change global skill switches. Explicit `prepend` retains the SDK prompt and its global catalog for compatibility.

JiuwenSwarm runs register the complete permitted execution catalog once, but the model gateway sends only currently visible tool schemas. `tool_search` reveals deferred tools and their capability-specific rules on subsequent turns. Identity, task constraints, approval boundaries and untrusted-content rules remain in the base prompt. Citation, environment, delegation and network-consent procedures follow their tools; discovery does not grant execution permission. Tool descriptions omit repeated workflow instructions, and native todo and UI goal descriptions are compacted, including repeated parameter descriptions, without changing schema structure or validation constraints. Runner recovery, direct execution, timer and file-transfer rules follow their respective tools; execution and approval safeguards remain available before use.

Skill disclosure follows three stages: names and descriptions in the initial catalog, instructions through the existing loaders when selected, and referenced resources as needed. There is no separate skill-search tool. Descriptions retain their complete purpose and trigger conditions instead of taking only the first sentence. The catalog has a 12,000-Unicode-character budget for descriptions, not a token budget. On overflow it keeps shorter complete descriptions first and omits the others; every allowed skill's name and loading metadata remain available. This budget limits disclosure, not which enabled skills a user can use.

The catalog omits `name` when it equals `id` and omits the default `skill_tool` loader. An `id` is retained whenever `read_skill` fallback is available; SDK-only entries without an ID have no such fallback. Empty catalogs add no skill section. Disabled skills and skills outside an explicit backend selection or a specific Specialist remain absent. Import failures retain a `read_skill` fallback entry. Skill instructions and resources are never loaded merely by listing the skill. General questions do not by themselves request team orchestration, iterative evolution or skill creation; those workflows require the corresponding user request.
