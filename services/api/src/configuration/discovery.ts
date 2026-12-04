// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0 (the "License");
import type { ConfigurationCapabilityId } from "@sciencediscovery/schema";
import type { SessionStore } from "../store.js";
import { configurationFramework } from "./framework.js";
import { configurationConnectorDirectory } from "./connector-directory.js";
import { nativeRuntimeConnectorIds } from "./native-choices.js";
import { webCredentialProviders } from "./web-credential-adapter.js";
import { webConfigurationCurrent, webConfigurationFields } from "./web-adapter.js";
import { INHERITABLE_CONFIGURATION_FIELDS } from "./inherit-fields.js";
import { thinkingChoices } from "./p1-adapters.js";
import { configurationDiagnostic } from "./diagnostics.js";
import { CONFIGURATION_SETTINGS_INVENTORY } from "./settings-catalog.js";
import { DEPLOYMENT_CONFIGURATION_CAPABILITIES } from "./agent-metadata.js";
import { ConfigurationError, digest, invalid, string } from "./validation.js";
import { CONFIGURATION_CONTEXT_LIMITS } from "./context-budget.js";
import { configurationDiscoveryMatches } from "./discovery-match.js";

const aliases: Record<ConfigurationCapabilityId, string> = {
  "memory.enable": "local memory graph enable disable 本地 记忆 图谱 开启 关闭 总开关",
  "provider.remove_credential": "provider remove delete clear api key 服务商 移除 删除 清除 密钥",
  "provider.credential": "provider shared credential authentication api key replacement 服务商 共享 凭据 密钥 轮换",
  "provider.connection": "provider service endpoint protocol model discovery 服务商 连接 地址 协议 模型发现",
  "model.api_identity": "model api identifier protocol variant 模型 API 标识 模型名 协议变体",
  "mcp.header_credential": "mcp header credential key replace 请求头 凭据 密钥 替换",
  "mcp.delete": "mcp custom server delete remove 自定义 MCP 服务 删除 移除",
  "mcp.remove_env": "mcp stdio environment variable override remove 环境变量 覆盖 移除 删除",
  "mcp.remove_header": "mcp header remove credential 请求头 删除 移除 凭据",
  "mcp.availability": "mcp custom server enabled disabled availability 全局 服务 启用 停用 可用性",
  "mcp.timeout": "mcp custom server timeout seconds 调用 超时 秒",
  "mcp.metadata": "mcp custom server name description 自定义 MCP 名称 描述 元数据",
  "proxy.resources": "proxy server resource rename name 代理 资源 改名 名称",
  "proxy.provider": "provider proxy route shared model 供应商 代理 模型 路由",
  "proxy.mcp": "mcp server proxy route shared service MCP 服务 连接器 代理 路由",
  "web.credential": "web service provider credential search key 网页 搜索 服务商 凭据 密钥 替换 清除",

  "settings.inherit": "inherit reset restore parent override 继承 恢复 重置 上级 覆盖",
  "reviewer.enable": "reviewer specialist global enable disable 审阅 专家 全局 开启 关闭",
  "plugin.json_viewer": "json artifact preview viewer plugin JSON 预览 插件 文件 展示",
  "model.select": "model select choose 模型 切换 选择",
  "model.connect": "model api connect provider 模型 接入 添加 接口 服务商",
  "model.repair_credential": "credential authentication key 凭据 认证 密钥 修复",
  "connector.enable": "connector source pubmed arxiv literature paper papers 数据源 连接器 启用 检索 文献 论文",
  "skill.select": "skill library skills 工作流 技能 技能库",
  "thinking.configure": "thinking reasoning effort 思考 推理 强度 深度",
  "review.configure": "review reviewer semantic 审阅 审查 自动审查",
  "timeouts.configure": "timeout timeouts 超时 等待 时限",
  "quotas.configure": "quota quotas 配额 并发 上传 容量",
  "runner.assign": "runner machine allocation assignment execution 运行器 分配 机器 执行环境 继承",
  "web.configure": "web search fetch cache browser 搜索 网页 抓取 缓存 搜索引擎 DeepSeek DuckDuckGo Bing Tavily Exa Brave Jina",
  "environment.sources": "environment package source pip conda mirror 包源 镜像源 环境 软件源",
  "idea_tree.configure": "idea tree research template 模板 探索树 深度 轮次",
};
const domainAliases: Record<string, string> = { proxy: "代理", timeouts: "超时", quotas: "配额", memory: "记忆", web: "搜索服务", mcp: "安装MCP", environment: "环境", runner_registration: "注册Runner SSH", network_security: "权限 网络安全", plugins_and_specialists: "插件 专家", idea_tree: "探索树" };
type Row = Record<string, unknown>;
export interface ConfigurationDiscoveryInput {
  query?: string; capabilityId?: string; targetId?: string; cursor?: string; limit?: number; diagnosticCode?: string;
}
const text = (value: string, max = 180) => value.slice(0, max);
function matches(query: string, value: string): boolean {
  return configurationDiscoveryMatches(query, value);
}
function normalizedQuery(value: unknown, required: boolean): string {
  if (value === undefined && !required) return "";
  const query = string(value, "query", 200).trim().toLocaleLowerCase();
  if (!query) invalid("A discovery query is required");
  return query;
}
/** Build a valid UTF-8 JSON page. Identifiers and schema are never string-truncated. */
export function configurationPage(base: Row, rows: readonly Row[], input: ConfigurationDiscoveryInput, identity: unknown, maxBytes: number): Row {
  const limit = input.limit ?? CONFIGURATION_CONTEXT_LIMITS.page;
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > CONFIGURATION_CONTEXT_LIMITS.maxPage) invalid("Invalid discovery limit");
  const key = digest(identity).slice(7, 23);
  let offset = 0;
  if (input.cursor !== undefined) {
    const cursor = string(input.cursor, "cursor", 100).match(/^([a-f0-9]{16}):([0-9]{1,9})$/);
    if (!cursor || cursor[1] !== key) invalid("Cursor does not match this discovery query");
    offset = Number(cursor[2]);
  }
  const items: Row[] = [];
  const result = (next: number): Row => ({ ...base, items: [...items], total: rows.length,
    ...(next < rows.length ? { nextCursor: `${key}:${next}` } : {}) });
  const fits = (value: unknown) => Buffer.byteLength(JSON.stringify(value), "utf8") <= maxBytes;
  if (!fits(result(offset))) throw new ConfigurationError("CONFIGURATION_DISCOVERY_LIMIT", "The capability detail exceeds its context budget");
  for (const row of rows.slice(offset, offset + limit)) {
    items.push(row);
    if (!fits(result(offset + items.length))) { items.pop(); break; }
  }
  if (!items.length && offset < rows.length) throw new ConfigurationError("CONFIGURATION_DISCOVERY_LIMIT", "A resource cannot fit this discovery page");
  return result(offset + items.length);
}

/** Server-side catalog. Only a scoped page is projected to the model. No network, probes or mutations. */
export async function discoverConfiguration(store: SessionStore, sessionId: string, runId: string,
  action: "search" | "describe", input: ConfigurationDiscoveryInput): Promise<Row> {
  store.assertSessionWritable(sessionId);
  const framework = configurationFramework(store);
  const settings = store.getSessionSettings(sessionId);
  const native = framework.options.nativeExecutor;
  // Web settings take effect according to the implementation that answers Web search and fetch, which can be the
  // product's own even when JiuwenSwarm runs the agent loop.
  const webBackend = framework.options.webBackend ?? (native ? "native" : "jiuwenswarm");
  const query = normalizedQuery(input.query, action === "search" && !input.diagnosticCode);
  const diagnosis = input.diagnosticCode ? configurationDiagnostic(string(input.diagnosticCode, "diagnosticCode", 100)) : undefined;
  const capabilities = framework.service.registry.describe();
  let connectorCache: ReturnType<typeof configurationConnectorDirectory> | undefined;
  const connectors = async () => {
    if (connectorCache) return connectorCache;
    const run = await store.getSessionRun(sessionId, runId);
    return connectorCache = configurationConnectorDirectory({ registrations: framework.options.connectors?.(sessionId) ?? [],
      runtimeEnabledConnectorIds: run ? nativeRuntimeConnectorIds(store, sessionId, runId) : undefined,
      sessionEnabledConnectorIds: settings.effective.enabledConnectorIds, runtimePlugins: run?.settingsSnapshot.plugins,
      sessionPlugins: settings.effective.plugins, nativeExecutor: native || framework.options.jiuwenLiveWait === true, runBound: true });
  };
  let modelCache: Row[] | undefined;
  let skillCache: ReturnType<SessionStore["configurationSkillResources"]> | undefined;
  const skills = () => skillCache ??= store.configurationSkillResources();
  const models = () => modelCache ??= store.listModels().map(model => ({ id: model.id, name: text(model.name), model: model.model,
    credential: model.hasApiToken ? "provided" : store.modelAllowsMissingToken(model) ? "not_required" : "missing" }));
  const resources = async (id: ConfigurationCapabilityId): Promise<Row[]> => {
    if (id === "runner.assign") return store.configurationRunnerResources();
    if (id === "mcp.remove_env") return store.configurationMcpEnvironmentRemoval("").items.map(item => ({ id: item.id, name: text(item.name), transport: item.transport, variableNames: item.variables.slice(0, 5).map(variable => text(variable.name)), moreVariables: Math.max(0, item.variables.length - 5) }));
    if (id === "mcp.remove_header") return store.configurationMcpHeaderRemoval("").items.map(item => ({ id: item.id, name: text(item.name), transport: item.transport, headerNames: item.headers.slice(0, 5).map(header => text(header.name)), moreHeaders: Math.max(0, item.headers.length - 5) }));
    if (id === "mcp.availability") return store.configurationMcpAvailability("").items.map(item => ({ id: item.id, name: text(item.name), transport: item.transport, enabled: item.enabled }));
    if (id === "mcp.timeout") return store.configurationMcpTimeout("").items.map(item => ({ id: item.id, name: text(item.name), transport: item.transport, enabled: item.enabled, timeoutSeconds: item.timeoutSeconds }));
    if (id === "mcp.header_credential") return store.configurationMcpHeaderCredential("").items.map(item => ({ id: item.id, name: text(item.name), transport: item.transport, headerNames: item.headers.slice(0, 5).map(header => text(header.name)), moreHeaders: Math.max(0, item.headers.length - 5) }));
    if (id === "mcp.delete") return store.configurationMcpDeletion("").items.map(item => ({ id: item.id, name: text(item.name), transport: item.transport, enabled: item.enabled }));
    if (id === "mcp.metadata") return store.configurationMcpMetadata("").items.map(item => ({ id: item.id, name: text(item.name), transport: item.transport, enabled: item.enabled }));
    if (id === "web.credential") return store.getWebSettings().providers.filter(item => webCredentialProviders(webBackend === "native").includes(item.provider)).map(item => ({ id: item.provider, name: item.provider, credential: item.hasApiKey ? "provided" : "missing", authenticationVerified: false }));
    if (id === "web.configure" && webBackend === "native") return store.configurationWebProxyPolicies().map(id => ({ id, kind: "proxy_policy", name: id }));
    if (id === "connector.enable") return (await connectors()).map(row => ({ ...row, name: text(row.name) }));
    if (["model.select", "model.repair_credential", "model.api_identity", "review.configure"].includes(id)) return models();
    if (id === "proxy.resources") return store.configurationProxyResources().map(({ id, name, kind, hasUrl }) => ({ id, name: text(name), kind, hasUrl }));
    if (id === "proxy.mcp") return store.configurationMcpProxySettings().services.map(service => ({ ...service, kind: "mcp_server" }));
    if (id === "proxy.provider") return store.configurationProviderProxySettings().providers.map(provider => ({ ...provider, kind: "provider" }));
    if (id === "skill.select") {
      const catalog = skills();
      return [...catalog.ids.map(id => ({ id, kind: "skill", name: text(id), enabled: settings.effective.skillSelectionMode === "all" || settings.effective.enabledSkillIds.includes(id) })),
        ...catalog.libraries.map(item => ({ id: item.id, kind: "library", name: text(item.name), versionId: item.headVersionId ?? null, ready: Boolean(item.headVersionId) }))];
    }
    if (["provider.connection", "provider.credential", "provider.remove_credential"].includes(id)) return store.listProviders().map(provider => ({ id: provider.id, name: text(provider.name), protocol: provider.apiProtocol, modelCount: store.configurationProviderConnectionSource(provider.id).children.length }));
    return [];
  };
  const availabilityCache = new Map<ConfigurationCapabilityId, Row>();
  const availability = async (id: ConfigurationCapabilityId): Promise<Row> => {
    const cached = availabilityCache.get(id);
    if (cached) return cached;
    const unsupportedReason = ["skill.select", "thinking.configure", "review.configure"].includes(id) && !native && !framework.options.jiuwenLiveWait ? "CONFIGURATION_BACKEND_UNSUPPORTED"
      : id === "connector.enable" && !(await connectors()).some(row => row.canPropose) ? "NO_READY_CONFIGURABLE_CONNECTOR"
      : id === "skill.select" && !skills().selectionAvailable ? "SHARED_SKILL_CATALOG"
      : id === "thinking.configure" && !thinkingChoices(store.getModel(settings.effective.modelId)).modes.length ? "MODEL_THINKING_UNSUPPORTED" : undefined;
    const output = { available: !unsupportedReason, ...(unsupportedReason ? { unsupportedReason } : {}) };
    availabilityCache.set(id, output);
    return output;
  };
  const brief = async (id: ConfigurationCapabilityId): Promise<Row> => {
    const item = capabilities.find(item => item.id === id)!;
    return { capabilityId: id, label: text(item.label), activation: (id === "web.credential" || id === "web.configure") && webBackend !== "native" ? "requires_restart" : item.activation, ...await availability(id) };
  };
  if (action === "search") {
    const rows: Row[] = [];
    const overview = /^(settings|configuration|设置|配置|可修改设置|可配置设置)$/u.test(query);
    // A structured unknown/network failure is not a reason to propose a repair.
    for (const item of capabilities) {
      if (diagnosis && !diagnosis.capabilityIds.includes(item.id)) continue;
      const relevant = overview || (query ? matches(query, `${item.id} ${item.label} ${aliases[item.id]}`) : Boolean(diagnosis));
      const found = query && !overview ? (await resources(item.id)).filter(row => matches(query, `${row.id} ${row.name} ${row.model ?? ""}`)) : [];
      if (found.length) for (const resource of found) rows.push({ ...await brief(item.id), resource });
      else if (relevant) rows.push(await brief(item.id));
    }
    if (!diagnosis && query) for (const domain of CONFIGURATION_SETTINGS_INVENTORY) {
      if (!domain.capabilities.length && matches(query, `${domain.id} ${domainAliases[domain.id] ?? ""} ${domain.fields.join(" ")}`)) rows.push({ domain: domain.id, available: false, unsupportedReason: text("reason" in domain ? domain.reason : "Not integrated") });
    }
    rows.sort((a, b) => JSON.stringify([a.capabilityId, (a.resource as Row | undefined)?.id, a.domain]).localeCompare(JSON.stringify([b.capabilityId, (b.resource as Row | undefined)?.id, b.domain])));
    return configurationPage({ action, query, ...(diagnosis ? { diagnosis } : {}), instruction: "Read a matching capability with describe if fields are needed, then propose only the actual requirement. No card or setting was changed." },
      rows, input, [sessionId, action, query, input.diagnosticCode ?? ""], CONFIGURATION_CONTEXT_LIMITS.search);
  }
  const id = framework.service.registry.get(string(input.capabilityId, "capabilityId", 100)).id;
  const descriptor = capabilities.find(item => item.id === id)!;
  const effective = settings.effective;
  const preview = (ids: readonly string[]) => ({ count: ids.length, ids: [...ids].slice(0, 5), hasMore: ids.length > 5 });
  let current: Row;
  if (id === "connector.enable") {
    const all = await connectors();
    current = { runtimeEnabled: preview(all.filter(row => row.runtimeEnabled).map(row => row.id)), sessionSaved: preview(effective.enabledConnectorIds), runtimeStateKnown: all.some(row => row.runtimeStateKnown) };
  } else if (id === "mcp.header_credential") { const source = store.configurationMcpHeaderCredential(input.targetId ? JSON.stringify([input.targetId, ""]) : ""); current = source.current ? { serverId: source.current.id, name: text(source.current.name), headerNames: source.current.headers.slice(0, 5).map(header => text(header.name)), noValuesOrEndpointPath: true, independentRecipientConsent: true, noProbe: true } : { selectExistingHttpOrSseCredentialHeader: true }; }
  else if (id === "mcp.delete") { const source = store.configurationMcpDeletion(input.targetId ?? ""); current = source.current ? { serverId: source.current.id, name: text(source.current.name), transport: source.current.transport, deletesLocalCredentialsAndReferences: true, remoteRevocation: false, noAutomaticUndo: true } : { selectExistingCustomMcpServer: true }; }
  else if (id === "mcp.remove_env") { const source = store.configurationMcpEnvironmentRemoval(input.targetId ? JSON.stringify([input.targetId, ""]) : ""); current = source.current ? { serverId: source.current.id, name: text(source.current.name), variableNames: source.current.variables.slice(0, 5).map(variable => text(variable.name)), moreVariables: Math.max(0, source.current.variables.length - 5), caseSensitive: source.caseSensitive, noValues: true, noProcessOrNetwork: true } : { selectExistingStdioMcp: true }; }
  else if (id === "mcp.remove_header") { const source = store.configurationMcpHeaderRemoval(input.targetId ? JSON.stringify([input.targetId, ""]) : ""); current = source.current ? { serverId: source.current.id, name: text(source.current.name), headerNames: source.current.headers.slice(0, 5).map(header => text(header.name)), moreHeaders: Math.max(0, source.current.headers.length - 5), noCredentialValues: true, noRefreshOrNetwork: true } : { selectExistingHttpOrSseMcp: true }; }
  else if (id === "mcp.availability") { const source = store.configurationMcpAvailability(input.targetId ?? ""); current = source.current ? { serverId: source.current.id, name: text(source.current.name), transport: source.current.transport, enabled: source.current.enabled, manualConfirmationRequired: true, noRefreshOrNetwork: true } : { selectExistingCustomMcpServer: true }; }
  else if (id === "mcp.timeout") { const source = store.configurationMcpTimeout(input.targetId ?? ""); current = source.current ? { serverId: source.current.id, name: text(source.current.name), timeoutSeconds: source.current.timeoutSeconds, noRefreshOrNetwork: true } : { selectExistingCustomMcpServer: true }; }
  else if (id === "mcp.metadata") { const source = store.configurationMcpMetadata(input.targetId ?? ""); current = source.current ? { serverId: source.current.id, name: text(source.current.name), transport: source.current.transport, enabled: source.current.enabled, noRefreshOrNetwork: true } : { selectExistingCustomMcpServer: true }; }
  else if (id === "skill.select") current = { skillSelectionMode: effective.skillSelectionMode, enabledSkills: preview(effective.enabledSkillIds), enabledLibraries: preview(effective.enabledSkillLibraries.map(item => item.libraryId)) };
  else if (["provider.connection", "provider.credential", "provider.remove_credential"].includes(id)) { const source = store.configurationProviderConnectionSource(input.targetId ?? ""); current = source.provider ? { providerId: source.provider.id, name: text(source.provider.name), apiProtocol: source.provider.apiProtocol, apiVariant: source.provider.apiVariant, modelDiscovery: source.provider.modelDiscovery, childModelCount: source.children.length, independentDestinationConfirmation: true } : { selectExistingProvider: true }; }
  else if (id === "model.api_identity") { const profile = input.targetId ? store.getModel(input.targetId) : undefined; current = profile ? { modelId: profile.id, apiModel: profile.model, apiProtocol: profile.apiProtocol, apiVariant: profile.apiVariant, name: text(profile.name), credential: profile.hasApiToken ? "provided" : "missing" } : { selectExistingModel: true }; }
  else if (id === "thinking.configure") current = { thinkingMode: effective.thinkingMode ?? "model_default", thinkingEffort: effective.thinkingEffort ?? "model_default", supported: thinkingChoices(store.getModel(effective.modelId)) };
  else if (id === "review.configure") current = { reviewModelId: effective.reviewModelId ?? effective.modelId ?? null, semanticReviewEnabled: effective.semanticReviewEnabled,
    ...store.getSessionReviewerSpecialistSettings(sessionId), reviewerGloballyEnabled: store.getReviewerSpecialistSettings().enabled };
  else if (id === "memory.enable") current = { ...store.configurationMemoryGraph(), readinessVerified: false };
  else if (id === "proxy.resources") current = { supportedOperation: "rename", connectionVerified: false };
  else if (id === "proxy.provider") current = { defaultPolicy: store.configurationProviderProxySettings().defaultPolicy, providerCount: store.listProviders().length };
  else if (id === "proxy.mcp") current = { defaultPolicy: store.configurationMcpProxySettings().defaultPolicy, serverCount: store.configurationMcpProxySettings().services.length };
  else if (id === "web.credential") current = { backend: webBackend, authenticationVerified: false };

  else if (id === "settings.inherit") current = { sessionExplicitFields: INHERITABLE_CONFIGURATION_FIELDS.filter(field => Object.hasOwn(settings.overrides, field)), projectExplicitFields: INHERITABLE_CONFIGURATION_FIELDS.filter(field => Object.hasOwn(store.getProjectSettings(store.getSession(sessionId)!.projectId).overrides, field)), skillSelectionAvailable: skills().selectionAvailable };
  else if (id === "reviewer.enable") current = { ...store.getReviewerSpecialistSettings() };
  else if (id === "plugin.json_viewer") current = { ...store.configurationJsonViewerSettings(sessionId) };
  else if (id === "timeouts.configure") current = { ...store.getTimeoutSettings() };
  else if (id === "quotas.configure") current = { ...store.getQuotaSettings() };
  else if (id === "environment.sources") current = { ...store.getEnvironmentSourceSettings() };
  else if (id === "runner.assign") {
    const selected = store.configurationRunnerSelection(sessionId);
    current = { selectionMode: selected.selectionMode, runnerIds: preview(selected.runnerIds), effectiveRunnerIds: preview(selected.effectiveRunnerIds), projectRunnerIds: preview(selected.projectRunnerIds), catalogIsLiveConnectivityCheck: false };
  }
  else if (id === "web.configure") current = { backend: webBackend, ...webConfigurationCurrent(store.getWebSettings(), webBackend), providers: store.getWebSettings().providers.map(({ provider, hasApiKey }) => ({ provider, hasApiKey })) };
  else if (id === "idea_tree.configure") {
    const idea = store.getIdeaTreeSettings();
    current = { templateId: idea.templateId, explorationIntensity: idea.explorationIntensity, scoreDirection: idea.scoreDirection,
      maxDepth: idea.maxDepth, maxNodes: idea.maxNodes };
  } else current = { modelId: effective.modelId ?? null };
  const selected = (await resources(id)).filter(row => (!input.targetId || row.id === input.targetId) && (!query || matches(query, `${row.id} ${row.name} ${row.model ?? ""}`)));
  if (input.targetId && !selected.length) throw new ConfigurationError("CONFIGURATION_RESOURCE_UNAVAILABLE", "The requested installed resource was not found");
  const sourceFields = Object.keys(descriptor.fields).filter(field => !["name", "baseUrl", "model", "apiProtocol", "apiVariant", "tokenOptional"].includes(field));
  const sources = Object.fromEntries(sourceFields.filter(field => field in settings.sources).map(field => [field, settings.sources[field as keyof typeof settings.sources]]));
  const registered = framework.service.registry.fields(id);
  const fields = id === "web.configure" ? webConfigurationFields(webBackend)
    : id === "web.credential" ? { ...registered, webProvider: { ...registered.webProvider, choices: webCredentialProviders(webBackend === "native") } }
    : registered;
  return configurationPage({ action, ...await brief(id), ...(query ? { query } : {}), ...(input.targetId ? { targetId: input.targetId } : {}), whenNeeded: descriptor.whenNeeded, fields,
    scopes: descriptor.scopes.filter(scope => ["proxy.mcp", "proxy.provider", "proxy.resources", "mcp.metadata", "mcp.timeout", "mcp.remove_header", "mcp.remove_env", "mcp.header_credential", "mcp.availability", "mcp.delete", "plugin.json_viewer", "provider.connection", "provider.credential", "provider.remove_credential", "model.api_identity"].includes(id) || (DEPLOYMENT_CONFIGURATION_CAPABILITIES as readonly string[]).includes(id) || scope !== "global"), current, sources,
    instruction: id === "proxy.resources" ? "Rename an existing proxy only: supply proxyId and name, omit scope. No creation, deletion, type, URL, credential or default route changes. Routing stays unchanged; no connection test or runtime activation is claimed." : id === "proxy.provider" ? "Shared existing provider route only: omit scope. Choose a provider from the bounded resource page and an existing proxy ID, inherit or none. Never supply a proxy URL, key or endpoint. This affects its child models; network/tool permissions remain separate. Saving does not test the connection. A bound original configuration wait may continue through the framework; activation timing and execution permissions remain separate." : id === "proxy.mcp" ? "Choose an existing MCP server ID from the safe resource page, not a connector ID. Omit scope. Only inherit, none or an existing proxy ID may be saved. All connectors sharing this server are affected. No URL/key/header/env/command fields, probes, reconnects or tool calls. Saving does not prove actual transport routing or grant network/tool permissions." : id === "memory.enable" ? "Only enabled:boolean may be proposed for the existing local backend. Omit scope. This is the shared workbench graph gate, not every Agent memory. No backend, connection or credential editing; readiness is not verified; disabling retains data. A missing service must be started separately; saving does not start or restart it." : id === "web.credential" ? "Only this backend provider list is supported. Omit scope. Keys are write-only through the secure user card, never ordinary values. No authentication probe or automatic retry. Native later requests read the key; Jiuwen credential mirroring requires restart." : id === "web.configure" ? "Deployment-wide: omit scope. Only the displayed backend fields are supported. Provider selections do not test connectivity or change keys. Swarm saves require API restart and successful startup synchronization; remote activation is not verified. Existing proxy IDs only; never submit credentials or arbitrary URLs." : id === "settings.inherit" ? "Remove only selected finite ordinary override fields at the current Session (default) or its own Project. No Global or security reset. An equal explicit value still needs removal; absent fields produce no_change. Inherited Skill all mode can expose more installed content. Frozen task settings remain unchanged. A bound original configuration wait may continue through the framework; activation timing and execution permissions remain separate." : id === "reviewer.enable" ? "Only enabled:boolean may be proposed. Omit scope. This is the global Reviewer Specialist gate; it preserves session preferences and feedback policy, may admit paid reviews, and does not requeue historical review jobs. A bound original configuration wait may continue through the framework; activation timing and execution permissions remain separate." : id === "plugin.json_viewer" ? "Only the bundled optional JSON viewer: mode enabled/disabled/inherit. Omit scope for this Session, or explicitly choose its Project or Global. inherit removes only this layer override. Generic source previews remain available. Do not supply arbitrary plugin IDs/config or claim all clients have refreshed." : (DEPLOYMENT_CONFIGURATION_CAPABILITIES as readonly string[]).includes(id)
      ? "Only these registered fields may be proposed. This setting is deployment-wide: omit scope. 0 disables a timeout or byte quota. Do not set 0 unless the user asked to remove that limit. Prompts, secrets, install commands and permission switches are not fields here. Saved configuration does not rewrite a run that already read its settings."
      : "Only these registered fields may be proposed. Resources are a bounded page. Enter secrets through the user's secure card. Saved configuration is not approval to change an active frozen task." },
    selected, input, [sessionId, action, id, query, input.targetId ?? ""], CONFIGURATION_CONTEXT_LIMITS.describe);
}
