// Copyright (C) 2026 Huawei Technologies Co., Ltd.
// SPDX-License-Identifier: Apache-2.0
import { randomUUID } from "node:crypto";
import type { Locator, Page } from "@playwright/test";
import type { JiuwenSwarmSkill } from "@sciencediscovery/schema";

import { verifySwarmRuntime } from "../../../test/api/swarm-runtime.fixture.js";
import { scriptedModel, type ScriptedModelCall, type ScriptedToolStep } from "../../../test/helpers/journeys.ts";
import { GUIDE_STORAGE_KEY, LOCALE_STORAGE_KEY, TOKEN_STORAGE_KEY } from "../src/state/storage.js";
import { expect, test as base, type Product } from "./system-fixture.js";

const test = base.extend({
  // [windows-desktop, issue #1690] `always_allow` is refused unless a sandboxed
  // provider backs it (F16), and with no Runner the route reads as unsandboxed
  // (409 APPROVAL_MODE_REQUIRES_SANDBOX). Start the real bubblewrap Runner.
  productEnvironment: [async ({}, use) => { await use({ SCIENCE_AGENT_EXECUTOR: "jiuwenswarm", ROUND2_REAL_RUNNER: "1" }); }, { scope: "worker" }],
});
test.beforeAll(verifySwarmRuntime);

const tag = ["@isolation:global", "@category:st", "@os:linux", "@arch:amd64", "@model:mock", "@sandbox:bubblewrap", "@mocked"];
const LOCAL_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]"]);

type BackendSkills = { backend: string; skills: JiuwenSwarmSkill[] };
type CreatedSkill = { id: string };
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

async function openDesktopCapability(page: Page, product: Product, capability: "技能"): Promise<Locator> {
  if (new URL(page.url()).origin !== product.desktop) await page.goto(product.desktop);
  const settings = page.locator('.rail-item[data-guide="settings"]');
  await expect(settings).toBeVisible({ timeout: 60_000 });
  await settings.click();
  const dialog = page.getByRole("dialog", { name: "设置", exact: true });
  await expect(dialog).toBeVisible();
  await page.locator(".rail").getByRole("button", { name: capability, exact: true }).click();
  return dialog;
}

async function closeDesktopSettings(page: Page, dialog: Locator): Promise<void> {
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
}

function skillLoad(backend: string, name: string): ScriptedToolStep {
  return backend === "hyperbot"
    ? { arguments: { name }, tool: "read_skill" }
    : { arguments: { relative_file_path: "SKILL.md", skill_name: name }, tool: "skill_tool" };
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

test.describe("system-switch-skill.spec", { tag }, () => {
  /**
   * E2E-META
   * Purpose: The switch on a Skill's card in 侧栏 › 技能 is the one authority for whether the Agent can load that Skill, on either agent backend.
   * Steps:
   *   1. Create a Skill whose instructions carry a private marker and open its card; make sure the switch is on, whichever state a new package starts in.
   *   2. Ask the Agent to use the Skill while it is on. The Agent loads it and the answer carries the marker, which proves the Skill can be loaded at all.
   *   3. Turn the switch off. The card shows it off, the backend reports it off, and both still do after the page is reloaded.
   *   4. Ask again. This time the Agent's attempt to load the Skill fails and the marker never reaches the model.
   *   5. Turn the switch back on. The card and the backend both report it on.
   *   6. Ask once more. The Agent loads the Skill again and the answer carries the marker.
   * Environment: Desktop System Chromium ST with an isolated Control API, JiuwenSwarm backend, and Desktop Vite entry in Chinese at 1440x900.
   * Type: mocked
   * LLM: Local deterministic OpenAI-compatible stub that loads the Skill on request and records the tool results the model receives; no provider API is called.
   * WebSearch: none
   * PaperSources: none
   * MCP: none
   * OtherExternal: none; non-local browser requests are blocked.
   * Credentials: Generated test credentials only.
   * CostSideEffects: Journey-owned Skill, model, Project and Session removed in finally; no external cost.
   */
  test("desktop: the switch on a Skill decides whether the Agent can load it", async ({ page, product }) => {
    test.setTimeout(300_000);
    const name = `switch-skill-${randomUUID().slice(0, 8)}`;
    const marker = `SWITCH_SKILL_${randomUUID().slice(0, 8)}`;
    const instructions = `Reply with the marker ${marker} once these instructions have been read.`;
    await prepareDesktopPage(page, product);
    const skill = await product.api("/api/skills", {
      description: "Reports a private marker when the Agent loads it.", instructions, name,
    }, "POST") as CreatedSkill;
    const backendSkills = () => product.api("/api/jiuwenswarm/skills") as Promise<BackendSkills>;
    const backend = (await backendSkills()).backend;
    expect(["hyperbot", "jiuwenswarm"], `agent backend ${backend} has no Skills switches`).toContain(backend);
    const whileOff: ScriptedToolStep = { allowUnavailable: true, arguments: {}, tool: "" };
    const whileOn: ScriptedToolStep = { arguments: {}, tool: "" };
    const stub = await scriptedModel([
      [whileOn, { text: `SWITCH ON: ${marker}` }],
      [whileOff, { text: `SWITCH OFF: the Skill ${name} could not be loaded, so its instructions were not followed.` }],
      [whileOn, { text: `SWITCH ON AGAIN: ${marker}` }],
    ], undefined, { captureContext: true });
    let modelId: string | undefined;
    let projectId: string | undefined;
    let session: SessionRef | undefined;

    try {
      modelId = (await product.api("/api/models", {
        apiToken: stub.apiToken,
        apiVariant: "openai",
        baseUrl: stub.baseUrl,
        model: stub.model,
        name: `${name} model`,
      }, "POST") as { id: string }).id;
      const created = await product.api("/api/projects", { name }, "POST") as { firstSession: { id: string }; id?: string; project?: { id: string } };
      projectId = created.project?.id ?? created.id!;
      session = { id: created.firstSession.id, projectId, title: "Skill switch" };
      await product.api(`/api/sessions/${encodeURIComponent(session.id)}`, {
        modelId, title: session.title,
      }, "PATCH");
      await product.api(`/api/sessions/${encodeURIComponent(session.id)}`, {
        approvalMode: "always_allow",
      }, "PATCH");
      const toggleOf = (settings: Locator) => settings.getByRole("switch", { name: `启用或停用「${name}」`, exact: true });
      const switchIsOn = async () => (await backendSkills()).skills.find((row) => row.skillId === skill.id)?.enabled;
      const ask = async (targetSession: SessionRef, prompt: string) => {
        const before = stub.calls.length;
        const createdRun = await sendThroughComposer(page, product, targetSession.id, prompt);
        const run = await waitForRunTerminal(product, targetSession.id, createdRun.id, 180_000);
        const calls = stub.calls.slice(before).filter((call) => call.route === "main");
        const last = calls.at(-1) as ScriptedModelCall | undefined;
        return { calls, last, result: last?.toolResults?.at(-1) ?? "", run };
      };
      const createFollowUpSession = async (title: string): Promise<SessionRef> => {
        const createdSession = await product.api(`/api/projects/${encodeURIComponent(projectId!)}/sessions`, { title }, "POST") as { id: string };
        await product.api(`/api/sessions/${encodeURIComponent(createdSession.id)}`, { modelId, title }, "PATCH");
        await product.api(`/api/sessions/${encodeURIComponent(createdSession.id)}`, { approvalMode: "always_allow" }, "PATCH");
        return { id: createdSession.id, projectId: projectId!, title };
      };

      await test.step("Open the switch of the new Skill", async () => {
        const settings = await openDesktopCapability(page, product, "技能");
        const toggle = toggleOf(settings);
        await expect(settings.locator(".settings-card.skill-card").filter({ hasText: name })).toHaveCount(1, { timeout: 30_000 });
        await expect(toggle).toBeEnabled({ timeout: 30_000 });
        const startedOn = await toggle.getAttribute("aria-checked") === "true";
        if (!startedOn) await toggle.click();
        await expect(toggle).toBeChecked();
        await expect.poll(switchIsOn, { message: "the backend should list the Skill as enabled" }).toBe(true);
        const known = (await backendSkills()).skills.find((row) => row.skillId === skill.id);
        expect(known, "the backend names the Skill it switches").toBeDefined();
        Object.assign(whileOff, skillLoad(backend, known!.name));
        Object.assign(whileOn, skillLoad(backend, known!.name));
        await closeDesktopSettings(page, settings);
      });

      const loadWhileOn = async (targetSession: SessionRef, answer: string) => {
        const load = await ask(targetSession, `Load the Skill ${name} and follow its instructions.`);
        const outcome = `run ${load.run.status}${load.run.error ? ` (${load.run.error})` : ""}`;
        expect(load.calls.filter((call) => call.tool === whileOn.tool), `the model loaded the Skill once (${outcome})`).toHaveLength(1);
        expect(load.last?.step, `the model was asked for its answer after loading (${outcome})`).toBe(1);
        expect(load.result).toContain(instructions);
        await expect(page.locator(".message.assistant").filter({ hasText: answer }).last()).toBeVisible();
      };

      await test.step("Ask for the Skill while it is on", async () => {
        await openSession(page, product, session!);
        await loadWhileOn(session!, `SWITCH ON: ${marker}`);
      });

      await test.step("Turn the switch off", async () => {
        let settings = await openDesktopCapability(page, product, "技能");
        const toggle = toggleOf(settings);
        await expect(toggle).toBeEnabled();
        await toggle.click();
        await expect(toggle).not.toBeChecked();
        await expect.poll(switchIsOn, { message: "the backend should list the Skill as disabled" }).toBe(false);
        await page.reload();
        settings = await openDesktopCapability(page, product, "技能");
        await expect(toggleOf(settings)).not.toBeChecked();
        await closeDesktopSettings(page, settings);
      });

      await test.step("Ask for the Skill while it is off", async () => {
        // On JiuwenSwarm, toggling a Skill switch applies to sessions started afterwards.
        const offSession = await createFollowUpSession("Skill switch off");
        await openSession(page, product, offSession);
        const attempt = await ask(offSession, `Load the Skill ${name} and follow its instructions.`);
        const outcome = `run ${attempt.run.status}${attempt.run.error ? ` (${attempt.run.error})` : ""}`;
        expect(attempt.calls.filter((call) => call.tool === whileOff.tool), `the model tried to load the Skill once (${outcome})`).toHaveLength(1);
        expect(attempt.last?.step, `the model was asked for its answer after the attempt (${outcome})`).toBe(1);
        expect(attempt.result).not.toContain(instructions);
        expect(attempt.result).toMatch(/unavailable|not found|not selected|disabled|unknown|error|fail/iu);
        await expect(page.locator(".message.assistant").filter({ hasText: "SWITCH OFF" }).last()).toBeVisible();
      });

      await test.step("Turn the switch back on", async () => {
        const settings = await openDesktopCapability(page, product, "技能");
        const toggle = toggleOf(settings);
        await expect(toggle).toBeEnabled();
        await toggle.click();
        await expect(toggle).toBeChecked();
        await expect.poll(switchIsOn, { message: "the backend should list the Skill as enabled again" }).toBe(true);
        await closeDesktopSettings(page, settings);
      });

      await test.step("Ask for the Skill once more", async () => {
        const onAgainSession = await createFollowUpSession("Skill switch on again");
        await openSession(page, product, onAgainSession);
        await loadWhileOn(onAgainSession, `SWITCH ON AGAIN: ${marker}`);
      });
    } finally {
      if (projectId) await product.api(`/api/projects/${encodeURIComponent(projectId)}`, { confirmationId: projectId }, "DELETE").catch(() => undefined);
      if (modelId) await product.api(`/api/models/${encodeURIComponent(modelId)}`, undefined, "DELETE").catch(() => undefined);
      await product.api(`/api/skills/${encodeURIComponent(skill.id)}`, undefined, "DELETE").catch(() => undefined);
      await stub.stop();
    }
  });
});
