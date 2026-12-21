// Copyright (C) 2026 Huawei Technologies Co., Ltd.
// SPDX-License-Identifier: Apache-2.0
import { randomUUID } from "node:crypto";
import type { ChildProcess } from "node:child_process";
import { expect, type Locator, type Page } from "@playwright/test";
import type { JiuwenSwarmSkill } from "@sciencediscovery/schema";

import { api, DESKTOP_ORIGIN, openDesktopSession, seedDesktopOrigin, sendMessage, startDesktopEntry, stopDesktopEntry } from "../../../test/helpers/desktop-evolve.ts";
import { test } from "./benchmark-support.ts";
import {
  cleanupJourney,
  createProjectAndSession,
  scriptedModel,
  waitForRunTerminal,
  type JourneyFixture,
  type ScriptedModelCall,
  type ScriptedToolStep,
} from "../../../test/helpers/journeys.ts";

type BackendSkills = { backend: string; skills: JiuwenSwarmSkill[] };
type CreatedSkill = { id: string };

/** Open the desktop entry the way a signed-in reader has it: the token and the
 *  dismissed guide are seeded, the language is Chinese, and the window is
 *  1440x900. Call it before the first navigation. */
async function prepareDesktopPage(page: Page): Promise<void> {
  await seedDesktopOrigin(page);
  await page.addInitScript(() => window.localStorage.setItem("sciencediscovery-desktop:locale", "zh-CN"));
  await page.setViewportSize({ width: 1440, height: 900 });
}

/** Open 设置 on a group that lives in the primary rail. The desktop entry is
 *  loaded first when the page is not on it yet: the rail's settings item opens
 *  the dialog, and the group's own rail button then selects the group inside
 *  it. Each wait is bounded, because a locator action has no limit of its own
 *  here and would use up the whole journey. */
async function openDesktopCapability(page: Page, capability: "技能"): Promise<Locator> {
  if (new URL(page.url()).origin !== DESKTOP_ORIGIN) await page.goto(DESKTOP_ORIGIN);
  const settings = page.locator('.rail-item[data-guide="settings"]');
  await expect(settings).toBeVisible({ timeout: 60_000 });
  await settings.click();
  const dialog = page.getByRole("dialog", { name: "设置", exact: true });
  await expect(dialog).toBeVisible();
  await page.locator(".rail").getByRole("button", { name: capability, exact: true }).click();
  return dialog;
}

/** Leave 设置 with the keyboard and wait until it is gone. */
async function closeDesktopSettings(page: Page, dialog: Locator): Promise<void> {
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
}

/** How the active agent backend loads one Skill: JiuwenSwarm reads it through
 *  its own skill_tool, Hyperbot through its read_skill. */
function skillLoad(backend: string, name: string): ScriptedToolStep {
  return backend === "hyperbot"
    ? { arguments: { name }, tool: "read_skill" }
    : { arguments: { relative_file_path: "SKILL.md", skill_name: name }, tool: "skill_tool" };
}

test.describe("journey-desktop-skill-switch.spec", { tag: ["@isolation:global", "@category:e2e", "@os:linux", "@arch:amd64", "@model:mock", "@sandbox:bubblewrap"] }, () => {
  let entry: ChildProcess | undefined;
  test.beforeAll(async () => { entry = await startDesktopEntry(); });
  test.afterAll(async () => { await stopDesktopEntry(entry); });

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
   * Environment: Isolated local stack and data directory at E2E_BASE_URL with whichever agent backend it was started with; desktop Vite entry on 4178; pinned Chromium at 1440x900 in Chinese.
   * Type: mocked
   * LLM: Local deterministic OpenAI-compatible stub that loads the Skill on request and records the tool results the model receives; no provider API is called.
   * WebSearch: none
   * PaperSources: none
   * MCP: none
   * OtherExternal: none; non-local browser requests are blocked.
   * Credentials: E2E_API_TOKEN for the isolated stack; synthetic local model token only.
   * CostSideEffects: Journey-owned Skill, model, Project and Session removed in finally; no external cost.
   */
  test("desktop: the switch on a Skill decides whether the Agent can load it", { tag: "@mocked" }, async ({ journey, page }) => {
    test.setTimeout(300_000);
    const name = `switch-skill-${randomUUID().slice(0, 8)}`;
    const marker = `SWITCH_SKILL_${randomUUID().slice(0, 8)}`;
    const instructions = `Reply with the marker ${marker} once these instructions have been read.`;
    await prepareDesktopPage(page);
    // The suite leaves locator actions without a limit of their own; a missing
    // control should fail its step, not use up the whole journey.
    page.setDefaultTimeout(30_000);
    page.setDefaultNavigationTimeout(60_000);
    const skill = await api<CreatedSkill>(page, "/api/skills", {
      data: { description: "Reports a private marker when the Agent loads it.", instructions, name },
      method: "POST",
    });
    const backendSkills = () => api<BackendSkills>(page, "/api/jiuwenswarm/skills");
    const backend = (await backendSkills()).backend;
    // The card draws no switch for any other backend, so there is nothing here for the journey to exercise.
    expect(["hyperbot", "jiuwenswarm"], `agent backend ${backend} has no Skills switches`).toContain(backend);
    // Filled in once the backend knows the Skill: the two backends load it through different tools.
    // The Skill is asked for once while it is on before the switch is turned
    // off. Without that first load, a refusal while it is off would also read
    // as success on a backend that cannot load this Skill at all.
    const whileOff: ScriptedToolStep = { allowUnavailable: true, arguments: {}, tool: "" };
    const whileOn: ScriptedToolStep = { arguments: {}, tool: "" };
    const stub = await scriptedModel([
      [whileOn, { text: `SWITCH ON: ${marker}` }],
      [whileOff, { text: `SWITCH OFF: the Skill ${name} could not be loaded, so its instructions were not followed.` }],
      [whileOn, { text: `SWITCH ON AGAIN: ${marker}` }],
    ], undefined, { captureContext: true });
    let fixture: JourneyFixture | undefined;
    journey.scenario({
      goal: "The switch on a Skill's card is the one authority for whether the Agent can load that Skill.",
      preconditions: [`Agent backend ${backend}`, "Isolated local stack", "Local scripted model", "No external calls"],
    });

    try {
      fixture = await createProjectAndSession(page, {
        approvalMode: "always_allow",
        model: { apiToken: stub.apiToken, baseUrl: stub.baseUrl, model: stub.model, name: `${name} model` },
        projectName: name,
        sessionTitle: "Skill switch",
      });
      const toggleOf = (settings: Locator) => settings.getByRole("switch", { name: `启用或停用「${name}」`, exact: true });
      const switchIsOn = async () => (await backendSkills()).skills.find((row) => row.skillId === skill.id)?.enabled;
      /** One user turn. The model's last request is the one for its final answer, and it carries every tool result of the turn. */
      const ask = async (prompt: string) => {
        const before = stub.calls.length;
        const created = await sendMessage(page, fixture!.session.id, prompt);
        const run = await waitForRunTerminal(page, fixture!.session.id, created.id, 180_000);
        const calls = stub.calls.slice(before).filter((call) => call.route === "main");
        const last = calls.at(-1) as ScriptedModelCall | undefined;
        return { calls, last, result: last?.toolResults?.at(-1) ?? "", run };
      };

      await journey.step("Open the switch of the new Skill", "The card carries one switch. A new package starts on or off by the backend's own rule, so the journey first makes sure it is on.", async () => {
        const settings = await openDesktopCapability(page, "技能");
        const toggle = toggleOf(settings);
        await expect(settings.locator(".settings-card.skill-card").filter({ hasText: name })).toHaveCount(1, { timeout: 30_000 });
        await expect(toggle).toBeEnabled({ timeout: 30_000 });
        const startedOn = await toggle.getAttribute("aria-checked") === "true";
        journey.note(`Agent backend ${backend}: a new package starts ${startedOn ? "on" : "off"}.`);
        if (!startedOn) await toggle.click();
        await expect(toggle).toBeChecked();
        await expect.poll(switchIsOn, { message: "the backend should list the Skill as enabled" }).toBe(true);
        const known = (await backendSkills()).skills.find((row) => row.skillId === skill.id);
        expect(known, "the backend names the Skill it switches").toBeDefined();
        Object.assign(whileOff, skillLoad(backend, known!.name));
        Object.assign(whileOn, skillLoad(backend, known!.name));
        await closeDesktopSettings(page, settings);
      });

      /** Ask for the Skill and check that the Agent loaded it: the model was given its instructions and answered with the marker. */
      const loadWhileOn = async (answer: string) => {
        const load = await ask(`Load the Skill ${name} and follow its instructions.`);
        const outcome = `run ${load.run.status}${load.run.error ? ` (${load.run.error})` : ""}`;
        journey.note(`Result of the load while on: ${load.result.slice(0, 300)}`);
        expect(load.calls.filter((call) => call.tool === whileOn.tool), `the model loaded the Skill once (${outcome})`).toHaveLength(1);
        expect(load.last?.step, `the model was asked for its answer after loading (${outcome})`).toBe(1);
        expect(load.result).toContain(instructions);
        await expect(page.locator(".message.assistant").filter({ hasText: answer }).last()).toBeVisible();
      };

      await journey.step("Ask for the Skill while it is on", "The Agent loads the Skill and the answer carries the marker. This is what the switch turns off.", async () => {
        await openDesktopSession(page, { ...fixture!, modelOwned: true });
        await loadWhileOn(`SWITCH ON: ${marker}`);
      });

      await journey.step("Turn the switch off", "The card shows the Skill off, the backend reports it off, and a reload reads the same state back.", async () => {
        let settings = await openDesktopCapability(page, "技能");
        const toggle = toggleOf(settings);
        await expect(toggle).toBeEnabled();
        await toggle.click();
        await expect(toggle).not.toBeChecked();
        await expect.poll(switchIsOn, { message: "the backend should list the Skill as disabled" }).toBe(false);
        await page.reload();
        settings = await openDesktopCapability(page, "技能");
        await expect(toggleOf(settings)).not.toBeChecked();
        await closeDesktopSettings(page, settings);
      });

      await journey.step("Ask for the Skill while it is off", "The Agent tries to load the Skill and fails: the model receives a refusal, and the Skill's instructions never reach it.", async () => {
        await openDesktopSession(page, { ...fixture!, modelOwned: true });
        const attempt = await ask(`Load the Skill ${name} and follow its instructions.`);
        const outcome = `run ${attempt.run.status}${attempt.run.error ? ` (${attempt.run.error})` : ""}`;
        journey.note(`Result of the attempt while off: ${attempt.result.slice(0, 300)}`);
        expect(attempt.calls.filter((call) => call.tool === whileOff.tool), `the model tried to load the Skill once (${outcome})`).toHaveLength(1);
        expect(attempt.last?.step, `the model was asked for its answer after the attempt (${outcome})`).toBe(1);
        expect(attempt.result).not.toContain(instructions);
        expect(attempt.result).toMatch(/unavailable|not found|not selected|disabled|unknown|error|fail/iu);
        await expect(page.locator(".message.assistant").filter({ hasText: "SWITCH OFF" }).last()).toBeVisible();
      });

      await journey.step("Turn the switch back on", "The card shows the Skill on and the backend reports it on.", async () => {
        const settings = await openDesktopCapability(page, "技能");
        const toggle = toggleOf(settings);
        await expect(toggle).toBeEnabled();
        await toggle.click();
        await expect(toggle).toBeChecked();
        await expect.poll(switchIsOn, { message: "the backend should list the Skill as enabled again" }).toBe(true);
        await closeDesktopSettings(page, settings);
      });

      await journey.step("Ask for the Skill once more", "The Agent loads the Skill again: the model receives its instructions, and the answer carries the marker they name.", async () => {
        await openDesktopSession(page, { ...fixture!, modelOwned: true });
        await loadWhileOn(`SWITCH ON AGAIN: ${marker}`);
      });
    } finally {
      if (fixture) await cleanupJourney(page, fixture);
      await api(page, `/api/skills/${encodeURIComponent(skill.id)}`, { method: "DELETE" }).catch(() => undefined);
      await stub.stop();
    }
  });
});
