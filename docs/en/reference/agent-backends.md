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

Skill disclosure follows three stages: names and descriptions in the initial catalog, instructions through the existing loaders when selected, and referenced resources as needed. There is no separate skill-search tool. Reviewed semantic summaries replace descriptions that are too long or too terse for routing; packages whose original description already states purpose, triggers and consequential boundaries keep it unchanged. Nothing is shortened by prefix or character count, and no description is dropped for size. The adapter's source identity decides whether a builtin summary applies: an imported or user package that reuses a builtin name keeps its own description, and a builtin whose description no longer matches the reviewed text also keeps its full description. Unknown or new skills are never given a guessed summary, and the loaded `SKILL.md` remains authoritative.

The reviewed maps live in `services/api/src/agent-run/jiuwenswarm-skill-catalog.ts`:

- `WORKFLOW_SUMMARIES`, keyed by ScienceDiscovery skill id, covers `literature-searcher`, `evidence-extractor`, `code-engineer`, `report-writer`, `result-evaluator`, `science-research-team`, `idea-tree-team`, `evolve-design`, `skill-creator`, `antibody-design`, `creative-material-design`, `assessment-screening` and `insight-aggregator`.
- `SDK_BUILTIN_SUMMARIES`, keyed by JiuwenSwarm builtin name, uses a summary for 15 of the 33 packages reviewed in `workswarm0.2.6-ef7e6eb05aae722d6e3e` (`resources/agent/workspace/skills/`): `advanced-daily-report`, `agent-creator`, `baoyu-image-gen`, `doc-update`, `docx-pro`, `dynamic-memory-cli`, `harmonyos-dev-suite`, `project-maintainer`, `rsi-program-dataset-creator`, `skill-creator`, `skill-creator-normal`, `skill-gen-4-enterprise-doc`, `skvm-jit`, `swarmskill-creator` and `xlsx`. These were either very long or too terse for reliable routing. Default-disabled `advanced-daily-report` is included so that enabling it later does not reintroduce an under-specified description.
- The other 18 reviewed packages keep their original descriptions because those already state purpose, triggers and consequential prerequisites or exclusions more compactly than a summary would: `akg-agents`, `ascend-moe-optimizer-auto-trace`, `ascend-moe-optimizer-trace-analyzer`, `cross-channel-history-retrieval`, `deepep-to-cam-converter`, `delayed-restart-app`, `financial-document-parser`, `gitcode-api`, `huawei-cloud-maas-setup`, `llm-wiki`, `local-doc-ocr`, `openJiuwen-DeepSearch`, `pdf-extraction`, `plugin-creator`, `ppt-creation`, `pptx-generator`, `skill-omni-creation` and `skvm-general`. This is intentional, not missing coverage.
- Four bundled research capabilities also keep complete purpose descriptions: `citation-reviewer`, `computation-reviewer`, `life-science-evidence-brief` and `structure-pocket-inspection`. They are short, common and already precise enough for routing.

Each builtin summary stores the SHA-256 of the complete reviewed frontmatter description after whitespace normalization. The installed description must match that digest exactly: keeping the opening wording while changing a trigger or restriction still falls back to the new full description, as does a replaced package. Summaries are keyed by exact builtin name as well, so a same-named custom package is not mistaken for the builtin. To re-review after an SDK upgrade, normalize the package's frontmatter description and replace both the digest and the summary; summaries do not claim coverage of future builtins.

The catalog omits `name` when it equals `id` and omits the default `skill_tool` loader. An `id` is retained whenever `read_skill` fallback is available; SDK-only entries without an ID have no such fallback. Empty catalogs add no skill section. Disabled skills and skills outside an explicit backend selection or a specific Specialist remain absent. Import failures retain a `read_skill` fallback entry. Skill instructions and resources are never loaded merely by listing the skill. General questions do not by themselves request team orchestration, iterative evolution or skill creation; those workflows require the corresponding user request.

## Tool ownership and discovery decision

| Capability | JiuwenSwarm default owner | Rationale and alternative |
| --- | --- | --- |
| Web | `free_search` / `paid_search`, `fetch_webpage` | Reuse SDK retrieval; native or `TOOLS=ours` uses product `web_search` / `web_fetch`. Disabling session Web access removes both. |
| Planning | SDK todo | One plan state; native or `PLANNING=update_plan` uses product `update_plan`. |
| Delegation | Platform `task` | Preserve workspace, approvals, handoff and audit; `SUBAGENTS=jiuwenswarm` explicitly opts into SDK child lifecycles. |
| Visibility | Product model gateway `tool_search` | Register the permitted execution catalog once; expose schemas as discovered. Native uses the product registry's progressive discovery. |
| Blocked SDK host tools | `bash`, `read_file`, `write_file`, `edit_file`, `glob`, `list_files`, `grep`, `read_pdf` | Prevent host access outside product workspace/sandbox policy. Product handlers still own product `read_file` / `list_files`. |

Abbreviated variables have the `SCIENCE_AGENT_JIUWENSWARM_` prefix. Discovery grants no permission: promoted tools retain existing scope, approval, execution and audit paths.

Keep SDK `progressive_tool_enabled: false`. The product gateway owns the single discovery/promotion state while SDK execution registration stays fixed. `scripts/jiuwenswarm.sh` deliberately resets the setting on setup/start, overriding manual instance edits. This integration choice does not imply missing SDK support. The cost is that SDK-to-gateway requests still carry the full bound schema catalog; only gateway-to-model requests are filtered. Enabling the SDK rail later requires a unified search mapping, source catalog and promotion state, with permission/audit verification, rather than two independent discovery mechanisms.

## Skill validation and fallback records

Retain Specialist and Skill as distinct carriers: dispatch, connectors and runtime configuration belong to the former; methodology and resources belong to the latter. `enabledSkillIds` references the skill catalog, which resolves the run's frozen version; no second Specialist-owned skill body is stored. `pnpm skills:check` validates bundled directories and Specialist mappings through the existing L1 `docs:check` chain. It reads source files directly and needs no workspace build.

Newly imported/edited packages validate frontmatter names against directories, nonblank descriptions up to 1024 characters, Markdown relative resource references and closed fences, plus UTF-8 and structure for Markdown/JSON/YAML. External URLs, anchors and explicit URL templates are not files; code examples are not parsed for links. Stored legacy revisions remain readable; edits must pass current validation. Bundled packages always receive strict validation.

Keep SDK `skill_tool` with `read_skill` / `read_skill_resource` fallback, and native frozen-package `read_file` with compatibility readers. Persisted `skill.fallback` events carry agent ID, skill ID, stage and reason: `available` means import failed or omitted a result; `used` means a compatibility reader succeeded, without inferring an SDK loader failure. Cancelled imports and failed/out-of-scope reads do not report successful fallback. Events contain no raw adapter error text.

## Model input measurements

Lead and platform child runs persist `model.input` events containing `agentId`, `metrics.requestId`, optional `responseId`, `toolsSchemaBytes`, `systemPromptBytes`, `deferredToolCount`, `selectedSkillCount` and `visibleToolCount`. Existing run-event read/export paths expose and replay these records; #1808 can reuse them without another store or public endpoint.

Counts measure compact JSON for the final visible `tools[]` and UTF-8 system prompt bytes before invoking the model client. They are neither characters, provider tokens nor a protocol-specific HTTP request size. Deferred counts include only currently permitted, hidden tools; skill counts use the allowed run catalog. Swarm gateway stream retries receive distinct request IDs; native measures at model-client invoke, not each internal transport retry. SDK compaction and session naming calls are excluded. Provider usage remains separate, and no hard budget is introduced.
