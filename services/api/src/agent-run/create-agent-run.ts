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
import type { PlanStore } from "@sciencediscovery/plan";

import { createJiuwenSwarmAgentFactory, jiuwenSwarmConfigFromEnv } from "./jiuwenswarm-agent.js";
import { createHyperbotAgentFactory, hyperbotConfigFromEnv } from "./hyperbot-agent.js";
import { hyperbotConnectionMissing, resolveHyperbotConnection } from "./hyperbot-connection.js";
import { sdPerfApiMark } from "./sd-perf.js";
import {
  createNativeAgent,
  type NativeAgentHandle,
  type NativeAgentOptions,
} from "../native-agent/index.js";
import type { SteerControl } from "../runs/steer.js";

export interface AgentRunBindings {
  takeResearchGuidance?: NativeAgentOptions["takeResearchGuidance"];
  prepareToolResultNotice?: NativeAgentOptions["prepareToolResultNotice"];
  pluginSettings?: import("@sciencediscovery/plugin-sdk").PluginSettingsMap;
  disabledPlugins?: readonly string[];
  abortSignal?: AbortSignal;
  createAgent?: (options: NativeAgentOptions) => NativeAgentHandle;
  contextContributorFactories?: readonly ContextContributorFactory<AgentHistoryMessage>[];
  observer?: (event: AgentEvent) => void;
  recordEvent?: (event: import("@sciencediscovery/schema").RunStreamEvent) => Promise<void>;
  planStore?: PlanStore;
  runIdleTimeoutMs?: number;
  /** #3170: the run's model-call policy. Reaches every executor the run may
   *  create (native, JiuwenSwarm, Hyperbot) so a per-run retry budget is
   *  honoured wherever the model is actually called. */
  modelCallPolicy?: import("@sciencediscovery/schema").RunModelCallPolicy;
  /** Notified when the run's idle deadline pauses or resumes for an external
   *  wait, so the run stream can hide its quiet-time budget note (#1630). */
  onIdleDeadlinePaused?: (paused: boolean) => void;
  readVersioningAuthorities?: () => Promise<unknown>;
  suspendAfterTurn?: () => boolean | Promise<boolean>;
  /** The live turn's steer inbox, when its executor can carry one. */
  steer?: SteerControl;
  /** Messages the reader pressed ↑ on while this run was working, pulled by the
   *  loop at each turn boundary. Returns them in the order the presses were
   *  made and returns nothing once the queue is empty — the caller is
   *  responsible for both, because only it knows what "pressed" means. */
  pendingUserMessages?: () => AgentHistoryMessage[];
  workspace: WorkspaceAgentOptions;
}

export interface AgentRunHandle {
  abort(): void;
  beginExternalWait(): () => void;
  execute(): Promise<AgentRunResult>;
  /** The transcript a rejected run reached before it stopped.
   *
   *  `execute` rejects on a stop, so the caller never receives `finalMessages`
   *  even though tools may already have run. Empty when the run reached no
   *  messages, and on a backend that cannot report a partial transcript. */
  partialHistory(): AgentHistoryMessage[];
  /** Whether the agent this run created will pull pressed messages at a turn
   *  boundary. Absent means the backend does not report it, which is read as
   *  "no" — see `NativeAgentHandle.deliversPendingUserMessages`. */
  deliversPendingUserMessages(): boolean;
  /** The turn bound the executor actually enforced, when it can name one. A
   *  native loop reports its composed bound; an external runtime cannot, so the
   *  caller keeps the configured value there (#1113 review). */
  readonly enforcedMaxModelTurns?: number;
}

/** Human names for the fields the connection form leaves empty. */
const HYPERBOT_MISSING_LABELS: Record<string, string> = {
  url: "SCIENCE_AGENT_HYPERBOT_URL",
  token: "SCIENCE_AGENT_HYPERBOT_TOKEN",
  modelRoute: "SCIENCE_AGENT_HYPERBOT_MODEL_ROUTE",
  model: "SCIENCE_AGENT_HYPERBOT_MODEL or SCIENCE_AGENT_HYPERBOT_GATEWAY_TOKEN",
};

/** The error a run raises while the Hyperbot connection is incomplete. The
 *  stable `code` lets the desktop show its own actionable wording; the message
 *  stays readable on its own for logs and non-desktop clients. */
function hyperbotUnconfiguredError(reason?: string, env: NodeJS.ProcessEnv = {}): Error {
  const missing = hyperbotConnectionMissing(env).map((field) => HYPERBOT_MISSING_LABELS[field] ?? field);
  const detail = reason ?? (missing.length
    ? `missing ${missing.join(", ")}`
    : "its connection settings are incomplete");
  const error = new Error(
    `Hyperbot needs its connection settings: ${detail}. Open Settings › Hyperbot connection and add them.`,
  ) as Error & { code: string };
  error.code = "hyperbot-unconfigured";
  return error;
}

export function configuredAgentExecutor(
  env: NodeJS.ProcessEnv = process.env,
  options: { dataDir?: string; repositoryRoot?: string } = {},
) {
  const selected = env.SCIENCE_AGENT_EXECUTOR?.trim();
  if (selected && !["native", "jiuwenswarm", "hyperbot"].includes(selected)) {
    throw new Error("SCIENCE_AGENT_EXECUTOR must be native, jiuwenswarm, or hyperbot");
  }
  // The connection may come from the product's settings file instead of the
  // environment. Reading it here (per call, not once at startup) is what makes
  // a save from the settings page apply to the next message.
  const dataDir = options.dataDir ?? env.SCIENCE_DISCOVERY_DATA_DIR?.trim() ?? env.SCIENCE_AGENT_DATA_DIR?.trim();
  let hyperbotEnv = env;
  let connectionError: string | undefined;
  if (selected === "hyperbot" && dataDir) {
    const resolved = resolveHyperbotConnection({ dataDir, env, ...(options.repositoryRoot ? { repositoryRoot: options.repositoryRoot } : {}) });
    hyperbotEnv = resolved.env;
    connectionError = resolved.error;
  }
  const hyperbot = connectionError ? undefined : hyperbotConfigFromEnv(hyperbotEnv);
  if (hyperbot) return {
    name: "hyperbot" as const,
    factory: createHyperbotAgentFactory(hyperbot),
    // Only the gateway route exposes each model request to the API. A fixed
    // route goes straight to the provider, so there is nowhere to append a steer.
    steerSupported: hyperbot.mode === "gateway",
    // The queue's turn boundary is a different channel, and this backend does
    // not carry one: its gateway is wired for a steer but has no pull of its
    // own. A press must stay in the queue for the next run rather than be
    // written into a transcript no loop will read it from.
    deliverySupported: false,
    // The route decides which per-run limits the backend can honor (#3168).
    hyperbotMode: hyperbot.mode,
  };
  if (selected === "hyperbot") {
    // Hyperbot selected without connection settings: keep reporting hyperbot
    // (never fall through to JiuwenSwarm/native) and fail only when a run is
    // created, with the configuration error the operator can act on.
    return {
      name: "hyperbot" as const,
      factory: (): NativeAgentHandle => {
        throw hyperbotUnconfiguredError(connectionError, hyperbotEnv);
      },
      steerSupported: false,
      deliverySupported: false,
      hyperbotMode: undefined,
    };
  }
  const jiuwenswarm = jiuwenSwarmConfigFromEnv(env);
  return jiuwenswarm
    ? {
      name: "jiuwenswarm" as const,
      factory: createJiuwenSwarmAgentFactory(jiuwenswarm),
      steerSupported: true,
      // A coarse gate only: it says this backend can carry the queue's pull at
      // all, so a run on it is worth polling for presses. Whether this
      // particular run does is the agent's to answer — Swarm's own sub-agents
      // make their calls through the same gateway, and the adapter withholds
      // the channel in that mode. The collector asks the agent on every
      // collect; nothing writes a message on the strength of this flag.
      deliverySupported: true,
      hyperbotMode: undefined,
    }
    // The native loop gets its own steer path in a follow-up; until then the
    // route must reject rather than accept a message it can never deliver.
    : { name: "native" as const, factory: createNativeAgent, steerSupported: false, deliverySupported: true, hyperbotMode: undefined };
}

export function createAgentRun(
  profile: AgentProfile,
  bindings: AgentRunBindings,
  input: AgentRunInput,
): AgentRunHandle {
  const gatewayHistory = structuredClone(input.history);
  const resolvedExecutor = bindings.createAgent ? undefined : configuredAgentExecutor();
  const agent = (bindings.createAgent ?? resolvedExecutor!.factory)({
    ...bindings.workspace,
    ...(bindings.takeResearchGuidance ? { takeResearchGuidance: bindings.takeResearchGuidance } : {}),
    ...(bindings.prepareToolResultNotice ? { prepareToolResultNotice: bindings.prepareToolResultNotice } : {}),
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
    ...(bindings.planStore ? { planStore: bindings.planStore } : {}),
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
    ...(bindings.modelCallPolicy ? { modelCallPolicy: bindings.modelCallPolicy } : {}),
    ...(bindings.onIdleDeadlinePaused ? { onIdleDeadlinePaused: bindings.onIdleDeadlinePaused } : {}),
    // The child's declared budget now reaches the loop; the engine clamps it to
    // its own ceiling and reports the effective bound (#1106).
    maxModelTurns: profile.budget.maxModelTurns,
    runTimeoutMs: profile.budget.runTimeoutMs,
    ...(input.runContract ? { runContract: input.runContract } : {}),
    ...(bindings.suspendAfterTurn ? { suspendAfterTurn: bindings.suspendAfterTurn } : {}),
    ...(bindings.steer ? { steer: bindings.steer } : {}),
    ...(bindings.pendingUserMessages ? { pendingUserMessages: bindings.pendingUserMessages } : {}),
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
    // Unwrapped from the native handle rather than added to `Agent`: an external
    // backend (JiuwenSwarm) has no local loop to read and answers `[]`, which is
    // the honest answer for a run that settled inside another process.
    partialHistory: () => (agent as NativeAgentHandle).partialHistory?.() ?? [],
    deliversPendingUserMessages: () => (agent as NativeAgentHandle).deliversPendingUserMessages?.() ?? false,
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
      if (profile.kind === "main" && resolvedExecutor && resolvedExecutor.name !== "jiuwenswarm") {
        sdPerfApiMark("jw-skipped", 0);
      }
      try {
        const result = await agent.execute(input.prompt);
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
