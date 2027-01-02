# Subagent Orchestration and Governance

## 1. Overall model

ScienceDiscovery defaults to platform `task` dispatch: each child receives an independent
AgentRun. Dispatch and execution are separate choices. With the JiuwenSwarm executor,
both the main and platform-dispatched children execute through Swarm; the built-in
executor instead uses the Node agent loop.

```text
main (Swarm) → platform task / child AgentRun → child (Swarm)
             ← finalMessages + result summary ← child
```

With `SCIENCE_AGENT_EXECUTOR=jiuwenswarm`, set
`SCIENCE_AGENT_JIUWENSWARM_SUBAGENTS` and restart the service:

| Value | Behavior |
| --- | --- |
| Unset, empty or `task` | Default: platform dispatch with Swarm execution, platform sandbox/permissions/artifact handoff/audit |
| `jiuwenswarm` | Swarm-native `subagent_spawn` / `subagent_wait`, outside the platform task lifecycle |

Unknown values are rejected at startup. Direct API startup and launcher scripts share
the same default. Swarm-native mode also requires its native tools to remain enabled
(`SCIENCE_AGENT_JIUWENSWARM_TOOLS` must not be `ours`). Native children use Swarm's own
tools and lifecycle, without platform task workspace/approval/provenance parity.
This setting does not switch the executor back to the Node loop.

Main and child share **no mutable state**: each AgentRun owns its history, tool table, and time budget, and the handoff points are an explicit `finalMessages` plus the structured `task` result. Node retains authoritative history, permissions, workspace, tools, and audit. A child cannot call `task` again, and cross-run handoff relies on the previous run's `finalMessages` plus Node state.

## 2. Lead-prompt orchestration

When `task` is available, `<subagent_system>` tells the main Agent to decompose independent work, delegate multiple calls in one turn, then synthesize results. API and prompt cap task calls at 10 per model response and 50 child Agents per user request. Small reads/commands/edits/calculations and requests needing clarification stay with the main Agent.

## 3. Child run contract

The main first-user input and each child's delegated prompt/Brief/handoff are injected as `<run_contract>`, not ordinary messages. They therefore are not summarized away and keep goal, scope, constraints, and deliverables fixed across long contexts.

### 3.1 Model-facing task parameters

`description` is a short UI label; `prompt` is required, self-contained execution
instructions. Optional `brief` defines acceptance criteria and takes precedence
when the two conflict. Put required output files in `brief.outputRequirements` as
bare relative paths with directories (for example `output/report.md`); the reviewer
checks their existence and non-empty content. `brief.version` is server-owned and
is omitted from the model schema; legacy client values remain accepted and ignored
by storage normalization.

On native and non-compact prompts, the specialist catalog appears once in
`task.specialistId`, with stable IDs, descriptions, skills and connectors, and the
system prompt does not repeat the roster. On Hyperbot's compact `task` schema,
`task.specialistId` keeps the selectable specialist IDs and points to the
deferred `list_specialists` tool, which returns the full specialist and workflow
catalog on demand through `tool_search`.
Explicit `specialistId` selects specialist instructions, capabilities and runtime;
omission inherits the session specialist. `subagent_type` remains a compatible
preset/skill label: `general` and `general-purpose` select the general preset;
other labels also use that preset and may match an available skill within scope.
An unknown label does not create or prove application of a specialist or skill.

`tools` omitted uses the preset; `null` adds no caller allowlist; `[]` allows no
tools. Session permissions, specialist scope and nesting restrictions still apply.
`max_turns` bounds model turns; `timeout_seconds` bounds wall-clock time including
model and tool waits. One call waits for a terminal result; independent calls can
run concurrently. Deliver parent files through `inputPaths`. For long outputs,
request declared artifacts and an ID/version handoff; child workspace paths are
not parent-local paths.

## 4. Result contract

`task` returns status/stop reason, token usage, model name, the child's delivered final text (`finalText`) and its SHA256, validation, and validated/raw structured results. With `outputJsonSchema`, the server validates the last non-empty assistant output as one JSON object. Failure marks the child failed rather than treating invalid content as normal structured output.

### 4.1 Subagent Brief v1 contract

`brief` requires a 1–2000-character `goal`, 1–20 constraints, 1–20 output requirements, and 1–12 collaboration rules (each 1–1000 characters). An optional JSON Schema 2020-12 is at most 20,000 serialized bytes and depth 64. The server owns `version`, starting at 1 and incrementing on PATCH; a client-supplied value is ignored.

The schema compiles on create and PATCH; invalid, unknown-keyword, or oversized input returns 400. Completion validates the last non-empty assistant step as one JSON object. Failure marks the subagent `failed` and retains `resultValidation` / `rawStructuredResult` without setting `structuredResult`.

`PATCH /api/sessions/:sessionId/subagents/:subagentId/brief` is allowed for `completed` / `failed`, returns 409 for `running` / `cancelled` / `timed_out`, 404 when absent, and 400 for an invalid Brief or schema.

## 5. Tool-loop protection

The native loop's tool dispatch detects the same tool with identical arguments; main and child share the same `executeTool` path, so both are covered. Call 10 returns `REPEATED_TOOL_CALL`; call 20 returns hard-stop `TOOL_LOOP_DETECTED`. In the native runtime, a tool result carrying `TOOL_LOOP_DETECTED` records that turn's results, runs the after-turn hooks, marks the run as failed, and ends it without another model turn. This does not depend on prompt compliance.

## 6. History summarization and handoff

Compaction happens inside the native loop (`packages/context/src/compaction.ts`). Within a run, older messages are summarized into one hidden checkpoint message, and the next compaction merges the previous summary forward rather than stacking layers; see [agent-backend.md](agent-backend.md) §7. There is only one summarization layer, `finalMessages` controls cross-run handoff with no extra pre-summarization, and non-droppable boundaries live in `runContract`.

## 7. Child workspace

Each child has a separate Workspace identity on each Runner. Its local physical root is a sibling of the main Workspace, not a directory inside it; `subagents/<subagentId>/` remains a logical audit/file-reference prefix. New children do not mount the parent Workspace, even read-only. Explicit `inputPaths`, or paths mentioned in prompt/Brief, are copied to `inputs/<original>` for audit and mirrored at `<original>` for relative access. Unselected parent files are not available to the child. Count/file/total limits apply; skipped excess files are recorded without aborting initialization. The Runner retains optional read-only mount support, but child startup does not pass the parent root.

## 8. Capability boundary

ScienceDiscovery has the Node-executed `task` tool, lead orchestration prompt, API 10/50 limits, structured result contract, repeated-call guard, runtime summary checkpoint, and independent child Workspaces with explicit input copying. It deliberately does not share one mutable state across main and child, and child nesting stays disabled. Per-run token hard budgets are also absent; usage, timeout, and turn limits are returned/enforced instead.

Shared state and re-nesting would add orchestration power but require a shared checkpointer and cross-run mutable state. Keeping "Node is the only source of truth, each run is independent" retains the most important prompt, limit, result, summary, and loop protections.

## 9. Related entry points

- [Agent backend](agent-backend.md)
- [Built-in tools](../reference/builtin-tools.md)
- [Skill progressive disclosure](skill-progressive-disclosure.md)
- `packages/workspace/src/prompt.ts`
- `packages/workspace/src/workspace.ts`
- `packages/orchestration/src/subagents.ts`, `run-profile.ts`
- `services/api/src/runs/index.ts`
- `services/api/src/native-agent/index.ts`, `packages/context/src/compaction.ts`
- `services/runner/src/executor.ts`

## 10. Agent-scoped audit snapshots

Native task dispatch owns the task catalog whether the executor is the native loop or JiuwenSwarm. Snapshot collection receives the session ID, the current request execution ID, and the child task ID when applicable. A child captures its own task record, execution provenance, notification inbox, timers, shell executions, and transfers. It does not capture the sibling task catalog. The main Agent captures the task directory and its own execution authorities; shared permissions, artifacts and environment records remain session resources.

Task directory entries contain immutable `SubagentAuthority` references rather than inline transcripts. Each reference preserves the complete task record at capture time, including its continuation context reference. Unchanged catalog objects reuse their reference; updating a task or its Brief creates a new revision. UI and native task APIs continue to read full records from the catalog. Existing snapshots remain readable; no persisted catalog migration is required.

This isolates snapshot contents, not model prompts or authorization policy. State Pool closure validation still checks referenced objects, including continuation history. Historical closure traversal and duplication of other shared resource snapshots remain separate performance work; this change alone does not establish an end-to-end timeout fix.

`finalText` means **the child's last contiguous run of assistant output**: the streaming runtime splits one answer across adjacent assistant steps and those adjacent fragments are merged, while earlier content separated from it by a tool step is not delivered. A child that needs its whole output to reach the parent must close the answer itself, or the parent reads the full text through `subagent_result_ref`, which is published only when the body was cut.

## 11. Explicit workflow completion contracts

A workflow package can declare required experts and dispatch prerequisites in its metadata:

```json
{
  "execution_contract": {
    "version": 1,
    "required_specialist_ids": ["builtin-evidence-extractor", "builtin-code-engineer"],
    "after": {"builtin-code-engineer": ["builtin-evidence-extractor"]}
  }
}
```

This contract applies only to explicitly selected or attached frozen packages; global `all` catalog availability alone does not activate it. Use it on dedicated workflows that always require the declared roles. Cycles, unavailable roles and malformed declarations fail before model work. A prerequisite must have a completed, nonempty task in this request or its host-recorded continuation lineage. Ordinary older user questions do not satisfy it. While required contributions remain incomplete, child tasks must name Specialists declared by the contract. Neither omitted nor unrelated Specialists can bypass it, including the last review role with no downstream dependency. Ordinary tasks without an active contract retain their existing admission behavior.

Before final completion, the host checks role execution. Missing contributions trigger at most two corrective AgentRuns within the same request, retaining canonical history, the original user contract and existing artifacts. Suspended configuration waits bypass this check until resumed; cancellation prevents further corrective calls. An unmet contract then fails explicitly rather than starting an unbounded restart. Lifecycle checks do not copy task trajectories.

These checks establish role execution and prerequisite order, not scientific approval, statistical comparability or artifact-version consistency. The evaluator and pinned input handoffs remain necessary.

## 12. Analysis preflight before implementation

An explicitly selected execution contract can opt into an independent grouping-plan review:

```json
{
  "analysis_preflight": {
    "engineer_id": "builtin-code-engineer",
    "reviewer_id": "builtin-result-evaluator"
  }
}
```

Both distinct roles must appear in `required_specialist_ids`. Task arguments are disclosed when the contract is active or an available profile declares preflight; execution still requires activating that contract:

1. Engineer: `analysisPhase: "plan"`, with explicit evidence files through `inputPaths`, `inputSources` from finished tasks, or both. Read-only tools and a host-owned JSON schema limit this phase to a compact proposal with field derivations, representative source rows, comparable groups, singleton policy and intended statistics. It cannot write files or execute scripts. Evidence must have immutable delivery receipts and fit 50 file paths; the proposal is targeted at 12 KB with a hard limit of 16 KB and checked before task completion. A request allows at most three schema-valid proposals and, separately, three failed planning tasks. Formatting/execution failures do not consume scientific revision slots. Repeated review of an unchanged plan and evidence reuses the validated result; dispatch errors include exact eligible review references. Task results provide `analysis_handoff` with the next phase and pinned implementation inputs. Prose or metadata corrections after full evaluation remain implementation repairs. The plan digest binds `{plan,scope,evidence}`, not file bytes; reviewers receive the authoritative schema and hash inputs.
   Parent inputs receive a host-recorded `handoff.parentSnapshot` containing their actual Workspace, committed snapshot and delivered paths. Review and implementation reuse this receipt through the host-owned `inputSnapshotFromTaskId`; later parent edits cannot change approved evidence. Task inputs keep their existing receipts and hash format. Missing receipts, cross-session references and requests outside the recorded delivery fail before model execution.

2. Evaluator: `analysisPhase: "review-plan", planTaskId: "..."`. The host supplies the proposal, its scientific task context and the exact evidence snapshots seen by the planner. ACCEPT requires PASS on measure, exposure, population, horizon, units, statistical usefulness and dependence. Uncertainty requires revision or an explicit evidence-gap strategy; it must not be resolved by fabricating equivalence.
3. Engineer: `analysisPhase: "implement", planReviewTaskId: "..."`. Approval binds the plan, scientific task context and evidence versions. The host pins evidence delivery to the review. The engineer saves and uses the approved object as `grouping_plan.json`; completion rejects a changed plan file.

For active preflight workflows, the host infers missing phases and unique task references within the request. When inputs are omitted, only one completed prerequisite or implementation with published files can supply them. Resolve ambiguity with explicit task IDs or file sources. The host stops a main execution on the third equivalent dispatch failure without analysis progress when no sibling is running. Continuations keep their original bindings.

The engineer returns a manifest listing code, data, results, summary and optional supporting files. The host seals these files and the approved grouping plan in a single checkpoint. Evaluation receives the checkpoint. Only ACCEPT on that version authorizes the built-in writer to reuse the evaluator’s receipt. REPAIR restores the package, REPLAN requires a revised plan and BLOCKED signals a missing prerequisite. Interrupted work can resume from a saved checkpoint or bounded retained files. A checkpoint proves file identity. Independent evaluation still checks scientific consistency.

In active workflows the Hyperbot gateway can send one-time progress hints after tool calls. Searchers are prompted to screen after five distinct identifiers and to check gaps after two searches with no new identifiers. Extractors are prompted to record observations after five successful reads or executions. Engineers receive validation and publication guidance after generating data files and saving checkpoints. These thresholds do not determine evidence sufficiency or change budgets or tool permissions.

The built-in extractor checks explicit PMID and DOI values in observations and excluded sources against JSON source lists delivered through snapshot receipts. Files up to 4 MiB are supported. Only unique source mappings with unambiguous identifiers on both sides can trigger a conflict. Unresolved conflicts fail extraction and selected extractor snapshots are checked again before grouping. Missing identifiers, unknown structures, ambiguous mappings and larger files are outside coverage. This checks internal consistency only.

Planning and plan review do not satisfy completed implementation/evaluation roles. The normal evaluator must receive outputs from a completed implementation, including its plan file. It still checks the code, results and reproducibility: matching a plan file does not prove that arbitrary code implements it correctly. Changes to the approved proposal or evidence require another plan review. These read-only phases require native Specialists; Hyperbot uses its model gateway to enforce the tool ceiling.

## 13. Request-scoped workflow stages

Packages may declare `metadata.execution_profiles` with `version: 1`, `profiles` and optional `after`. Each profile has a `description` and an `execution_contract` as above. Outer prerequisites apply only when both roles are active. Merged dependencies are deduplicated and cycle-checked; the runtime does not hard-code a benchmark, workflow name or Specialist IDs.

The bundled `science-research-team` package declares these production profiles:

| Profile | Required contributions | Grouping preflight |
| --- | --- | --- |
| `knowledge` | Literature retrieval, evidence extraction | No |
| `data` | Engineering, independent result evaluation | No |
| `comparative-data` | Evidence inspection, engineering, independent evaluation | Yes |
| `report` | Report writing | No |

For a package that declares profiles, the lead declares the requested stages in its first task dispatch, for example `workflow: {skillId: "science-research-team", profiles: ["knowledge", "comparative-data", "report"]}` for a comparative literature-and-analysis report. This is an example, not a default. Ordinary computations, transformations and plots should not become team workflows. Within a team, use `data` for ordinary computation and `comparative-data` when comparability of study estimates needs scientific review. Supplied-data comparisons start with evidence inspection without requiring literature retrieval. Initial parallel dispatches carry the same declaration; no separate planning model call is added.

Catalog availability and Session whitelists do not activate any stage. A profile workflow attached through `/` or imported from a Skill Library for this request requires a stage declaration before dispatch. The lead can also declare a workflow directly when following the user's request. The host validates Specialist availability and persists `SessionRun.workflowSelection` before accepting it. Identical declarations are idempotent; stages cannot be removed or replaced within the request. Host continuation lineages inherit the stages and package hash; a new user request starts a new selection. Dedicated extensions may add static contracts such as post-report delivery signoff without duplicating the scientific workflow.

The host records what it actually resolved on `SessionRun.workflowDiagnostics`: the total number of available profiles, the Skills that declared profiles and which ones, resolved Skills that declare no `metadata.execution_profiles`, resolved Skills whose malformed declaration was skipped as unrequested, and the Skills requested by `/` references or Skill Library recall. A missing or silently skipped declaration is therefore visible on the run.

For malformed structured output, native subagents may reuse their existing task history for at most two format-only repairs. Each disables tools, allows one model turn and at most 60 seconds, and stays within the original remaining task budget. Repairs neither reread evidence nor extend the task deadline. A failed repair invocation preserves the original validation failure rather than misclassifying the entire task as one-turn budget exhaustion. Preflight review repairs cannot change existing verdicts/checks or introduce ACCEPT without clear original approval bound to the same plan. Changed scientific conclusions require a new independent review. External Specialist runtimes do not enter this automatic repair.
