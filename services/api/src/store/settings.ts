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

import { validatePluginSettings } from "@sciencediscovery/plugin-sdk";
import { installedPlugins } from "../plugins/catalog.js";
import {
  DEFAULT_IDEA_TREE_SETTINGS,
  DEFAULT_MEMORY_GRAPH_SETTINGS,
  DEFAULT_WEB_SETTINGS,
  type EnabledSkillLibrary,
  FREE_SEARCH_ORDER,
  IDEA_TREE_PROMPT_MAX_LENGTH,
  isSkillSelectionMode,
  migrateLegacyWebSettings,
  MODEL_THINKING_EFFORTS,
  PAID_SEARCH_ORDER,
  SKILL_SELECTION_FIELDS,
  type ConnectorId,
  type FreeSearchEngine,
  type IdeaTreeSettings,
  type IdeaTreeSettingsOverride,
  type PaidSearchProvider,
  type McpProxyPolicies,
  type MemoryGraphSettings,
  type ModelThinkingEffort,
  type ProxyDefaultPolicy,
  type ProxyPolicy,
  type ProxyServerKind,
  type RuntimeSettingsField,
  type RuntimeSettingsOverrides,
  type SystemQuotaSettings,
  type SystemTimeoutSettings,
  type UpdateIdeaTreeSettingsRequest,
  type WebFetchProvider,
  type WebSettings,
} from "@sciencediscovery/schema";

import { hasOwn, isRecord } from "./catalog.js";

export function knownConnectorIdSet(): ReadonlySet<string> {
  return new Set([
    "arxiv",
    "europe-pmc",
    "pubmed",
    "uniprot",
    "biorxiv",
    "medrxiv",
    "pdb",
    "ensembl",
    "reactome",
    "clinvar",
    "chembl",
    "geo",
    "llm-wiki",
    "web",
  ]);
}

export const RUNTIME_SETTINGS_FIELDS = [
  "defaultApprovalMode",
  "externalEnvironmentId",
  "plugins",
  "enabledConnectorIds",
  "enabledSkillLibraries",
  "enabledSkillIds",
  "ideaTreeOverride",
  "modelId",
  "reviewModelId",
  "reviewThinkingEffort",
  "semanticReviewEnabled",
  "skillSelectionMode",
  "thinkingEffort",
  "thinkingMode",
] as const satisfies readonly RuntimeSettingsField[];

const isThinkingEffort = (value: unknown): value is ModelThinkingEffort =>
  MODEL_THINKING_EFFORTS.includes(value as ModelThinkingEffort);

/** Global defaults no longer configure skills; strip the fields instead of merging them. */
export function withoutSkillSelection(overrides: RuntimeSettingsOverrides): RuntimeSettingsOverrides {
  const stripped = { ...overrides };
  for (const field of SKILL_SELECTION_FIELDS) delete stripped[field];
  return stripped;
}

function normalizeStringArray(
  value: unknown,
  field: string,
  allowed: ReadonlySet<string>,
  strict: boolean,
): string[] | undefined {
  if (!Array.isArray(value)) {
    if (strict) throw new Error(`${field} must be an array`);
    return undefined;
  }
  if (strict && value.some((item) => typeof item !== "string" || !allowed.has(item))) {
    throw new Error(`${field} contains an unknown value`);
  }
  return [...new Set(value.filter((item): item is string => typeof item === "string" && allowed.has(item)))];
}

function normalizeEnabledSkillLibraries(value: unknown, strict: boolean): EnabledSkillLibrary[] | undefined {
  if (!Array.isArray(value)) {
    if (strict) throw new Error("enabledSkillLibraries must be an array");
    return undefined;
  }
  const normalized: EnabledSkillLibrary[] = [];
  const seen = new Set<string>();
  for (const item of value) {
    if (!isRecord(item) || typeof item.libraryId !== "string") {
      if (strict) throw new Error("enabledSkillLibraries entries require libraryId");
      continue;
    }
    const libraryId = item.libraryId.trim();
    const versionId = typeof item.versionId === "string" ? item.versionId.trim() : undefined;
    if (!libraryId || (versionId !== undefined && !versionId)) {
      if (strict) throw new Error("enabledSkillLibraries entries require non-empty ids");
      continue;
    }
    const priority = typeof item.priority === "number" ? item.priority : undefined;
    if (item.priority !== undefined && typeof item.priority !== "number") {
      if (strict) throw new Error("enabledSkillLibraries priority must be an integer");
      continue;
    }
    if (priority !== undefined && (!Number.isSafeInteger(priority) || Math.abs(priority) > 1_000_000)) {
      if (strict) throw new Error("enabledSkillLibraries priority must be an integer");
      continue;
    }
    const limit = typeof item.limit === "number" ? item.limit : undefined;
    if (item.limit !== undefined && typeof item.limit !== "number") {
      if (strict) throw new Error("enabledSkillLibraries limit must be between 1 and 100");
      continue;
    }
    if (limit !== undefined && (!Number.isSafeInteger(limit) || limit < 1 || limit > 100)) {
      if (strict) throw new Error("enabledSkillLibraries limit must be between 1 and 100");
      continue;
    }
    const key = `${libraryId}\0${versionId ?? "head"}`;
    if (seen.has(key)) continue;
    seen.add(key);
    normalized.push({
      libraryId,
      ...(limit === undefined ? {} : { limit }),
      ...(priority === undefined ? {} : { priority }),
      ...(versionId === undefined ? {} : { versionId }),
    });
  }
  return normalized;
}

export function normalizeRuntimeSettings(
  value: unknown,
  modelIds: ReadonlySet<string>,
  skillIds: ReadonlySet<string>,
  strict: boolean,
  connectorIds: ReadonlySet<string> = knownConnectorIdSet(),
  options: { allowExternalEnvironment?: boolean } = {},
): RuntimeSettingsOverrides {
  if (!isRecord(value)) {
    if (strict) throw new Error("Runtime settings must be an object");
    return {};
  }
  if (strict) {
    const unknown = Object.keys(value).find((key) => !RUNTIME_SETTINGS_FIELDS.includes(key as RuntimeSettingsField));
    if (unknown) throw new Error(`Unknown runtime setting: ${unknown}`);
  }

  const normalized: RuntimeSettingsOverrides = {};
  if (hasOwn(value, "defaultApprovalMode")) {
    if (value.defaultApprovalMode === "ask_for_dangerous" || value.defaultApprovalMode === "always_allow"
      || value.defaultApprovalMode === "auto") {
      normalized.defaultApprovalMode = value.defaultApprovalMode;
    } else if (strict) {
      throw new Error("defaultApprovalMode must be ask_for_dangerous, always_allow or auto");
    }
  }
  if (hasOwn(value, "plugins")) {
    // Persist the validated namespaced object in the existing settings catalog.
    // Invalid persisted overrides fail closed, rather than enabling a disabled feature.
    normalized.plugins = validatePluginSettings(value.plugins, installedPlugins);
  }
  if (hasOwn(value, "enabledConnectorIds")) {
    const connectors = normalizeStringArray(
      value.enabledConnectorIds,
      "enabledConnectorIds",
      connectorIds,
      strict,
    );
    if (connectors) normalized.enabledConnectorIds = connectors as ConnectorId[];
  }
  if (hasOwn(value, "enabledSkillIds")) {
    const skills = normalizeStringArray(
      value.enabledSkillIds,
      "enabledSkillIds",
      skillIds,
      strict,
    );
    if (skills) normalized.enabledSkillIds = skills;
  }
  if (hasOwn(value, "enabledSkillLibraries")) {
    const libraries = normalizeEnabledSkillLibraries(value.enabledSkillLibraries, strict);
    if (libraries) normalized.enabledSkillLibraries = libraries;
  }
  if (options.allowExternalEnvironment && hasOwn(value, "externalEnvironmentId")) {
    const environmentId = value.externalEnvironmentId;
    if (environmentId === null) {
      normalized.externalEnvironmentId = null;
    } else if (typeof environmentId === "string" && environmentId.trim()) {
      normalized.externalEnvironmentId = environmentId.trim();
    } else if (strict) {
      throw new Error("externalEnvironmentId must be an external environment id or null");
    }
  }
  for (const field of ["modelId", "reviewModelId"] as const) {
    if (!hasOwn(value, field)) continue;
    const modelId = value[field];
    if (typeof modelId !== "string" || !modelIds.has(modelId)) {
      if (strict) throw new Error(`${field} must reference an existing model profile`);
      continue;
    }
    normalized[field] = modelId;
  }
  if (hasOwn(value, "semanticReviewEnabled")) {
    if (typeof value.semanticReviewEnabled !== "boolean") {
      if (strict) throw new Error("semanticReviewEnabled must be a boolean");
    } else {
      normalized.semanticReviewEnabled = value.semanticReviewEnabled;
    }
  }
  if (hasOwn(value, "skillSelectionMode")) {
    if (!isSkillSelectionMode(value.skillSelectionMode)) {
      if (strict) throw new Error("skillSelectionMode must be all or selected");
    } else {
      normalized.skillSelectionMode = value.skillSelectionMode;
    }
  }
  if (hasOwn(value, "thinkingMode")) {
    if (!(["auto", "disabled", "enabled"] as const).includes(value.thinkingMode as never)) {
      if (strict) throw new Error("thinkingMode must be auto, enabled, or disabled");
    } else {
      normalized.thinkingMode = value.thinkingMode as RuntimeSettingsOverrides["thinkingMode"];
    }
  }
  for (const field of ["thinkingEffort", "reviewThinkingEffort"] as const) {
    if (!hasOwn(value, field)) continue;
    const effort = value[field];
    if (!isThinkingEffort(effort)) {
      if (strict) throw new Error(`${field} must be low, medium, high, xhigh, or max`);
    } else {
      normalized[field] = effort;
    }
  }
  if (hasOwn(value, "ideaTreeOverride")) {
    const ideaTree = normalizeIdeaTreeOverride(value.ideaTreeOverride, strict);
    if (ideaTree) normalized.ideaTreeOverride = ideaTree;
  }
  return normalized;
}

/** The Idea Tree override belongs to a Session alone: the catalog declares
 *  `["system", "session"]`, and a Global or Project value would silently become
 *  every Session's research parameters. Those layers drop it on write. */
export function withoutIdeaTreeOverride(overrides: RuntimeSettingsOverrides): RuntimeSettingsOverrides {
  const stripped = { ...overrides };
  delete stripped.ideaTreeOverride;
  return stripped;
}

/** The five Idea Tree fields a Session may override, with the range each
 *  accepts. Anything else is an unknown field: rejected in strict mode so a typo
 *  cannot silently leave the global value in place. */
const IDEA_TREE_OVERRIDE_FIELDS = [
  "templateId",
  "explorationIntensity",
  "maxDepth",
  "maxNodes",
  "scoreDirection",
] as const;

export function normalizeIdeaTreeOverride(
  value: unknown,
  strict: boolean,
): IdeaTreeSettingsOverride | undefined {
  if (value === undefined || value === null) return undefined;
  if (!isRecord(value)) {
    if (strict) throw new Error("ideaTreeOverride must be an object");
    return undefined;
  }
  if (strict) {
    const unknown = Object.keys(value).find(
      (key) => !IDEA_TREE_OVERRIDE_FIELDS.includes(key as (typeof IDEA_TREE_OVERRIDE_FIELDS)[number]),
    );
    if (unknown) throw new Error(`ideaTreeOverride has an unknown field: ${unknown}`);
  }
  const override: IdeaTreeSettingsOverride = {};
  if (hasOwn(value, "templateId")) {
    const templateId = value.templateId;
    if (templateId === "scientific-hypothesis-general/v1" || templateId === "water-treatment-materials/v1") {
      override.templateId = templateId;
    } else if (strict) {
      throw new Error("ideaTreeOverride.templateId is not a registered template");
    }
  }
  if (hasOwn(value, "explorationIntensity")) {
    const intensity = value.explorationIntensity;
    if (intensity === "quick" || intensity === "standard" || intensity === "deep") {
      override.explorationIntensity = intensity;
    } else if (strict) {
      throw new Error("ideaTreeOverride.explorationIntensity must be quick, standard, or deep");
    }
  }
  if (hasOwn(value, "scoreDirection")) {
    const direction = value.scoreDirection;
    if (direction === "maximize" || direction === "minimize") {
      override.scoreDirection = direction;
    } else if (strict) {
      throw new Error("ideaTreeOverride.scoreDirection must be maximize or minimize");
    }
  }
  const bounds: Record<string, readonly [number, number]> = {
    maxDepth: [1, 20],
    maxNodes: [2, 10_000],
  };
  for (const [field, [min, max]] of Object.entries(bounds)) {
    if (!hasOwn(value, field)) continue;
    const numeric = value[field];
    if (typeof numeric !== "number" || !Number.isInteger(numeric) || numeric < min || numeric > max) {
      if (strict) throw new Error(`ideaTreeOverride.${field} must be an integer between ${min} and ${max}`);
      continue;
    }
    override[field as "maxDepth" | "maxNodes"] = numeric;
  }
  return Object.keys(override).length ? override : undefined;
}

const TIMEOUT_SETTING_FIELDS = [
  "gatewayIdleTimeoutMs",
  "gatewayTurnTimeoutMs",
  "kernelIdleTimeoutMs",
  "permissionWaitTimeoutMs",
  "runnerExecTimeoutMs",
] as const satisfies readonly (keyof SystemTimeoutSettings)[];

export function normalizeTimeoutSettings(value: unknown): SystemTimeoutSettings {
  if (!isRecord(value)) throw new Error("Timeout settings must be an object");
  const unknown = Object.keys(value).find((key) => !TIMEOUT_SETTING_FIELDS.includes(key as keyof SystemTimeoutSettings));
  if (unknown) throw new Error(`Unknown timeout setting: ${unknown}`);
  const result = {} as SystemTimeoutSettings;
  for (const field of TIMEOUT_SETTING_FIELDS) {
    const setting = value[field];
    if (!Number.isSafeInteger(setting) || (setting as number) < 0) {
      throw new Error(`${field} must be a non-negative integer number of milliseconds`);
    }
    result[field] = setting as number;
  }
  if (result.gatewayIdleTimeoutMs > 0
    && result.gatewayTurnTimeoutMs > 0
    && result.gatewayTurnTimeoutMs < result.gatewayIdleTimeoutMs) {
    throw new Error(
      "gatewayTurnTimeoutMs must be greater than or equal to gatewayIdleTimeoutMs when both timeouts are finite",
    );
  }
  return result;
}

const QUOTA_SETTING_FIELDS = [
  "runnerMaxOutputBytes",
  "runnerMaxWorkspaceBytes",
  "uploadMaxFileBytes",
  "uploadMaxRequestBytes",
] as const satisfies readonly (keyof SystemQuotaSettings)[];

/** Parse a `0-1,4` CPU core list environment value into sorted unique core IDs. */
export function parseCpuCoreIdList(value: string, label = "CPU core list"): number[] {
  const trimmed = value.trim();
  if (!trimmed) return [];
  const ids = new Set<number>();
  for (const rawPart of trimmed.split(",")) {
    const part = rawPart.trim();
    if (!part) throw new Error(`${label} contains an empty range`);
    const range = /^(\d+)(?:-(\d+))?$/.exec(part);
    if (!range) throw new Error(`${label} must use core IDs or ranges such as 0-1,4`);
    const start = Number(range[1]);
    const end = range[2] === undefined ? start : Number(range[2]);
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start > end) {
      throw new Error(`${label} contains an invalid range: ${part}`);
    }
    for (let id = start; id <= end; id += 1) ids.add(id);
  }
  return [...ids].sort((left, right) => left - right);
}

/** Compact sorted core IDs into the `0-1,4` spelling used in messages. */
export function formatCpuCoreIdList(ids: readonly number[]): string {
  const sorted = [...new Set(ids)].sort((left, right) => left - right);
  const parts: string[] = [];
  for (let index = 0; index < sorted.length; index += 1) {
    const start = sorted[index]!;
    let end = start;
    while (index + 1 < sorted.length && sorted[index + 1] === end + 1) {
      index += 1;
      end = sorted[index]!;
    }
    parts.push(start === end ? String(start) : `${start}-${end}`);
  }
  return parts.join(",");
}

/**
 * Validate a saved CPU affinity against the Runner's reported capacity.
 * Throws a plain Error so the caller decides whether it is a 400 or a 503.
 */
export function assertQuotaCpuLimitWithinCapacity(
  settings: SystemQuotaSettings,
  capacity: { availableCpuCores?: unknown; allowedCpuIds?: unknown },
): void {
  const count = settings.runnerMaxCpuCores ?? 0;
  const ids = settings.runnerCpuCoreIds ?? [];
  if (count <= 0 && ids.length === 0) return;
  if (!Number.isSafeInteger(capacity.availableCpuCores) || (capacity.availableCpuCores as number) < 1) {
    throw new Error("Runner did not report available CPU cores; upgrade the Runner before setting a CPU limit");
  }
  if (!Array.isArray(capacity.allowedCpuIds) || capacity.allowedCpuIds.some((id) => !Number.isSafeInteger(id) || (id as number) < 0)) {
    throw new Error("Runner did not report allowed CPU cores; upgrade the Runner before setting a CPU limit");
  }
  const available = capacity.availableCpuCores as number;
  const allowedIds = capacity.allowedCpuIds as number[];
  if (count > available) {
    throw new Error(`runnerMaxCpuCores cannot exceed the Runner's ${available} available cores`);
  }
  if (ids.length > 0) {
    const allowed = new Set(allowedIds);
    const unavailable = ids.find((id) => !allowed.has(id));
    if (unavailable !== undefined) {
      throw new Error(`CPU core ${unavailable} is not available on this Runner (allowed: ${formatCpuCoreIdList(allowedIds)})`);
    }
    if (ids.length > available) {
      throw new Error(`runnerCpuCoreIds selects ${ids.length} cores but only ${available} are available`);
    }
  }
}

function normalizeQuotaCpuCoreIds(value: unknown): number[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) throw new Error("runnerCpuCoreIds must be an array of non-negative integers");
  const ids = new Set<number>();
  for (const id of value) {
    if (typeof id !== "number" || !Number.isSafeInteger(id) || id < 0) {
      throw new Error("runnerCpuCoreIds must contain non-negative integers");
    }
    ids.add(id);
  }
  return [...ids].sort((left, right) => left - right);
}

export function normalizeQuotaSettings(value: unknown): SystemQuotaSettings {
  if (!isRecord(value)) throw new Error("Quota settings must be an object");
  const unknown = Object.keys(value).find((key) => key !== "maxConcurrentSubagents"
    && key !== "runnerMaxCpuCores" && key !== "runnerCpuCoreIds"
    && !QUOTA_SETTING_FIELDS.includes(key as typeof QUOTA_SETTING_FIELDS[number]));
  if (unknown) throw new Error(`Unknown quota setting: ${unknown}`);
  const result = {} as SystemQuotaSettings;
  if (value.maxConcurrentSubagents !== undefined) {
    if (!Number.isInteger(value.maxConcurrentSubagents) || (value.maxConcurrentSubagents as number) < 1 || (value.maxConcurrentSubagents as number) > 10) {
      throw new Error("maxConcurrentSubagents must be an integer from 1 to 10");
    }
    result.maxConcurrentSubagents = value.maxConcurrentSubagents as number;
  }
  const cpuCores = value.runnerMaxCpuCores === undefined ? 0 : value.runnerMaxCpuCores;
  if (!Number.isSafeInteger(cpuCores) || (cpuCores as number) < 0) {
    throw new Error("runnerMaxCpuCores must be a non-negative integer");
  }
  const cpuCoreIds = normalizeQuotaCpuCoreIds(value.runnerCpuCoreIds);
  if ((cpuCores as number) > 0 && cpuCoreIds.length > 0) {
    throw new Error("runnerMaxCpuCores and runnerCpuCoreIds cannot both be set");
  }
  result.runnerMaxCpuCores = cpuCores as number;
  result.runnerCpuCoreIds = cpuCoreIds;
  for (const field of QUOTA_SETTING_FIELDS) {
    const setting = value[field];
    if (!Number.isSafeInteger(setting) || (setting as number) < 0) {
      throw new Error(`${field} must be a non-negative integer number of bytes`);
    }
    result[field] = setting as number;
  }
  return result;
}

/** Fill missing quota fields from fallback (catalog migration / partial PUT). */
export function resolveQuotaSettings(value: unknown, fallback: SystemQuotaSettings): SystemQuotaSettings {
  if (value === undefined || value === null) return structuredClone(fallback);
  if (!isRecord(value)) throw new Error("Quota settings must be an object");
  return normalizeQuotaSettings({
    runnerMaxCpuCores: value.runnerMaxCpuCores ?? fallback.runnerMaxCpuCores ?? 0,
    runnerCpuCoreIds: value.runnerCpuCoreIds ?? fallback.runnerCpuCoreIds ?? [],
    runnerMaxOutputBytes: value.runnerMaxOutputBytes ?? fallback.runnerMaxOutputBytes,
    runnerMaxWorkspaceBytes: value.runnerMaxWorkspaceBytes ?? fallback.runnerMaxWorkspaceBytes,
    uploadMaxFileBytes: value.uploadMaxFileBytes ?? fallback.uploadMaxFileBytes,
    uploadMaxRequestBytes: value.uploadMaxRequestBytes ?? fallback.uploadMaxRequestBytes,
    maxConcurrentSubagents: value.maxConcurrentSubagents ?? fallback.maxConcurrentSubagents,
  });
}

const MEMORY_GRAPH_SETTING_FIELDS = ["enabled", "backend", "neo4jHttp", "neo4jUser"] as const satisfies readonly (keyof MemoryGraphSettings)[];

/** Normalize persisted/partial memory-graph settings, filling gaps from the
 *  product defaults. Unknown keys are dropped silently (not rejected) so an
 *  older catalog row carrying a renamed field — e.g. the pre-HTTP `neo4jBolt`
 *  key left over from when the sidecar spoke Bolt — does not wedge boot; the
 *  stale value is simply ignored and the current field falls back to its
 *  default until the user re-configures it in System Settings. Malformed
 *  known values still throw. A missing field falls back to the default so a
 *  partial PUT or an older catalog row still yields a valid settings object. */
export function normalizeMemoryGraphSettings(value: unknown): MemoryGraphSettings {
  if (value === undefined || value === null) return structuredClone(DEFAULT_MEMORY_GRAPH_SETTINGS);
  if (!isRecord(value)) throw new Error("Memory-graph settings must be an object");
  // Unknown keys (e.g. a leftover pre-HTTP `neo4jBolt`) are silently dropped
  // here — we only read the known fields below, so anything else is ignored
  // and the current field falls back to its default. See the doc above.
  const enabled = typeof value.enabled === "boolean" ? value.enabled : DEFAULT_MEMORY_GRAPH_SETTINGS.enabled;
  if (value.backend !== undefined && value.backend !== "local" && value.backend !== "neo4j") {
    throw new Error("Memory-graph backend must be \"local\" or \"neo4j\"");
  }
  const backend = value.backend === "neo4j" ? "neo4j" : DEFAULT_MEMORY_GRAPH_SETTINGS.backend;
  const rawHttp = typeof value.neo4jHttp === "string" ? value.neo4jHttp.trim() : "";
  const neo4jHttp = rawHttp || DEFAULT_MEMORY_GRAPH_SETTINGS.neo4jHttp;
  if (neo4jHttp.length > 8_192) throw new Error("neo4jHttp is too long");
  const rawUser = typeof value.neo4jUser === "string" ? value.neo4jUser.trim() : "";
  const neo4jUser = rawUser || DEFAULT_MEMORY_GRAPH_SETTINGS.neo4jUser;
  if (neo4jUser.length > 512) throw new Error("neo4jUser is too long");
  return { enabled, backend, neo4jHttp, neo4jUser };
}

const WEB_FETCH_PROVIDERS = new Set<WebFetchProvider>(["jina", "tavily", "exa", "deepseek"]);
const WEB_SETTING_FIELDS = new Set([
  "deepseekEnabled",
  "fetchCacheTtlSeconds",
  "fetchProvider",
  "freeSearchEngines",
  "paidSearchProviders",
  "proxyPolicy",
  "searchCacheTtlSeconds",
]);

export function normalizeWebSettings(value: unknown): WebSettings {
  if (!isRecord(value)) throw new Error("Web settings must be an object");
  // Records written before search became an aggregation still carry the old
  // single-provider fields; translate them instead of rejecting the record.
  const migrated = migrateLegacyWebSettings(value);
  const unknown = Object.keys(migrated).find((key) => !WEB_SETTING_FIELDS.has(key));
  if (unknown) throw Object.assign(new Error(`Unknown web setting: ${unknown}`), { code: "INVALID_WEB_SETTINGS" });
  const deepseekEnabled = migrated.deepseekEnabled ?? false;
  if (typeof deepseekEnabled !== "boolean") throw new Error("deepseekEnabled must be a boolean");
  const fetchProvider = migrated.fetchProvider;
  const proxyPolicy = normalizeProxyPolicy(migrated.proxyPolicy ?? "inherit", "proxyPolicy");
  if (!WEB_FETCH_PROVIDERS.has(fetchProvider as WebFetchProvider)) {
    throw Object.assign(new Error("Unsupported web fetch provider"), { code: "INVALID_WEB_SETTINGS" });
  }

  const paidInput = migrated.paidSearchProviders ?? [...PAID_SEARCH_ORDER];
  if (!Array.isArray(paidInput) || paidInput.some((entry) => !PAID_SEARCH_ORDER.includes(entry as PaidSearchProvider))) {
    throw new Error("paidSearchProviders must list supported paid search providers");
  }
  // Store in the canonical attempt order so persistence cannot reorder the tier.
  const paidSearchProviders = PAID_SEARCH_ORDER.filter((provider) => paidInput.includes(provider));

  const freeInput = migrated.freeSearchEngines ?? { ...DEFAULT_WEB_SETTINGS.freeSearchEngines };
  if (!isRecord(freeInput)) throw new Error("freeSearchEngines must be an object");
  const unknownEngine = Object.keys(freeInput).find((key) => !FREE_SEARCH_ORDER.includes(key as FreeSearchEngine));
  if (unknownEngine) throw Object.assign(new Error(`Unknown free search engine: ${unknownEngine}`), { code: "INVALID_WEB_SETTINGS" });
  const freeSearchEngines = Object.fromEntries(FREE_SEARCH_ORDER.map((engine) => {
    const enabled = freeInput[engine];
    if (enabled !== undefined && typeof enabled !== "boolean") {
      throw new Error(`freeSearchEngines.${engine} must be a boolean`);
    }
    return [engine, enabled ?? DEFAULT_WEB_SETTINGS.freeSearchEngines[engine]];
  })) as Record<FreeSearchEngine, boolean>;

  for (const field of ["searchCacheTtlSeconds", "fetchCacheTtlSeconds"] as const) {
    const seconds = migrated[field];
    if (!Number.isSafeInteger(seconds) || (seconds as number) < 0 || (seconds as number) > 30 * 24 * 60 * 60) {
      throw new Error(`${field} must be an integer between 0 and 2592000 seconds`);
    }
  }
  return {
    deepseekEnabled,
    fetchCacheTtlSeconds: migrated.fetchCacheTtlSeconds as number,
    fetchProvider: fetchProvider as WebFetchProvider,
    freeSearchEngines,
    paidSearchProviders,
    proxyPolicy,
    searchCacheTtlSeconds: migrated.searchCacheTtlSeconds as number,
  };
}

export function normalizeProxyUrl(value: string): string {
  const raw = value.trim();
  if (!raw) throw new Error("The proxy URL cannot be empty");
  if (raw.length > 8_192) throw new Error("The proxy URL is too long");
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new Error("The proxy URL is invalid");
  }
  if (!["http:", "https:", "socks5:"].includes(parsed.protocol) || !parsed.hostname) {
    throw new Error("The proxy URL must use http, https, or socks5");
  }
  if (parsed.hash) throw new Error("The proxy URL cannot contain a fragment");
  // Only scheme://host:port is used when connecting; accepting a path or query
  // would store something the proxy never receives.
  if (parsed.search) throw new Error("The proxy URL cannot contain a query");
  if (parsed.pathname !== "" && parsed.pathname !== "/") throw new Error("The proxy URL cannot contain a path");
  return parsed.toString();
}

export const PROXY_SERVER_KINDS = new Set<ProxyServerKind>(["custom_url", "environment", "system"]);

export function normalizeProxyPolicy(value: unknown, field: string): ProxyPolicy {
  if (typeof value !== "string") throw new Error(`${field} must be a string proxy policy`);
  if (value === "inherit" || value === "none") return value;
  if (value.startsWith("proxy:")) {
    const serverId = value.slice("proxy:".length);
    if (serverId && serverId.length <= 200) return `proxy:${serverId}`;
  }
  throw new Error(`${field} must be inherit, none, or proxy:<server-id>`);
}

export function normalizeProxyDefaultPolicy(value: unknown): ProxyDefaultPolicy {
  const policy = normalizeProxyPolicy(value, "defaultPolicy");
  if (policy === "inherit") throw new Error("defaultPolicy must be none or proxy:<server-id>");
  return policy;
}

/** Normalize the per-MCP-server proxy policy map. Explicit "inherit" entries
 *  are dropped — inherit is the implicit default for unlisted servers. */
export function normalizeMcpProxyPolicies(value: unknown): McpProxyPolicies {
  if (!isRecord(value)) throw new Error("MCP proxy policies must be an object");
  const policies: McpProxyPolicies = {};
  for (const [serverId, policy] of Object.entries(value)) {
    const id = serverId.trim();
    if (!id || id.length > 200) throw new Error("MCP server ids must be 1-200 characters");
    const normalized = normalizeProxyPolicy(policy, `policies.${id}`);
    if (normalized !== "inherit") policies[id] = normalized;
  }
  return policies;
}

/**
 * Per-Runner NPU selections read back from disk. A malformed entry is dropped
 * rather than repaired: a bad card index would otherwise travel all the way to
 * a sandbox launch, and an empty selection is the safe reading of "unknown".
 */
export function normalizeNpuDeviceSelections(value: unknown): Record<string, number[]> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  const result: Record<string, number[]> = {};
  for (const [runnerId, devices] of Object.entries(value as Record<string, unknown>)) {
    if (!runnerId.trim() || !Array.isArray(devices)) continue;
    const selected = [...new Set(devices)]
      .filter((index): index is number => Number.isSafeInteger(index) && (index as number) >= 0 && (index as number) < 1024)
      .sort((left, right) => left - right);
    if (selected.length > 0) result[runnerId] = selected;
  }
  return result;
}

/** Coerce a possibly-empty string to undefined so the caller can fall back to
 *  the product default. The Idea Tree contract treats empty strings as
 *  "use default" — this helper centralizes that rule. */
function optionalString(value: unknown): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "string") throw new Error("Expected a string");
  const trimmed = value.trim();
  return trimmed ? trimmed : undefined;
}

/** Idea Tree prompt override: same empty-as-default rule as optionalString,
 *  plus the product length cap shared with the desktop editor and schema.
 *  Length is checked before trimming, matching the editor's counter. */
function optionalPrompt(value: unknown, field: keyof IdeaTreeSettings): string | undefined {
  if (typeof value === "string" && value.length > IDEA_TREE_PROMPT_MAX_LENGTH) {
    throw Object.assign(
      new Error(`${field} must be at most ${IDEA_TREE_PROMPT_MAX_LENGTH} characters`),
      { code: "INVALID_IDEA_TREE_SETTINGS" },
    );
  }
  return optionalString(value);
}

/** Coerce a maybe-provided numeric field, validating its range. When omitted,
 *  falls back to the current stored value. */
function boundedInteger(
  value: unknown,
  field: keyof IdeaTreeSettings,
  min: number,
  max: number,
  fallback: number,
): number {
  if (value === undefined || value === null) return fallback;
  if (!Number.isFinite(value) || !Number.isInteger(value)) {
    throw new Error(`${field} must be an integer between ${min} and ${max}`);
  }
  const numeric = value as number;
  if (numeric < min || numeric > max) {
    throw new Error(`${field} must be between ${min} and ${max}`);
  }
  return numeric;
}

/**
 * Normalize an Idea Tree settings update against the current stored value.
 *
 * - Empty strings become undefined so the product defaults (or the workflow
 *   skill's built-in values) are used.
 * - Numeric fields are range-validated and omitted fields retain the current
 *   value. Template and exploration intensity own research budgets and
 *   assessor definitions, so callers cannot configure them here.
 * - `roleThinkingEfforts` is no longer a setting: every stage follows the
 *   research model's own thinking level. A payload that still carries it is
 *   ignored, and a stored map is dropped on load, so the old per-stage
 *   overrides stop applying without failing anyone's save.
 */
export function normalizeIdeaTreeSettings(
  input: UpdateIdeaTreeSettingsRequest,
  current: IdeaTreeSettings,
): IdeaTreeSettings {
  // `maxTokensPerCall` used to live here (#1281). A stored settings row or a
  // stale client may still send it; it is dropped silently rather than rejected,
  // so an upgraded deployment reads its own catalog without a migration.
  const retiredField = [
    "maxRounds",
    "candidatesPerRound",
    "maxSearchRounds",
    "assessorActivity",
    "assessorStability",
    "assessorSustainability",
  ].find((field) => hasOwn(input, field));
  if (retiredField) throw new Error(`${retiredField} is configured by the selected template and exploration intensity`);
  if (input.templateId !== undefined && input.templateId !== "scientific-hypothesis-general/v1" && input.templateId !== "water-treatment-materials/v1") {
    throw Object.assign(new Error("templateId must name a supported Idea Tree template"), { code: "INVALID_IDEA_TREE_SETTINGS" });
  }
  if (input.explorationIntensity !== undefined && input.explorationIntensity !== "quick" && input.explorationIntensity !== "standard" && input.explorationIntensity !== "deep") {
    throw Object.assign(new Error("explorationIntensity must be quick, standard or deep"), { code: "INVALID_IDEA_TREE_SETTINGS" });
  }
  const templateId = input.templateId ?? current.templateId;
  const explorationIntensity = input.explorationIntensity ?? current.explorationIntensity;
  const maxTokens = input.maxTokens === null ? null : input.maxTokens === undefined ? current.maxTokens ?? null
    : boundedInteger(input.maxTokens, "maxTokens", 1, Number.MAX_SAFE_INTEGER, 1);
  const maxDepth = boundedInteger(input.maxDepth, "maxDepth", 1, 20, current.maxDepth);
  const maxNodes = boundedInteger(input.maxNodes, "maxNodes", 2, 10_000, current.maxNodes);
  const scoreDirection = input.scoreDirection === "maximize" || input.scoreDirection === "minimize"
    ? input.scoreDirection
    : current.scoreDirection;
  const designSystemPrompt = hasOwn(input, "designSystemPrompt")
    ? optionalPrompt(input.designSystemPrompt, "designSystemPrompt")
    : current.designSystemPrompt;
  const aggregatorSystemPrompt = hasOwn(input, "aggregatorSystemPrompt")
    ? optionalPrompt(input.aggregatorSystemPrompt, "aggregatorSystemPrompt")
    : current.aggregatorSystemPrompt;
  const propagateInsightSystemPrompt = hasOwn(input, "propagateInsightSystemPrompt")
    ? optionalPrompt(input.propagateInsightSystemPrompt, "propagateInsightSystemPrompt")
    : current.propagateInsightSystemPrompt;
  return {
    templateId,
    explorationIntensity,
    maxTokens,
    maxDepth,
    maxNodes,
    scoreDirection,
    ...(designSystemPrompt ? { designSystemPrompt } : {}),
    ...(aggregatorSystemPrompt ? { aggregatorSystemPrompt } : {}),
    ...(propagateInsightSystemPrompt ? { propagateInsightSystemPrompt } : {}),
  };
}

/** Fill missing Idea Tree settings fields from the product defaults. Used on
 *  catalog load and on partial GETs so the runtime always sees a complete
 *  settings object. Unknown keys are dropped silently (same rule as the
 *  memory-graph normalizer) so a stale catalog row carrying a renamed field
 *  does not wedge boot.
 *
 *  Stored prompts longer than IDEA_TREE_PROMPT_MAX_LENGTH are kept intact:
 *  the cap applies to new writes only, so a deployment upgraded with an
 *  over-limit prompt keeps running that prompt until its owner edits it. */
export function resolveIdeaTreeSettings(value: unknown): IdeaTreeSettings {
  if (value === undefined || value === null) return structuredClone(DEFAULT_IDEA_TREE_SETTINGS);
  if (!isRecord(value)) throw new Error("Idea Tree settings must be an object");
  const current: IdeaTreeSettings = {
    templateId: value.templateId === "water-treatment-materials/v1"
      ? value.templateId
      : DEFAULT_IDEA_TREE_SETTINGS.templateId,
    explorationIntensity: value.explorationIntensity === "quick" || value.explorationIntensity === "deep"
      ? value.explorationIntensity
      : DEFAULT_IDEA_TREE_SETTINGS.explorationIntensity,
    maxTokens: typeof value.maxTokens === "number" ? value.maxTokens : null,
    maxDepth: typeof value.maxDepth === "number" ? value.maxDepth : DEFAULT_IDEA_TREE_SETTINGS.maxDepth,
    maxNodes: typeof value.maxNodes === "number" ? value.maxNodes : DEFAULT_IDEA_TREE_SETTINGS.maxNodes,
    scoreDirection: value.scoreDirection === "maximize" || value.scoreDirection === "minimize"
      ? value.scoreDirection
      : DEFAULT_IDEA_TREE_SETTINGS.scoreDirection,
    ...(typeof value.designSystemPrompt === "string" && value.designSystemPrompt.trim()
      ? { designSystemPrompt: value.designSystemPrompt.trim() }
      : {}),
    ...(typeof value.aggregatorSystemPrompt === "string" && value.aggregatorSystemPrompt.trim()
      ? { aggregatorSystemPrompt: value.aggregatorSystemPrompt.trim() }
      : {}),
    ...(typeof value.propagateInsightSystemPrompt === "string" && value.propagateInsightSystemPrompt.trim()
      ? { propagateInsightSystemPrompt: value.propagateInsightSystemPrompt.trim() }
      : {}),
  };
  return current;
}
