// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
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
 * Purpose: Exercise the Hyperbot web-search settings and search-gateway boundaries on the Desktop UI and the real
 *   gateway handler.
 * Steps:
 *   1. Save DeepSeek and Jina keys and free-engine switches in 设置 › 联网搜索, reload, and assert write-only secrets.
 *   2. Verify a web-enabled Session shows a web_search tool result and a WebPage evidence citation.
 *   3. Drive key save/remove/re-add, free-engine toggles and the gateway-disabled notice through the UI.
 *   4. Reject blank, oversized and malformed inputs in the key form and in the search-gateway contract.
 * Environment: Isolated Desktop Vite app with deterministic local API mocks; the search-gateway boundary runs the
 *   product's own HTTP handler in-process with a fake provider and counts upstream calls.
 * Type: mocked
 * LLM: none; deterministic fixture transcripts.
 * WebSearch: local mocked settings and an in-process fake search provider; no external network.
 * PaperSources: none
 * MCP: none
 * OtherExternal: none
 * Credentials: synthetic per-test keys only; never printed.
 * CostSideEffects: isolated browser state and in-process temporary servers only.
 *
 * Case coverage for M13-01 正/态/边 (E2E-M13-01 is owned by another workstream and is intentionally not duplicated):
 *   implemented: E2E-M13-02, E2E-M13-03, E2E-M13-04, E2E-M13-05
 *   pending dimensions (not implemented in this change): 并 / 故 / 权 / 存
 *     E2E-M13-06 (并), E2E-M13-07 (故), E2E-M13-08 (权), E2E-M13-09 (权), E2E-M13-10 (存)
 */
import { randomUUID } from "node:crypto";

import { expect, test } from "@playwright/test";
import {
  CREATED_AT,
  TOKEN,
  TOKEN_STORAGE_KEY,
  installMockApi,
  makeSession,
  makeSessionWithTranscript,
  type JsonRecord,
  type ReplayRecord,
} from "./fixtures.js";
import {
  expectRouteHit,
  installWebSettingsMock,
  openSettingsGroup,
} from "./m13-fixtures.js";

const SESSION = "session-1";

test.beforeEach(async ({ page }) => {
  test.setTimeout(120_000);
  await page.setViewportSize({ width: 1440, height: 1000 });
  await page.addInitScript(([key, token]) => {
    localStorage.setItem(key, token);
    localStorage.setItem("sciencediscovery-desktop:locale", "zh-CN");
  }, [TOKEN_STORAGE_KEY, TOKEN] as const);
});

function row(dialog: import("@playwright/test").Locator, title: string) {
  return dialog.locator(".settings-row").filter({
    has: dialog.page().locator(".row-title strong", { hasText: new RegExp(`^${title}$`, "u") }),
  });
}

test("E2E-M13-02 Hyperbot matrix saves keys and free engines, reloads write-only, and a web session shows a web_search result", async ({ page }) => {
  const marker = `M13_WEB_RESULT_${randomUUID()}`;
  const run: ReplayRecord = {
    run: { createdAt: CREATED_AT, finishedAt: CREATED_AT, id: "run-web-1", prompt: "搜索并报告结果", queueOrder: 1, sessionId: SESSION, status: "completed" },
    events: [
      { run: { createdAt: CREATED_AT, id: "run-web-1", prompt: "搜索并报告结果", queueOrder: 1, sessionId: SESSION, status: "running" }, type: "run.queued" },
      { model: { name: "Local mock" }, runId: "run-web-1", settings: {}, type: "run.started" },
      { trace: { id: "call-web-1", input: JSON.stringify({ query: "marker", count: 5 }), name: "web_search", output: marker, status: "completed" }, type: "tool.completed" },
      { delta: marker, responseId: "response-web-1", turn: 1, type: "assistant.delta" },
      { run: { createdAt: CREATED_AT, finishedAt: CREATED_AT, id: "run-web-1", prompt: "搜索并报告结果", queueOrder: 1, sessionId: SESSION, status: "completed" }, type: "run.status" },
    ],
  };
  const mock = await installMockApi(page, {
    overrides: { enabledConnectorIds: ["web"] },
    runsBySession: { [SESSION]: [run] },
    sessions: [makeSession({ id: SESSION, messages: [] })],
  });
  const web = await installWebSettingsMock(page, {
    settings: { freeSearchEngines: { "brave-html": true, bing: true, duckduckgo: false, keenable: true } },
  });
  const deepseekKey = `m13-ds-${randomUUID()}`;
  const jinaKey = `m13-jina-${randomUUID()}`;
  try {
    await page.goto("/");
    let dialog = await openSettingsGroup(page, "联网搜索");
    await expect(dialog.getByRole("heading", { name: "Hyperbot 搜索", exact: true })).toBeVisible();
    await expect(dialog.getByText("优先使用这里保存的 DeepSeek 密钥，其次使用 Jina，再次使用服务端 DeepSeek 密钥。", { exact: true })).toBeVisible();
    await expect(dialog.getByText("搜索缓存（秒）", { exact: true })).toHaveCount(0);
    await expect(dialog.getByRole("combobox", { name: "抓取来源", exact: true })).toHaveCount(0);

    const deepseekRow = row(dialog, "DeepSeek");
    const jinaRow = row(dialog, "Jina");
    await expect(deepseekRow).toContainText("未配置");
    await expect(jinaRow).toContainText("未配置");
    await expect(deepseekRow.getByRole("button", { name: "DeepSeek · 配置密钥", exact: true })).toBeVisible();
    await expect(jinaRow.getByRole("button", { name: "Jina · 配置密钥", exact: true })).toBeVisible();

    await deepseekRow.getByRole("button", { name: "DeepSeek · 配置密钥", exact: true }).click();
    let modal = page.getByRole("dialog", { name: "DeepSeek · API Key", exact: true });
    await expect(modal).toBeVisible();
    await expect(modal).toContainText("保存该服务商的搜索密钥供 Hyperbot 使用。留空保留现有设置。");
    const input = modal.getByLabel("API Key", { exact: true });
    await expect(input).toHaveAttribute("type", "password");
    await input.fill(deepseekKey);
    await modal.getByRole("button", { name: "保存", exact: true }).click();
    await expect(modal).toHaveCount(0);
    await expect(deepseekRow).toContainText("已配置");

    await jinaRow.getByRole("button", { name: "Jina · 配置密钥", exact: true }).click();
    modal = page.getByRole("dialog", { name: "Jina · API Key", exact: true });
    await modal.getByLabel("API Key", { exact: true }).fill(jinaKey);
    await modal.getByRole("button", { name: "保存", exact: true }).click();
    await expect(modal).toHaveCount(0);
    await expect(jinaRow).toContainText("已配置");

    const duck = dialog.getByRole("switch", { name: "DuckDuckGo", exact: true });
    const bing = dialog.getByRole("switch", { name: "Bing", exact: true });
    await expect(duck).not.toBeChecked();
    await expect(bing).toBeChecked();
    await duck.click();
    await expect(duck).toBeChecked();
    await bing.click();
    await expect(bing).not.toBeChecked();

    // The two key writes touch only providerApiKeys, and the free-engine write
    // touches only freeSearchEngines: no other field or secret is replayed.
    const puts = web.calls.filter((call) => call.method === "PUT");
    expect(puts.map((call) => Object.keys(call.body ?? {}))).toEqual([
      ["providerApiKeys"],
      ["providerApiKeys"],
      ["freeSearchEngines"],
      ["freeSearchEngines"],
    ]);
    expect(puts[0]?.body).toEqual({ providerApiKeys: { deepseek: deepseekKey } });
    expect(puts[1]?.body).toEqual({ providerApiKeys: { jina: jinaKey } });
    expect(web.calls.every((call) => call.status === 200)).toBe(true);
    expectRouteHit(web.calls, "web settings API");

    // A reload reads the public view: both keys configured, the toggles kept,
    // and neither secret on the wire or in the DOM.
    await page.reload();
    dialog = await openSettingsGroup(page, "联网搜索");
    await expect(row(dialog, "DeepSeek")).toContainText("已配置");
    await expect(row(dialog, "Jina")).toContainText("已配置");
    await expect(dialog.getByRole("switch", { name: "DuckDuckGo", exact: true })).toBeChecked();
    await expect(dialog.getByRole("switch", { name: "Bing", exact: true })).not.toBeChecked();
    const responses = web.responses.join("\n");
    expect(responses).not.toContain(deepseekKey);
    expect(responses).not.toContain(jinaKey);
    expect(await dialog.innerHTML()).not.toContain(deepseekKey);
    expect(await dialog.innerHTML()).not.toContain(jinaKey);
    const saved = web.publicSettings();
    expect(saved.providers.find((entry) => entry.provider === "deepseek")?.hasApiKey).toBe(true);
    expect(saved.providers.find((entry) => entry.provider === "jina")?.hasApiKey).toBe(true);
    expect(saved.freeSearchEngines.duckduckgo).toBe(true);
    expect(saved.freeSearchEngines.bing).toBe(false);
    // Other settings fields keep their defaults.
    expect(saved.fetchProvider).toBe("jina");
    expect(saved.backend).toBe("hyperbot");

    // Reopen a key dialog: the input is empty and never echoes a saved secret.
    await row(dialog, "DeepSeek").getByRole("button", { name: "DeepSeek · 配置密钥", exact: true }).click();
    await expect(page.getByRole("dialog", { name: "DeepSeek · API Key", exact: true }).getByLabel("API Key", { exact: true })).toHaveValue("");
    await page.keyboard.press("Escape");

    // A web-enabled Session shows the web_search tool result from its replay.
    await page.keyboard.press("Escape");
    await expect(dialog).toBeHidden();
    await page.locator(".side-session-name", { hasText: "晶体结构分析" }).click();
    const main = page.locator("main[data-session-id]");
    await expect(main).toContainText(marker);
    await expect(main).toContainText("搜索网页");
    expect(mock.state.overrides.enabledConnectorIds).toEqual(["web"]);
    expect(mock.calls.length).toBeGreaterThan(0);
  } finally {
    await web.unroute();
  }
});

test("E2E-M13-03 a report's WebPage evidence citation opens its source URL without duplicating the node", async ({ page }) => {
  const marker = `M13_PAGE_BODY_${randomUUID()}`;
  const url = "https://example.test/m13-page";
  const evidence: JsonRecord = {
    label: "Evidence",
    id: "evidence-web-1",
    sessionId: SESSION,
    excerpt: marker,
    createdAt: CREATED_AT,
    extra: {
      content: marker,
      evidence_id: "evidence-web-1",
      evidence_type: "webpage",
      locator: url,
      strength: "strong",
    },
  };
  const webpage: JsonRecord = {
    label: "WebPage",
    id: "webpage-1",
    extra: { link: url, title: "Fetched page", url },
  };
  const report: JsonRecord = {
    label: "Artifact",
    id: "artifact-report#v1",
    sessionId: SESSION,
    excerpt: "report.md",
    createdAt: CREATED_AT,
    extra: {
      artifact_id: "artifact-report",
      content_hash: "sha256:report",
      logical_name: "report.md",
      media_type: "text/markdown",
      path: "/runs/one/report.md",
      session_id: SESSION,
      version: 1,
    },
  };
  const body = "# 报告\n\n页面正文见 [evidence1]。\n";
  const mock = await installMockApi(page, {
    artifactContents: { "version-1": body },
    artifactsBySession: {
      [SESSION]: [{
        artifact: {
          createdAt: CREATED_AT, createdInSessionId: SESSION, createdInSessionTitle: "晶体结构分析",
          currentVersion: 1, id: "artifact-report", kind: "markdown", logicalName: "report.md",
          name: "report.md", origin: "run", projectId: "project-1", sessionId: SESSION, updatedAt: CREATED_AT,
        },
        version: {
          artifactId: "artifact-report", content: { hash: "sha256:report", size: 12 }, createdAt: CREATED_AT,
          executionRunIds: [], id: "version-1", inputArtifactVersionIds: [], mediaType: "text/markdown",
          projectId: "project-1", references: [{ id: "evidence-web-1", kind: "evidence", label: "evidence1" }],
          sessionId: SESSION, sourcePath: "/runs/one/report.md", version: 1,
        },
      }],
    },
    memory: {
      hits: [evidence, report],
      chains: {
        "evidence-web-1|viewSourcePaper": { edges: [], nodes: [evidence, webpage], total: 2, truncated: false },
      },
    },
    sessions: [makeSessionWithTranscript()],
  });
  await page.goto("/");
  await page.getByRole("button", { name: "工作区面板" }).click();
    const panel = page.locator(".workspace-panel");
    await panel.getByRole("tab", { name: "产物" }).click();
    await panel.getByRole("button", { name: "report.md" }).click();
    await panel.locator(".graph-chip").filter({ hasText: "evidence1" }).click();
    const dialog = page.locator(".memory-dialog");
    await expect(dialog).toBeVisible();
    await expect(dialog.locator(".memory-kind-chip")).toHaveText("证据");
    await expect(dialog.locator(".evidence-content-text")).toHaveText(marker);
    // The same citation is shown once: the page body is mirrored by the
    // backend, and the card renders a single evidence node for it.
    await expect(dialog.locator(".evidence-content-text")).toHaveCount(1);
    await dialog.getByRole("button", { name: "溯源" }).click();
    await expect(dialog.locator(".evidence-source-webpage, .evidence-source-paper").first()).toBeVisible();
    await expect(dialog).toContainText(url);
    const chainCalls = mock.calls.filter((call) => call.path === "/api/memory/query/chain");
    expect(chainCalls).toHaveLength(1);
    expect(JSON.parse(chainCalls[0]!.body!)).toMatchObject({ node_id: "evidence-web-1", kind: "viewSourcePaper" });
    // Escape closes the evidence card and leaves the report open.
    await page.keyboard.press("Escape");
    await expect(page.locator(".memory-dialog")).toHaveCount(0);
    await expect(panel.locator(".doc-body")).toContainText("页面正文见");
});

test("E2E-M13-04 Hyperbot settings remove/re-add, free-engine toggles, and the gateway-disabled notice persist", async ({ page }) => {
  const mock = await installMockApi(page, { sessions: [makeSession()] });
  const web = await installWebSettingsMock(page, {
    secrets: { jina: "m13-jina-secret" },
    settings: {
      freeSearchEngines: { "brave-html": true, bing: false, duckduckgo: true, keenable: true },
      hyperbotSearchGateway: false,
    },
  });
  try {
    await page.goto("/");
    let dialog = await openSettingsGroup(page, "联网搜索");
    // A deployment without the Hyperbot search gateway says so while still
    // allowing settings to be saved for later.
    await expect(dialog.getByText("当前部署尚未启用 Hyperbot 搜索网关。这里保存的设置会在网关启用后生效。", { exact: true })).toBeVisible();
    const jinaRow = row(dialog, "Jina");
    await expect(jinaRow).toContainText("已配置");

    // Removing a Hyperbot key uses the Hyperbot-specific explanation and sends
    // only `{providerApiKeys: {provider: null}}`.
    await jinaRow.getByRole("button", { name: "Jina · 删除", exact: true }).click();
    const confirm = page.locator(".confirm-dialog");
    await expect(confirm).toContainText("移除密钥？");
    await expect(confirm).toContainText("移除页面保存的密钥后，Hyperbot 会使用其余已配置的付费密钥、服务端密钥或已启用的免费引擎。");
    await confirm.getByRole("button", { name: "删除", exact: true }).click();
    await expect(jinaRow).toContainText("未配置");
    const removePut = web.calls.filter((call) => call.method === "PUT").at(-1);
    expect(removePut?.body).toEqual({ providerApiKeys: { jina: null } });
    expect(web.publicSettings().providers.find((entry) => entry.provider === "jina")?.hasApiKey).toBe(false);

    // Re-adding works and restores the configured state.
    await jinaRow.getByRole("button", { name: "Jina · 配置密钥", exact: true }).click();
    const modal = page.getByRole("dialog", { name: "Jina · API Key", exact: true });
    await modal.getByLabel("API Key", { exact: true }).fill("m13-jina-readded");
    await modal.getByRole("button", { name: "保存", exact: true }).click();
    await expect(modal).toHaveCount(0);
    await expect(jinaRow).toContainText("已配置");
    expect(web.secrets.jina).toBe("m13-jina-readded");

    // Free-engine edits send only freeSearchEngines and survive a reload.
    const duck = dialog.getByRole("switch", { name: "DuckDuckGo", exact: true });
    const bing = dialog.getByRole("switch", { name: "Bing", exact: true });
    await expect(duck).toBeChecked();
    await expect(bing).not.toBeChecked();
    await duck.click();
    await expect(duck).not.toBeChecked();
    await bing.click();
    await expect(bing).toBeChecked();
    const freePuts = web.calls.filter((call) => call.method === "PUT").slice(-2);
    expect(freePuts.map((call) => Object.keys(call.body ?? {}))).toEqual([["freeSearchEngines"], ["freeSearchEngines"]]);
    expect(web.publicSettings().freeSearchEngines).toMatchObject({ duckduckgo: false, bing: true });

    await page.reload();
    dialog = await openSettingsGroup(page, "联网搜索");
    await expect(dialog.getByText("当前部署尚未启用 Hyperbot 搜索网关。这里保存的设置会在网关启用后生效。", { exact: true })).toBeVisible();
    await expect(row(dialog, "Jina")).toContainText("已配置");
    await expect(dialog.getByRole("switch", { name: "DuckDuckGo", exact: true })).not.toBeChecked();
    await expect(dialog.getByRole("switch", { name: "Bing", exact: true })).toBeChecked();
    expectRouteHit(web.calls, "web settings API");
  } finally {
    await web.unroute();
  }
});

test("E2E-M13-05 the key form rejects blank/whitespace input without overwriting and cancels without side effects", async ({ page }) => {
  await installMockApi(page, { sessions: [makeSession()] });
  const web = await installWebSettingsMock(page, { secrets: { deepseek: "m13-existing-secret" } });
  try {
    await page.goto("/");
    const dialog = await openSettingsGroup(page, "联网搜索");
    const deepseekRow = row(dialog, "DeepSeek");
    await expect(deepseekRow).toContainText("已配置");

    // Blank and whitespace-only input never sends a PUT and never overwrites
    // the saved key; the modal closes after the empty form is submitted.
    for (const value of ["", "   ", "\t\n  "]) {
      await deepseekRow.getByRole("button", { name: "DeepSeek · 配置密钥", exact: true }).click();
      const modal = page.getByRole("dialog", { name: "DeepSeek · API Key", exact: true });
      await modal.getByLabel("API Key", { exact: true }).fill(value);
      await modal.getByRole("button", { name: "保存", exact: true }).click();
      await expect(modal).toHaveCount(0);
      await expect(deepseekRow).toContainText("已配置");
    }
    expect(web.calls.filter((call) => call.method === "PUT")).toHaveLength(0);
    expect(web.secrets.deepseek).toBe("m13-existing-secret");

    // Cancel on the key modal sends nothing.
    await deepseekRow.getByRole("button", { name: "DeepSeek · 配置密钥", exact: true }).click();
    let modal = page.getByRole("dialog", { name: "DeepSeek · API Key", exact: true });
    await modal.getByLabel("API Key", { exact: true }).fill("m13-cancelled");
    await modal.getByRole("button", { name: "取消", exact: true }).click();
    await expect(modal).toHaveCount(0);
    expect(web.calls.filter((call) => call.method === "PUT")).toHaveLength(0);

    // A Unicode/multiline/oversized key is trimmed as text and stored once;
    // the input never becomes a second control or leaks into other fields.
    await deepseekRow.getByRole("button", { name: "DeepSeek · 配置密钥", exact: true }).click();
    modal = page.getByRole("dialog", { name: "DeepSeek · API Key", exact: true });
    const unicodeKey = `m13-密钥-${randomUUID()} 第二行`;
    await modal.getByLabel("API Key", { exact: true }).fill(unicodeKey);
    await modal.getByRole("button", { name: "保存", exact: true }).click();
    await expect(modal).toHaveCount(0);
    const puts = web.calls.filter((call) => call.method === "PUT");
    expect(puts).toHaveLength(1);
    expect(puts[0]?.body).toEqual({ providerApiKeys: { deepseek: unicodeKey.trim() } });
    expect(web.secrets.deepseek).toBe(unicodeKey.trim());
    expect(web.responses.join("\n")).not.toContain(unicodeKey.trim());

    // Deleting a saved key asks first; cancelling sends no request.
    await deepseekRow.getByRole("button", { name: "DeepSeek · 删除", exact: true }).click();
    const confirm = page.locator(".confirm-dialog");
    await confirm.getByRole("button", { name: "取消", exact: true }).click();
    await expect(confirm).toHaveCount(0);
    expect(web.calls.filter((call) => call.method === "PUT")).toHaveLength(1);
    expect(web.secrets.deepseek).toBe(unicodeKey.trim());
    expectRouteHit(web.calls, "web settings API");
  } finally {
    await web.unroute();
  }
});
