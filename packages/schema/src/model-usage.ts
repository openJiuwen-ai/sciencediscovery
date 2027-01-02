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

// Type-only, so the mutual reference with model-provider.ts costs nothing at
// runtime: the fact-override shape is defined next to the catalog types it
// competes with, and consumed here by the profile that stores it.
import type { ModelEndpointFacts, ModelFactOverrides } from "./model-provider.js";
import type { ProxyPolicy } from "./proxy.js";

export type ModelApiProtocol =
  | "anthropic-messages"
  | "openai-chat-completions"
  | "openai-responses";

export type ModelApiVariant =
  | "anthropic-adaptive"
  | "anthropic-legacy"
  | "deepseek"
  | "gemini"
  | "kimi-k3"
  | "minimax"
  | "ollama"
  | "openai"
  | "qwen"
  | "responses";

export type ModelThinkingMode = "auto" | "disabled" | "enabled";
export type ModelThinkingEffort = "low" | "medium" | "high" | "xhigh" | "max";

/** Every effort stop the product knows, weakest first. A model accepts a subset. */
export const MODEL_THINKING_EFFORTS: readonly ModelThinkingEffort[] = ["low", "medium", "high", "xhigh", "max"];

export const MODEL_API_VARIANTS: Record<ModelApiProtocol, readonly ModelApiVariant[]> = {
  "openai-chat-completions": ["openai", "deepseek", "kimi-k3", "qwen", "minimax", "gemini", "ollama"],
  "openai-responses": ["responses"],
  "anthropic-messages": ["anthropic-adaptive", "anthropic-legacy"],
};

export const DEFAULT_MODEL_API_VARIANT: Record<ModelApiProtocol, ModelApiVariant> = {
  "openai-chat-completions": "openai",
  "openai-responses": "responses",
  "anthropic-messages": "anthropic-adaptive",
};

/** Variants whose thinking toggle maps to real wire fields. The rest treat
 *  `enabled`/`disabled` as display-only because their endpoints have no
 *  compatible control field. */
export const THINKING_CONTROL_VARIANTS: readonly ModelApiVariant[] = [
  "anthropic-adaptive",
  "anthropic-legacy",
  "deepseek",
  "gemini",
  "kimi-k3",
  "minimax",
  "qwen",
  "responses",
];

/** Variants that send a thinking-effort field when thinking is enabled. */
export const THINKING_EFFORT_VARIANTS: readonly ModelApiVariant[] = [
  "anthropic-adaptive",
  "anthropic-legacy",
  "deepseek",
  "gemini",
  "kimi-k3",
  "responses",
];

/**
 * Bounds for one model connectivity probe. They live next to the profile the
 * value is stored on so the service and every client clamp it the same way.
 * The default is what a gateway that merely answers slowly needs: ten seconds
 * read a working but cold-starting model as broken (#1750).
 */
export const DEFAULT_MODEL_CONNECTIVITY_TIMEOUT_MS = 30_000;
export const MIN_MODEL_CONNECTIVITY_TIMEOUT_MS = 1;
export const MAX_MODEL_CONNECTIVITY_TIMEOUT_MS = 60_000;

export interface ModelProfile {
  apiProtocol?: ModelApiProtocol;
  apiVariant?: ModelApiVariant;
  baseUrl: string;
  /** This model's own limit for one 「测试」, in milliseconds. Absent keeps the
   *  deployment environment's value, then the product default. */
  connectivityTimeoutMs?: number;
  createdAt: string;
  /** The limit a test of this profile runs under right now: its own value, else
   *  the deployment environment's, else the product default. The service adds it
   *  when it lists profiles, so a client can show what the next test will wait
   *  for instead of assuming the default. It is never stored or written. */
  effectiveConnectivityTimeoutMs?: number;
  /** Limit facts the provider's own model listing reported when this profile
   *  was added. Kept on the profile so a run can honour the serving endpoint's
   *  window even after the listing cache expires or a later listing omits it.
   *  User `facts` still outrank these values. */
  endpointFacts?: ModelEndpointFacts;
  /** Facts the user stated for this model. Saved here rather than in the
   *  catalog snapshot, so refreshing the catalog cannot overwrite them. */
  facts?: ModelFactOverrides;
  hasApiToken: boolean;
  id: string;
  /** The last connectivity probe, kept so a failure survives leaving the
   *  settings page. Diagnostic state only: it never holds a credential. */
  lastConnectivityTest?: ModelConnectivityTestRecord;
  model: string;
  name: string;
  /** Provider this profile belongs to. Connection fields (base URL, protocol,
   *  variant, proxy) mirror the provider and the provider's token is used
   *  when the profile has none of its own. Absent for standalone profiles. */
  providerId?: string;
  proxyPolicy: ProxyPolicy;
  thinkingEffort?: ModelThinkingEffort;
  thinkingMode?: ModelThinkingMode;
  updatedAt: string;
  vision: boolean;
}

export type ModelConnectivityTestCategory =
  | "ok"
  | "missing_token"
  | "authorization"
  | "not_found"
  | "rate_limited"
  | "timeout"
  | "network"
  | "provider_error"
  | "invalid_response";

export interface ModelCompatibilityOutcome {
  /** Valid response exhausted the small synthetic budget; not confirmed compatible. */
  inconclusiveReason?: "output_limit";
  category: ModelConnectivityTestCategory;
  message: string;
  ok: boolean;
  providerStatus?: number;
}

/** Snapshot of the manually selected target; never an Agent permission grant. */
export interface ManualModelDestination {
  baseUrl: string;
  profileUpdatedAt: string;
}

export interface ModelConnectivityTestResult {
  inconclusiveReason?: ModelCompatibilityOutcome["inconclusiveReason"];
  category: ModelConnectivityTestCategory;
  latencyMs: number;
  message: string;
  ok: boolean;
  providerStatus?: number;
  testedAt: string;
  protocols?: Array<{
    apiProtocol: ModelApiProtocol;
    basic: ModelCompatibilityOutcome;
    streaming: ModelCompatibilityOutcome;
    tools: ModelCompatibilityOutcome;
    usage: "available" | "unknown";
  }>;
}

/**
 * The last probe kept on a profile, success or failure.
 *
 * It carries the destination it measured because the profile can be edited
 * afterwards: "timed out" has to keep meaning "timed out against this
 * endpoint", not against whatever the row points at today (#1750).
 */
export interface ModelConnectivityTestRecord extends ModelConnectivityTestResult {
  destination: {
    apiProtocol: ModelApiProtocol;
    apiVariant?: ModelApiVariant;
    baseUrl: string;
  };
  /** Fixed copy: the probe only ever writes its own sentences here. The record
   *  is stored in plaintext and copied to the clipboard, so never splice
   *  provider text, a response body or a token into this field. */
  message: string;
  /** The limit the probe ran under, so a timeout can be explained. */
  timeoutMs: number;
}

export interface ModelRunInfo {
  id: string;
  model: string;
  name: string;
}

export type ModelInvocationKind =
  | "delegation-track"
  /** A `/evolve-design` search's mutation calls. Its own kind because a search's spend
   *  is not a chat turn: the usage page has to be able to say "this went on
   *  evolution" rather than burying it among the turns. */
  | "evolve"
  /** A sketch or an image read from the composer's sketchpad, through the ink worker's loopback grant. */
  | "ink-reading"
  | "paper-vision"
  | "review-correction"
  | "semantic-review"
  | "session-naming"
  | "task";

export type ModelUsageStatus = "provider-not-reported" | "reported";
export type ModelInvocationOutcome = "cancelled" | "completed" | "failed";

export interface ModelInvocationUsage {
  attemptIndex: number;
  cacheReadTokens: number | null;
  cacheWriteTokens: number | null;
  costUsd: number | null;
  finishedAt: string;
  id: string;
  inputTokens: number | null;
  invocationId: string;
  invocationKind: ModelInvocationKind;
  model: string;
  modelProfileId: string;
  modelProfileName: string;
  outcome?: ModelInvocationOutcome;
  outputTokens: number | null;
  projectId?: string;
  promptManifestId?: string;
  /** Provider-reported hidden reasoning tokens, when the provider exposes them. */
  reasoningTokens?: number | null;
  runId?: string;
  sessionId: string;
  startedAt: string;
  totalTokens: number | null;
  /**
   * How many model turns this row's token figures sum. Present on rows written
   * after #1109, where one row per invocation carries the invocation's total
   * instead of one turn's figure; absent on older rows, which describe one turn.
   */
  turnsRecorded?: number;
  usageStatus: ModelUsageStatus;
}

export interface ModelUsageBucket {
  cacheReadTokens: number | null;
  cacheWriteTokens: number | null;
  costUsd: number | null;
  inputTokens: number | null;
  invocationCount: number;
  key: string;
  label: string;
  outputTokens: number | null;
  reasoningTokens?: number | null;
  reportedInvocationCount: number;
  totalTokens: number | null;
  unreportedInvocationCount: number;
}

export interface SessionUsageSummary {
  byInvocationKind: ModelUsageBucket[];
  byModel: ModelUsageBucket[];
  byRun: ModelUsageBucket[];
  invocations: ModelInvocationUsage[];
  latestInvocation?: ModelInvocationUsage;
  sessionId: string;
  totals: ModelUsageBucket;
}

export interface GlobalUsageRunGroup {
  bucket: ModelUsageBucket;
  invocations: ModelInvocationUsage[];
  runId: string | null;
}

export interface GlobalUsageSessionGroup {
  bucket: ModelUsageBucket;
  runs: GlobalUsageRunGroup[];
  sessionId: string;
  sessionTitle: string;
}

export interface GlobalUsageProjectGroup {
  bucket: ModelUsageBucket;
  projectId: string;
  projectName: string;
  sessions: GlobalUsageSessionGroup[];
}

export interface GlobalUsageModelGroup {
  bucket: ModelUsageBucket;
  model: string;
  modelProfileId: string;
  modelProfileName: string;
  projects: GlobalUsageProjectGroup[];
}

export interface GlobalModelUsageSummary {
  byModel: GlobalUsageModelGroup[];
  totals: ModelUsageBucket;
}

export interface ModelUsageCost {
  amount: number;
  currency: "CNY" | "USD";
}

export interface ModelUsageExchangeRate {
  baseCurrency: ModelUsageCost["currency"];
  effectiveDate?: string;
  provider: string;
  quoteCurrency: ModelUsageCost["currency"];
  rate: number;
  retrievedAt: string;
  sourceUrl?: string;
  stale: boolean;
}

/** Counts of records that actually reported each field; zero tokens can still be reported. */
export interface ModelUsageReporting {
  invocationCount: number;
  reportedInputCount: number;
  reportedOutputCount: number;
  reportedTotalCount: number;
}

export interface DailyModelUsageSummary {
  cacheReadTokens: number;
  cacheWriteTokens: number;
  date: string;
  estimatedCost?: ModelUsageCost;
  estimatedCosts: ModelUsageCost[];
  inputTokens: number;
  model: string;
  modelProfileId: string;
  modelProfileName: string;
  outputTokens: number;
  totalTokens: number;
  /** Absent on older servers. */
  reporting?: ModelUsageReporting;
}

export interface ModelUsageAnalyticsFilters {
  from?: string;
  modelProfileId?: string;
  projectId?: string;
  timeZone?: string;
  to?: string;
}

export interface ModelUsageAnalyticsOverview {
  cacheReadTokens: number;
  cacheWriteTokens: number;
  estimatedCosts: ModelUsageCost[];
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  /** Absent on older servers. */
  reporting?: ModelUsageReporting;
}

export interface ModelUsageAnalyticsSummary {
  dailyByModel: DailyModelUsageSummary[];
  exchangeRates?: ModelUsageExchangeRate[];
  filters: ModelUsageAnalyticsFilters;
  generatedAt: string;
  overview: ModelUsageAnalyticsOverview;
}

export interface CreateModelProfileRequest {
  apiToken?: string;
  apiProtocol?: ModelApiProtocol;
  apiVariant?: ModelApiVariant;
  baseUrl: string;
  connectivityTimeoutMs?: number;
  facts?: ModelFactOverrides;
  model: string;
  name: string;
  proxyPolicy?: ProxyPolicy;
  thinkingEffort?: ModelThinkingEffort;
  thinkingMode?: ModelThinkingMode;
  vision?: boolean;
}

export interface UpdateModelProfileRequest {
  apiToken?: string | null;
  apiProtocol?: ModelApiProtocol;
  apiVariant?: ModelApiVariant;
  baseUrl: string;
  /** Absent keeps the stored value; a number is clamped to the probe bounds. */
  connectivityTimeoutMs?: number;
  /** Replaces the saved overrides. `null` clears them and lets the listing and
   *  catalog answer again. */
  facts?: ModelFactOverrides | null;
  model: string;
  name: string;
  proxyPolicy?: ProxyPolicy;
  thinkingEffort?: ModelThinkingEffort;
  thinkingMode?: ModelThinkingMode;
  vision?: boolean;
}
