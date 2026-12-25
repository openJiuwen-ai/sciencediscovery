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

import type { ConnectorId } from "./connectors.js";
import type { ExecutionLanguage, KernelMode, KernelSession } from "./environment.js";
import type { ModelThinkingEffort, ModelThinkingMode } from "./model-usage.js";
import type { NpuJob } from "./npu-job.js";

export type RuntimeSettingsField =
  | "defaultApprovalMode"
  | "externalEnvironmentId"
  | "plugins"
  | "enabledConnectorIds"
  | "enabledSkillLibraries"
  | "enabledSkillIds"
  | "ideaTreeOverride"
  | "modelId"
  | "reviewModelId"
  | "reviewThinkingEffort"
  | "semanticReviewEnabled"
  | "skillSelectionMode"
  | "thinkingEffort"
  | "thinkingMode";

export type RuntimeSettingsSource = "global" | "project" | "session" | "unset";

export const SKILL_SELECTION_MODES = ["all", "selected"] as const;

/**
 * `all` exposes every installed skill; `selected` restricts the Session to the
 * `enabledSkillIds` whitelist. Skill selection is configured from the Project
 * layer down — Global defaults never contribute to it.
 */
export type SkillSelectionMode = typeof SKILL_SELECTION_MODES[number];

export const DEFAULT_SKILL_SELECTION_MODE: SkillSelectionMode = "all";

/**
 * The connector selection a Session gets when no layer (Global, Project, Session) sets one: Web access on, every
 * data source and custom MCP server off. A list set at any layer, even an empty one, replaces it whole.
 */
export const DEFAULT_ENABLED_CONNECTOR_IDS: readonly ConnectorId[] = ["web"];

/** Runtime settings fields that only Project and Session layers may set. */
export const SKILL_SELECTION_FIELDS: readonly RuntimeSettingsField[] = ["enabledSkillIds", "enabledSkillLibraries", "skillSelectionMode"];

export function isSkillSelectionMode(value: unknown): value is SkillSelectionMode {
  return SKILL_SELECTION_MODES.includes(value as SkillSelectionMode);
}

export interface RuntimeSettingsOverrides {
  /** Global/Project default for new Sessions only; never changes existing Sessions. */
  defaultApprovalMode?: import("./plan.js").ApprovalMode;
  /**
   * Session-only external environment selection. Absent follows the global
   * default, `null` explicitly forces the managed environment, and a string
   * names an external environment. Changes affect subsequent executions.
   */
  externalEnvironmentId?: string | null;
  /** Per-plugin overrides. Changes affect newly queued runs, never an active composition. */
  plugins?: Record<string, { enabled?: boolean; config?: Record<string, import("./mcp-result.js").JsonValue> }>;
  enabledConnectorIds?: ConnectorId[];
  enabledSkillLibraries?: EnabledSkillLibrary[];
  enabledSkillIds?: string[];
  /** Idea Tree research parameters overridden for one layer. Only the five
   *  fields the settings editors expose can be overridden; the rest keep the
   *  value from the layer below, and `resolveIdeaTreeSettings` fills whatever
   *  no layer set from the global settings. */
  ideaTreeOverride?: IdeaTreeSettingsOverride;
  modelId?: string;
  reviewModelId?: string;
  /** Thinking effort of the Reviewer Specialist's semantic (Deep) review,
   *  independent of the conversation's. Unset keeps the review on the model
   *  profile's own thinking setting; set, it turns thinking on at the nearest
   *  stop the model accepts, and a model without an effort control ignores it. */
  reviewThinkingEffort?: ModelThinkingEffort;
  semanticReviewEnabled?: boolean;
  skillSelectionMode?: SkillSelectionMode;
  /** Per-scope thinking overrides. They sit on top of the selected model
   *  profile's own thinking configuration and only take effect where the
   *  profile's API variant has a real thinking control field. */
  thinkingEffort?: ModelThinkingEffort;
  thinkingMode?: ModelThinkingMode;
}

/** Tri-state Session environment choice; `inherit` follows the global default. */
export type SessionEnvironmentSelection =
  | { mode: "inherit" }
  | { mode: "managed" }
  | { mode: "external"; environmentId: string };

export interface EffectiveRuntimeSettings {
  defaultApprovalMode?: import("./plan.js").ApprovalMode;
  /** Resolved session override: absent follows global, null is managed, string is external. */
  externalEnvironmentId?: string | null;
  plugins?: RuntimeSettingsOverrides["plugins"];
  enabledConnectorIds: ConnectorId[];
  /** Versioned skill libraries searched at run creation/execution time. */
  enabledSkillLibraries: EnabledSkillLibrary[];
  /** Resolved skill set: the whole catalog in `all` mode, the whitelist in `selected`. */
  enabledSkillIds: string[];
  /** Idea Tree overrides after the layer merge, still partial. A research is
   *  created with `resolveIdeaTreeSettings(sessionId)`, which applies these to
   *  the global settings; the run snapshot deliberately does not freeze them. */
  ideaTreeOverride?: IdeaTreeSettingsOverride;
  modelId?: string;
  reviewModelId?: string;
  reviewThinkingEffort?: ModelThinkingEffort;
  semanticReviewEnabled: boolean;
  skillSelectionMode: SkillSelectionMode;
  thinkingEffort?: ModelThinkingEffort;
  thinkingMode?: ModelThinkingMode;
}

export interface EnabledSkillLibrary {
  libraryId: string;
  /** Omit or set to "head" to pin the current head when the run is queued. */
  versionId?: string;
  /** Higher priority wins when multiple libraries contain the same skill id. */
  priority?: number;
  /** Per-library candidate cap before the run-wide recall limit is applied. */
  limit?: number;
}

export interface ResolvedRuntimeSettings {
  effective: EffectiveRuntimeSettings;
  sources: Record<RuntimeSettingsField, RuntimeSettingsSource>;
}

export interface RuntimeSettingsDetails extends ResolvedRuntimeSettings {
  overrides: RuntimeSettingsOverrides;
  /** Parent-only plugin layer, for previewing removal of an override without stale effective values. */
  inheritedPlugins?: RuntimeSettingsOverrides["plugins"];
}

export const REVIEWER_SPECIALIST_LEVELS = ["quick", "deep"] as const;

export type ReviewerSpecialistLevel = typeof REVIEWER_SPECIALIST_LEVELS[number];

export const DEFAULT_REVIEWER_SPECIALIST_LEVEL: ReviewerSpecialistLevel = "quick";

/** Legacy persisted metadata; completed feedback is now always read-only. */
export const REVIEWER_FEEDBACK_POLICIES = ["record", "explain", "suggest", "repair"] as const;

export type ReviewerFeedbackPolicy = typeof REVIEWER_FEEDBACK_POLICIES[number];

/** Retained for compatibility with older persisted settings. */
export const DEFAULT_REVIEWER_FEEDBACK_POLICY: ReviewerFeedbackPolicy = "record";

const REVIEWER_SPECIALIST_LEVEL_RANK: Record<ReviewerSpecialistLevel, number> = {
  quick: 0,
  deep: 1,
};

/** Deep includes the deterministic Quick checks and semantic model review. */
export function reviewerSpecialistSupportsLevel(
  selected: ReviewerSpecialistLevel,
  required: ReviewerSpecialistLevel,
): boolean {
  return REVIEWER_SPECIALIST_LEVEL_RANK[selected] >= REVIEWER_SPECIALIST_LEVEL_RANK[required];
}

export interface ReviewerSpecialistSettings {
  enabled: boolean;
  /** Legacy setting retained for persisted/API compatibility; no longer user-configurable. */
  feedbackPolicy: ReviewerFeedbackPolicy;
}

/** Product default for the global Reviewer Specialist master switch (see #323 / #413). */
export const DEFAULT_REVIEWER_SPECIALIST_SETTINGS: ReviewerSpecialistSettings = {
  enabled: true,
  feedbackPolicy: DEFAULT_REVIEWER_FEEDBACK_POLICY,
};

/** Reviewer behaviour that belongs to one Session, not the global Specialist switch. */
export interface SessionReviewerSpecialistSettings {
  automaticReviewEnabled: boolean;
  level: ReviewerSpecialistLevel;
}

/** Product default for new Sessions: automatic review on at the Quick level. */
export const DEFAULT_SESSION_REVIEWER_SPECIALIST_SETTINGS: SessionReviewerSpecialistSettings = {
  automaticReviewEnabled: true,
  level: DEFAULT_REVIEWER_SPECIALIST_LEVEL,
};

export type TimeoutKind =
  | "gateway_idle"
  | "gateway_turn"
  | "kernel_idle"
  | "permission_wait"
  | "runner_exec";

/**
 * Product-level wall-clock timeouts. A value of 0 disables that timeout.
 * Security protocol windows (for example request-signature freshness) are
 * intentionally outside this user-configurable contract.
 */

export interface SystemTimeoutSettings {
  gatewayIdleTimeoutMs: number;
  gatewayTurnTimeoutMs: number;
  kernelIdleTimeoutMs: number;
  permissionWaitTimeoutMs: number;
  runnerExecTimeoutMs: number;
}

export const DEFAULT_SYSTEM_TIMEOUT_SETTINGS: SystemTimeoutSettings = {
  // Fifteen minutes without stream output or progress (#1821). The earlier
  // four minutes ended runs whose model call or tool step was silent but still
  // working; this is the allowance the real-E2E workflows already run under.
  gatewayIdleTimeoutMs: 900_000,
  gatewayTurnTimeoutMs: 0,
  kernelIdleTimeoutMs: 0,
  permissionWaitTimeoutMs: 0,
  runnerExecTimeoutMs: 0,
};

/**
 * Product-level resource quotas. For byte quotas, 0 disables the limit
 * (unlimited workspace / upload, or no output truncation).
 * Subagent concurrency instead requires an integer from 1 to 10.
 */
export interface SystemQuotaSettings {
  /** Per parent run, queued tasks wait without consuming a child execution deadline. Defaults to 10. */
  maxConcurrentSubagents?: number;
  /**
   * Built-in Runner CPU affinity by count: bind executions to the first N cores
   * the Runner may use. 0 disables a count limit; mutually exclusive with
   * `runnerCpuCoreIds`.
   */
  runnerMaxCpuCores?: number;
  /**
   * Built-in Runner CPU affinity by exact core IDs; empty disables a list
   * limit and is mutually exclusive with a positive `runnerMaxCpuCores`.
   */
  runnerCpuCoreIds?: number[];
  /** Combined stdout+stderr retain budget for one execution; 0 disables truncation. */
  runnerMaxOutputBytes: number;
  /**
   * Session workspace total quota for runner execution and upload accumulation.
   * 0 disables the quota.
   */
  runnerMaxWorkspaceBytes: number;
  /** Multipart upload per-file limit; 0 disables the per-file cap. */
  uploadMaxFileBytes: number;
  /** Multipart upload request-body limit; 0 disables the request cap. */
  uploadMaxRequestBytes: number;
}

/** Defaults: 10 GiB workspace, 1 GiB output, 1 GiB upload file, 10 GiB upload request. */
export const DEFAULT_SYSTEM_QUOTA_SETTINGS: SystemQuotaSettings = {
  runnerMaxCpuCores: 0,
  runnerCpuCoreIds: [],
  runnerMaxOutputBytes: 1_073_741_824,
  runnerMaxWorkspaceBytes: 10_737_418_240,
  uploadMaxFileBytes: 1_073_741_824,
  uploadMaxRequestBytes: 10_737_418_240,
};

/**
 * Memory-graph runtime settings. The `enabled` toggle is the single switch
 * (the old `SCIENCE_AGENT_MEMORY_GRAPH_ENABLED` env capability was removed):
 * off → sink writes and reads short-circuit, but the sidecar keeps idling
 * and existing graph data is preserved. `neo4jHttp`/`neo4jUser` are the
 * connection defaults; the password is a write-only store secret (see
 * `MemoryGraphSettingsDetails.hasNeo4jPassword`), never returned in cleartext.
 */
export type MemoryGraphBackend = "local" | "neo4j";

export interface MemoryGraphSettings {
  enabled: boolean;
  /** `local` keeps the graph as JSONL files (default, nothing to install);
   *  `neo4j` uses the external server configured by the fields below. */
  backend: MemoryGraphBackend;
  neo4jHttp: string;
  neo4jUser: string;
}

export const DEFAULT_MEMORY_GRAPH_SETTINGS: MemoryGraphSettings = {
  // On for a new data directory: the local backend needs nothing installed. A directory keeps the value it
  // was created with, so an existing installation is not switched on behind its user's back.
  enabled: true,
  backend: "local",
  neo4jHttp: "http://127.0.0.1:7474",
  neo4jUser: "neo4j",
};

/**
 * Memory-graph settings as returned to the UI. Carries the live sidecar
 * health (`memoryGraphStatus`, same values as `/api/health.memoryGraph`:
 * `healthy`/`degraded`/`unauthorized`/`disabled`/`needs-password`).
 * `unauthorized` means the service is reachable but rejected this
 * installation's internal token, so every query would fail even though
 * `/health` answers. The settings editor's status badge needs no independent
 * polling. The password is never sent back — only whether one is set.
 */
export interface MemoryGraphSettingsDetails {
  enabled: boolean;
  backend: MemoryGraphBackend;
  neo4jHttp: string;
  neo4jUser: string;
  hasNeo4jPassword: boolean;
  memoryGraphStatus: string;
}

/**
 * Memory-graph settings write payload. Each field is optional and independent
 * — saving the password does NOT flip `enabled`; the user toggles `enabled`
 * explicitly. `neo4jPassword` is write-only: a string sets/replaces it, `null`
 * removes it; omitting the key leaves the stored value untouched.
 */
export interface UpdateMemoryGraphSettingsRequest {
  enabled?: boolean;
  backend?: MemoryGraphBackend;
  neo4jHttp?: string;
  neo4jUser?: string;
  neo4jPassword?: string | null;
}

/** Maximum length of a custom Idea Tree stage prompt accepted by the
 *  settings API and the desktop settings pane. Prompts stored before this
 *  limit existed remain readable and keep applying to research runs; only a
 *  new write above the limit is rejected. */
export const IDEA_TREE_PROMPT_MAX_LENGTH = 1000;

/**
 * Idea Tree 系统设置。存在于 System Settings 中，不在 Session 级别。
 * 用户输入 /idea-tree 命令触发 idea-tree 功能，参数从此设置注入。
 * 空值即默认：未填写的字段使用代码默认值。
 * 生效时机：保存后对后续 Run 立即生效，进行中的 Run 不受影响。
 */
export interface IdeaTreeSettings {
  templateId: "scientific-hypothesis-general/v1" | "water-treatment-materials/v1";
  explorationIntensity: "quick" | "standard" | "deep";
  maxTokens?: number | null;
  /** 建树默认参数 */
  maxDepth: number;
  maxNodes: number;
  /** 评分方向 */
  scoreDirection: "maximize" | "minimize";

  /** Design 阶段（Creative Designer）system prompt 覆盖，最长 IDEA_TREE_PROMPT_MAX_LENGTH 字符 */
  designSystemPrompt?: string;

  /** Aggregator 的 system prompt 覆盖，最长 IDEA_TREE_PROMPT_MAX_LENGTH 字符 */
  aggregatorSystemPrompt?: string;

  /** PROPAGATE 阶段 insight 合成指令覆盖，最长 IDEA_TREE_PROMPT_MAX_LENGTH 字符。只影响合成指令文本，不触碰 runtime 的 childDigest 校验与逐级传播队列 */
  propagateInsightSystemPrompt?: string;
}

/** The five Idea Tree fields a Session may override — the catalog scopes the
 *  setting to `system` and `session`, so a Global or Project write has the field
 *  stripped. Each member is optional: a Session overrides what it means to
 *  change and inherits the rest, so lowering `maxDepth` keeps the global
 *  template. */
export interface IdeaTreeSettingsOverride {
  templateId?: IdeaTreeSettings["templateId"];
  explorationIntensity?: IdeaTreeSettings["explorationIntensity"];
  maxDepth?: number;
  maxNodes?: number;
  scoreDirection?: IdeaTreeSettings["scoreDirection"];
}

export const DEFAULT_IDEA_TREE_SETTINGS: IdeaTreeSettings = {
  templateId: "scientific-hypothesis-general/v1",
  explorationIntensity: "standard",
  maxTokens: null,
  maxDepth: 5,
  maxNodes: 100,
  scoreDirection: "maximize",
};

/** Idea Tree 设置返回给前端的视图 */
export interface IdeaTreeSettingsDetails {
  templateId: "scientific-hypothesis-general/v1" | "water-treatment-materials/v1";
  explorationIntensity: "quick" | "standard" | "deep";
  maxTokens?: number | null;
  maxDepth: number;
  maxNodes: number;
  scoreDirection: "maximize" | "minimize";
  designSystemPrompt?: string;
  aggregatorSystemPrompt?: string;
  propagateInsightSystemPrompt?: string;
}

/** Idea Tree 设置写入 payload。每个字段可选，独立更新。空值（空字符串/undefined）即使用默认；prompt 字段最长 IDEA_TREE_PROMPT_MAX_LENGTH 字符。 */
export interface UpdateIdeaTreeSettingsRequest {
  templateId?: "scientific-hypothesis-general/v1" | "water-treatment-materials/v1";
  explorationIntensity?: "quick" | "standard" | "deep";
  maxTokens?: number | null;
  maxDepth?: number;
  maxNodes?: number;
  scoreDirection?: "maximize" | "minimize";
  designSystemPrompt?: string | null;
  aggregatorSystemPrompt?: string | null;
  propagateInsightSystemPrompt?: string | null;
}

export interface RuntimeSessionRun {
  lastActivityAt: string;
  projectId: string;
  runId: string;
  sessionId: string;
  startedAt: string;
  status: "blocked" | "queued" | "running";
  title: string;
}

export interface RunnerExecutionStatus {
  agentId: string;
  executionId: string;
  kernelMode: KernelMode;
  language: ExecutionLanguage;
  queuedAt: string;
  sessionId: string;
  startedAt?: string;
  status: "queued" | "running";
}

export interface RunnerRuntimeStatus {
  activeExecutions: RunnerExecutionStatus[];
  capturedAt: string;
  kernels: KernelSession[];
  npuJobs: NpuJob[];
  runnerVersion: string;
  status: "ok";
}

export interface RuntimeStatus {
  capturedAt: string;
  runner:
    | RunnerRuntimeStatus
    | {
        activeExecutions: [];
        error: string;
        kernels: [];
        status: "unavailable";
      };
  sessions: RuntimeSessionRun[];
}
