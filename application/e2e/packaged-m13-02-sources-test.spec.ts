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
 * E2E-META
 * Purpose: M13-02 scientific data sources and connector configuration requests on the installed Windows client:
 *   loopback MCP enable/invoke/report citation, built-in and LLM Wiki state transitions, boundary requests,
 *   concurrency/idempotency, failure recovery, permission isolation and Chinese/space restart persistence.
 * Steps:
 *   1. Register a loopback MCP source, propose/confirm connector.enable through an installation run, approve the separate
 *      tool permission card, call the tool once and verify the declared cited report and applied connector receipt.
 *   2. Drive built-in source defaults, LLM Wiki waiting/connected states, custom MCP tests and configuration card
 *      lifecycle (applied/dismissed/cancelled/stale) against the real API and UI.
 *   3. Reject invalid API inputs, distinguish empty results from failures, and recover from 503/429/406/timeout and
 *      configuration decision failures without dirty state or fabricated citations.
 *   4. Exercise concurrent decisions/runs, cross-session ownership and read-only isolation, then restart with a
 *      Chinese/space data path and compare settings, receipts, report citations, invocations and evidence.
 * Environment: Windows amd64 installed client with embedded HyperBot, isolated dataDir/userData and dedicated epochs.
 * Type: mocked
 * LLM: Local scripted loopback OpenAI-compatible model.
 * WebSearch: none.
 * PaperSources: Loopback streamable-HTTP MCP fixture and loopback LLM Wiki HTTP service.
 * MCP: Loopback custom MCP server through the installed client's real MCP broker.
 * OtherExternal: Loopback HTTP services on 127.0.0.1 owned by the test process.
 * Credentials: Synthetic per-test keys/tokens only; never printed.
 * CostSideEffects: Isolated temporary directories and loopback ports removed in cleanup.
 */
import { randomUUID } from "node:crypto";

import { test } from "@playwright/test";

import {
  capabilityGated,
  closeM13Client,
  createM13Session,
  createM13UnicodeWorkRoot,
  expect,
  m13Api,
  m13ApiOk,
  m13AssertNoSecretLeak,
  m13Artifacts,
  m13ArtifactVersions,
  m13ClickPermissionButton,
  m13ConfigurationRequests,
  m13CustomMcpInput,
  m13CustomMcpToolEntry,
  m13CustomMcpToolName,
  m13DeleteCustomMcp,
  m13GetSession,
  m13McpInvocations,
  m13McpServers,
  m13McpSources,
  m13PermissionRequests,
  m13PreviewAndDecideConfiguration,
  m13PutSessionSettings,
  m13PutWikiSettings,
  m13ReloadMcpSources,
  m13SaveCustomMcp,
  m13SessionSettings,
  m13TestCustomMcp,
  m13UpdateCustomMcp,
  m13WaitAssistantText,
  m13WaitConfigurationRequest,
  m13WaitNoPendingPermissions,
  m13WaitPendingPermission,
  m13WikiSettings,
  m13WinTags,
  openSessionInUi,
  openSettingsPage,
  readWebSettings,
  requireM13WindowsHost,
  startLoopbackLlmWikiServer,
  startLoopbackMcpServer,
  startM13PermissionAutoApproval,
  startM13Run,
  startM13StubCase,
  startScriptedSteps,
  waitForM13PortsFree,
  waitForReportArtifact,
  waitForRunTerminal,
  waitUntil,
  type JsonRecord,
  type LoopbackLlmWikiServer,
  type LoopbackMcpServer,
  type M13StubCase,
} from "./m13-packaged-support.ts";

async function prepareCustomMcp(
  client: M13StubCase["client"],
  mcp: LoopbackMcpServer,
  options: { enabled?: boolean; headers?: Record<string, string>; name?: string; timeoutSeconds?: number } = {},
): Promise<{ server: JsonRecord; serverId: string; tool: { id: string; name: string } }> {
  const name = options.name ?? `M13 loopback ${randomUUID().slice(0, 6)}`;
  const input = {
    ...m13CustomMcpInput({ enabled: options.enabled ?? true, name, url: mcp.url }),
    ...(options.headers ? { headers: options.headers } : {}),
    ...(options.timeoutSeconds !== undefined ? { timeoutSeconds: options.timeoutSeconds } : {}),
  };
  const created = await m13SaveCustomMcp(client, input);
  const serverId = String(created.id ?? "");
  expect(serverId, "created custom MCP server must have an id").toBeTruthy();
  if ((options.enabled ?? true) === true) {
    const tested = await m13TestCustomMcp(client, serverId);
    expect(tested.ok, `custom MCP test -> HTTP ${tested.status}: ${tested.text.slice(0, 200)}`).toBe(true);
  }
  if ((options.enabled ?? true) === true) {
    await m13ReloadMcpSources(client);
    await waitUntil(async () => (await m13McpSources(client))
      .find((entry) => entry.manifest?.id === serverId)?.status?.status,
    (status) => status === "ready", 30_000, 1_000, "custom MCP source did not become ready in the catalog");
  }
  const listed = (await m13McpServers(client)).find((entry) => entry.id === serverId);
  expect(listed, "custom MCP server must be listed").toBeTruthy();
  const listedTools = Array.isArray(listed!.tools) ? listed!.tools as JsonRecord[] : [];
  const tool = listedTools.length > 0
    ? m13CustomMcpToolEntry(listed!, "lookup")
    : { id: "", name: "lookup" };
  return { server: listed!, serverId, tool };
}

async function waitForWikiStatus(
  client: M13StubCase["client"],
  done: (status: string | undefined) => boolean,
  message: string,
  timeoutMs = 90_000,
): Promise<void> {
  try {
    await waitUntil(async () => {
      const list = await m13McpSources(client);
      return list.find((entry) => entry.manifest?.id === "llm-wiki")?.status?.status as string | undefined;
    }, done, timeoutMs, 2_000, message);
  } catch (error) {
    const list = await m13McpSources(client).catch(() => []);
    const status = list.find((entry) => entry.manifest?.id === "llm-wiki")?.status;
    throw new Error(`${message}; last llm-wiki status=${JSON.stringify(status ?? null)}`);
  }
}

async function waitForAppliedConfiguration(
  client: M13StubCase["client"],
  sessionId: string,
  requestId: string,
  timeoutMs = 60_000,
): Promise<JsonRecord> {
  let found: JsonRecord | undefined;
  await waitUntil(async () => {
    const items = await m13ConfigurationRequests(client, sessionId);
    found = items.find((item) => item.id === requestId);
    return found;
  }, (value) => value?.state === "applied", timeoutMs, 1_000, "configuration request did not become applied");
  return found!;
}

async function waitNoActiveRuns(client: M13StubCase["client"], sessionId: string, timeoutMs = 240_000): Promise<void> {
  await waitUntil(async () => {
    const runs = await m13ApiOk<JsonRecord[]>(client, "GET", `/api/sessions/${encodeURIComponent(sessionId)}/runs`);
    return runs;
  }, (runs) => runs.every((run) => !["queued", "running"].includes(String(run.status))), timeoutMs, 1_500, "session runs did not settle");
}

test("E2E-M13-WIN-07 a real loopback MCP connector is confirmed, executed once, authorized separately and produces a report (custom-server tools are not mirrored into the memory graph)", {
  tag: m13WinTags("mock"),
}, async ({}, info) => {
  test.setTimeout(1_500_000);
  requireM13WindowsHost(info);
  const servers: Array<{ stop(): Promise<void> }> = [];
  let kase: M13StubCase | undefined;
  let serverId = "";
  try {
    kase = await startM13StubCase(info, { environmentReady: true, memoryHealthy: true });
    const client = kase.client;
    const mcp = await startLoopbackMcpServer({ toolName: "lookup" });
    servers.push(mcp);
    const prepared = await prepareCustomMcp(client, mcp, { enabled: false });
    serverId = prepared.serverId;
    expect(prepared.server.enabled).toBe(false);
    expect(prepared.server.status).not.toBe("ready");
    const updated = await m13UpdateCustomMcp(client, serverId, {
      ...m13CustomMcpInput({ enabled: true, name: String(prepared.server.name), url: mcp.url }),
    });
    expect(updated.enabled).toBe(true);
    const tested = await m13TestCustomMcp(client, serverId);
    expect(tested.ok).toBe(true);
    const ready = (await m13McpServers(client)).find((entry) => entry.id === serverId)!;
    expect(ready.status).toBe("ready");
    const tool = m13CustomMcpToolEntry(ready, "lookup");
    const toolName = m13CustomMcpToolName(serverId, tool.id);
    await m13ReloadMcpSources(client);

    const title = `WIN07 ${randomUUID().slice(0, 6)}`;
    const session = await createM13Session(client, { modelId: kase.profileId, title });
    const beforeSettings = await m13SessionSettings(client, session.sessionId);
    expect(beforeSettings.effective?.enabledConnectorIds ?? beforeSettings.overrides?.enabledConnectorIds ?? [])
      .not.toContain(serverId);
    const marker = mcp.marker;
    const reportName = "mcp-report.md";
    const steps = [
      { toolCalls: [{ arguments: { action: "propose", capabilityId: "connector.enable", values: { connectorId: serverId } }, name: "configuration" }] },
      { toolCalls: [{ arguments: { input: { query: marker }, sourceId: serverId, toolId: tool.id }, name: "mcp_recovered_call" }] },
      { toolCalls: [{ arguments: { content: `# M13 MCP report\n\nRecord ${marker} was retrieved through the configured loopback MCP connector.\n`, path: reportName }, name: "write_file" }] },
      { toolCalls: [{ arguments: { path: reportName }, name: "declare_artifact" }] },
      { text: `已根据回环记录生成报告，记录标记：${marker}` },
    ];
    const scripted = startScriptedSteps(kase.stub, steps);
    try {
      const run = await startM13Run(client, session.sessionId, "请检索这条记录并生成报告。");
      const request = await m13WaitConfigurationRequest(
        client,
        session.sessionId,
        (item) => item.capabilityId === "connector.enable",
        "connector.enable configuration card",
        240_000,
      );
      expect(JSON.stringify(request)).toContain(serverId);
      expect(request.state).toBe("awaiting_confirmation");
      expect(mcp.calls.length, "the MCP tool must not be called before configuration confirmation").toBe(0);
      await openSessionInUi(client, title);
      await expect(client.window.locator(`#configuration-request-${request.id}`)).toBeVisible({ timeout: 30_000 });

      const decision = await m13PreviewAndDecideConfiguration(client, session.sessionId, String(request.id), "apply");
      expect(decision.ok, `configuration decision -> HTTP ${decision.status}: ${decision.text.slice(0, 300)}`).toBe(true);
      await waitForAppliedConfiguration(client, session.sessionId, String(request.id));

      // The separate MCP tool execution permission card must appear after configuration.
      const permission = await m13WaitPendingPermission(
        client,
        session.sessionId,
        (item) => JSON.stringify(item).includes(serverId) || JSON.stringify(item).includes(tool.name),
        "MCP tool permission card",
        240_000,
      );
      expect(mcp.calls.length, "the tool must not run before its permission is granted").toBe(0);
      await openSessionInUi(client, title);
      await m13ClickPermissionButton(client, String(permission.resource ?? "lookup"), "仅允许一次", 60_000)
        .catch(async () => {
          await m13ClickPermissionButton(client, tool.name, "仅允许一次", 60_000);
        });
      await m13WaitNoPendingPermissions(client, session.sessionId, 60_000);

      const answer = await m13WaitAssistantText(client, session.sessionId, (text) => text.includes(marker), 300_000, "MCP cited answer");
      expect(answer).toContain(marker);
      await waitNoActiveRuns(client, session.sessionId);
      expect(mcp.calls.length, "the confirmed tool must be called exactly once").toBe(1);
      const toolResults = kase.stub.calls.flatMap((call) => call.toolResults).map((result) => result.content).join("\n");
      expect(toolResults, "the MCP marker must reach the model context").toContain(marker);
      const { artifact, version } = await waitForReportArtifact(client, session.sessionId, reportName, 120_000);
      expect(artifact.id).toBeTruthy();
      expect(version.id).toBeTruthy();
      const settingsAfter = await m13SessionSettings(client, session.sessionId);
      const enabled = (settingsAfter.effective?.enabledConnectorIds ?? settingsAfter.overrides?.enabledConnectorIds ?? []) as string[];
      expect(enabled).toContain(serverId);
      const receipt = (await m13ConfigurationRequests(client, session.sessionId)).find((item) => item.id === request.id);
      expect(receipt?.state).toBe("applied");
      await client.window.reload({ waitUntil: "domcontentloaded" });
      await openSessionInUi(client, title);
      await expect(client.window.locator(".conversation-configuration-record").first()).toBeVisible({ timeout: 30_000 });
      await expect(client.window.locator(`#configuration-request-${request.id}`)).toHaveCount(0);
      const invocations = await m13McpInvocations(client, session.sessionId);
      expect(invocations.length).toBeGreaterThanOrEqual(1);
      expect(JSON.stringify(invocations)).toContain(serverId);
      // Custom servers are deliberately excluded from the memory-graph product registry
      // (configure-custom-mcp.md), so the invocation ledger is the durable record of retrieval.
      expect(invocations.some((item) => Number(item.resultCount ?? 0) >= 1)).toBe(true);

      // Real public literature source sub-phase is capability-gated on real credentials and source readiness.
      const realBase = process.env.E2E_LLM_BASE_URL?.trim();
      const realModel = process.env.E2E_LLM_MODEL?.trim();
      const realToken = process.env.E2E_LLM_TOKEN?.trim();
      const sources = await m13McpSources(client);
      const isReady = (entry: JsonRecord) => entry.status?.status === "ready";
      const readySource = sources.find((entry) => entry.manifest?.id === "pubmed" && isReady(entry))
        ?? sources.find((entry) => entry.manifest?.id === "arxiv" && isReady(entry));
      if (!(realBase && realModel && realToken) || !readySource) {
        capabilityGated(info, "real-model + real public source sub-phase requires E2E_LLM_* credentials and a ready PubMed/arXiv source");
      } else {
        // Create a real-model profile in the test fixture and repeat the enable -> search -> cited report flow.
        const realProfile = await m13ApiOk<{ id?: string }>(client, "POST", "/api/models", {
          apiProtocol: "openai-chat-completions",
          apiToken: realToken,
          apiVariant: "openai",
          baseUrl: realBase,
          model: realModel,
          name: `M13 real ${randomUUID().slice(0, 6)}`,
        });
        const realSession = await createM13Session(client, {
          enabledConnectorIds: [String(readySource.manifest?.id)],
          modelId: String(realProfile.id),
          title: `WIN07 real ${randomUUID().slice(0, 6)}`,
        });
        const sourceId = String(readySource.manifest?.id);
        const query = sourceId === "pubmed" ? "PMID 26017442" : "arXiv 1706.03762";
        const prompt = `Use the enabled ${sourceId} connector tool mcp__${sourceId}__search to search for ${query}. `
          + `Then call declare_evidence with source_paper_link set to the returned article URL, declare_claim citing the evidence_id as evidence1, `
          + `write mcp-real.md containing [evidence1], call declare_artifact for mcp-real.md, and in your final reply include the paper title and [evidence1].`;
        const realApprovals = startM13PermissionAutoApproval(client, () => [realSession.sessionId]);
        try {
          const realRun = await startM13Run(client, realSession.sessionId, prompt);
          const terminal = await waitForRunTerminal(client, realSession.sessionId, String(realRun.id), 600_000);
          expect(terminal.status, `real literature run failed: ${String(terminal.error ?? "")}`).toBe("completed");
          const realReport = await waitForReportArtifact(client, realSession.sessionId, "mcp-real.md", 180_000);
          const realRefs = Array.isArray(realReport.version.references) ? realReport.version.references as JsonRecord[] : [];
          expect(realRefs.length, "the real-model report must carry cited references").toBeGreaterThan(0);
        } finally {
          await realApprovals.dispose();
          await m13Api(client, "DELETE", `/api/models/${encodeURIComponent(String(realProfile.id))}`).catch(() => undefined);
        }
      }
    } finally {
      scripted.dispose();
    }
  } finally {
    if (kase && serverId) await m13DeleteCustomMcp(kase.client, serverId).catch(() => undefined);
    for (const server of servers) await server.stop().catch(() => undefined);
    await kase?.dispose();
  }
});

test("E2E-M13-WIN-08 built-in read-only sources, LLM Wiki state transitions, custom tests and configuration receipts persist", {
  tag: m13WinTags("mock"),
}, async ({}, info) => {
  test.setTimeout(1_500_000);
  requireM13WindowsHost(info);
  const servers: Array<{ stop(): Promise<void> }> = [];
  let kase: M13StubCase | undefined;
  let customId = "";
  let approvals: ReturnType<typeof startM13PermissionAutoApproval> | undefined;
  try {
    kase = await startM13StubCase(info);
    const client = kase.client;
    const wiki = await startLoopbackLlmWikiServer();
    const mcp = await startLoopbackMcpServer({ toolName: "lookup" });
    servers.push(wiki, mcp);
    const globalBefore = await m13ApiOk<JsonRecord>(client, "GET", "/api/settings");
    const wikiBefore = await m13WikiSettings(client);

    // Built-in sources are read-only and off by default.
    const sources = await m13McpSources(client);
    const builtin = sources.find((entry) => entry.manifest?.id === "pubmed") ?? sources.find((entry) => entry.manifest?.id);
    expect(builtin, "a built-in MCP source must be listed").toBeTruthy();
    const builtinId = String(builtin!.manifest.id);
    expect(builtin!.manifest.enabledByDefault).toBe(false);
    const builtinModify = await m13Api(client, "PUT", `/api/mcp/servers/${encodeURIComponent(builtinId)}`, { enabled: true });
    expect([400, 404], "built-in sources must not be editable through the custom server API").toContain(builtinModify.status);
    const builtinDelete = await m13Api(client, "DELETE", `/api/mcp/servers/${encodeURIComponent(builtinId)}`);
    expect([400, 404], "built-in sources must not be deletable through the custom server API").toContain(builtinDelete.status);
    const currentConnectors = (globalBefore.overrides?.enabledConnectorIds
      ?? globalBefore.effective?.enabledConnectorIds
      ?? (Array.isArray(globalBefore.enabledConnectorIds) ? globalBefore.enabledConnectorIds : [])) as string[];
    await m13ApiOk(client, "PUT", "/api/settings", { enabledConnectorIds: [...new Set([...currentConnectors, builtinId])] });
    const enabledGlobal = await m13ApiOk<JsonRecord>(client, "GET", "/api/settings");
    expect(JSON.stringify(enabledGlobal)).toContain(builtinId);
    await m13ApiOk(client, "PUT", "/api/settings", {
      enabledConnectorIds: globalBefore.overrides?.enabledConnectorIds ?? currentConnectors,
    });

    // LLM Wiki: write-only token, waiting -> connected -> unavailable -> connected as its service changes.
    // The bundled Python bridge uses httpx on Windows and falls back to the Windows
    // system proxy registry unless NO_PROXY is supplied; an environment policy forwards
    // the test's NO_PROXY (127.0.0.1/localhost) so the loopback Wiki stays direct.
    await m13ApiOk(client, "PUT", "/api/mcp/proxy-policies", { policies: { "llm-wiki": "proxy:environment" } });
    const wikiToken = `m13-wiki-${randomUUID()}`;
    const savedWiki = await m13PutWikiSettings(client, { token: wikiToken, url: wiki.origin });
    expect(savedWiki.ok, `PUT llm-wiki settings -> HTTP ${savedWiki.status}: ${savedWiki.text.slice(0, 200)}`).toBe(true);
    expect(savedWiki.body).toMatchObject({ hasToken: true, url: wiki.origin });
    expect(savedWiki.text).not.toContain(wikiToken);
    await waitForWikiStatus(client, (status) => status === "ready", "llm-wiki did not become ready");
    wiki.setMode("unreachable");
    // Re-saving the same settings triggers the server-side reload/probe; GET /api/mcp/sources
    // only re-probes a source whose cached status is `waiting`.
    const unreachableSave = await m13PutWikiSettings(client, { token: wikiToken, url: wiki.origin });
    expect(unreachableSave.ok, `re-save llm-wiki settings -> HTTP ${unreachableSave.status}: ${unreachableSave.text.slice(0, 200)}`).toBe(true);
    await waitForWikiStatus(client, (status) => status !== "ready", "llm-wiki did not leave ready when unreachable");
    wiki.setMode("ok");
    const recoverSave = await m13PutWikiSettings(client, { token: wikiToken, url: wiki.origin });
    expect(recoverSave.ok, `re-save llm-wiki settings -> HTTP ${recoverSave.status}: ${recoverSave.text.slice(0, 200)}`).toBe(true);
    await waitForWikiStatus(client, (status) => status === "ready", "llm-wiki did not recover ready");

    // Custom MCP test reports success, then failure, never misclaims ready.
    const custom = await prepareCustomMcp(client, mcp, { enabled: true });
    customId = custom.serverId;
    mcp.setMode("handshake-malformed");
    const failedTest = await m13TestCustomMcp(client, customId);
    expect(failedTest.ok, "test endpoint may answer 200 with an error status").toBe(true);
    expect(failedTest.body.status).toBe("error");
    expect(String(failedTest.body.error ?? "")).not.toBe("");
    mcp.setMode("ok");
    const okTest = await m13TestCustomMcp(client, customId);
    expect(okTest.body.status).toBe("ready");

    // Session A: configuration card survives a page reload, is applied, and becomes a read-only receipt.
    const titleA = `WIN08 A ${randomUUID().slice(0, 6)}`;
    const sessionA = await createM13Session(client, { modelId: kase.profileId, title: titleA });
    const stepsA = startScriptedSteps(kase.stub, [
      { toolCalls: [{ arguments: { action: "propose", capabilityId: "connector.enable", values: { connectorId: customId } }, name: "configuration" }] },
    ]);
    try {
      await startM13Run(client, sessionA.sessionId, "Enable the loopback connector for this session.");
      const requestA = await m13WaitConfigurationRequest(client, sessionA.sessionId, (item) => item.capabilityId === "connector.enable");
      await openSessionInUi(client, titleA);
      await expect(client.window.locator(`#configuration-request-${requestA.id}`)).toBeVisible({ timeout: 30_000 });
      await client.window.reload({ waitUntil: "domcontentloaded" });
      await openSessionInUi(client, titleA);
      await expect(client.window.locator(`#configuration-request-${requestA.id}`)).toBeVisible({ timeout: 30_000 });
      const applied = await m13PreviewAndDecideConfiguration(client, sessionA.sessionId, String(requestA.id), "apply");
      expect(applied.ok, `apply -> HTTP ${applied.status}: ${applied.text.slice(0, 200)}`).toBe(true);
      await waitForAppliedConfiguration(client, sessionA.sessionId, String(requestA.id));
      await waitNoActiveRuns(client, sessionA.sessionId);
      await client.window.reload({ waitUntil: "domcontentloaded" });
      await openSessionInUi(client, titleA);
      await expect(client.window.locator(`#configuration-request-${requestA.id}`)).toHaveCount(0);
      await expect(client.window.locator(".conversation-configuration-record").first()).toBeVisible({ timeout: 30_000 });
      const settingsA = await m13SessionSettings(client, sessionA.sessionId);
      const enabledA = (settingsA.effective?.enabledConnectorIds ?? settingsA.overrides?.enabledConnectorIds ?? []) as string[];
      expect(enabledA).toContain(customId);
    } finally {
      stepsA.dispose();
    }

    // Session B: decline leaves the connector off and the request dismissed.
    const sessionB = await createM13Session(client, { modelId: kase.profileId, title: `WIN08 B ${randomUUID().slice(0, 6)}` });
    const stepsB = startScriptedSteps(kase.stub, [
      { toolCalls: [{ arguments: { action: "propose", capabilityId: "connector.enable", values: { connectorId: customId } }, name: "configuration" }] },
    ]);
    try {
      await startM13Run(client, sessionB.sessionId, "Propose the loopback connector and decline it.");
      const requestB = await m13WaitConfigurationRequest(client, sessionB.sessionId, (item) => item.capabilityId === "connector.enable");
      const dismissed = await m13PreviewAndDecideConfiguration(client, sessionB.sessionId, String(requestB.id), "dismiss");
      expect(dismissed.ok, `dismiss -> HTTP ${dismissed.status}: ${dismissed.text.slice(0, 200)}`).toBe(true);
      await waitUntil(async () => (await m13ConfigurationRequests(client, sessionB.sessionId)).find((item) => item.id === requestB.id)?.state,
        (state) => state === "dismissed", 60_000, 1_000, "dismissed state");
      const settingsB = await m13SessionSettings(client, sessionB.sessionId);
      const enabledB = (settingsB.effective?.enabledConnectorIds ?? settingsB.overrides?.enabledConnectorIds ?? []) as string[];
      expect(enabledB).not.toContain(customId);
      await waitNoActiveRuns(client, sessionB.sessionId);
    } finally {
      stepsB.dispose();
    }

    // Session C: Stop cancels the waiting request; a late decision is refused and nothing is enabled.
    const sessionC = await createM13Session(client, { modelId: kase.profileId, title: `WIN08 C ${randomUUID().slice(0, 6)}` });
    const stepsC = startScriptedSteps(kase.stub, [
      { toolCalls: [{ arguments: { action: "propose", capabilityId: "connector.enable", values: { connectorId: customId } }, name: "configuration" }] },
    ]);
    let requestCId = "";
    try {
      const runC = await startM13Run(client, sessionC.sessionId, "Propose and then stop.");
      const requestC = await m13WaitConfigurationRequest(client, sessionC.sessionId, (item) => item.capabilityId === "connector.enable");
      requestCId = String(requestC.id);
      await m13Api(client, "POST", `/api/sessions/${encodeURIComponent(sessionC.sessionId)}/runs/${encodeURIComponent(String(runC.id))}/cancel`, {});
      await waitUntil(async () => (await m13ConfigurationRequests(client, sessionC.sessionId)).find((item) => item.id === requestCId)?.state,
        (state) => ["cancelled", "expired", "stale"].includes(String(state)), 90_000, 1_000, "stopped configuration request state");
      const late = await m13Api(client, "POST",
        `/api/sessions/${encodeURIComponent(sessionC.sessionId)}/configuration-requests/${encodeURIComponent(requestCId)}/decision`,
        { decision: "apply" });
      expect([409, 410], `late decision after Stop -> HTTP ${late.status}`).toContain(late.status);
      const settingsC = await m13SessionSettings(client, sessionC.sessionId);
      const enabledC = (settingsC.effective?.enabledConnectorIds ?? settingsC.overrides?.enabledConnectorIds ?? []) as string[];
      expect(enabledC).not.toContain(customId);
      await waitNoActiveRuns(client, sessionC.sessionId);
    } finally {
      stepsC.dispose();
    }

    // Stale preview: a concurrent revision change rejects the old decision and the card stays recoverable.
    const sessionD = await createM13Session(client, { modelId: kase.profileId, title: `WIN08 D ${randomUUID().slice(0, 6)}` });
    const stepsD = startScriptedSteps(kase.stub, [
      { toolCalls: [{ arguments: { action: "propose", capabilityId: "connector.enable", values: { connectorId: customId } }, name: "configuration" }] },
    ]);
    try {
      await startM13Run(client, sessionD.sessionId, "Propose for a stale revision check.");
      const requestD = await m13WaitConfigurationRequest(client, sessionD.sessionId, (item) => item.capabilityId === "connector.enable");
      const current = await m13ApiOk<JsonRecord>(client, "GET",
        `/api/sessions/${encodeURIComponent(sessionD.sessionId)}/configuration-requests/${encodeURIComponent(String(requestD.id))}`);
      const persistedOption = (Array.isArray(current.options) ? current.options as JsonRecord[] : [])
        .find((entry) => entry.available !== false && entry.kind === "persisted_apply");
      const selectedOptionId = typeof persistedOption?.id === "string" ? persistedOption.id : current.selectedOptionId;
      const staleDecision = await m13Api(client, "POST",
        `/api/sessions/${encodeURIComponent(sessionD.sessionId)}/configuration-requests/${encodeURIComponent(String(requestD.id))}/decision`,
        {
          decision: "apply", previewDigest: "sha256:stale",
          revision: Math.max(1, Number(current.revision) - 1),
          ...(selectedOptionId ? { selectedOptionId } : {}),
        });
      expect([409, 410], `stale decision -> HTTP ${staleDecision.status}`).toContain(staleDecision.status);
      const stillThere = (await m13ConfigurationRequests(client, sessionD.sessionId)).find((item) => item.id === requestD.id);
      expect(stillThere?.state).toBe("awaiting_confirmation");
      const fresh = await m13PreviewAndDecideConfiguration(client, sessionD.sessionId, String(requestD.id), "apply");
      expect(fresh.ok, `fresh decision -> HTTP ${fresh.status}: ${fresh.text.slice(0, 200)}`).toBe(true);
      capabilityGated(info, "autoApplyAt countdown presentation depends on Session auto-apply authorization and is not forced in this isolated run");
      await waitNoActiveRuns(client, sessionD.sessionId);
    } finally {
      stepsD.dispose();
    }
    await m13ApiOk(client, "PUT", "/api/settings", {
      enabledConnectorIds: globalBefore.overrides?.enabledConnectorIds ?? currentConnectors,
    }).catch(() => undefined);
    await m13PutWikiSettings(client, { token: null, url: wikiBefore.url ?? "" });
    await m13Api(client, "PUT", "/api/mcp/proxy-policies", { policies: {} }).catch(() => undefined);
  } finally {
    await approvals?.dispose();
    if (kase && customId) await m13DeleteCustomMcp(kase.client, customId).catch(() => undefined);
    for (const server of servers) await server.stop().catch(() => undefined);
    await kase?.dispose();
  }
});

test("E2E-M13-WIN-09 invalid configuration/source inputs are rejected without side effects and empty results differ from failures", {
  tag: m13WinTags("mock"),
}, async ({}, info) => {
  test.setTimeout(1_500_000);
  requireM13WindowsHost(info);
  const servers: Array<{ stop(): Promise<void> }> = [];
  let kase: M13StubCase | undefined;
  let customId = "";
  let approvals: ReturnType<typeof startM13PermissionAutoApproval> | undefined;
  try {
    kase = await startM13StubCase(info);
    const client = kase.client;
    const mcp = await startLoopbackMcpServer({ toolName: "lookup", mode: "ok" });
    servers.push(mcp);
    const custom = await prepareCustomMcp(client, mcp, { enabled: true, timeoutSeconds: 2 });
    customId = custom.serverId;
    const toolName = m13CustomMcpToolName(customId, custom.tool.id);
    const wikiBefore = await m13WikiSettings(client);
    const session = await createM13Session(client, { modelId: kase.profileId, title: `WIN09 ${randomUUID().slice(0, 6)}` });
    approvals = startM13PermissionAutoApproval(client, () => [session.sessionId]);

    // Preflight / proposal input boundaries.
    const noContent = await m13Api(client, "POST", `/api/sessions/${encodeURIComponent(session.sessionId)}/configuration/preflight`, {});
    expect(noContent.status).toBe(400);
    const missingSession = await m13Api(client, "POST", "/api/sessions/missing-session-id/configuration-requests", {
      capabilityId: "connector.enable", values: { connectorId: customId },
    });
    expect(missingSession.status).toBe(404);
    for (const body of [
      { capabilityId: "unknown.capability", values: {} },
      { capabilityId: "connector.enable", values: { connectorId: "" } },
      { capabilityId: "connector.enable", values: { connectorId: customId, extra: "field" } },
    ]) {
      const response = await m13Api(client, "POST", `/api/sessions/${encodeURIComponent(session.sessionId)}/configuration-requests`, body);
      expect([400, 409, 422], `invalid proposal ${JSON.stringify(body)} -> HTTP ${response.status}`).toContain(response.status);
    }

    // Active run rejects a configuration proposal.
    const holdSteps = startScriptedSteps(kase.stub, [{ delayMs: 15_000, text: "slow turn" }]);
    let holdingRun: JsonRecord | undefined;
    try {
      holdingRun = await startM13Run(client, session.sessionId, "Hold a running turn.");
      await waitUntil(async () => (await m13ApiOk<JsonRecord[]>(client, "GET", `/api/sessions/${encodeURIComponent(session.sessionId)}/runs`))
        .find((run) => run.id === holdingRun!.id)?.status, (status) => status === "running", 60_000, 1_000, "active run did not start");
      const activeReject = await m13Api(client, "POST", `/api/sessions/${encodeURIComponent(session.sessionId)}/configuration-requests`, {
        capabilityId: "connector.enable", values: { connectorId: customId },
      });
      expect(activeReject.status, "active run must reject configuration proposals with 409").toBe(409);
    } finally {
      if (holdingRun) {
        await m13Api(client, "POST", `/api/sessions/${encodeURIComponent(session.sessionId)}/runs/${encodeURIComponent(String(holdingRun.id))}/cancel`, {});
      }
      holdSteps.dispose();
    }
    await waitNoActiveRuns(client, session.sessionId);

    // Proposal decision input boundaries and successful recover after correction.
    const created = await m13Api(client, "POST", `/api/sessions/${encodeURIComponent(session.sessionId)}/configuration-requests`, {
      capabilityId: "connector.enable", values: { connectorId: customId },
    });
    expect(created.ok, `propose -> HTTP ${created.status}: ${created.text.slice(0, 200)}`).toBe(true);
    const requestId = String(created.body.id);
    const badDecision = await m13Api(client, "POST",
      `/api/sessions/${encodeURIComponent(session.sessionId)}/configuration-requests/${encodeURIComponent(requestId)}/decision`,
      { decision: "maybe", previewDigest: "sha256:bad", revision: 1 });
    expect([400, 409, 422]).toContain(badDecision.status);
    const decided = await m13PreviewAndDecideConfiguration(client, session.sessionId, requestId, "apply");
    expect(decided.ok, `corrected decision -> HTTP ${decided.status}: ${decided.text.slice(0, 200)}`).toBe(true);
    await waitForAppliedConfiguration(client, session.sessionId, requestId);
    const settings = await m13SessionSettings(client, session.sessionId);
    const enabled = (settings.effective?.enabledConnectorIds ?? settings.overrides?.enabledConnectorIds ?? []) as string[];
    expect(enabled).toContain(customId);

    // Archived/read-only Session rejects config writes.
    const readonlySession = await createM13Session(client, { modelId: kase.profileId, title: `WIN09 readonly ${randomUUID().slice(0, 6)}` });
    const archived = await m13Api(client, "POST", `/api/sessions/${encodeURIComponent(readonlySession.sessionId)}/archive`, {});
    expect(archived.ok, `archive -> HTTP ${archived.status}`).toBe(true);
    const readonlyProposal = await m13Api(client, "POST", `/api/sessions/${encodeURIComponent(readonlySession.sessionId)}/configuration-requests`, {
      capabilityId: "connector.enable", values: { connectorId: customId },
    });
    expect([400, 409, 423]).toContain(readonlyProposal.status);

    // LLM Wiki settings API boundaries and write-only token.
    const initialWiki = await m13WikiSettings(client);
    expect(Object.keys(initialWiki).sort()).toEqual(["hasToken", "url"]);
    const wikiToken = `m13-wiki-${randomUUID()}`;
    for (const url of ["ftp://127.0.0.1:8100", "http://user:pass@127.0.0.1:8100", "http://127.0.0.1:8100/path", `http://${"a".repeat(2_100)}`]) {
      const rejected = await m13PutWikiSettings(client, { url });
      expect(rejected.status, `invalid wiki URL ${url.slice(0, 40)} must be 400`).toBe(400);
    }
    const validWiki = await m13PutWikiSettings(client, { token: wikiToken, url: "http://127.0.0.1:8100" });
    expect(validWiki.ok).toBe(true);
    expect(validWiki.text).not.toContain(wikiToken);
    expect(validWiki.body).toEqual({ hasToken: true, url: "http://127.0.0.1:8100" });
    const clearedWiki = await m13PutWikiSettings(client, { token: null, url: "" });
    expect(clearedWiki.ok).toBe(true);
    expect(clearedWiki.body).toEqual({ hasToken: false, url: "" });
    // Omitting url is rejected by the settings contract and leaves the cleared state intact.
    const missingUrl = await m13PutWikiSettings(client, { token: null });
    expect(missingUrl.status).toBe(400);
    expect((await m13WikiSettings(client)).hasToken).toBe(false);
    await openSettingsPage(client, "MCP 服务器");
    const dialog = client.window.getByRole("dialog", { name: "设置", exact: true });
    await expect(dialog.getByRole("textbox", { name: /LLM Wiki URL/u })).toHaveCount(0);
    await expect(dialog.getByRole("textbox", { name: /LLM Wiki token/u })).toHaveCount(0);
    expect(await dialog.innerHTML()).not.toContain(wikiToken);
    await client.window.keyboard.press("Escape");

    // MCP empty result vs failure semantic distinction and recovery; approval does not imply retrieval success.
    const markers: string[] = [];
    for (const mode of ["empty", "timeout", "ok"] as const) {
      mcp.setMode(mode);
      const before = mcp.calls.length;
      const steps = startScriptedSteps(kase.stub, [
        { toolCalls: [{ arguments: { query: `m13 ${mode} probe` }, name: toolName }] },
        { text: `tool outcome observed: ${mode}` },
      ]);
      try {
        const run = await startM13Run(client, session.sessionId, `Call the source in ${mode} mode.`);
        const terminal = await waitForRunTerminal(client, session.sessionId, String(run.id), 240_000);
        expect(["completed", "failed"], `mode ${mode} run status`).toContain(String(terminal.status));
        const result = kase.stub.calls.slice(-4).flatMap((call) => call.toolResults)
          .filter((entry) => entry.name === toolName).at(-1)?.content ?? "";
        markers.push(result);
        if (mode === "ok") {
          expect(result, "successful lookup must contain the marker").toContain(mcp.marker);
        } else if (mode === "empty") {
          expect(result, "empty lookup must say no records").toMatch(/no matching|records.*\[\]|无结果|没有/u);
          expect(result).not.toMatch(/429|rate limit|timeout|timed out/u);
          const graph = await m13ApiOk<JsonRecord>(client, "GET", `/api/memory/subgraph?session_id=${encodeURIComponent(session.sessionId)}`);
          expect(JSON.stringify(graph)).not.toContain("M13 loopback record");
        } else {
          expect(result, `${mode} must be disclosed as a failure`).toMatch(/error|fail|unavailable|rate|429|timeout|timed out|invalid|超时|失败/u);
        }
        if (mode === "http429") expect(mcp.calls.length - before).toBeLessThanOrEqual(2);
        if (mode === "timeout") expect(mcp.calls.length - before).toBe(1);
      } finally {
        steps.dispose();
      }
    }
    expect(new Set(markers.slice(0, 3)).size, "empty and timed-out outcomes must be distinguishable from success").toBeGreaterThan(1);
    // 429 is exercised last: it sets a shared source cooldown that would otherwise mask later probes.
    mcp.setMode("http429");
    const before429 = mcp.calls.length;
    const limitedSteps = startScriptedSteps(kase.stub, [
      { toolCalls: [{ arguments: { query: "m13 http429 probe" }, name: toolName }] },
      { text: "tool outcome observed: http429" },
    ]);
    try {
      const run = await startM13Run(client, session.sessionId, "Call the source in http429 mode.");
      const terminal = await waitForRunTerminal(client, session.sessionId, String(run.id), 240_000);
      expect(["completed", "failed"], "mode http429 run status").toContain(String(terminal.status));
      const result = kase.stub.calls.slice(-4).flatMap((call) => call.toolResults)
        .filter((entry) => entry.name === toolName).at(-1)?.content ?? "";
      expect(result, "http429 must be disclosed as a failure").toMatch(/error|fail|unavailable|rate|429|limit|冷却|限流|失败/u);
      expect(mcp.calls.length - before429, "429 attempts must be bounded").toBeLessThanOrEqual(2);
    } finally {
      limitedSteps.dispose();
    }
    const artifacts = await m13Artifacts(client, session.sessionId);
    expect(artifacts.length, "failed/empty tool runs must not create fabricated report artifacts").toBe(0);
    await m13PutWikiSettings(client, { token: null, url: wikiBefore.url ?? "" }).catch(() => undefined);
  } finally {
    await approvals?.dispose();
    if (kase && customId) await m13DeleteCustomMcp(kase.client, customId).catch(() => undefined);
    for (const server of servers) await server.stop().catch(() => undefined);
    await kase?.dispose();
  }
});

test("E2E-M13-WIN-10 concurrent config decisions, Stop, cross-session ownership, shared 429 cooldown and duplicate queries behave deterministically", {
  tag: m13WinTags("mock"),
}, async ({}, info) => {
  test.setTimeout(1_500_000);
  requireM13WindowsHost(info);
  const servers: Array<{ stop(): Promise<void> }> = [];
  let kase: M13StubCase | undefined;
  let customId = "";
  let approvals: ReturnType<typeof startM13PermissionAutoApproval> | undefined;
  const concurrent = { query: "", toolName: "" };
  try {
    kase = await startM13StubCase(info, {
      stub: {
        selectStep: (context) => {
          if (concurrent.toolName && context.offeredTools.includes(concurrent.toolName)) {
            const already = context.toolResults.some((result) => result.name === concurrent.toolName);
            if (!already) return { toolCalls: [{ arguments: { query: concurrent.query }, name: concurrent.toolName }] };
          }
          return { text: "concurrent run complete" };
        },
      },
    });
    const client = kase.client;
    const mcp = await startLoopbackMcpServer({ toolName: "lookup" });
    servers.push(mcp);
    const custom = await prepareCustomMcp(client, mcp, { enabled: true });
    customId = custom.serverId;
    const toolName = m13CustomMcpToolName(customId, custom.tool.id);
    concurrent.toolName = toolName;
    const sessionA = await createM13Session(client, { modelId: kase.profileId, title: `WIN10 A ${randomUUID().slice(0, 6)}` });
    const sessionB = await createM13Session(client, { modelId: kase.profileId, title: `WIN10 B ${randomUUID().slice(0, 6)}` });
    approvals = startM13PermissionAutoApproval(client, () => [sessionA.sessionId, sessionB.sessionId]);

    // Idempotent replay of the same decision key applies exactly once; conflicting decision is refused.
    const stepsA = startScriptedSteps(kase.stub, [
      { toolCalls: [{ arguments: { action: "propose", capabilityId: "connector.enable", values: { connectorId: customId } }, name: "configuration" }] },
    ]);
    try {
      await startM13Run(client, sessionA.sessionId, "Propose the connector for a double decision.");
      const request = await m13WaitConfigurationRequest(client, sessionA.sessionId, (item) => item.capabilityId === "connector.enable");
      const base = `/api/sessions/${encodeURIComponent(sessionA.sessionId)}/configuration-requests/${encodeURIComponent(String(request.id))}`;
      const current = await m13ApiOk<JsonRecord>(client, "GET", base);
      const values = Object.fromEntries((Array.isArray(current.fields) ? current.fields as JsonRecord[] : [])
        .filter((field) => field.kind !== "credential" && field.value !== undefined)
        .map((field) => [String(field.id), field.value]));
      let selectedOptionId: string | undefined;
      let preview = current;
      if (current.protocolVersion === 3) {
        const option = (Array.isArray(current.options) ? current.options as JsonRecord[] : [])
          .find((entry) => entry.available !== false && entry.kind === "persisted_apply");
        selectedOptionId = typeof option?.id === "string" ? option.id : undefined;
      }
      if (!(preview.previewDigest && current.state === "awaiting_confirmation" && current.selectedOptionId === selectedOptionId)) {
        const previewed = await m13Api<JsonRecord>(client, "POST", `${base}/preview`, {
          expectedRevision: current.revision, values, ...(selectedOptionId ? { selectedOptionId } : {}),
        });
        if (previewed.ok) preview = previewed.body;
      }
      const decisionBody: JsonRecord = {
        decision: "apply",
        previewDigest: preview.previewDigest,
        revision: preview.revision,
        ...(selectedOptionId ? { selectedOptionId } : {}),
      };
      const idemKey = randomUUID();
      const [first, second] = await Promise.all([
        m13Api(client, "POST", `${base}/decision`, decisionBody, { headers: { "Idempotency-Key": idemKey } }),
        m13Api(client, "POST", `${base}/decision`, decisionBody, { headers: { "Idempotency-Key": idemKey } }),
      ]);
      expect([200, 202], `same-key decision replays -> HTTP ${first.status}/${second.status}`).toContain(first.status);
      expect([200, 202, 409], `same-key decision replay -> HTTP ${first.status}/${second.status}`).toContain(second.status);
      await waitForAppliedConfiguration(client, sessionA.sessionId, String(request.id));
      const conflicting = await m13Api(client, "POST", `${base}/decision`, { ...decisionBody, decision: "dismiss" });
      expect([400, 409, 410], `opposite decision after settlement -> HTTP ${conflicting.status}`).toContain(conflicting.status);
      const effective = await m13SessionSettings(client, sessionA.sessionId);
      expect(((effective.effective?.enabledConnectorIds ?? effective.overrides?.enabledConnectorIds ?? []) as string[])).toContain(customId);
    } finally {
      stepsA.dispose();
    }
    await waitNoActiveRuns(client, sessionA.sessionId);

    // Cross-session card ownership: B cannot decide A's request.
    const sessionC = await createM13Session(client, { modelId: kase.profileId, title: `WIN10 C ${randomUUID().slice(0, 6)}` });
    const stepsC = startScriptedSteps(kase.stub, [
      { toolCalls: [{ arguments: { action: "propose", capabilityId: "connector.enable", values: { connectorId: customId } }, name: "configuration" }] },
    ]);
    let requestCId = "";
    try {
      const runC = await startM13Run(client, sessionC.sessionId, "Propose and wait in another session.");
      const requestC = await m13WaitConfigurationRequest(client, sessionC.sessionId, (item) => item.capabilityId === "connector.enable");
      requestCId = String(requestC.id);
      const wrongSessionDecision = await m13Api(client, "POST",
        `/api/sessions/${encodeURIComponent(sessionB.sessionId)}/configuration-requests/${encodeURIComponent(requestCId)}/decision`,
        { decision: "apply" });
      expect([404, 409], "another Session must not decide this configuration request").toContain(wrongSessionDecision.status);
      const stillAwaiting = (await m13ConfigurationRequests(client, sessionC.sessionId)).find((item) => item.id === requestCId);
      expect(stillAwaiting?.state).toBe("awaiting_confirmation");
      // Stop cancels the wait; a late decision is refused and nothing is enabled in C.
      await m13Api(client, "POST", `/api/sessions/${encodeURIComponent(sessionC.sessionId)}/runs/${encodeURIComponent(String(runC.id))}/cancel`, {});
      await waitUntil(async () => (await m13ConfigurationRequests(client, sessionC.sessionId)).find((item) => item.id === requestCId)?.state,
        (state) => ["cancelled", "expired", "stale"].includes(String(state)), 90_000, 1_000, "cancelled config request");
      const late = await m13Api(client, "POST",
        `/api/sessions/${encodeURIComponent(sessionC.sessionId)}/configuration-requests/${encodeURIComponent(requestCId)}/decision`,
        { decision: "apply" });
      expect([400, 409, 410]).toContain(late.status);
      const settingsC = await m13SessionSettings(client, sessionC.sessionId);
      expect(((settingsC.effective?.enabledConnectorIds ?? settingsC.overrides?.enabledConnectorIds ?? []) as string[])).not.toContain(customId);
    } finally {
      stepsC.dispose();
    }
    await waitNoActiveRuns(client, sessionC.sessionId);

    // Enable the connector directly on two sessions for shared 429 cooldown and duplicate-query checks.
    await m13PutSessionSettings(client, sessionA.sessionId, { enabledConnectorIds: ["web", customId] });
    await m13PutSessionSettings(client, sessionB.sessionId, { enabledConnectorIds: ["web", customId] });
    const callsPerRun = async (mode: "http429" | "ok", query: string): Promise<{ calls: number; results: string[] }> => {
      selectStateQuery(query);
      mcp.setMode(mode);
      const before = mcp.calls.length;
      const callIndex = kase!.stub.calls.length;
      const startCallA = startM13Run(client, sessionA.sessionId, `A ${query}`);
      const startCallB = startM13Run(client, sessionB.sessionId, `B ${query}`);
      const [runA, runB] = await Promise.all([startCallA, startCallB]);
      await Promise.all([
        waitForRunTerminal(client, sessionA.sessionId, String(runA.id), 240_000),
        waitForRunTerminal(client, sessionB.sessionId, String(runB.id), 240_000),
      ]);
      const results = kase!.stub.calls.slice(callIndex).flatMap((call) => call.toolResults)
        .map((entry) => entry.content);
      return { calls: mcp.calls.length - before, results };
    };
    const selectStateQuery = (query: string) => { concurrent.query = query; };
    // Custom MCP servers are arbitrary and intentionally have no cache or automatic retry
    // (custom-adapter.ts: cache.enabled=false, idempotent=false). Two concurrent Sessions
    // therefore execute exactly one call each, with no extra/lost side effects.
    const duplicate = await callsPerRun("ok", `same-query-${randomUUID()}`);
    expect(duplicate.calls, "each concurrent Session must execute its custom MCP call exactly once").toBe(2);
    // 429 cooldown: bounded attempts, explicit feedback, and recovery after the shared cooldown clears.
    const limited = await callsPerRun("http429", `rate-limit-${randomUUID()}`);
    expect(limited.calls, "429 must produce bounded attempts").toBeLessThanOrEqual(2);
    const feedback = limited.results.join("\n");
    expect(feedback).toMatch(/429|rate|limit|冷却|限流|失败|error|unavailable/iu);
    const retryMatch = /"retryAfterMs"\s*:\s*(\d+)/u.exec(feedback);
    const cooldownWait = Math.min(75_000, Number(retryMatch?.[1] ?? 60_000) + 1_500);
    await new Promise((resolve) => setTimeout(resolve, cooldownWait));
    const recovered = await callsPerRun("ok", `recovered-${randomUUID()}`);
    expect(recovered.calls).toBeGreaterThanOrEqual(1);
    expect(recovered.results.join("\n")).toContain(mcp.marker);
    // Rapid source switch writes converge without duplicate servers.
    await Promise.all([
      m13Api(client, "PUT", "/api/settings", { enabledConnectorIds: ["web", customId] }),
      m13Api(client, "PUT", "/api/settings", { enabledConnectorIds: ["web"] }),
    ]);
    const finalGlobal = await m13ApiOk<JsonRecord>(client, "GET", "/api/settings");
    expect(finalGlobal.effective?.enabledConnectorIds ?? finalGlobal.overrides?.enabledConnectorIds).toBeTruthy();
    const listed = await m13McpServers(client);
    expect(listed.filter((entry) => entry.id === customId)).toHaveLength(1);
    capabilityGated(info, "429 cooldown parameters are recorded from the observed call count rather than hard-coded product constants");
    void toolName;
  } finally {
    await approvals?.dispose();
    if (kase && customId) await m13DeleteCustomMcp(kase.client, customId).catch(() => undefined);
    for (const server of servers) await server.stop().catch(() => undefined);
    await kase?.dispose();
  }
});

test("E2E-M13-WIN-11 source faults (503/429/406/timeout/empty) and decision failures disclose and recover without dirty state", {
  tag: m13WinTags("mock"),
}, async ({}, info) => {
  test.setTimeout(1_500_000);
  requireM13WindowsHost(info);
  const servers: Array<{ stop(): Promise<void> }> = [];
  let kase: M13StubCase | undefined;
  let customId = "";
  let approvals: ReturnType<typeof startM13PermissionAutoApproval> | undefined;
  try {
    kase = await startM13StubCase(info);
    const client = kase.client;
    const mcp = await startLoopbackMcpServer({ toolName: "lookup", mode: "ok" });
    const wiki = await startLoopbackLlmWikiServer();
    servers.push(mcp, wiki);
    const custom = await prepareCustomMcp(client, mcp, { enabled: true, timeoutSeconds: 2 });
    customId = custom.serverId;
    const toolName = m13CustomMcpToolName(customId, custom.tool.id);
    const session = await createM13Session(client, { enabledConnectorIds: ["web", customId], modelId: kase.profileId, title: `WIN11 ${randomUUID().slice(0, 6)}` });
    approvals = startM13PermissionAutoApproval(client, () => [session.sessionId]);

    // Source faults: explicit failure disclosure, bounded calls, no fabricated citations, recovery marker.
    const outcomes: Record<string, string> = {};
    for (const mode of ["http503", "http406", "timeout", "empty", "ok"] as const) {
      mcp.setMode(mode);
      const before = mcp.calls.length;
      const steps = startScriptedSteps(kase.stub, [
        { toolCalls: [{ arguments: { query: `fault ${mode}` }, name: toolName }] },
        { text: `fault run ${mode}` },
      ]);
      try {
        const run = await startM13Run(client, session.sessionId, `Try the source while it returns ${mode}.`);
        const terminal = await waitForRunTerminal(client, session.sessionId, String(run.id), 240_000);
        expect(["completed", "failed"]).toContain(String(terminal.status));
        const result = kase.stub.calls.slice(-4).flatMap((call) => call.toolResults)
          .filter((entry) => entry.name === toolName).at(-1)?.content ?? "";
        outcomes[mode] = result;
        if (mode === "ok") expect(result).toContain(mcp.marker);
        if (["http503", "http429", "http406", "timeout"].includes(mode)) {
          expect(result, `${mode} must be disclosed`).toMatch(/error|fail|unavailable|503|429|406|timeout|timed out|失败|超时/u);
          expect(mcp.calls.length - before, `${mode} retries must be bounded`).toBeLessThanOrEqual(2);
        }
        if (mode === "empty") {
          expect(result).not.toContain(mcp.marker);
          expect(result).toMatch(/no matching|无结果|records/u);
        }
      } finally {
        steps.dispose();
      }
    }
    expect(mcp.calls.length).toBeGreaterThan(0);
    expect(outcomes.empty).not.toBe(outcomes.ok);
    // 429 sets a shared broker cooldown; assert its disclosure, wait it out, then recover.
    mcp.setMode("http429");
    const before429 = mcp.calls.length;
    const limitedSteps = startScriptedSteps(kase.stub, [
      { toolCalls: [{ arguments: { query: "fault http429" }, name: toolName }] },
      { text: "fault run http429" },
    ]);
    try {
      const run = await startM13Run(client, session.sessionId, "Try the source while it returns http429.");
      const terminal = await waitForRunTerminal(client, session.sessionId, String(run.id), 240_000);
      expect(["completed", "failed"]).toContain(String(terminal.status));
      const result = kase.stub.calls.slice(-4).flatMap((call) => call.toolResults)
        .filter((entry) => entry.name === toolName).at(-1)?.content ?? "";
      outcomes.http429 = result;
      expect(result, "http429 must be disclosed").toMatch(/error|fail|unavailable|429|rate|limit|冷|失败/u);
      expect(mcp.calls.length - before429, "429 retries must be bounded").toBeLessThanOrEqual(2);
      const retryMatch = /"retryAfterMs"\s*:\s*(\d+)/u.exec(result);
      const cooldownWait = Math.min(75_000, Number(retryMatch?.[1] ?? 60_000) + 1_500);
      await new Promise((resolve) => setTimeout(resolve, cooldownWait));
    } finally {
      limitedSteps.dispose();
    }
    mcp.setMode("ok");
    const recoveredSteps = startScriptedSteps(kase.stub, [
      { toolCalls: [{ arguments: { query: "recovered after 429" }, name: toolName }] },
      { text: "recovered after 429" },
    ]);
    try {
      const run = await startM13Run(client, session.sessionId, "Recover after the 429 cooldown.");
      const terminal = await waitForRunTerminal(client, session.sessionId, String(run.id), 240_000);
      expect(terminal.status, `recovery after 429 failed: ${String(terminal.error ?? "")}`).toBe("completed");
      const result = kase.stub.calls.slice(-4).flatMap((call) => call.toolResults)
        .filter((entry) => entry.name === toolName).at(-1)?.content ?? "";
      expect(result, "the source must recover after the shared cooldown").toContain(mcp.marker);
    } finally {
      recoveredSteps.dispose();
    }
    const artifacts = await m13Artifacts(client, session.sessionId);
    expect(artifacts.filter((item) => String(item.logicalName ?? item.name).includes("report"))).toHaveLength(0);

    // LLM Wiki stop -> waiting, start -> connected, stop -> not ready again.
    await m13ApiOk(client, "PUT", "/api/mcp/proxy-policies", { policies: { "llm-wiki": "proxy:environment" } });
    const wikiToken = `m13-wiki-${randomUUID()}`;
    await m13PutWikiSettings(client, { token: wikiToken, url: wiki.origin });
    await waitForWikiStatus(client, (status) => status === "ready", "wiki ready", 60_000);
    wiki.setMode("unreachable");
    expect((await m13PutWikiSettings(client, { token: wikiToken, url: wiki.origin })).ok).toBe(true);
    await waitForWikiStatus(client, (status) => status !== "ready", "wiki waiting after stop", 60_000);
    wiki.setMode("ok");
    expect((await m13PutWikiSettings(client, { token: wikiToken, url: wiki.origin })).ok).toBe(true);
    await waitForWikiStatus(client, (status) => status === "ready", "wiki connected after restart", 60_000);
    wiki.setMode("unreachable");
    expect((await m13PutWikiSettings(client, { token: wikiToken, url: wiki.origin })).ok).toBe(true);
    await waitForWikiStatus(client, (status) => status !== "ready", "wiki unavailable again", 60_000);
    await m13PutWikiSettings(client, { token: null, url: "" });

    // Decision failure: stale decision does not drop the request; reload keeps the card usable; corrected decision applies.
    const title = `WIN11 config ${randomUUID().slice(0, 6)}`;
    const configSession = await createM13Session(client, { modelId: kase.profileId, title });
    const steps = startScriptedSteps(kase.stub, [
      { toolCalls: [{ arguments: { action: "propose", capabilityId: "connector.enable", values: { connectorId: customId } }, name: "configuration" }] },
    ]);
    try {
      const run = await startM13Run(client, configSession.sessionId, "Propose the connector so a failed decision can be retried.");
      const request = await m13WaitConfigurationRequest(client, configSession.sessionId, (item) => item.capabilityId === "connector.enable");
      const base = `/api/sessions/${encodeURIComponent(configSession.sessionId)}/configuration-requests/${encodeURIComponent(String(request.id))}`;
      const staleOption = (Array.isArray(request.options) ? request.options as JsonRecord[] : [])
        .find((entry) => entry.available !== false && entry.kind === "persisted_apply");
      const stale = await m13Api(client, "POST", `${base}/decision`, {
        decision: "apply", previewDigest: "sha256:stale",
        revision: Math.max(1, Number(request.revision) - 1),
        ...(typeof staleOption?.id === "string" ? { selectedOptionId: staleOption.id } : {}),
      });
      expect([400, 409, 410], `stale decision -> HTTP ${stale.status}`).toContain(stale.status);
      expect(stale.text).not.toContain(customId);
      await client.window.reload({ waitUntil: "domcontentloaded" });
      const items = await m13ConfigurationRequests(client, configSession.sessionId);
      expect(items.find((item) => item.id === request.id)?.state).toBe("awaiting_confirmation");
      await openSessionInUi(client, title);
      await expect(client.window.locator(`#configuration-request-${request.id}`)).toBeVisible({ timeout: 30_000 });
      const recovered = await m13PreviewAndDecideConfiguration(client, configSession.sessionId, String(request.id), "apply");
      expect(recovered.ok, `recovered decision -> HTTP ${recovered.status}: ${recovered.text.slice(0, 200)}`).toBe(true);
      await waitForAppliedConfiguration(client, configSession.sessionId, String(request.id));
      await waitNoActiveRuns(client, configSession.sessionId);
    } finally {
      steps.dispose();
    }
    capabilityGated(info, "query-limit and API-level fault injection at the decision path require product-side fault hooks not present in the installer");
  } finally {
    await approvals?.dispose();
    if (kase && customId) await m13DeleteCustomMcp(kase.client, customId).catch(() => undefined);
    for (const server of servers) await server.stop().catch(() => undefined);
    await kase?.dispose();
  }
});

test("E2E-M13-WIN-12 connector approval is not execution authorization, sessions/projects stay isolated, built-ins are read-only and credentials never leak", {
  tag: m13WinTags("mock"),
}, async ({}, info) => {
  test.setTimeout(1_500_000);
  requireM13WindowsHost(info);
  const servers: Array<{ stop(): Promise<void> }> = [];
  let kase: M13StubCase | undefined;
  let customId = "";
  let approvals: ReturnType<typeof startM13PermissionAutoApproval> | undefined;
  try {
    kase = await startM13StubCase(info);
    const client = kase.client;
    const mcp = await startLoopbackMcpServer({ toolName: "lookup", mode: "ok" });
    const wiki = await startLoopbackLlmWikiServer();
    servers.push(mcp, wiki);
    const headerSecret = `m13-header-${randomUUID()}`;
    const custom = await prepareCustomMcp(client, mcp, {
      enabled: true,
      headers: { Authorization: `Bearer ${headerSecret}` },
    });
    customId = custom.serverId;
    const toolName = m13CustomMcpToolName(customId, custom.tool.id);
    const wikiToken = `m13-wiki-${randomUUID()}`;
    await m13PutWikiSettings(client, { token: wikiToken, url: wiki.origin });

    // Session A enables the connector; session B does not.
    const sessionA = await createM13Session(client, { enabledConnectorIds: ["web", customId], modelId: kase.profileId, title: `WIN12 A ${randomUUID().slice(0, 6)}` });
    const sessionB = await createM13Session(client, { enabledConnectorIds: ["web"], modelId: kase.profileId, title: `WIN12 B ${randomUUID().slice(0, 6)}` });
    await m13ApiOk(client, "PATCH", `/api/sessions/${encodeURIComponent(sessionA.sessionId)}`, { approvalMode: "ask_for_dangerous" });

    // A model call must raise a separate tool permission card; denying calls the tool zero times.
    const denySteps = startScriptedSteps(kase.stub, [
      { toolCalls: [{ arguments: { query: "denied call" }, name: toolName }] },
      { text: "permission denied outcome" },
    ]);
    try {
      const run = await startM13Run(client, sessionA.sessionId, "Call the source and wait for approval.");
      const permission = await m13WaitPendingPermission(client, sessionA.sessionId,
        (item) => JSON.stringify(item).includes(customId) || JSON.stringify(item).includes(custom.tool.name), "MCP tool permission", 180_000);
      const beforeDeny = mcp.calls.length;
      const denied = await m13Api(client, "POST", `/api/permission-requests/${encodeURIComponent(String(permission.id))}/decision`, { decision: "deny" });
      expect(denied.ok, `deny tool permission -> HTTP ${denied.status}`).toBe(true);
      await waitUntil(async () => (await m13ApiOk<JsonRecord[]>(client, "GET", `/api/sessions/${encodeURIComponent(sessionA.sessionId)}/runs`))
        .find((entry) => entry.id === run.id)?.status, (status) => status === "completed" || status === "failed", 180_000, 1_000, "denied run terminal");
      expect(mcp.calls.length, "a denied tool permission must not call the MCP source").toBe(beforeDeny);
      const settled = (await m13PermissionRequests(client, sessionA.sessionId)).find((item) => item.id === permission.id);
      expect(settled?.state).toBe("denied");
    } finally {
      denySteps.dispose();
    }

    // B does not see the tool; attempting it leaves A's invocations untouched.
    const beforeB = mcp.calls.length;
    const beforeBCalls = kase.stub.calls.length;
    const stepsB = startScriptedSteps(kase.stub, [
      { fallbackText: "source is not available in this session", toolCalls: [{ arguments: { query: "B attempt" }, name: toolName }] },
    ]);
    try {
      const runB = await startM13Run(client, sessionB.sessionId, "Try to use the source.");
      await waitForRunTerminal(client, sessionB.sessionId, String(runB.id), 180_000);
      expect(mcp.calls.length, "Session B must not execute a source enabled only in Session A").toBe(beforeB);
      const offered = kase.stub.calls.slice(beforeBCalls).flatMap((call) => call.offeredTools);
      expect(offered.some((name) => name.includes(customId))).toBe(false);
    } finally {
      stepsB.dispose();
    }

    // Built-in sources cannot be modified through the custom server API; permission requests stay session scoped.
    const builtinWrite = await m13Api(client, "PUT", "/api/mcp/servers/pubmed", { enabled: true });
    expect([400, 404]).toContain(builtinWrite.status);
    const builtinDelete = await m13Api(client, "DELETE", "/api/mcp/servers/pubmed");
    expect([400, 404]).toContain(builtinDelete.status);
    const builtinSource = (await m13McpSources(client)).find((entry) => entry.manifest?.id === "pubmed");
    expect(builtinSource?.manifest?.enabledByDefault).toBe(false);

    // Provider error text must not expose the configured header credential.
    mcp.setMode("credential-error");
    const errorSteps = startScriptedSteps(kase.stub, [
      { toolCalls: [{ arguments: { query: "credential error" }, name: toolName }] },
      { text: "credential error observed" },
    ]);
    try {
      const run = await startM13Run(client, sessionA.sessionId, "Call the source when the provider rejects credentials.");
      const permission = await m13WaitPendingPermission(client, sessionA.sessionId,
        (item) => JSON.stringify(item).includes(customId) || JSON.stringify(item).includes(custom.tool.name), "MCP tool permission for error", 180_000);
      await m13ApiOk(client, "POST", `/api/permission-requests/${encodeURIComponent(String(permission.id))}/decision`, { decision: "allow_once" });
      const terminal = await waitForRunTerminal(client, sessionA.sessionId, String(run.id), 180_000);
      expect(["completed", "failed"]).toContain(String(terminal.status));
      const toolText = kase.stub.calls.flatMap((call) => call.toolResults).map((result) => result.content).join("\n");
      expect(toolText).not.toContain(headerSecret);
      const sessionDetail = JSON.stringify(await m13GetSession(client, sessionA.sessionId));
      expect(sessionDetail).not.toContain(headerSecret);
      expect(sessionDetail).not.toContain(wikiToken);
    } finally {
      errorSteps.dispose();
    }
    mcp.setMode("ok");

    // LLM Wiki token and MCP header secret are write-only/absent from API and UI.
    expect(JSON.stringify(await m13WikiSettings(client))).not.toContain(wikiToken);
    await openSettingsPage(client, "MCP 服务器");
    const dialog = client.window.getByRole("dialog", { name: "设置", exact: true });
    expect(await dialog.innerHTML()).not.toContain(wikiToken);
    expect(await dialog.innerHTML()).not.toContain(headerSecret);
    await client.window.keyboard.press("Escape");
    await m13ApiOk(client, "PUT", "/api/sessions/" + encodeURIComponent(sessionB.sessionId) + "/settings", { enabledConnectorIds: ["web"] });
    await m13PutWikiSettings(client, { token: null, url: "" });
  } finally {
    await approvals?.dispose();
    if (kase && customId) await m13DeleteCustomMcp(kase.client, customId).catch(() => undefined);
    for (const server of servers) await server.stop().catch(() => undefined);
    await kase?.dispose();
  }
});

test("E2E-M13-WIN-13 connector selection, configuration receipt, invocations and failure cache stay consistent across a Chinese/space restart", {
  tag: m13WinTags("mock"),
}, async ({}, info) => {
  test.setTimeout(1_800_000);
  requireM13WindowsHost(info);
  const servers: Array<{ stop(): Promise<void> }> = [];
  let kase: M13StubCase | undefined;
  let customId = "";
  let approvals: ReturnType<typeof startM13PermissionAutoApproval> | undefined;
  try {
    const workRoot = createM13UnicodeWorkRoot("m13 源 数据 路径-");
    kase = await startM13StubCase(info, { memoryHealthy: true, workRoot });
    let client = kase.client;
    const mcp = await startLoopbackMcpServer({ toolName: "lookup", mode: "ok" });
    servers.push(mcp);
    const custom = await prepareCustomMcp(client, mcp, { enabled: true });
    customId = custom.serverId;
    const toolName = m13CustomMcpToolName(customId, custom.tool.id);
    const title = `WIN13 ${randomUUID().slice(0, 6)}`;
    const session = await createM13Session(client, { modelId: kase.profileId, title });
    const marker = mcp.marker;
    const reportName = "connector-report.md";
    const steps = startScriptedSteps(kase.stub, [
      { toolCalls: [{ arguments: { action: "propose", capabilityId: "connector.enable", values: { connectorId: customId } }, name: "configuration" }] },
      { toolCalls: [{ arguments: { input: { query: marker }, sourceId: customId, toolId: custom.tool.id }, name: "mcp_recovered_call" }] },
      { toolCalls: [{ arguments: { content: `# Connector report\n\nMarker ${marker} retrieved through the configured connector.\n`, path: reportName }, name: "write_file" }] },
      { toolCalls: [{ arguments: { path: reportName }, name: "declare_artifact" }] },
      { text: `连接器报告完成：${marker}` },
    ]);
    try {
      await startM13Run(client, session.sessionId, "启用连接器并生成报告。");
      const request = await m13WaitConfigurationRequest(client, session.sessionId, (item) => item.capabilityId === "connector.enable");
      const applied = await m13PreviewAndDecideConfiguration(client, session.sessionId, String(request.id), "apply");
      expect(applied.ok, `apply -> HTTP ${applied.status}: ${applied.text.slice(0, 200)}`).toBe(true);
      const permission = await m13WaitPendingPermission(client, session.sessionId,
        (item) => JSON.stringify(item).includes(customId) || JSON.stringify(item).includes(custom.tool.name), "MCP tool permission", 240_000);
      await m13ApiOk(client, "POST", `/api/permission-requests/${encodeURIComponent(String(permission.id))}/decision`, { decision: "allow_once" });
      approvals = startM13PermissionAutoApproval(client, () => [session.sessionId]);
      await m13WaitAssistantText(client, session.sessionId, (text) => text.includes(marker), 300_000, "connector report answer");
      await waitNoActiveRuns(client, session.sessionId);
      const reportBefore = await waitForReportArtifact(client, session.sessionId, reportName, 120_000);
      expect(mcp.calls.length).toBeGreaterThanOrEqual(1);
      const invocationsBefore = await m13McpInvocations(client, session.sessionId);
      expect(invocationsBefore.length).toBeGreaterThanOrEqual(1);
      const settingsBefore = await m13SessionSettings(client, session.sessionId);
      const enabledBefore = (settingsBefore.effective?.enabledConnectorIds ?? settingsBefore.overrides?.enabledConnectorIds ?? []) as string[];
      expect(enabledBefore).toContain(customId);
      const receiptsBefore = await m13ConfigurationRequests(client, session.sessionId);

      // Failure must not poison the source or cache; recovery returns the marker.
      mcp.setMode("http503");
      const failedRunSteps = startScriptedSteps(kase.stub, [
        { toolCalls: [{ arguments: { query: `failure-${marker}` }, name: toolName }] },
        { text: "failure disclosed" },
      ]);
      try {
        const failedRun = await startM13Run(client, session.sessionId, "Trigger a temporary source failure.");
        await waitForRunTerminal(client, session.sessionId, String(failedRun.id), 240_000);
      } finally {
        failedRunSteps.dispose();
      }
      mcp.setMode("ok");
      const recoverRunSteps = startScriptedSteps(kase.stub, [
        { toolCalls: [{ arguments: { query: marker }, name: toolName }] },
        { text: `恢复调用：${marker}` },
      ]);
      try {
        const recoveredRun = await startM13Run(client, session.sessionId, "Recover after the source failure.");
        const terminal = await waitForRunTerminal(client, session.sessionId, String(recoveredRun.id), 240_000);
        expect(terminal.status, `recovery run failed: ${String(terminal.error ?? "")}`).toBe("completed");
        const result = kase.stub.calls.slice(-4).flatMap((call) => call.toolResults)
          .filter((entry) => entry.name === toolName).at(-1)?.content ?? "";
        expect(result, "the source must recover and return the marker").toContain(marker);
      } finally {
        recoverRunSteps.dispose();
      }
      await waitNoActiveRuns(client, session.sessionId);

      // Restart with the same Chinese/space path and reconcile settings, receipts, report, invocations and health.
      client = await kase.restart({ info, memoryHealthy: true });
      const settingsAfter = await m13SessionSettings(client, session.sessionId);
      const enabledAfter = (settingsAfter.effective?.enabledConnectorIds ?? settingsAfter.overrides?.enabledConnectorIds ?? []) as string[];
      expect(enabledAfter).toContain(customId);
      const receiptsAfter = await m13ConfigurationRequests(client, session.sessionId);
      const receiptBefore = receiptsBefore.find((item) => item.id === request.id);
      const receiptAfter = receiptsAfter.find((item) => item.id === request.id);
      expect(receiptAfter?.state).toBe(receiptBefore?.state);
      expect(receiptAfter?.state).toBe("applied");
      const reportAfter = await waitForReportArtifact(client, session.sessionId, reportName, 120_000);
      expect(reportAfter.artifact.id).toBe(reportBefore.artifact.id);
      const versions = await m13ArtifactVersions(client, session.sessionId, String(reportAfter.artifact.id));
      expect(versions.some((version) => version.id === reportBefore.version.id)).toBe(true);
      await openSessionInUi(client, title);
      await expect(client.window.locator("main[data-session-id]")).toContainText(marker, { timeout: 30_000 });
      const graph = await m13McpInvocations(client, session.sessionId);
      expect(graph.length).toBeGreaterThanOrEqual(invocationsBefore.length);
      expect(JSON.stringify(graph)).toContain(customId);

      // A new configuration request works both before and after the restart boundary.
      const title2 = `WIN13 second ${randomUUID().slice(0, 6)}`;
      const session2 = await createM13Session(client, { modelId: kase.profileId, title: title2 });
      const steps2 = startScriptedSteps(kase.stub, [
        { toolCalls: [{ arguments: { action: "propose", capabilityId: "connector.enable", values: { connectorId: customId } }, name: "configuration" }] },
      ]);
      try {
        await startM13Run(client, session2.sessionId, "Propose the connector after restart.");
        const request2 = await m13WaitConfigurationRequest(client, session2.sessionId, (item) => item.capabilityId === "connector.enable");
        const applied2 = await m13PreviewAndDecideConfiguration(client, session2.sessionId, String(request2.id), "apply");
        expect(applied2.ok, `post-restart apply -> HTTP ${applied2.status}: ${applied2.text.slice(0, 200)}`).toBe(true);
        await waitForAppliedConfiguration(client, session2.sessionId, String(request2.id));
        await waitNoActiveRuns(client, session2.sessionId);
      } finally {
        steps2.dispose();
      }
      await m13AssertNoSecretLeak(client, kase.dataDir, []);
    } finally {
      steps.dispose();
    }
    await kase.closeVerified();
    await waitForM13PortsFree(kase.portEpoch, "after WIN-13", 20_000);
  } finally {
    await approvals?.dispose();
    if (kase && customId) await m13DeleteCustomMcp(kase.client, customId).catch(() => undefined);
    for (const server of servers) await server.stop().catch(() => undefined);
    await kase?.dispose();
  }
});
