// Copyright (C) 2026 Huawei Technologies Co., Ltd.
// SPDX-License-Identifier: Apache-2.0
import { randomUUID } from "node:crypto";
import type { Locator, Page } from "@playwright/test";

import { verifySwarmRuntime } from "../../../test/api/swarm-runtime.fixture.js";
import { scriptedModel } from "../../../test/helpers/journeys.ts";
import { GUIDE_STORAGE_KEY, LOCALE_STORAGE_KEY, TOKEN_STORAGE_KEY } from "../src/state/storage.js";
import { expect, test as base, type Product } from "./system-fixture.js";

const test = base.extend({
  productEnvironment: [async ({}, use) => { await use({ SCIENCE_AGENT_EXECUTOR: "jiuwenswarm" }); }, { scope: "worker" }],
});
test.beforeAll(verifySwarmRuntime);

const tag = ["@isolation:global", "@category:st", "@os:linux", "@arch:amd64", "@model:mock", "@sandbox:bubblewrap", "@mocked"];
const LOCAL_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]"]);

type SpecialistState = { enabled?: boolean; id: string };
type Stub = Awaited<ReturnType<typeof scriptedModel>>;
type SessionRef = { id: string; projectId: string; title: string };

async function prepareDesktopPage(page: Page, product: Product): Promise<void> {
  await page.context().route("**/*", (route) => (
    LOCAL_HOSTS.has(new URL(route.request().url()).hostname) ? route.continue() : route.abort("blockedbyclient")
  ));
  await page.context().routeWebSocket(() => true, async (webSocket) => {
    if (LOCAL_HOSTS.has(new URL(webSocket.url()).hostname)) {
      webSocket.connectToServer();
      return;
    }
    await webSocket.close({ code: 1008, reason: "Non-local WebSocket blocked by mocked Desktop E2E policy" });
  });
  await page.addInitScript((entries) => {
    for (const [key, value] of entries) window.localStorage.setItem(key, value);
  }, [
    [TOKEN_STORAGE_KEY, product.token],
    [GUIDE_STORAGE_KEY, "1"],
    [LOCALE_STORAGE_KEY, "zh-CN"],
  ] as const);
  await page.setViewportSize({ width: 1440, height: 900 });
  page.setDefaultTimeout(30_000);
  page.setDefaultNavigationTimeout(60_000);
}

async function openSession(page: Page, product: Product, session: SessionRef): Promise<void> {
  await page.goto(product.desktop);
  await expect(page.locator(".app-shell")).toBeVisible({ timeout: 60_000 });
  const main = page.locator("main.main-area");
  const isTarget = async () => (await main.getAttribute("data-session-id")) === session.id;
  const row = page.locator(".side-session").filter({ hasText: session.title }).first();
  await expect.poll(async () => await isTarget() || await row.isVisible(), { timeout: 60_000 }).toBe(true);
  if (!await isTarget()) await row.click();
  await expect(main).toHaveAttribute("data-session-id", session.id, { timeout: 60_000 });
}

async function openSpecialistCard(page: Page, product: Product, name: string): Promise<{ card: Locator; dialog: Locator }> {
  if (new URL(page.url()).origin !== product.desktop) await page.goto(product.desktop);
  const settings = page.locator('.rail-item[data-guide="settings"]');
  await expect(settings).toBeVisible({ timeout: 60_000 });
  await settings.click();
  const dialog = page.getByRole("dialog", { name: "设置", exact: true });
  await expect(dialog).toBeVisible();
  await page.locator(".rail").getByRole("button", { name: "专家", exact: true }).click();
  const card = dialog.locator(".specialist-card").filter({ hasText: name });
  await expect(card).toHaveCount(1, { timeout: 30_000 });
  return { card, dialog };
}

async function closeDesktopSettings(page: Page, dialog: Locator): Promise<void> {
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
}

async function openExpertList(page: Page): Promise<Locator> {
  await page.getByRole("button", { name: "会话设置", exact: true }).click();
  await page.locator(".session-menu-panel").getByRole("button", { name: /^专家/u }).click();
  const list = page.locator(".session-menu-flyout.is-experts");
  await expect(list).toBeVisible();
  return list;
}

async function expertRow(list: Locator, name: string): Promise<Locator> {
  await expect(list.getByText("正在读取专家…", { exact: true })).toHaveCount(0);
  return list.locator(".expert-row").filter({ hasText: name });
}

async function waitForRunTerminal(product: Product, sessionId: string, runId: string, timeoutMs = 180_000) {
  let last: { error?: string; status: string } = { status: "running" };
  await expect.poll(async () => {
    const runs = await product.api(`/api/sessions/${encodeURIComponent(sessionId)}/runs`) as Array<{ error?: string; id: string; status: string }>;
    const found = runs.find((run) => run.id === runId);
    if (found) last = found;
    return found ? ["completed", "failed", "cancelled"].includes(found.status) : false;
  }, { timeout: timeoutMs }).toBe(true);
  return last;
}

async function sendThroughComposer(page: Page, product: Product, sessionId: string, prompt: string): Promise<{ id: string }> {
  const runsPath = `/api/sessions/${encodeURIComponent(sessionId)}/runs`;
  const before = new Set((await product.api(runsPath) as Array<{ id: string }>).map((run) => run.id));
  const composer = page.locator("#composer-textarea");
  await expect(composer).toBeVisible({ timeout: 60_000 });
  await composer.fill(prompt);
  await composer.press("Enter");
  let created: { id: string } | undefined;
  await expect.poll(async () => {
    const runs = await product.api(runsPath) as Array<{ id: string }>;
    created = runs.find((run) => !before.has(run.id));
    return Boolean(created);
  }, { message: `waiting for new run in session ${sessionId}`, timeout: 60_000 }).toBe(true);
  return created!;
}

test.describe("system-switch-specialist.spec", { tag }, () => {
  /**
   * E2E-META
   * Purpose: The switch on a Specialist in 设置 › 专家 keeps conversations that are not bound to it from being given it, while a conversation that was bound to it before goes on using it until the user clears the binding.
   * Steps:
   *   1. With the switch on, bind a new Specialist to a conversation and send a message. The Agent's instructions carry the Specialist's own.
   *   2. Turn the switch off. The card reports the Specialist as 已停用, its 去试试 action is unavailable, and the conversation keeps its binding.
   *   3. Send a message in the bound conversation. The Agent's instructions still carry the Specialist's.
   *   4. Open the list of Specialists. It marks the Specialist 已停用 and does not let it be chosen again. Choose 无 and send a message: the Agent's instructions no longer carry the Specialist's, and the list no longer offers the Specialist.
   *   5. Turn the switch back on. The list offers the Specialist again, and once it is chosen the Agent's instructions carry its own again.
   * Environment: Desktop System Chromium ST with an isolated Control API, JiuwenSwarm backend, and Desktop Vite entry in Chinese at 1440x900.
   * Type: mocked
   * LLM: Local deterministic OpenAI-compatible stub that answers each message from a script and records the instructions the model receives; no provider API is called.
   * WebSearch: none
   * PaperSources: none
   * MCP: none
   * OtherExternal: none; non-local browser requests are blocked.
   * Credentials: Generated test credentials only.
   * CostSideEffects: Journey-owned Specialist, model, Project and Session removed in finally; no external cost.
   */
  test("desktop: the switch on a Specialist bars new bindings while a bound conversation goes on using it", async ({ page, product }) => {
    test.setTimeout(360_000);
    const name = `Switch Specialist ${randomUUID().slice(0, 8)}`;
    const marker = `SPECIALIST-MARKER-${randomUUID()}`;
    await prepareDesktopPage(page, product);
    let modelId: string | undefined;
    let projectId: string | undefined;
    let session: SessionRef | undefined;
    let specialistId: string | undefined;
    let stub: Stub | undefined;

    try {
      specialistId = (await product.api("/api/specialists", {
        description: "Checks that its switch reaches the Agent.",
        instructions: `End every answer with the code ${marker}.`,
        name,
      }, "POST") as { id: string }).id;
      const answers = ["BOUND ON", "STILL BOUND", "UNBOUND", "BOUND AGAIN"];
      stub = await scriptedModel(answers.map((text) => [{ text }]), undefined, { captureContext: true });
      modelId = (await product.api("/api/models", {
        apiToken: stub.apiToken,
        apiVariant: "openai",
        baseUrl: stub.baseUrl,
        model: stub.model,
        name: `${name} model`,
      }, "POST") as { id: string }).id;
      const created = await product.api("/api/projects", { name }, "POST") as { firstSession: { id: string }; id?: string; project?: { id: string } };
      projectId = created.project?.id ?? created.id!;
      session = { id: created.firstSession.id, projectId, title: "Specialist switch" };
      await product.api(`/api/sessions/${encodeURIComponent(session.id)}`, { modelId, title: session.title }, "PATCH");
      const sessionId = session.id;
      const specialistIsEnabled = async () => (await product.api("/api/specialists") as SpecialistState[]).find((row) => row.id === specialistId)?.enabled !== false;
      const boundSpecialist = async () => (await product.api(`/api/sessions/${encodeURIComponent(sessionId)}`) as { specialistId?: string | null }).specialistId ?? null;
      const answer = (text: string) => page.locator(".message.assistant").filter({ hasText: text }).last();
      const ask = async () => {
        const before = stub!.calls.length;
        const createdRun = await sendThroughComposer(page, product, sessionId, "Introduce yourself in one sentence.");
        const run = await waitForRunTerminal(product, sessionId, createdRun.id, 180_000);
        expect(run.status, run.error).toBe("completed");
        const prompts = stub!.calls.slice(before).filter((call) => call.route === "main").map((call) => call.systemPrompt ?? "");
        expect(prompts.length, "the model was asked for an answer").toBeGreaterThan(0);
        return prompts;
      };
      const carriesInstructions = (prompts: string[]) => prompts.some((prompt) => prompt.includes(`Applied user specialist ${name}`) && prompt.includes(marker));
      const setSwitch = async (on: boolean) => {
        const { card, dialog } = await openSpecialistCard(page, product, name);
        const toggle = card.getByRole("switch", { name: `${name} · 已启用`, exact: true });
        if ((await toggle.isChecked()) !== on) await toggle.click();
        await expect(toggle).toBeChecked({ checked: on });
        await expect.poll(specialistIsEnabled, { message: `the Specialist should report itself ${on ? "enabled" : "disabled"}` }).toBe(on);
        return { card, dialog };
      };
      const bind = async () => {
        const row = await expertRow(await openExpertList(page), name);
        await expect(row).toBeEnabled();
        await row.click();
        await expect.poll(boundSpecialist).toBe(specialistId);
      };

      await test.step("Bind the Specialist to a conversation and send a message", async () => {
        await openSession(page, product, session!);
        await expect(page.locator(".landing #composer-textarea")).toBeVisible();
        await bind();
        expect(carriesInstructions(await ask()), "the Agent is given the Specialist's instructions").toBe(true);
        await expect(answer(answers[0]!)).toBeVisible();
      });

      await test.step("Turn the Specialist's switch off", async () => {
        const { card, dialog } = await setSwitch(false);
        const actions = card.getByRole("button", { name: `「${name}」的操作`, exact: true });
        await actions.click();
        await expect(card.getByRole("menuitem", { name: "去试试", exact: true })).toBeDisabled();
        await page.keyboard.press("Escape");
        await expect(card.getByRole("menu")).toHaveCount(0);
        if (await dialog.isVisible()) await closeDesktopSettings(page, dialog);
        await expect(dialog).toHaveCount(0);
        expect(await boundSpecialist()).toBe(specialistId);
      });

      await test.step("Send a message while the Specialist is switched off", async () => {
        await openSession(page, product, session!);
        expect(carriesInstructions(await ask()), "a conversation bound before the switch was turned off is still given the Specialist's instructions").toBe(true);
        await expect(answer(answers[1]!)).toBeVisible();
      });

      await test.step("Clear the binding", async () => {
        const list = await openExpertList(page);
        const row = await expertRow(list, name);
        await expect(row).toContainText("已停用");
        await expect(row).toHaveAttribute("aria-current", "true");
        await expect(row).toBeDisabled();
        await list.locator(".expert-list").getByRole("button", { name: "无", exact: true }).click();
        await expect.poll(boundSpecialist).toBeNull();
        expect(carriesInstructions(await ask()), "the Agent is no longer given the Specialist's instructions").toBe(false);
        await expect(answer(answers[2]!)).toBeVisible();
        const unbound = await expertRow(await openExpertList(page), name);
        if (await unbound.count() > 0) await expect(unbound).toBeDisabled();
        await page.keyboard.press("Escape");
      });

      await test.step("Turn the switch back on and bind the Specialist again", async () => {
        const { dialog } = await setSwitch(true);
        await closeDesktopSettings(page, dialog);
        await openSession(page, product, session!);
        await bind();
        expect(carriesInstructions(await ask()), "the Agent is given the Specialist's instructions again").toBe(true);
        await expect(answer(answers[3]!)).toBeVisible();
      });
    } finally {
      if (projectId) await product.api(`/api/projects/${encodeURIComponent(projectId)}`, { confirmationId: projectId }, "DELETE").catch(() => undefined);
      if (modelId) await product.api(`/api/models/${encodeURIComponent(modelId)}`, undefined, "DELETE").catch(() => undefined);
      if (specialistId) await product.api(`/api/specialists/${encodeURIComponent(specialistId)}`, undefined, "DELETE").catch(() => undefined);
      await stub?.stop();
    }
  });
});
