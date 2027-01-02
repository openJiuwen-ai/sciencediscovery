# Built-in Tools Visible to the Model

This page lists tools visible inside the agent loop. `createWorkspaceTools` in `packages/workspace` builds them, while `packages/tools` owns registration and dispatch policy; implementations live in the Node control plane while the gateway receives only names, descriptions, and JSON Schema. Except for tools marked always available, Session configuration controls visibility, and `toolPolicy` can further restrict a subagent to a whitelist.

The tables describe **product-owned tools** and the native executor's visible names. The Hyperbot backend submits the same tables but drops or renames a few entries and adds Hyperbot's native tools; [Agent backends](agent-backends.md#use-the-hyperbot-backend) lists them. The same page covers the JiuwenSwarm backend's replacements and switches.

## Base tools (always available)

| Tool | Parameters | Behavior and boundary |
|---|---|---|
| `list_files` | none | Recursively lists workspace paths, sizes, and mtimes, root/shallow files first; skips symlinks; at most 500 |
| `read_file` | `path`; optional `offset`, `limit` | Reads one page of workspace text after escape validation: at most 2000 lines or 40 KiB, continued with `offset`. Binary files return media type and size only — never a body or base64 |
| `get_file_provenance` | `path` | Returns the backend-recorded file identity, current source, revision history, execution context, parent lineage, and linked Artifact versions. `origin: unknown` is explicit and must not be replaced with a model inference |
| `list_artifacts` | none | Lists user-visible Project Artifacts across Sessions, including origin, creation snapshot, and latest version |
| `read_artifact` | `artifact_id` or `name`; optional `version`, `offset`, `limit` | Reads one page of a Project Artifact version: UTF-8 text at most 2000 lines or 40 KiB, with the line range and next offset. Binary versions return `binary: true` with media type and size, never a body or base64. Renamed `read_project_artifact` under Hyperbot, leaving the original name to Hyperbot's native task-attachment reader |
| `declare_artifact` | `path` or `paths` (1–50); optional `name`, `description`, `new_artifact`; `artifact_id` + `base_version_id` for a revision | Declares writable workspace files as Project Artifacts. A path whose name belongs to an Artifact created in another Session fails with `ARTIFACT_SESSION_CONFLICT`, which names the resolved `artifact_id` and its current version: retry with both to continue that chain deliberately (CAS applies), or pass `new_artifact: true` to publish a separate Artifact. A new Artifact whose name differs from an existing Artifact only by letter case or Unicode spelling fails with `ARTIFACT_NAME_COLLISION`, because both names are one file on a case-insensitive desktop filesystem; the message names the existing Artifact and its spelling. Use that spelling, or continue the existing chain with `artifact_id` + `base_version_id`; `new_artifact: true` does not bypass this rule. Batch entries succeed/fail independently. Logical names can form virtual sidebar directories without moving files; the server infers preview kind |
| `run_shell` | exactly one of `command`, `scriptPath`; optional `arguments`, `runner_id`, `environment_id`, `wait_ms`, `background` | Fresh sandboxed process in the Agent × Runner Workspace; latest environment, no persistent interpreter/cd/export state. `scriptPath` accepts only Bash scripts and executes them with `/usr/bin/bash`; run Python/R scripts through `command` with an explicit interpreter (for example `command="python analysis.py"` or `command="Rscript analysis.R"`). Waiting expires without stopping the command; stopping the run cancels its non-terminal executions |
| `execution_status` / `execution_logs` / `execution_cancel` | Execution ID; status may list or wait, logs accept a cursor | Manage owned execution through a separate channel, not another Shell |
| `workspace_transfer` | `operation`: workspaces/start/list/status/cancel; explicit source/target IDs and file mappings | Copies committed snapshots, records partial success, never implicitly declares an Artifact |
| `timer_create` / `timer_list` / `timer_cancel` | Exactly one of `after_ms` or `at`, message, optional `execution_id`; cancel uses `timer_id` | One-time reminders to the owning Agent; stop/archive suppress automatic wake and cancel pending timers |
| `schedule_create` / `schedule_list` / `schedule_view` / `schedule_edit` | Create: `title` (≤120), `prompt`, `target` (`this_session` / `new_once` / `new`), exactly one of `rrule` (DTSTART + RRULE), `cron` (5 fields, explicit IANA timezone), `every_seconds`, `after_seconds`. List: optional `active`, `limit`, `offset`. View: `id`. Edit: `id`, `action` (`update` / `pause` / `resume` / `delete`), optional `title`, `prompt`, `rrule`, `cron`, `every_seconds`, `after_seconds`, `timezone`, `target`, `active`, `expectedUpdatedAt` | Host scheduled tasks; minimum interval 60 s, at most 10 active per Agent, delivery history keeps 50 entries. Creating, updating or resuming requires explicit user permission; the owning Agent may pause or delete a running task without a new permission prompt. Each due run enqueues the prompt as a normal model turn in the target Session. Missed occurrences after a restart deliver at most once, then compute the next future occurrence; an unavailable or archived target records a failure and pauses the task |
| `read_tool_output` | `ref`; one of optional line range (`offset`, `limit`), character range (`charOffset`, `charLimit`), or literal search (`query`, `contextChars`, `maxMatches`, `caseSensitive`) | Recovers one missing fact from a stored tool result; repeated/excessive reads emit advisory guidance but remain allowed |

Every tool result crosses one bound before model input. Ordinary non-self-bounded results above 8 KiB are stored and receive structured ref metadata so later compaction is recoverable; results above 2000 lines or 50 KiB are immediately rendered as a head/tail preview plus that ref. Full text remains verbatim per Session under `<dataDir>/tool-outputs/<sessionId>/`. `read_tool_output` should use literal `query` search first, line ranges for normal text, and character ranges only when one line is too wide. All modes remain bounded to about 40 KiB. It tracks each ref within the AgentRun and advises the model after duplicate ranges/queries or roughly 64/96 KiB of cumulative reads; it never blocks a justified read. Thresholds use the `SCIENCE_AGENT_TOOL_OUTPUT_*` environment variables documented in `.env.example`.

Shell execution requests `code` permission. Generated files retain diff and derivation audit but become Artifacts only after `declare_artifact`; remote files must first be explicitly copied to local storage. Uploads and governed MCP downloads retain their existing Artifact registration flow.

Optional `run_shell.recovery_metadata_path` collects adapter-authored failure evidence.
`execution_status` returns persisted capability, completed/failed work and fixed
checkpoint references. An explicit `recovery_context` creates a new, linked
attempt only after current prerequisites and ordinary permissions pass; reading
metadata never launches one.

## Product Web tools (native default; the Hyperbot catalog drops each one when the Bot is granted the matching native `web_search` / `fetch_webpage`)

| Tool | Parameters | Behavior and boundary |
|---|---|---|
| `web_search` | `query` (1–2000 characters) | Aggregates search engines — keyed paid providers first, then the enabled free engines — and returns the first that answers; snippets and URLs do not prove the page was read |
| `web_fetch` | full public HTTP(S) `url` | Extracts one page; rejects credential URLs and private/loopback targets; no cross-provider fallback |

When these product tools are selected, Node performs permission, CAS, and `WebInvocation` audit and calls vendors in-process. See [Web tools](web-tools.md).

## Orchestration tools

| Tool | Condition | Key parameters |
|---|---|---|
| `update_plan` | Native or Hyperbot Agent run, or JiuwenSwarm with `SCIENCE_AGENT_JIUWENSWARM_PLANNING=update_plan` | complete replacement `plan` snapshot (0–20 items with `step` and status), plus optional `explanation`; an empty list clears it |
| `list_specialists` | Hyperbot compact `task` (deferred, kept with `task` under allowlists) | none; returns enabled specialist IDs, names, descriptions, skills, connectors, tool ceilings, and workflow profiles on demand via `tool_search` |
| `task` | main run; unavailable inside subagents | `description` ≤80, `prompt` ≤20000, optional Brief v1, up to 50 `inputPaths`, `max_turns` ≤300, `timeout_seconds` ≤3600, `specialistId`, and up to 32 whitelisted `tools`; same-turn calls may run in parallel |
| `query_graph` | ScienceMemory enabled | case-insensitive cross-Session substring `query`; returns `{hits,total,truncated}` |

`update_plan` is a lightweight run-scoped progress snapshot, not an approval gate or a governed entity. Every call replaces the complete plan, so insertion, deletion, reordering, and status changes use the same interface. If a model declares several `update_plan` calls in one LLM step, only the last declared call is committed; earlier calls complete successfully as superseded. The committed `plan.updated` event is retained in the run event stream and folded into the next model step. Main and subagents keep independent snapshots.

The model-facing contract asks the Agent to check the Plan before substantive tool calls, update it at semantic step boundaries rather than after every tool call, avoid delayed batch completion, revise it when evidence changes the approach, and close or explicitly revise unfinished work before answering. These are behavioral instructions, not an execution gate. With context trace enabled, `planProgress` records how many visible model steps and completed non-Plan tool results followed the latest update; it never forces another model turn.

Update timing ultimately depends on the selected model's instruction-following ability. A model may occasionally delay a transition or mark several completed steps in a later snapshot even though the guidance above was present in every request. The Harness deliberately treats this as observable model behavior rather than a runtime consistency failure: it validates snapshot shape, persists the latest declaration, and exposes progress telemetry, but does not require an update after a fixed number of turns or tool calls, infer semantic completion from tool output, or block a final answer while items remain unfinished. Such enforcement would add control calls, guess at domain-specific step boundaries, and can interrupt otherwise valid work. Deployments should evaluate model adherence from traces before adding any narrowly scoped policy.

## Scientific environment tools

Python and R execute through `run_shell`; separate `run_python` / `run_r` tools are removed. Managed updates occur in place without cloning each revision. See [execution and Workspace lifecycle](../core/execution-workspaces.md).

These appear after managed scientific-environment setup and capability injection.

| Tool | Parameters | Behavior |
|---|---|---|
| `environment_list` | optional `runner_id` | Lists the selected Runner's bases and named environments; revisions are audit-only |
| `environment_create` | `name`, `language`; optional `baseEnvironmentId` | Clones a named Python/R environment; prepares R base on first explicit R creation |
| `environment_delete` | `environmentId` | Deletes a named environment; bases are protected |
| `environment_install` | `environmentId`, `packages[]`; optional `manager`, `channels[]`, `indexUrl` | In-place update through conda, pip, CRAN or Bioconductor, depending on installed tools; validates source policies and records actual package state and available provenance |
| `environment_uninstall` | `environmentId`, `packages[]` | Removes conda package specs and creates a revision |

Mutation uses the separate `code / scientific-environments` permission resource. Supported management goes through these tools, not direct package-manager calls in `run_shell`. Pip source presets are Official, Tsinghua TUNA, USTC, and Huawei Cloud; conda presets omit Huawei Cloud. Precedence is per-call source, global source, official upstream. An `indexUrl` is pip-only, HTTPS, at most 2048 characters, and must contain no credentials, query, fragment, whitespace, or control characters. Offline cache mode still validates it but uses `--no-index --find-links`.

```json
{
  "environmentId": "<named-python-env-id>",
  "manager": "pip",
  "packages": ["torch", "torchvision"],
  "indexUrl": "https://download.pytorch.org/whl/cpu"
}
```

## Scientific MCP tools (dynamic)

Enabled sources expose `mcp__<source>__<tool>` with manifest descriptions and schemas. They are deferred: the model first sees names and promotes schemas through `tool_search`. Results are untrusted external data.

| Tool | Condition | Boundary |
|---|---|---|
| `artifact_download` | any MCP source enabled | Uses a prior `mcpInvocationId` and `candidateId`, optional `destinationPath`; waits for permission and terminal download state; never parses PDF |
| `paper_extract_pdf` | paper extraction wired | Accepts a completed `artifactJobId`, or the `path` of a PDF already in the workspace (such as an upload), and performs bounded extraction |

Download and extraction require different model turns because same-turn calls are independent and there is no `dependsOn` mechanism.

## Other conditional tools

| Tool | Condition | Boundary |
|---|---|---|
| `run_npu_job` | Runner has `SCIENCE_AGENT_NPU_BROKER=1` and an NPU workload allowlist loaded | `operation=list_workloads\|submit\|status\|logs\|result\|cancel`; `workload_id` must be allowlisted and `config_path` must be Workspace-relative. `environment_id` resolves the selected environment's latest Revision; omission uses the Session-selected environment. Built-in workloads include `npu.smoke_test` and `antibody.protenix.v1` |
| `create_evolve_run` | the deployment registers the evolution capability | Submits a search proposal — starting point, scoring mode, shard split, budget and algorithm (`puct` or `openevolve`). The server validates it, runs a discrimination probe and owns the budget; the Agent only proposes. Shows an approval card before the run starts, and the search then runs for minutes to hours with its own live panel |
| `get_evolve_budget` | the deployment registers the evolution capability | Reads the budget a search on this Session's model will actually get — the thinking setting the run will record, the per-call ceiling for each algorithm, and the run's total caps. Read before the checkpoint that asks the user to spend, so the approval names the ceiling and the total rather than the setting that was requested |
| `get_evolve_run` | the deployment registers the evolution capability | Reads one search's status and results. Not a waiting mechanism — the panel streams progress on its own, and polling this spends the budget the search needs |
| `stop_evolve_run` | the deployment registers the evolution capability and can stop a run | `runId` (required — the id `create_evolve_run` returned). When the user changes the scoring formula or the evaluator, stop the running search before proposing the replacement: two concurrent searches split the budget, score against different formulas, and leave the user unable to tell which result counts. Stopping a finished search is not an error; it answers with that run's terminal status |
| `read_skill` | at least one selected skill (not submitted to the Hyperbot catalog; native `read_skill` replaces it) | Compatibility channel that reads full instructions from the frozen selected revision and reports the sandbox package path |
| `read_skill_resource` | a selected skill has text resources (not submitted to the Hyperbot catalog; native `read_skill` takes a resource path) | Reads bounded UTF-8 supporting content after the skill; never executes or installs it |
| `create_skill` | the main Agent selected and loaded `skill-creator` with `read_skill` | Creates an inactive, persistent Skill draft from an explicit user description, with optional version and bounded UTF-8 resources. Revisions to the same pending name update one review item and diff against the previous Agent proposal. Reviewing, confirming and publishing a draft are API-only today (`/api/skill-review-drafts`, `/api/skill-libraries`); the Desktop **Skills** page exposes no draft-review or publish entry |
| `propose_skill_library_update` | the run has a writable Skill Library (built-in libraries are read-only) | Creates a pending self-evolution proposal from `libraryId`, an optional `baseVersionId`, 1–16 operations and a rationale. It runs a dry-run commit and returns the diff, diagnostics and conflicts without moving the library head |
| `publish_skill_library_update` | the run has a writable Skill Library and the user grants permission | Publishes 1–50 proposals from the same library under a `host` permission prompt (`skill-library-proposals:<ids>`, approval card `skill-publish`). Every still-pending proposal is merged into one new immutable library version; already-published ids are satisfied and report their existing `publishedVersionId`, so retrying a lost response is safe and a batch of only published ids creates no version. Rejected or unknown ids are errors that name the id and status |

Skill loading is described in [skill-progressive-disclosure.md](../developer-docs/skill-progressive-disclosure.md). The complete frozen package of every selected skill is already staged read-only at `$SCIENCEDISCOVERY_SKILLS_DIR/<skillId>` before the sandbox starts, and the prompt lists each package path and package hash. Address a package through that variable rather than its expanded value, which is `/skills` only under bubblewrap. `read_file` and `list_files` page through those package files directly and accept `$SCIENCEDISCOVERY_SKILLS_DIR/...`, `${SCIENCEDISCOVERY_SKILLS_DIR}/...`, or the bare bind path; `run_shell` accepts a Bash `scriptPath` inside a package with explicit `arguments`, without copying anything into the workspace first (non-Bash scripts are rejected before dispatch; run them through `command` with an explicit interpreter). `$SCIENCEDISCOVERY_SKILL_EXTENSIONS_DIR` is a writable area reserved for later self-evolution and is empty by default. Staging a package is not the same as auto-executing or installing its `scripts/`; execution requires an explicit Agent call. `read_skill` and `read_skill_resource` remain as compatibility channels. The Hyperbot backend submits neither tool and instructs the model to use only native `read_skill` / `search_skills`, not to read a package through `read_file`.

`run_npu_job` is a separate, opt-in Host NPU Broker, not a general host Shell. The Broker starts fixed allowlisted entry points and checks Session ownership. The Agent selects `environment_id`; the API resolves its latest Revision for the Broker's internal audit field. An old Revision ID is not an environment selector, and submit rejects `environment_revision_id`. Use `environment_list` and managed package tools to prepare dependencies, then pass the environment ID. NPU hardware availability and workload-specific validation remain separate from ordinary sandboxed Shell execution.

## Consistency notes

- Tool descriptions in `packages/workspace/src/workspace.ts` are authoritative; this page is the reference overview.
- Disabled sources/capabilities are absent from `tools[]`; invisibility, not runtime rejection, is the governance boundary.
- Permission and quota failures return structured `{ok:false,error:{code,message,retryable}}` results the model can explain or route around.

## Related documentation

- [Agent backend](../developer-docs/agent-backend.md)
- [Control plane](../developer-docs/control-plane.md)
- [Sandbox execution](../developer-docs/sandbox-execution.md)
- [Ascend NPU Host Broker](../developer-docs/ascend-npu-runner.md)
