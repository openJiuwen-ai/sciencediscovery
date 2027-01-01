/**
 * E2E-META
 * Purpose: Verify the OAuth Client Secret input visibly says a stored secret is kept when left blank, and that blank/new-value saves use the existing payloads.
 * Steps:
 *   1. Open an OAuth MCP server with a stored client secret and read the Client Secret input without hovering the hint mark.
 *   2. Save the form with the field blank and verify the write keeps the stored secret.
 *   3. Reopen the server, type a new secret and verify the write replaces it; also check an OAuth server without a stored secret has no saved placeholder.
 * Environment: Isolated Desktop Vite app with deterministic local API mocks.
 * Type: mocked
 * LLM: none; model behavior is deterministic fixture data.
 * WebSearch: none
 * PaperSources: none
 * MCP: deterministic fixture responses only where the journey requires them.
 * OtherExternal: none
 * Credentials: fixture token only
 * CostSideEffects: in-memory browser fixture only
 */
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

import { expect, test, type Locator, type Page } from "@playwright/test";

import { installMockApi, TOKEN, TOKEN_STORAGE_KEY, type JsonRecord, type Mock } from "./fixtures.js";

const LOCALE_STORAGE_KEY = "sciencediscovery-desktop:locale";

function oauthServer(id: string, name: string, clientSecret: string | null): JsonRecord {
  return {
    args: [],
    authMode: "oauth",
    checkedAt: "2026-10-01T08:00:00.000Z",
    command: "",
    cwd: "",
    description: "OAuth fixture",
    durationMs: 4,
    enabled: false,
    env: {},
    headers: {},
    id,
    name,
    oauth: { clientId: "existing-client", clientMetadataUrl: "", clientSecret, scope: "tools:read" },
    sourceId: `custom-${id}`,
    status: "disabled",
    timeoutSeconds: 30,
    tools: [],
    transport: "http",
    url: "https://mcp.example/sse",
  };
}

function lastPut(mock: Mock, path: string): Record<string, unknown> {
  const call = [...mock.calls].reverse().find((entry) => entry.method === "PUT" && entry.path === path);
  expect(call, `missing PUT ${path}`).toBeDefined();
  return JSON.parse(call!.body!) as Record<string, unknown>;
}

async function openMcpSettings(page: Page, locale: "zh-CN" | "en"): Promise<Locator> {
  await page.addInitScript(([tokenKey, token, localeKey, language]) => {
    localStorage.setItem(tokenKey, token);
    localStorage.setItem(localeKey, language);
  }, [TOKEN_STORAGE_KEY, TOKEN, LOCALE_STORAGE_KEY, locale] as const);
  await page.goto("/");
  const settingsLabel = locale === "zh-CN" ? "设置" : "Settings";
  await page.getByRole("button", { name: settingsLabel, exact: true }).click();
  const settings = page.getByRole("dialog", { name: settingsLabel, exact: true });
  await page.locator(".rail").getByRole("button", { name: "MCP", exact: true }).click();
  return settings;
}

async function openServerEditor(page: Page, settings: Locator, name: string, locale: "zh-CN" | "en"): Promise<Locator> {
  const card = settings.locator(".mcp-server-card").filter({ hasText: name });
  const more = locale === "zh-CN" ? `${name}的更多操作` : `More actions for ${name}`;
  const edit = locale === "zh-CN" ? "编辑" : "Edit";
  await card.getByRole("button", { name: more, exact: true }).click();
  await card.getByRole("menuitem", { name: edit, exact: true }).click();
  return page.getByRole("dialog", { name: locale === "zh-CN" ? "编辑服务器" : "Edit server", exact: true });
}

function clientSecretInput(form: Locator): Locator {
  return form.locator(".settings-row").filter({ hasText: "Client Secret" }).locator('input[type="password"]');
}

test("stored OAuth client secret keeps a visible zh placeholder and preserves blank/new-value saves", { tag: "@mocked" }, async ({ page }) => {
  const mock = await installMockApi(page, {
    mcpServers: [
      oauthServer("mcp-1", "OAuth Stored", null),
      oauthServer("mcp-2", "OAuth Fresh", ""),
    ],
  });
  const settings = await openMcpSettings(page, "zh-CN");
  const save = { zh: "保存" };

  let form = await openServerEditor(page, settings, "OAuth Stored", "zh-CN");
  const stored = clientSecretInput(form);
  await expect(stored).toHaveValue("");
  await expect(stored).toHaveAttribute("placeholder", "已保存，留空沿用");
  await form.getByRole("button", { name: save.zh, exact: true }).click();
  await expect(form).toBeHidden();
  expect((lastPut(mock, "/api/mcp/servers/mcp-1").oauth as { clientSecret: unknown }).clientSecret).toBeNull();

  form = await openServerEditor(page, settings, "OAuth Stored", "zh-CN");
  await expect(clientSecretInput(form)).toHaveValue("");
  await expect(clientSecretInput(form)).toHaveAttribute("placeholder", "已保存，留空沿用");
  await clientSecretInput(form).fill("typed-new-secret");
  await form.getByRole("button", { name: save.zh, exact: true }).click();
  await expect(form).toBeHidden();
  expect((lastPut(mock, "/api/mcp/servers/mcp-1").oauth as { clientSecret: unknown }).clientSecret).toBe("typed-new-secret");

  form = await openServerEditor(page, settings, "OAuth Fresh", "zh-CN");
  await expect(clientSecretInput(form)).toHaveValue("");
  expect(await clientSecretInput(form).getAttribute("placeholder")).toBeNull();
});

test("stored OAuth client secret keeps its visible en placeholder while an unsaved one does not", { tag: "@mocked" }, async ({ page }) => {
  await installMockApi(page, {
    mcpServers: [
      oauthServer("mcp-1", "OAuth Stored", null),
      oauthServer("mcp-2", "OAuth Fresh", ""),
    ],
  });
  const settings = await openMcpSettings(page, "en");

  let form = await openServerEditor(page, settings, "OAuth Stored", "en");
  await expect(clientSecretInput(form)).toHaveValue("");
  await expect(clientSecretInput(form)).toHaveAttribute("placeholder", "Stored; leave blank to keep");
  await form.getByRole("button", { name: "Cancel", exact: true }).click();
  await expect(form).toBeHidden();

  form = await openServerEditor(page, settings, "OAuth Fresh", "en");
  await expect(clientSecretInput(form)).toHaveValue("");
  expect(await clientSecretInput(form).getAttribute("placeholder")).toBeNull();
});
