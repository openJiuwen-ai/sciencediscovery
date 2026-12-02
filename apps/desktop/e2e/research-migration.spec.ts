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

/**
 * E2E-META
 * Purpose: Verify Evolve runtime retry, read-only snapshot branching boundaries and restored Idea Tree run metadata.
 * Steps:
 *   1. Open Evolve with an uninitialized runtime, fill a draft, and retry preparation after a failed attempt in each locale.
 *   2. Copy a prompt from a read-only snapshot, continue it, and branch from the continued reply.
 *   3. Reload the branch and verify its source is the continuation and the original snapshot remains read-only.
 *   4. Reload saved Idea Tree records and open each by identity to check its round, status and controls.
 *   5. Open a restored workspace file with no renderer and compare the download with the original bytes.
 * Environment: Isolated Desktop Vite app with deterministic local API mocks.
 * Type: mocked
 * LLM: none
 * WebSearch: none
 * PaperSources: none
 * MCP: none
 * OtherExternal: none
 * Credentials: fixture access token only
 * CostSideEffects: isolated browser and clipboard state only
 */
import { readFile } from "node:fs/promises";

import { expect, test } from "@playwright/test";
import { strToU8, zipSync } from "fflate";
import type { IdeaResearchState } from "@sciencediscovery/schema";

import type { EvolveStatus } from "../src/api/evolve.js";
import { CREATED_AT, TOKEN, TOKEN_STORAGE_KEY, installMockApi, makeSession, makeSessionWithTranscript } from "./fixtures.js";

const locales = [
  {
    id: "en",
    sessionSettings: "Session settings",
    evolution: "Program evolution experiment",
    create: "New evolution run",
    task: "Task",
    fill: "Fill input",
    details: "View details",
    runtime: "The evolution runtime is unavailable",
    prepare: "Prepare runtime",
    closeRuntime: "Close runtime setup",
    send: "Send",
  },
  {
    id: "zh-CN",
    sessionSettings: "会话设置",
    evolution: "程序演进实验",
    create: "新建程序演进实验",
    task: "任务描述",
    fill: "填入输入框",
    details: "查看详情",
    runtime: "演化运行时不可用",
    prepare: "准备运行时",
    closeRuntime: "关闭运行时设置",
    send: "发送",
  },
] as const;

test.beforeEach(async ({ page }) => {
  await page.addInitScript(
    ([key, token]) => localStorage.setItem(key, token),
    [TOKEN_STORAGE_KEY, TOKEN] as const,
  );
});

for (const locale of locales) {
  test(`explicit Evolve preparation and retry preserve the draft (${locale.id})`, { tag: "@mocked" }, async ({ page }) => {
    await page.addInitScript((id) => localStorage.setItem("sciencediscovery-desktop:locale", id), locale.id);
    const mock = await installMockApi(page, { sessions: [makeSessionWithTranscript()] });
    await page.route("**/api/sessions/*/idea-tree/research", (route) => route.fulfill({ json: { items: [] } }));
    const draft = "Keep the original sort order for equal values.";
    const failure = "Fixture runtime preparation failed";
    let runtime: EvolveStatus = {
      canInitialize: true,
      sandbox: "bwrap",
      state: "not_initialized",
    };
    let attempts = 0;
    await page.route("**/api/evolve/status", (route) => route.fulfill({ json: runtime }));
    await page.route("**/api/evolve/init", (route) => {
      expect(route.request().method()).toBe("POST");
      attempts += 1;
      runtime = attempts === 1
        ? { ...runtime, state: "error", error: failure }
        : { canInitialize: true, sandbox: "bwrap", state: "ready" };
      return route.fulfill({ json: runtime });
    });

    await page.goto("/");
    const composer = page.locator("#composer-textarea");
    const send = page.getByRole("button", { name: locale.send, exact: true });
    await page.locator(".composer-model-pill").click();
    await page.locator(".model-menu-list").getByRole("button", { name: "Qwen Max", exact: true }).click();
    await composer.fill("An ordinary chat draft.");
    await expect(send).toBeEnabled();

    await page.getByRole("button", { name: locale.sessionSettings, exact: true }).click();
    await page.getByRole("button", { name: locale.evolution, exact: true }).click();
    const create = page.getByRole("dialog", { name: locale.create });
    const task = create.getByRole("textbox", { name: locale.task, exact: true });
    const fill = create.getByRole("button", { name: locale.fill, exact: true });
    await task.fill(draft);
    await expect(fill).toBeDisabled();
    await create.getByRole("button", { name: locale.details }).click();

    const details = page.getByRole("dialog", { name: locale.runtime });
    const prepare = details.getByRole("button", { name: locale.prepare, exact: true });
    await expect(details).toContainText("1 GiB");
    await expect(prepare).toBeEnabled();
    expect(attempts).toBe(0);

    await prepare.click();
    await expect(details).toContainText(failure);
    await expect(prepare).toBeEnabled();
    expect(attempts).toBe(1);
    await details.getByRole("button", { name: locale.closeRuntime }).click();
    await expect(task).toHaveValue(draft);
    await expect(fill).toBeDisabled();

    await create.getByRole("button", { name: locale.details }).click();
    await prepare.click();
    await expect(details).toBeHidden();
    await expect(task).toHaveValue(draft);
    await expect(fill).toBeEnabled();
    await fill.click();
    await expect(create).toBeHidden();
    await expect(page.locator(".composer-command")).toHaveText("/evolve-design --algorithm puct");
    await expect(composer).toHaveValue(draft);
    await expect(send).toBeEnabled();
    expect(attempts).toBe(2);
    expect(mock.calls.filter(({ method, path }) => method === "POST" && path.endsWith("/messages"))).toEqual([]);
  });
}

test("an imported snapshot can copy its prompt and branch only from a writable continuation", { tag: "@mocked" }, async ({ page, context }) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  await page.addInitScript(() => localStorage.setItem("sciencediscovery-desktop:locale", "en"));
  const prompt = "Read the archived notes.";
  const reply = "The notes are attached.";
  const messages = [
    { content: prompt, createdAt: CREATED_AT, id: "saved-question", role: "user" },
    { content: reply, createdAt: CREATED_AT, id: "saved-answer", role: "assistant" },
  ];
  const snapshot = {
    ...makeSession({
      id: "snapshot",
      messages,
      title: "Imported notes",
    }),
    researchSnapshot: { role: "imported_snapshot", state: "ready", continuationAvailable: true },
  };
  const continuation = makeSession({
    id: "continuation",
    messages,
    researchSnapshot: { role: "research_copy", state: "ready" },
    title: "Continued notes",
  });
  const branch = {
    ...makeSession({ id: "branch", messages, title: "Branched notes" }),
    conversationBranch: { sourceMessageId: "saved-answer", sourceSessionId: continuation.id },
  };
  const mock = await installMockApi(page, { sessions: [snapshot] });
  await page.route("**/api/sessions/*/idea-tree/research", (route) => route.fulfill({ json: { items: [] } }));
  const requests: string[] = [];
  await page.route("**/api/sessions/*/research-continuations", (route) => {
    expect(new URL(route.request().url()).pathname).toBe("/api/sessions/snapshot/research-continuations");
    expect(route.request().method()).toBe("POST");
    requests.push("continue");
    mock.state.sessions.push(continuation);
    return route.fulfill({ json: { id: "continue-op", sourceSessionId: snapshot.id, state: "ready", entrySessionId: continuation.id } });
  });
  await page.route("**/api/sessions/*/conversation-branches", (route) => {
    expect(new URL(route.request().url()).pathname).toBe("/api/sessions/continuation/conversation-branches");
    expect(route.request().method()).toBe("POST");
    expect(route.request().postDataJSON()).toMatchObject({ messageId: "saved-answer" });
    requests.push("branch");
    mock.state.sessions.push(branch);
    return route.fulfill({ json: { id: "branch-op", sourceSessionId: continuation.id, state: "ready", entrySessionId: branch.id } });
  });

  await page.goto("/");
  const heading = page.locator(".task-head-title");
  const composer = page.locator("#composer-textarea");
  const replyMenu = page.getByRole("button", { name: "Reply menu" });
  await expect(heading).toHaveText(snapshot.title);
  await expect(composer).toHaveCount(0);
  await expect(replyMenu).toHaveCount(0);
  await page.getByRole("button", { name: "Copy prompt" }).click();
  await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe(prompt);
  expect(requests).toEqual([]);

  await page.getByRole("button", { name: "Continue chatting", exact: true }).click();
  await expect(heading).toHaveText(continuation.title);
  await expect(composer).toBeEditable();
  await replyMenu.click();
  await page.getByRole("menuitem", { name: "Create branch chat" }).click();
  const confirmBranch = page.getByRole("dialog", { name: "Create branch chat" });
  await confirmBranch.getByRole("button", { name: "Create branch chat" }).click();
  await expect(heading).toHaveText(branch.title);
  await expect(page.locator(".conversation")).toContainText(reply);

  await page.reload();
  await page.getByRole("button", { name: /^Branched notes / }).click();
  await expect(heading).toHaveText(branch.title);
  await page.getByRole("button", { name: "Return to source" }).click();
  await expect(heading).toHaveText(continuation.title);
  await expect(composer).toBeEditable();
  await page.getByRole("button", { name: /^Imported notes / }).click();
  await expect(heading).toHaveText(snapshot.title);
  await expect(page.locator(".conversation")).toContainText(reply);
  await expect(composer).toHaveCount(0);
  await expect(replyMenu).toHaveCount(0);
  expect(requests).toEqual(["continue", "branch"]);
});

test("Idea Tree reopens the selected saved run with its own round and status", { tag: "@mocked" }, async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem("sciencediscovery-desktop:locale", "en"));
  const mock = await installMockApi(page, { sessions: [makeSessionWithTranscript()] });
  const settings = {
    maxRounds: 3,
    candidatesPerRound: 1,
    maxSearchRounds: 2,
    maxNodes: 12,
    maxDepth: 4,
    maxActiveDirections: 2,
    pruneMinAssessments: 2,
    pruneScoreGap: 0.2,
  };
  const metadata = {
    batch: [],
    batchCompleted: 0,
    currentNodeId: null,
    modelId: "model-1",
    reason: null,
    settings,
    usageKnown: true,
  };
  const records: IdeaResearchState[] = [
    { ...metadata, id: "completed-record", objective: "Saved multi-round record", round: 3, status: "completed", phase: "completed", tokens: 70 },
    { ...metadata, id: "paused-record", objective: "Saved paused record", round: 2, status: "paused", phase: "ideate", tokens: 40 },
  ];
  const reads: string[] = [];
  const researchPath = "/api/sessions/session-1/idea-tree/research";
  await page.route("**" + researchPath, (route) => {
    const request = route.request();
    if (request.method() === "GET") {
      return route.fulfill({ json: { items: records.map((research) => ({ research })) } });
    }
    expect(request.method()).toBe("POST");
    const { operation, researchId } = request.postDataJSON();
    expect(operation).toBe("get");
    const research = records.find(({ id }) => id === researchId);
    expect(research).toBeDefined();
    reads.push(researchId);
    return route.fulfill({ json: {
      research,
      graph: { edges: [], nodes: [], objective: "", revision: 1, treeId: researchId, updatedAt: CREATED_AT },
    } });
  });

  await page.goto("/");
  await expect(page.locator(".idea-run-card")).toHaveCount(2);
  await page.reload();

  const panel = page.locator(".idea-panel");
  const overview = panel.getByRole("tab", { name: "Task Overview", exact: true });
  const objective = panel.locator(".idea-panel-objective");
  const progress = panel.locator(".idea-panel-progress");
  const resume = panel.getByRole("button", { name: "Continue", exact: true });
  const completed = page.getByRole("button", { name: /Saved multi-round record/ });
  await expect(completed).toContainText("Round 3");
  await completed.click();
  await overview.click();
  await expect(objective).toHaveText("Saved multi-round record");
  await expect(progress).toContainText("Research completed");
  await expect(progress).toContainText("Round 3");
  await expect(resume).toHaveCount(0);
  await panel.getByRole("button", { name: "Close settings", exact: true }).click();

  const paused = page.getByRole("button", { name: /Saved paused record/ });
  await expect(paused).toContainText("Round 2");
  await paused.click();
  await overview.click();
  await expect(objective).toHaveText("Saved paused record");
  await expect(progress).toContainText("Research paused");
  await expect(progress).toContainText("Round 2");
  await expect(resume).toBeEnabled();
  expect(reads).toEqual(["completed-record", "paused-record"]);
  expect(mock.calls.filter(({ method, path }) => method === "POST" && path.endsWith("/messages"))).toEqual([]);
});

test("a restored workspace archive without a preview downloads its original bytes", { tag: "@mocked" }, async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem("sciencediscovery-desktop:locale", "en"));
  const name = "saved-notes.zip";
  const bytes = Buffer.from(zipSync({ "notes.txt": strToU8("Archived notes\r\n") }));
  await installMockApi(page, {
    files: [{ modifiedAt: CREATED_AT, path: name, size: bytes.length }],
    fileContents: { [name]: { body: bytes, contentType: "application/zip" } },
    sessions: [makeSessionWithTranscript({
      researchSnapshot: { role: "imported_snapshot", state: "ready" },
    })],
  });
  await page.route("**/api/sessions/*/idea-tree/research", (route) => route.fulfill({ json: { items: [] } }));

  await page.goto("/");
  await page.getByRole("button", { name: "Workspace panel" }).click();
  const workspace = page.locator(".workspace-panel");
  await workspace.getByRole("tab", { name: "Workspace", exact: true }).click();
  await workspace.getByRole("button", { name: /saved-notes\.zip/ }).click();
  await expect(workspace.locator(".doc-body"))
    .toHaveText("This build has no preview for this file's format. Download it to open it.");

  const [download] = await Promise.all([
    page.waitForEvent("download"),
    workspace.getByRole("button", { name: "Download", exact: true }).click(),
  ]);
  expect(download.suggestedFilename()).toBe(name);
  expect(await readFile(await download.path())).toEqual(bytes);
});
