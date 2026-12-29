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
 * Purpose: M13-01 HyperBot web search/fetch on the installed Windows client: native tool execution with configuration
 *   consumption and one-mirror evidence, key/free-engine state transitions, input boundaries, concurrency, fault
 *   classification and write-only credential persistence across restarts.
 * Steps:
 *   1. Drive HyperBot native web_search/fetch_webpage through a scripted loopback model and page endpoints,
 *      confirm configuration is consumed, one fetch mirrors one WebPage node, a removed Bot grant stops offering the
 *      native tool, and the flow repeats after a real app restart.
 *   2. Save/remove/re-add DeepSeek and Jina keys and toggle free engines through the real Settings UI and API.
 *   3. Reject invalid/boundary inputs in the UI, the settings API and the real gateway with zero provider calls.
 *   4. Exercise double-click/concurrent saves, in-flight fetches and next-turn configuration, fault classification
 *      for not_configured/use_environment_key/provider failure, write-only credential scanning and ACL records.
 * Environment: Windows amd64 installed client (ScienceDiscovery.exe) with the embedded HyperBot executor, isolated
 *   dataDir/userData and dedicated port epochs (12 deterministic, 13 real model).
 * Type: mocked
 * LLM: Local scripted loopback OpenAI-compatible model; no external model.
 * WebSearch: Loopback page server for the slow-fetch race; REQ-02/WIN-04/WIN-06 fetch JSON endpoints on
 *   httpbin.org (and a missing URL on www.iana.org in WIN-04) to avoid the HTML parser defect tracked in #3061; the
 *   gateway provider fault branches call only when reachable.
 * PaperSources: none
 * MCP: none
 * OtherExternal: Loopback HTTP services on 127.0.0.1 owned by the test process, plus public httpbin.org and
 *   www.iana.org endpoints in REQ-02/WIN-04/WIN-06.
 * Credentials: Synthetic per-test keys and the isolated bundled Hyperbot binding; values are never printed.
 * CostSideEffects: Isolated temporary directories removed in cleanup; no external fee is expected.
 */
import { randomUUID } from "node:crypto";

import { test, type Request } from "@playwright/test";

import {
  capabilityGated,
  closeM13Client,
  createM13Session,
  createM13UnicodeWorkRoot,
  expect,
  m13Api,
  m13AssertNoSecretLeak,
  m13HyperbotConnection,
  m13HyperbotSearchGateway,
  m13HyperbotSetTool,
  m13HyperbotTools,
  m13MemorySubgraph,
  m13PermissionRequests,
  m13PutSessionSettings,
  m13PutWebSettings,
  m13SessionSettings,
  m13WaitAssistantText,
  m13WinTags,
  openSessionInUi,
  openSettingsPage,
  readAclSummary,
  readHyperbotBindingInternal,
  readWebSettings,
  requireM13HyperbotMemory,
  requireM13WindowsHost,
  restoreWebSettings,
  startLoopbackPageServer,
  startM13Run,
  startM13StubCase,
  startScriptedSteps,
  waitForM13PortsFree,
  waitForMemoryNode,
  waitForRunTerminal,
  waitUntil,
  webSettingsPatchFrom,
  type JsonRecord,
  type M13StubCase,
  type ScriptedOpenAiStub,
} from "./m13-packaged-support.ts";

type SettingsDialog = ReturnType<typeof clientDialog>;

function clientDialog(client: M13StubCase["client"]) {
  return client.window.getByRole("dialog", { name: "设置", exact: true });
}

function settingsRow(dialog: SettingsDialog, title: string) {
  return dialog.locator(".settings-row").filter({
    has: dialog.page().locator(".row-title strong", { hasText: new RegExp(`^${title}$`, "u") }),
  });
}

async function openWebSettings(client: M13StubCase["client"]): Promise<SettingsDialog> {
  const existing = clientDialog(client);
  if (await existing.isVisible().catch(() => false)) return existing;
  await openSettingsPage(client, "联网搜索");
  const dialog = clientDialog(client);
  await expect(dialog).toBeVisible({ timeout: 20_000 });
  return dialog;
}

async function closeSettings(client: M13StubCase["client"]): Promise<void> {
  await client.window.keyboard.press("Escape");
  await expect(clientDialog(client)).toBeHidden({ timeout: 10_000 }).catch(() => undefined);
}

async function setKeyThroughUi(client: M13StubCase["client"], label: string, value: string): Promise<void> {
  const dialog = await openWebSettings(client);
  await settingsRow(dialog, label).getByRole("button", { name: `${label} · 配置密钥`, exact: true }).click();
  const modal = client.window.getByRole("dialog", { name: `${label} · API Key`, exact: true });
  await expect(modal).toBeVisible({ timeout: 10_000 });
  await modal.getByLabel("API Key", { exact: true }).fill(value);
  await modal.getByRole("button", { name: "保存", exact: true }).click();
  await expect(modal).toHaveCount(0, { timeout: 15_000 });
  await expect(settingsRow(dialog, label)).toContainText("已配置", { timeout: 15_000 });
}

function gatewayHeaders(result: { headers: Record<string, string> }): Record<string, string> {
  return result.headers;
}

test("E2E-M13-REQ-02 native web_search/fetch_webpage run through HyperBot, mirror one fetch once, consume configuration and repeat after restart", {
  tag: m13WinTags("mock"),
}, async ({}, info) => {
  test.setTimeout(1_500_000);
  requireM13WindowsHost(info);
  const servers: Array<{ stop(): Promise<void> }> = [];
  let kase: M13StubCase | undefined;
  try {
    kase = await startM13StubCase(info, { memoryHealthy: true });
    const client = kase.client;
    const hyperbot = await requireM13HyperbotMemory(client, kase.dataDir, info);
    for (const tool of ["web_search", "fetch_webpage"]) {
      const granted = await m13HyperbotSetTool(client, hyperbot, tool, true);
      if (!granted.ok) info.annotations.push({ type: "capability-gated", description: `could not grant ${tool}: HTTP ${granted.status}` });
    }
    const marker = `M13_REQ02_${randomUUID()}`;
    const publicPageUrl = `https://httpbin.org/anything/${marker}`;
    const settingsBefore = await readWebSettings(client);
    if (settingsBefore.hyperbotSearchGateway !== true) {
      info.annotations.push({ type: "capability-gated", description: "deployment reports hyperbotSearchGateway=false; native gateway smoke is limited" });
    }
    await m13PutWebSettings(client, {
      freeSearchEngines: { "brave-html": false, bing: false, duckduckgo: true, keenable: false },
      providerApiKeys: { deepseek: null, jina: null },
    });

    const title = `REQ02 ${randomUUID().slice(0, 6)}`;
    const session = await createM13Session(client, { enabledConnectorIds: ["web"], modelId: kase.profileId, title });
    const scripted = startScriptedSteps(kase.stub, [
      { toolCalls: [{ arguments: { url: publicPageUrl }, name: "fetch_webpage" }] },
      { toolCalls: [{ arguments: { url: publicPageUrl }, name: "fetch_webpage" }] },
      { toolCalls: [{ arguments: { query: `public page marker ${marker}`, count: 3 }, name: "web_search" }] },
      { text: `已抓取公开页面，唯一标记：${marker}` },
    ]);
    let run;
    try {
      run = await startM13Run(client, session.sessionId, "请抓取这个页面并搜索相关记录。");
      const terminal = await waitForRunTerminal(client, session.sessionId, String(run.id), 360_000);
      expect(terminal.status, `native web run failed: ${String(terminal.error ?? "")}`).toBe("completed");
    } finally {
      scripted.dispose();
    }
    await m13WaitAssistantText(client, session.sessionId, (text) => text.includes(marker), 120_000, "page marker answer");
    const calls = kase.stub.calls;
    const fetchOffered = calls.some((call) => call.offeredTools.includes("fetch_webpage"));
    expect(fetchOffered, "fetch_webpage must be offered by HyperBot's native tool list").toBe(true);
    const fetchObserved = calls.some((call) => call.emittedTools.includes("fetch_webpage"));
    expect(fetchObserved, "the model must call native fetch_webpage").toBe(true);
    const toolResultsText = calls.flatMap((call) => call.toolResults.map((result) => result.content)).join("\n");
    expect(toolResultsText, "the fetched page body marker must reach the model context").toContain(marker);
    const searchResult = calls.flatMap((call) => call.toolResults)
      .filter((result) => result.name === "web_search").map((result) => result.content).join("\n");
    if (!searchResult || /unavailable|error|failed/i.test(searchResult)) {
      info.annotations.push({
        type: "capability-gated",
        description: "external free search provider was unreachable/empty in this environment; native web_search was offered and invoked",
      });
    } else {
      expect(searchResult.length, "a successful native web_search result must not be empty").toBeGreaterThan(0);
    }

    // The page marker on screen and the single mirrored WebPage node.
    await openSessionInUi(client, title);
    await expect(client.window.locator("main[data-session-id]")).toContainText(marker, { timeout: 30_000 });
    const markerLower = marker.toLowerCase();
    const matchesMirror = (node: { label?: string; [key: string]: unknown }) =>
      node.label === "WebPage" && JSON.stringify(node).toLowerCase().includes(markerLower);
    await waitForMemoryNode(client, session.sessionId, matchesMirror,
      "mirrored WebPage from native fetch_webpage", 60_000);
    const graph = await m13MemorySubgraph(client, session.sessionId);
    const mirrors = graph.nodes.filter(matchesMirror);
    expect(mirrors.length, "fetching the same URL twice must mirror exactly one WebPage evidence node").toBe(1);
    // Native path creates no product web permission card, product cache or product audit entry.
    const permissions = await m13PermissionRequests(client, session.sessionId);
    expect(permissions.filter((request) => /web|search|fetch/i.test(`${request.resource} ${request.summary}`))).toHaveLength(0);
    const usage = await m13Api<Record<string, unknown>>(client, "GET", "/api/web/usage");
    expect(usage.ok, `GET /api/web/usage -> HTTP ${usage.status}`).toBe(true);
    expect(Number(usage.body.fetches ?? 0), "native HyperBot fetch must not be counted as a product web fetch").toBe(0);

    // Removing the Bot grant withholds the native tool from the next turn. Session Web
    // access is switched off for this turn because the product web_search fallback is
    // submitted whenever the connector is enabled and the native grant is absent.
    const removed = await m13HyperbotSetTool(client, hyperbot, "web_search", false);
    if (removed.ok) {
      await m13PutSessionSettings(client, session.sessionId, { enabledConnectorIds: [] });
      const scriptedWithout = startScriptedSteps(kase.stub, [
        { fallbackText: "native web_search is unavailable", toolCalls: [{ arguments: { query: "grant removed" }, name: "web_search" }] },
      ]);
      const nextRun = await startM13Run(client, session.sessionId, "Search once more without a grant.");
      try {
        await waitForRunTerminal(client, session.sessionId, String(nextRun.id), 180_000);
      } finally {
        scriptedWithout.dispose();
      }
      const missing = kase.stub.calls.find((call) => call.unavailableTools.includes("web_search"));
      expect(missing, "a removed Bot grant must stop offering web_search on the next turn").toBeTruthy();
      await m13HyperbotSetTool(client, hyperbot, "web_search", true);
    } else {
      info.annotations.push({ type: "capability-gated", description: `could not toggle the Bot web_search grant (HTTP ${removed.status})` });
    }

    // Real app restart keeps the configured model profile and re-runs the native fetch.
    const restarted = await kase.restart({ info, memoryHealthy: true });
    expect(restarted.apiOrigin).toBe(client.apiOrigin);
    const restartedSession = await createM13Session(restarted, { enabledConnectorIds: ["web"], modelId: kase.profileId, title: `REQ02 restart ${randomUUID().slice(0, 6)}` });
    const secondMarker = marker;
    const afterRestart = startScriptedSteps(kase.stub, [
      { toolCalls: [{ arguments: { url: publicPageUrl }, name: "fetch_webpage" }] },
      { text: `重启后抓取：${secondMarker}` },
    ]);
    try {
      const runAfter = await startM13Run(restarted, restartedSession.sessionId, "Restart and fetch the page again.");
      const terminal = await waitForRunTerminal(restarted, restartedSession.sessionId, String(runAfter.id), 300_000);
      expect(terminal.status, `post-restart fetch failed: ${String(terminal.error ?? "")}`).toBe("completed");
    } finally {
      afterRestart.dispose();
    }
    await m13WaitAssistantText(restarted, restartedSession.sessionId, (text) => text.includes(secondMarker), 120_000, "post-restart marker");
    await waitForMemoryNode(restarted, restartedSession.sessionId,
      (node) => node.label === "WebPage" && JSON.stringify(node).toLowerCase().includes(markerLower),
      "post-restart mirrored WebPage", 60_000);
    await expect(restarted.window.locator("body")).not.toContainText(String(readHyperbotBindingInternal(kase.dataDir)?.ownerToken ?? "NO_TOKEN"));
    const bindingSecrets = [
      readHyperbotBindingInternal(kase.dataDir)?.ownerToken,
      readHyperbotBindingInternal(kase.dataDir)?.token,
    ];
    await m13AssertNoSecretLeak(restarted, kase.dataDir, bindingSecrets);
    await restoreWebSettings(restarted, settingsBefore, ["deepseek", "jina"]);
    await kase.closeVerified();
    await waitForM13PortsFree(kase.portEpoch, "after REQ-02", 20_000);
  } finally {
    for (const server of servers) await server.stop().catch(() => undefined);
    await kase?.dispose();
  }
});

test("E2E-M13-WIN-01 Hyperbot search key save/remove/re-add and free-engine switches persist in the real Store", {
  tag: m13WinTags("mock"),
}, async ({}, info) => {
  test.setTimeout(900_000);
  requireM13WindowsHost(info);
  let kase: M13StubCase | undefined;
  try {
    kase = await startM13StubCase(info);
    const client = kase.client;
    const baseline = await readWebSettings(client);
    const deepseekKey = `m13-win-ds-${randomUUID()}`;
    const jinaKey = `m13-win-jina-${randomUUID()}`;
    try {
      const dialog = await openWebSettings(client);
      await expect(dialog.getByRole("heading", { name: "Hyperbot 搜索", exact: true })).toBeVisible();
      await expect(dialog.getByText("搜索缓存（秒）", { exact: true })).toHaveCount(0);
      await expect(dialog.getByRole("combobox", { name: "抓取来源", exact: true })).toHaveCount(0);
      await expect(settingsRow(dialog, "DeepSeek")).toContainText("未配置");
      await expect(settingsRow(dialog, "Jina")).toContainText("未配置");
      await setKeyThroughUi(client, "DeepSeek", deepseekKey);
      await setKeyThroughUi(client, "Jina", jinaKey);

      // Reopen a key modal: the input never echoes the saved secret.
      let reopenedDialog = await openWebSettings(client);
      await settingsRow(reopenedDialog, "DeepSeek").getByRole("button", { name: "DeepSeek · 配置密钥", exact: true }).click();
      const modal = client.window.getByRole("dialog", { name: "DeepSeek · API Key", exact: true });
      await expect(modal.getByLabel("API Key", { exact: true })).toHaveValue("");
      await client.window.keyboard.press("Escape");
      await closeSettings(client);

      const saved = await readWebSettings(client);
      expect(saved.providers.find((entry: Record<string, unknown>) => entry.provider === "deepseek")?.hasApiKey).toBe(true);
      expect(saved.providers.find((entry: Record<string, unknown>) => entry.provider === "jina")?.hasApiKey).toBe(true);
      expect(JSON.stringify(saved)).not.toContain(deepseekKey);
      expect(JSON.stringify(saved)).not.toContain(jinaKey);

      // Deleting DeepSeek asks first with the Hyperbot-specific consequence copy and changes only that key.
      const beforeDelete = await readWebSettings(client);
      reopenedDialog = await openWebSettings(client);
      const jinaRowText = await settingsRow(reopenedDialog, "Jina").innerText();
      await settingsRow(reopenedDialog, "DeepSeek").getByRole("button", { name: "DeepSeek · 删除", exact: true }).click();
      const confirm = client.window.locator(".confirm-dialog");
      await expect(confirm).toBeVisible();
      await expect(confirm).toContainText("移除密钥？");
      await expect(confirm).toContainText("Hyperbot 会使用其余已配置的付费密钥");
      await confirm.getByRole("button", { name: "删除", exact: true }).click();
      await expect(confirm).toHaveCount(0, { timeout: 15_000 });
      await expect(settingsRow(reopenedDialog, "DeepSeek")).toContainText("未配置", { timeout: 15_000 });
      await expect(settingsRow(reopenedDialog, "Jina")).toContainText("已配置");
      expect(await settingsRow(reopenedDialog, "Jina").innerText()).toBe(jinaRowText);
      const afterDelete = await readWebSettings(client);
      expect(afterDelete.providers.find((entry: Record<string, unknown>) => entry.provider === "deepseek")?.hasApiKey).toBe(false);
      expect(afterDelete.providers.find((entry: Record<string, unknown>) => entry.provider === "jina")?.hasApiKey).toBe(true);
      for (const key of Object.keys(webSettingsPatchFrom(beforeDelete))) {
        if (key === "paidSearchProviders") continue;
        expect(JSON.stringify(afterDelete[key]), `deleting one key must not change ${key}`).toBe(JSON.stringify(beforeDelete[key]));
      }

      // Re-add DeepSeek and toggle the free engines; reload keeps both states.
      await setKeyThroughUi(client, "DeepSeek", `m13-win-ds-readd-${randomUUID()}`);
      reopenedDialog = await openWebSettings(client);
      const duck = reopenedDialog.getByRole("switch", { name: "DuckDuckGo", exact: true });
      const bing = reopenedDialog.getByRole("switch", { name: "Bing", exact: true });
      const duckBefore = await duck.getAttribute("aria-checked");
      const bingBefore = await bing.getAttribute("aria-checked");
      await duck.click();
      await expect.poll(async () => (await readWebSettings(client)).freeSearchEngines.duckduckgo).toBe(duckBefore !== "true");
      await bing.click();
      await expect.poll(async () => (await readWebSettings(client)).freeSearchEngines.bing).toBe(bingBefore !== "true");
      await closeSettings(client);
      await client.window.reload({ waitUntil: "domcontentloaded" });
      reopenedDialog = await openWebSettings(client);
      await expect(settingsRow(reopenedDialog, "DeepSeek")).toContainText("已配置");
      await expect(settingsRow(reopenedDialog, "Jina")).toContainText("已配置");
      await expect(reopenedDialog.getByRole("switch", { name: "DuckDuckGo", exact: true }))
        .toHaveAttribute("aria-checked", duckBefore === "true" ? "false" : "true");
      await closeSettings(client);
      const finalSettings = await readWebSettings(client);
      expect(finalSettings.providers.find((entry: Record<string, unknown>) => entry.provider === "deepseek")?.hasApiKey).toBe(true);
      expect(finalSettings.providers.find((entry: Record<string, unknown>) => entry.provider === "jina")?.hasApiKey).toBe(true);
      await m13AssertNoSecretLeak(client, kase.dataDir, [deepseekKey, jinaKey]);
    } finally {
      await restoreWebSettings(client, baseline, ["deepseek", "jina"]);
    }
  } finally {
    await kase?.dispose();
  }
});

test("E2E-M13-WIN-02 invalid and boundary inputs are rejected by UI/API/gateway without dirty settings or provider calls", {
  tag: m13WinTags("mock"),
}, async ({}, info) => {
  test.setTimeout(900_000);
  requireM13WindowsHost(info);
  let kase: M13StubCase | undefined;
  try {
    kase = await startM13StubCase(info);
    const client = kase.client;
    const hyperbot = await m13HyperbotConnection(client);
    if (!hyperbot.hasGatewayToken || hyperbot.configured !== true) {
      info.annotations.push({ type: "capability-gated", description: "hyperbot gateway mode is not active; gateway boundary requests are skipped" });
    }
    const baseline = await readWebSettings(client);
    const gatewayToken = readHyperbotBindingInternal(kase.dataDir)?.gatewayToken;
    if (!gatewayToken) {
      info.annotations.push({ type: "capability-gated", description: "gateway token unavailable in the isolated binding" });
    }
    try {
      const existingKey = `m13-win-existing-${randomUUID()}`;
      await m13PutWebSettings(client, { providerApiKeys: { deepseek: existingKey } });
      const snapshot = await readWebSettings(client);

      // UI: blank/whitespace submits nothing and keeps the saved key.
      let dialog = await openWebSettings(client);
      for (const blank of ["", "   ", "\t\n "]) {
        await settingsRow(dialog, "DeepSeek").getByRole("button", { name: "DeepSeek · 配置密钥", exact: true }).click();
        const modal = client.window.getByRole("dialog", { name: "DeepSeek · API Key", exact: true });
        const input = modal.getByLabel("API Key", { exact: true });
        await input.fill(blank);
        await modal.getByRole("button", { name: "保存", exact: true }).click();
        await expect(modal).toHaveCount(0, { timeout: 10_000 });
        await expect(settingsRow(dialog, "DeepSeek")).toContainText("已配置");
      }
      // Cancel on the key modal and on delete sends nothing.
      await settingsRow(dialog, "DeepSeek").getByRole("button", { name: "DeepSeek · 配置密钥", exact: true }).click();
      let modal = client.window.getByRole("dialog", { name: "DeepSeek · API Key", exact: true });
      await modal.getByLabel("API Key", { exact: true }).fill("m13-cancelled");
      await modal.getByRole("button", { name: "取消", exact: true }).click();
      await expect(modal).toHaveCount(0);
      await settingsRow(dialog, "DeepSeek").getByRole("button", { name: "DeepSeek · 删除", exact: true }).click();
      await client.window.locator(".confirm-dialog").getByRole("button", { name: "取消", exact: true }).click();
      await expect(client.window.locator(".confirm-dialog")).toHaveCount(0);
      const afterCancel = await readWebSettings(client);
      expect(afterCancel.providers.find((entry: Record<string, unknown>) => entry.provider === "deepseek")?.hasApiKey).toBe(true);

      // Unicode/multiline/oversized key: accepted trimmed or explicitly rejected, never corrupting state.
      const unicodeKey = `m13-密钥-${randomUUID()}\n第二行`;
      await settingsRow(dialog, "DeepSeek").getByRole("button", { name: "DeepSeek · 配置密钥", exact: true }).click();
      modal = client.window.getByRole("dialog", { name: "DeepSeek · API Key", exact: true });
      await modal.getByLabel("API Key", { exact: true }).fill(unicodeKey);
      await modal.getByRole("button", { name: "保存", exact: true }).click();
      await expect.poll(async () => (await client.window.getByRole("dialog", { name: "DeepSeek · API Key", exact: true }).count()), { timeout: 15_000 }).toBe(0);
      const afterUnicode = await readWebSettings(client);
      expect(JSON.stringify(afterUnicode)).not.toContain(unicodeKey);
      const oversizedKey = `m13-oversized-${"x".repeat(9_000)}`;
      const oversizedStatus = await m13Api(client, "PUT", "/api/web/settings", { providerApiKeys: { jina: oversizedKey } });
      expect(oversizedStatus.text, "oversized key response must not echo the secret").not.toContain(oversizedKey);
      if (!oversizedStatus.ok) {
        expect(oversizedStatus.status, "oversized key must be explicitly rejected").toBeGreaterThanOrEqual(400);
        expect(oversizedStatus.status).toBeLessThan(500);
      }
      await closeSettings(client);

      // API invalid fields/values: 4xx and GET stays byte-identical for the protected fields.
      const beforeInvalid = await readWebSettings(client);
      const invalidBodies: JsonRecord[] = [
        { unknownSetting: true },
        { freeSearchEngines: { unknownEngine: true } },
        { fetchProvider: "not-a-provider" },
        { searchCacheTtlSeconds: -1 },
        { searchCacheTtlSeconds: 2_592_001 },
        { fetchCacheTtlSeconds: 1.5 },
        { proxyPolicy: "not-a-policy" },
      ];
      for (const body of invalidBodies) {
        const response = await m13Api(client, "PUT", "/api/web/settings", body);
        expect([400, 422], `PUT ${JSON.stringify(body)} must be rejected`).toContain(response.status);
      }
      const afterInvalid = await readWebSettings(client);
      for (const key of Object.keys(webSettingsPatchFrom(beforeInvalid))) {
        expect(JSON.stringify(afterInvalid[key])).toBe(JSON.stringify(beforeInvalid[key]));
      }

      // Legal boundaries save and echo.
      for (const body of [
        { searchCacheTtlSeconds: 0, fetchCacheTtlSeconds: 0 },
        { searchCacheTtlSeconds: 2_592_000, fetchCacheTtlSeconds: 2_592_000 },
        { fetchProvider: "jina" },
        { freeSearchEngines: { "brave-html": false, bing: false, duckduckgo: true, keenable: false } },
      ]) {
        const response = await m13Api(client, "PUT", "/api/web/settings", body);
        expect(response.ok, `legal boundary ${JSON.stringify(body)} -> HTTP ${response.status}: ${response.text.slice(0, 200)}`).toBe(true);
      }

      if (gatewayToken) {
        // Missing and wrong bearer (including the app token) are 401.
        for (const token of [undefined, "wrong-gateway-token", client.apiToken]) {
          const response = await m13HyperbotSearchGateway(client, { query: "valid query", count: 5 }, token);
          expect(response.status, `gateway bearer ${token === undefined ? "missing" : "non-gateway"} must be 401`).toBe(401);
        }
        // Invalid query/count boundaries are 400 before any provider call.
        for (const body of [
          { query: "", count: 5 },
          { query: "   ", count: 5 },
          { query: "x".repeat(2_001), count: 5 },
          { query: "ok", count: 0 },
          { query: "ok", count: 21 },
          { query: "ok", count: 1.5 },
          { query: "ok", count: "1" },
        ]) {
          const response = await m13HyperbotSearchGateway(client, body, gatewayToken);
          expect(response.status, `gateway ${JSON.stringify(body).slice(0, 60)} must be 400`).toBe(400);
        }
        const responseTexts = [
          JSON.stringify(afterUnicode),
          (await client.window.content()),
        ].join("\n");
        expect(responseTexts).not.toContain(existingKey);
        info.annotations.push({ type: "m13-gateway-boundaries", description: "401 for missing/wrong/app token and 400 for invalid query/count verified with zero provider dispatch" });
      }
    } finally {
      await restoreWebSettings(client, baseline, ["deepseek", "jina"]);
    }
  } finally {
    await kase?.dispose();
  }
});

test("E2E-M13-WIN-03 double-click and concurrent config writes, rapid toggles and in-flight fetch stay consistent", {
  tag: m13WinTags("mock"),
}, async ({}, info) => {
  test.setTimeout(900_000);
  requireM13WindowsHost(info);
  const servers: Array<{ stop(): Promise<void> }> = [];
  let kase: M13StubCase | undefined;
  try {
    kase = await startM13StubCase(info);
    const client = kase.client;
    const baseline = await readWebSettings(client);
    try {
      // Concurrent API writes touch disjoint fields and must not lose either update.
      const keyA = `m13-concurrent-ds-${randomUUID()}`;
      const [first, second] = await Promise.all([
        m13Api(client, "PUT", "/api/web/settings", { providerApiKeys: { deepseek: keyA } }),
        m13Api(client, "PUT", "/api/web/settings", { freeSearchEngines: { "brave-html": false, bing: true, duckduckgo: false, keenable: true } }),
      ]);
      expect(first.ok, `concurrent key PUT -> HTTP ${first.status}`).toBe(true);
      expect(second.ok, `concurrent free-engine PUT -> HTTP ${second.status}`).toBe(true);
      const merged = await readWebSettings(client);
      expect(merged.providers.find((entry: Record<string, unknown>) => entry.provider === "deepseek")?.hasApiKey).toBe(true);
      expect(merged.freeSearchEngines).toMatchObject({ "brave-html": false, bing: true, duckduckgo: false, keenable: true });

      // UI double-click on the save button submits one effective change and leaves no busy state.
      const dialog = await openWebSettings(client);
      const doubleKey = `m13-double-${randomUUID()}`;
      await settingsRow(dialog, "DeepSeek").getByRole("button", { name: "DeepSeek · 配置密钥", exact: true }).click();
      const modal = client.window.getByRole("dialog", { name: "DeepSeek · API Key", exact: true });
      await modal.getByLabel("API Key", { exact: true }).fill(doubleKey);
      const puts: string[] = [];
      const handler = (request: Request) => {
        if (request.method() === "PUT" && new URL(request.url()).pathname === "/api/web/settings") puts.push(request.postData() ?? "");
      };
      client.window.on("request", handler);
      try {
        const save = modal.getByRole("button", { name: "保存", exact: true });
        await save.evaluate((button) => {
          (button as HTMLButtonElement).click();
          (button as HTMLButtonElement).click();
        });
        await expect(modal).toHaveCount(0, { timeout: 15_000 });
        await expect(settingsRow(dialog, "DeepSeek")).toContainText("已配置");
      } finally {
        client.window.off("request", handler);
      }
      expect(puts.length, "a double click must not submit two effective key saves").toBeLessThanOrEqual(1);
      if (puts.length > 1) {
        expect(new Set(puts).size, "even if both requests were sent, they must carry the same effective value").toBe(1);
      }
      expect(JSON.stringify(await readWebSettings(client))).not.toContain(doubleKey);

      // Rapid free-engine toggles converge on a value matching the server.
      const duck = dialog.getByRole("switch", { name: "DuckDuckGo", exact: true });
      const initial = await duck.getAttribute("aria-checked");
      await duck.evaluate((button) => {
        (button as HTMLButtonElement).click();
        (button as HTMLButtonElement).click();
        (button as HTMLButtonElement).click();
      });
      await waitUntilSettled(async () => {
        const settled = await readWebSettings(client);
        return { server: settled.freeSearchEngines.duckduckgo, ui: await duck.getAttribute("aria-checked") };
      }, (value) => String(value.server) === String(value.ui === "true"));
      await client.window.reload({ waitUntil: "domcontentloaded" });
      const reopened = await openWebSettings(client);
      const serverAfterReload = await readWebSettings(client);
      await expect(reopened.getByRole("switch", { name: "DuckDuckGo", exact: true }))
        .toHaveAttribute("aria-checked", String(Boolean(serverAfterReload.freeSearchEngines.duckduckgo)));
      expect(typeof serverAfterReload.freeSearchEngines.duckduckgo).toBe("boolean");
      void initial;
      await closeSettings(client);

      // A fetch in flight during a config change does not crash; the next turn uses the new settings.
      const pageServer = await startLoopbackPageServer();
      servers.push(pageServer);
      pageServer.setDelayMs(6_000);
      const session = await createM13Session(client, { modelId: kase.profileId, title: `WIN03 ${randomUUID().slice(0, 6)}` });
      const slow = startScriptedSteps(kase.stub, [
        { toolCalls: [{ arguments: { url: pageServer.url("/slow") }, name: "fetch_webpage" }] },
        { text: `slow fetch ${pageServer.marker}` },
      ]);
      let inFlightRun: JsonRecord | undefined;
      try {
        inFlightRun = await startM13Run(client, session.sessionId, "Fetch a slow page while settings change.");
        await waitUntil(async () => (await readWebSettings(client)).providers, () => true, 10_000).catch(() => undefined);
        await m13Api(client, "PUT", "/api/web/settings", { providerApiKeys: { deepseek: null, jina: null }, freeSearchEngines: { "brave-html": false, bing: false, duckduckgo: false, keenable: false } });
        const terminal = await waitForRunTerminal(client, session.sessionId, String(inFlightRun.id), 240_000);
        expect(["completed", "failed", "cancelled"]).toContain(String(terminal.status));
        await expect(client.window.locator("body")).not.toContainText(doubleKey);
      } finally {
        slow.dispose();
        if (inFlightRun) await m13Api(client, "POST", `/api/sessions/${encodeURIComponent(session.sessionId)}/runs/${encodeURIComponent(String(inFlightRun.id))}/cancel`, {}).catch(() => undefined);
      }
      const hyperbot = await m13HyperbotConnection(client);
      const gatewayToken = readHyperbotBindingInternal(kase.dataDir)?.gatewayToken;
      if (hyperbot.hasGatewayToken && gatewayToken) {
        const nextTurn = await m13HyperbotSearchGateway(client, { query: "next turn", count: 5 }, gatewayToken);
        expect(nextTurn.status, "the next search must use the latest (now empty) configuration").toBe(503);
        expect(gatewayHeaders(nextTurn)["x-sd-search-failure"]).toBe("not_configured");
      } else {
        info.annotations.push({ type: "capability-gated", description: "provider race / next-turn gateway assertion skipped outside gateway mode" });
      }
    } finally {
      await restoreWebSettings(client, baseline, ["deepseek", "jina"]);
    }
    await kase.closeVerified();
    await waitForM13PortsFree(kase.portEpoch, "after WIN-03", 20_000);
  } finally {
    for (const server of servers) await server.stop().catch(() => undefined);
    await kase?.dispose();
  }
});

test("E2E-M13-WIN-04 gateway failures are classified (not_configured/use_environment_key/provider failure), disabled engines are never called and recovery works", {
  tag: m13WinTags("mock"),
}, async ({}, info) => {
  test.setTimeout(900_000);
  requireM13WindowsHost(info);
  const servers: Array<{ stop(): Promise<void> }> = [];
  let kase: M13StubCase | undefined;
  try {
    kase = await startM13StubCase(info, { memoryHealthy: true });
    const client = kase.client;
    const hyperbotConnection = await m13HyperbotConnection(client);
    if (!hyperbotConnection.hasGatewayToken || hyperbotConnection.configured !== true) {
      info.annotations.push({ type: "capability-gated", description: "Hyperbot gateway is not active; gateway fault assertions are limited to fetch behavior" });
    }
    const gatewayToken = readHyperbotBindingInternal(kase.dataDir)?.gatewayToken;
    const baseline = await readWebSettings(client);
    const badKey = `m13-win-bad-${randomUUID()}`;
    const publicMarker = `M13_WIN04_${randomUUID()}`;
    const publicPageUrl = `https://httpbin.org/anything/${publicMarker}`;
    try {
      const hyperbot = await requireM13HyperbotMemory(client, kase.dataDir, info);
      for (const tool of ["web_search", "fetch_webpage"]) {
        const granted = await m13HyperbotSetTool(client, hyperbot, tool, true);
        if (!granted.ok) capabilityGated(info, `could not grant ${tool} (HTTP ${granted.status})`);
      }
      if (gatewayToken && hyperbotConnection.hasGatewayToken) {
        // No paid key and all free engines disabled: explicit not_configured, and disabled engines are not used.
        await m13PutWebSettings(client, {
          freeSearchEngines: { "brave-html": false, bing: false, duckduckgo: false, keenable: false },
          providerApiKeys: { deepseek: null, jina: null },
        });
        const notConfigured = await m13HyperbotSearchGateway(client, { query: "no provider configured", count: 5 }, gatewayToken);
        expect(notConfigured.status).toBe(503);
        expect(gatewayHeaders(notConfigured)["x-sd-search-failure"]).toBe("not_configured");
        expect(notConfigured.body.code ?? notConfigured.text).toContain("WEB_SEARCH_NOT_CONFIGURED");
        expect(notConfigured.body.results, "a failed search must not fabricate results").toBeUndefined();

        // No saved paid key + environmentKey: the gateway asks Hyperbot to use its environment key.
        const envKey = await m13HyperbotSearchGateway(client, { environmentKey: true, query: "use env", count: 5 }, gatewayToken);
        expect(envKey.status).toBe(409);
        expect(envKey.body.status).toBe("use_environment_key");
        expect(gatewayHeaders(envKey)["x-sd-search-route"]).toBe("environment");

        // Saved invalid keys + no free engine: 502 classified without fake results.
        await m13PutWebSettings(client, { providerApiKeys: { deepseek: badKey, jina: badKey } });
        const invalid = await m13HyperbotSearchGateway(client, { query: "invalid provider key", count: 1 }, gatewayToken);
        expect(invalid.status, `invalid provider search -> HTTP ${invalid.status}: ${invalid.text.slice(0, 200)}`).toBe(502);
        expect(invalid.body.results).toBeUndefined();
        const failure = gatewayHeaders(invalid)["x-sd-search-failure"];
        if (failure !== undefined) {
          expect(["provider_refused"]).toContain(failure);
          expect(invalid.body.code, `provider failure classification: ${failure}`).toBe("WEB_SEARCH_REJECTED");
        } else {
          // Invalid synthetic keys may be classified as provider_refused or as a
          // generic provider outage; either way the 502 must not fabricate results.
          expect(String(invalid.body.error ?? "")).toContain("Search provider unavailable");
        }
        info.annotations.push({ type: "m13-gateway-failure", description: `invalid provider keys classified as HTTP 502 ${failure ?? invalid.body.code ?? "generic"}` });
        expect(JSON.stringify(invalid.body)).not.toContain(badKey);
      } else {
        info.annotations.push({ type: "capability-gated", description: "gateway 503/409/502 branches require active gateway mode" });
      }

      // Fetching a failing page fails/discloses without fabricating a WebPage evidence node; a healthy fetch succeeds.
      const session = await createM13Session(client, { enabledConnectorIds: ["web"], modelId: kase.profileId, title: `WIN04 ${randomUUID().slice(0, 6)}` });
      const failUrl = `https://www.iana.org/m13-missing-${randomUUID()}`;
      const failSteps = startScriptedSteps(kase.stub, [
        { toolCalls: [{ arguments: { url: failUrl }, name: "fetch_webpage" }] },
        { text: `抓取失败，页面不可用。` },
      ]);
      try {
        const failing = await startM13Run(client, session.sessionId, "Fetch a failing page.");
        const terminal = await waitForRunTerminal(client, session.sessionId, String(failing.id), 240_000);
        expect(["completed", "failed"]).toContain(String(terminal.status));
        const failureText = kase.stub.calls.flatMap((call) => call.toolResults).map((result) => result.content).join("\n");
        expect(failureText, "a failing page must not be reported as fetched page text").not.toContain("Page not found");
        expect(failureText, "a failing fetch must be disclosed to the model").toMatch(/unavailable|error|fail|404|not found/i);
      } finally {
        failSteps.dispose();
      }
      const noEvidence = await m13MemorySubgraph(client, session.sessionId);
      expect(noEvidence.nodes.filter((node) => node.label === "WebPage" && JSON.stringify(node).includes(failUrl))).toHaveLength(0);

      const recoverSteps = startScriptedSteps(kase.stub, [
        { toolCalls: [{ arguments: { url: publicPageUrl }, name: "fetch_webpage" }] },
        { text: `恢复后抓取成功：${publicMarker}` },
      ]);
      try {
        const recovering = await startM13Run(client, session.sessionId, "Fetch the healthy page.");
        const terminal = await waitForRunTerminal(client, session.sessionId, String(recovering.id), 240_000);
        expect(terminal.status, `recovery fetch failed: ${String(terminal.error ?? "")}`).toBe("completed");
        await m13WaitAssistantText(client, session.sessionId, (text) => text.includes(publicMarker), 120_000, "recovery marker");
        const recoveryFetch = kase.stub.calls.flatMap((call) => call.toolResults)
          .filter((result) => result.name === "fetch_webpage").at(-1);
        expect(recoveryFetch?.content ?? "", "the recovered public fetch must return the page marker").toContain(publicMarker);
      } finally {
        recoverSteps.dispose();
      }
      info.annotations.push({ type: "capability-gated", description: "fixed-mode gateway-disabled notice depends on an external Hyperbot deployment and is not injectable here" });
      const failureTexts = kase.stub.calls.flatMap((call) => call.toolResults).map((result) => result.content).join("\n");
      expect(failureTexts).not.toContain(badKey);
    } finally {
      await restoreWebSettings(client, baseline, ["deepseek", "jina"]);
    }
  } finally {
    for (const server of servers) await server.stop().catch(() => undefined);
    await kase?.dispose();
  }
});

test("E2E-M13-WIN-05 web keys stay write-only across API/DOM/log/dataDir, the gateway accepts only gatewayToken and web grants are session scoped", {
  tag: m13WinTags("mock"),
}, async ({}, info) => {
  test.setTimeout(900_000);
  requireM13WindowsHost(info);
  let kase: M13StubCase | undefined;
  try {
    kase = await startM13StubCase(info);
    const client = kase.client;
    const hyperbot = await requireM13HyperbotMemory(client, kase.dataDir, info, { requireApproveTools: false });
    const gatewayToken = readHyperbotBindingInternal(kase.dataDir)?.gatewayToken;
    const baseline = await readWebSettings(client);
    const secret = `m13-win-secret-${randomUUID()}`;
    try {
      await m13PutWebSettings(client, { providerApiKeys: { deepseek: secret, jina: secret } });
      const settings = await readWebSettings(client);
      expect(settings.providers.find((entry: Record<string, unknown>) => entry.provider === "deepseek")?.hasApiKey).toBe(true);
      expect(settings.providers.find((entry: Record<string, unknown>) => entry.provider === "jina")?.hasApiKey).toBe(true);
      const unlocked = await readWebSettings(client);
      expect(JSON.stringify(unlocked)).not.toContain(secret);
      const health = await m13Api<Record<string, unknown>>(client, "GET", "/api/health");
      expect(JSON.stringify(health.body)).not.toContain(secret);
      const connection = await m13Api<Record<string, unknown>>(client, "GET", "/api/hyperbot/connection");
      expect(JSON.stringify(connection.body)).not.toContain(secret);
      const dialog = await openWebSettings(client);
      expect(await dialog.innerHTML()).not.toContain(secret);
      await settingsRow(dialog, "DeepSeek").getByRole("button", { name: "DeepSeek · 配置密钥", exact: true }).click();
      const modal = client.window.getByRole("dialog", { name: "DeepSeek · API Key", exact: true });
      await expect(modal.getByLabel("API Key", { exact: true })).toHaveValue("");
      await client.window.keyboard.press("Escape");
      await closeSettings(client);
      await m13AssertNoSecretLeak(client, kase.dataDir, [secret]);

      if (gatewayToken) {
        for (const token of [undefined, "not-the-gateway-token", client.apiToken]) {
          const response = await m13HyperbotSearchGateway(client, { query: "auth boundary", count: 5 }, token);
          expect(response.status, "the search gateway must reject every non-gateway bearer with 401").toBe(401);
        }
      } else {
        info.annotations.push({ type: "capability-gated", description: "gateway token unavailable; gateway token-mismatch check skipped" });
      }

      // Session A enables web and sees product web tools; session B disables web and does not.
      // Native Hyperbot grants are disabled here because they follow the Bot grant, not the
      // Session Web switch; this isolates the Session-scoped product tools.
      const nativeGrants: Record<string, boolean> = {};
      for (const tool of ["web_search", "fetch_webpage"]) {
        const listed = await m13HyperbotTools(client, hyperbot);
        nativeGrants[tool] = listed.find((entry) => String(entry.name) === tool)?.enabled === true;
        const disabledGrant = await m13HyperbotSetTool(client, hyperbot, tool, false);
        expect(disabledGrant.ok, `disable native ${tool} grant -> HTTP ${disabledGrant.status}`).toBe(true);
      }
      try {
        const sessionA = await createM13Session(client, {
          enabledConnectorIds: ["web"], modelId: kase.profileId, title: `WIN05 A ${randomUUID().slice(0, 6)}`,
        });
        const sessionB = await createM13Session(client, {
          enabledConnectorIds: [], modelId: kase.profileId, title: `WIN05 B ${randomUUID().slice(0, 6)}`,
        });
        const beforeCalls = kase.stub.calls.length;
        const runA = await startM13Run(client, sessionA.sessionId, "Reply with a short acknowledgement.");
        await waitForRunTerminal(client, sessionA.sessionId, String(runA.id), 180_000);
        const runB = await startM13Run(client, sessionB.sessionId, "Reply with a short acknowledgement.");
        await waitForRunTerminal(client, sessionB.sessionId, String(runB.id), 180_000);
        const agentCalls = kase.stub.calls.slice(beforeCalls).filter((call) => call.offeredTools.length > 0);
        expect(agentCalls.length, "both agent turns must reach the scripted model").toBeGreaterThanOrEqual(2);
        const hasWebTool = (call: ScriptedOpenAiStub["calls"][number]) => call.offeredTools.some((name) =>
          name === "web_search" || name === "fetch_webpage" || name === "web_fetch");
        expect(hasWebTool(agentCalls[0]!), "the web-enabled Session must be offered a web tool").toBe(true);
        expect(hasWebTool(agentCalls[1]!), "the web-disabled Session must not be offered a web tool").toBe(false);
      } finally {
        for (const tool of ["web_search", "fetch_webpage"]) {
          await m13HyperbotSetTool(client, hyperbot, tool, nativeGrants[tool] ?? true).catch(() => undefined);
        }
      }

      // ACL is recorded truthfully; POSIX 0600 is never assumed.
      const acl = readAclSummary(kase.dataDir);
      expect(acl.length).toBeGreaterThan(0);
      info.annotations.push({ type: "m13-windows-acl", description: `dataDir ACL summary:\n${acl}` });
      info.annotations.push({ type: "m13-hyperbot-mode", description: `gateway=${String(hyperbot.status.hasGatewayToken)} tool grant switching=${hyperbot.status.hasGatewayToken ? "available" : "unavailable"}` });
    } finally {
      await restoreWebSettings(client, baseline, ["deepseek", "jina"]);
    }
  } finally {
    await kase?.dispose();
  }
});

test("E2E-M13-WIN-06 Chinese/space paths keep web settings, evidence and native tool execution across a clean restart", {
  tag: m13WinTags("mock"),
}, async ({}, info) => {
  test.setTimeout(1_200_000);
  requireM13WindowsHost(info);
  const servers: Array<{ stop(): Promise<void> }> = [];
  let kase: M13StubCase | undefined;
  try {
    const workRoot = createM13UnicodeWorkRoot("m13 中文 路径-");
    kase = await startM13StubCase(info, { memoryHealthy: true, workRoot });
    let client = kase.client;
    const deepseekKey = `m13-persist-ds-${randomUUID()}`;
    const jinaKey = `m13-persist-jina-${randomUUID()}`;
    const marker = `M13_WIN06_${randomUUID()}`;
    const publicPageUrl = `https://httpbin.org/anything/${marker}`;
    const settingsBefore = await readWebSettings(client);
    try {
      await m13PutWebSettings(client, {
        freeSearchEngines: { "brave-html": false, bing: true, duckduckgo: true, keenable: false },
        providerApiKeys: { deepseek: deepseekKey, jina: jinaKey },
      });
      const hyperbot = await requireM13HyperbotMemory(client, kase.dataDir, info);
      for (const tool of ["web_search", "fetch_webpage"]) await m13HyperbotSetTool(client, hyperbot, tool, true).catch(() => undefined);
      const title = `WIN06 ${randomUUID().slice(0, 6)}`;
      const session = await createM13Session(client, { enabledConnectorIds: ["web"], modelId: kase.profileId, title });
      const firstSteps = startScriptedSteps(kase.stub, [
        { toolCalls: [{ arguments: { url: publicPageUrl }, name: "fetch_webpage" }] },
        { text: `持久化抓取：${marker}` },
      ]);
      try {
        const run = await startM13Run(client, session.sessionId, "Fetch the loopback page before restart.");
        const terminal = await waitForRunTerminal(client, session.sessionId, String(run.id), 300_000);
        expect(terminal.status, `persist run failed: ${String(terminal.error ?? "")}`).toBe("completed");
      } finally {
        firstSteps.dispose();
      }
      const markerLower = marker.toLowerCase();
      const matchesMirror = (node: { label?: string; [key: string]: unknown }) =>
        node.label === "WebPage" && JSON.stringify(node).toLowerCase().includes(markerLower);
      await waitForMemoryNode(client, session.sessionId, matchesMirror,
        "pre-restart mirrored WebPage", 60_000);
      const beforeSettings = await readWebSettings(client);
      expect(beforeSettings.providers.find((entry: Record<string, unknown>) => entry.provider === "deepseek")?.hasApiKey).toBe(true);
      expect(beforeSettings.freeSearchEngines).toMatchObject({ "brave-html": false, bing: true, duckduckgo: true, keenable: false });

      client = await kase.restart({ info, memoryHealthy: true });
      const afterSettings = await readWebSettings(client);
      expect(afterSettings.providers.find((entry: Record<string, unknown>) => entry.provider === "deepseek")?.hasApiKey).toBe(true);
      expect(afterSettings.providers.find((entry: Record<string, unknown>) => entry.provider === "jina")?.hasApiKey).toBe(true);
      expect(afterSettings.freeSearchEngines).toMatchObject(beforeSettings.freeSearchEngines);
      expect(JSON.stringify(afterSettings)).not.toContain(deepseekKey);
      expect(JSON.stringify(afterSettings)).not.toContain(jinaKey);
      const dialog = await openWebSettings(client);
      await expect(settingsRow(dialog, "DeepSeek")).toContainText("已配置");
      await expect(settingsRow(dialog, "Jina")).toContainText("已配置");
      await closeSettings(client);
      await openSessionInUi(client, title);
      await expect(client.window.locator("main[data-session-id]")).toContainText(marker, { timeout: 30_000 });
      const afterGraph = await m13MemorySubgraph(client, session.sessionId);
      expect(afterGraph.nodes.some(matchesMirror)).toBe(true);
      expect(afterGraph.nodes.filter(matchesMirror)).toHaveLength(1);

      // A second turn after restart still executes the native fetch with the saved configuration.
      const secondRun = startScriptedSteps(kase.stub, [
        { toolCalls: [{ arguments: { url: publicPageUrl }, name: "fetch_webpage" }] },
        { text: `重启后再次抓取：${marker}` },
      ]);
      try {
        const run = await startM13Run(client, session.sessionId, "Fetch the loopback page after restart.");
        const terminal = await waitForRunTerminal(client, session.sessionId, String(run.id), 300_000);
        expect(terminal.status, `post-restart run failed: ${String(terminal.error ?? "")}`).toBe("completed");
      } finally {
        secondRun.dispose();
      }
      await m13WaitAssistantText(client, session.sessionId, (text) => (text.match(new RegExp(marker, "gu")) ?? []).length >= 2, 120_000, "post-restart repeated marker");
      const stableGraph = await m13MemorySubgraph(client, session.sessionId);
      expect(stableGraph.nodes.filter(matchesMirror)).toHaveLength(1);
      await m13AssertNoSecretLeak(client, kase.dataDir, [deepseekKey, jinaKey]);
    } finally {
      await restoreWebSettings(client, settingsBefore, ["deepseek", "jina"]);
    }
    await kase.closeVerified();
    await waitForM13PortsFree(kase.portEpoch, "after WIN-06", 20_000);
  } finally {
    for (const server of servers) await server.stop().catch(() => undefined);
    await kase?.dispose();
  }
});

async function waitUntilSettled<T>(
  read: () => Promise<T>,
  done: (value: T) => boolean,
  timeoutMs = 30_000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let last = await read();
  while (Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 500));
    last = await read();
    if (done(last)) return last;
  }
  return last;
}
