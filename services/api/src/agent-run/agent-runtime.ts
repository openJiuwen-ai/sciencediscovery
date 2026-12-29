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
 * Shared agent runtime contracts, tool/prompt composition, and helpers used
 * across supported executors (JiuwenSwarm, Hyperbot, and specialist runtimes).
 */

import type { ContextAssemblyMode, ContextContributorFactory, DurableContextStore, StateProvider, AgentScope } from "@sciencediscovery/context";
import type { EvolveToolRuntime } from "@sciencediscovery/evolve";
import type { ModelEndpoint } from "@sciencediscovery/model";
import type { Agent, AgentHistoryMessage } from "@sciencediscovery/orchestration";
import type { PlanStore } from "@sciencediscovery/plan";
import {
  DEFAULT_MAX_PARALLEL_TOOL_CALLS,
  resolveMaxParallelToolCalls,
  type RuntimeToolCall,
} from "@sciencediscovery/runtime-core";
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
  type RuntimeSkill,
  type WorkspaceAgentOptions,
  type WorkspacePromptPart,
} from "@sciencediscovery/workspace";

import { createRuntimePluginScope } from "../plugins/runtime.js";
import type { AgentVersioningOptions } from "./versioning.js";

// Keep equal to `DEFAULT_SYSTEM_TIMEOUT_SETTINGS.gatewayIdleTimeoutMs`: a run
// created without an idle budget falls back to this, a new data directory to that.
export const DEFAULT_AGENT_IDLE_TIMEOUT_MS = 900_000;
export const DEFAULT_AGENT_TURN_TIMEOUT_MS = 0;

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

export interface AgentRuntimeOptions extends WorkspaceAgentOptions {
  /** Optional owner-scoped progress guidance for the next active model turn. */
  takeResearchGuidance?: () => Promise<string | undefined>;
  /** The live turn's steer inbox, read by external executors in their model gateway. */
  steer?: import("../runs/steer.js").SteerControl;
  /** Owner-scoped completion notices piggyback on a model-visible tool result.
   * Acknowledgement occurs only when the complete notice survives bounding. */
  prepareToolResultNotice?: () => ToolResultNotice | undefined;
  projectArtifactReadTool?: import("@sciencediscovery/workspace").WorkspaceToolOptions["projectArtifactReadTool"];
  versioning?: AgentVersioningOptions;
  /** Stable identity for logging/tracing; use the session id. */
  sessionId: string;
  /** The caller's turn budget. */
  maxModelTurns?: number;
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
  contextContributorFactories?: readonly ContextContributorFactory<AgentHistoryMessage>[];
  stateProviders?: readonly StateProvider[];
  disabledPlugins?: readonly string[];
  pluginSettings?: import("@sciencediscovery/plugin-sdk").PluginSettingsMap;
  /** The `/evolve-design` capability for this turn, or absent when the deployment has none. */
  evolve?: EvolveToolRuntime;
  /** Run-scoped Plan snapshot projection; when present, registers update_plan and context injection. */
  planStore?: PlanStore;
  suspendAfterTurn?: () => boolean | Promise<boolean>;
  /** Messages the reader pressed ↑ on while this run was working. */
  pendingUserMessages?: () => AgentHistoryMessage[];
}

export interface AgentRuntimeRunResult {
  finalMessages: AgentHistoryMessage[];
  suspended?: boolean;
}

export interface AgentRuntimeHandle extends Agent {
  execute(text: string): Promise<AgentRuntimeRunResult>;
  /** The transcript up to the point an aborted run reached, when available. */
  partialHistory?(): AgentRuntimeRunResult["finalMessages"];
  /** Whether this agent will actually pull pressed messages at a turn boundary. */
  deliversPendingUserMessages?(): boolean;
  /** The turn bound the executor actually enforced, when it can name one. */
  readonly enforcedMaxModelTurns?: number;
}

type WireMessage = AgentHistoryMessage;

/** The model endpoint a run talks to; shared by every executor so a model is reached the same way. */
export function modelEndpointFor(options: Pick<AgentRuntimeOptions, "config">): ModelEndpoint {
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
  options: AgentRuntimeOptions,
  durable: DurableContextStore,
  signal: AbortSignal,
  runSubagent?: WorkspaceAgentOptions["runSubagent"],
) {
  const plugins = await createRuntimePluginScope<WireMessage>({
    scope: options.contextScope ?? (options.subagent?.name === "Reviewer Specialist" ? "reviewer" : options.subagent ? "subagent" : "main"),
    planStore: options.planStore,
    evolve: options.evolve,
    workspace: { ...options, ...(runSubagent ?? options.runSubagent ? { runSubagent: runSubagent ?? options.runSubagent } : {}) },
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
  options: AgentRuntimeOptions,
  plugins: Awaited<ReturnType<typeof startPluginScope>>,
  durable: DurableContextStore,
  hooks: { deferTool?: (name: string) => boolean; onProgress?: (call: RuntimeToolCall, chunk: string) => void; recordResult?: (input: Parameters<NonNullable<ConstructorParameters<typeof ToolRegistry<WireMessage>>[1]["recordResult"]>>[0]) => Promise<void> } = {},
): ToolRegistry<WireMessage> {
  const executionTools = buildTools(options);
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
    ? "Repeated tool failures: reassess the original task and the actual errors before retrying. If a setting change could help, consider configuration(search) using a query based on your own analysis; other repairs remain valid. This reminder does not diagnose the cause or authorize any setting change."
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
  return new NoticeToolRegistry([
    ...[...executionTools, ...plugins.contributions.flatMap((item) => item.tools)].map(withNotice),
    ...createToolOutputTools(toolOutputStore, {
      tracker: new ToolOutputReadTracker(toolOutputSettings.readPolicy),
    }),
  ].map((tool) => hooks.deferTool?.(tool.name) ? { ...tool, deferred: true } : tool), {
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
  });
}

/**
 * The system prompt an agent for these options gets, and its parts. Shared by every
 * executor so the model is told the same thing wherever the loop runs.
 */
export function composeSystemPrompt(
  options: AgentRuntimeOptions,
  toolNames: ReadonlySet<string>,
  promptSkills: RuntimeSkill[],
  toolPromptSections: readonly string[] = [],
  visibleToolNames?: ReadonlySet<string>,
): { parts: WorkspacePromptPart[]; systemPrompt: string } {
  const governance = {
    projectArtifactReadTool: options.projectArtifactReadTool,
    ...(visibleToolNames ? { visibleToolNames } : {}),
    ...(options.disclosedToolNames ? { disclosedToolNames: options.disclosedToolNames } : {}),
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

/** The per-Session tool-output store, created once per options object so a ref
 *  published in a handoff keeps resolving for later runs. `createToolRegistry`
 *  builds its own over the same root; the store is file-backed, so the ref a
 *  handoff publishes is readable through either view (#1107). */
const toolOutputStores = new WeakMap<AgentRuntimeOptions, ToolOutputStore>();
function toolOutputStoreFor(options: AgentRuntimeOptions): ToolOutputStore {
  const existing = toolOutputStores.get(options);
  if (existing) return existing;
  const store = new ToolOutputStore({ root: toolOutputStoreRoot(options.config.dataDir, options.sessionId) });
  toolOutputStores.set(options, store);
  return store;
}

/** Build the workspace execution tools for one run. */
export function buildTools(options: AgentRuntimeOptions): AgentTool[] {
  return createWorkspaceTools(options.workspaceRoot, {
    analysisPreflightEnabled: options.analysisPreflightEnabled,
    workflowProfiles: options.workflowProfiles,
    projectArtifactReadTool: options.projectArtifactReadTool,
    saveSubagentResult: async (text) => {
      const record = await toolOutputStoreFor(options).save("subagent_result", text);
      return { ref: record.ref };
    },
    enabledConnectorIds: options.enabledConnectorIds,
    ...(options.extraTools?.length ? { extraTools: options.extraTools } : {}),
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
