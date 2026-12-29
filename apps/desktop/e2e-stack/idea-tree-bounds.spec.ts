// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// SPDX-License-Identifier: Apache-2.0
import { expect, type Locator, type Page, type Route } from "@playwright/test";
import { waitForRunTerminal } from "../../../test/helpers/journeys.ts";
import { sendUserMessage } from "./benchmark-support.ts";
import { createHash } from "node:crypto";
import { desktopSendButton } from "../e2e-real/support.js";
import {
  cleanupIdeaJourney,
  closeResearchPanel,
  createIdeaJourney,
  createSiblingSession,
  ideaTreeSettings,
  launchSeededResearch,
  startIdeaResearch,
  openCompletedResearchPanel,
  openIdeaOverrideFromSessionMenu,
  openIdeaTreeSettings,
  openProjectSession,
  putIdeaTreeSettings,
  readJson,
  requestJson,
  requireHyperbotStack,
  researchIds,
  researchList,
  researchView,
  restoreIdeaTreeSettings,
  test,
  waitForNewResearch,
} from "./idea-tree-support.ts";

test.use({ locale: "zh-CN" });

type NetworkWrite = { method: string; path: string; body: unknown };

function trackWrites(page: Page): NetworkWrite[] {
  const writes: NetworkWrite[] = [];
  page.on("request", (request) => {
    if (request.method() === "GET") return;
    let body: unknown;
    try { body = request.postDataJSON(); } catch { body = request.postData() ?? null; }
    writes.push({ method: request.method(), path: new URL(request.url()).pathname, body });
  });
  return writes;
}

function tracksSessionPath(path: string, sessionId: string): boolean {
  return path === `/api/sessions/${encodeURIComponent(sessionId)}` || path.startsWith(`/api/sessions/${encodeURIComponent(sessionId)}/`);
}

function promptRow(settings: Locator, label: string): Locator {
  return settings.locator(".settings-row.idea-prompt-row").filter({ hasText: label }).first();
}

async function choosePromptMode(page: Page, row: Locator, option: "默认" | "自定义"): Promise<void> {
  await row.locator(".list-select-trigger").click();
  const choice = page.locator(".list-select-menu .list-select-option").filter({ hasText: option }).first();
  await expect(choice).toBeVisible();
  await choice.click();
}

async function nextPut(page: Page, action: () => Promise<void>): Promise<{ body: unknown; status: number }> {
  const request = page.waitForRequest(candidate =>
    candidate.method() === "PUT" && new URL(candidate.url()).pathname === "/api/settings/idea-tree");
  const response = page.waitForResponse(candidate =>
    candidate.request().method() === "PUT" && new URL(candidate.url()).pathname === "/api/settings/idea-tree");
  await action();
  const [sent, received] = await Promise.all([request, response]);
  return { body: sent.postDataJSON(), status: received.status() };
}

const userMessages = (detail: { messages?: Array<{ role?: string }> }): number =>
  (detail.messages ?? []).filter(message => message.role === "user").length;

function researchPath(sessionId: string): string {
  return `/api/sessions/${encodeURIComponent(sessionId)}/idea-tree/research`;
}

function graphPath(sessionId: string): string {
  return `/api/sessions/${encodeURIComponent(sessionId)}/idea-tree/graph`;
}

/**
 * E2E-META
 * Purpose: Research Idea Tree numeric bounds are enforced at the global settings UI/API and a session override reaches a real research run.
 * Steps:
 *   1. Check global depth, node and token bounds in the settings UI and that invalid API writes are atomic.
 *   2. Confirm a five-field session override seeds a command without sending it, then sends exactly one real run.
 *   3. Read the research settings, mutate the global defaults afterwards and prove the session and existing research keep their values.
 * Environment: R layer: Linux real service stack with Hyperbot executor and local deterministic model; browser chromium.
 * Type: mocked
 * LLM: Loopback deterministic idea-research model; real Hyperbot tool loop.
 * WebSearch: none
 * PaperSources: none
 * MCP: none
 * OtherExternal: Local API, browser, Python research engine.
 * Credentials: E2E_API_TOKEN; local model fixture token only.
 * CostSideEffects: Temporary project/session/model removed in finally; global settings restored; no paid calls.
 */
test("IDEA-EDGE-01 global settings bounds and a session override reach a real research run", {
  tag: ["@mocked", "@category:e2e", "@os:linux", "@arch:amd64", "@arch:arm64", "@model:mock", "@sandbox:bubblewrap", "@fixture:research"],
}, async ({ page, journey }, info) => {
  test.setTimeout(360_000);
  journey.scenario({
    goal: "Enforce Research Idea Tree numeric bounds and preserve a session override into research",
    preconditions: ["Linux real API stack", "Hyperbot executor with local deterministic model", "zh-CN Desktop UI"],
  });
  await requireHyperbotStack(page, info);
  const writes = trackWrites(page);
  const before = await ideaTreeSettings(page);
  let fixture: Awaited<ReturnType<typeof createIdeaJourney>>["fixture"] | undefined;
  let stub: Awaited<ReturnType<typeof createIdeaJourney>>["stub"] | undefined;
  try {
    // The settings rail is only mounted inside a workspace; open one before visiting settings.
    const created = await createIdeaJourney(page);
    fixture = created.fixture;
    stub = created.stub;
    const settings = await openIdeaTreeSettings(page);
    const depth = settings.locator('input[aria-label="最大深度"]');
    const nodes = settings.locator('input[aria-label="最大节点数"]');
    const tokens = settings.locator('input[aria-label="token 上限"]');
    const save = settings.locator('.settings-actions.is-end button.primary-button');
    await expect(depth).toBeVisible();
    const attrs = {
      maxDepth: await depth.evaluate(el => ({ min: el.min, max: el.max, step: el.step })),
      maxNodes: await nodes.evaluate(el => ({ min: el.min, max: el.max, step: el.step, maxLength: el.maxLength })),
      maxTokens: await tokens.evaluate(el => ({ min: el.min, max: el.max, placeholder: el.placeholder })),
    };
    expect(attrs.maxDepth).toMatchObject({ min: "1", max: "20" });
    expect(attrs.maxNodes).toMatchObject({ min: "2", max: "10000" });
    expect(attrs.maxTokens).toMatchObject({ min: "1", max: "", placeholder: "不额外限制" });
    await info.attach("global-boundary-contract.json", { contentType: "application/json", body: JSON.stringify(attrs, null, 2) });

    await journey.step("invalid UI values show field errors and never PUT", "Each field rejects out-of-range and empty values before a save request leaves.", async () => {
      const invalidCases: Array<{ input: Locator; value: string; error: string; text: string; restore: () => Promise<void> }> = [
        { input: depth, value: "0", error: "#idea-tree-max-depth-error", text: "请输入 1 到 20 的整数。", restore: async () => { await depth.fill("5"); } },
        { input: depth, value: "-1", error: "#idea-tree-max-depth-error", text: "请输入 1 到 20 的整数。", restore: async () => { await depth.fill("5"); } },
        { input: depth, value: "1.5", error: "#idea-tree-max-depth-error", text: "请输入 1 到 20 的整数。", restore: async () => { await depth.fill("5"); } },
        { input: depth, value: "21", error: "#idea-tree-max-depth-error", text: "请输入 1 到 20 的整数。", restore: async () => { await depth.fill("5"); } },
        { input: depth, value: "", error: "#idea-tree-max-depth-error", text: "请输入 1 到 20 的整数。", restore: async () => { await depth.fill("5"); } },
        { input: nodes, value: "1", error: "#idea-tree-max-nodes-error", text: "请输入 2 到 10000 的整数。", restore: async () => { await nodes.fill("100"); } },
        { input: nodes, value: "-1", error: "#idea-tree-max-nodes-error", text: "请输入 2 到 10000 的整数。", restore: async () => { await nodes.fill("100"); } },
        { input: nodes, value: "2.5", error: "#idea-tree-max-nodes-error", text: "请输入 2 到 10000 的整数。", restore: async () => { await nodes.fill("100"); } },
        { input: nodes, value: "10001", error: "#idea-tree-max-nodes-error", text: "请输入 2 到 10000 的整数。", restore: async () => { await nodes.fill("100"); } },
        { input: nodes, value: "", error: "#idea-tree-max-nodes-error", text: "请输入 2 到 10000 的整数。", restore: async () => { await nodes.fill("100"); } },
        { input: tokens, value: "0", error: "#idea-tree-max-tokens-error", text: "请输入不小于 1 的整数；留空表示不额外限制。", restore: async () => { await tokens.fill(before.maxTokens == null ? "" : String(before.maxTokens)); } },
        { input: tokens, value: "-1", error: "#idea-tree-max-tokens-error", text: "请输入不小于 1 的整数；留空表示不额外限制。", restore: async () => { await tokens.fill(before.maxTokens == null ? "" : String(before.maxTokens)); } },
        { input: tokens, value: "1.5", error: "#idea-tree-max-tokens-error", text: "请输入不小于 1 的整数；留空表示不额外限制。", restore: async () => { await tokens.fill(before.maxTokens == null ? "" : String(before.maxTokens)); } },
      ];
      // Start from known valid values so every restore is deterministic.
      await depth.fill("5");
      await nodes.fill("100");
      await tokens.fill("");
      for (const entry of invalidCases) {
        await entry.input.fill(entry.value);
        await expect(entry.input).toHaveAttribute("aria-invalid", "true");
        const error = settings.locator(entry.error);
        await expect(error).toBeVisible();
        await expect(error).toHaveText(entry.text);
        await expect(save).toBeDisabled();
        await entry.restore();
        await expect(entry.input).not.toHaveAttribute("aria-invalid", "true");
      }
      await page.waitForTimeout(300);
      expect(writes.filter(write => write.method === "PUT" && write.path === "/api/settings/idea-tree")).toHaveLength(0);
    });

    await journey.step("legal minimum, maximum and cleared bounds save and read back", "The form accepts each documented boundary and null token cap.", async () => {
      const saveAndRead = async (expected: Record<string, unknown>) => {
        const put = nextPut(page, async () => {
          await expect(save).toBeEnabled();
          await save.click();
        });
        const { body, status } = await put;
        expect(status).toBe(200);
        await expect(settings.locator('small[role="status"]')).toHaveText("已保存，对后续研究生效。");
        const persisted = await ideaTreeSettings(page);
        expect(persisted).toMatchObject(expected);
        expect(body).toMatchObject(expected);
        return persisted;
      };
      await depth.fill("1");
      await nodes.fill("2");
      await tokens.fill("1");
      await saveAndRead({ maxDepth: 1, maxNodes: 2, maxTokens: 1 });
      await depth.fill("20");
      await nodes.fill("10000");
      await tokens.fill("9007199254740991");
      await saveAndRead({ maxDepth: 20, maxNodes: 10000, maxTokens: 9007199254740991 });
      await tokens.fill("");
      await saveAndRead({ maxDepth: 20, maxNodes: 10000, maxTokens: null });
    });

    await journey.step("invalid API writes are rejected atomically", "Each 400 leaves every stored setting unchanged.", async () => {
      const current = await ideaTreeSettings(page);
      const rejected: Array<{ body: unknown; status: number; response: unknown }> = [];
      for (const body of [
        { maxDepth: 0, maxNodes: 99 },
        { maxDepth: 5, maxNodes: 10001 },
        { maxDepth: 1.5 },
        { maxTokens: 0 },
      ]) {
        const response = await requestJson(page, "PUT", "/api/settings/idea-tree", body);
        rejected.push({ body, status: response.status(), response: await response.json().catch(() => null) });
        expect(response.status(), JSON.stringify(body)).toBe(400);
        expect(await ideaTreeSettings(page)).toEqual(current);
      }
      await info.attach("api-rejections.json", { contentType: "application/json", body: JSON.stringify(rejected, null, 2) });
    });

    const baseline = { templateId: "scientific-hypothesis-general/v1", explorationIntensity: "standard", scoreDirection: "maximize", maxDepth: 7, maxNodes: 222, maxTokens: 400000 };
    await putIdeaTreeSettings(page, baseline);
    expect(await ideaTreeSettings(page)).toMatchObject(baseline);

    await openProjectSession(page, fixture);
    const sessionId = fixture.session.id;
    const sibling = await createSiblingSession(page, fixture, "继承全局的第二会话");
    const siblingId = String(sibling.id);
    const siblingBefore = await readJson<Record<string, any>>(page, `/api/sessions/${encodeURIComponent(siblingId)}/settings`);
    expect(siblingBefore.sources.ideaTreeOverride).toBe("unset");
    expect(siblingBefore.overrides.ideaTreeOverride ?? null).toBeNull();
    expect(await readJson<any[]>(page, `/api/sessions/${encodeURIComponent(siblingId)}/runs`)).toHaveLength(0);
    expect(await researchList(page, siblingId)).toHaveLength(0);

    const task = "用中文评估废水回收率与金属浸出 🔬";
    await page.locator("#composer-textarea").fill(task);
    const dialog = await openIdeaOverrideFromSessionMenu(page);

    await journey.step("the override dialog loads global values and ignores invalid numbers", "Invalid entries fall back to the inherited integer and no write is sent.", async () => {
      const depthInput = dialog.locator("#idea-override-max-depth");
      const nodesInput = dialog.locator("#idea-override-max-nodes");
      await expect(depthInput).toHaveValue("7");
      await expect(nodesInput).toHaveValue("222");
      await expect(dialog.locator(".idea-override-pinned")).toHaveCount(0);
      const mark = writes.length;
      for (const [input, invalid, fallback] of [[depthInput, "0", "7"], [depthInput, "-1", "7"], [depthInput, "1.5", "7"], [depthInput, "", "7"], [depthInput, "21", "7"], [nodesInput, "1", "222"], [nodesInput, "2.5", "222"], [nodesInput, "10001", "222"], [nodesInput, "", "222"]] as const) {
        await input.fill(invalid);
        await expect(input).toHaveValue(fallback);
        await expect(dialog.locator(".evolve-create-blocked")).toHaveCount(0);
      }
      await page.waitForTimeout(300);
      expect(writes.slice(mark).filter(write => write.method === "PATCH" && write.path === `/api/sessions/${encodeURIComponent(sessionId)}`)).toHaveLength(0);
    });

    const override = { templateId: "water-treatment-materials/v1", explorationIntensity: "quick", scoreDirection: "minimize", maxDepth: 1, maxNodes: 10000 };
    await dialog.locator("#idea-override-max-depth").fill("1");
    await dialog.locator("#idea-override-max-nodes").fill("10000");
    await dialog.locator(".list-select-trigger").click();
    await page.locator(".list-select-menu .list-select-option").filter({ hasText: "水处理材料" }).first().click();
    await expect(dialog.locator('.list-select-trigger[data-value="water-treatment-materials/v1"]')).toBeVisible();
    await dialog.locator(".idea-direction-card").filter({ hasText: "最小化" }).click();
    await dialog.locator(".idea-intensity-stop").filter({ hasText: "快速" }).click();
    await expect(dialog.locator(".idea-override-global.is-overridden")).toHaveCount(5);

    await journey.step("confirming the override seeds the command without sending it", "Only a session PATCH leaves the browser; the run and research counts do not move.", async () => {
      const beforeRuns = await readJson<any[]>(page, `/api/sessions/${encodeURIComponent(sessionId)}/runs`);
      const beforeResearch = await researchIds(page, sessionId);
      const beforeDetail = await readJson<Record<string, any>>(page, `/api/sessions/${encodeURIComponent(sessionId)}`);
      const mark = writes.length;
      await dialog.locator(".evolve-create-submit").click();
      await expect(dialog).toBeHidden();
      await expect(page.locator(".composer-command-text")).toHaveText("/idea-tree-team");
      await expect(page.locator("#composer-textarea")).toHaveValue(task);
      await page.waitForTimeout(400);
      const slice = writes.slice(mark);
      const patches = slice.filter(write => write.method === "PATCH" && write.path === `/api/sessions/${encodeURIComponent(sessionId)}`);
      expect(patches).toHaveLength(1);
      expect(patches[0].body).toEqual({ ideaTreeOverride: override });
      expect(slice.filter(write => write.method === "PATCH" && write.path === `/api/sessions/${encodeURIComponent(siblingId)}`)).toHaveLength(0);
      expect(await readJson<any[]>(page, `/api/sessions/${encodeURIComponent(sessionId)}/runs`)).toHaveLength(beforeRuns.length);
      expect(await researchIds(page, sessionId)).toEqual(beforeResearch);
      expect(userMessages(await readJson<Record<string, any>>(page, `/api/sessions/${encodeURIComponent(sessionId)}`))).toBe(userMessages(beforeDetail));
      const sessionSettings = await readJson<Record<string, any>>(page, `/api/sessions/${encodeURIComponent(sessionId)}/settings`);
      expect(sessionSettings.sources.ideaTreeOverride).toBe("session");
      expect(sessionSettings.overrides.ideaTreeOverride).toEqual(override);
      expect(await ideaTreeSettings(page)).toMatchObject(baseline);
      const siblingSettings = await readJson<Record<string, any>>(page, `/api/sessions/${encodeURIComponent(siblingId)}/settings`);
      expect(siblingSettings.sources.ideaTreeOverride).toBe("unset");
      expect(siblingSettings.overrides.ideaTreeOverride ?? null).toBeNull();
      expect(await readJson<any[]>(page, `/api/sessions/${encodeURIComponent(siblingId)}/runs`)).toHaveLength(0);
    });

    await journey.step("reopening shows the pinned override without writing", "The card restores the saved values and cancel keeps the seeded draft.", async () => {
      const reopened = await openIdeaOverrideFromSessionMenu(page);
      await expect(reopened.locator(".idea-override-pinned")).toBeVisible();
      await expect(reopened.locator(".idea-override-pinned")).toContainText("本次会话已固定部分参数；其余字段仍跟随全局设置。");
      await expect(reopened.locator("#idea-override-max-depth")).toHaveValue("1");
      await expect(reopened.locator("#idea-override-max-nodes")).toHaveValue("10000");
      await expect(reopened.locator(".idea-override-global.is-overridden")).toHaveCount(5);
      await expect(reopened.locator(".idea-override-global.is-overridden").first()).toContainText("已覆盖");
      const mark = writes.length;
      await reopened.getByRole("button", { name: "取消", exact: true }).click();
      await expect(reopened).toBeHidden();
      await page.waitForTimeout(400);
      expect(writes.slice(mark).filter(write => ["PATCH", "PUT"].includes(write.method))).toHaveLength(0);
      await expect(page.locator(".composer-command-text")).toHaveText("/idea-tree-team");
      await expect(page.locator("#composer-textarea")).toHaveValue(task);
    });

    let researchId = "";
    await journey.step("the seeded command runs once with merged session and global settings", "The research view records the override and global token cap.", async () => {
      const launched = await launchSeededResearch(page, sessionId, task);
      const view = launched.view as Record<string, any>;
      researchId = String(view.research.id);
      expect(view.research.status).toBe("completed");
      expect(view.research.settings).toMatchObject({ ...override, maxTokens: 400000 });
      expect(stub!.requests.length).toBeGreaterThan(0);
      expect(view.graph.nodes.length).toBeGreaterThan(0);
      const runs = await readJson<any[]>(page, `/api/sessions/${encodeURIComponent(sessionId)}/runs`);
      await info.attach("research-view.json", { contentType: "application/json", body: JSON.stringify(view, null, 2) });
      await info.attach("runs.json", { contentType: "application/json", body: JSON.stringify(runs, null, 2) });
      await info.attach("session-settings.json", { contentType: "application/json", body: JSON.stringify(await readJson(page, `/api/sessions/${encodeURIComponent(sessionId)}/settings`), null, 2) });
      await info.attach("edge-01.png", { contentType: "image/png", body: await page.screenshot() });
    });

    await journey.step("changing global defaults later leaves the existing research untouched", "The session override stays pinned; the sibling still inherits global defaults.", async () => {
      expect(researchId).not.toBe("");
      const nextGlobal = { maxDepth: 9, maxNodes: 333, maxTokens: 500000 };
      await putIdeaTreeSettings(page, nextGlobal);
      expect(await ideaTreeSettings(page)).toMatchObject(nextGlobal);
      const persisted = await researchView(page, sessionId, researchId);
      expect(persisted.research.settings).toMatchObject({ ...override, maxTokens: 400000 });
      const siblingAfter = await readJson<Record<string, any>>(page, `/api/sessions/${encodeURIComponent(siblingId)}/settings`);
      expect(siblingAfter.sources.ideaTreeOverride).toBe("unset");
      expect(siblingAfter.overrides.ideaTreeOverride ?? null).toBeNull();
    });
  } finally {
    try {
      if (before) await restoreIdeaTreeSettings(page, before);
    } finally {
      if (fixture && stub) await cleanupIdeaJourney(page, fixture, stub);
    }
  }
});

/**
 * E2E-META
 * Purpose: Research Idea Tree prompt bounds accept exactly 1000 characters, reject 1001 atomically, and command confirm/cancel never duplicate a send.
 * Steps:
 *   1. Check each global prompt mode, save a short prompt, clear it, and save a 1000-character prompt.
 *   2. Reject a 1001-character API write without touching any sibling setting.
 *   3. Cancel (button, Escape, X) and confirm the parameters card, then double-click the composer send button.
 * Environment: R layer: Linux real service stack with Hyperbot executor and local deterministic model; browser chromium.
 * Type: mocked
 * LLM: Loopback deterministic idea-research model; real Hyperbot tool loop.
 * WebSearch: none
 * PaperSources: none
 * MCP: none
 * OtherExternal: Local API, browser, Python research engine.
 * Credentials: E2E_API_TOKEN; local model fixture token only.
 * CostSideEffects: Temporary project/session/model removed in finally; global settings restored; no paid calls.
 */
test("IDEA-EDGE-02 prompt length bounds and one send after the parameters card", {
  tag: ["@mocked", "@category:e2e", "@os:linux", "@arch:amd64", "@arch:arm64", "@model:mock", "@sandbox:bubblewrap", "@fixture:research"],
}, async ({ page, journey }, info) => {
  test.setTimeout(360_000);
  journey.scenario({
    goal: "Bound Research Idea Tree prompt text at 1000 characters and prevent duplicate command sends",
    preconditions: ["Linux real API stack", "Hyperbot executor with local deterministic model", "zh-CN Desktop UI"],
  });
  await requireHyperbotStack(page, info);
  const writes = trackWrites(page);
  const before = await ideaTreeSettings(page);
  let fixture: Awaited<ReturnType<typeof createIdeaJourney>>["fixture"] | undefined;
  let stub: Awaited<ReturnType<typeof createIdeaJourney>>["stub"] | undefined;
  try {
    // The settings rail is only mounted inside a workspace; open one before visiting settings.
    const created = await createIdeaJourney(page);
    fixture = created.fixture;
    stub = created.stub;
    const settings = await openIdeaTreeSettings(page);
    const labels: Array<["设计阶段" | "汇总阶段" | "洞见传播", string]> = [
      ["设计阶段", "designSystemPrompt"],
      ["汇总阶段", "aggregatorSystemPrompt"],
      ["洞见传播", "propagateInsightSystemPrompt"],
    ];
    const contract: Array<Record<string, unknown>> = [];
    await journey.step("each prompt row only offers custom text up to 1000 characters", "Default/custom switches do not PUT until a prompt is saved.", async () => {
      const putBefore = writes.filter(write => write.method === "PUT" && write.path === "/api/settings/idea-tree").length;
      for (const [label] of labels) {
        const row = promptRow(settings, label);
        await choosePromptMode(page, row, "自定义");
        const textarea = row.locator("textarea.idea-prompt-textarea");
        await expect(textarea).toBeVisible();
        expect(await textarea.getAttribute("maxlength")).toBe("1000");
        await expect(row.locator(".idea-prompt-counter")).toHaveText("0/1000");
        await expect(row.locator(".idea-prompt-save-btn")).toBeDisabled();
        contract.push({ label, maxLength: 1000, initialCounter: "0/1000" });
        await choosePromptMode(page, row, "默认");
        await expect(row.locator("textarea.idea-prompt-textarea")).toHaveCount(0);
      }
      await page.waitForTimeout(400);
      expect(writes.filter(write => write.method === "PUT" && write.path === "/api/settings/idea-tree").length).toBe(putBefore);
      await info.attach("prompt-mode-contract.json", { contentType: "application/json", body: JSON.stringify(contract, null, 2) });
    });

    const designRow = promptRow(settings, "设计阶段");
    const shortPrompt = "设计阶段：优先考虑中文与 emoji 🔬";
    await journey.step("a short prompt saves through the row and clears back to the template", "Partial PUTs carry only the edited prompt key.", async () => {
      await choosePromptMode(page, designRow, "自定义");
      const textarea = designRow.locator("textarea.idea-prompt-textarea");
      await textarea.fill(shortPrompt);
      await expect(designRow.locator(".idea-prompt-save-btn")).toBeEnabled();
      const saved = await nextPut(page, async () => { await designRow.locator(".idea-prompt-save-btn").click(); });
      expect(saved.status).toBe(200);
      expect(saved.body).toEqual({ designSystemPrompt: shortPrompt });
      await expect.poll(async () => (await ideaTreeSettings(page)).designSystemPrompt).toBe(shortPrompt);
      const cleared = await nextPut(page, async () => { await choosePromptMode(page, designRow, "默认"); });
      expect(cleared.status).toBe(200);
      expect(cleared.body).toEqual({ designSystemPrompt: "" });
      await expect.poll(async () => (await ideaTreeSettings(page)).designSystemPrompt ?? "").toBe("");
      await choosePromptMode(page, designRow, "自定义");
      await expect(designRow.locator("textarea.idea-prompt-textarea")).toHaveValue("");
      await expect(designRow.locator(".idea-prompt-save-btn")).toBeDisabled();
      const beforeNoop = writes.filter(write => write.method === "PUT" && write.path === "/api/settings/idea-tree").length;
      await choosePromptMode(page, designRow, "默认");
      await page.waitForTimeout(400);
      expect(writes.filter(write => write.method === "PUT" && write.path === "/api/settings/idea-tree").length).toBe(beforeNoop);
    });

    const longPrompt = "字".repeat(996) + "🔬".repeat(2);
    expect(longPrompt.length).toBe(1000);
    await journey.step("the 1000-character boundary is accepted", "The counter and save button agree with the maxlength contract.", async () => {
      await choosePromptMode(page, designRow, "自定义");
      const textarea = designRow.locator("textarea.idea-prompt-textarea");
      await textarea.fill(longPrompt);
      await expect(textarea).toHaveValue(longPrompt);
      await expect(designRow.locator(".idea-prompt-counter")).toHaveText("1000/1000");
      await expect(designRow.locator(".idea-prompt-save-btn")).toBeEnabled();
      const saved = await nextPut(page, async () => { await designRow.locator(".idea-prompt-save-btn").click(); });
      expect(saved.status).toBe(200);
      expect(saved.body).toEqual({ designSystemPrompt: longPrompt });
      await expect.poll(async () => (await ideaTreeSettings(page)).designSystemPrompt).toBe(longPrompt);
      await info.attach("prompt-boundary.json", { contentType: "application/json", body: JSON.stringify({ length: longPrompt.length, counter: "1000/1000", savedLength: (await ideaTreeSettings(page)).designSystemPrompt.length }, null, 2) });
    });

    await journey.step("a 1001-character API write is rejected atomically", "The neighbouring maxDepth change is not applied either.", async () => {
      const current = await ideaTreeSettings(page);
      const changedDepth = current.maxDepth === 20 ? 19 : current.maxDepth + 1;
      const response = await requestJson(page, "PUT", "/api/settings/idea-tree", { designSystemPrompt: "x".repeat(1001), maxDepth: changedDepth });
      const rejection = { status: response.status(), body: await response.json().catch(() => null), sent: { length: 1001, changedDepth } };
      expect(response.status()).toBe(400);
      await info.attach("prompt-api-rejection.json", { contentType: "application/json", body: JSON.stringify(rejection, null, 2) });
      const after = await ideaTreeSettings(page);
      expect(after).toEqual(current);
      expect(after.designSystemPrompt).toBe(longPrompt);
      expect(after.maxDepth).toBe(current.maxDepth);
      const cleared = await nextPut(page, async () => { await choosePromptMode(page, designRow, "默认"); });
      expect(cleared.body).toEqual({ designSystemPrompt: "" });
      const clean = await ideaTreeSettings(page);
      expect(clean.designSystemPrompt ?? "").toBe("");
      expect(clean.maxDepth).toBe(current.maxDepth);
      expect(clean.maxNodes).toBe(current.maxNodes);
      expect(clean.maxTokens).toBe(current.maxTokens);
      expect(clean.aggregatorSystemPrompt ?? "").toBe(current.aggregatorSystemPrompt ?? "");
      expect(clean.propagateInsightSystemPrompt ?? "").toBe(current.propagateInsightSystemPrompt ?? "");
    });

    const task = "用中文评估：回收率与金属浸出 🔬";
    await openProjectSession(page, fixture);
    const sessionId = fixture.session.id;
    const sibling = await createSiblingSession(page, fixture, "空任务保护的第二会话");
    const siblingId = String(sibling.id);
    const commandText = `/idea-tree-team ${task}`;
    await journey.step("cancel, Escape and the close button restore the draft without sending", "None of the dismissals creates a run, user message, research or session write.", async () => {
      const detail = () => readJson<Record<string, any>>(page, `/api/sessions/${encodeURIComponent(sessionId)}`);
      const runs = () => readJson<any[]>(page, `/api/sessions/${encodeURIComponent(sessionId)}/runs`);
      const initialRuns = await runs();
      const initialMessages = userMessages(await detail());
      const initialResearch = await researchIds(page, sessionId);
      const assertUntouched = async (mark: number) => {
        expect(userMessages(await detail())).toBe(initialMessages);
        expect((await runs()).filter(run => !initialRuns.some(old => old.id === run.id))).toHaveLength(0);
        expect(await researchIds(page, sessionId)).toEqual(initialResearch);
        const slice = writes.slice(mark);
        expect(slice.filter(write => write.method === "POST" && write.path === `/api/sessions/${encodeURIComponent(sessionId)}/messages`)).toHaveLength(0);
        expect(slice.filter(write => write.method === "PATCH" && tracksSessionPath(write.path, sessionId))).toHaveLength(0);
        expect(slice.filter(write => write.method === "PUT" && write.path === "/api/settings/idea-tree")).toHaveLength(0);
      };
      const openBySend = async () => {
        await page.locator("#composer-textarea").fill(commandText);
        await desktopSendButton(page).click();
        const dialog = page.getByRole("dialog", { name: "研究思路树参数", exact: true });
        await expect(dialog).toBeVisible();
        return dialog;
      };

      let mark = writes.length;
      let dialog = await openBySend();
      await page.waitForTimeout(300);
      await assertUntouched(mark);
      await dialog.getByRole("button", { name: "取消", exact: true }).click();
      await expect(dialog).toBeHidden();
      await expect(page.locator("#composer-textarea")).toHaveValue(commandText);
      await page.waitForTimeout(300);
      await assertUntouched(mark);

      mark = writes.length;
      dialog = await openBySend();
      await page.keyboard.press("Escape");
      await expect(dialog).toBeHidden();
      await expect(page.locator("#composer-textarea")).toHaveValue(commandText);
      await page.waitForTimeout(300);
      await assertUntouched(mark);

      mark = writes.length;
      dialog = await openBySend();
      await dialog.locator(".modal-close").click();
      await expect(dialog).toBeHidden();
      await expect(page.locator("#composer-textarea")).toHaveValue(commandText);
      await page.waitForTimeout(300);
      await assertUntouched(mark);

      mark = writes.length;
      dialog = await openBySend();
      await dialog.locator(".evolve-create-submit").click();
      await expect(dialog).toBeHidden();
      await expect(page.locator(".composer-command-text")).toHaveText("/idea-tree-team");
      await expect(page.locator("#composer-textarea")).toHaveValue(task);
      await page.waitForTimeout(300);
      await assertUntouched(mark);

      await journey.step("double-clicking the send button creates exactly one run", "One POST, one user message and one completed research; the local model is called.", async () => {
        const beforeRuns = await runs();
        const beforeMessages = userMessages(await detail());
        const beforeResearch = await researchIds(page, sessionId);
        const mark2 = writes.length;
        await desktopSendButton(page).dblclick();
        let createdRun: any;
        await expect.poll(async () => {
          const fresh = (await runs()).filter(run => !beforeRuns.some(old => old.id === run.id)
            && !run.automaticWake && !run.configurationContinuation && !run.configurationResume);
          createdRun = fresh.length === 1 ? fresh[0] : undefined;
          return fresh.length;
        }, { message: "a double click must leave one user run", timeout: 30_000 }).toBe(1);
        await info.attach("double-click-run.json", { contentType: "application/json", body: JSON.stringify(createdRun, null, 2) });
        const view = await waitForNewResearch(page, sessionId, beforeResearch, 180_000);
        const finalRuns = await runs();
        const newRuns = finalRuns.filter(run => !beforeRuns.some(old => old.id === run.id));
        expect(newRuns).toHaveLength(1);
        expect(newRuns[0].status).toBe("completed");
        expect(userMessages(await detail())).toBe(beforeMessages + 1);
        const slice = writes.slice(mark2);
        expect(slice.filter(write => write.method === "POST" && write.path === `/api/sessions/${encodeURIComponent(sessionId)}/messages`)).toHaveLength(1);
        expect(slice.filter(write => write.method === "PATCH" && tracksSessionPath(write.path, sessionId))).toHaveLength(0);
        expect(stub!.requests.length).toBeGreaterThan(0);
        expect(view.graph.nodes.length).toBeGreaterThan(0);
        const research = await researchList(page, sessionId);
        expect(research.filter(item => !beforeResearch.has(item.research.id))).toHaveLength(1);
        await info.attach("research-view.json", { contentType: "application/json", body: JSON.stringify(view, null, 2) });
        await info.attach("edge-02.png", { contentType: "image/png", body: await page.screenshot() });
      });

      await journey.step("a bare command in the sibling session is disabled with an explanation", "The sibling keeps its inherited defaults and no message is sent.", async () => {
        await openProjectSession(page, { project: fixture!.project, session: sibling });
        const beforeB = await readJson<any[]>(page, `/api/sessions/${encodeURIComponent(siblingId)}/runs`);
        const beforeBResearch = await researchList(page, siblingId);
        const markB = writes.length;
        await page.locator("#composer-textarea").fill("/idea-tree-team");
        await expect(desktopSendButton(page)).toBeDisabled();
        const hint = page.locator("#composer-idea-task-hint");
        await expect(hint).toBeVisible();
        await expect(hint).toHaveText("请先补充研究任务再发送：只有研究思路树命令无法开始研究。");
        await page.locator("#composer-textarea").fill("");
        await expect(hint).toHaveCount(0);
        await page.waitForTimeout(300);
        expect(writes.slice(markB).filter(write => write.method !== "GET")).toEqual([]);
        expect(await readJson<any[]>(page, `/api/sessions/${encodeURIComponent(siblingId)}/runs`)).toHaveLength(beforeB.length);
        expect(await researchList(page, siblingId)).toHaveLength(beforeBResearch.length);
        const siblingSettings = await readJson<Record<string, any>>(page, `/api/sessions/${encodeURIComponent(siblingId)}/settings`);
        expect(siblingSettings.sources.ideaTreeOverride).toBe("unset");
        expect(siblingSettings.overrides.ideaTreeOverride ?? null).toBeNull();
        expect(await ideaTreeSettings(page)).toMatchObject({ maxDepth: before.maxDepth, maxNodes: before.maxNodes, maxTokens: before.maxTokens });
        await info.attach("bare-command.png", { contentType: "image/png", body: await page.screenshot() });
      });
    });
  } finally {
    try {
      if (before) await restoreIdeaTreeSettings(page, before);
    } finally {
      if (fixture && stub) await cleanupIdeaJourney(page, fixture, stub);
    }
  }
});

/**
 * E2E-META
 * Purpose: A completed Research Idea Tree panel handles an unavailable service, an empty tree and a partial node, then recovers the real tree.
 * Steps:
 *   1. Run one real research and capture its graph view.
 *   2. Route the research get operation to 503, empty and single-partial-node controlled views and check each UI state.
 *   3. Remove the route and prove the panel and API return the real graph without data loss.
 * Environment: R layer: Linux real service stack with Hyperbot executor and local deterministic model; browser chromium.
 * Type: mocked
 * LLM: Loopback deterministic idea-research model; real Hyperbot tool loop.
 * WebSearch: none
 * PaperSources: none
 * MCP: none
 * OtherExternal: Controlled Playwright route responses layered over the real local stack; no external service.
 * Credentials: E2E_API_TOKEN; local model fixture token only.
 * CostSideEffects: Temporary project/session/model removed in finally; global settings restored; no paid calls.
 */
test("IDEA-EDGE-03 an unavailable, empty and partial Research Idea Tree panel recovers the real tree", {
  tag: ["@mocked", "@category:e2e", "@os:linux", "@arch:amd64", "@arch:arm64", "@model:mock", "@sandbox:bubblewrap", "@fixture:research"],
}, async ({ page, journey }, info) => {
  test.setTimeout(360_000);
  journey.scenario({
    goal: "Render 503, empty and partial Research Idea Tree views and recover the real graph",
    preconditions: ["Linux real API stack", "Hyperbot executor with local deterministic model", "zh-CN Desktop UI"],
  });
  await requireHyperbotStack(page, info);
  const before = await ideaTreeSettings(page);
  let fixture: Awaited<ReturnType<typeof createIdeaJourney>>["fixture"] | undefined;
  let stub: Awaited<ReturnType<typeof createIdeaJourney>>["stub"] | undefined;
  const matchingResearch = (url: URL) => url.pathname === researchPath(fixture?.session.id ?? "missing");
  let handler: ((route: Route) => Promise<void>) | undefined;
  try {
    const created = await createIdeaJourney(page);
    fixture = created.fixture;
    stub = created.stub;
    const sessionId = fixture.session.id;
    const launched = await startIdeaResearch(page, sessionId, "用中文评估废水回收率与金属浸出 🔬");
    const realView = launched.view as Record<string, any>;
    expect(realView.graph.nodes.length).toBeGreaterThan(0);
    const initialResearchIds = (await researchList(page, sessionId)).map(item => item.research.id).sort();
    expect(initialResearchIds).toContain(realView.research.id);
    await info.attach("real-research-view.json", { contentType: "application/json", body: JSON.stringify(realView, null, 2) });

    const panelSelector = 'section.idea-panel[aria-label="研究思路树"]';
    await journey.step("the real completed research opens with its real nodes", "The baseline graph is non-empty before any route is layered.", async () => {
      const realPanel = await openCompletedResearchPanel(page);
      await expect(realPanel.locator(".idea-tree-node").first()).toBeVisible();
      expect(await realPanel.locator(".idea-tree-node").count()).toBe(realView.graph.nodes.length);
      await info.attach("edge-03-real.png", { contentType: "image/png", body: await page.screenshot() });
      await closeResearchPanel(realPanel);
    });

    const zeroView = structuredClone(realView);
    zeroView.research = {
      ...zeroView.research,
      status: "completed",
      phase: "completed",
      round: 0,
      batch: [],
      batchCompleted: 0,
      activities: [],
      tokens: 0,
      usageKnown: false,
      pendingStop: null,
      reason: null,
      currentNodeId: null,
    };
    delete zeroView.research.unreportedBudgetEstimate;
    zeroView.graph = {
      ...zeroView.graph,
      revision: Number(realView.graph.revision) + 1,
      updatedAt: new Date().toISOString(),
      nodes: [],
      edges: [],
    };
    const candidate = realView.graph.nodes.find((node: any) => node.kind === "candidate" && node.score !== null) ?? realView.graph.nodes[0];
    const partialNode = structuredClone(candidate);
    Object.assign(partialNode, {
      id: "controlled-partial-node",
      parentId: null,
      childrenIds: [],
      depth: 0,
      kind: "candidate",
      hypothesis: "受控单节点：缺少可选阶段与评分",
      score: null,
      insight: null,
      status: "done",
      searchStatus: "active",
      priority: 0,
      artifactRefs: [],
      pruneReason: null,
      activeExecutionId: null,
      lastExecutionId: null,
      completedResultHandle: null,
    });
    delete partialNode.stages;
    delete partialNode.result;
    delete partialNode.subagentIds;
    delete partialNode.trimmedDirection;
    delete partialNode.insightRecords;
    const oneView = structuredClone(zeroView);
    oneView.graph = {
      ...zeroView.graph,
      revision: Number(zeroView.graph.revision) + 1,
      updatedAt: new Date().toISOString(),
      nodes: [partialNode],
      edges: [],
    };
    const controlled = {
      source: "controlled test response, not product output; the real view is attached separately as real-research-view.json",
      zeroView,
      oneView,
    };
    await info.attach("controlled-views.json", { contentType: "application/json", body: JSON.stringify(controlled, null, 2) });

    let mode: "503" | "empty" | "one" | "real" = "503";
    const mockLog: Array<Record<string, unknown>> = [];
    handler = async (route: Route) => {
      const request = route.request();
      if (request.method() === "POST") {
        let body: Record<string, any> | undefined;
        try { body = request.postDataJSON(); } catch { body = undefined; }
        if (body?.operation === "get") {
          if (mode === "503") {
            mockLog.push({ mode, method: "POST", operation: "get", researchId: body.researchId, status: 503 });
            await route.fulfill({ status: 503, contentType: "application/json", body: JSON.stringify({ error: "Idea Tree research is unavailable" }) });
            return;
          }
          const view = mode === "empty" ? zeroView : mode === "one" ? oneView : realView;
          mockLog.push({ mode, method: "POST", operation: "get", researchId: body.researchId, status: 200 });
          await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(view) });
          return;
        }
      }
      mockLog.push({ mode, method: request.method(), operation: "pass-through", status: 0 });
      await route.continue();
    };
    await page.route(matchingResearch, handler);

    const openCard = async () => {
      await page.locator(".idea-run-card.is-completed").first().click();
      const panel = page.locator(panelSelector).first();
      await expect(panel).toBeVisible();
      return panel;
    };

    await journey.step("a 503 response explains that the service is not ready", "The tree and empty copy are absent and retry is visible.", async () => {
      mode = "503";
      await page.locator(".idea-run-card.is-completed").first().click();
      const unavailable = page.locator(".idea-panel-unavailable");
      await expect(unavailable).toBeVisible();
      await expect(unavailable).toHaveText("研究思路树服务尚未就绪，请稍候片刻再试。");
      await expect(page.getByRole("button", { name: "重试", exact: true })).toBeVisible();
      expect(await page.locator(".idea-tree-node").count()).toBe(0);
      expect(await page.locator(".idea-tree-empty").count()).toBe(0);
      await info.attach("edge-03-503.png", { contentType: "image/png", body: await page.screenshot() });
    });

    await journey.step("retry with an empty completed research shows no invented score or tokens", "The empty copy, metrics and unreported token pill agree.", async () => {
      mode = "empty";
      await page.getByRole("button", { name: "重试", exact: true }).click();
      const empty = page.locator(".idea-tree-empty");
      await expect(empty).toBeVisible();
      await expect(empty).toHaveText("这棵研究树还没有节点。");
      expect(await page.locator(".idea-tree-node").count()).toBe(0);
      await page.getByRole("tab", { name: "任务概述", exact: true }).click();
      const metric = (label: string) => page.locator(".idea-metric-cell").filter({ has: page.locator(".idea-metric-label", { hasText: label }) }).locator(".idea-metric-value");
      await expect(metric("最优结果分数")).toHaveText("--");
      await expect(metric("Token")).toHaveText("--");
      await expect(page.locator(".idea-progress-pill").filter({ hasText: "token 用量未上报" })).toBeVisible();
      await info.attach("edge-03-empty.png", { contentType: "image/png", body: await page.screenshot() });
    });

    await journey.step("a partial node shows only the stages it has and keeps missing scores empty", "The detail drawer renders into placeholder sections without an assessment section.", async () => {
      await closeResearchPanel(page.locator(panelSelector).first());
      mode = "one";
      const panel = await openCard();
      await expect(panel.locator(".idea-tree-node")).toHaveCount(1);
      await panel.locator(".idea-tree-node").click();
      const detail = page.locator('aside.idea-node-detail[aria-label="节点详情"]').first();
      await expect(detail).toBeVisible();
      await expect(detail.locator(".idea-node-hypothesis")).toContainText("受控单节点：缺少可选阶段与评分");
      const score = detail.locator(".idea-drawer-metric").filter({ has: page.locator(".idea-drawer-metric-label", { hasText: "评分" }) });
      await expect(score.locator(".idea-drawer-metric-value")).toHaveText("--");
      await expect(detail.locator(".idea-drawer-section-title").filter({ hasText: "评估" })).toHaveCount(0);
      for (const title of ["产物", "设计", "汇总", "洞见"]) {
        await expect(detail.locator(".idea-drawer-section-title").filter({ hasText: title })).toHaveCount(1);
      }
      await expect(detail.locator(".idea-drawer-section-status").filter({ hasText: "暂无" })).toHaveCount(4);
      await detail.locator(".idea-drawer-section-head").filter({ hasText: "设计" }).click();
      await expect(detail.locator(".idea-drawer-empty-stage")).toBeVisible();
      await expect(detail.locator(".idea-drawer-empty-stage")).toHaveText("暂无");
      await info.attach("edge-03-partial.png", { contentType: "image/png", body: await page.screenshot() });
    });

    await journey.step("removing the route restores the original real tree and API view", "The real graph and persisted research are unchanged.", async () => {
      await closeResearchPanel(page.locator(panelSelector).first());
      mode = "real";
      await page.unroute(matchingResearch, handler);
      handler = undefined;
      const panel = await openCard();
      await expect(panel.locator(".idea-tree-node").first()).toBeVisible();
      expect(await panel.locator(".idea-tree-node").count()).toBe(realView.graph.nodes.length);
      const list = await researchList(page, sessionId);
      expect(list.map(item => item.research.id)).toContain(realView.research.id);
      await info.attach("research-list.json", { contentType: "application/json", body: JSON.stringify({ initialResearchIds, list }, null, 2) });
      const recovered = await researchView(page, sessionId, String(realView.research.id));
      expect(recovered.graph).toEqual(realView.graph);
      await info.attach("mock-requests.json", { contentType: "application/json", body: JSON.stringify(mockLog, null, 2) });
      await info.attach("edge-03-recovered.png", { contentType: "image/png", body: await page.screenshot() });
    });
  } finally {
    if (handler) await page.unroute(matchingResearch, handler);
    try {
      if (before) await restoreIdeaTreeSettings(page, before);
    } finally {
      if (fixture && stub) await cleanupIdeaJourney(page, fixture, stub);
    }
  }
});

/**
 * E2E-META
 * Purpose: A legacy hypothesis tree card opens a read-only panel with node details while the real research API stays empty and no writes occur.
 * Steps:
 *   1. Install a legacy graph response for the session and verify its card wording and node count.
 *   2. Open the legacy panel, inspect its node detail and assert no lifecycle controls or mutation requests.
 *   3. Reload and verify the read-only panel again while the real graph API and research list stay empty.
 * Environment: R layer: Linux real service stack with Hyperbot executor and local deterministic model; browser chromium.
 * Type: mocked
 * LLM: Loopback deterministic idea-research model; real Hyperbot tool loop.
 * WebSearch: none
 * PaperSources: none
 * MCP: none
 * OtherExternal: Controlled Playwright route response for the legacy graph; real local session API elsewhere.
 * Credentials: E2E_API_TOKEN; local model fixture token only.
 * CostSideEffects: Temporary project/session/model removed in finally; global settings restored; no paid calls.
 */
test("IDEA-EDGE-04 a legacy hypothesis tree is read-only and never writes back", {
  tag: ["@mocked", "@category:e2e", "@os:linux", "@arch:amd64", "@arch:arm64", "@model:mock", "@sandbox:bubblewrap", "@fixture:research"],
}, async ({ page, journey }, info) => {
  test.setTimeout(300_000);
  journey.scenario({
    goal: "Keep a legacy hypothesis tree view-only across open, node detail and reload",
    preconditions: ["Linux real API stack", "Hyperbot executor with local deterministic model", "zh-CN Desktop UI"],
  });
  await requireHyperbotStack(page, info);
  const before = await ideaTreeSettings(page);
  const writes = trackWrites(page);
  let fixture: Awaited<ReturnType<typeof createIdeaJourney>>["fixture"] | undefined;
  let stub: Awaited<ReturnType<typeof createIdeaJourney>>["stub"] | undefined;
  let legacyGets = 0;
  const legacyRequests: Array<Record<string, unknown>> = [];
  let handler: ((route: Route) => Promise<void>) | undefined;
  const matchingGraph = (url: URL) => url.pathname === graphPath(fixture?.session.id ?? "missing");
  try {
    const created = await createIdeaJourney(page, { open: false, replyOnly: true });
    fixture = created.fixture;
    stub = created.stub;
    const sessionId = fixture.session.id;
    expect(await researchList(page, sessionId)).toHaveLength(0);
    expect(await readJson<any[]>(page, `/api/sessions/${encodeURIComponent(sessionId)}/runs`)).toHaveLength(0);
    // A legacy Idea Tree session predates the research API and was created by
    // an Evolve run. Seeding that historical run also keeps the task tab open:
    // without any run/research the panel's empty-runs effect resets it to
    // artifacts before the legacy panel renders (tracked as bug #2928). The
    // route is a read-only fixture; no Evolve run is started or changed.
    const legacyRun = {
      algorithm: "openevolve",
      candidates: 1,
      costCents: 0,
      createdAt: "2026-12-20T07:50:00.000Z",
      finishedAt: "2026-12-20T08:00:00.000Z",
      goal: {
        algorithm: "openevolve",
        baselineProgramCas: "legacy-baseline",
        budget: {},
        checkpointMode: "confirm",
        frozen: [],
        modelId: "fixture",
        schemaVersion: 2,
        scorecard: {},
        statement: "旧版假设树研究",
      },
      id: "legacy-evolve-run-1",
      lastSeq: 0,
      sessionId,
      status: "completed",
      tokens: 0,
    };
    await info.attach("legacy-run-fixture.json", {
      contentType: "application/json",
      body: JSON.stringify(legacyRun, null, 2),
    });
    await page.route(
      (url) => url.pathname === "/api/evolve/runs",
      async (route) => {
        if (route.request().method() !== "GET") {
          await route.continue();
          return;
        }
        await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify([legacyRun]) });
      },
    );
    const realBefore = await readJson<Record<string, any>>(page, graphPath(sessionId));
    expect(realBefore).toEqual({ graph: null, hasIdeaTreeRun: false, treeIds: [] });
    await info.attach("legacy-real-before.json", { contentType: "application/json", body: JSON.stringify(realBefore, null, 2) });

    const legacyNode = {
      id: "legacy-node-1",
      hypothesis: "旧版假设：在近中性条件下用 Fe/Mn 催化剂提升回收率并抑制浸出。",
      parentId: null,
      childrenIds: [],
      depth: 0,
      priority: 1,
      score: 8,
      insight: "旧版研究仅保留结论。",
      status: "done",
      searchStatus: "active",
      artifactRefs: [],
      attemptCount: 1,
      activeExecutionId: null,
      lastExecutionId: "legacy-exec-1",
      completedResultHandle: "legacy-result-1",
      pruneReason: null,
      createdAt: "2026-12-20T08:00:00.000Z",
      updatedAt: "2026-12-20T08:10:00.000Z",
    };
    const legacyResponse = {
      graph: {
        objective: "旧版假设树只读研究",
        revision: 3,
        treeId: "legacy-tree-1",
        updatedAt: "2026-12-20T08:10:00.000Z",
        nodes: [legacyNode],
        edges: [],
      },
      hasIdeaTreeRun: true,
      treeIds: ["legacy-tree-1"],
    };
    const legacyJson = JSON.stringify(legacyResponse);
    const beforeHash = createHash("sha256").update(legacyJson).digest("hex");
    await info.attach("legacy-fixture.json", { contentType: "application/json", body: legacyJson });
    handler = async (route: Route) => {
      const request = route.request();
      legacyRequests.push({ method: request.method(), path: new URL(request.url()).pathname, at: Date.now() });
      if (request.method() !== "GET") {
        await route.continue();
        return;
      }
      legacyGets += 1;
      await route.fulfill({ status: 200, contentType: "application/json", body: legacyJson });
    };
    await page.route(matchingGraph, handler);

    // The legacy card is a transcript foot; a fresh Session has no turns yet and
    // renders the landing page, so give it one completed ordinary reply first.
    await openProjectSession(page, fixture);
    const seedRun = await sendUserMessage(page, sessionId, "只回复 OK，不要调用任何工具。");
    const seedFinished = await waitForRunTerminal(page, sessionId, seedRun.id);
    expect(seedFinished.status, `seed run ${seedRun.id}: ${seedFinished.error ?? seedFinished.reason ?? ""}`).toBe("completed");
    await expect(page.locator(".message.assistant").last()).toBeVisible({ timeout: 60_000 });

    const openLegacy = async () => {
      const card = page.locator(".evolve-run-card.idea-run-card.is-legacy").first();
      await expect(card).toBeVisible({ timeout: 60_000 });
      await expect(card.locator(".evolve-run-title")).toHaveText("旧版假设树");
      await expect(card.locator(".evolve-run-state.is-quiet")).toContainText("1 个节点");
      await expect(card.locator(".evolve-run-meta")).toContainText("这条会话的树来自旧版本，只提供查看，不能在桌面端继续推进。");
      await card.click();
      // The historical Evolve run keeps the task tab from resetting to
      // artifacts (bug #2928). Selecting 任务 directly still verifies the
      // read-only legacy panel this BOUND case covers.
      await page.getByRole("tab", { name: "任务", exact: true }).click();
      const panel = page.locator('section.idea-panel[aria-label="假设树"]').first();
      await expect(panel).toBeVisible();
      await expect(panel.locator(".eyebrow")).toHaveText("旧版假设树");
      await expect(panel.locator("h2")).toHaveText("旧版假设树只读研究");
      await expect(panel.locator(".idea-panel-reason")).toContainText("这条会话的树来自旧版本，只提供查看，不能在桌面端继续推进。");
      await expect(panel.locator(".idea-panel-actions")).toHaveCount(0);
      await expect(panel.locator(".idea-panel-progress")).toHaveCount(0);
      await expect(panel.getByRole("button", { name: /暂停|继续|结束|重试/ })).toHaveCount(0);
      await expect(panel.locator(".idea-tree-node")).toHaveCount(1);
      return panel;
    };

    let firstOpenMark = 0;
    await journey.step("the legacy card and read-only panel show the stored node", "The legacy wording, node count and node detail are visible.", async () => {
      firstOpenMark = writes.length;
      const panel = await openLegacy();
      await panel.locator(".idea-tree-node").click();
      const detail = page.locator('aside.idea-node-detail[aria-label="节点详情"]').first();
      await expect(detail).toBeVisible();
      await expect(detail.locator(".idea-node-hypothesis")).toContainText("旧版假设：在近中性条件下用 Fe/Mn 催化剂提升回收率并抑制浸出");
      await info.attach("edge-04-panel.png", { contentType: "image/png", body: await page.screenshot() });
    });

    const assertReadOnly = async (mark: number, label: string) => {
      await page.waitForTimeout(400);
      const slice = writes.slice(mark);
      const researchWrites = slice.filter(write => write.path.includes("/idea-tree/research"));
      const runWrites = slice.filter(write => write.path.endsWith("/runs") || write.path.endsWith("/messages"));
      const patchWrites = slice.filter(write => write.method === "PATCH" && tracksSessionPath(write.path, sessionId));
      expect(researchWrites, `${label}: research writes`).toEqual([]);
      expect(runWrites, `${label}: run writes`).toEqual([]);
      expect(patchWrites, `${label}: session patches`).toEqual([]);
      expect(await researchList(page, sessionId)).toHaveLength(0);
      expect(await readJson<Record<string, any>>(page, graphPath(sessionId))).toEqual({ graph: null, hasIdeaTreeRun: false, treeIds: [] });
      expect(legacyGets).toBeGreaterThan(0);
      expect(legacyRequests.every(request => request.method === "GET")).toBe(true);
    };

    await journey.step("opening and clicking the legacy tree sends no writes", "Real research stays empty and the real graph API stays null.", async () => {
      await assertReadOnly(firstOpenMark, "first open");
      expect(createHash("sha256").update(JSON.stringify(legacyResponse)).digest("hex")).toBe(beforeHash);
      await info.attach("legacy-requests.json", { contentType: "application/json", body: JSON.stringify(legacyRequests, null, 2) });
    });

    await journey.step("reloading keeps the legacy view read-only", "The route still serves the legacy graph and the real APIs stay untouched.", async () => {
      const mark = writes.length;
      await page.reload();
      await openProjectSession(page, fixture!);
      const panel = await openLegacy();
      await panel.locator(".idea-tree-node").click();
      const detail = page.locator('aside.idea-node-detail[aria-label="节点详情"]').first();
      await expect(detail).toBeVisible();
      await expect(detail.locator(".idea-node-hypothesis")).toContainText("旧版假设：在近中性条件下用 Fe/Mn 催化剂提升回收率并抑制浸出");
      await assertReadOnly(mark, "after reload");
      expect(legacyGets).toBeGreaterThanOrEqual(2);
      expect(createHash("sha256").update(JSON.stringify(legacyResponse)).digest("hex")).toBe(beforeHash);
      await info.attach("legacy-real-after.json", { contentType: "application/json", body: JSON.stringify(await readJson(page, graphPath(sessionId)), null, 2) });
      await info.attach("edge-04-reload.png", { contentType: "image/png", body: await page.screenshot() });
    });
  } finally {
    if (handler) await page.unroute(matchingGraph, handler);
    try {
      if (before) await restoreIdeaTreeSettings(page, before);
    } finally {
      if (fixture && stub) await cleanupIdeaJourney(page, fixture, stub);
    }
  }
});
