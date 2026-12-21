// Copyright (C) 2026 Huawei Technologies Co., Ltd.
// SPDX-License-Identifier: Apache-2.0
import { randomUUID } from "node:crypto";
import type { ChildProcess } from "node:child_process";
import { expect, type Locator, type Page } from "@playwright/test";

import { api, DESKTOP_ORIGIN, openDesktopSession, seedDesktopOrigin, sendMessage, startDesktopEntry, stopDesktopEntry } from "../../../test/helpers/desktop-evolve.ts";
import { test } from "./benchmark-support.ts";
import { cleanupJourney, createProjectAndSession, scriptedModel, waitForRunTerminal, type JourneyFixture } from "../../../test/helpers/journeys.ts";

type SpecialistState = { enabled?: boolean; id: string };
type Stub = Awaited<ReturnType<typeof scriptedModel>>;

/** Open the desktop entry the way a signed-in reader has it: the token and the
 *  dismissed guide are seeded, the language is Chinese, and the window is
 *  1440x900. Call it before the first navigation. */
async function prepareDesktopPage(page: Page): Promise<void> {
  await seedDesktopOrigin(page);
  await page.addInitScript(() => window.localStorage.setItem("sciencediscovery-desktop:locale", "zh-CN"));
  await page.setViewportSize({ width: 1440, height: 900 });
  // The suite leaves locator actions without a limit of its own; a missing
  // control should fail its step, not use up the whole journey.
  page.setDefaultTimeout(30_000);
  page.setDefaultNavigationTimeout(60_000);
}

/** Open 设置 on the 专家 group and return the card of one Specialist. The
 *  desktop entry is loaded first when the page is not on it yet. */
async function openSpecialistCard(page: Page, name: string): Promise<{ card: Locator; dialog: Locator }> {
  if (new URL(page.url()).origin !== DESKTOP_ORIGIN) await page.goto(DESKTOP_ORIGIN);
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

/** Leave 设置 with the keyboard and wait until it is gone. */
async function closeDesktopSettings(page: Page, dialog: Locator): Promise<void> {
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
}

/** Open the list of Specialists a conversation can be bound to. It closes on
 *  its own once a choice is made. */
async function openExpertList(page: Page): Promise<Locator> {
  await page.getByRole("button", { name: "会话设置", exact: true }).click();
  await page.locator(".session-menu-panel").getByRole("button", { name: /^专家/u }).click();
  const list = page.locator(".session-menu-flyout.is-experts");
  await expect(list).toBeVisible();
  return list;
}

/** The row of one Specialist in that list, once the list has finished loading. */
async function expertRow(list: Locator, name: string): Promise<Locator> {
  await expect(list.getByText("正在读取专家…", { exact: true })).toHaveCount(0);
  return list.locator(".expert-row").filter({ hasText: name });
}

test.describe("journey-desktop-specialist-switch.spec", { tag: ["@isolation:global", "@category:e2e", "@os:linux", "@arch:amd64", "@model:mock", "@sandbox:bubblewrap"] }, () => {
  let entry: ChildProcess | undefined;
  test.beforeAll(async () => { entry = await startDesktopEntry(); });
  test.afterAll(async () => { await stopDesktopEntry(entry); });

  /**
   * E2E-META
   * Purpose: The switch on a Specialist in 设置 › 专家 keeps conversations that are not bound to it from being given it, while a conversation that was bound to it before goes on using it until the user clears the binding.
   * Steps:
   *   1. With the switch on, bind a new Specialist to a conversation and send a message. The Agent's instructions carry the Specialist's own.
   *   2. Turn the switch off. The card reports the Specialist as 已停用, its 去试试 action is unavailable, and the conversation keeps its binding.
   *   3. Send a message in the bound conversation. The Agent's instructions still carry the Specialist's.
   *   4. Open the list of Specialists. It marks the Specialist 已停用 and does not let it be chosen again. Choose 无 and send a message: the Agent's instructions no longer carry the Specialist's, and the list no longer offers the Specialist.
   *   5. Turn the switch back on. The list offers the Specialist again, and once it is chosen the Agent's instructions carry its own again.
   * Environment: Isolated local stack and data directory at E2E_BASE_URL with whichever agent backend it was started with; desktop Vite entry on 4178; pinned Chromium at 1440x900 in Chinese.
   * Type: mocked
   * LLM: Local deterministic OpenAI-compatible stub that answers each message from a script and records the instructions the model receives; no provider API is called.
   * WebSearch: none
   * PaperSources: none
   * MCP: none
   * OtherExternal: none; non-local browser requests are blocked.
   * Credentials: E2E_API_TOKEN for the isolated stack; synthetic local model token only.
   * CostSideEffects: Journey-owned Specialist, model, Project and one Session removed in finally; no external cost.
   */
  test("desktop: the switch on a Specialist bars new bindings while a bound conversation goes on using it", { tag: "@mocked" }, async ({ journey, page }) => {
    test.setTimeout(360_000);
    const name = `Switch Specialist ${randomUUID().slice(0, 8)}`;
    const marker = `SPECIALIST-MARKER-${randomUUID()}`;
    await prepareDesktopPage(page);
    let fixture: JourneyFixture | undefined;
    let specialistId: string | undefined;
    let stub: Stub | undefined;
    journey.scenario({
      goal: "The switch on a Specialist decides which conversations the Agent can be given it in.",
      preconditions: ["Isolated local stack", "Local scripted model", "No external calls"],
    });

    try {
      specialistId = (await api<{ id: string }>(page, "/api/specialists", {
        data: { description: "Checks that its switch reaches the Agent.", instructions: `End every answer with the code ${marker}.`, name },
        method: "POST",
      })).id;
      const answers = ["BOUND ON", "STILL BOUND", "UNBOUND", "BOUND AGAIN"];
      stub = await scriptedModel(answers.map((text) => [{ text }]), undefined, { captureContext: true });
      fixture = await createProjectAndSession(page, {
        model: { apiToken: stub.apiToken, baseUrl: stub.baseUrl, model: stub.model, name: `${name} model` },
        projectName: name,
        sessionTitle: "Specialist switch",
      });
      const sessionId = fixture.session.id;
      const specialistIsEnabled = async () => (await api<SpecialistState[]>(page, "/api/specialists")).find((row) => row.id === specialistId)?.enabled !== false;
      const boundSpecialist = async () => (await api<{ specialistId?: string | null }>(page, `/api/sessions/${sessionId}`)).specialistId ?? null;
      const answer = (text: string) => page.locator(".message.assistant").filter({ hasText: text }).last();
      /** Send one message and return the instructions the model received with each request the main Agent made for it. */
      const ask = async () => {
        const before = stub!.calls.length;
        const created = await sendMessage(page, sessionId, "Introduce yourself in one sentence.");
        const run = await waitForRunTerminal(page, sessionId, created.id, 180_000);
        expect(run.status, run.error).toBe("completed");
        const prompts = stub!.calls.slice(before).filter((call) => call.route === "main").map((call) => call.systemPrompt ?? "");
        expect(prompts.length, "the model was asked for an answer").toBeGreaterThan(0);
        return prompts;
      };
      /** A bound conversation is given the Specialist's instructions together with its own. */
      const carriesInstructions = (prompts: string[]) => prompts.some((prompt) => prompt.includes(`Applied user specialist ${name}`) && prompt.includes(marker));
      const setSwitch = async (on: boolean) => {
        const { card, dialog } = await openSpecialistCard(page, name);
        const toggle = card.getByRole("switch", { name: `${name} · 已启用`, exact: true });
        // The switch follows the saved Specialist, so it turns over once the request has been answered, not on the click itself.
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

      await journey.step("Bind the Specialist to a conversation and send a message", "The conversation is bound to the Specialist, and the Agent's instructions carry the Specialist's own.", async () => {
        await openDesktopSession(page, { ...fixture!, modelOwned: true });
        // The composer also draws while an empty conversation is still mounting; open its menu once that has finished.
        await expect(page.locator(".landing #composer-textarea")).toBeVisible();
        await bind();
        expect(carriesInstructions(await ask()), "the Agent is given the Specialist's instructions").toBe(true);
        await expect(answer(answers[0]!)).toBeVisible();
      });

      await journey.step("Turn the Specialist's switch off", "The card reports the Specialist as 已停用 and its 去试试 action is unavailable, while the conversation keeps its binding.", async () => {
        const { card, dialog } = await setSwitch(false);
        const actions = card.getByRole("button", { name: `「${name}」的操作`, exact: true });
        await actions.click();
        await expect(card.getByRole("menuitem", { name: "去试试", exact: true })).toBeDisabled();
        await page.keyboard.press("Escape");
        await expect(card.getByRole("menu")).toHaveCount(0);
        // That key may also have left 设置. Close it only if it is still open.
        if (await dialog.isVisible()) await closeDesktopSettings(page, dialog);
        await expect(dialog).toHaveCount(0);
        expect(await boundSpecialist()).toBe(specialistId);
      });

      await journey.step("Send a message while the Specialist is switched off", "The conversation was bound before the Specialist was switched off, so the Agent's instructions still carry the Specialist's.", async () => {
        await openDesktopSession(page, { ...fixture!, modelOwned: true });
        expect(carriesInstructions(await ask()), "a conversation bound before the switch was turned off is still given the Specialist's instructions").toBe(true);
        await expect(answer(answers[1]!)).toBeVisible();
      });

      await journey.step("Clear the binding", "The list marks the Specialist 已停用 and does not let it be chosen again. After 无 is chosen the Agent's instructions no longer carry the Specialist's, and the list no longer offers the Specialist.", async () => {
        const list = await openExpertList(page);
        const row = await expertRow(list, name);
        await expect(row).toContainText("已停用");
        await expect(row).toHaveAttribute("aria-current", "true");
        await expect(row).toBeDisabled();
        await list.locator(".expert-list").getByRole("button", { name: "无", exact: true }).click();
        await expect.poll(boundSpecialist).toBeNull();
        expect(carriesInstructions(await ask()), "the Agent is no longer given the Specialist's instructions").toBe(false);
        await expect(answer(answers[2]!)).toBeVisible();
        // A Specialist that is switched off is kept from conversations that are not bound to it.
        const unbound = await expertRow(await openExpertList(page), name);
        if (await unbound.count() > 0) await expect(unbound).toBeDisabled();
        await page.keyboard.press("Escape");
      });

      await journey.step("Turn the switch back on and bind the Specialist again", "The list offers the Specialist again, and the Agent's instructions carry its own once more.", async () => {
        const { dialog } = await setSwitch(true);
        await closeDesktopSettings(page, dialog);
        await openDesktopSession(page, { ...fixture!, modelOwned: true });
        await bind();
        expect(carriesInstructions(await ask()), "the Agent is given the Specialist's instructions again").toBe(true);
        await expect(answer(answers[3]!)).toBeVisible();
      });
    } finally {
      // The Project goes first: a Specialist that a Session still refers to cannot be deleted.
      if (fixture) await cleanupJourney(page, fixture);
      if (specialistId) await api(page, `/api/specialists/${encodeURIComponent(specialistId)}`, { method: "DELETE" }).catch(() => undefined);
      await stub?.stop();
    }
  });
});
