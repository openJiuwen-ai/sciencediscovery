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

import type {
  AgentEvent,
  AgentHistoryMessage,
  AgentProfile,
  AgentRunInput,
  AgentRunResult,
} from "@sciencediscovery/orchestration";
import type { ContextContributorFactory } from "@sciencediscovery/context";
import type { WorkspaceAgentOptions } from "@sciencediscovery/workspace";
import { join } from "node:path";
import { RunConstraintPolicy } from "./constraint-policy.js";
import type { PlanStore } from "@sciencediscovery/plan";

import { createJiuwenSwarmAgentFactory, jiuwenSwarmConfigFromEnv } from "./jiuwenswarm-agent.js";
import {
  createNativeAgent,
  planFinalUpdateFailure,
  type CompletionGateFailure,
  type NativeAgentHandle,
  type NativeAgentOptions,
} from "../native-agent/index.js";

export interface AgentRunBindings {
  pluginSettings?: import("@sciencediscovery/plugin-sdk").PluginSettingsMap;
  disabledPlugins?: readonly string[];
  abortSignal?: AbortSignal;
  createAgent?: (options: NativeAgentOptions) => NativeAgentHandle;
  contextContributorFactories?: readonly ContextContributorFactory<AgentHistoryMessage>[];
  observer?: (event: AgentEvent) => void;
  recordEvent?: (event: import("@sciencediscovery/schema").RunStreamEvent) => Promise<void>;
  planStore?: PlanStore;
  completionGate?: () => Promise<CompletionGateFailure | undefined> | CompletionGateFailure | undefined;
  /** Host-only session state directory, outside every writable workspace. */
  constraintStateRoot?: string;
  requiredArtifacts?: readonly string[];
  requiredOperations?: readonly { tool: string; fingerprint: string }[];
  checkRequiredArtifacts?: (paths: string[]) => Promise<CompletionGateFailure | undefined>;
  authorizeWorkflow?: (workflow: string, callId: string, signal?: AbortSignal) => Promise<void>;
  runIdleTimeoutMs?: number;
  readVersioningAuthorities?: () => Promise<unknown>;
  suspendAfterTurn?: () => boolean | Promise<boolean>;
  workspace: WorkspaceAgentOptions;
}

export interface AgentRunHandle {
  abort(): void;
  beginExternalWait(): () => void;
  execute(): Promise<AgentRunResult>;
  /** The turn bound the executor actually enforced, when it can name one. A
   *  native loop reports its composed bound; an external runtime cannot, so the
   *  caller keeps the configured value there (#1113 review). */
  readonly enforcedMaxModelTurns?: number;
}

/** The native loop, unless the deployment selected the JiuwenSwarm executor. */
function defaultAgentFactory(): (options: NativeAgentOptions) => NativeAgentHandle {
  const jiuwenswarm = jiuwenSwarmConfigFromEnv();
  return jiuwenswarm ? createJiuwenSwarmAgentFactory(jiuwenswarm) : createNativeAgent;
}

export function createAgentRun(
  profile: AgentProfile,
  bindings: AgentRunBindings,
  input: AgentRunInput,
): AgentRunHandle {
  const gatewayHistory = structuredClone(input.history);
  const constraintPolicy = new RunConstraintPolicy({
    requireManifest: !profile.toolPolicy.allowedToolNames || profile.toolPolicy.allowedToolNames.includes("register_task_requirements"),
    artifacts: bindings.requiredArtifacts,
    operations: bindings.requiredOperations,
    ...(bindings.constraintStateRoot ? { statePath: join(bindings.constraintStateRoot, `${encodeURIComponent(input.requestExecutionId)}.json`) } : {}),
    reviewer: profile.resources.presetId?.startsWith("reviewer-specialist-") === true,
    authorizeWorkflow: bindings.authorizeWorkflow,
    checkArtifacts: bindings.checkRequiredArtifacts,
  });
  const completionGate = async (options: { ignorePlan?: boolean } = {}) => {
    const own = await constraintPolicy.check(options);
    const domain = await bindings.completionGate?.();
    return own && domain ? { code: own.code, message: `${own.message} ${domain.message}`, feedback: `${own.feedback}\n${domain.feedback}` } : own ?? domain;
  };
  const planStore: PlanStore | undefined = bindings.planStore ? {
    latest: signal => bindings.planStore?.latest(signal) ?? Promise.resolve(undefined),
    update: async (input, toolCallId, signal) => {
      if (input.plan.length && input.plan.every(item => item.status === "completed")) {
        const failure = await completionGate({ ignorePlan: true });
        if (failure) throw new Error(`${failure.code}: finish the registered task obligations before marking the whole plan completed`);
      }
      if (!bindings.planStore) throw new Error("Plan store is unavailable");
      return bindings.planStore.update(input, toolCallId, signal);
    },
  } : undefined;
  const agent = (bindings.createAgent ?? defaultAgentFactory())({
    ...bindings.workspace,
    constraintPolicy,
    extraTools: [...(bindings.workspace.extraTools ?? []), ...constraintPolicy.tools],
    ...(bindings.pluginSettings ? { pluginSettings: structuredClone(bindings.pluginSettings) } : {}),
    ...(bindings.disabledPlugins ? { disabledPlugins: bindings.disabledPlugins } : {}),
    versioning: {
      agentId: `${profile.kind}:${profile.gatewayThreadId}`,
      trajectoryId: input.agentRunId,
      requestExecutionId: input.requestExecutionId,
      ...(bindings.recordEvent ? { recordEvent: bindings.recordEvent } : {}),
      readAuthorities: async () => ({
        plan: await bindings.planStore?.latest() ?? null,
        resources: profile.resources,
        toolPolicy: profile.toolPolicy,
        budget: profile.budget,
        external: await bindings.readVersioningAuthorities?.() ?? null,
      }),
    },
    ...(planStore ? { planStore } : {}),
    completionGate,
    ...(bindings.contextContributorFactories?.length
      ? { contextContributorFactories: bindings.contextContributorFactories }
      : {}),
    contextScope: profile.resources.presetId?.startsWith("reviewer-specialist-")
      ? "reviewer"
      : profile.kind,
    enabledConnectorIds: profile.resources.connectorIds as WorkspaceAgentOptions["enabledConnectorIds"],
    gatewayHistory,
    ...(bindings.runIdleTimeoutMs !== undefined
      ? { runIdleTimeoutMs: bindings.runIdleTimeoutMs }
      : {}),
    // The child's declared budget now reaches the loop; the engine clamps it to
    // its own ceiling and reports the effective bound (#1106).
    maxModelTurns: profile.budget.maxModelTurns,
    runTimeoutMs: profile.budget.runTimeoutMs,
    ...(input.runContract ? { runContract: input.runContract } : {}),
    ...(bindings.suspendAfterTurn ? { suspendAfterTurn: bindings.suspendAfterTurn } : {}),
    sessionId: profile.gatewayThreadId,
    toolPolicy: {
      ...(profile.toolPolicy.allowedToolNames
        ? { allowed: profile.toolPolicy.allowedToolNames }
        : {}),
      disallowed: profile.toolPolicy.deniedToolNames,
    },
    workspaceRoot: profile.workspaceRoot,
  });
  // Both backends report one `model_usage` per model turn and then one
  // whole-loop `usage` summary. A run observer sums every `model_usage` it
  // receives, so forwarding that summary as another `model_usage` counted each
  // turn twice (#1109). Forward it only when the backend reported no per-turn
  // figure at all, which keeps such a backend's total and nothing more.
  let sawTurnUsage = false;
  const unsubscribe = bindings.observer ? agent.subscribe((event) => {
    if (event.type === "model_usage") sawTurnUsage = true;
    if (event.type === "usage" && !sawTurnUsage) {
      bindings.observer!({ ...event, type: "model_usage", usageReported: true });
    }
    bindings.observer!(event);
  }) : () => undefined;
  const abort = () => agent.abort();
  bindings.abortSignal?.addEventListener("abort", abort, { once: true });
  if (bindings.abortSignal?.aborted) abort();
  let executed = false;

  return {
    abort,
    beginExternalWait: () => agent.beginExternalWait(),
    // Read the bound from the executor every time instead of snapshotting it
    // here: a specialist whose external runtime reports itself unavailable only
    // builds its native fallback inside `execute()`, so a value captured at this
    // point would be missing for exactly the path that enforces the ceiling
    // (#1113 review).
    get enforcedMaxModelTurns() {
      return (agent as NativeAgentHandle).enforcedMaxModelTurns;
    },
    async execute() {
      if (executed) throw new Error(`AgentRun ${input.agentRunId} has already been executed`);
      executed = true;
      try {
        const result = await agent.execute(input.prompt);
        // The shared runner owns the terminal boundary for every executor. The
        // native loop uses the same gate for an in-loop corrective turn, while a
        // JiuwenSwarm or external runtime has no such seam: it must not be
        // reported complete without its explicitly declared files. A suspended
        // run has not finished, so it keeps its existing continuation semantics.
        if (!result.suspended) {
          const failure = await completionGate();
          if (failure) throw new Error(`${failure.code}: ${failure.message}`);
          const planFailure = bindings.planStore ? planFinalUpdateFailure(await bindings.planStore.latest(), result.finalMessages) : undefined;
          if (planFailure) throw new Error(`${planFailure.code}: ${planFailure.message}`);
        }
        return {
          agentRunId: input.agentRunId,
          finalMessages: result.finalMessages,
          purpose: input.purpose,
          requestExecutionId: input.requestExecutionId,
          ...(result.suspended ? { suspended: true } : {}),
        };
      } finally {
        bindings.abortSignal?.removeEventListener("abort", abort);
        unsubscribe();
      }
    },
  };
}
