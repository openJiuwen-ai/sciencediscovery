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

/**
 * The Node-native agent loop.
 *
 * One `execute()` composes the domain-neutral Runtime Core with the context,
 * model, tool, and workspace capability packages. Runtime Core drives model
 * turns and tool scheduling; this service adapter owns request-scoped timeout,
 * event translation, and the concrete port wiring.
 *
 * History is kept in OpenAI wire format and returned as `finalMessages` for
 * the explicit RequestExecution handoff, exactly like the previous engine.
 * Because assistant messages are stored verbatim (including raw tool-call
 * fields such as Gemini `thought_signature`), provider quirks replay without
 * a patch layer. Deferred tools and keyword auto-promotion come from
 * `packages/tools`; history compaction comes from `packages/context`.
 */

import { measureModelInput } from "../agent-run/capability-observations.js";
import { createHash, randomUUID } from "node:crypto";
import { performance } from "node:perf_hooks";
import type { AgentStateRef } from "@sciencediscovery/cas";

import {
  ConservativeTokenEstimator,
  ContextContributorRegistry,
  captureStateView,
  canonicalState,
  ContextSectionContributor,
  createDurableDomainContributors,
  createContextTraceWriter,
  DefaultContextAssembler,
  DurableContextStore,
  DynamicContextAssembler,
  estimateModelInputTokens,
  HistoryCompactor,
  resolveContextBudget,
  resolveContextAssemblyMode,
  registerContextContributorFactories,
  type AgentScope,
  type ContextAssemblyMode,
  type ContextContributorFactory,
  type StateView,
  type StateProvider,
} from "@sciencediscovery/context";
import {
  resolveModelClientPolicy,
  ProviderModelClient,
  streamModelTurn,
  withRunModelRetries,
  type ModelInput,
  type ModelClientPolicy,
  type ModelEndpoint,
  type ModelUsage,
  addUsage,
} from "@sciencediscovery/model";
import type { Agent, AgentEvent, AgentHistoryMessage } from "@sciencediscovery/orchestration";
import type { PlanStore } from "@sciencediscovery/plan";
import type { EvolveToolRuntime } from "@sciencediscovery/evolve";
import {
  DEFAULT_MAX_PARALLEL_TOOL_CALLS,
  ExternalWaitController,
  effectiveModelTurns,
  isPreambleWithoutAnswer,
  resolveMaxParallelToolCalls,
  type AgentLoop,
  type RunEvent,
  type RuntimeToolCall,
} from "@sciencediscovery/runtime-core";
import type { RunModelCallPolicy } from "@sciencediscovery/schema";
import {
  createToolOutputTools,
  resolveToolOutputSettings,
  ToolOutputGuard,
  ToolOutputReadTracker,
  toolOutputStoreRoot,
  ToolOutputStore,
  ToolRegistry,
  type AgentTool,
} from "@sciencediscovery/tools";
import {
  buildWorkspacePromptParts,
  buildWorkspaceSystemPrompt,
  createWorkspaceTools,
  filterTools,
  filterToolsKeepingTaskCatalog,
  normalizeLegacyEnvironmentToolName,
  type WorkspaceAgentOptions,
  type RuntimeSkill,
  type WorkspacePromptPart,
} from "@sciencediscovery/workspace";

import { composeRuntime } from "../bootstrap/runtime.js";
import { runLog } from "../logging.js";
import { AgentVersionRecorder, jsonValue, type AgentVersioningOptions } from "./versioning.js";
import { createRuntimePluginScope } from "../plugins/runtime.js";
import { projectConfigurationHistory } from "../configuration/model-context.js";

// Keep equal to `DEFAULT_SYSTEM_TIMEOUT_SETTINGS.gatewayIdleTimeoutMs`: a run
// created without an idle budget falls back to this, a new data directory to that.
export const DEFAULT_AGENT_IDLE_TIMEOUT_MS = 900_000;
export const DEFAULT_AGENT_TURN_TIMEOUT_MS = 0;

interface TurnContextBudget {
  estimatedInputTokens: number;
  maxInputTokens: number;
  modelContextTokens: number;
  outputReserveTokens: number;
  sources: import("@sciencediscovery/schema").ModelBudgetSources;
  windowTokens?: number;
}

export function configuredMaxParallelToolCalls(
  raw = process.env.SCIENCE_AGENT_MAX_PARALLEL_TOOL_CALLS,
): number {
  const value = raw?.trim();
  if (!value) return DEFAULT_MAX_PARALLEL_TOOL_CALLS;
  try {
    return resolveMaxParallelToolCalls(Number(value));
  } catch {
    throw new Error("SCIENCE_AGENT_MAX_PARALLEL_TOOL_CALLS must be a positive integer");
  }
}

export interface ToolResultNotice {
  content: string;
  acknowledge(): void;
  release(): void;
}

export interface NativeAgentOptions extends WorkspaceAgentOptions {
  /** Optional owner-scoped progress guidance for the next active model turn. */
  takeResearchGuidance?: () => Promise<string | undefined>;
  /** The live turn's steer inbox. External executors read it in their model
   *  gateway; the native loop drains it before assembling each turn. */
  steer?: import("../runs/steer.js").SteerControl;
  /** Owner-scoped completion notices piggyback on a model-visible tool result.
   * Acknowledgement occurs only when the complete notice survives bounding. */
  prepareToolResultNotice?: () => ToolResultNotice | undefined;
  projectArtifactReadTool?: import("@sciencediscovery/workspace").WorkspaceToolOptions["projectArtifactReadTool"];
  versioning?: AgentVersioningOptions;
  /** Stable identity for logging/tracing; use the session id. */
  sessionId: string;
  /** The caller's turn budget. A value above the engine ceiling is accepted and
   *  clamped to it; the effective bound is what the loop enforces and what the
   *  handoff reports (#1106). */
  maxModelTurns?: number;
  /** #3170: the run's model-call policy. `modelRequestRetries` bounds the
   *  automatic resend of a request; `disableAuxiliaryCalls` keeps context
   *  compaction from making a summary request of the model. */
  modelCallPolicy?: RunModelCallPolicy;
  /** Hard deadline for one complete run, including streamed output. */
  runTimeoutMs?: number;
  /** Maximum time without model-stream progress (tool waits pause it via beginExternalWait). */
  runIdleTimeoutMs?: number;
  /** Called when the run's idle deadline pauses or resumes for an external
   *  wait (or internal work that must not count as a stall) (#1630). */
  onIdleDeadlinePaused?: (paused: boolean) => void;
  /** Canonical wire-format transcript handed off by a preceding AgentRun. */
  gatewayHistory?: AgentHistoryMessage[];
  /** Runtime-pinned request/task contract preserved outside compactable history. */
  runContract?: string;
  /** Internal composition seam; production defaults to SCIENCE_AGENT_CONTEXT_MODE. */
  contextAssemblyMode?: ContextAssemblyMode;
  /** Explicit role used to select scoped contributors. */
  contextScope?: AgentScope;
  /** Capability-package extension seam; factories are instantiated and frozen per AgentRun. */
  contextContributorFactories?: readonly ContextContributorFactory<WireMessage>[];
  stateProviders?: readonly StateProvider[];
  disabledPlugins?: readonly string[];
  pluginSettings?: import("@sciencediscovery/plugin-sdk").PluginSettingsMap;
  /** Run-scoped Plan snapshot projection; when present, registers update_plan and context injection. */
  /** The `/evolve-design` capability for this turn, or absent when the deployment has
   *  none. One object instead of two forwarded callbacks and a deps bundle
   *  threaded through three run-loop entry points. */
  evolve?: EvolveToolRuntime;
  planStore?: PlanStore;
  suspendAfterTurn?: () => boolean | Promise<boolean>;
  /** Messages the reader pressed ↑ on while this run was working. The loop
   *  pulls them at each turn boundary, so they join the conversation the model
   *  is already having instead of starting a run beside it. */
  pendingUserMessages?: () => AgentHistoryMessage[];
}

export interface NativeAgentRunResult {
  finalMessages: AgentHistoryMessage[];
  suspended?: boolean;
}

export interface NativeAgentHandle extends Agent {
  execute(text: string): Promise<NativeAgentRunResult>;
  /** The transcript up to the point an aborted run reached.
   *
   *  `execute` rejects on a stop, so the caller never receives `finalMessages`
   *  — yet by then tools may have run and produced results the next turn has to
   *  see. This is that partial history, taken from the loop's own state rather
   *  than reconstructed from events: the events carry tool output, not the
   *  protocol-shaped messages a request is built from.
   *
   *  Optional because an executor with no local loop has nothing to report, and
   *  a backend that cannot answer must be able to say so by omission rather
   *  than by an empty-array stub that looks like a successful read. */
  partialHistory?(): NativeAgentRunResult["finalMessages"];
  /** Whether this agent will actually pull pressed messages at a turn boundary.
   *
   *  A backend can be handed `pendingUserMessages` and still not carry it: the
   *  JiuwenSwarm adapter withholds the channel when Swarm's own sub-agents make
   *  their model calls through the same gateway, so a sentence pulled there
   *  would land in a child's request. That decision is made from the run's own
   *  configuration, so only the agent can answer it — a caller that guessed from
   *  the executor's name would write a message into a transcript no loop reads.
   *
   *  Absent means "not reported", which the caller must read as "no": a backend
   *  that cannot say it carries the channel is not one to write messages for. */
  deliversPendingUserMessages?(): boolean;
  /** The turn bound this loop was composed with, after the ceiling clamp. The
   *  caller records this rather than re-deriving it, so the number reported for a
   *  run is the number that ran. Absent on an executor that cannot name a bound
   *  (the JiuwenSwarm backend leaves the turn budget to its own loop)
   *  (#1106, #1113 review). */
  readonly enforcedMaxModelTurns?: number;
}

/** Test seam: replaces the model-turn transport without a live endpoint. */
export type ModelTurnStreamer = typeof streamModelTurn;
let modelTurnStreamer: ModelTurnStreamer = streamModelTurn;

export function setModelTurnStreamerForTest(streamer: ModelTurnStreamer): () => void {
  const previous = modelTurnStreamer;
  modelTurnStreamer = streamer;
  return () => {
    modelTurnStreamer = previous;
  };
}

/** One `[model-sse-summary]` line per model request, with no prompt or answer text. */
function withWireSummary(streamer: ModelTurnStreamer, purpose: string): ModelTurnStreamer {
  return (endpoint, systemPrompt, history, tools, policy, signal, callbacks = {}) => streamer(
    endpoint, systemPrompt, history, tools, policy, signal, {
      ...callbacks,
      onWireDiagnostics: (diagnostics) => {
        try { console.info(`[model-sse-summary] ${JSON.stringify({ ...diagnostics, purpose })}`); } catch { /* logging must not change the request */ }
        callbacks.onWireDiagnostics?.(diagnostics);
      },
    },
  );
}

type Listener = (event: AgentEvent) => void;
type WireMessage = AgentHistoryMessage;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function textOfMessageContent(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.map(part => isRecord(part) && typeof part.text === "string" ? part.text : "").join("");
}

/** Wire-only review feedback: append it to the last user message of this request.
 *  Exported for focused preservation tests; model callers use it through the
 *  assembled model input. */
export function appendReviewFeedbackToLastUser(history: WireMessage[], feedback: string): WireMessage[] {
  const index = history.findLastIndex(message => message.role === "user");
  if (index < 0) return history;
  const next = [...history];
  const message = next[index]!;
  next[index] = {
    ...message,
    content: Array.isArray(message.content)
      ? [...message.content, { type: "text", text: feedback }]
      : `${textOfMessageContent(message.content)}\n\n${feedback}`,
  };
  return next;
}

function normalizeHistoryMessage(message: WireMessage): WireMessage {
  const normalized = structuredClone(message);
  if (typeof normalized.name === "string") {
    normalized.name = normalizeLegacyEnvironmentToolName(normalized.name);
  }
  if (!Array.isArray(normalized.tool_calls)) return normalized;
  normalized.tool_calls = normalized.tool_calls.map((toolCall) => {
    if (!isRecord(toolCall)) return toolCall;
    const result = { ...toolCall };
    if (typeof result.name === "string") {
      result.name = normalizeLegacyEnvironmentToolName(result.name);
    }
    if (isRecord(result.function) && typeof result.function.name === "string") {
      result.function = {
        ...result.function,
        name: normalizeLegacyEnvironmentToolName(result.function.name),
      };
    }
    return result;
  });
  return normalized;
}

/** The model endpoint a run talks to; shared by every executor so a model is reached the same way. */
export function modelEndpointFor(options: Pick<NativeAgentOptions, "config">): ModelEndpoint {
  const thinking = process.env.SCIENCE_AGENT_AGENT_THINKING?.trim();
  return {
    ...(options.config.apiProtocol ? { apiProtocol: options.config.apiProtocol } : {}),
    ...(options.config.apiVariant ? { apiVariant: options.config.apiVariant } : {}),
    baseUrl: options.config.baseUrl,
    ...(options.config.apiToken ? { apiToken: options.config.apiToken } : {}),
    model: options.config.model,
    ...(options.config.thinkingEffort ? { thinkingEffort: options.config.thinkingEffort } : {}),
    ...(options.config.thinkingMode ? { thinkingMode: options.config.thinkingMode } : {}),
    ...(options.config.proxy ? { proxy: options.config.proxy } : {}),
    ...(thinking === "disabled" || thinking === "enabled" ? { thinking } : {}),
  } as ModelEndpoint;
}

export function formatRunContract(contract: string): string {
  return [
    "<run_contract>",
    "Runtime-preserved request/task contract for this request execution.",
    "This contract is authoritative for scope and user constraints. It is not conversation history and must not be summarized away.",
    "For every step in this run, preserve the objective and constraints below. Do not broaden, narrow, replace, or forget them.",
    "",
    "Contract:",
    contract.trim(),
    "</run_contract>",
  ].join("\n");
}

/**
 * Start the plugin scope for a run: the plugin-contributed tools (plan, subagent
 * dispatch, evolve, ...) live here, not in buildTools. Shared by every executor.
 * `runSubagent` lets the caller observe delegated children.
 */
export async function startPluginScope(
  options: NativeAgentOptions,
  durable: DurableContextStore,
  signal: AbortSignal,
  runSubagent?: WorkspaceAgentOptions["runSubagent"],
  deferTool?: (name: string) => boolean,
) {
  const plugins = await createRuntimePluginScope<WireMessage>({
    scope: options.contextScope ?? (options.subagent?.name === "Reviewer Specialist" ? "reviewer" : options.subagent ? "subagent" : "main"),
    planStore: options.planStore,
    evolve: options.evolve,
    workspace: { ...options, ...(runSubagent ?? options.runSubagent ? { runSubagent: runSubagent ?? options.runSubagent } : {}),
      ...(deferTool ? { deferTool } : {}) },
    durable,
  }, options.disabledPlugins, options.pluginSettings);
  await plugins.start(signal);
  return plugins;
}

/** Every execution tool one run gets: the workspace tools plus what plugins contribute. */
export function pluginTools(plugins: Awaited<ReturnType<typeof startPluginScope>>): AgentTool[] {
  return plugins.contributions.flatMap((item) => item.tools);
}

/**
 * The registry every run dispatches tool calls through: the workspace and plugin tools plus the
 * tool-output reader, with the output guard (size bounds, references for oversized results),
 * detail sanitisation, neutralisation of untrusted remote content and loop protection. Shared by
 * every executor so a tool behaves the same wherever the model loop runs.
 */
export function createToolRegistry(
  options: NativeAgentOptions,
  plugins: Awaited<ReturnType<typeof startPluginScope>>,
  durable: DurableContextStore,
  hooks: { deferTool?: (name: string) => boolean; onProgress?: (call: import("@sciencediscovery/runtime-core").RuntimeToolCall, chunk: string) => void; recordResult?: (input: Parameters<NonNullable<ConstructorParameters<typeof ToolRegistry<WireMessage>>[1]["recordResult"]>>[0]) => Promise<void> } = {},
): ToolRegistry<WireMessage> {
  const executionTools = buildTools(options, hooks.deferTool);
  const notices = new Map<string, ToolResultNotice>();
  const withNotice = (tool: AgentTool): AgentTool => !options.prepareToolResultNotice ? tool : {
    ...tool,
    execute: async (...args) => {
      const result = await tool.execute(...args);
      args[2]?.throwIfAborted();
      let notice: ToolResultNotice | undefined;
      try { notice = options.prepareToolResultNotice?.(); }
      catch { console.warn("[agent-notifications] could not prepare inline notices"); return result; }
      if (!notice) return result;
      notices.set(args[0], notice);
      // Prefix so SDK first-page packing also exposes the notice. The host's
      // output guard still applies; a truncated notice is never acknowledged.
      return { ...result, bounded: false,
        content: [{ type: "text", text: notice.content }, ...result.content] };
    },
  };
  const errorGuidance = executionTools.some((tool) => tool.name === "configuration")
    ? hooks.deferTool?.("configuration") === true
      ? "Repeated tool failures: reassess the original task and the actual errors before retrying. If a setting change could help, discover the configuration tool with tool_search and consider configuration(search) using a query based on your own analysis; other repairs remain valid. This reminder does not diagnose the cause or authorize any setting change."
      : "Repeated tool failures: reassess the original task and the actual errors before retrying. If a setting change could help, consider configuration(search) using a query based on your own analysis; other repairs remain valid. This reminder does not diagnose the cause or authorize any setting change."
    : undefined;
  // Retained per Session, not per AgentRun: a bounded result stays in the
  // replayed history of later runs, so its ref has to keep resolving for as
  // long as that history does. Session deletion removes this directory.
  const toolOutputStore = new ToolOutputStore({
    root: toolOutputStoreRoot(options.config.dataDir, options.sessionId),
  });
  const toolOutputSettings = resolveToolOutputSettings();
  class NoticeToolRegistry extends ToolRegistry<WireMessage> {
    override async execute(call: RuntimeToolCall, signal: AbortSignal) {
      try { return await super.execute(call, signal); }
      finally {
        const notice = notices.get(call.id);
        if (notice) { notices.delete(call.id); notice.release(); }
      }
    }
  }
  // The registry list is what every model call is offered, so the run's
  // toolPolicy has to apply to it as a whole, not only to the workspace tools
  // that already applied it. Plugin contributions (`update_plan`) and the
  // tool-output reader are appended here after that pass, and a per-run
  // allowlist (#3168) must be able to withhold them too: "only these tools"
  // would otherwise still offer two more.
  const registryTools = [
    ...[...executionTools, ...plugins.contributions.flatMap((item) => item.tools)].map(withNotice),
    ...createToolOutputTools(toolOutputStore, {
      tracker: new ToolOutputReadTracker(toolOutputSettings.readPolicy),
    }),
  ].map((tool) => hooks.deferTool?.(tool.name) ? { ...tool, deferred: true } : tool);
  return new NoticeToolRegistry(
    // Keep `task` and its compact on-demand specialist catalog paired under
    // `compactFixedPrompt`: filtering with the raw allowlist alone would drop
    // `list_specialists` from a `task`-only allowlist and leave the task tool
    // pointing at a catalog that no longer exists (#3168 review).
    filterToolsKeepingTaskCatalog(registryTools, {
      toolPolicy: options.toolPolicy,
      compactFixedPrompt: options.compactFixedPrompt === true,
    }),
    {
    batchPolicies: plugins.contributions.flatMap((item) => item.batchPolicies),
    createResultMessage: (call, content, output) => ({
      role: "tool", tool_call_id: call.id, name: call.name, content,
      ...(output ? { additional_kwargs: { tool_output: output } } : {}),
    }),
    commitResult: async ({ call, content, isError, sequence }) => {
      durable.observe(call, { content, isError }, sequence);
      for (const contribution of plugins.contributions) {
        await contribution.commitResult?.({ call, content, isError, sequence });
      }
      const notice = notices.get(call.id);
      if (notice && Buffer.from(content, "utf8").subarray(0, 12_000).toString("utf8").includes(notice.content)) {
        try { notice.acknowledge(); }
        catch { console.warn("[agent-notifications] could not acknowledge inline notices"); }
      }
    },
    recordResult: hooks.recordResult,
    onProgress: hooks.onProgress,
    ...(errorGuidance ? { errorGuidance } : {}),
      outputGuard: new ToolOutputGuard({
        maxBytes: toolOutputSettings.maxBytes,
        maxLines: toolOutputSettings.maxLines,
        retentionBytes: toolOutputSettings.retentionBytes,
        sink: toolOutputStore,
      }),
    },
  );
}

/**
 * The system prompt an agent for these options gets, and its parts. Shared by every
 * executor so the model is told the same thing wherever the loop runs.
 */
export function composeSystemPrompt(
  options: NativeAgentOptions,
  toolNames: ReadonlySet<string>,
  promptSkills: RuntimeSkill[],
  toolPromptSections: readonly string[] = [],
  visibleToolNames?: ReadonlySet<string>,
): { parts: WorkspacePromptPart[]; systemPrompt: string } {
  const governance = {
    projectArtifactReadTool: options.projectArtifactReadTool,
    ...(visibleToolNames ? { visibleToolNames } : {}),
    ...(options.disclosedToolNames ? { disclosedToolNames: options.disclosedToolNames } : {}),
    ...(options.compactFixedPrompt ? { compactFixedPrompt: true } : {}),
    localRunnerAllowed: options.localRunnerAllowed,
    ...(options.workspaceExternalRoot ? { workspaceExternalRoot: options.workspaceExternalRoot } : {}),
    ...(options.managedEnvironmentsAvailable !== undefined
      ? { managedEnvironmentsAvailable: options.managedEnvironmentsAvailable }
      : {}),
    ...(options.approvalMode ? { approvalMode: options.approvalMode } : {}),
    ...(options.memoryGraphEnabled ? { memoryGraphEnabled: options.memoryGraphEnabled } : {}),
    ...(options.remoteRunners?.length ? { remoteRunners: options.remoteRunners.map((runner) => `${runner.runnerId}: ${runner.description || runner.hostAlias}`) } : {}),
    ...(options.specialist ? { specialist: options.specialist } : {}),
    ...(options.workflowInstructions ? { workflowInstructions: options.workflowInstructions } : {}),
    ...(options.outputLanguage ? { outputLanguage: options.outputLanguage } : {}),
    ...(options.specialists?.filter((specialist) => specialist.builtIn).length
      ? { builtinSpecialists: options.specialists!.filter((specialist) => specialist.builtIn).map((specialist) => ({ description: specialist.description, name: specialist.name })) }
      : {}),
    ...(options.subagent ? { subagent: options.subagent } : {}),
    ...(toolNames.has("task") && !options.subagent ? { subagentOrchestration: true } : {}),
  };
  const baseSystemPrompt = buildWorkspaceSystemPrompt(promptSkills, Boolean(options.environments), governance);
  return {
    parts: buildWorkspacePromptParts(promptSkills, Boolean(options.environments), governance),
    systemPrompt: [
      baseSystemPrompt,
      options.runContract ? formatRunContract(options.runContract) : "",
      ...toolPromptSections,
    ].filter(Boolean).join("\n\n"),
  };
}

class NativeAgent implements NativeAgentHandle {
  /** The bound `composeRuntime` receives; reported so callers never re-derive it. */
  readonly enforcedMaxModelTurns: number;
  private readonly listeners = new Set<Listener>();
  private toolRegistry!: ToolRegistry<WireMessage>;
  private systemPrompt!: string;
  private promptParts!: WorkspacePromptPart[];
  private promptSkills!: RuntimeSkill[];
  private endpoint!: ModelEndpoint;
  private policy!: ModelClientPolicy;
  private readonly waitController = new ExternalWaitController();
  private readonly durableContext: DurableContextStore;
  private history: WireMessage[] = [];
  /** The loop of the run in flight, kept so an abort can still report the
   *  transcript it reached. Deliberately not cleared when the run settles: the
   *  caller reads it after `execute` rejects, which is strictly after the
   *  `finally` block. An `AgentLoop` runs once, so nothing can overwrite it. */
  private runLoop?: AgentLoop<WireMessage, ModelInput<WireMessage>, ModelUsage>;
  private controller: AbortController | undefined;
  private externalWaitCount = 0;
  private idleSuspensionCount = 0;
  private idleDeadlinePaused = false;
  private pauseRunDeadline: (() => void) | undefined;
  private resumeRunDeadline: (() => void) | undefined;
  private suspendIdleDeadline: (() => () => void) | undefined;
  private abortRequested = false;
  private executed = false;
  private readonly contextId: string;
  private requestText: string | undefined;
  /** Set by the run-scoped declareArtifact wrapper below. */
  private artifactProducedThisRun = false;
  private versionRecorder?: AgentVersionRecorder<WireMessage, ModelInput<WireMessage>, ModelUsage>;
  private inputState?: StateView;
  private inputStateTurn?: number;
  private plugins?: Awaited<ReturnType<typeof createRuntimePluginScope<WireMessage>>>;

  constructor(private readonly options: NativeAgentOptions) {
    this.enforcedMaxModelTurns = effectiveModelTurns(options.maxModelTurns);
    this.contextId = `${options.sessionId}:${randomUUID()}`;
    this.durableContext = new DurableContextStore({
      history: options.gatewayHistory,
      ...(options.runContract ? { runContract: options.runContract } : {}),
      skills: options.skills ?? [],
    });
  }

  /**
   * The endpoint with the provider's current model token.
   *
   * A run can outlive a short-lived access token, so read the token per turn
   * instead of reusing the constructor snapshot. A missing value keeps that
   * snapshot, which is what a local model without a token relies on.
   */
  private currentModelEndpoint(): ModelEndpoint {
    const token = this.options.resolveModelToken?.();
    return token ? { ...this.endpoint, apiToken: token } : this.endpoint;
  }

  private async initialize(signal: AbortSignal): Promise<void> {
    const options = this.options;
    this.plugins = await startPluginScope(options, this.durableContext, signal, options.runSubagent ? async (...args) => {
      const result = await options.runSubagent!(...args);
      this.versionRecorder?.childCompleted(`subagent:${result.id}`);
      return result;
    } : undefined);
    // Artifact production is the one domain fact the preamble continuation must
    // know and the loop cannot: track it here, for this run only, on the same
    // callback every tool (including automatic NPU publications) goes through.
    const toolOptions = options.declareArtifact
      ? {
        ...options,
        declareArtifact: async (input: Parameters<NonNullable<NativeAgentOptions["declareArtifact"]>>[0]) => {
          const result = await options.declareArtifact!(input);
          this.artifactProducedThisRun = true;
          return result;
        },
      }
      : options;
    this.toolRegistry = createToolRegistry(toolOptions, this.plugins, this.durableContext, {
      onProgress: (call, chunk) => this.emit({ type: "tool_execution_progress", toolCallId: call.id, toolName: call.name, chunk }),
      recordResult: options.versioning
        ? async (input) => {
          await this.withoutIdleDeadline(async () => { await this.versionRecorder?.recordObservation(input); });
        }
        : undefined,
    });
    const toolNames = new Set(this.toolRegistry.values().map((tool) => tool.name));
    this.promptSkills = toolNames.has("read_skill")
      ? (options.skills ?? [])
      : [];
    const composed = composeSystemPrompt(options, toolNames, this.promptSkills, this.toolRegistry.promptSections());
    this.promptParts = composed.parts;
    this.systemPrompt = composed.systemPrompt;
    this.history = (options.gatewayHistory ?? options.history ?? []).map(normalizeHistoryMessage);
    // Reasoning models bill hidden thought against the same `max_tokens` as
    // the answer, and on some endpoints the agent loop spends a whole turn on
    // it — tens of thousands of characters, no visible text, no tool call.
    // Raising the token ceiling only buys a longer spiral, so the lever is the
    // toggle itself. Left unset by default: for most models the loop's own
    // reasoning is what makes it work. This belongs on the model profile
    // eventually; until then it is one switch for the deployment.
    this.endpoint = modelEndpointFor(options);
    // #3170: a run's own retry bound replaces the deployment default for that
    // run alone. The value was validated at enqueue (0..MAX_RUN_MODEL_RETRIES),
    // so `0` here means the caller asked to fail fast rather than resend.
    this.policy = withRunModelRetries(resolveModelClientPolicy(), options.modelCallPolicy?.modelRequestRetries);
  }

  subscribe(listener: Listener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  abort(): void {
    this.abortRequested = true;
    this.controller?.abort();
  }

  /** The transcript an aborted run reached.
   *
   *  The loop owns the running history and only hands it over on success, so a
   *  stop leaves `this.history` at the run's starting point while the loop's own
   *  state holds every message the run had appended — including tool results
   *  whose calls were answered before the stop. Reading it from the loop is the
   *  only way to keep them: the event stream carries tool output text, not the
   *  protocol-shaped messages a request is rebuilt from.
   *
   *  Same filter `execute` applies to a finished run, so a partial history and a
   *  complete one are shaped alike. */
  partialHistory(): NativeAgentRunResult["finalMessages"] {
    const history = this.runLoop?.snapshot().history ?? this.history;
    return structuredClone(history.filter((message) => message.role !== "system"));
  }

  /** This loop wires the pull unconditionally when it is handed one, so the
   *  answer is simply whether it was. */
  deliversPendingUserMessages(): boolean {
    return this.options.pendingUserMessages !== undefined;
  }

  beginExternalWait(): () => void {
    const wait = this.waitController.begin("agent-run");
    this.externalWaitCount += 1;
    if (this.externalWaitCount === 1) this.pauseRunDeadline?.();
    this.reportIdleDeadlinePaused();
    let released = false;
    return () => {
      if (released) return;
      released = true;
      wait.release();
      this.externalWaitCount = Math.max(0, this.externalWaitCount - 1);
      if (this.externalWaitCount === 0) this.resumeRunDeadline?.();
      this.reportIdleDeadlinePaused();
    };
  }

  /** Tell the run stream whether the idle deadline is paused for a wait or an
   *  internal step, so the transcript never shows a paused budget as overdue. */
  private reportIdleDeadlinePaused(): void {
    const paused = this.externalWaitCount > 0 || this.idleSuspensionCount > 0;
    if (paused === this.idleDeadlinePaused) return;
    this.idleDeadlinePaused = paused;
    this.options.onIdleDeadlinePaused?.(paused);
  }

  /**
   * Run an internal persistence or context-assembly step without letting the
   * gateway idle watchdog count it as no progress. Committed state, workspace
   * snapshots, and trajectory initialization can take minutes on a loaded
   * machine; they are work the harness is doing, not a stalled model stream
   * (#2702). The hard per-turn deadline is deliberately not suspended here, so
   * a genuinely stuck turn still terminates.
   */
  private async withoutIdleDeadline<T>(work: () => Promise<T>): Promise<T> {
    const suspend = this.suspendIdleDeadline;
    if (!suspend) return work();
    const resume = suspend();
    try {
      return await work();
    } finally {
      resume();
    }
  }

  /** Compatibility surface for Agent; production AgentRuns call execute(). */
  async prompt(text: string): Promise<void> {
    await this.execute(text);
  }

  /** Run the full model loop for one prompt and return the canonical transcript. */
  async execute(text: string): Promise<NativeAgentRunResult> {
    if (this.executed) throw new Error("Agent handle has already been executed");
    this.executed = true;
    this.controller = new AbortController();
    if (this.abortRequested) this.controller.abort();
    try {
      await this.initialize(this.controller.signal);
    } catch (error) {
      await this.plugins?.dispose();
      if (this.controller.signal.aborted) throw new Error("Agent run cancelled");
      throw error;
    }
    this.requestText = text;
    this.history.push({ role: "user", content: text });
    this.toolRegistry.promoteForRequest(text);

    const controller = this.controller;
    const runTimeoutMs = this.options.runTimeoutMs ?? DEFAULT_AGENT_TURN_TIMEOUT_MS;
    const runIdleTimeoutMs = this.options.runIdleTimeoutMs ?? DEFAULT_AGENT_IDLE_TIMEOUT_MS;
    let timeoutKind: "idle" | "turn" | undefined;
    let remainingRunMs = runTimeoutMs;
    let activeSince = Date.now();
    let turnTimeoutId: ReturnType<typeof setTimeout> | undefined;
    let idleTimeoutId: ReturnType<typeof setTimeout> | undefined;
    const abortForTimeout = (kind: "idle" | "turn") => {
      if (timeoutKind) return;
      timeoutKind = kind;
      controller.abort();
    };
    const armTurnDeadline = () => {
      if (runTimeoutMs <= 0 || remainingRunMs <= 0) return;
      activeSince = Date.now();
      turnTimeoutId = setTimeout(() => abortForTimeout("turn"), remainingRunMs);
    };
    const markProgress = () => {
      if (idleTimeoutId) clearTimeout(idleTimeoutId);
      if (this.externalWaitCount > 0 || this.idleSuspensionCount > 0) {
        idleTimeoutId = undefined;
        return;
      }
      idleTimeoutId = runIdleTimeoutMs > 0
        ? setTimeout(() => abortForTimeout("idle"), runIdleTimeoutMs)
        : undefined;
    };
    this.pauseRunDeadline = () => {
      if (turnTimeoutId) {
        clearTimeout(turnTimeoutId);
        turnTimeoutId = undefined;
        remainingRunMs = Math.max(1, remainingRunMs - (Date.now() - activeSince));
      }
      if (idleTimeoutId) {
        clearTimeout(idleTimeoutId);
        idleTimeoutId = undefined;
      }
    };
    this.resumeRunDeadline = () => {
      if (controller.signal.aborted) return;
      if (!turnTimeoutId) armTurnDeadline();
      markProgress();
    };
    this.suspendIdleDeadline = () => {
      this.idleSuspensionCount += 1;
      if (idleTimeoutId) {
        clearTimeout(idleTimeoutId);
        idleTimeoutId = undefined;
      }
      this.reportIdleDeadlinePaused();
      let released = false;
      return () => {
        if (released) return;
        released = true;
        this.idleSuspensionCount = Math.max(0, this.idleSuspensionCount - 1);
        if (this.idleSuspensionCount === 0 && !controller.signal.aborted && this.externalWaitCount === 0) {
          markProgress();
        }
        this.reportIdleDeadlinePaused();
      };
    };
    armTurnDeadline();
    markProgress();
    if (this.externalWaitCount > 0) this.pauseRunDeadline();
    // Keep the timeout wording in these errors: classifySubagentFailure matches
    // /timeout|stalled|no gateway progress/i to preserve the public Subagent
    // timed_out status.
    const timeoutError = () => timeoutKind === "idle"
      ? new Error(`Agent run stalled: no gateway progress for ${runIdleTimeoutMs} ms`)
      : new Error(`Agent run timeout: gateway turn exceeded ${runTimeoutMs} ms`);
    const raiseForAbort = (error: unknown): never => {
      if (timeoutKind) throw timeoutError();
      if (controller.signal.aborted) throw new Error("Agent run cancelled");
      throw error instanceof Error ? error : new Error(String(error));
    };

    try {
      if (this.options.versioning) {
        this.versionRecorder = new AgentVersionRecorder(this.options.config.dataDir, this.options.workspaceRoot,
          { ...this.options.versioning, deferBeforeState: true }, () => this.runtimeState());
        await this.withoutIdleDeadline(() => this.versionRecorder!.initialize({
          plugins: this.plugins?.manifests ?? [],
          pluginSettings: this.options.pluginSettings ?? {},
          pluginStatuses: this.plugins?.status ?? [],
          model: { model: this.endpoint.model, apiProtocol: this.endpoint.apiProtocol,
            apiVariant: this.endpoint.apiVariant, policy: this.policy,
            thinkingMode: this.endpoint.thinkingMode, thinkingEffort: this.endpoint.thinkingEffort,
            provider: (() => { const url = new URL(this.endpoint.baseUrl); return `${url.origin}${url.pathname}`; })() },
          contextAssembler: {
            entrypoint: "NativeAgent.createContextRegistry",
            contributors: this.options.contextContributorFactories?.map((factory) => ({ id: factory.id, implementation: factory.create.toString() })) ?? [],
          },
          tools: this.toolRegistry.values().map((tool) => ({ name: tool.name, description: tool.description,
            parameters: tool.parameters, implementation: tool.execute.toString(),
            deferred: tool.deferred, routing: tool.routing, mcp: tool.mcp })),
          skills: this.promptSkills.map(({ id, hash, revision, version }) => ({ id, hash, revision, version })),
          toolBindings: this.options.mcpTools?.map((tool) => ({ sourceId: tool.sourceId, toolId: tool.toolId, implementation: tool.execute.toString() })) ?? [],
          specialist: this.options.specialist ?? null,
          subagent: this.options.subagent ?? null,
        }, this.history));
      }
      const auxiliaryCallsDisabled = this.options.modelCallPolicy?.disableAuxiliaryCalls === true;
      const compactor = new HistoryCompactor<WireMessage>(async (prompt, signal, onProgress) => {
        // #3170: a run that may not make auxiliary model calls does not ask the
        // model for a summary. An empty summary is what the compactor already
        // treats as "no checkpoint": it keeps the preserved messages and prunes
        // tool results instead, exactly as it does when the model's summary is
        // rejected for not shrinking the context.
        if (auxiliaryCallsDisabled) return "";
        // Each summary attempt is a new request with a different prompt, so it
        // gets its own request id (the turn client assigns one per invoke); the
        // purpose is what lets a gateway exclude it from a rollout.
        const summaryTurn = await withWireSummary(modelTurnStreamer, "compaction")(
          this.currentModelEndpoint(),
          "You compact conversation history into dense, factual summaries.",
          [{ role: "user", content: prompt }],
          [],
          { ...this.policy, requestPurpose: "compaction" },
          signal,
          { onProgress },
        );
        return typeof summaryTurn.assistantMessage.content === "string" ? summaryTurn.assistantMessage.content : "";
      });
      const contextMode = this.options.contextAssemblyMode ?? resolveContextAssemblyMode();
      const contextScope = this.options.contextScope
        ?? (this.options.subagent?.name === "Reviewer Specialist"
          ? "reviewer"
          : this.options.subagent ? "subagent" : "main");
      const contextBudget = resolveContextBudget(process.env, {
        ...(this.options.config.contextWindow ? { modelContextTokens: this.options.config.contextWindow } : {}),
        outputReserveTokens: this.policy.maxTokens,
      });
      const traceWriter = createContextTraceWriter(this.options.config.dataDir);
      let lastContextBudget: TurnContextBudget | undefined;
      const contextEstimator = new ConservativeTokenEstimator<WireMessage>();
      // Estimates the request actually sent. In legacy and shadow modes the
      // model receives the legacy input, so its budget evidence must be
      // derived from that input rather than from a shadow dynamic assembly.
      const budgetForModelInput = (
        modelInput: ModelInput<WireMessage>,
      ): TurnContextBudget | undefined => {
        if (contextBudget.modelContextTokens === undefined
          || contextBudget.outputReserveTokens === undefined
          || contextBudget.sources === undefined) return undefined;
        const modelInputLimit = contextBudget.modelContextTokens - contextBudget.outputReserveTokens;
        if (modelInputLimit <= 0) return undefined;
        return {
          estimatedInputTokens: estimateModelInputTokens(contextEstimator, modelInput),
          maxInputTokens: contextBudget.windowTokens === undefined
            ? modelInputLimit
            : Math.min(contextBudget.windowTokens, modelInputLimit),
          modelContextTokens: contextBudget.modelContextTokens,
          outputReserveTokens: contextBudget.outputReserveTokens,
          sources: contextBudget.sources,
          ...(contextBudget.windowTokens !== undefined ? { windowTokens: contextBudget.windowTokens } : {}),
        };
      };
      const writeTrace = async (turn: number, record: Record<string, unknown>) => {
        this.versionRecorder?.trace(record);
        if (!traceWriter) return;
        await traceWriter.write(this.contextId, turn, record).catch((error: unknown) => {
          runLog.warn("context.trace_write_failed", {
            contextId: this.contextId,
            errorMessage: error instanceof Error ? error.message : String(error),
            turn,
          });
        });
      };
      let turnReviewFeedback: string | undefined;
      let reviewFeedbackApplied = false;
      const applyReviewFeedbackToModelInput = (modelInput: ModelInput<WireMessage>) => {
        if (!turnReviewFeedback) return;
        const nextHistory = appendReviewFeedbackToLastUser(modelInput.history, turnReviewFeedback);
        if (nextHistory === modelInput.history) return;
        modelInput.history = nextHistory;
        reviewFeedbackApplied = true;
      };
      const contextAssembler = contextMode === "legacy"
        ? new DefaultContextAssembler<WireMessage>({
          budget: contextBudget,
          compactor,
          onAssembled: (assembly, turn) => this.withoutIdleDeadline(async () => {
            applyReviewFeedbackToModelInput(assembly.modelInput);
            const budget = budgetForModelInput(assembly.modelInput);
            if (budget) lastContextBudget = budget;
            await writeTrace(turn, {
              ...(budget ? { budget } : {}),
              contextConfig: { budget: contextBudget, mode: contextMode, scope: contextScope },
              llmInput: assembly.modelInput,
              selectedPath: "legacy",
            });
          }),
          systemPrompt: this.systemPrompt,
          tools: () => this.inputState!.read<{ specs: ReturnType<ToolRegistry<WireMessage>["visibleSpecs"]> }>("tools").specs,
        })
        : new DynamicContextAssembler<WireMessage>({
          stateView: () => {
            if (!this.inputState) throw new Error("Agent input state is not captured");
            return this.inputState;
          },
          budget: contextBudget,
          compactor,
          contextId: this.contextId,
          mode: contextMode,
          onTrace: (trace) => this.withoutIdleDeadline(async () => {
            // Shadow mode sends the legacy request even when dynamic assembly
            // failed, so the feedback must reach whichever model input is sent.
            if (trace.modelInput && (!trace.error || trace.used === "legacy")) applyReviewFeedbackToModelInput(trace.modelInput);
            // The trace budget describes the assembly attempt. Shadow mode
            // attempts dynamic assembly but sends the legacy request, so only
            // the request path actually used may feed `model.usage` evidence.
            const usedBudget = trace.used === "legacy"
              ? trace.modelInput ? budgetForModelInput(trace.modelInput) : undefined
              : trace.rendered && trace.budget
                && trace.budget.modelContextTokens !== undefined
                && trace.budget.outputReserveTokens !== undefined
                && trace.budget.maxInputTokens !== undefined
                && trace.budget.sources !== undefined
                ? {
                  estimatedInputTokens: trace.rendered.statistics.estimatedInputTokens,
                  maxInputTokens: trace.budget.maxInputTokens,
                  modelContextTokens: trace.budget.modelContextTokens,
                  outputReserveTokens: trace.budget.outputReserveTokens,
                  sources: trace.budget.sources,
                  ...(trace.budget.windowTokens !== undefined ? { windowTokens: trace.budget.windowTokens } : {}),
                }
                : undefined;
            if (usedBudget) lastContextBudget = usedBudget;
            // A rejected attempt has no rendered request, and its error quotes
            // the attempt's structured budget. Keep that budget on the trace
            // and record the sent-request estimate separately, instead of
            // replacing the figures the error refers to.
            const keepAttemptBudget = !trace.rendered || trace.error !== undefined;
            const traceBudget = keepAttemptBudget
              ? trace.budget ?? usedBudget
              : usedBudget ?? trace.budget;
            const planProgress = trace.admitted?.diagnostics
              .find((diagnostic) => diagnostic.code === "PLAN_PROGRESS_OBSERVATION")?.details;
            runLog.info("context.assembled", {
              attachmentCount: trace.admitted?.attachments.length ?? 0,
              contextId: this.contextId,
              contributorCount: trace.collection?.contributors.length ?? 0,
              diagnosticCount: trace.admitted?.diagnostics.length
                ?? trace.collection?.collected.diagnostics.length
                ?? 0,
              ...(trace.error ? { errorMessage: trace.error } : {}),
              mode: trace.mode,
              sectionCount: trace.admitted?.sections.length ?? 0,
              turn: trace.turn,
              used: trace.used,
              ...(planProgress ? { planProgress } : {}),
              ...(trace.rendered ? {
                compactionAfterTokens: trace.rendered.compaction.afterTokens,
                compactionBeforeTokens: trace.rendered.compaction.beforeTokens,
                compactionReason: trace.rendered.compaction.reason,
                prunedToolResults: trace.rendered.compaction.prunedToolResults,
                summarizedMessages: trace.rendered.compaction.summarizedMessages,
                summaryAttempts: trace.rendered.compaction.summaryAttempts,
                summaryCheckpointTokens: trace.rendered.compaction.summaryCheckpointTokens,
                summaryRejected: trace.rendered.compaction.summaryRejected,
                summarySourceTokens: trace.rendered.compaction.summarySourceTokens,
                summaryValidationWarningCount: trace.rendered.compaction.summaryValidationWarnings?.length ?? 0,
                toolOutputRefCount: trace.rendered.compaction.toolOutputRefs?.length ?? 0,
                estimatedInputTokens: trace.rendered.statistics.estimatedInputTokens,
                outputMessages: trace.rendered.statistics.outputMessages,
              } : {}),
            });
            await writeTrace(trace.turn, {
              admitted: trace.admitted,
              ...(traceBudget ? { budget: traceBudget } : {}),
              ...(keepAttemptBudget && usedBudget && trace.budget !== undefined ? { usedBudget } : {}),
              collection: trace.collection,
              contextConfig: { budget: contextBudget, mode: trace.mode, scope: contextScope },
              ...(trace.error ? { error: trace.error } : {}),
              llmInput: trace.modelInput,
              ...(planProgress ? { planProgress } : {}),
              renderedContext: trace.rendered,
              ...(trace.recovery ? { recovery: trace.recovery } : {}),
              selectedPath: trace.used,
            });
          }),
          registry: this.createContextRegistry(contextScope),
          scope: contextScope,
          systemPrompt: this.systemPrompt,
          tools: () => this.inputState!.read<{ specs: ReturnType<ToolRegistry<WireMessage>["visibleSpecs"]> }>("tools").specs,
        });
      const modelClient = new ProviderModelClient<WireMessage>(this.endpoint, this.policy,
        withWireSummary(modelTurnStreamer, "task"), () => this.currentModelEndpoint());
      let reportedModelUsage = false;
      // The runtime ends the loop on a turn cut at the output limit that called
      // no tool. That is not a finished task: the model was interrupted
      // mid-answer, so whatever it was going to write was never written. The
      // JiuwenSwarm backend already refuses to report that shape as done
      // (`agent-run/jiuwenswarm-agent.ts`), and the two backends must agree on
      // what "completed" means.
      let truncatedTerminalTurn = false;
      const initialWorkspace = this.versionRecorder?.consumeLastAfterWorkspace();
      let sharedBoundaryWorkspace: { turn: number; ref: AgentStateRef } | undefined = initialWorkspace
        ? { turn: -1, ref: initialWorkspace }
        : undefined;
      const versionLifecycle = this.versionRecorder ? {
        beforeTurn: (input: Parameters<AgentVersionRecorder<WireMessage, ModelInput<WireMessage>, ModelUsage>["beforeTurn"]>[0]) =>
          this.withoutIdleDeadline(() => this.versionRecorder!.beforeTurn(input)),
        afterAssembly: (input: Parameters<AgentVersionRecorder<WireMessage, ModelInput<WireMessage>, ModelUsage>["afterAssembly"]>[0]) =>
          this.withoutIdleDeadline(() => this.versionRecorder!.afterAssembly(input)),
        afterTurn: async (input: Parameters<AgentVersionRecorder<WireMessage, ModelInput<WireMessage>, ModelUsage>["afterTurn"]>[0]) =>
          this.withoutIdleDeadline(async () => {
            // If no tools ran in this turn (final response), `inputState` already
            // holds the verified workspace snapshot for this turn boundary.
            const reuseBefore = input.results.length === 0 && this.inputStateTurn === input.turn
              ? this.inputState?.read<AgentStateRef>("workspace")
              : undefined;
            await this.versionRecorder!.afterTurn(input, reuseBefore);
            const afterRef = this.versionRecorder!.consumeLastAfterWorkspace();
            sharedBoundaryWorkspace = afterRef ? { turn: input.turn, ref: afterRef } : undefined;
            runLog.info("trajectory.turn_timing", {
              executor: "native",
              sessionId: this.options.sessionId,
              trajectoryId: this.options.versioning!.trajectoryId,
              turn: input.turn,
              ...this.versionRecorder!.consumeTurnTiming(),
            });
          }),
      } : undefined;
      const loop = composeRuntime<WireMessage, ModelInput<WireMessage>, ModelUsage>({
        // Sum the per-turn figures into the run's total (#1109). Without this the
        // loop returns the last turn's usage and one ledger row describes one
        // turn while its timestamps describe the whole run.
        accumulateUsage: addUsage,
        maxModelTurns: effectiveModelTurns(this.options.maxModelTurns),
        maxParallelToolCalls: configuredMaxParallelToolCalls(),
        contextAssembler: {
          assemble: async (input) => {
            turnReviewFeedback = this.options.takeReviewFeedback?.();
            reviewFeedbackApplied = false;
            // Overflow retries change the history window, not the underlying facts.
            if (!input.recovery || this.inputStateTurn !== input.turn || !this.inputState) {
              await this.withoutIdleDeadline(async () => {
                const provider = (id: string, read: () => unknown | Promise<unknown>, fidelity: "captured" | "reference-only" = "captured"): StateProvider => ({
                  id,
                  capture: async () => {
                    const value = jsonValue(await read());
                    return { id, schemaVersion: 1, revision: createHash("sha256").update(canonicalState(value)).digest("hex"), value, fidelity };
                  },
                });
                const boundaryRef = sharedBoundaryWorkspace?.turn === input.turn - 1 ? sharedBoundaryWorkspace.ref : undefined;
                sharedBoundaryWorkspace = undefined;
                const workspaceProvider: StateProvider[] = this.versionRecorder
                  ? [boundaryRef
                    ? {
                      id: "workspace",
                      capture: async () => ({ id: "workspace", schemaVersion: 1, revision: boundaryRef.digest, value: boundaryRef, fidelity: "captured" }),
                    }
                    : this.versionRecorder.workspaceStateProvider()]
                  : [];
                const tCapture = performance.now();
                this.inputState = await captureStateView({
                  id: `${this.contextId}:${input.turn}`,
                  scope: this.options.sessionId,
                  signal: input.signal,
                  providers: [
                    provider("context.durable", () => this.durableContext.snapshot()),
                    provider("tools", () => ({ snapshot: this.toolRegistry.snapshot(), promptSections: this.toolRegistry.promptSections(), specs: this.toolRegistry.visibleSpecs() })),
                    provider("runtime", () => this.runtimeState()),
                    provider("authorities", async () => await this.options.versioning?.readAuthorities?.() ?? null, "reference-only"),
                    ...workspaceProvider,
                    ...(this.plugins?.contributions.flatMap((item) => item.stateProviders) ?? []),
                    ...(this.options.stateProviders ?? []),
                  ],
                });
                this.inputStateTurn = input.turn;
                if (this.versionRecorder) {
                  runLog.info("trajectory.state_capture", {
                    executor: "native", sessionId: this.options.sessionId,
                    trajectoryId: this.options.versioning!.trajectoryId, turn: input.turn,
                    reusedBoundaryWorkspace: Boolean(boundaryRef),
                    captureStateMs: Math.round(performance.now() - tCapture),
                  });
                }
              });
            }
            await this.withoutIdleDeadline(async () => {
              if (!this.inputState) throw new Error("Agent input state is not captured");
              await this.versionRecorder?.captureInputState(this.inputState, input.turn, [...input.history]);
            });
            // Compaction runs a real model stream inside assemble. It must stay
            // under the idle watchdog: suspending the deadline here would let a
            // stalled summary call hang until the hard turn deadline.
            return contextAssembler.assemble({ ...input, history: projectConfigurationHistory(input.history) });
          },
        },
        modelClient: {
          isInputTooLargeError: error => modelClient.isInputTooLargeError(error),
          invoke: async (input, signal, observer) => {
            this.emit({ type: "model_input", metrics: measureModelInput(input.systemPrompt, input.tools,
              this.toolRegistry.deferredNames(), this.options.skills?.length ?? 0) });
            const result = await modelClient.invoke(input, signal, observer);
            if (reviewFeedbackApplied && turnReviewFeedback) {
              const feedback = turnReviewFeedback;
              reviewFeedbackApplied = false;
              try {
                await this.options.reviewFeedbackDelivered?.(feedback);
              } catch (error) {
                runLog.warn("review_feedback_delivery_ack_failed", {
                  errorMessage: error instanceof Error ? error.message : String(error),
                  sessionId: this.options.sessionId,
                });
              }
            }
            if (this.versionRecorder) {
              await this.withoutIdleDeadline(() => this.versionRecorder!.modelCompleted(result));
            }
            return result;
          },
        },
        toolDispatcher: this.toolRegistry,
        eventSink: (event) => {
          this.emitRuntimeEvent(
            event,
            this.versionRecorder?.event(event),
            event.type === "model_usage" ? lastContextBudget : undefined,
          );
          if (event.type === "model_usage") reportedModelUsage = true;
          if (event.type === "completed" && event.truncated) truncatedTerminalTurn = true;
        },
        turnLifecycle: versionLifecycle,
        outputRecovery: {
          maxRecoveries: MAX_OUTPUT_RECOVERIES,
          eligible: (turn) => turn.truncated === true && turn.toolCalls.length === 0,
          feedback: (turn, attempt) => outputLimitFeedback(turn, attempt),
        },
        // #1583: a tool-using turn that stops on "Let me inspect it…" is not a
        // completed answer. Continue it once, inside the same turn, and let the
        // transcript say so. A turn that wrote an artifact already delivered
        // something and is left alone.
        preambleRecovery: {
          maxRecoveries: 1,
          eligible: ({ turn }) => !this.artifactProducedThisRun
            && isPreambleWithoutAnswer(messageText(turn.assistantMessage.content)),
          feedback: () => preambleFeedback(),
        },
        suspendAfterTurn: this.options.suspendAfterTurn,
        ...(this.options.pendingUserMessages
          ? { pendingUserMessages: () => this.options.pendingUserMessages!() as unknown as WireMessage[] }
          : {}),
        waitController: this.waitController,
      });
      // Published before the run starts so an abort has something to read: a
      // stop rejects `run`, so this reference is the only handle on the history
      // the run had built up to that point.
      this.runLoop = loop;
      const result = await loop.run(this.history, controller.signal, markProgress)
        .catch((error: unknown) => raiseForAbort(error));
      this.history = result.history;
      const usage = result.usage;
      if (!reportedModelUsage) this.emit({ type: "model_usage", ...(usage ? { usage, usageReported: true } : { usageReported: false }) });
      if (usage) this.emit({ type: "usage", usage });
      if (truncatedTerminalTurn) {
        // Fail closed with the one knob that fixes it, rather than reporting a
        // run that produced nothing as `completed`. `result.history` is kept, so
        // the trajectory still shows the turn that was cut off.
        throw new Error(
          "Native agent ended with an unrecovered output limit: the model was cut off by "
          + `max_tokens (${this.policy.maxTokens}) before it finished answering. `
          + "Raise SCIENCE_AGENT_LLM_MAX_TOKENS and retry, or ask for a smaller step.",
        );
      }
      return { finalMessages: structuredClone(this.history.filter((message) => message.role !== "system")),
        ...(result.suspended ? { suspended: true } : {}) };
    } finally {
      await this.versionRecorder?.flushEvents().catch((error: unknown) => console.error("Trajectory event flush failed", error instanceof Error ? error.message : "unknown error"));
      this.versionRecorder?.close();
      if (turnTimeoutId) clearTimeout(turnTimeoutId);
      if (idleTimeoutId) clearTimeout(idleTimeoutId);
      this.pauseRunDeadline = undefined;
      this.resumeRunDeadline = undefined;
      this.suspendIdleDeadline = undefined;
      this.externalWaitCount = 0;
      this.idleSuspensionCount = 0;
      this.reportIdleDeadlinePaused();
      await this.plugins?.dispose();
    }
  }

  private runtimeState() {
    return {
            toolState: this.toolRegistry.snapshot(),
            runContract: this.options.runContract ?? null,
            contextProjection: this.durableContext.snapshot(),
            contextInputs: { systemPrompt: this.systemPrompt, promptParts: this.promptParts,
              scope: this.options.contextScope ?? (this.options.subagent ? "subagent" : "main") },
            environments: this.options.environments ?? [],
            approvalMode: this.options.approvalMode ?? null,
            contextMode: this.options.contextAssemblyMode ?? resolveContextAssemblyMode(),

    };
  }

  private createContextRegistry(scope: AgentScope): ContextContributorRegistry<WireMessage> {
    const registry = new ContextContributorRegistry<WireMessage>();
    for (const [order, part] of this.promptParts.filter((item) => item.kind !== "skills").entries()) {
      const slot = part.kind === "identity" ? "identity"
        : part.kind === "governance" ? "governance" : "capabilities";
      registry.register(new ContextSectionContributor<WireMessage>({
        id: part.id,
        scopes: [scope],
        async contribute() {
          return { systemSections: [{
            content: part.content,
            id: part.id,
            order,
            protected: part.protected,
            slot,
          }] };
        },
      }));
    }
    if (this.options.runContract) {
      const runContract = formatRunContract(this.options.runContract);
      registry.register(new ContextSectionContributor<WireMessage>({
        id: "run.contract",
        scopes: [scope],
        async contribute() {
          return { systemSections: [{
            content: runContract,
            id: "run.contract",
            protected: true,
            slot: "run_contract",
          }] };
        },
      }));
    }
    registry.register(new ContextSectionContributor<WireMessage>({
      id: "tools.capabilities",
      stateReads: ["tools"],
      scopes: [scope],
      contribute: async ({ stateView }) => {
        const content = (stateView ? stateView.read<{ promptSections: string[] }>("tools").promptSections : this.toolRegistry.promptSections()).filter(Boolean).join("\n\n");
        return content ? { systemSections: [{ content, id: "tools.capabilities", order: 100, slot: "capabilities" }] } : {};
      },
    }));
    for (const contributor of createDurableDomainContributors<WireMessage>(this.durableContext, [scope])) {
      registry.register(contributor);
    }
    registerContextContributorFactories(
      registry,
      [
        ...(this.plugins?.contributions.flatMap((item) => item.contextFactories) ?? []),
        ...(this.options.contextContributorFactories ?? []),
      ],
      { contextId: this.contextId, scope },
    );
    return registry.freeze();
  }

  private emit(event: AgentEvent): void {
    for (const listener of this.listeners) listener(event);
  }

  private emitRuntimeEvent(
    event: RunEvent<ModelUsage>,
    evidence?: import("@sciencediscovery/schema").AgentEventEvidence,
    contextBudget?: TurnContextBudget,
  ): void {
    const emit = (value: AgentEvent) => this.emit({ ...value, ...(evidence ? { evidence } : {}) });
    switch (event.type) {
      case "turn_start":
        emit({ type: "turn_start" });
        break;
      case "response_start":
        emit({ responseId: event.responseId, turn: event.turn, type: "response_start" });
        break;
      case "model_delta":
        emit({
          type: "message_update",
          assistantMessageEvent: event.kind === "text"
            ? { type: "text_delta", delta: event.delta, responseId: event.responseId }
            : { type: "thinking_delta", delta: event.delta, responseId: event.responseId },
        });
        break;
      case "response_settled":
        emit({ responseId: event.responseId, turn: event.turn, type: "response_settled" });
        break;
      case "tool_execution_start":
        emit({
          type: "tool_execution_start",
          toolCallId: event.call.id,
          toolName: event.call.name,
          args: event.call.args,
        });
        break;
      case "tool_execution_end":
        emit({
          type: "tool_execution_end",
          toolCallId: event.call.id,
          toolName: event.call.name,
          result: {
            content: [{ type: "text", text: event.content }],
            ...(event.details !== undefined ? { details: event.details } : {}),
          },
          isError: event.isError,
        });
        break;
      case "model_usage":
        emit({
          type: "model_usage",
          usage: event.usage,
          usageReported: true,
          ...(contextBudget && event.usage ? {
            contextBudget: {
              modelContextTokens: contextBudget.modelContextTokens,
              outputReserveTokens: contextBudget.outputReserveTokens,
              ...(contextBudget.windowTokens !== undefined ? { windowTokens: contextBudget.windowTokens } : {}),
              maxInputTokens: contextBudget.maxInputTokens,
              estimatedInputTokens: contextBudget.estimatedInputTokens,
              actualInputTokens: event.usage.inputTokens,
              deviationTokens: event.usage.inputTokens - contextBudget.estimatedInputTokens,
              deviationRatio: event.usage.inputTokens / contextBudget.estimatedInputTokens,
              sources: contextBudget.sources,
            },
          } : {}),
        });
        break;
      case "completed":
        if (event.truncated) emit({ type: "turn_truncated" });
        // The one extra invocation also ended on a preamble. Recorded as the
        // same continuation outcome, but the transcript draws only one line.
        if (event.preamblePersisted) emit({ type: "turn_continued", stalled: true });
        break;
      case "context_recovery":
        if (event.reason === "preamble") emit({ type: "turn_continued" });
        break;
      case "state_changed":
        break;
    }
  }
}

const MAX_OUTPUT_RECOVERIES = 2;

/** Best-effort visible text of a wire message content (string or content blocks). */
function messageText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.map((item) => {
    if (!item || typeof item !== "object") return "";
    const record = item as Record<string, unknown>;
    if (typeof record.text === "string") return record.text;
    if (typeof record.content === "string") return record.content;
    return "";
  }).join("");
}

/** The user message that asks a cut-off turn to continue with one small action. */
function outputLimitFeedback(turn: { assistantMessage: WireMessage }, attempt: number): WireMessage {
  const excerpt = messageText(turn.assistantMessage.content).slice(0, 2000);
  let content =
    `[Output limit recovery ${attempt}/${MAX_OUTPUT_RECOVERIES}] The previous response hit its output token limit; `
    + "it was not a completed answer. NO tools from that response were executed. Earlier successful operations and "
    + "artifacts remain valid: do not replay them. Stop expanding the plan and perform ONE small useful action now. "
    + "For long files, save a short draft or append one small section per call (aim below 2000 characters). Prefer "
    + "existing artifact/file transfer tools over retyping full documents. If the task is already done, return a brief "
    + "handoff with artifact references.";
  if (excerpt) content += `\n\nPrevious unfinished text excerpt (not a completed result):\n${excerpt}`;
  return { role: "user", content };
}

/** The user message that asks a turn which stopped on a preamble for the result.
 *
 * Deliberately not another plan: the model already said what it was about to
 * do. Reusing the output-limit shape keeps one bounded continuation, not a loop.
 */
function preambleFeedback(): WireMessage {
  return { role: "user", content:
    "[Automatic continuation 1/1] Your last message only announced the next step and then stopped, so the request is still unfinished. "
    + "Do not restate the plan. Continue now with the actual work: call the tools you need and then return "
    + "the result the user asked for. If the task is already complete, state the outcome and the files it "
    + "produced instead of promising a later step." };
}

/** Build the same workspace tools as before, so handlers + governance are unchanged.
 *
 *  Exported for tests: every option here is forwarded by hand, so an option
 *  added at both ends but missed in the middle leaves its tool absent from the
 *  model's list with nothing failing anywhere. */
/** The execution tools one run gets; also what another executor must expose. */
/** The per-Session tool-output store, created once per options object so a ref
 *  published in a handoff keeps resolving for later runs. `createToolRegistry`
 *  builds its own over the same root; the store is file-backed, so the ref a
 *  handoff publishes is readable through either view (#1107). */
const toolOutputStores = new WeakMap<NativeAgentOptions, ToolOutputStore>();
function toolOutputStoreFor(options: NativeAgentOptions): ToolOutputStore {
  const existing = toolOutputStores.get(options);
  if (existing) return existing;
  const store = new ToolOutputStore({ root: toolOutputStoreRoot(options.config.dataDir, options.sessionId) });
  toolOutputStores.set(options, store);
  return store;
}

export function buildTools(options: NativeAgentOptions, deferTool?: (name: string) => boolean): AgentTool[] {
  const ptcSourcesEnabled = options.mcpTools?.some(tool => tool.ptcEligible === true
    && filterTools([tool], options.toolPolicy).length > 0) ?? false;
  return createWorkspaceTools(options.workspaceRoot, {
    analysisPreflightEnabled: options.analysisPreflightEnabled,
    ...(deferTool ? { deferTool } : {}),
    workflowProfiles: options.workflowProfiles,
    projectArtifactReadTool: options.projectArtifactReadTool,
    ...(options.compactFixedPrompt ? { compactFixedPrompt: true } : {}),
    // An oversized child result is stored where `read_tool_output` can serve it,
    // so the handoff can publish a ref instead of only a cut body (#1107).
    saveSubagentResult: async (text) => {
      const record = await toolOutputStoreFor(options).save("subagent_result", text);
      return { ref: record.ref };
    },
    enabledConnectorIds: options.enabledConnectorIds,
    ...(options.extraTools?.length ? { extraTools: options.extraTools } : {}),
    ...(ptcSourcesEnabled ? { ptcSourcesEnabled: true } : {}),
    ...(options.environments ? { environments: options.environments } : {}),
    ...(options.environmentManagement ? { environmentManagement: options.environmentManagement } : {}),
    executePython: options.executePython,
    executeShell: options.executeShell,
    ...(options.executeScientific ? { executeScientific: options.executeScientific } : {}),
    ...(options.npuBroker ? { npuBroker: options.npuBroker } : {}),
    ...(options.artifactDownload ? { artifactDownload: options.artifactDownload } : {}),
    ...(options.materializeArtifact ? { materializeArtifact: options.materializeArtifact } : {}),
    ...(options.declareArtifact ? { declareArtifact: options.declareArtifact } : {}),
    ...(options.getFileProvenance ? { getFileProvenance: options.getFileProvenance } : {}),
    ...(options.listArtifacts ? { listArtifacts: options.listArtifacts } : {}),
    ...(options.listSubagentArtifacts ? { listSubagentArtifacts: options.listSubagentArtifacts } : {}),
    ...(options.readArtifact ? { readArtifact: options.readArtifact } : {}),
    ...(options.paperExtractPdf ? { paperExtractPdf: options.paperExtractPdf } : {}),
    ...(options.readOnlyWorkspaceRoot ? { readOnlyWorkspaceRoot: options.readOnlyWorkspaceRoot } : {}),
    ...(options.skillPackagesRoot ? { skillPackagesRoot: options.skillPackagesRoot } : {}),
    ...(options.restrictSkillPackageReads ? { restrictSkillPackageReads: true } : {}),
    ...(options.loadedSkillIds ? { loadedSkillIds: options.loadedSkillIds } : {}),
    ...(options.webFetch ? { webFetch: options.webFetch } : {}),
    ...(options.webSearch ? { webSearch: options.webSearch } : {}),
    ...(options.queryGraph ? { queryGraph: options.queryGraph } : {}),
    ...(options.declareEvidence ? { declareEvidence: options.declareEvidence } : {}),
    ...(options.declareClaim ? { declareClaim: options.declareClaim } : {}),
    ...(options.reviewCheckpoint ? { reviewCheckpoint: options.reviewCheckpoint } : {}),
    localRunnerAllowed: options.localRunnerAllowed,
    ...(options.workspaceExternalRoot ? { workspaceExternalRoot: options.workspaceExternalRoot } : {}),
    ...(options.remoteRunners ? { remoteRunners: options.remoteRunners } : {}),
    ...(options.workspaceTransfers ? { workspaceTransfers: options.workspaceTransfers } : {}),
    ...(options.shellExecutions ? { shellExecutions: options.shellExecutions } : {}),
    ...(options.sandboxKindFor ? { sandboxKindFor: options.sandboxKindFor } : {}),
    ...(options.timers ? { timers: options.timers } : {}),
    ...(options.schedules ? { schedules: options.schedules } : {}),
    ...(options.runnerReadiness ? { runnerReadiness: options.runnerReadiness } : {}),
    ...(options.mcpReadiness ? { mcpReadiness: options.mcpReadiness } : {}),
    ...(options.sandboxNetwork ? { sandboxNetwork: options.sandboxNetwork } : {}),
    ...(options.directoryAccess ? { directoryAccess: options.directoryAccess } : {}),
    ...(options.directExecution ? { directExecution: options.directExecution } : {}),
    specialists: options.specialists ?? [],
    toolPolicy: options.toolPolicy,
  });
}

export function createNativeAgent(options: NativeAgentOptions): NativeAgentHandle {
  return new NativeAgent(options);
}
