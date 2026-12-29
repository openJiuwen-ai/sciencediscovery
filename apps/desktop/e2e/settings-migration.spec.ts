// Copyright (C) 2026 Huawei Technologies Co., Ltd.
// SPDX-License-Identifier: Apache-2.0

/**
 * E2E-META
 * Purpose: Preserve Desktop settings and local connection behavior from the retired browser journeys.
 * Steps:
 *   1. Exercise local token entry, fragment handoff, and recovery from an authenticated read returning 401.
 *   2. Exercise degraded custom model setup, failed probes, and isolation of a late provider discovery response.
 *   3. Preserve a draft across legacy configuration polling and record independent refusals.
 *   4. Edit and test proxy settings at a narrow width without exposing the saved credential or committing an unsaved edit.
 * Environment: Desktop Chromium with the shared local Vite app and a per-page mocked control API.
 * Type: mocked
 * LLM: None. The control API returns synthetic connectivity results without contacting a provider.
 * WebSearch: None.
 * PaperSources: None.
 * MCP: Empty fixture catalog.
 * OtherExternal: None.
 * Credentials: Synthetic tokens and proxy credentials only.
 * CostSideEffects: Per-test browser state and in-memory fixture writes only.
 */

import { expect, test, type Page } from "@playwright/test";
import type { ConfigurationRequestView, ConnectorConfigurationRequest } from "@sciencediscovery/schema";
import { LOCALE_STORAGE_KEY } from "../src/state/storage.js";
import {
  GUIDE_STORAGE_KEY, TOKEN, TOKEN_STORAGE_KEY, installMockApi, makeSessionWithTranscript,
} from "./fixtures.js";

test.beforeEach(async ({ baseURL, context }) => {
  const origin = new URL(baseURL!).origin;
  await context.route(url => url.origin !== origin, route => route.abort("blockedbyclient"));
});

const authCopy = {
  en: {
    open: "Use a local access token", heading: "Connect to the local service",
    token: "Access credential", submit: "Continue",
  },
  "zh-CN": {
    open: "使用本地访问令牌", heading: "连接本地服务",
    token: "访问凭据", submit: "进入",
  },
};

async function seedBrowser(page: Page, locale: keyof typeof authCopy, token?: string) {
  await page.addInitScript(({ localeKey, localeValue, guideKey, tokenKey, initialToken }) => {
    localStorage.setItem(localeKey, localeValue);
    localStorage.setItem(guideKey, "1");
    if (initialToken && !sessionStorage.getItem("settings-migration-seeded")) {
      localStorage.setItem(tokenKey, initialToken);
      sessionStorage.setItem("settings-migration-seeded", "1");
    }
  }, { localeKey: LOCALE_STORAGE_KEY, localeValue: locale, guideKey: GUIDE_STORAGE_KEY,
    tokenKey: TOKEN_STORAGE_KEY, initialToken: token });
}

async function openSettings(page: Page, group: string, name = "设置") {
  await page.getByRole("button", { name, exact: true }).click();
  const dialog = page.getByRole("dialog", { name, exact: true });
  await dialog.getByRole("button", { name: group, exact: true }).click();
  return dialog;
}

function authGate(page: Page, locale: keyof typeof authCopy) {
  const copy = authCopy[locale];
  return {
    heading: page.getByRole("heading", { name: copy.heading, exact: true }),
    credential: page.getByLabel(copy.token, { exact: true }),
    submit: page.getByRole("button", { name: copy.submit, exact: true }),
    refusal: page.getByRole("alert").filter({ hasText: /secrets\/auth-token/ }),
  };
}

async function protectModelRead(page: Page, acceptedToken: () => string) {
  const statuses: number[] = [];
  await page.route("**/api/models", route => {
    if (route.request().method() !== "GET") return route.fallback();
    const accepted = route.request().headers().authorization === `Bearer ${acceptedToken()}`;
    statuses.push(accepted ? 200 : 401);
    return accepted ? route.fallback() : route.fulfill({ status: 401, json: { error: "Unauthorized" } });
  });
  return statuses;
}

test.describe("Desktop local credential migration", { tag: ["@mocked"] }, () => {
  for (const locale of ["en", "zh-CN"] as const) {
    test(`(${locale}) local token entry rejects once and saves a corrected credential`, async ({ page }) => {
      await seedBrowser(page, locale);
      const title = "Local connection fixture";
      await installMockApi(page, { sessions: [makeSessionWithTranscript({ title })] });
      const statuses = await protectModelRead(page, () => TOKEN);
      const gate = authGate(page, locale);

      await page.goto("/");
      await page.getByRole("button", { name: authCopy[locale].open, exact: true }).click();
      await expect(gate.heading).toBeVisible();
      await expect(gate.refusal).toHaveCount(0);
      await expect(gate.credential).toHaveAttribute("type", "password");
      await expect(gate.submit).toBeDisabled();
      await gate.credential.fill("wrong-local-fixture-token");
      await gate.submit.click();
      await expect(gate.refusal).toHaveCount(1);
      await expect(page.locator(".app-shell")).toHaveCount(0);
      await expect.poll(() => page.evaluate(key => localStorage.getItem(key), TOKEN_STORAGE_KEY)).toBeNull();

      await gate.credential.fill(`  ${TOKEN}  `);
      await gate.submit.click();
      await expect(page.locator(".task-head-title")).toHaveText(title);
      await page.reload();
      await expect(page.locator(".task-head-title")).toHaveText(title);
      await expect(gate.refusal).toHaveCount(0);
      expect(statuses.filter(status => status === 401)).toEqual([401]);
    });

    test(`(${locale}) a launch fragment replaces a stale local token and survives reload without a 401`, async ({ page }) => {
      await seedBrowser(page, locale, "stale-local-fixture-token");
      const title = "Launch fragment fixture";
      await installMockApi(page, { sessions: [makeSessionWithTranscript({ title })] });
      const statuses = await protectModelRead(page, () => TOKEN);

      let handoff = 0;
      const openLaunch = (token: string) => page.goto(`/?handoff=${++handoff}#${new URLSearchParams({ token, view: "workspace" })}`);
      await openLaunch(`  ${TOKEN}  `);
      await expect(page.locator(".task-head-title")).toHaveText(title);
      await expect(page).toHaveURL(/#view=workspace$/);
      expect(await page.evaluate(key => localStorage.getItem(key), TOKEN_STORAGE_KEY)).toBe(TOKEN);
      await page.reload();
      await expect(page.locator(".task-head-title")).toHaveText(title);
      expect(statuses.filter(status => status === 401)).toEqual([]);

      await openLaunch("invalid-local-fixture-token");
      await expect(authGate(page, locale).refusal).toHaveCount(1);
      await expect(page).toHaveURL(/#view=workspace$/);
      await openLaunch(TOKEN);
      await expect(page.locator(".task-head-title")).toHaveText(title);
      await expect(authGate(page, locale).refusal).toHaveCount(0);
      expect(statuses.filter(status => status === 401)).toEqual([401]);
    });

    test(`(${locale}) a background 401 recovers the original Desktop session`, async ({ page }) => {
      await seedBrowser(page, locale, TOKEN);
      const title = "Existing session before credential rotation";
      const session = makeSessionWithTranscript({ title });
      await installMockApi(page, { sessions: [session] });
      let acceptedToken = TOKEN;
      await protectModelRead(page, () => acceptedToken);
      let refusedPolls = 0;
      const path = `/api/sessions/${session.id}/configuration-requests`;
      await page.route(url => url.pathname === path, route => {
        if (route.request().headers().authorization === `Bearer ${acceptedToken}`) {
          // Pending historical metadata keeps the real Desktop polling hook active.
          return route.fulfill({ json: { items: [{
            id: "pending-legacy-web", sessionId: session.id, projectId: session.projectId,
            runId: "user-request:offline", connectorId: "web", connectorName: "Web",
            reason: "USER_REQUESTED_CONNECTOR", baselineConnectorIds: [],
            state: "awaiting_confirmation", createdAt: session.createdAt, updatedAt: session.updatedAt,
          }] } });
        }
        refusedPolls++;
        return route.fulfill({ status: 401, json: { error: "Unauthorized" } });
      });

      await page.goto("/");
      const card = page.locator("#configuration-request-pending-legacy-web");
      await expect(card).toBeVisible();
      acceptedToken = "replacement-local-fixture-token";
      const gate = authGate(page, locale);
      await expect(gate.heading).toBeVisible();
      await expect(gate.refusal).toHaveCount(1);
      expect(refusedPolls).toBeGreaterThan(0);
      await expect(page.locator(".toast-viewport .toast")).toHaveCount(0);
      await expect(page.locator(".app-shell")).toHaveCount(0);

      await gate.credential.fill(acceptedToken);
      await gate.submit.click();
      await expect(page.locator(".task-head-title")).toHaveText(title);
      await expect(card).toBeVisible();
      await expect(gate.refusal).toHaveCount(0);
      await expect(page.locator(".toast-viewport .toast")).toHaveCount(0);
    });
  }
});

test.describe("Desktop provider migration", { tag: ["@mocked"] }, () => {
  for (const failure of ["memory settings", "provider registry"] as const) {
    test(`custom model setup remains usable when ${failure} is unavailable`, async ({ page }) => {
      const registryUnavailable = failure === "provider registry";
      const models = [{ id: "original", model: "original", name: "Original model" }];
      await seedBrowser(page, "zh-CN", TOKEN);
      const mock = await installMockApi(page, {
        models,
        fail: { method: "GET", path: registryUnavailable ? "/api/providers" : "/api/memory/settings",
          status: 503, message: `Fixture ${failure} unavailable` },
      });
      if (!registryUnavailable) {
        await page.route("**/api/providers", route => route.request().method() === "GET"
          ? route.fulfill({ json: { providers: mock.state.providers, presets: [
            { id: "deepseek", name: "DeepSeek", baseUrl: "https://example.test/v1" },
          ] } })
          : route.fallback());
      }
      const registryResponse = page.waitForResponse(response =>
        response.request().method() === "GET" && new URL(response.url()).pathname === "/api/providers");
      await page.goto("/");
      expect((await registryResponse).status()).toBe(registryUnavailable ? 503 : 200);
      const settings = await openSettings(page, registryUnavailable ? "模型" : "科学记忆");
      if (!registryUnavailable) {
        await expect(settings.getByText("Fixture memory settings unavailable", { exact: true })).toBeVisible();
        await expect(settings.getByRole("button", { name: "重试", exact: true })).toBeVisible();
        await settings.getByRole("button", { name: "模型", exact: true }).click();
      }
      await settings.getByRole("button", { name: "添加模型", exact: true }).click();
      const form = page.getByRole("dialog", { name: "添加模型", exact: true });
      const provider = form.getByRole("button", { name: "服务商类型", exact: true });
      if (!registryUnavailable) {
        await expect(provider).toContainText("DeepSeek");
        await provider.click();
        await page.getByRole("option", { name: /自定义/ }).click();
      }
      await expect(provider).toContainText("自定义");
      await expect(form.getByRole("button", { name: "接口协议", exact: true })).toBeVisible();
      await form.getByLabel("基础URL").fill("https://custom-fixture.example.test/v1");
      await form.getByLabel("API key").fill("synthetic-provider-key");
      await form.getByPlaceholder("例如 deepseek-chat").fill("custom-fixture-model");
      expect(mock.state.models.map(model => model.id)).toEqual(["original"]);
      expect(mock.calls.filter(call => call.method === "POST" && call.path.endsWith("/test-connection"))).toEqual([]);

      await form.getByRole("button", { name: "测试连接", exact: true }).click();
      await expect(form.locator(".test-result")).toContainText("连接成功");
      expect(mock.state.providers).toEqual([]);
      await form.getByRole("button", { name: "保存", exact: true }).click();
      await expect(form).toBeHidden();
      await expect(settings.locator(".model-row").filter({ hasText: "custom-fixture-model" })).toBeVisible();
      expect(mock.state.models.map(model => model.model)).toEqual(["original", "custom-fixture-model"]);
      expect(mock.state.providers).toEqual([expect.objectContaining({
        baseUrl: "https://custom-fixture.example.test/v1", apiProtocol: "openai-chat-completions",
      })]);
    });
  }
});

test("a rejected draft probe for a saved endpoint leaves the provider and default intact", { tag: "@mocked" }, async ({ page }) => {
  await seedBrowser(page, "zh-CN", TOKEN);
  const baseUrl = "https://saved-gateway.example.test/v1";
  const original = { id: "original-provider", baseUrl, name: "Saved gateway", hasApiToken: true, proxyPolicy: "none" };
  const model = { id: "original-model", model: "saved-model", name: "Saved gateway · saved-model", providerId: original.id };
  const mock = await installMockApi(page, {
    models: [model], providers: [original], overrides: { modelId: model.id },
    modelTest: { category: "authorization", message: "Fixture key rejected", ok: false },
  });
  await page.goto("/");
  const settings = await openSettings(page, "模型");
  const saved = settings.locator(".model-row").filter({ hasText: "saved-model" });
  await expect(saved).toContainText("主模型");
  await settings.getByRole("button", { name: "添加模型", exact: true }).click();
  const form = page.getByRole("dialog", { name: "添加模型", exact: true });
  await form.getByLabel("基础URL").fill(baseUrl);
  await form.getByLabel("API key").fill("invalid-synthetic-key");
  await form.getByPlaceholder("例如 deepseek-chat").fill("new-draft");
  await form.getByRole("button", { name: "测试连接", exact: true }).click();
  await expect(form.locator(".test-result")).toContainText("Fixture key rejected");
  await expect(form.getByPlaceholder("例如 deepseek-chat")).toHaveValue("new-draft");
  await form.getByRole("button", { name: "取消", exact: true }).click();
  await page.getByRole("dialog", { name: "放弃未保存的修改？", exact: true })
    .getByRole("button", { name: "放弃", exact: true }).click();
  await expect(form).toBeHidden();

  const writes = mock.calls.filter(call => call.method !== "GET" && /^\/api\/(providers|models|settings)(\/|$)/.test(call.path));
  expect(writes.map(call => [call.method, call.path])).toEqual([["POST", "/api/providers/test-connection"]]);
  expect(JSON.parse(writes[0]!.body!)).toMatchObject({ baseUrl, model: "new-draft", proxyPolicy: "none" });
  expect(mock.state.providers).toEqual([original]);
  expect(mock.state.models).toEqual([model]);
  expect(mock.state.overrides.modelId).toBe(model.id);
  await expect(saved).toContainText("主模型");
});

test("late discovery from another provider cannot change the open model picker or its write target", { tag: "@mocked" }, async ({ page }) => {
  await seedBrowser(page, "en", TOKEN);
  const providers = ["A", "B"].map(id => ({
    id, name: `Provider ${id}`, baseUrl: `https://gateway-${id.toLowerCase()}.example.test/v1`, hasApiToken: true,
  }));
  const models = providers.map(provider => ({
    id: `saved-${provider.id}`, model: `original-${provider.id}`,
    name: `${provider.name} · original-${provider.id}`, providerId: provider.id,
  }));
  const mock = await installMockApi(page, { models, providers });
  const delayed = Promise.withResolvers<void>();
  const started = Promise.withResolvers<void>();
  await page.route(url => /^\/api\/providers\/[AB]\/models$/.test(url.pathname), async route => {
    const id = new URL(route.request().url()).pathname.split("/")[3]!;
    if (id === "A") {
      started.resolve();
      await delayed.promise;
    }
    await route.fulfill({ json: { models: [{ id: `alternate-${id}` }], fetchedAt: "2026-10-01T08:00:00.000Z" } });
  });
  const writes: { id: string; model: string }[] = [];
  await page.route(url => /^\/api\/models\/saved-[AB]$/.test(url.pathname), route => {
    const id = new URL(route.request().url()).pathname.split("/").at(-1)!;
    const model = mock.state.models.find(entry => entry.id === id)!;
    const input = route.request().postDataJSON();
    writes.push({ id, model: input.model });
    Object.assign(model, { model: input.model, name: input.name });
    return route.fulfill({ json: model });
  });
  try {
    await page.goto("/");
    const settings = await openSettings(page, "Models", "Settings");
    const row = (id: string) => settings.getByRole("region", { name: `Provider ${id}`, exact: true }).locator(".model-row");
    await row("A").locator(".model-row-main").click();
    await started.promise;
    await row("B").locator(".model-row-main").click();
    const picker = row("B").locator(".list-select-trigger");
    await expect(picker).toBeEnabled();
    const lateResponse = page.waitForResponse(response => new URL(response.url()).pathname === "/api/providers/A/models");
    delayed.resolve();
    expect(await (await lateResponse).finished()).toBeNull();

    await picker.click();
    await expect(page.getByRole("option", { name: "alternate-A", exact: true })).toHaveCount(0);
    await page.getByRole("option", { name: "alternate-B", exact: true }).click();
    await expect(row("B").locator(".model-row-name")).toHaveText("alternate-B");
    await expect(row("A").locator(".model-row-name")).toHaveText("original-A");
    expect(writes).toEqual([{ id: "saved-B", model: "alternate-B" }]);
  } finally {
    delayed.resolve();
  }
});

test("narrow proxy settings test the saved route without committing an unsaved edit", { tag: "@mocked" }, async ({ page }) => {
  await seedBrowser(page, "en", TOKEN);
  await installMockApi(page);
  const url = "http://synthetic-user:synthetic-proxy-secret@127.0.0.1:1/";
  const proxies = {
    defaultPolicy: "proxy:custom", noProxy: "localhost,.example.test",
    servers: [{ id: "custom", kind: "custom_url", name: "Fixture proxy", hasUrl: true, url }],
  };
  const writes: string[] = [];
  const probes: { method: string; body: unknown }[] = [];
  await page.route("**/api/proxy/settings", route => {
    if (route.request().method() === "GET") return route.fulfill({ json: proxies });
    writes.push(route.request().method());
    return route.fulfill({ status: 500, json: { error: "Unexpected settings write" } });
  });
  await page.route("**/api/proxy/servers/custom", route => {
    writes.push(route.request().method());
    return route.fulfill({ status: 500, json: { error: "Unexpected proxy write" } });
  });
  await page.route("**/api/proxy/test", route => {
    probes.push({ method: route.request().method(), body: route.request().postDataJSON() });
    return route.fulfill({ json: { ok: false, message: "Fixture connection refused", elapsedMs: 5 } });
  });
  await page.route("**/api/mcp/proxy-policies", route => route.fulfill({ json: { policies: {} } }));
  await page.route("**/api/web/settings", route => route.fulfill({ json: { webBackend: "native", proxyPolicy: "inherit" } }));
  await page.setViewportSize({ width: 600, height: 900 });
  await page.goto("/");
  const settings = await openSettings(page, "Network proxies", "Settings");
  await expect(settings.getByRole("heading", { name: "Global settings", exact: true })).toBeVisible();
  await expect(settings.getByRole("heading", { name: "Proxy servers", exact: true })).toBeVisible();
  const webPolicy = settings.getByRole("button", { name: "Built-in Web search and reading", exact: true });
  await expect(webPolicy).toHaveAttribute("data-value", "inherit");
  await expect(settings).not.toContainText("synthetic-proxy-secret");
  const proxyRow = settings.locator(".proxy-server-row").filter({
    has: page.getByText("Fixture proxy", { exact: true }),
  });
  await proxyRow.getByRole("button", { name: "Fixture proxy · Edit", exact: true }).click();
  const modal = page.getByRole("dialog", { name: "Edit · Fixture proxy", exact: true });
  const field = modal.getByRole("textbox", { name: "Proxy URL", exact: true });
  await expect(field).toHaveValue("");
  await field.fill("http://127.0.0.1:2/");
  await modal.getByRole("button", { name: "Cancel", exact: true }).click();
  await expect(modal).toBeHidden();
  const probe = settings.getByRole("button", { name: "Test connection", exact: true });
  await probe.click();
  const status = proxyRow.getByRole("status");
  await expect(status).toContainText("Connection failed");
  await expect(status).toContainText("Fixture connection refused");
  await expect(probe).toBeEnabled();
  expect(probes).toEqual([{ method: "POST", body: { mode: "url", url, noProxy: proxies.noProxy } }]);
  expect(writes).toEqual([]);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1)).toBe(true);
});

// The Store/API historical apply and dismiss flows are already exercised by
// test/api/desktop-legacy-configuration.mjs. This fixture isolates their
// coexistence with an actively edited generic proposal in the renderer.
for (const locale of ["en", "zh-CN"] as const) {
  test(`(${locale}) a timeout draft survives unchanged historical polling and refuses both proposals independently`,
    { tag: "@mocked" }, async ({ page }) => {
      await seedBrowser(page, locale, TOKEN);
      const session = makeSessionWithTranscript({ title: "Historical configuration fixture" });
      const mock = await installMockApi(page, { sessions: [session] });
      const before = structuredClone({ models: mock.state.models, overrides: mock.state.overrides });
      const path = `/api/sessions/${session.id}/configuration-requests`;
      let generic: ConfigurationRequestView = {
        id: "timeout-review", sessionId: session.id, projectId: session.projectId,
        revision: 1, stateVersion: 1, schemaVersion: 1, adapterVersion: 1,
        capabilityId: "timeouts.configure", state: "awaiting_confirmation", scope: { kind: "global" },
        reason: { code: "CONFIGURATION_REQUIRED", message: "Review a timeout change" },
        fields: [
          { id: "runnerExecTimeoutMs", label: "Runner execution timeout (ms)", kind: "number", required: false, value: 90000 },
          { id: "gatewayIdleTimeoutMs", label: "Gateway idle timeout (ms)", kind: "number", required: false, value: 120000 },
        ],
        changes: [{ field: "runnerExecTimeoutMs", before: "0", after: "90000" }],
        impact: { resourceLocation: "Deployment system settings", effectiveScope: "Every session", message: "Existing runs keep their timeouts." },
        activation: { mode: "next_run", state: "not_requested" }, resumption: { state: "not_requested" },
        verificationPlan: { targets: [], actions: [], maxRequests: 0, mayCharge: false },
        previewDigest: "sha256:initial", allowedActions: ["preview", "apply", "dismiss"],
        createdAt: session.createdAt, updatedAt: session.updatedAt,
      };
      let legacy: ConnectorConfigurationRequest = {
        id: "legacy-web", sessionId: session.id, projectId: session.projectId, runId: "user-request:historical",
        connectorId: "web", connectorName: "Web", reason: "USER_REQUESTED_CONNECTOR",
        baselineConnectorIds: [], state: "awaiting_confirmation", createdAt: session.createdAt, updatedAt: session.updatedAt,
      };
      const writes: { path: string; body: unknown }[] = [];
      await page.route(url => url.pathname === path || url.pathname.startsWith(path + "/"), route => {
        const request = route.request();
        const operation = new URL(request.url()).pathname.slice(path.length);
        if (operation === "" && request.method() === "GET") return route.fulfill({ json: { items: [generic, legacy] } });
        const body = request.postDataJSON();
        writes.push({ path: operation, body });
        if (operation === "/timeout-review/preview" && body.expectedRevision === generic.revision) {
          const value = body.values.runnerExecTimeoutMs;
          generic = { ...generic, revision: 2, stateVersion: 2, previewDigest: "sha256:reviewed",
            fields: generic.fields.map(field => field.id === "runnerExecTimeoutMs" ? { ...field, value } : field),
            changes: [{ field: "runnerExecTimeoutMs", before: "0", after: String(value) }] };
          return route.fulfill({ json: generic });
        }
        if (operation === "/timeout-review/decision" && body.decision === "dismiss" &&
            body.revision === generic.revision && body.previewDigest === generic.previewDigest) {
          generic = { ...generic, state: "dismissed", stateVersion: 3, allowedActions: [] };
          return route.fulfill({ json: generic });
        }
        if (operation === "/legacy-web/decision" && body.decision === "dismiss") {
          legacy = { ...legacy, state: "dismissed" };
          return route.fulfill({ json: legacy });
        }
        return route.fulfill({ status: 409, json: { error: "Unexpected configuration mutation" } });
      });

      await page.setViewportSize({ width: 1440, height: 1000 });
      await page.goto("/");
      const card = page.locator("#configuration-request-timeout-review");
      const historical = page.locator("#configuration-request-legacy-web");
      const input = card.locator('input[name="runnerExecTimeoutMs"]');
      const confirm = card.getByRole("button", { name: locale === "en" ? "Confirm" : "确认", exact: true });
      await expect(historical).toBeVisible();
      await expect(input).toHaveValue("90000");
      await input.fill("");
      const pending = structuredClone({ items: [generic, legacy] });
      for (let count = 0; count < 2; count++) {
        const response = await page.waitForResponse(response => response.request().method() === "GET" &&
          new URL(response.url()).pathname === path);
        expect(await response.json()).toEqual(pending);
      }
      await expect(input).toHaveValue("");
      await expect(input).toBeFocused();
      await expect(confirm).toBeDisabled();
      expect(writes).toEqual([]);

      await page.setViewportSize({ width: 390, height: 844 });
      await input.scrollIntoViewIfNeeded();
      await expect(input).toBeInViewport();
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1)).toBe(true);
      await input.fill("93000");
      await expect(confirm).toBeEnabled();
      expect(writes).toEqual([{ path: "/timeout-review/preview", body: {
        expectedRevision: 1, values: { runnerExecTimeoutMs: 93000, gatewayIdleTimeoutMs: 120000 },
      } }]);

      await card.getByRole("button", { name: locale === "en" ? "Cancel" : "取消", exact: true }).click();
      await expect(card).toHaveCount(0);
      await historical.getByRole("button", { name: locale === "en" ? "Not now" : "暂不配置", exact: true }).click();
      await expect(historical).toHaveCount(0);
      await page.reload();
      await expect(page.locator(".conversation-configuration-record")).toHaveCount(2);
      await expect(card).toHaveCount(0);
      await expect(historical).toHaveCount(0);
      expect(writes.slice(1)).toEqual([
        { path: "/timeout-review/decision", body: { decision: "dismiss", revision: 2, previewDigest: "sha256:reviewed" } },
        { path: "/legacy-web/decision", body: { decision: "dismiss" } },
      ]);
      expect(mock.calls.filter(call => call.method !== "GET" &&
        (/settings|\/runs$|\/messages$/.test(call.path)))).toEqual([]);
      expect({ models: mock.state.models, overrides: mock.state.overrides }).toEqual(before);
    });
}
