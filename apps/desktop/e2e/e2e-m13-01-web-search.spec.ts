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
 * Purpose: Deterministic auxiliary regression for the Hyperbot web-search key form and the search-gateway input
 *   boundary (final-case JSON E2E-M13-05); this is NOT Windows acceptance evidence.
 * Steps:
 *   1. Reject blank/whitespace key submissions and cancels without overwriting or sending requests.
 *   2. Save a Unicode/multiline key trimmed once and keep deletion confirmation side-effect free.
 *   3. Reject malformed settings payloads through the mocked settings API.
 *   4. Exercise the loopback search-gateway contract fixture: missing/wrong bearer 401, invalid query/count 400
 *      and zero provider calls, plus a legal boundary request.
 * Environment: Isolated Desktop Vite app with deterministic local API mocks; the search-gateway boundary runs a
 *   loopback contract fixture in-process and counts provider calls.
 * Type: mocked
 * LLM: none; deterministic fixture transcripts.
 * WebSearch: local mocked settings and an in-process loopback search-gateway fixture; no external network.
 * PaperSources: none
 * MCP: none
 * OtherExternal: an ephemeral loopback HTTP server bound by this spec.
 * Credentials: synthetic per-test keys only; never printed.
 * CostSideEffects: isolated browser state and in-process temporary server only.
 *
 * Final-case mapping: auxiliary E2E-M13-05 (realRequired=false). Windows acceptance for these boundaries lives in
 * E2E-M13-WIN-02 (packaged-m13-01-websearch-test.spec.ts); the real gateway handler is covered by services/api
 * tests. Native TTL/fetchProvider are API robustness assertions only and are never asserted as HyperBot search
 * requirements.
 */
import { randomUUID } from "node:crypto";

import { expect, test } from "@playwright/test";
import {
  TOKEN,
  TOKEN_STORAGE_KEY,
  installMockApi,
  makeSession,
} from "./fixtures.js";
import {
  expectRouteHit,
  installWebSettingsMock,
  openSettingsGroup,
  startHyperbotSearchGatewayFixture,
} from "./m13-fixtures.js";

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

test("E2E-M13-05 Hyperbot key form and search-gateway input boundaries are rejected without side effects", async ({ page }) => {
  await installMockApi(page, { sessions: [makeSession()] });
  const web = await installWebSettingsMock(page, { secrets: { deepseek: "m13-existing-secret" } });
  const gatewayToken = `m13-gateway-${randomUUID()}`;
  const gateway = await startHyperbotSearchGatewayFixture(gatewayToken);
  try {
    await page.goto("/");
    const dialog = await openSettingsGroup(page, "联网搜索");
    const deepseekRow = row(dialog, "DeepSeek");
    await expect(deepseekRow).toContainText("已配置");

    // Blank and whitespace-only input never sends a PUT and never overwrites the saved key.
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

    // Unicode/multiline key is trimmed as text and stored once without ever reaching responses.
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

    // Settings API rejects malformed payloads without altering the stored public view.
    const rejected = await page.evaluate(async () => {
      const response = await fetch("/api/web/settings", {
        body: JSON.stringify({ unknownSetting: true }),
        headers: { authorization: "Bearer e2e-token", "content-type": "application/json" },
        method: "PUT",
      });
      return response.status;
    });
    expect(rejected).toBe(400);
    expect(web.publicSettings().providers.find((entry) => entry.provider === "deepseek")?.hasApiKey).toBe(true);
    expect(web.responses.join("\n")).not.toContain(unicodeKey.trim());
    expectRouteHit(web.calls, "web settings API");

    // Search gateway input boundary: auth and body validation reject before any provider call.
    const callGateway = (body: unknown, token: string | undefined) => fetch(gateway.url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        ...(token === undefined ? {} : { authorization: `Bearer ${token}` }),
      },
      body: JSON.stringify(body),
    });
    for (const token of [undefined, "wrong-token", "e2e-token"]) {
      const rejectedAuth = await callGateway({ count: 5, query: "ok" }, token);
      expect(rejectedAuth.status).toBe(401);
      await rejectedAuth.body?.cancel();
    }
    for (const body of [
      { count: 5, query: "" },
      { count: 5, query: "   " },
      { count: 5, query: "q".repeat(2_001) },
      { count: 0, query: "ok" },
      { count: 21, query: "ok" },
      { count: 1.5, query: "ok" },
      { count: "1", query: "ok" },
    ]) {
      const rejectedInput = await callGateway(body, gatewayToken);
      expect(rejectedInput.status, JSON.stringify(body).slice(0, 60)).toBe(400);
      await rejectedInput.body?.cancel();
    }
    expect(gateway.upstreamCalls, "invalid requests must not invoke any upstream provider").toEqual([]);

    const legal = await callGateway({ count: 1, query: "legal boundary" }, gatewayToken);
    expect(legal.status).toBe(200);
    const payload = await legal.json() as { results: Array<{ title: string }> };
    expect(payload.results[0]?.title).toBe("Loopback");
    expect(gateway.upstreamCalls).toEqual([{ provider: "duckduckgo" }]);

    // Native-only TTL/fetchProvider fields are exercised as API robustness, not HyperBot requirements.
    const nativeFields = await page.evaluate(async () => {
      const response = await fetch("/api/web/settings", {
        body: JSON.stringify({ searchCacheTtlSeconds: -1 }),
        headers: { authorization: "Bearer e2e-token", "content-type": "application/json" },
        method: "PUT",
      });
      return response.status;
    });
    expect(nativeFields).toBe(400);
  } finally {
    await gateway.close();
    await web.unroute();
  }
});
