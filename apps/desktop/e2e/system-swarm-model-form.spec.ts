// Copyright (C) 2026 Huawei Technologies Co., Ltd.
// SPDX-License-Identifier: Apache-2.0

/**
 * E2E-META
 * Purpose: Verify swarm model form through the Desktop product flow.
 * Steps:
 *   1. Verify that a successful Desktop draft probe is written only on save and the saved connection carries the first actual Swarm turn.
 *   2. Also verify that Escape dismisses the Desktop model list while preserving the draft and its Swarm model.
 * Environment: Desktop Chromium with a loopback Control API and an isolated Store. JiuwenSwarm is attached when the system fixture starts.
 * Type: mocked
 * LLM: Deterministic local model responses when a test sends a turn.
 * WebSearch: None.
 * PaperSources: None.
 * MCP: None.
 * OtherExternal: No external service calls required.
 * Credentials: Generated test credentials only.
 * CostSideEffects: Uses test-owned loopback services, app state and temporary files.
 */

import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import type { Locator, Page } from "@playwright/test";
import type { ModelProfile, ModelProvider, SessionDetail, SessionRun } from "@sciencediscovery/schema";
import { verifySwarmRuntime } from "../../../test/api/swarm-runtime.fixture.js";
import { expect, test as base, type Product } from "./system-fixture.js";

type ExampleProvider = {
  url: string;
  listing: Array<{ id: string; display_name?: string }>;
  listStatus: number;
  listKeys: Array<string | undefined>;
  requests: Array<{ stream: boolean; model: string; key?: string }>;
};
const reply = "Calibration from the configured gateway.";
const key = "owned-form-live-key";

const test = base.extend<{ providerWire: ExampleProvider }>({
  productEnvironment: [async ({}, use) => { await use({ SCIENCE_AGENT_EXECUTOR: "jiuwenswarm" }); }, { scope: "worker" }],
  providerWire: async ({ product }, use) => {
    const wire: ExampleProvider = { url: "", listing: [], listStatus: 200, listKeys: [], requests: [] };
    const server = createServer(async (request, response) => {
      if (request.method === "GET" && request.url?.endsWith("/models")) {
        wire.listKeys.push(request.headers.authorization);
        response.writeHead(wire.listStatus, { "content-type": "application/json" });
        response.end(JSON.stringify(wire.listStatus === 200 ? { data: wire.listing } : { error: { message: "Owned model listing temporarily unavailable" } }));
        return;
      }
      let raw = "";
      for await (const part of request) raw += part;
      const parsed = JSON.parse(raw) as { stream?: boolean; model: string };
      wire.requests.push({ stream: parsed.stream === true, model: parsed.model, key: request.headers.authorization });
      if (request.headers.authorization !== `Bearer ${key}`) {
        response.writeHead(401, { "content-type": "application/json" }).end('{"error":{"message":"Owned fixture refused this API key"}}');
        return;
      }
      if (!parsed.stream) {
        response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ choices: [{ message: { role: "assistant", content: reply }, finish_reason: "stop" }] }));
        return;
      }
      response.writeHead(200, { "content-type": "text/event-stream" }).end(
        `data: ${JSON.stringify({ id: "desktop-form-answer", choices: [{ index: 0, delta: { role: "assistant", content: reply }, finish_reason: null }] })}\n\ndata: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 3, completion_tokens: 5, total_tokens: 8 } })}\n\ndata: [DONE]\n\n`,
      );
    });
    await new Promise<void>(done => server.listen(0, "127.0.0.1", done));
    wire.url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
    try {
      await product.api("/api/settings", { modelId: product.model.id }, "PUT");
      await use(wire);
    } finally {
      server.closeAllConnections();
      await new Promise<void>(done => server.close(() => done()));
      await product.api("/api/settings", { modelId: product.model.id }, "PUT");
      for (const provider of await providerMatches(product, wire.url)) {
        await product.api(`/api/providers/${provider.id}`, { replacementModelId: null }, "DELETE");
      }
    }
  },
});
test.beforeAll(verifySwarmRuntime);
const tag = ["@category:st", "@status:external", "@isolation:global", "@os:linux", "@arch:amd64", "@arch:arm64", "@model:mock", "@mocked"];

const modelName = (form: Locator) => form.getByPlaceholder("e.g. deepseek-chat", { exact: true });
const probe = (form: Locator) => form.getByRole("button", { name: "Test connection", exact: true });
const save = (form: Locator) => form.getByRole("button", { name: "Save", exact: true });
const refresh = (form: Locator) => form.getByRole("button", { name: "Refresh list", exact: true });
const providerMatches = async (product: Product, url: string) => ((await product.api("/api/providers")).providers as ModelProvider[]).filter(row => row.baseUrl === url);
const modelMatches = async (product: Product, url: string) => (await product.api("/api/models") as ModelProfile[]).filter(row => row.baseUrl === url);

async function formFor(page: Page, settings: Locator, wire: ExampleProvider, model: string, token = key) {
  await settings.getByRole("button", { name: "Add model", exact: true }).click();
  const form = page.getByRole("dialog", { name: "Add model", exact: true });
  await form.getByLabel("Base URL", { exact: true }).fill(wire.url);
  await form.getByPlaceholder("Enter an API key", { exact: true }).fill(token);
  await modelName(form).fill(model);
  return form;
}

async function probePass(form: Locator) {
  await probe(form).click();
  await expect(form.locator(".test-result.is-ok")).toBeVisible();
}

async function sendFromDesktop(product: Product, page: Page, session: string, prompt: string, assistant: string) {
  const title = "Current model calibration chat";
  await product.api(`/api/sessions/${session}`, { title }, "PATCH");
  await page.reload();
  await page.locator(".side-session-name").filter({ hasText: title }).click();
  await expect(page.locator(".task-head-title")).toHaveText(title);
  await page.locator("#composer-textarea").fill(prompt);
  await page.getByRole("button", { name: "Send", exact: true }).click();
  const runs = async () => await product.api(`/api/sessions/${session}/runs`) as SessionRun[];
  await expect.poll(async () => (await runs()).find(row => row.prompt === prompt)?.status, { timeout: 45_000 }).toBe("completed");
  const record = (await runs()).find(row => row.prompt === prompt)!;
  const data = await product.api(`/api/sessions/${session}`) as SessionDetail;
  expect(data.messages.find(row => row.id === record.assistantMessageId)?.content).toBe(assistant);
  return record;
}

test("a successful Desktop draft probe is written only on save and the saved connection carries the first actual Swarm turn", { tag }, async ({ page, product, providerWire, openSettings, workspace }) => {
  const settings = await openSettings("Models");
  const form = await formFor(page, settings, providerWire, "optics-calibration");
  const apiProbes: string[] = [];
  page.on("request", request => {
    if (request.method() !== "POST") return;
    const path = new URL(request.url()).pathname;
    if (path === "/api/providers/test-connection" || /^\/api\/models\/[^/]+\/test$/u.test(path)) apiProbes.push(path);
  });
  await probePass(form);
  expect(await providerMatches(product, providerWire.url)).toEqual([]);
  expect(await modelMatches(product, providerWire.url)).toEqual([]);
  await save(form).click();
  await expect(form).toHaveCount(0);
  expect(apiProbes).toEqual(["/api/providers/test-connection"]);
  const models = await modelMatches(product, providerWire.url);
  expect(models).toHaveLength(1);
  const run = await sendFromDesktop(product, page, workspace.sessionId, "Confirm the configured optics model in an actual task.", reply);
  expect(run.settingsSnapshot.modelId).toBe(models[0]?.id);
  expect(providerWire.requests.filter(row => row.stream)).toEqual([{ stream: true, key: `Bearer ${key}`, model: "optics-calibration" }]);
});

test("editing the model after a tested Desktop draft probes the new model and Swarm uses the corrected model ID", { tag }, async ({ page, product, providerWire, openSettings, workspace }) => {
  const settings = await openSettings("Models");
  const form = await formFor(page, settings, providerWire, "draft-model");
  await probePass(form);
  const observed = page.waitForRequest(request => request.method() === "POST" && /^\/api\/models\/[^/]+\/test$/u.test(new URL(request.url()).pathname));
  await modelName(form).fill("confirmed-model");
  await expect(form.locator(".test-result")).toHaveCount(0);
  await save(form).click();
  await observed;
  await expect(form).toHaveCount(0);
  expect(new Set(providerWire.requests.filter(row => !row.stream).map(row => row.model))).toEqual(new Set(["draft-model", "confirmed-model"]));
  expect((await modelMatches(product, providerWire.url)).map(row => row.model)).toEqual(["confirmed-model"]);
  await sendFromDesktop(product, page, workspace.sessionId, "Use the confirmed model selected after the draft edit.", reply);
  expect(providerWire.requests.filter(row => row.stream).map(row => row.model)).toEqual(["confirmed-model"]);
});

test("closing a tested Desktop draft leaves the original global model connected to Swarm", { tag }, async ({ page, product, providerWire, openSettings, workspace }) => {
  const defaultBefore = (await product.api("/api/settings")).overrides.modelId;
  const settings = await openSettings("Models");
  const form = await formFor(page, settings, providerWire, "discarded-draft");
  await probePass(form);
  await form.getByRole("button", { name: "Cancel", exact: true }).click();
  const discard = page.getByRole("dialog", { name: "Discard the unsaved changes?", exact: true });
  await expect(discard).toBeVisible();
  await discard.getByRole("button", { name: "Discard", exact: true }).click();
  await expect(form).toHaveCount(0);
  expect(await providerMatches(product, providerWire.url)).toEqual([]);
  expect(await modelMatches(product, providerWire.url)).toEqual([]);
  expect((await product.api("/api/settings")).overrides.modelId).toBe(defaultBefore);
  const run = await sendFromDesktop(product, page, workspace.sessionId, "Continue with the existing model after closing the unused draft.", "Owned partial answer. Owned final answer.");
  expect(run.settingsSnapshot.modelId).toBe(defaultBefore);
  expect(providerWire.requests.every(row => row.stream === false)).toBe(true);
});

test("a failed saved connection can be corrected in the same form and Swarm uses the recovered credential", { tag }, async ({ page, product, providerWire, openSettings, workspace }) => {
  const settings = await openSettings("Models");
  const form = await formFor(page, settings, providerWire, "corrected-auth-model", "owned-bad-key");
  await save(form).click();
  await expect(form.locator(".test-result.is-fail")).toBeVisible();
  expect(providerWire.requests.some(row => row.key === "Bearer owned-bad-key")).toBe(true);
  const afterFailure = await modelMatches(product, providerWire.url);
  expect(afterFailure).toHaveLength(1);
  await form.getByPlaceholder("Enter an API key", { exact: true }).fill(key);
  await save(form).click();
  await expect(form).toHaveCount(0);
  expect((await providerMatches(product, providerWire.url))).toHaveLength(1);
  expect((await modelMatches(product, providerWire.url)).map(row => row.id)).toEqual([afterFailure[0]?.id]);
  const run = await sendFromDesktop(product, page, workspace.sessionId, "Submit a task with the repaired model credential.", reply);
  expect(run.settingsSnapshot.modelId).toBe(afterFailure[0]?.id);
  expect(providerWire.requests.filter(row => row.stream).map(row => row.key)).toEqual([`Bearer ${key}`]);
});

test("adding a model at an existing endpoint reuses the provider identity and its new key reaches the Swarm task", { tag }, async ({ page, product, providerWire, openSettings, workspace }) => {
  const preset = (await product.api("/api/providers")).presets[0];
  expect(preset).toBeTruthy();
  const old = await product.api("/api/providers", { name: "Saved laboratory gateway", baseUrl: providerWire.url,
    presetId: preset.id, apiProtocol: preset.apiProtocol, apiVariant: preset.apiVariant, apiToken: "owned-old-key" }) as ModelProvider;
  const seeded = await product.api(`/api/providers/${old.id}/models`, { model: "original-child", setGlobalDefault: false }) as ModelProfile;
  await page.reload();
  const settings = await openSettings("Models");
  await expect(settings.locator(".model-row").filter({ hasText: "original-child" })).toBeVisible();
  const form = await formFor(page, settings, providerWire, "additional-child");
  await probePass(form);
  await save(form).click();
  await expect(form).toHaveCount(0);
  const providers = await providerMatches(product, providerWire.url);
  expect(providers.map(row => ({ id: row.id, presetId: row.presetId }))).toEqual([{ id: old.id, presetId: old.presetId }]);
  const models = await modelMatches(product, providerWire.url);
  expect(models.find(row => row.model === "original-child")?.id).toBe(seeded.id);
  const additional = models.find(row => row.model === "additional-child");
  expect(additional?.providerId).toBe(old.id);
  const run = await sendFromDesktop(product, page, workspace.sessionId, "Use the additional model at the existing gateway.", reply);
  expect(run.settingsSnapshot.modelId).toBe(additional?.id);
  expect(providerWire.requests.filter(row => row.stream)).toEqual([{ stream: true, key: `Bearer ${key}`, model: "additional-child" }]);
});

test("Desktop auto-selects the only model from a real provider list and the Swarm turn reaches that ID", { tag }, async ({ page, product, providerWire, openSettings, workspace }) => {
  providerWire.listing = [{ id: "calibration-solo" }];
  const form = await formFor(page, await openSettings("Models"), providerWire, "");
  await refresh(form).click();
  await expect(modelName(form)).toHaveValue("calibration-solo");
  await expect(modelName(form)).toHaveAttribute("aria-expanded", "false");
  expect(await modelMatches(product, providerWire.url)).toEqual([]);
  await save(form).click();
  await expect(form).toHaveCount(0);
  await sendFromDesktop(product, page, workspace.sessionId, "Send the calibration to the only listed model.", reply);
  expect(providerWire.listKeys).toEqual([`Bearer ${key}`]);
  expect(providerWire.requests.filter(row => row.stream).map(row => row.model)).toEqual(["calibration-solo"]);
});

test("Desktop opens a multi-model provider list on refresh and commits the keyboard-selected ID into Swarm", { tag }, async ({ page, product, providerWire, openSettings, workspace }) => {
  providerWire.listing = [{ id: "alpha-calibration" }, { id: "beta-calibration" }, { id: "gamma-calibration" }];
  const form = await formFor(page, await openSettings("Models"), providerWire, "alpha-calibration");
  await refresh(form).click();
  const input = modelName(form);
  await expect(input).toHaveAttribute("aria-expanded", "true");
  await expect(page.getByRole("option", { name: /gamma-calibration/u })).toBeVisible();
  await input.press("End");
  const active = await input.getAttribute("aria-activedescendant");
  expect(active).toBeTruthy();
  await expect(page.locator(`[id=${JSON.stringify(active)}]`)).toContainText("gamma-calibration");
  await input.press("Enter");
  await expect(input).toHaveValue("gamma-calibration");
  await expect(input).toHaveAttribute("aria-expanded", "false");
  await save(form).click();
  await expect(form).toHaveCount(0);
  await sendFromDesktop(product, page, workspace.sessionId, "Dispatch the task with the keyboard-selected gamma model.", reply);
  expect(providerWire.requests.filter(row => row.stream).map(row => row.model)).toEqual(["gamma-calibration"]);
});

test("Desktop permits a typed model absent from discovery and sends it unchanged to Swarm after Tab closes the empty list", { tag }, async ({ page, product, providerWire, openSettings, workspace }) => {
  providerWire.listing = [{ id: "existing-a" }, { id: "existing-b" }];
  const form = await formFor(page, await openSettings("Models"), providerWire, "existing-a");
  await refresh(form).click();
  const input = modelName(form);
  await expect(input).toHaveAttribute("aria-expanded", "true");
  await input.fill("manual-spectral-model");
  await expect(page.getByText(/No model matches "manual-spectral-model"/u)).toBeVisible();
  await input.press("Tab");
  await expect(input).toHaveAttribute("aria-expanded", "false");
  await expect(input).toHaveValue("manual-spectral-model");
  await save(form).click();
  await expect(form).toHaveCount(0);
  await sendFromDesktop(product, page, workspace.sessionId, "Use the manually supplied calibration model.", reply);
  expect(providerWire.requests.filter(row => row.stream).map(row => row.model)).toEqual(["manual-spectral-model"]);
});

test("Desktop discovery failure keeps a hand-typed ID and enables the same draft to recover from the real provider", { tag }, async ({ page, product, providerWire, openSettings, workspace }) => {
  providerWire.listStatus = 401;
  const form = await formFor(page, await openSettings("Models"), providerWire, "kept-calibration-id");
  await refresh(form).click();
  await expect(form.locator(".test-result.is-fail")).toBeVisible();
  await expect(modelName(form)).toHaveValue("kept-calibration-id");
  expect(await providerMatches(product, providerWire.url)).toEqual([]);
  providerWire.listStatus = 200;
  providerWire.listing = [{ id: "recovered-calibration-id" }];
  await refresh(form).click();
  await expect(modelName(form)).toHaveValue("recovered-calibration-id");
  await expect(form.locator(".test-result.is-fail")).toHaveCount(0);
  await save(form).click();
  await expect(form).toHaveCount(0);
  await sendFromDesktop(product, page, workspace.sessionId, "Use the discovery result after the listing recovers.", reply);
  expect(providerWire.listKeys).toEqual([`Bearer ${key}`, `Bearer ${key}`]);
  expect(providerWire.requests.filter(row => row.stream).map(row => row.model)).toEqual(["recovered-calibration-id"]);
});

test("a successful empty Desktop discovery keeps the manually configured model available to Swarm", { tag }, async ({ page, product, providerWire, openSettings, workspace }) => {
  const form = await formFor(page, await openSettings("Models"), providerWire, "unlisted-calibration-model");
  await refresh(form).click();
  await expect(form.locator(".test-result.is-fail")).toBeVisible();
  await expect(modelName(form)).toHaveAttribute("aria-expanded", "false");
  await expect(modelName(form)).toHaveValue("unlisted-calibration-model");
  expect(await providerMatches(product, providerWire.url)).toEqual([]);
  await save(form).click();
  await expect(form).toHaveCount(0);
  const profiles = await modelMatches(product, providerWire.url);
  expect(profiles).toHaveLength(1);
  const run = await sendFromDesktop(product, page, workspace.sessionId, "Use the manual model when the provider publishes no catalog.", reply);
  expect(run.settingsSnapshot.modelId).toBe(profiles[0]?.id);
  expect(providerWire.requests.filter(row => row.stream).map(row => row.model)).toEqual(["unlisted-calibration-model"]);
});

test("a display-name filter selects the provider model ID for Swarm without putting the label on the wire", { tag }, async ({ page, product, providerWire, openSettings, workspace }) => {
  providerWire.listing = [
    { id: "ox-1", display_name: "Absorbance calibration" },
    { id: "ox-2", display_name: "Spectral calibration" },
  ];
  const form = await formFor(page, await openSettings("Models"), providerWire, "ox-1");
  await refresh(form).click();
  const input = modelName(form);
  await expect(input).toHaveAttribute("aria-expanded", "true");
  await input.fill("SPECTRAL");
  await expect(page.getByRole("option")).toHaveCount(1);
  await page.getByRole("option", { name: /Spectral calibration/u }).click();
  await expect(input).toHaveValue("ox-2");
  await expect(input).toHaveAttribute("aria-expanded", "false");
  await save(form).click();
  await expect(form).toHaveCount(0);
  await sendFromDesktop(product, page, workspace.sessionId, "Use the calibration model selected by its display name.", reply);
  expect(providerWire.requests.filter(row => row.stream).map(row => row.model)).toEqual(["ox-2"]);
});

test("Escape dismisses the Desktop model list while preserving the draft and its Swarm model", { tag }, async ({ page, product, providerWire, openSettings, workspace }) => {
  providerWire.listing = [{ id: "before-escape" }, { id: "after-escape" }];
  const form = await formFor(page, await openSettings("Models"), providerWire, "before-escape");
  await refresh(form).click();
  const input = modelName(form);
  await expect(input).toHaveAttribute("aria-expanded", "true");
  await input.press("ArrowDown");
  await input.press("Escape");
  await expect(form).toBeVisible();
  await expect(input).toHaveAttribute("aria-expanded", "false");
  await expect(input).toHaveValue("before-escape");
  await expect(input).toBeFocused();
  expect(await modelMatches(product, providerWire.url)).toEqual([]);
  await save(form).click();
  await expect(form).toHaveCount(0);
  await sendFromDesktop(product, page, workspace.sessionId, "Dispatch with the saved model after closing suggestions.", reply);
  expect(providerWire.requests.filter(row => row.stream).map(row => row.model)).toEqual(["before-escape"]);
});
