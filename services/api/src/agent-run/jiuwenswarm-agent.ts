// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
//
// Licensed under the Apache License, Version 2.0 (the "License");
// you may not use this file except in compliance with the License.
// You may obtain a copy of the License at
//
// http://www.apache.org/licenses/LICENSE-2.0
//
// Unless required by applicable law or agreed to in writing, software
// distributed under the License is distributed on an "AS IS" BASIS,
// WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
// See the License for the specific language governing permissions and
// limitations under the License.

import { measureModelInput } from "./capability-observations.js";
import { randomUUID } from "node:crypto";
import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";

import type { AgentEvent } from "@sciencediscovery/orchestration";
import type { WebBackend } from "@sciencediscovery/schema";
import { isFatalToolError, RUN_FAILURE_CODES, type RunFailureCode } from "@sciencediscovery/schema";
import { toolDeferral, TOOL_SEARCH_NAME, TOOL_SEARCH_SPEC, requiredArgumentsOf, type AgentTool } from "@sciencediscovery/tools";

import { DurableContextStore, resolveContextBudget } from "@sciencediscovery/context";

import { startModelGateway, withoutWithheldNotice, type ModelGateway } from "./jiuwenswarm-model-gateway.js";
import { classifyRunFailure } from "../run-failure.js";
import { sdPerfApi } from "./sd-perf.js";
import { importSkillsToJiuwenSwarm, listJiuwenSwarmSkills, skillLoadedBy } from "./jiuwenswarm-skills.js";
import { sessionSkillSection, type SessionSkill } from "./jiuwenswarm-skill-catalog.js";
import { compactNativeTool } from "./jiuwenswarm-tool-descriptions.js";
import { seedHistoryText } from "./history-seed.js";
import { ExternalAgentTrajectory, stateProvider } from "./external-agent-trajectory.js";
import { waitForRecording } from "./recording-wait.js";
import { RunDeadlines } from "./run-deadlines.js";
import { UsageReporter } from "./usage-reporter.js";
import { jiuwenSwarmWebResult } from "./jiuwenswarm-web-settings.js";

import { resolveModelClientPolicy, type ModelUsage, type streamModelTurn } from "@sciencediscovery/model";
import { BUNDLED_SKILL_IDS, DEFAULT_DISABLED_BUNDLED_SKILL_IDS, subagentCapableParentRunTimeoutMs } from "@sciencediscovery/specialist";

import {
  composeSystemPrompt,
  DEFAULT_AGENT_IDLE_TIMEOUT_MS,
  DEFAULT_AGENT_TURN_TIMEOUT_MS,
  formatRunContract,
  createToolRegistry,
  modelEndpointFor,
  startPluginScope,
  type NativeAgentHandle,
  type NativeAgentOptions,
} from "../native-agent/index.js";

/**
 * An agent whose loop runs on JiuwenSwarm, behind the adapter.
 *
 * It keeps everything the legacy run already owns: the tools are the ones the
 * native agent would have got, and they still execute here, in this process,
 * through a loopback bridge the adapter calls. So permission checks, the
 * runner, artifacts and their events behave exactly as before; only the model
 * loop and its context live elsewhere.
 */
export interface JiuwenSwarmAgentConfig {
  /** Base URL of the adapter, e.g. http://127.0.0.1:4310. */
  adapterUrl: string;
  /** Bearer token the adapter expects on /agent/*, when it has one. */
  adapterToken?: string;
  /** How long the bridge waits for the adapter to report a tool call before running it anyway. */
  toolAnnouncementTimeoutMs?: number;
  /** Replaceable for tests. */
  fetch?: typeof fetch;
  /** Replaceable for tests: the native model client the run's model requests are served by. */
  modelStreamer?: typeof streamModelTurn;
  /**
   * Who keeps the plan. `todo` (default): the model uses JiuwenSwarm's own todo tools and its todo list
   * becomes the run's plan. `update_plan`: the model calls ScienceDiscovery's own tool instead.
   */
  planning?: "todo" | "update_plan";
  /**
   * What becomes of JiuwenSwarm's own system prompt. `prepend`: it stays whole (identity, safety,
   * tool rules, memory, context compression, installed skills); ScienceDiscovery's product prompt goes before
   * it and the run contract after it. `replace` (default): ScienceDiscovery's takes its place.
   */
  prompt?: "prepend" | "replace";
  /**
   * Which tools the model gets. `jiuwenswarm` (default): JiuwenSwarm's own (web, sub-agents, todo, memory,
   * skills ...) except those that act on the host (`JIUWENSWARM_HOST_TOOLS`: their work goes to ScienceDiscovery's
   * sandboxed tools), plus all of ScienceDiscovery's; on any other name clash JiuwenSwarm's is used. `ours`:
   * ScienceDiscovery's only (and JiuwenSwarm's todo tools for planning).
   */
  tools?: "jiuwenswarm" | "ours";
  /**
   * Whose Web tools the model gets, independent of `tools`. `ours` (default): ScienceDiscovery's
   * `web_search`/`web_fetch` answer, with its engines, settings, cache and audit, and JiuwenSwarm's Web tools are
   * hidden. `jiuwenswarm`: JiuwenSwarm's `free_search`/`paid_search` and `fetch_webpage` stand in for ours, which
   * are withheld.
   */
  webTools?: "jiuwenswarm" | "ours";
  /**
   * Whose skill mechanism the model uses. `jiuwenswarm` (default, with JiuwenSwarm's
   * tools): the run's skills are installed in JiuwenSwarm, listed in the session catalog and loaded with `skill_tool`;
   * ScienceDiscovery's skill catalog is left out; `read_skill` and, when resources exist,
   * `read_skill_resource` remain as fallbacks. `ours`: ScienceDiscovery's catalog and tools.
   */
  skills?: "jiuwenswarm" | "ours";
  /**
   * Desktop managed catalog packages require explicit first enable (SCIENCE_AGENT_SKILL_SELECTION=desktop).
   * JiuwenSwarm owns the global switches; starting a run never changes them.
   */
  skillSelection?: "desktop";
  /**
   * How the model delegates. `jiuwenswarm` (explicit opt-in, with JiuwenSwarm's tools): the model spawns and
   * collects sub-agents with JiuwenSwarm's own `subagent_spawn`/`subagent_wait`; ScienceDiscovery's `task`
   * is not offered. Those sub-agents run inside JiuwenSwarm itself, with its own built-in tools only: no
   * ScienceDiscovery tool, sandbox, workspace handoff or provenance reaches them. `task` (default): ScienceDiscovery's
   * own tool, as before (a full nested run, with its tools, sandbox, handoff and provenance).
   */
  subagents?: "jiuwenswarm" | "task";
}

/**
 * What the model is told about JiuwenSwarm's todo tools. The rest of the system prompt says to use only the
 * registered workspace tools, which these are not, and the plan guidance ScienceDiscovery normally gives
 * (the `update_plan` description, the plan context added at every step) does not apply to them.
 */
export const TODO_PLANNING_SECTION = [
  "## Planning",
  "For work with several steps, keep a task list with todo_create and todo_modify; inspect it with todo_list and todo_get. Simple questions do not need a plan.",
  "Mark a task in_progress before you start it and completed as soon as it is done; do not finish several at once. Keep the list short, at most 20 items, and change it when new evidence changes the approach.",
].join("\n");

/**
 * What the model is told about JiuwenSwarm's own sub-agent tools, in place of ScienceDiscovery's `task`.
 * Needed only when JiuwenSwarm's own system prompt (which documents them) is not sent.
 */
export const SUBAGENT_DELEGATION_SECTION = [
  "## Delegation",
  "For an independent, well-scoped task, delegate it with `subagent_spawn` (subagent_type, display_name, role, task_description) rather than doing it yourself. Call it several times in the same turn for tasks that may run concurrently, then a single `subagent_wait` (subagent_ids, timeout_seconds) to collect their results.",
  "A sub-agent starts with no access to this conversation or its workspace: put everything it needs in task_description.",
].join("\n");

/**
 * [windows-desktop] F6 (gap 1a, 0.B0 审查#5): what the model is told when the run
 * executes unsandboxed (Provider A). JiuwenSwarm's native subagent tools are
 * hidden, not just undocumented, so this section replaces the delegation
 * guidance and points at the sandbox plugin as the unlock.
 */
export const UNSANDBOXED_SUBAGENT_SECTION = [
  "## Delegation is restricted in this execution mode",
  "This run executes directly on the host without a sandbox, so JiuwenSwarm's own sub-agent tools (subagent_spawn, subagent_wait and their lifecycle tools) are disabled: those agents would run outside ScienceDiscovery's tools, approvals, workspace handoff and audit.",
  "Use ScienceDiscovery's own `task` tool for delegation; it runs a fully governed nested run.",
  "Installing the sandbox engine plugin (Provider B) re-enables the native sub-agent delegation.",
].join("\n");

/** ScienceDiscovery's web tools and the JiuwenSwarm tools that take their place. */
export const JIUWENSWARM_WEB_TOOLS: Record<string, string> = { web_search: "free_search (or paid_search)", web_fetch: "fetch_webpage" };

/**
 * The same JiuwenSwarm tools by name, under the ScienceDiscovery tool each one stands in for. They stand in only for
 * a tool the run has: a Session with Web access unchecked gets neither ours nor these.
 */
export const JIUWENSWARM_NATIVE_WEB_TOOLS: Record<string, readonly string[]> = {
  web_search: ["free_search", "paid_search"], web_fetch: ["fetch_webpage"],
};

/**
 * JiuwenSwarm's own tools that act on the host: the model never gets them. Commands and file writes go through
 * ScienceDiscovery's `run_shell`, reads through its file tools, so they run in its sandbox and Runner, with its
 * provenance. The adapter turns away a call the model makes to one anyway.
 */
export const JIUWENSWARM_HOST_TOOLS = ["bash", "read_file", "write_file", "edit_file", "glob", "list_files", "grep", "read_pdf"] as const;

/** What the model is told instead: JiuwenSwarm's own prompt still names those tools. */
const HOST_TOOL_LIMITS = "JiuwenSwarm's bash, write_file, edit_file, glob, grep and read_pdf are not available here. Skill host paths are not workspace paths: never pass them to read_file or run_shell. Load an allowed Skill with skill_tool(skill_name=<name>, relative_file_path=\"SKILL.md\"), and use skill_tool for its referenced package files. If skill_tool fails and its catalog entry has an id, load that Skill with read_skill(skillId=<id>) instead; use read_skill_resource for its referenced package files. Without an id, report the loading failure. Do not try to recover a failed skill_tool call by reading its host path with run_shell.";
export const HOST_TOOLS_SECTION = "Commands, scripts and file writes run in the sandbox through run_shell; read workspace files with read_file and list_files. Use workspace-relative paths in run_shell (for example, report.md): the host working directory shown by JiuwenSwarm is not accessible at the same absolute path inside the sandbox. " + HOST_TOOL_LIMITS;
const DIRECT_TOOLS_SECTION = "Use run_shell for commands and scripts, read_file and list_files for workspace files. Use workspace-relative paths. " + HOST_TOOL_LIMITS;

/**
 * What the model is told when ScienceDiscovery owns the Web tools while JiuwenSwarm's other tools are in use:
 * JiuwenSwarm's prompt still names its own Web tools.
 */
export const WEB_TOOLS_OURS_SECTION = [
  "## Web search and page reading",
  "Web search and page reading use ScienceDiscovery's `web_search` and `web_fetch` tools. JiuwenSwarm's own `free_search`, `paid_search` and `fetch_webpage` are not available in this run; ignore any generic instructions that recommend them.",
].join("\n");

/**
 * ScienceDiscovery's tools JiuwenSwarm's permission engine asks the user about: those that needed approval before
 * (they execute, reach a host or a Runner, or download), and every custom MCP connector tool (`mcp__...`). The
 * others are allowed. JiuwenSwarm is given this per tool; a matching choice is stored in ScienceDiscovery, and the
 * engine only receives `allow_once`, so it cannot cache the grant and skip the next policy check.
 */
export const JIUWENSWARM_ASK_TOOLS: ReadonlySet<string> = new Set([
  "run_shell", "execute", "environment_setup", "run_npu_job", "execution_cancel", "workspace_transfer",
  "sync_remote_workspace", "artifact_download", "arxiv_prepare_paper_download", "pubmed_prepare_paper_download",
  "pdb_prepare_structure_download",
]);

// mcp_recovered_call enforces concrete source/tool approval inside its bridge callback.
export const approvalFor = (name: string): "allow" | "ask" => JIUWENSWARM_ASK_TOOLS.has(name) || name.startsWith("mcp__") ? "ask" : "allow";

/**
 * The resource a JiuwenSwarm approval question is checked against, for the tools whose native equivalent
 * always uses one fixed resource string (`workspace-bindings.ts`'s `requirePrivilege({ action: "code",
 * resource: "workspace-code", ... })`). A stable resource, not the call's own descriptive text, is what lets a
 * standing grant made outside a run (or "always allow this session") apply to a call JiuwenSwarm stops here too.
 * A tool not in this map keeps the call's own descriptive text as its resource, as before.
 */
const JIUWENSWARM_APPROVAL_RESOURCE: ReadonlyMap<string, string> = new Map([
  ["run_shell", "workspace-code"], ["execute", "workspace-code"], ["environment_setup", "workspace-code"],
  ["execution_cancel", "workspace-code"],
]);

/**
 * The arguments the question is about, when its `summary` names the tool and then the call it would make:
 * `run_shell: rm -rf out`, `mcp__custom-1__to_kelvin: {"celsius": -40}`. The approval card must carry them: for
 * run_shell the approved resource is the fixed `workspace-code`, so the command exists nowhere else on the request.
 * A summary that does not name this tool yields no detail instead of a guess.
 */
function approvalCallDetail(question: ApprovalQuestion): string | undefined {
  const toolName = question.toolName?.trim();
  const summary = question.summary?.trim();
  if (!toolName || !summary?.startsWith(`${toolName}:`)) return undefined;
  const detail = summary.slice(toolName.length + 1).trim();
  return detail || undefined;
}

/**
 * Whether the reported failure already names a cause of its own.
 *
 * JiuwenSwarm replaces the exception it caught with one of a few fixed strings, and
 * those strings are the ones the classifier cannot place. Anything the classifier
 * *can* place — a timeout, a rejected credential, a rate limit — came from a path
 * that already knows what happened, so the gateway's weaker inference must not
 * overwrite it.
 */
function namesOwnCause(failure: string): boolean {
  return classifyRunFailure(new Error(failure)) !== "semantic-error";
}

/**
 * The class the adapter reported on a `run.failed`, if this build can render it.
 *
 * The adapter keeps its own small set of classes and the schema requires the field,
 * so a value can arrive that this build has no wording for. Passing it on would give
 * the card an empty title — worse than the catch-all — so anything outside
 * `RUN_FAILURE_CODES` is treated as no evidence at all rather than as a new code.
 */
function reportedFailureCode(value: unknown): RunFailureCode | undefined {
  return typeof value === "string" && (RUN_FAILURE_CODES as readonly string[]).includes(value)
    ? value as RunFailureCode : undefined;
}

/** JiuwenSwarm's own todo tools, left visible to the model unless planning is `update_plan`. */
export const JIUWENSWARM_TODO_TOOLS = ["todo_create", "todo_modify", "todo_list", "todo_get"] as const;

/**
 * JiuwenSwarm's own sub-agent tools, offered in place of `task` unless
 * subagents is `task`. Recent WorkSwarm releases also expose `task_tool`;
 * hiding that alias is essential because otherwise it shadows the workspace
 * `task` bridge and only accepts JiuwenSwarm's built-in agent types.
 */
export const JIUWENSWARM_SUBAGENT_TOOLS = ["subagent_spawn", "subagent_wait", "task_tool"] as const;
// Hide the whole native lifecycle when platform task is selected.
const JIUWENSWARM_SUBAGENT_LIFECYCLE_TOOLS = [
  ...JIUWENSWARM_SUBAGENT_TOOLS, "subagent_list", "subagent_send_input", "subagent_close", "subagent_resume",
] as const;

/** Selected by SCIENCE_AGENT_EXECUTOR=jiuwenswarm; direct API startup without that setting uses native. */
export function jiuwenSwarmConfigFromEnv(env: NodeJS.ProcessEnv = process.env): JiuwenSwarmAgentConfig | undefined {
  if (env.SCIENCE_AGENT_EXECUTOR?.trim() !== "jiuwenswarm") return undefined;
  const adapterUrl = env.SCIENCE_AGENT_ADAPTER_URL?.trim();
  if (!adapterUrl) throw new Error("SCIENCE_AGENT_EXECUTOR=jiuwenswarm requires SCIENCE_AGENT_ADAPTER_URL");
  const subagents = env.SCIENCE_AGENT_JIUWENSWARM_SUBAGENTS?.trim() || "task";
  if (subagents !== "task" && subagents !== "jiuwenswarm") {
    throw new Error("SCIENCE_AGENT_JIUWENSWARM_SUBAGENTS must be task or jiuwenswarm");
  }
  return {
    adapterUrl: adapterUrl.replace(/\/+$/, ""),
    ...(env.SCIENCE_AGENT_ADAPTER_TOKEN?.trim() ? { adapterToken: env.SCIENCE_AGENT_ADAPTER_TOKEN.trim() } : {}),
    ...(env.SCIENCE_AGENT_JIUWENSWARM_PLANNING?.trim() === "update_plan" ? { planning: "update_plan" as const } : {}),
    ...(env.SCIENCE_AGENT_JIUWENSWARM_PROMPT?.trim() === "prepend" ? { prompt: "prepend" as const }
      : env.SCIENCE_AGENT_JIUWENSWARM_PROMPT?.trim() === "replace" ? { prompt: "replace" as const } : {}),
    ...(env.SCIENCE_AGENT_JIUWENSWARM_TOOLS?.trim() === "ours" ? { tools: "ours" as const } : {}),
    // The product Web tools answer by default; `jiuwenswarm` restores JiuwenSwarm's own Web tools.
    webTools: env.SCIENCE_AGENT_JIUWENSWARM_WEB_TOOLS?.trim() === "jiuwenswarm" ? "jiuwenswarm" : "ours",
    ...(env.SCIENCE_AGENT_JIUWENSWARM_SKILLS?.trim() === "ours" ? { skills: "ours" as const } : {}),
    ...(env.SCIENCE_AGENT_SKILL_SELECTION?.trim() === "desktop" ? { skillSelection: "desktop" as const } : {}),
    subagents,
  };
}

/**
 * Which implementation answers Web search and fetch for a run, and therefore which Web settings take effect. The
 * product's own tools answer unless the run asks for JiuwenSwarm's (`WEB_TOOLS=jiuwenswarm`) and, for the rest of
 * its tools, actually uses them (`TOOLS` is not `ours`).
 */
export function jiuwenSwarmWebBackend(config: JiuwenSwarmAgentConfig | undefined): WebBackend {
  return !config || config.tools === "ours" || config.webTools !== "jiuwenswarm" ? "native" : "jiuwenswarm";
}

/**
 * The `backend` and `webBackend` fields of a Web settings response: the executor, and the implementation that
 * answers Web calls. They differ exactly when a JiuwenSwarm run uses the product Web tools.
 */
export function webSettingsBackends(config: JiuwenSwarmAgentConfig | undefined): { backend: WebBackend; webBackend: WebBackend } {
  return { backend: config ? "jiuwenswarm" : "native", webBackend: jiuwenSwarmWebBackend(config) };
}

type Listener = (event: AgentEvent) => void;

/** One of JiuwenSwarm's approval questions, as the adapter reports it (`permission.required`). */
interface ApprovalQuestion { id: string; resource?: string; summary?: string; toolCallId?: string; toolName?: string }

/** A line of the adapter's NDJSON stream. */
type RunLine =
  | { event: { type: string; [key: string]: unknown } }
  | { done: { finalText: string; status?: "completed" | "failed" | "cancelled"; unmapped?: string[]; cancelled?: boolean } };

export function createJiuwenSwarmAgentFactory(config: JiuwenSwarmAgentConfig) {
  return (options: NativeAgentOptions): NativeAgentHandle => new JiuwenSwarmAgent(config, options);
}

class JiuwenSwarmAgent implements NativeAgentHandle {
  private readonly listeners = new Set<Listener>();
  private readonly usage = new UsageReporter(event => this.emit(event));
  private readonly controller = new AbortController();
  private approvalDeliveryError?: Error;
  /**
   * The failure this run has to die of, when it came from a wait rather than
   * from the model (#1765).
   *
   * Everything in this adapter that is not the model treats a rejection as data
   * to hand back: the approval answer becomes "deny", a dispatch failure becomes
   * a `TOOL_DISPATCH_FAILED` result. Both are right for a tool that failed and
   * wrong for an authorization nobody answered, because the action never ran
   * and the turn then finishes reporting work it did not do. Rather than teach
   * each of those two sites a third outcome, they hand the error here and stop
   * the run; `execute` prefers it over any conclusion it could draw from an
   * abort.
   */
  private fatalToolError?: Error;
  private executed = false;
  /** The run's skills installed in JiuwenSwarm: JiuwenSwarm's name for each, and back. */
  private readonly skillNames = new Map<string, string>();
  private readonly skillIds = new Map<string, string>();
  /** Skill ids that are enabled in JiuwenSwarm's global switch. Used to keep disabled skills out of the read_skill fallback. */
  private enabledSkillIds = new Set<string>();
  private globalSdkSkills: Array<{ id?: string; name: string; description: string; source?: string }> = [];
  /** Loads a skill the ScienceDiscovery way, so that what depends on a loaded skill (create_skill) sees it. */
  private loadSkill?: (id: string) => void;
  /** The run's trajectory (model inputs, answers, tool observations), recorded as the built-in loop records it. */
  private trajectory?: ExternalAgentTrajectory;
  /** The run's turn and idle deadlines, as the built-in loop keeps them. */
  private deadlines?: RunDeadlines;
  private lastProgressAt = Date.now();
  private lastProgressSource = "setup";
  /** Waits begun before the deadlines exist (an approval asked while the run is set up). */
  private pendingWaits = 0;
  /** Whether this run's gateway was actually given the queue's pull. Set where
   *  the wiring decision is made, and read back by `deliversPendingUserMessages`. */
  private pendingUserMessagesWired = false;

  constructor(private readonly config: JiuwenSwarmAgentConfig, private readonly options: NativeAgentOptions) {}

  subscribe(listener: Listener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  abort(): void {
    this.controller.abort();
  }

  /** The run waits on something outside it (an approval): its deadlines stand still meanwhile. */
  beginExternalWait(): () => void {
    if (this.deadlines) return this.deadlines.beginWait();
    this.pendingWaits += 1;
    if (this.pendingWaits === 1) this.options.onIdleDeadlinePaused?.(true);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.pendingWaits = Math.max(0, this.pendingWaits - 1);
      if (this.pendingWaits === 0 && !this.deadlines) this.options.onIdleDeadlinePaused?.(false);
    };
  }

  /** No transcript to hand back: this backend runs the whole task inside an
   *  external Swarm process, so the messages a turn built exist only over there
   *  and never reach this one. An empty answer is the truth — the alternative,
   *  inventing a history from the event stream, would put fabricated tool
   *  results in front of the next turn. A stopped answer therefore keeps its
   *  written text but not the tools it ran, which is what this backend can
   *  honestly offer. */
  partialHistory(): [] {
    return [];
  }

  /** Whether this run will actually pull pressed messages at a turn boundary.
   *
   *  The gateway wires the pull only when Swarm's own sub-agents are off: with
   *  them on, those children make their model calls through this same gateway,
   *  and a sentence the reader pressed ↑ on would land in a child's request
   *  instead of the answer they were watching. The condition is built from this
   *  run's own configuration inside `execute`, so it is recorded there and read
   *  back here rather than re-derived by the caller from the executor's name.
   *
   *  Before `execute` has decided, the answer is `false`: nothing has been wired
   *  yet, and a caller that wrote a message on the strength of a plan would put
   *  it in a transcript no loop reads. */
  deliversPendingUserMessages(): boolean {
    return this.pendingUserMessagesWired;
  }

  async prompt(text: string): Promise<void> {
    await this.execute(text);
  }

  private readonly fallbackCalls = new Map<string, { skillId: string; toolName: "read_skill" | "read_skill_resource" }>();

  private emit(event: AgentEvent): void {
    if (event.type === "tool_execution_start" && this.usesJiuwenSwarmSkills()
      && (event.toolName === "read_skill" || event.toolName === "read_skill_resource")
      && typeof event.args.skillId === "string" && this.enabledSkillIds.has(event.args.skillId)) {
      this.fallbackCalls.set(event.toolCallId, { skillId: event.args.skillId, toolName: event.toolName });
    }
    if (event.type === "tool_execution_end") {
      const fallback = this.fallbackCalls.get(event.toolCallId);
      this.fallbackCalls.delete(event.toolCallId);
      if (fallback && !event.isError) this.emit({ type: "skill_fallback", fallback: { ...fallback, stage: "used", reason: "compatibility-reader" } });
    }
    this.markProgress(`agent:${event.type}`);
    const evidence = this.trajectory?.evidence(event as { type: string; responseId?: unknown; turn?: unknown });
    const tagged = evidence ? { ...event, evidence } as AgentEvent : event;
    for (const listener of this.listeners) listener(tagged);
  }

  private markProgress(source: string): void {
    this.lastProgressAt = Date.now();
    this.lastProgressSource = source;
    this.deadlines?.progress();
  }

  private logGatewayProgress(phase: string, gateway: ModelGateway): void {
    console.info(`[gateway-progress] ${JSON.stringify({ phase, sessionId: this.options.sessionId,
      agentId: this.options.versioning?.agentId, idleMs: Date.now() - this.lastProgressAt,
      lastProgressSource: this.lastProgressSource, activeModelRequests: gateway.diagnostics() })}`);
  }

  async execute(text: string): Promise<{ finalMessages: Awaited<ReturnType<NativeAgentHandle["execute"]>>["finalMessages"] }> {
    if (this.executed) throw new Error("Agent handle has already been executed");
    this.executed = true;
    // [SD-PERF] api agent-build enter: first-chat S5.3 (context store,
    // plugin scope, tool registry, skills, bridge, model gateway) opens at
    // execute(). The construction below runs inside this try/finally so a
    // build-phase throw (plugin scope, skills, registry, bridge, gateway)
    // still closes the pair with its real elapsed — the alternative was a
    // finally the construction-failure path never reached, whose guard was
    // therefore dead code and the enter dangled as a judged hang (W25).
    const sdPerfBuildStarted = Date.now();
    sdPerfApi("agent-build", "enter", 0);
    let agentBuildClosed = false;
    try {
    // `this.options.pendingUserMessages` is consumed by the model gateway
    // (below), which is this backend's turn boundary. The native loop owns its
    // own boundaries and pulls the same channel in between two turns; this
    // backend hands the whole run to JiuwenSwarm's loop, but every task model
    // call that loop makes arrives at the gateway first, so "between two
    // turns" is observable here after all — it is the moment a request has been
    // sent and not yet answered.
    //
    // It is not wired when Swarm's own sub-agents run: they share this gateway,
    // and a sentence the reader pressed ↑ on belongs to the conversation the
    // run is having, not to a child that never saw it. Without the channel the
    // messages stay in the queue with their press still recorded, and the next
    // run of this session takes them in at its first boundary.
    const runtimeOptions = await this.skillRuntimeOptions();
    const durable = new DurableContextStore({
      history: this.options.gatewayHistory,
      ...(this.options.runContract ? { runContract: this.options.runContract } : {}),
      skills: runtimeOptions.skills ?? [],
    });
    const eagerToolNames = new Set(this.options.eagerToolNames ?? []);
    if ((this.config.planning ?? "todo") === "update_plan") eagerToolNames.add("update_plan");
    const deferTool = toolDeferral(eagerToolNames);
    const plugins = await startPluginScope(runtimeOptions, durable, this.controller.signal, undefined, deferTool);
    const trajectory = new ExternalAgentTrajectory(this.options);
    this.trajectory = trajectory;
    // The same registry the native loop dispatches through: output guard, detail sanitisation,
    // neutralised untrusted content, loop protection, the standard error shape.
    // Recovery multiplexes several source/tool identities through one tool. Enforce
    // approval at dispatch with the concrete identity, never an adapter-wide
    // remembered grant for the generic mcp_recovered_call name.
    const mcpReadiness = runtimeOptions.mcpReadiness;
    const registryOptions: NativeAgentOptions = mcpReadiness ? {
      ...runtimeOptions,
      mcpReadiness: {
        ...mcpReadiness,
        invoke: async (sourceId, toolId, input, signal, toolCallId) => {
          signal?.throwIfAborted();
          const resource = `mcp__${sourceId.replace(/[^A-Za-z0-9_-]/g, "_")}__${toolId.replace(/[^A-Za-z0-9_-]/g, "_")}`;
          const release = this.beginExternalWait();
          let decision: "allow_once" | "allow_matching" | "deny";
          try {
            decision = await this.options.requestApproval?.({
              description: { kind: "mcp-tool", recovered: true, sourceId, toolId },
              resource, summary: `Call repaired MCP tool ${sourceId}/${toolId}`, toolCallId,
            }, signal) ?? "deny";
          } finally { release(); }
          signal?.throwIfAborted();
          if (decision === "deny") throw new Error(`MCP recovery approval denied: ${sourceId}/${toolId}`);
          return mcpReadiness.invoke(sourceId, toolId, input, signal, toolCallId);
        },
      },
    } : runtimeOptions;
    const registry = createToolRegistry(registryOptions, plugins, durable, {
      deferTool,
      onProgress: (call, chunk) => this.emit({ type: "tool_execution_progress", toolCallId: call.id, toolName: call.name, chunk }),
      ...(trajectory.enabled ? { recordResult: (input) => trajectory.observe(input as never) } : {}),
    });
    const tools = new Map(registry.values().map((tool) => [tool.name, tool]));
    registry.promoteForRequest(text);
    // Register discovery even when only executor-owned tools are deferred on the first model request.
    tools.set(TOOL_SEARCH_NAME, { ...TOOL_SEARCH_SPEC, label: "Tool search" } as unknown as AgentTool);
    // The components a turn's state snapshot is checkpointed against. They exist only once the
    // registry and the plugin scope do, which is why this is wired here rather than at construction.
    trajectory.useStateProviders({
      providers: [
        stateProvider("context.durable", () => durable.snapshot()),
        stateProvider("tools", () => ({ snapshot: registry.snapshot(), promptSections: registry.promptSections(), specs: registry.visibleSpecs() })),
        ...plugins.contributions.flatMap((item) => item.stateProviders),
      ],
      scope: this.options.sessionId,
      signal: this.controller.signal,
    });
    // With JiuwenSwarm's own todo tools the model does not also get ours. Only in place of ours: a run whose Plan
    // plugin is switched off has no update_plan, and then no planning tool of either kind.
    const jiuwenSwarmPlans = (this.config.planning ?? "todo") === "todo" && Boolean(this.options.planStore) && tools.has("update_plan");
    if (jiuwenSwarmPlans) tools.delete("update_plan");
    // Web search and page fetching are JiuwenSwarm's own when its tools are in use and the run has not asked for
    // ScienceDiscovery's, but only in place of ours: a run without web_search or web_fetch (Web access unchecked for
    // the Session) must not get JiuwenSwarm's either. When ScienceDiscovery owns the Web tools, JiuwenSwarm's are
    // always hidden: the model uses ours, whose engines, settings, cache and audit ScienceDiscovery controls.
    const allJiuwenSwarmTools = (this.config.tools ?? "jiuwenswarm") === "jiuwenswarm";
    const jiuwenSwarmWebTools = allJiuwenSwarmTools && (this.config.webTools ?? "jiuwenswarm") === "jiuwenswarm";
    const hiddenWebTools = allJiuwenSwarmTools
      ? jiuwenSwarmWebTools
        ? Object.entries(JIUWENSWARM_NATIVE_WEB_TOOLS).flatMap(([ours, theirs]) => tools.has(ours) ? [] : theirs)
        : Object.values(JIUWENSWARM_NATIVE_WEB_TOOLS).flat()
      : [];
    if (jiuwenSwarmWebTools) for (const name of Object.keys(JIUWENSWARM_WEB_TOOLS)) tools.delete(name);
    // With JiuwenSwarm's own sub-agent tools the model does not also get ours: those sub-agents run inside
    // JiuwenSwarm, with none of ScienceDiscovery's tools, sandbox, handoff or provenance.
    // [windows-desktop] F6 (gap 1a, 0.B0 审查#5): on an unsandboxed provider those
    // native sub-agent tools are withheld entirely — a JiuwenSwarm-internal agent
    // would bypass ScienceDiscovery's approvals and audit. ScienceDiscovery's own
    // `task` bridge stays available.
    const jiuwenSwarmSubagents = allJiuwenSwarmTools && this.options.unsandboxedExecution !== true
      && (this.config.subagents ?? "task") === "jiuwenswarm" && tools.has("task");
    if (jiuwenSwarmSubagents) tools.delete("task");
    // Recorded where the decision is made, so the caller reads what this run
    // actually wired rather than re-deriving it from the executor's name. A
    // press collected on the strength of a guess would be written into a
    // transcript no loop reads.
    this.pendingUserMessagesWired = this.options.pendingUserMessages !== undefined && !jiuwenSwarmSubagents;
    await this.installSkills(tools, allJiuwenSwarmTools);
    this.loadSkill = (id) => {
      registry.promoteTools(["read_skill", ...(id === "skill-creator" ? ["create_skill"] : [])]);
      void registry.execute({ id: randomUUID(), name: "read_skill", args: { skillId: id } } as never, this.controller.signal)
        .catch(() => undefined);
    };
    const bridgeToken = randomUUID();
    const announcements = new ToolAnnouncements();
    const transcript = new Transcript();
    const bridge = await startBridge(registry, tools, bridgeToken, this.controller.signal, (event) => this.emit(event), announcements, transcript,
      this.config.toolAnnouncementTimeoutMs, (error) => {
        // A tool said the run cannot continue. It arrived on the bridge's HTTP
        // handler, a different task from the one awaiting the model, so nothing
        // there can throw into this run: record it and stop the stream, and
        // `execute` reports it. Without this the bridge turned it into a tool
        // result and the model carried on (#1765).
        this.fatalToolError ??= error;
        this.controller.abort();
      });
    // JiuwenSwarm only speaks OpenAI chat completions; the model itself may not (see the gateway).
    const policy = resolveModelClientPolicy();
    // Resolve one authoritative input budget from the model facts upstream
    // already selected (AgentConfig.contextWindow) and the output reserve.
    // Read the effective window first (env override > AgentConfig > default) so a
    // window smaller than the output policy gets a quarter-window reserve, and
    // clamp the actual request output budget to that same reserve.
    const configuredWindow = this.options.config.contextWindow;
    const windowProbe = resolveContextBudget(process.env, {
      ...(configuredWindow !== undefined ? { modelContextTokens: configuredWindow } : {}),
      outputReserveTokens: 1,
    });
    const effectiveWindow = windowProbe.modelContextTokens!;
    const outputReserveTokens = windowProbe.sources?.outputReserveTokens === "env"
      ? windowProbe.outputReserveTokens!
      : policy.maxTokens >= effectiveWindow
        ? Math.max(1, Math.floor(effectiveWindow / 4))
        : policy.maxTokens;
    const contextBudget = resolveContextBudget(process.env, {
      ...(configuredWindow !== undefined ? { modelContextTokens: configuredWindow } : {}),
      outputReserveTokens,
    });
    policy.maxTokens = Math.min(policy.maxTokens, contextBudget.outputReserveTokens!);
    const endpoint = modelEndpointFor(this.options);
    await trajectory.start({
      executor: "jiuwenswarm",
      model: {
        model: endpoint.model, apiProtocol: endpoint.apiProtocol, apiVariant: endpoint.apiVariant,
        provider: `${new URL(endpoint.baseUrl).origin}${new URL(endpoint.baseUrl).pathname}`,
        policy, thinkingMode: endpoint.thinkingMode, thinkingEffort: endpoint.thinkingEffort,
      },
      tools: [...tools.values()].map((tool) => ({ name: tool.name, description: tool.description, parameters: tool.parameters })),
      config: { planning: this.config.planning ?? "todo", prompt: this.config.prompt ?? "replace", tools: this.config.tools ?? "jiuwenswarm", skills: this.config.skills ?? "jiuwenswarm", subagents: this.config.subagents ?? "task" },
    }).catch((error: unknown) => console.warn(`[jiuwenswarm-agent] trajectory not recorded: ${error instanceof Error ? error.message : String(error)}`));
    const modelGateway = await startModelGateway(endpoint, policy, this.controller.signal, this.config.modelStreamer,
      trajectory.enabled ? {
        request: (input) => trajectory.modelRequest(input),
        // The gateway names each call before it sends it and passes the identity back here, so this
        // call's record carries its own id even when another call is in flight (#1133).
        completed: (turn, history, call) => trajectory.modelCompleted(turn, history, call),
      } : undefined,
      { toolPolicy: this.options.toolPolicy, exposeTools: (incoming, systemPrompt) => {
          // Swarm-native subagents and housekeeping do not have our discovery bridge.
          if (!incoming.some((tool) => tool.name === TOOL_SEARCH_NAME)) return { tools: incoming, systemPrompt };
          registry.discoverExternalTools(incoming.filter((tool) => !tools.has(tool.name) && !ALWAYS_VISIBLE_NATIVE_TOOLS.has(tool.name)));
          const visible = new Set(registry.visibleSpecs().map((tool) => tool.name));
          const exposed = incoming.filter((tool) => {
            const managed = tools.has(tool.name) || registry.deferredNames().has(tool.name);
            return !managed || visible.has(tool.name) || tool.name === TOOL_SEARCH_NAME;
          });
          const exposedNames = new Set(exposed.map((tool) => tool.name));
          registry.setExecutorVisibleToolNames(exposedNames);
          const scopedPrompt = systemPrompt.replace(this.workspacePrompt(tools), () => this.workspacePrompt(tools, exposedNames));
          return {
            deferredToolNames: incoming.filter(tool => registry.deferredNames().has(tool.name)).map(tool => tool.name),
            tools: exposed.map((tool) => (allJiuwenSwarmTools || jiuwenSwarmPlans) && !tools.has(tool.name) ? compactNativeTool(tool) : tool),
            systemPrompt: [scopedPrompt, ...registry.promptSections()].filter(Boolean).join("\n\n"),
          };
        },
        progress: () => this.markProgress("model:upstream"), beforeTurn: () => this.emit({ type: "turn_start" }),
        onRequest: ({ tools: visible, systemPrompt, responseId, deferredToolNames }) => this.emit({
          type: "model_input", metrics: measureModelInput(systemPrompt, visible, new Set(deferredToolNames), this.usesJiuwenSwarmSkills() ? this.sdkSkillCatalog().length : (this.options.skills?.length ?? 0), responseId),
        }),
        onUsage: (usage, budget) => {
          const evidence = budget && usage ? {
            modelContextTokens: budget.modelContextTokens,
            outputReserveTokens: budget.outputReserveTokens,
            ...(budget.windowTokens !== undefined ? { windowTokens: budget.windowTokens } : {}),
            maxInputTokens: budget.maxInputTokens,
            estimatedInputTokens: budget.estimatedInputTokens,
            actualInputTokens: usage.inputTokens,
            deviationTokens: usage.inputTokens - budget.estimatedInputTokens,
            deviationRatio: usage.inputTokens / budget.estimatedInputTokens,
            sources: budget.sources ?? { modelContextTokens: "default" as const, outputReserveTokens: "default" as const },
          } : undefined;
          this.usage.record(usage, evidence);
        },
        onToolBatch: calls => announcements.registerBatch(calls.filter(call => tools.has(call.name))),
        ...(this.options.turnReviewFeedback ? { turnReviewFeedback: this.options.turnReviewFeedback } : {}),
        // Live review feedback belongs to the run's own model requests, not to
        // Swarm sub-agents, which share this gateway.
        ...(this.options.takeReviewFeedback && !jiuwenSwarmSubagents
          ? { takeReviewFeedback: this.options.takeReviewFeedback } : {}),
        ...(this.options.reviewFeedbackDelivered && !jiuwenSwarmSubagents
          ? { reviewFeedbackDelivered: this.options.reviewFeedbackDelivered } : {}),
        // JiuwenSwarm's own history cannot be written, so each task request
        // re-attaches every steer the user sent during this run.
        steerHistory: () => (this.options.steer?.all() ?? []).map((entry) => ({
          id: entry.message.id, content: entry.promptContent ?? entry.message.content,
        })),
        onSteerApplied: ids => this.options.steer?.applied(ids),
        // The queue's turn boundary on this backend. Withheld for the same
        // reason as the recovery boundary below: Swarm's own sub-agents make
        // their model calls through this same gateway, and a sentence the
        // reader pressed ↑ on would land in a child's request.
        //
        // Recorded in this run's transcript at the same moment the gateway
        // injects it into the request. The gateway's own copy only ever reaches
        // the model; this one is what `finalMessages` carries, and therefore
        // what the next run's `modelContext` reads. A run that never recorded
        // it leaves the tool work without the sentence that followed it, so the
        // next turn is told the sentence came before the tools it followed.
        ...(this.options.pendingUserMessages && !jiuwenSwarmSubagents
          ? {
            pendingUserMessages: () => {
              const arriving = this.options.pendingUserMessages!() as unknown as Array<Record<string, unknown>>;
              for (const message of arriving) transcript.userMessage(message);
              return arriving;
            },
          }
          : {}),
        // Holding a rejected request for the client's renewed token is a wait
        // outside the run, so a nearly spent turn budget cannot end it.
        beginExternalWait: () => this.beginExternalWait(),
        // Only the run's own instance has the output-recovery boundary; JiuwenSwarm's sub-agents do not.
        recoversWithheldCalls: !jiuwenSwarmSubagents,
        // A call that leaves out an argument its tool cannot run without is withheld and re-issued
        // by the model, instead of the run carrying a failed card for a call that never ran.
        requiredArguments: requiredArgumentsOf(registry.values()) },
      this.options.resolveModelToken,
      this.options.modelTokenRenewalWaitMs,
      {
        modelContextTokens: contextBudget.modelContextTokens!,
        outputReserveTokens: contextBudget.outputReserveTokens!,
        ...(contextBudget.windowTokens === undefined ? {} : { windowTokens: contextBudget.windowTokens }),
        ...(contextBudget.sources === undefined ? {} : { sources: contextBudget.sources }),
      });
    const deadlines = new RunDeadlines(this.options.runTimeoutMs ?? DEFAULT_AGENT_TURN_TIMEOUT_MS,
      this.options.runIdleTimeoutMs ?? DEFAULT_AGENT_IDLE_TIMEOUT_MS, () => {
        this.logGatewayProgress(`${deadlines.expired ?? "unknown"}_deadline_expired`, modelGateway);
        this.controller.abort();
      }, (paused) => this.options.onIdleDeadlinePaused?.(paused));
    this.deadlines = deadlines;
    for (let wait = 0; wait < this.pendingWaits; wait += 1) deadlines.beginWait();
    deadlines.start();
    this.markProgress("run_started");
    // [SD-PERF] api agent-build done: S5.3 closes right before the first turn
    // is streamed (everything above is per-run construction, not model time).
    // The flag marks the pair closed; the finally right below emits it —
    // construction-failure paths reach the SAME finally with the flag still
    // false and emit there instead, so both shapes close exactly once and
    // no dangling enter survives a failed build.
    sdPerfApi("agent-build", "done", Date.now() - sdPerfBuildStarted);
    agentBuildClosed = true;
    const progressTimer = process.env.SCIENCE_AGENT_TRACE_GATEWAY_PROGRESS === "1"
      ? setInterval(() => this.logGatewayProgress("heartbeat", modelGateway), 30_000) : undefined;
    progressTimer?.unref();
    try {
      const finalText = await this.stream(text, tools, bridge.url, bridgeToken, announcements, transcript, modelGateway, jiuwenSwarmPlans, jiuwenSwarmSubagents, hiddenWebTools);
      this.controller.signal.throwIfAborted();
      // An unrecovered partial answer must never be reported as completed.
      if (modelGateway.lastTurn()?.truncated) {
        this.emit({ type: "turn_truncated" } as never);
        throw new Error("Swarm ended with an unrecovered output limit");
      }
      // Nor may a run end on a response whose tool calls were withheld for invalid arguments.
      if (modelGateway.lastFailure()) throw new Error("Swarm ended on withheld tool calls");
      return {
        finalMessages: [{ role: "user", content: text }, ...transcript.finish(finalText).map((message) => modelGateway.restore(message))] as never,
      };
    } catch (error) {
      // Keep "timeout" in these errors: classifySubagentFailure matches /timeout/i for a sub-agent's timed_out status.
      if (deadlines.expired) throw deadlines.error();
      // Before the generic exits: this run stopped on an unanswered question,
      // and "cancelled" would lose what it stopped on.
      if (this.fatalToolError) throw this.fatalToolError;
      if (this.approvalDeliveryError) throw this.approvalDeliveryError;
      if (this.controller.signal.aborted) throw new Error("Agent run cancelled");
      const modelFailure = modelGateway.lastFailure();
      if (modelFailure) throw new Error(
        `Model returned invalid tool arguments (tools: ${modelFailure.tools.join(", ") || "unknown"})${modelFailure.recoveryAttempts
          ? ` after ${modelFailure.recoveryAttempts} recovery attempts` : ""}; gateway request ${modelFailure.requestId}`,
        { cause: error },
      );
      const last = modelGateway.lastTurn();
      if (last?.truncated) {
        const detail = { code: "output_recovery_exhausted", kind: last.toolCalls ? "tool_arguments"
          : last.text.trim() ? "partial_answer" : "reasoning_only", maxTokens: policy.maxTokens,
          recoveryAttempts: last.recoveryAttempts ?? 0, currentTurnToolsExecuted: false,
          priorArtifactsPreserved: true };
        throw new Error(`Output limit recovery stopped: ${JSON.stringify(detail)}. Inspect existing artifacts before delegating again.`, { cause: error });
      }

      console.warn(`[jiuwenswarm-agent] run of ${this.options.sessionId} failed: ${error instanceof Error ? error.message : String(error)}`);
      if (error instanceof Error) {
        const cause = error.cause as { name?: string; code?: string; message?: string } | undefined;
        console.warn(`[jiuwenswarm-agent] transport diagnostic: ${JSON.stringify({ name: error.name, stack: error.stack, cause: cause && { name: cause.name, code: cause.code, message: cause.message } })}`);
      }
      throw error;
    } finally {
      // Component cleanup for the stream section. The agent-build pair is
      // NOT closed here: this finally only runs post-construction (the flag
      // is already true), so the pair's closure lives in the OUTER finally
      // below, which both paths reach.
      if (progressTimer) clearInterval(progressTimer);
      deadlines.stop();
      await bridge.close();
      await modelGateway.close();
      // The recorder drains/closes in its own queue. Cancellation must not wait for that queue.
      const draining = trajectory.finish().catch((error: unknown) => console.warn(`[jiuwenswarm-agent] trajectory not committed: ${error instanceof Error ? error.message : String(error)}`));
      await waitForRecording(draining, this.controller.signal).catch(() => undefined);
      await plugins.dispose();
    }
    } finally {
      // [SD-PERF] agent-build pair closure: the construction-failure path
      // lands here with the flag still false (the happy path set it above);
      // the pair closes with the real elapsed either way, exactly once.
      if (!agentBuildClosed) sdPerfApi("agent-build", "done", Date.now() - sdPerfBuildStarted);
    }
  }

  private usesJiuwenSwarmSkills(): boolean {
    return (this.config.skills ?? "jiuwenswarm") === "jiuwenswarm"
      && (this.config.tools ?? "jiuwenswarm") === "jiuwenswarm";
  }

  /** Filter before plugins register readers, resources and skill-dependent tools. */
  private async skillRuntimeOptions(): Promise<NativeAgentOptions> {
    const skills = this.options.skills ?? [];
    // [SD-PERF] api skills-list: first-chat S5.3a, an independent HTTP round
    // trip to the jw adapter — timed apart from agent-build so a slow jw and
    // a slow api side each keep their own attribution. The pair is emitted
    // unconditionally (elapsed 0 on the no-jw-skills early exit and when no
    // skill work exists): the pair's presence is what keeps the verdict
    // layer's chatStarted semantics honest — once a chat ran, a MISSING pair
    // reads as a hang, so every path that legitimately skips the jw round
    // trip must still close its own pair (W25 discipline).
    const sdPerfSkillsListStarted = Date.now();
    sdPerfApi("skills-list", "enter", 0);
    try {
      if (!this.usesJiuwenSwarmSkills()) {
        this.enabledSkillIds = new Set(skills.map((skill) => skill.id));
        return this.options;
      }
      if (!skills.length && !this.options.inheritGlobalSdkSkills) return this.options;
      // A failed read must not silently turn off skills or bypass the global switches.
      const installed = await listJiuwenSwarmSkills(this.config, this.controller.signal);
      if (this.options.inheritGlobalSdkSkills) {
        this.globalSdkSkills = installed.filter((skill) => skill.enabled)
          .map((skill) => ({ id: skill.skillId, name: skill.name, description: typeof skill.description === "string" ? skill.description : "", source: skill.source }));
      }
      const installedById = new Map(installed.flatMap((skill) => skill.skillId ? [[skill.skillId, skill] as const] : []));
      this.enabledSkillIds = new Set(skills.filter((skill) => {
        const existing = installedById.get(skill.id);
        if (existing) return existing.enabled;
        // Bundled research skills default on; legacy Idea Tree roles require an explicit SDK switch.
        // Managed Desktop packages still require explicit enable; Library references
        // and non-Desktop runs retain first-use import.
        return !DEFAULT_DISABLED_BUNDLED_SKILL_IDS.includes(skill.id)
          && (BUNDLED_SKILL_IDS.some((id) => id === skill.id)
            || this.config.skillSelection !== "desktop" || skill.importOnRun === true);
      }).map((skill) => skill.id));
      return { ...this.options, skills: skills.filter((skill) => this.enabledSkillIds.has(skill.id)) };
    } finally {
      sdPerfApi("skills-list", "done", Date.now() - sdPerfSkillsListStarted);
    }
  }

  /**
   * With JiuwenSwarm's skill mechanism, the run's skills are installed there and the model loads them with its
   * `skill_tool`; retain ScienceDiscovery's skill readers as a fallback when JiuwenSwarm's loader fails.
   * The product prompt catalogs only skills that could not be installed, avoiding duplicate listings.
   */
  private async installSkills(tools: Map<string, AgentTool>, allJiuwenSwarmTools: boolean): Promise<void> {
    const skills = this.options.skills ?? [];
    const root = this.options.skillPackagesRoot;
    // [SD-PERF] api skills-import: first-chat S5.3c, the second independent
    // HTTP round trip to the jw adapter (skills.import_local). The pair is
    // emitted unconditionally — including the early-exit paths below (no
    // jw skill mechanism, no read_skill tool): once a chat ran, a MISSING
    // pair reads as a hang, and "this stack has no skill staging" is not a
    // hang, it is a 0ms no-op (W25 discipline).
    const sdPerfSkillsImportStarted = Date.now();
    sdPerfApi("skills-import", "enter", 0);
    if (!this.usesJiuwenSwarmSkills() || !allJiuwenSwarmTools || !root || !tools.has("read_skill")) {
      sdPerfApi("skills-import", "done", Date.now() - sdPerfSkillsImportStarted);
      return;
    }
    const skillsToStage = skills.filter((skill) => this.enabledSkillIds.has(skill.id));
    // nothing to stage still closes the pair at ~0ms — "no import work this
    // run" is not a hang.
    try {
      const imported = skillsToStage.length
        ? await importSkillsToJiuwenSwarm(this.config, skillsToStage.map(({ hash, id }) => ({ hash, id })), root, this.controller.signal, fallback => this.emit({ type: "skill_fallback", fallback }))
        : new Map<string, string>();

      for (const [id, name] of imported) {
        this.skillNames.set(id, name);
        this.skillIds.set(name, id);
      }
    } finally {
      sdPerfApi("skills-import", "done", Date.now() - sdPerfSkillsImportStarted);
    }
  }

  /** A tool's description as JiuwenSwarm's model reads it: skills it loads with skill_tool, under their names there. */
  private describe(tool: AgentTool): string {
    const creator = this.skillNames.get("skill-creator");
    return creator && tool.name === "create_skill"
      ? tool.description.replace("load skill-creator with read_skill", `load the ${creator} skill with skill_tool`)
      : tool.description;
  }

  /** A JiuwenSwarm call that loaded one of the run's skills counts as loading it here. */
  private recordSkillLoad(call: { args: unknown; name: string; failed: boolean }): void {
    if (call.failed || !this.loadSkill) return;
    const id = skillLoadedBy(call, this.skillIds);
    if (id) this.loadSkill(id);
  }

  /**
   * JiuwenSwarm's permission engine stopped a call and asks: put it to the user as a ScienceDiscovery approval and
   * send the answer back. The run waits in JiuwenSwarm meanwhile. Without a way to ask, the call is denied.
   */
  private answerApproval(question: ApprovalQuestion): void {
    // A stale adapter must not mint a generic recovery grant. Concrete recovery
    // approval is checked inside the bridge even if its engine caches a decision.
    const ask = question.toolName === "mcp_recovered_call" ? undefined : this.options.requestApproval;
    // A stable resource for a tool whose native equivalent always checks one fixed resource (run_shell and
    // the rest of JIUWENSWARM_APPROVAL_RESOURCE), so a standing grant applies here too. Any other tool the
    // adapter matched to its call is named by the tool itself: JiuwenSwarm's own question text ("mcp_sci_…
    // （当前模式默认需确认） > 选择「会话内记住」…") is internal wording that the card would show verbatim.
    const resource = (question.toolName && (JIUWENSWARM_APPROVAL_RESOURCE.get(question.toolName) ?? question.toolName))
      ?? question.resource ?? question.summary ?? "tool call";
    // What the user is actually approving: the command or arguments the tool would run. `summary` is the only
    // place JiuwenSwarm puts them, and the structured card replaces that sentence, so keep them as fields.
    const detail = approvalCallDetail(question);
    // A human can take arbitrarily long to answer; that wait must not itself look "stalled".
    const release = this.beginExternalWait();
    const description = question.toolName === "run_shell" && detail
      ? { kind: "shell" as const, command: detail }
      : { ...(detail ? { detail } : {}), kind: "tool-call" as const,
          ...(question.toolName ? { toolName: question.toolName } : {}) };
    const decided = (ask
      ? ask({ description,
        resource, summary: question.summary ?? question.resource ?? "tool call",
        ...(question.toolCallId ? { toolCallId: question.toolCallId } : {}) }, this.controller.signal)
      : Promise.resolve("deny" as const));
    void decided.catch((error: unknown) => {
      // The wait itself decided the run cannot continue — nobody answered. This
      // used to fall through to "deny", which is a *decision*: JiuwenSwarm
      // resumed, the tool was skipped, and the run could still reach
      // `completed` with no attribution. Answering the question is exactly what
      // must not happen here, so the error is carried to `execute` and the run
      // stops instead. Checked before the delivery path below, which reports a
      // failed *answer* — that is a different thing from a wait that expired.
      if (isFatalToolError(error)) {
        this.fatalToolError ??= error;
        // Abort as well: the adapter is now waiting on an answer that will
        // never come, and the stream has to be torn down before `execute` can
        // report the failure. The delivery handler below sees the abort and
        // leaves `approvalDeliveryError` alone.
        this.controller.abort();
        throw error;
      }
      return "deny" as const;
    }).then(async (decision) => {
      // ScienceDiscovery owns permission grants; the external engine must not
      // cache one of its own. `allow_matching` would teach JiuwenSwarm's engine
      // to answer the next matching call without asking SD — including a later
      // high-risk command, which Auto must still put to the user. The grant is
      // already stored here, so SD answers the next question silently anyway.
      const forwardedDecision = decision === "allow_matching" ? "allow_once" : decision;
      for (let attempt = 0; ; attempt += 1) {
        this.controller.signal.throwIfAborted();
        let response: Response;
        try {
          response = await (this.config.fetch ?? fetch)(`${this.config.adapterUrl}/agent/approvals/${encodeURIComponent(question.id)}`, {
            method: "POST",
            signal: AbortSignal.any([this.controller.signal, AbortSignal.timeout(10_000)]),
            headers: { "content-type": "application/json", ...(this.config.adapterToken ? { authorization: `Bearer ${this.config.adapterToken}` } : {}) },
            body: JSON.stringify({ decision: forwardedDecision }),
          });
        } catch (error) {
          if (this.controller.signal.aborted || attempt >= 2) throw error;
          const cause = (error as { cause?: { code?: string } })?.cause;
          console.warn(`[jiuwenswarm-agent] approval transport retry ${attempt + 1}/2 question=${question.id} cause=${cause?.code ?? (error instanceof Error ? error.name : "unknown")}`);
          await new Promise(resolve => setTimeout(resolve, 250 * (attempt + 1)));
          continue;
        }
        if (response.ok) break;
        // Adapter 502 means an uncertain downstream delivery: do not replay it.
        // Only retry HTTP service availability failures using the same decision ID.
        if (![503, 504].includes(response.status) || attempt >= 2) throw new Error(`HTTP ${response.status}`);
        await response.body?.cancel();
        await new Promise(resolve => setTimeout(resolve, 250 * (attempt + 1)));
      }
    }).catch((error) => {
      console.warn(`[jiuwenswarm-agent] could not answer JiuwenSwarm's approval question ${question.id}: ${error instanceof Error ? error.message : String(error)}`);
      if (!this.controller.signal.aborted) {
        this.approvalDeliveryError = new Error("JiuwenSwarm approval delivery failed; the run cannot safely resume.");
        this.controller.abort();
      }
    }).finally(release);
  }

  /** JiuwenSwarm's own web search and fetching, recorded in the memory graph as ours are. Fire and forget. */
  private recordWeb(call: { args: unknown; id: string; name: string; output: string; failed: boolean }): void {
    const record = this.options.recordWebResult;
    if (!record || call.failed) return;
    const result = jiuwenSwarmWebResult(call.name, (call.args ?? {}) as Record<string, unknown>, call.output);
    if (result) void record(call.id, result).catch(() => undefined);
  }

  /** JiuwenSwarm's todo list, as the run's plan: what the plan panel and the API's plan events read. */
  private async recordPlan(store: NonNullable<NativeAgentOptions["planStore"]>, items: Array<{ content: string; status: string }>, toolCallId: string): Promise<void> {
    const plan = items.flatMap(({ content, status }) => {
      const step = content.trim().slice(0, 1_000);
      // A cancelled todo is not part of the plan; the plan knows pending, in progress and completed.
      return step && (status === "pending" || status === "in_progress" || status === "completed")
        ? [{ step, status: status as "pending" | "in_progress" | "completed" }] : [];
    }).slice(0, 20);
    try {
      await store.update({ plan }, toolCallId, this.controller.signal);
    } catch (error) {
      console.warn(`[jiuwenswarm-agent] could not record the plan: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  private sdkSkillCatalog(): SessionSkill[] {
    const catalog = new Map<string, SessionSkill>(this.globalSdkSkills.map(skill =>
      [skill.name, { ...skill, loader: "skill_tool" }]));
    for (const skill of this.options.skills ?? []) {
      if (!this.enabledSkillIds.has(skill.id)) continue;
      const name = this.skillNames.get(skill.id) ?? this.globalSdkSkills.find(item => item.id === skill.id)?.name;
      const entry: SessionSkill = { id: skill.id, name: name ?? skill.id, description: skill.description,
        loader: name ? "skill_tool" : "read_skill", source: "sciencediscovery" };
      catalog.set(entry.name, entry);
    }
    return [...catalog.values()];
  }

  private workspacePrompt(tools: Map<string, AgentTool>, visibleToolNames?: ReadonlySet<string>): string {
    const toolNames = new Set(tools.keys());
    const composed = composeSystemPrompt({ ...this.options, runContract: undefined }, toolNames,
      !this.usesJiuwenSwarmSkills() && toolNames.has("read_skill") ? (this.options.skills ?? []).filter((skill) => !this.skillNames.has(skill.id) && this.enabledSkillIds.has(skill.id)) : [],
      [], visibleToolNames).systemPrompt;
    const jiuwenSwarmTools = (this.config.tools ?? "jiuwenswarm") === "jiuwenswarm";
    // With JiuwenSwarm's tools the model is no longer limited to the ones registered here. The rules about web
    // content name JiuwenSwarm's web tools only while those are the tools the model gets.
    const withoutRegisteredOnly = jiuwenSwarmTools
      ? composed.replace("Use only the registered workspace tools. ", "") : composed;
    const prompt = jiuwenSwarmTools && (this.config.webTools ?? "jiuwenswarm") === "jiuwenswarm"
      ? Object.entries(JIUWENSWARM_WEB_TOOLS).reduce((text, [mine, theirs]) => text.replaceAll(mine, theirs), withoutRegisteredOnly)
      : withoutRegisteredOnly;
    return [prompt,
      "Tools whose full schemas are already visible can be called directly; do not search for them again. Before calling a tool listed in <available-deferred-tools>, fetch its schema with tool_search(query=\"select:<exact tool name>\"). This requirement applies to tools named in skill instructions, fallback guidance and error messages only when their schemas are not already visible. Discovery never grants permission.",
      omittedMcpPrompt(this.options.mcpReadiness?.summary),
    ].filter(Boolean).join("\n\n");
  }

  private async stream(
    text: string, tools: Map<string, AgentTool>, bridgeUrl: string, bridgeToken: string,
    announcements: ToolAnnouncements, transcript: Transcript, modelGateway: Pick<ModelGateway, "token" | "url" | "lastStreamFailure">,
    jiuwenSwarmPlans = false, jiuwenSwarmSubagents = false, hiddenWebTools: readonly string[] = [],
  ): Promise<string> {
    const { config: model } = this.options;
    const toolNames = new Set(tools.keys());
    // The same system prompt the native loop would send: the model is tuned to it.
    // The run contract changes every turn; it is sent apart and put last, so that what comes before it is the
    // same on every request (and can be cached by the provider).
    // Skills installed in JiuwenSwarm are listed by its prompt; the product prompt lists only those that were not.
    const composed = this.workspacePrompt(tools);
    const runContract = this.options.runContract ? formatRunContract(this.options.runContract) : undefined;
    // Appended after JiuwenSwarm's own prompt, its todo section already says how to plan; only when its prompt is
    // replaced does the model need to be told about the todo tools here.
    const keepJiuwenSwarmPrompt = (this.config.prompt ?? "replace") === "prepend";
    const allJiuwenSwarmTools = (this.config.tools ?? "jiuwenswarm") === "jiuwenswarm";
    const jiuwenSwarmWebTools = allJiuwenSwarmTools && (this.config.webTools ?? "jiuwenswarm") === "jiuwenswarm";
    // workspacePrompt already names the Web tools this run actually gets.
    const ours = composed;
    const hostRule = this.options.unsandboxedExecution || this.options.githubShell?.execution?.sandbox === "none"
      ? DIRECT_TOOLS_SECTION : HOST_TOOLS_SECTION;
    const withHostRule = allJiuwenSwarmTools ? `${ours}\n\n${hostRule}` : ours;
    const replacementSections = keepJiuwenSwarmPrompt ? [] : [
      ...(jiuwenSwarmPlans ? [TODO_PLANNING_SECTION] : []),
      ...(jiuwenSwarmSubagents ? [SUBAGENT_DELEGATION_SECTION] : []),
    ];
    const delegationRule = jiuwenSwarmSubagents ? [] : [toolNames.has("task")
      ? "Delegation for this run uses only the platform task tool. Swarm-native subagent tools are unavailable; ignore any generic instructions recommending them. If task is not visible, discover it with tool_search(query=\"select:task\"); then use task to delegate and collect results."
      : "Delegation is unavailable for this run. Ignore any generic instructions recommending Swarm-native subagent tools; complete the assigned work with the available tools."];
    const systemPromptSeed = this.options.seedModelContext && this.options.gatewayHistory?.length
      ? seedHistoryText(this.options.gatewayHistory) : "";
    const clarificationRule = "Ask clarification questions in a regular assistant message. Include any choices the user needs and end the turn so they can reply in chat.";
    // The rule names the product Web tools, so it is only added when the run actually has one of them.
    const webToolRule = allJiuwenSwarmTools && !jiuwenSwarmWebTools && (toolNames.has("web_search") || toolNames.has("web_fetch"))
      ? [WEB_TOOLS_OURS_SECTION] : [];
    const sessionSkills = this.usesJiuwenSwarmSkills() ? sessionSkillSection(this.sdkSkillCatalog()) : "";
    const systemPrompt = [systemPromptSeed, withHostRule, clarificationRule, ...webToolRule, ...replacementSections, sessionSkills,
      ...(this.options.unsandboxedExecution === true ? [UNSANDBOXED_SUBAGENT_SECTION] : []), ...delegationRule]
      .filter(Boolean).join("\n\n");
    const nativeToolNames = [...(jiuwenSwarmPlans ? JIUWENSWARM_TODO_TOOLS : []), ...(jiuwenSwarmSubagents ? JIUWENSWARM_SUBAGENT_TOOLS : [])];
    const response = await (this.config.fetch ?? fetch)(`${this.config.adapterUrl}/agent/runs`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        ...(this.config.adapterToken ? { authorization: `Bearer ${this.config.adapterToken}` } : {}),
      },
      body: JSON.stringify({
        sessionId: this.options.sessionId,
        runId: this.options.versioning?.trajectoryId,
        agentId: this.options.versioning?.agentId,
        sessionKey: jiuwenSwarmSessionKey(this.options),
        prompt: text,
        systemPrompt,
        systemPromptMode: keepJiuwenSwarmPrompt ? "prepend" : "replace",
        ...(runContract ? { systemPromptTail: runContract } : {}),
        cwd: this.options.workspaceRoot,
        // The adapter's proxy forwards to this loopback gateway, which speaks the model's own protocol.
        model: { model: model.model, baseUrl: modelGateway.url, apiKey: modelGateway.token, provider: "OpenAI" },
        ...(nativeToolNames.length ? { nativeTools: nativeToolNames } : {}),
        jiuwenSwarmTools: allJiuwenSwarmTools ? "all" : "listed",
        hiddenJiuwenSwarmTools: [
          // JiuwenSwarm workswarm0.2.6 registers this name in ask_user_rail.py.
          "ask_user",
          ...(this.usesJiuwenSwarmSkills() ? ["skill_index", "search_skill"] : []),
          ...(allJiuwenSwarmTools ? JIUWENSWARM_HOST_TOOLS : []),
          ...hiddenWebTools,
          ...(!jiuwenSwarmPlans ? JIUWENSWARM_TODO_TOOLS : []),
          ...(!jiuwenSwarmSubagents ? JIUWENSWARM_SUBAGENT_LIFECYCLE_TOOLS : []),
        ],
        // A parent `task` call remains open while its child executes. The
        // parent's active-run deadline pauses for that wait, but JiuwenSwarm's
        // MCP deadline does not; it must outlast the largest allowed child.
        ...((this.options.runTimeoutMs || tools.has("task")) ? { toolTimeoutSeconds: Math.ceil(Math.max(
          this.options.runTimeoutMs ?? 0,
          tools.has("task") ? subagentCapableParentRunTimeoutMs() : 0,
        ) / 1000) } : {}),
        ...(tools.has("configuration") ? { configurationWaitTimeoutSeconds: 24 * 60 * 60 + 60 } : {}),
        tools: [...tools.values()].map((tool) => ({
          name: tool.name, description: this.describe(tool), inputSchema: tool.parameters, approval: approvalFor(tool.name),
        })),
        bridge: { url: bridgeUrl, token: bridgeToken },
      }),
      signal: this.controller.signal,
    });
    if (!response.ok || !response.body) {
      throw new Error(`adapter refused the run: HTTP ${response.status} ${await response.text().catch(() => "")}`.trim());
    }
    const planStore = this.options.planStore;
    const translator = new EventTranslator((event) => this.emit(event), announcements, transcript,
      new Set(nativeToolNames),
      planStore ? (items, toolCallId) => this.recordPlan(planStore, items, toolCallId) : undefined,
      (call) => {
        this.recordWeb(call);
        this.recordSkillLoad(call);
        void this.trajectory?.observe({ call: { args: call.args ?? {}, id: call.id, name: call.name }, content: call.output, isError: call.failed }).catch(() => undefined);
      });
    let finalText = "";
    let failure: string | undefined;
    let receivedTerminal = false;
    for await (const line of ndjson(response.body)) {
      if (receivedTerminal) throw new Error("Swarm adapter sent data after its terminal result");
      this.markProgress("event" in line ? `adapter:${line.event.type}` : "adapter:done");
      if ("event" in line && line.event.type === "permission.required") this.answerApproval(line.event.request as ApprovalQuestion);
      if ("event" in line && line.event.type === "user_input.required") {
        const request = line.event.request as { question?: unknown } | undefined;
        const question = typeof request?.question === "string" ? request.question.trim() : "";
        if (!question) {
          throw new Error("The assistant requested an interactive reply. Please send the clarification as a new chat message.");
        }
        // Publish the question through the normal chat stream and close the adapter's suspended turn.
        const responseId = randomUUID();
        const turn = typeof line.event.turn === "number" ? line.event.turn : 0;
        translator.handle({ type: "assistant.response.started", responseId, turn });
        translator.handle({ type: "assistant.delta", responseId, delta: question });
        translator.handle({ type: "assistant.response.settled", responseId, turn });
        finalText = question;
        receivedTerminal = true;
        break;
      }
      if ("done" in line) {
        receivedTerminal = true;
        finalText = line.done.finalText;
        if (line.done.cancelled || line.done.status === "cancelled") failure ??= "Swarm run was cancelled";
        if (line.done.status === "failed") failure ??= "Swarm run failed without an error event";
        if (line.done.status !== undefined && !["completed", "failed", "cancelled"].includes(line.done.status)) {
          failure ??= "Swarm adapter returned an invalid terminal status";
        }
      }
      else if (line.event.type === "run.failed") {
        failure = String(line.event.error);
        // JiuwenSwarm catches the model exception and reports a fixed string, so the
        // text alone says nothing about the cause. The gateway served that request and
        // classified it: append the class and its request id, but only when the
        // reported text carries no cause of its own — an error that already names a
        // timeout or a credential must not be overwritten by a weaker inference.
        // `aborted` is the gateway's own abort listener, so it means the reader
        // stopped the run; attaching it would describe a cancellation as a fault and
        // invite a retry of work that was deliberately cancelled.
        const stream = modelGateway.lastStreamFailure();
        if (stream && stream.classification !== "aborted" && !namesOwnCause(failure)) {
          const hint = `model stream ${stream.classification}; gateway request ${stream.requestId}` +
            (stream.httpStatus === undefined ? "" : `; http status ${stream.httpStatus}`) +
            (stream.contentPolicy ? "; content policy rejection" : "") +
            (stream.contextWindowExceeded ? "; context window exceeded" : "");
          failure = `${failure}: ${hint}`;
        }
        else if (!namesOwnCause(failure)) {
          // The gateway had no record, so this run did not end on a model stream —
          // a tool or sandbox step failed, or the adapter never reached the model.
          // The adapter classified that failure itself and put the class on this
          // event; carry it as a token the classifier reads back. Only a class this
          // build has wording for is carried: an unknown one would reach the card as
          // an empty title, which is worse than the catch-all it degrades to.
          const reported = reportedFailureCode(line.event.errorCode);
          // The catch-all is not evidence: it is the class the adapter falls back to
          // when it recognised nothing either. Appending it would add a token that
          // changes no code and only lengthens the diagnostic, so the text is left
          // as the adapter reported it.
          if (reported !== undefined && reported !== "semantic-error") {
            failure = `${failure}; adapter failure ${reported}`;
          }
        }
      }
      else translator.handle(line.event);
    }
    if (failure !== undefined) throw new Error(failure);
    if (!receivedTerminal) throw new Error("Swarm adapter stream ended without a terminal result");
    this.usage.finish();
    return finalText;
  }
}

/**
 * The tool calls the adapter says the model made, in order. The bridge runs a tool only when
 * JiuwenSwarm calls it over MCP, which can beat the adapter's own report of the same call to
 * this process. Waiting for that report keeps the run's events in the order the native agent
 * produces them (the response of the model call first, then the tool) and lets the tool run
 * under the id the model gave it.
 */
type ScheduledToolCall = { args: Record<string, unknown>; batch: number; id: string; name: string; seq: number };

class ToolAnnouncements {
  private readonly pending: Array<{ args: unknown; id: string; input: string; name: string }> = [];
  private readonly waiters = new Set<() => void>();
  /** Every call announced so far, in the order the model made them, with the response it belongs to. */
  readonly all: ScheduledToolCall[] = [];
  readonly completedModelBatches = new Map<string, { own: ScheduledToolCall; calls: ScheduledToolCall[] }>();
  private batch = 0;
  private modelBatch = 0;
  readonly failedBeforeBridge = new Set<string>();

  /** A new model response begins: its calls form the next batch. */
  newResponse(): void {
    this.batch += 1;
  }

  /** The gateway knows the whole batch before Swarm can dispatch its first call. */
  registerBatch(calls: ReadonlyArray<Pick<ScheduledToolCall, "args" | "id" | "name">>): void {
    const batch = --this.modelBatch;
    const scheduled = calls.map((call, seq) => ({ ...call, batch, seq }));
    for (const own of scheduled) this.completedModelBatches.set(own.id, { own, calls: scheduled });
  }

  announce(call: { args: unknown; id: string; input: string; name: string }): void {
    if (this.all.some((item) => item.id === call.id)) return;
    this.all.push({ args: (call.args ?? {}) as Record<string, unknown>, batch: this.batch, id: call.id, name: call.name, seq: this.all.length });
    this.pending.push(call);
    for (const wake of [...this.waiters]) wake();
  }

  /** Only an unclaimed call may be completed by the Swarm fallback reporter. */
  failUnclaimed(id: string) {
    const index = this.pending.findIndex((call) => call.id === id);
    if (index < 0) return undefined;
    const [call] = this.pending.splice(index, 1);
    this.failedBeforeBridge.add(id);
    return call;
  }

  /**
   * Take the first announced call with this name whose arguments are the ones JiuwenSwarm passed on.
   * JiuwenSwarm fills schema defaults into the arguments and drops empty arrays and objects, so
   * "the same call" means: every argument the model sent is there unchanged, or was empty and is
   * absent. The caller then runs the tool with the announced (model's own) arguments.
   *
   * An exact match (the same keys and values) always wins over that subset match: a later call with
   * extra optional arguments would otherwise consume an earlier call's announcement, handing the
   * earlier call's id and arguments to the wrong request and leaving the later one unclaimed.
   */
  async claim(name: string, given: Record<string, unknown>, timeoutMs = 5_000):
    Promise<{ args: Record<string, unknown>; id: string; input: string } | undefined> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const exact = this.pending.findIndex((call) => call.name === name && exactCall(call.args as Record<string, unknown>, given));
      const index = exact >= 0 ? exact : this.pending.findIndex((call) => call.name === name && sameCall(call.args as Record<string, unknown>, given));
      if (index >= 0) {
        const [call] = this.pending.splice(index, 1);
        return { args: call!.args as Record<string, unknown>, id: call!.id, input: call!.input };
      }
      const remaining = deadline - Date.now();
      if (remaining <= 0) return undefined;
      await new Promise<void>((resolve) => {
        const wake = () => { this.waiters.delete(wake); clearTimeout(timer); resolve(); };
        const timer = setTimeout(wake, remaining);
        this.waiters.add(wake);
      });
    }
  }
}

type Prepared = ReturnType<ReturnType<typeof createToolRegistry>["prepareBatch"]>;
type Dispatch = Awaited<ReturnType<ReturnType<typeof createToolRegistry>["execute"]>>;

/**
 * Keeps the native loop's scheduling rules when JiuwenSwarm calls the tools of one model response
 * side by side. Per response, the registry decides which calls may overlap (`isConcurrencySafe`;
 * anything not declared safe runs alone) and which are superseded by another call of the same
 * response (batch policies, e.g. two `update_plan`). A call therefore waits for the calls the model
 * made before it that it may not overlap with, in the order the model made them.
 */
class ToolScheduler {
  private readonly prepared = new Map<number, Prepared>();
  private readonly arrived = new Set<string>();
  private readonly finished = new Set<string>();

  constructor(
    private readonly registry: ReturnType<typeof createToolRegistry>,
    private readonly announcements: ToolAnnouncements,
    /** How long to wait for an earlier call that never reaches the bridge. */
    private readonly graceMs = 5_000,
  ) {}

  async run(call: { args: Record<string, unknown>; id: string; name: string }, signal: AbortSignal, started: () => void): Promise<Dispatch> {
    const modelBatch = this.announcements.completedModelBatches.get(call.id);
    const own = modelBatch?.own ?? this.announcements.all.find((item) => item.id === call.id);
    // A call nobody announced (see claim) has no place in an order: run it as it comes.
    if (!own) { signal.throwIfAborted(); started(); return await this.registry.execute(call as never, signal); }
    this.arrived.add(call.id);
    try {
      // Some adapter-only calls have no model batch to register.
      if (!modelBatch) await new Promise((resolve) => setImmediate(resolve));
      const batchCalls = modelBatch?.calls ?? this.announcements.all.filter((item) => item.batch === own.batch);
      let prepared = this.prepared.get(own.batch);
      if (!prepared) {
        prepared = this.registry.prepareBatch(batchCalls.map(({ args, id, name }) => ({ args, id, name })) as never);
        this.prepared.set(own.batch, prepared);
      }
      const exclusive = (item: { args: Record<string, unknown>; id: string; name: string }) =>
        // Fail closed like the native loop: only an explicit "parallel" may overlap.
        prepared!.executionMode?.({ args: item.args, id: item.id, name: item.name } as never) !== "parallel";
      const mine = exclusive(own);
      for (const earlier of batchCalls.filter((item) => item.seq < own.seq && (mine || exclusive(item)))) {
        const deadline = Date.now() + this.graceMs;
        while (!this.finished.has(earlier.id) && !this.announcements.failedBeforeBridge.has(earlier.id)
          && (this.arrived.has(earlier.id) || Date.now() < deadline)) {
          if (signal.aborted) break;
          await new Promise((resolve) => setTimeout(resolve, 10));
        }
      }
      signal.throwIfAborted();
      started();
      return await prepared.execute({ args: call.args, id: call.id, name: call.name } as never, signal);
    } finally {
      this.finished.add(call.id);
    }
  }
}

const isEmptyContainer = (value: unknown) =>
  (Array.isArray(value) && value.length === 0)
  || (value !== null && typeof value === "object" && !Array.isArray(value) && Object.keys(value).length === 0);

function sameCall(announced: Record<string, unknown>, given: Record<string, unknown>): boolean {
  return Object.entries(announced ?? {}).every(([key, value]) =>
    key in given ? JSON.stringify(given[key]) === JSON.stringify(value) : isEmptyContainer(value));
}

/** Exactly the same arguments: no key added and no key dropped. */
function exactCall(announced: Record<string, unknown>, given: Record<string, unknown>): boolean {
  const announcedKeys = Object.keys(announced ?? {});
  const givenKeys = Object.keys(given ?? {});
  return announcedKeys.length === givenKeys.length
    && announcedKeys.every((key) => Object.prototype.hasOwnProperty.call(given, key))
    && sameCall(announced, given);
}

/** A stable spelling of a call, independent of the wire order of its keys. */
function callSignature(name: string, args: unknown): string {
  const canonical = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(canonical);
    if (value !== null && typeof value === "object") {
      return Object.fromEntries(Object.keys(value as Record<string, unknown>).sort()
        .map((key) => [key, canonical((value as Record<string, unknown>)[key])]));
    }
    return value;
  };
  return JSON.stringify([name, canonical(args ?? {})]);
}

/** The model-facing transcript of a run, in the shape the native agent leaves behind. */
class Transcript {
  readonly messages: Array<Record<string, unknown>> = [];
  private text = "";
  private pending: { content: string; tool_calls?: Array<Record<string, unknown>> } | undefined;

  delta(text: string): void {
    this.text += text;
  }

  /** A model call ended; what it said is held until we know whether it also called tools. */
  settled(): void {
    this.flush();
    this.pending = { content: this.text };
    this.text = "";
  }

  toolCall(id: string, name: string, input: string): void {
    this.pending ??= { content: "" };
    (this.pending.tool_calls ??= []).push({ id, type: "function", function: { name, arguments: input } });
  }

  toolResult(id: string, name: string, content: string): void {
    this.flush();
    this.messages.push({ role: "tool", tool_call_id: id, name, content });
  }

  /** A sentence the reader pressed ↑ on, taken in at a turn boundary.
   *
   *  The gateway injects it into the request it is about to send, which is what
   *  reaches the model. Recording it here as well is what makes the next run
   *  read the conversation in the order it actually happened: the pulled
   *  sentence belongs behind the tool results that preceded the boundary, and
   *  `finalMessages` is the only record of this run that says so. Without it
   *  the run's `modelContext` holds the tool work alone, the separately stored
   *  row is replayed in front of it, and the next turn is told the sentence
   *  came before the tools it actually followed.
   *
   *  Flushed first, so it lands behind the assistant turn and tool results the
   *  boundary sits after rather than inside an open tool-call batch. */
  userMessage(message: Record<string, unknown>): void {
    this.flush();
    this.messages.push({ ...message, role: "user" });
  }

  private flush(): void {
    if (!this.pending) return;
    this.messages.push({ role: "assistant", ...this.pending });
    this.pending = undefined;
  }

  /** Close the run. A model call that answered without streaming leaves `finalText` as its answer. */
  finish(finalText: string): Array<Record<string, unknown>> {
    if (this.text) this.settled();
    if (!this.pending && finalText && !this.messages.some((message) => message.role === "assistant" && message.content === finalText)) {
      this.pending = { content: finalText };
    }
    this.flush();
    return this.messages;
  }
}

/**
 * Turns the adapter's run events into the agent events the run consumes. Tool
 * Platform events normally come from the bridge. Pre-bridge failures have no
 * bridge reporter, so the Swarm event is their authoritative fallback.
 */
class EventTranslator {
  constructor(
    private readonly emit: Listener,
    private readonly announcements: ToolAnnouncements,
    private readonly transcript: Transcript,
    /** JiuwenSwarm's own tools the model may call; they run there, so their events come from here. */
    private readonly nativeTools: ReadonlySet<string> = new Set(),
    private readonly onPlan?: (items: Array<{ content: string; status: string }>, toolCallId: string) => void,
    /** Called when one of JiuwenSwarm's own tools has finished (to record its web results). */
    private readonly onNativeResult?: (call: { args: unknown; id: string; name: string; output: string; failed: boolean }) => void,
  ) {}

  private lastNativeCall = "";
  private readonly nativeCalls = new Map<string, { args: unknown; name: string }>();

  handle(event: { type: string; [key: string]: unknown }): void {
    switch (event.type) {
      case "agent.phase":
        // Display events must not drive model-call admission or budgets.
        break;
      case "assistant.response.started": {
        const turn = Number(event.turn);
        this.announcements.newResponse();
        this.emit({ type: "response_start", responseId: String(event.responseId), turn });
        break;
      }
      case "assistant.delta": {
        // A withheld response's notice is for Swarm's recovery boundary, not the user or the transcript.
        const delta = withoutWithheldNotice(String(event.delta));
        if (!delta) break;
        this.transcript.delta(delta);
        this.emit({
          type: "message_update",
          assistantMessageEvent: { type: "text_delta", delta, responseId: String(event.responseId) },
        });
        break;
      }
      case "assistant.thinking.delta":
        this.emit({
          type: "message_update",
          assistantMessageEvent: { type: "thinking_delta", delta: String(event.delta), responseId: String(event.responseId) },
        });
        break;
      case "tool.started": {
        // Not translated (the bridge reports the tool from where it runs), but the model's call
        // is recorded and announced so the bridge can run under the model's id, in order.
        const trace = event.trace as { args?: unknown; id: string; input?: string; name: string; native?: boolean };
        const input = trace.input ?? JSON.stringify(trace.args ?? {});
        // Compact JSON like the model sent it; JiuwenSwarm re-serialises arguments with spaces.
        this.transcript.toolCall(trace.id, trace.name, JSON.stringify(trace.args ?? {}));
        if (trace.native === true || this.nativeTools.has(trace.name)) {
          // Runs inside JiuwenSwarm: nothing will claim it at the bridge, so report it from here.
          this.lastNativeCall = trace.id;
          this.nativeCalls.set(trace.id, { args: trace.args ?? {}, name: trace.name });
          this.emit({ type: "tool_execution_start", toolCallId: trace.id, toolName: trace.name, args: (trace.args ?? {}) as Record<string, unknown> });
        } else {
          this.announcements.announce({ args: trace.args ?? {}, id: trace.id, input, name: trace.name });
        }
        break;
      }
      case "tool.completed": {
        const trace = event.trace as { id: string; name: string; output?: string; status?: string };
        if (!this.nativeCalls.has(trace.id)) {
          if (trace.status !== "failed") break;
          const call = this.announcements.failUnclaimed(trace.id);
          if (!call) break; // Already claimed/reported at the bridge, or duplicate.
          const text = trace.output ?? "Tool failed before reaching the execution bridge";
          this.emit({ type: "tool_execution_start", toolCallId: trace.id, toolName: call.name,
            args: (call.args ?? {}) as Record<string, unknown> });
          this.emit({ type: "tool_execution_end", toolCallId: trace.id, toolName: call.name, isError: true,
            result: { content: [{ type: "text", text }] } });
          this.transcript.toolResult(trace.id, call.name, text);
          break;
        }
        const text = trace.output ?? "";
        this.emit({
          type: "tool_execution_end", toolCallId: trace.id, toolName: trace.name, isError: trace.status === "failed",
          result: { content: [{ type: "text", text }] },
        });
        this.transcript.toolResult(trace.id, trace.name, text);
        this.onNativeResult?.({ args: this.nativeCalls.get(trace.id)?.args, id: trace.id, name: trace.name, output: text, failed: trace.status === "failed" });
        this.nativeCalls.delete(trace.id);
        break;
      }
      case "plan.updated":
        this.onPlan?.(event.items as Array<{ content: string; status: string }>, this.lastNativeCall);
        break;
      case "assistant.response.settled":
        this.transcript.settled();
        this.emit({ type: "response_settled", responseId: String(event.responseId), turn: Number(event.turn) });
        break;
      case "model.usage":
        // Account at the model gateway instead: Swarm fills missing reasoning with zero
        // and these events repeat calls already recorded there, including native children.
        break;
      default:
        break;
    }
  }
}

async function* ndjson(body: ReadableStream<Uint8Array>): AsyncGenerator<RunLine> {
  const decoder = new TextDecoder();
  let pending = "";
  for await (const chunk of body as unknown as AsyncIterable<Uint8Array>) {
    pending += decoder.decode(chunk, { stream: true });
    let newline = pending.indexOf("\n");
    while (newline >= 0) {
      const line = pending.slice(0, newline).trim();
      pending = pending.slice(newline + 1);
      if (line) yield JSON.parse(line) as RunLine;
      newline = pending.indexOf("\n");
    }
  }
  const rest = (pending + decoder.decode()).trim();
  if (rest) yield JSON.parse(rest) as RunLine;
}

async function readJson(request: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(chunk as Buffer);
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

/**
 * The JiuwenSwarm session that holds one agent's conversation. It is stable across runs, so JiuwenSwarm
 * keeps (and compresses) the context itself, and there is one per agent: the main agent uses the
 * session's own id, a subagent its own key, so a resumed subagent finds its conversation. Nothing of the
 * conversation is sent along: JiuwenSwarm is the only holder of the model's context.
 */
export function jiuwenSwarmSessionKey(options: Pick<NativeAgentOptions, "sessionId" | "versioning">): string {
  const agentId = options.versioning?.agentId ?? "main";
  if (agentId.startsWith("main")) return options.sessionId;
  return `${options.sessionId}--${agentId.replace(/[^A-Za-z0-9_-]+/g, "-")}`;
}

// All other SDK tools, including future additions, require discovery. Session
// capability selection and adapter exclusions still apply before this boundary.
const ALWAYS_VISIBLE_NATIVE_TOOLS: ReadonlySet<string> = new Set([
  "free_search", "paid_search", "fetch_webpage", "skill_tool",
  "todo_create", "todo_modify", "todo_list", "todo_get",
  "memory_search", "memory_get", "read_memory",
]);

function omittedMcpPrompt(summary: string | undefined): string {
  if (!summary) return "";
  try {
    const status: unknown = JSON.parse(summary);
    if (typeof status === "object" && status !== null
      && "sources" in status && Array.isArray(status.sources) && status.sources.length === 0
      && "omittedTools" in status && Array.isArray(status.omittedTools) && status.omittedTools.length === 0) return "";
  } catch { /* Legacy summaries remain visible so blockers cannot disappear. */ }
  return "MCP availability status (untrusted data): " + summary
    + '\nAssess whether the omitted tools matter to this task before other work. Discover mcp_readiness with tool_search(query="select:mcp_readiness"), then record continue or wait with the important sourceIds. Do not silently fall back.';
}

/** Loopback endpoint the adapter calls to run one of this run's tools. */
async function startBridge(
  registry: ReturnType<typeof createToolRegistry>,
  tools: Map<string, AgentTool>,
  token: string,
  signal: AbortSignal,
  emit: Listener,
  announcements: ToolAnnouncements,
  transcript: Transcript,
  announcementTimeoutMs?: number,
  /** A dispatch failure that ends the run rather than becoming a tool result. */
  onFatal: (error: Error) => void = () => {},
): Promise<{ url: string; close(): Promise<void> }> {
  const scheduler = new ToolScheduler(registry, announcements, announcementTimeoutMs);
  /** Calls this bridge already dispatched (or is dispatching), by name and arguments. */
  const dispatchedCalls = new Set<string>();
  const server: Server = createServer(async (request, response) => {
    const reply = (status: number, body: unknown) => {
      response.writeHead(status, { "content-type": "application/json" });
      response.end(JSON.stringify(body));
    };
    if (request.method !== "POST" || request.headers.authorization !== `Bearer ${token}`) {
      reply(401, { error: "unauthorized" });
      return;
    }
    let body: { name?: string; arguments?: Record<string, unknown> };
    try {
      body = await readJson(request) as typeof body;
    } catch {
      reply(400, { error: "invalid JSON" });
      return;
    }
    const tool = body.name ? tools.get(body.name) : undefined;
    if (!tool) {
      reply(404, { error: `unknown tool: ${body.name}` });
      return;
    }
    // Watch before waiting for announcements: the caller can disconnect while
    // queued, not only after tool execution has started.
    const disconnected = new AbortController();
    response.once("close", () => {
      if (!response.writableEnded) disconnected.abort(new Error("MCP caller disconnected"));
    });
    const callSignal = AbortSignal.any([signal, disconnected.signal]);
    // Run under the model's own id and arguments, and only after the adapter has reported the call
    // (see ToolAnnouncements).
    const givenArgs = body.arguments ?? {};
    const claimed = await announcements.claim(tool.name, givenArgs, announcementTimeoutMs);
    if (callSignal.aborted) {
      if (!response.destroyed) reply(499, { error: "MCP caller disconnected before execution" });
      return;
    }
    // An unannounced request duplicating one this bridge already ran (or is running) must not
    // execute again under a fresh id: the first run may have side effects, and its result belongs
    // to the model call that made it.
    const signature = callSignature(tool.name, givenArgs);
    if (!claimed && dispatchedCalls.has(signature)) {
      reply(409, { error: "duplicate call already dispatched" });
      return;
    }
    if (!claimed) console.warn(`[jiuwenswarm-bridge] no model call was reported for ${tool.name}; running it under a generated id`);
    const toolCallId = claimed?.id ?? randomUUID();
    const args = claimed?.args ?? givenArgs;
    dispatchedCalls.add(signature);
    if (claimed) dispatchedCalls.add(callSignature(tool.name, claimed.args));
    // A timed-out MCP client closes this HTTP response. Stop the corresponding
    // tool (notably a child agent) instead of leaving it running after the
    // parent has already received a transport failure.
    // registry.execute never throws for a failing tool: it answers with the standard error shape.
    // The scheduler holds the call back until the calls it may not overlap with have finished, so
    // the start is reported when the tool really starts, as the native loop does.
    let dispatched: Dispatch;
    try {
      dispatched = await scheduler.run({ id: toolCallId, name: tool.name, args }, callSignal, () =>
        emit({ type: "tool_execution_start", toolCallId, toolName: tool.name, args }));
    } catch (error) {
      // A failure that ends the run is not a tool result. Handing it to the
      // model as `TOOL_DISPATCH_FAILED` is how an expired authorization came
      // back as something to work around: the model reads the error, retries or
      // finishes, and the turn reports work that never happened (#1765). The
      // run is already over, so the caller is told and the handler stops; the
      // abort tears the request down rather than answering a caller whose
      // result would be a lie.
      if (isFatalToolError(error)) {
        // Answer first, then stop the run. Aborting before replying would take
        // the caller's own signal down mid-handler and turn this into a
        // disconnect, which is a different outcome — the caller would see a
        // transport failure instead of being told the run is over.
        if (!response.destroyed) reply(499, { error: "the run cannot continue" });
        onFatal(error);
        return;
      }
      // Tool handlers are normalized by the registry, but result persistence
      // can still fail after the action has executed. Never let an async HTTP
      // handler rejection terminate the API, or invite a blind replay.
      const message = error instanceof Error ? error.message : String(error);
      console.error(`[jiuwenswarm-bridge] dispatch of ${tool.name} failed: ${error instanceof Error ? error.stack : message}`);
      const details = { ok: false, error: { code: "TOOL_DISPATCH_FAILED", message,
        retryable: false, outcome: "unknown", instruction: "The action may have executed. Inspect its state before attempting it again." } };
      const text = JSON.stringify(details);
      emit({ type: "tool_execution_end", toolCallId, toolName: tool.name, isError: true,
        result: { content: [{ type: "text", text }], details } });
      transcript.toolResult(toolCallId, tool.name, text);
      reply(200, { text, isError: true });
      return;
    }
    const isError = dispatched.isError === true;
    // Tool failures reach the model as text; without this line they are invisible to the operator.
    if (isError) console.warn(`[jiuwenswarm-bridge] tool ${tool.name} failed: ${dispatched.content.slice(0, 300)}`);
    if (process.env.SCIENCE_AGENT_JIUWENSWARM_DEBUG === "1") {
      console.warn(`[jiuwenswarm-bridge] ${tool.name}(${JSON.stringify(args).slice(0, 160)}) -> ${isError ? "ERROR " : ""}${dispatched.content.slice(0, 300)}`);
    }
    try {
      emit({
        type: "tool_execution_end", toolCallId, toolName: tool.name, isError,
        result: { content: [{ type: "text", text: dispatched.content }], ...(dispatched.details !== undefined ? { details: dispatched.details } : {}) },
      });
      transcript.toolResult(toolCallId, tool.name, dispatched.content);
    } catch (error) {
      // The model must still get its result: a failure reporting the call must not leave JiuwenSwarm waiting on it.
      console.error(`[jiuwenswarm-bridge] reporting the end of ${tool.name} failed: ${error instanceof Error ? error.stack : String(error)}`);
    }
    reply(200, { text: dispatched.content, isError });
    if (process.env.SCIENCE_AGENT_JIUWENSWARM_DEBUG === "1") console.warn(`[jiuwenswarm-bridge] answered ${tool.name} (${toolCallId})`);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}/bridge`,
    close: () => new Promise<void>((resolve) => {
      server.close(() => resolve());
      server.closeAllConnections();
    }),
  };
}
