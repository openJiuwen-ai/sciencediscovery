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
 * M10 Program evolution on the installed Windows client plus HyperBot stack.
 *
 * These cases are tagged `@tier:m10-evolve` instead of `@tier:l4` so the
 * official packaged smoke runner (which expects exactly two L4 cases) does not
 * collect them. Run them with the installed executable in the environment:
 *
 *   SD_E2E_ELECTRON_EXE=<installed ScienceDiscovery.exe> \
 *     node .e2e/node_modules/playwright/cli.js test \
 *     --config application/e2e/playwright.config.ts \
 *     application/e2e/packaged-m10-evolve.spec.ts
 *
 * The seeded-run cases follow the Stage 3 confirmed contract: the installed UI
 * displays terminal historical runs seeded into the isolated dataDir, while
 * live search execution is covered by the Linux real-stack and system ST cases.
 */
import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { createServer, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { join, resolve } from "node:path";

import { expect, test, type Page, type TestInfo } from "@playwright/test";

import { seedEvolveScenario } from "../../apps/desktop/e2e/evolve-history.fixture.ts";
import type { Product } from "../../apps/desktop/e2e/system-fixture.ts";
import {
  createPackagedTestDirectory,
  ensureModelSelectedInWindow,
  launchPackagedClient,
  openNewSessionThroughUi,
  resolvePackagedExecutable,
  skipBlocked,
  type PackagedClientHandle,
} from "./support.ts";

const tags = ["@category:e2e", "@tier:m10-evolve", "@os:windows", "@arch:amd64", "@model:mock", "@sandbox:none"];

function requireInstalled(info: TestInfo): void {
  if (process.platform !== "win32") {
    skipBlocked(info, `requires Windows installed client (current: ${process.platform})`);
  }
  if (!resolvePackagedExecutable()) {
    skipBlocked(info, "packaged Electron executable not found; set SD_E2E_ELECTRON_EXE");
  }
}

function requireSeedModules(info: TestInfo): void {
  const missing = ["services/api/dist/evolution/store.js", "services/api/dist/evolution/candidates.js", "services/api/dist/store.js"]
    .filter((path) => !existsSync(resolve(path)));
  if (missing.length) {
    skipBlocked(info, `isolated dataDir seed needs built modules: ${missing.join(", ")}`);
  }
}

interface ScriptedStub {
  baseUrl: string;
  model: string;
  apiToken: string;
  calls: () => number;
  stop: () => Promise<void>;
}

async function startScriptedStub(
  reply: (messages: Array<{ content: unknown; role: string }>) => string | { content: string; delayMs?: number },
  options: { apiToken?: string; model?: string } = {},
): Promise<ScriptedStub> {
  const model = options.model ?? "m10-stub-model";
  const apiToken = options.apiToken ?? "m10-stub-token";
  let calls = 0;
  const server = createServer(async (request, response) => {
    const path = new URL(request.url ?? "/", "http://127.0.0.1").pathname;
    if (request.method === "GET" && path.endsWith("/models")) {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ data: [{ id: model, object: "model" }], object: "list" }));
      return;
    }
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(Buffer.from(chunk));
    const body = Buffer.concat(chunks).toString("utf8") ? JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
      messages?: Array<{ content: unknown; role: string }>;
      model?: string;
      stream?: boolean;
    } : {};
    calls += 1;
    const messages = body.messages ?? [];
    const result = reply(messages);
    const content = typeof result === "string" ? result : result.content;
    const delayMs = typeof result === "string" ? 0 : result.delayMs ?? 0;
    const activeModel = body.model || model;
    if (body.stream) {
      response.writeHead(200, { "cache-control": "no-cache", "content-type": "text/event-stream" });
      if (delayMs > 0) await new Promise((done) => setTimeout(done, delayMs));
      response.write(`data: ${JSON.stringify({ choices: [{ delta: { content, role: "assistant" }, finish_reason: null, index: 0 }], created: 1, id: `m10-${calls}`, model: activeModel, object: "chat.completion.chunk" })}\n\n`);
      response.write(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: "stop", index: 0 }], created: 1, id: `m10-${calls}`, model: activeModel, object: "chat.completion.chunk", usage: { completion_tokens: 8, prompt_tokens: 10, total_tokens: 18 } })}\n\n`);
      response.end("data: [DONE]\n\n");
      return;
    }
    if (delayMs > 0) await new Promise((done) => setTimeout(done, delayMs));
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify({
      choices: [{ finish_reason: "stop", message: { content, role: "assistant" } }],
      created: 1,
      id: `m10-${calls}`,
      model: activeModel,
      object: "chat.completion",
      usage: { completion_tokens: 8, prompt_tokens: 10, total_tokens: 18 },
    }));
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", () => done()));
  const port = (server.address() as AddressInfo).port;
  return {
    apiToken,
    baseUrl: `http://127.0.0.1:${port}/v1`,
    calls: () => calls,
    model,
    stop: () => new Promise<void>((done) => {
      server.closeAllConnections();
      server.close(() => done());
    }),
  };
}

async function api(
  client: PackagedClientHandle,
  path: string,
  init: { body?: unknown; method?: string } = {},
) {
  const method = init.method ?? (init.body === undefined ? "GET" : "POST");
  const response = await fetch(client.apiOrigin + path, {
    ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
    headers: {
      authorization: `Bearer ${client.apiToken}`,
      ...(init.body === undefined ? {} : { "content-type": "application/json" }),
    },
    method,
    signal: AbortSignal.timeout(30_000),
  });
  const text = await response.text();
  let parsed: any;
  try { parsed = JSON.parse(text); } catch { parsed = undefined; }
  return { body: parsed, status: response.status, text };
}

async function apiOk(client: PackagedClientHandle, path: string, init: { body?: unknown; method?: string } = {}) {
  const result = await api(client, path, init);
  expect(result.status, `${init.method ?? (init.body === undefined ? "GET" : "POST")} ${path}: ${result.text}`).toBeLessThan(300);
  return result.body;
}

async function waitForUrlAndLocale(client: PackagedClientHandle): Promise<Page> {
  const win = client.window;
  await win.waitForURL((url) => url.origin === client.apiOrigin, { timeout: 120_000 });
  await win.evaluate(() => {
    localStorage.setItem("sciencediscovery-desktop:locale", "zh-CN");
    localStorage.setItem("sciencediscovery-desktop:guide", "1");
  });
  await win.reload({ waitUntil: "domcontentloaded" });
  return win;
}

/** Register the loopback stub model through the API (no external provider) and
 *  reach the app shell. */
async function ensureShell(client: PackagedClientHandle, stub: ScriptedStub): Promise<string> {
  const models = await apiOk(client, "/api/models") as Array<{ id: string; model?: string }>;
  let profile = models.find((entry) => entry.model === stub.model);
  if (!profile) {
    profile = await apiOk(client, "/api/models", {
      body: {
        apiProtocol: "openai-chat-completions",
        apiToken: stub.apiToken,
        apiVariant: "openai",
        baseUrl: stub.baseUrl,
        model: stub.model,
        name: "M10 loopback stub",
      },
      method: "POST",
    }) as { id: string };
  }
  const settings = await apiOk(client, "/api/settings") as { overrides?: Record<string, unknown> };
  await apiOk(client, "/api/settings", {
    body: { ...(settings.overrides ?? {}), modelId: profile.id },
    method: "PUT",
  });
  const win = client.window;
  await win.reload({ waitUntil: "domcontentloaded" });
  await win.locator(".app-shell").waitFor({ state: "visible", timeout: 90_000 });
  await win.getByText("科研会话", { exact: true }).waitFor({ state: "visible", timeout: 30_000 });
  return profile.id;
}

async function openEvolveDialog(win: Page) {
  const settingsButton = win.locator("main .composer .composer-settings").first();
  await expect(settingsButton).toBeVisible({ timeout: 30_000 });
  await settingsButton.click();
  await expect(settingsButton).toHaveAttribute("aria-expanded", "true");
  await win.locator("main .composer .session-menu-row").filter({ hasText: "程序演进实验" }).click();
  return win.getByRole("dialog", { name: "新建程序演进实验" });
}

async function closeClient(client: PackagedClientHandle | undefined, stub: ScriptedStub | undefined, workRoot: string) {
  const errors: unknown[] = [];
  try { await client?.close(); } catch (error) { errors.push(error); }
  try { await stub?.stop(); } catch (error) { errors.push(error); }
  try { rmSync(workRoot, { recursive: true, force: true, maxRetries: 8, retryDelay: 250 }); } catch (error) { errors.push(error); }
  if (errors.length) throw new AggregateError(errors, "packaged M10 cleanup failed");
}

function checkpointAnswer(fields: Record<string, string | number>, body: string): string {
  return [
    "评分卡已经定好，先停在这里。",
    "",
    "```evolve-checkpoint",
    ...Object.entries(fields).map(([key, value]) => `${key}: ${value}`),
    "---",
    body,
    "```",
  ].join("\n");
}

/** Expected +delta suffix for the overview best score: the last gain of the
 *  best-so-far staircase, as a percentage of the score it beat. */
function expectedGainDelta(baseline: number, scores: Array<number | null | undefined>): string {
  let best = baseline;
  let previous = -Infinity;
  for (const score of scores) {
    if (typeof score !== "number" || !Number.isFinite(score) || score <= best) continue;
    previous = best;
    best = score;
  }
  if (!Number.isFinite(previous) || previous === 0) return "";
  const gain = ((best - previous) / Math.abs(previous)) * 100;
  if (Math.abs(gain) < 0.0005) return "";
  return `${gain > 0 ? "+" : ""}${gain.toFixed(3)}%`;
}

/** A schema-shaped empty scorecard for seeded terminal runs. The retry path
 *  reads `scorecard.criteria` to judge isolation, so a hash-only object would
 *  make the stored goal invalid. */
const seededScorecard = {
  aggregate: "weighted_sum" as const,
  confirmedAt: "2026-12-27T00:00:00.000Z",
  confirmedBy: "m10-seed",
  constraints: [],
  criteria: [],
  derivedFrom: { draftRunId: "m10-draft", statement: "M10 seeded" },
  hash: "sha256:card",
  schemaVersion: 1 as const,
  solvedThreshold: 1,
};

/** Wait until the app shell lists a Session with the given title and open it. */
async function openSeededSession(win: Page, title: string): Promise<void> {
  await expect(win.locator(".side-session-name").filter({ hasText: title })).toBeVisible({ timeout: 30_000 });
  await win.locator(".side-session-name").filter({ hasText: title }).click();
  await expect(win.locator("main[data-session-id]")).toHaveAttribute("data-session-id", /.+/, { timeout: 20_000 });
}

test.describe("packaged-m10-evolve (windows-amd64)", { tag: tags }, () => {
  /**
   * E2E-META
   * Purpose: Verify the installed Windows client reports a ready direct runtime with canInitialize false and shows the no-sandbox notice in the create dialog (ready/direct disclosure, no duplicate init/message/run, no credential leak; the exact status key set is auxiliary until product confirmation).
   * Steps:
   *   1. Launch the packaged client with isolated dirs and read GET /api/evolve/status with auth (no token printed).
   *   2. Open a Session and the program evolution dialog; assert the runtime banner is absent, the red no-sandbox notice is present and submit enables with a task.
   *   3. Close with Escape and the close button and assert no init/message/run request and no token in the DOM.
   * Environment: Installed Windows x64 client with HyperBot stack, isolated userData/dataDir and loopback stub model.
   * Type: mocked
   * LLM: Local deterministic loopback stub model only.
   * WebSearch: none
   * PaperSources: none
   * MCP: none
   * OtherExternal: loopback only.
   * Credentials: generated local-access-token in isolated dataDir.
   * CostSideEffects: temporary userData/dataDir removed in teardown.
   */
  test("[windows-amd64] E2E-M10-02 installed runtime is ready direct and the create dialog warns without initiating", async ({}, info) => {
    test.setTimeout(360_000);
    requireInstalled(info);
    const workRoot = createPackagedTestDirectory("m10-02-");
    const userDataDir = join(workRoot, "userData");
    const dataDir = join(workRoot, "data");
    const stub = await startScriptedStub(() => "M10_02_STUB");
    let client: PackagedClientHandle | undefined;
    try {
      client = await launchPackagedClient({ skipWizard: true, portEpoch: 11, userDataDir, dataDir });
      await waitForUrlAndLocale(client);
      const profileId = await ensureShell(client, stub);
      const win = client.window;
      const initPosts: string[] = [];
      const messagePosts: string[] = [];
      win.on("request", (request) => {
        if (request.method() !== "POST") return;
        const path = new URL(request.url()).pathname;
        if (path === "/api/evolve/init") initPosts.push(path);
        if (/\/api\/sessions\/[^/]+\/messages$/.test(path)) messagePosts.push(path);
      });

      await expect.poll(async () => (await api(client!, "/api/evolve/status")).body?.state, {
        message: "installed evolve sidecar becomes ready",
        timeout: 120_000,
      }).toBe("ready");
      const statusResponse = await api(client, "/api/evolve/status");
      expect(statusResponse.status).toBe(200);
      const status = statusResponse.body as Record<string, unknown>;
      expect(status).toMatchObject({ state: "ready", sandbox: "direct", canInitialize: false });
      expect(status.error).toBeUndefined();
      // Key set is an auxiliary contract (product confirmation #5); the
      // requirement is that readiness/direct are explicit and no credential leaks.
      expect(typeof status.canInitialize).toBe("boolean");
      for (const secret of [client.apiToken, "internalToken", "controlToken", "apiToken"]) {
        expect(statusResponse.text).not.toContain(secret);
      }

      await openNewSessionThroughUi(win);
      await ensureModelSelectedInWindow(win, profileId);
      const modelCallsBeforeDialog = stub.calls();
      const dialog = await openEvolveDialog(win);
      await expect(dialog).toBeVisible();
      await expect(dialog.locator(".evolve-create-runtime")).toHaveCount(0);
      await expect(dialog.locator(".evolve-create-notice")).toBeVisible();
      await expect(dialog.locator(".evolve-create-notice")).toContainText("此实验会在没有沙箱的情况下运行候选代码");
      const submit = dialog.getByRole("button", { name: "填入输入框" });
      await expect(submit).toBeDisabled();
      await dialog.getByLabel("任务描述").fill("安装版运行时就绪检查");
      await expect(submit).toBeEnabled();

      // Neither close path initiates the runtime or writes a message.
      await win.keyboard.press("Escape");
      await expect(dialog).toBeHidden();
      const reopened = await openEvolveDialog(win);
      await expect(reopened).toBeVisible();
      await reopened.locator(".modal-header .modal-close").click();
      await expect(reopened).toBeHidden();
      await expect.poll(() => initPosts.length).toBe(0);
      await win.waitForTimeout(300);
      expect(initPosts).toHaveLength(0);
      expect(messagePosts).toHaveLength(0);
      expect(await apiOk(client, `/api/evolve/runs?sessionId=${await win.locator("main[data-session-id]").getAttribute("data-session-id")}`)).toHaveLength(0);
      const bodyText = await win.locator("body").innerText();
      expect(bodyText).not.toContain(client.apiToken);
      expect(stub.calls() - modelCallsBeforeDialog, "opening the dialog sends no model call").toBe(0);
    } finally {
      await closeClient(client, stub, workRoot);
    }
  });

  /**
   * E2E-META
   * Purpose: Verify the installed client moves the chosen OpenEvolve/no-confirm/JSON baseline configuration into the current Session draft without side effects, then sends exactly one valid design message that consumes it (exact flags/tokens and hidden block are auxiliary checks).
   * Steps:
   *   1. Open a new Session and choose OpenEvolve, uncheck checkpoints, upload a JSON baseline and check its field.
   *   2. Answer the no-isolation confirmation with Continue and assert the current draft carries the algorithm/pace/task/parameters before sending with zero message/run/model side effects.
   *   3. Send and assert exactly one design message POST (with the task, OpenEvolve/no-confirm flags and direction block consumed) and no duplicate design message; auto-continue semantics belong to E2E-M10-REQ-05.
   * Environment: Installed Windows x64 client with HyperBot stack, isolated userData/dataDir and loopback stub model.
   * Type: mocked
   * LLM: Local deterministic loopback stub model returning one text answer.
   * WebSearch: none
   * PaperSources: none
   * MCP: none
   * OtherExternal: loopback only.
   * Credentials: generated local-access-token in isolated dataDir.
   * CostSideEffects: temporary userData/dataDir removed in teardown.
   */
  test("[windows-amd64] E2E-M10-11 the create dialog carries OpenEvolve, allow-direct and JSON baseline into one sent message", async ({}, info) => {
    test.setTimeout(360_000);
    requireInstalled(info);
    const workRoot = createPackagedTestDirectory("m10-11-");
    const userDataDir = join(workRoot, "userData");
    const dataDir = join(workRoot, "data");
    const stub = await startScriptedStub(() => "设计已记录。");
    let client: PackagedClientHandle | undefined;
    try {
      client = await launchPackagedClient({ skipWizard: true, portEpoch: 13, userDataDir, dataDir });
      await waitForUrlAndLocale(client);
      const profileId = await ensureShell(client, stub);
      const win = client.window;
      await openNewSessionThroughUi(win);
      await ensureModelSelectedInWindow(win, profileId);
      const sessionId = await win.locator("main[data-session-id]").getAttribute("data-session-id");
      expect(sessionId).toBeTruthy();
      const messagePosts: string[] = [];
      win.on("request", (request) => {
        if (request.method() !== "POST") return;
        if (new URL(request.url()).pathname === `/api/sessions/${sessionId}/messages`) {
          messagePosts.push(request.postData() ?? "");
        }
      });
      const modelCallsBeforeDraft = stub.calls();

      const dialog = await openEvolveDialog(win);
      await dialog.getByRole("radio", { name: /OpenEvolve/ }).click();
      // The hovered/focused algorithm chip raises its illustration over the
      // form; move the pointer away before using the controls below it.
      await win.mouse.move(0, 0);
      await dialog.getByRole("switch", { name: /检查点需要人工确认/ }).uncheck();
      const task = "用确定性评分优化一段无损文本压缩函数（仅测试临时工作区）";
      await dialog.getByLabel("任务描述").fill(task);
      await dialog.getByRole("switch", { name: "自定义演进参数" }).check();
      await dialog.getByLabel("上传 JSON").setInputFiles({
        buffer: Buffer.from('{"window":8,"capacity":32}'),
        mimeType: "application/json",
        name: "compression.json",
      });
      await dialog.getByRole("checkbox", { name: "参与搜索 window" }).check();
      expect(messagePosts).toHaveLength(0);
      expect(await apiOk(client, `/api/evolve/runs?sessionId=${sessionId}`)).toHaveLength(0);

      const submit = dialog.getByRole("button", { name: "填入输入框" });
      await expect(submit).toBeEnabled();
      await submit.click();
      const alert = win.getByRole("alertdialog", { name: "允许无隔离运行候选代码？" });
      await expect(alert).toBeVisible();
      await alert.getByRole("button", { name: "仍然继续" }).click();
      await expect(dialog).toBeHidden();
      const draftCommand = await win.locator(".composer-command").innerText();
      expect(draftCommand).toContain("/evolve-design");
      expect(draftCommand).toContain("--algorithm openevolve");
      expect(draftCommand).toContain("--no-confirm");
      await expect(win.locator("#composer-textarea")).toHaveValue(task);
      // Filling is not starting: no message, run or model call before send.
      expect(messagePosts).toHaveLength(0);
      expect(await apiOk(client, `/api/evolve/runs?sessionId=${sessionId}`)).toHaveLength(0);
      expect(stub.calls() - modelCallsBeforeDraft, "placing the draft makes no model call").toBe(0);

      await win.getByRole("button", { name: "发送", exact: true }).click();
      await expect.poll(() => messagePosts.length, { timeout: 30_000 }).toBeGreaterThanOrEqual(1);
      const payload = JSON.parse(messagePosts[0]!) as { content?: string };
      const content = payload.content ?? "";
      expect(content).toContain("/evolve-design --algorithm openevolve --no-confirm --allow-direct");
      expect(content).toContain(task);
      const marker = "```evolve-input\n";
      const start = content.indexOf(marker);
      expect(start).toBeGreaterThanOrEqual(0);
      const end = content.indexOf("\n```", start + marker.length);
      expect(end).toBeGreaterThan(start);
      const direction = JSON.parse(content.slice(start + marker.length, end)) as { baseline?: string; editable?: string[] };
      expect(direction.baseline).toBe('{"window":8,"capacity":32}');
      expect(direction.editable).toEqual(["window"]);

      // The transcript row hides --allow-direct and the direction block.
      const userRow = win.locator(".message.user")
        .filter({ hasText: "/evolve-design --algorithm openevolve" }).last();
      await expect(userRow).toContainText("/evolve-design --algorithm openevolve --no-confirm");
      await expect(userRow).toContainText(task);
      await expect(userRow).not.toContainText("--allow-direct");
      await expect(userRow).not.toContainText("evolve-input");
      await expect(userRow).not.toContainText('"window":8');
      await expect(win.getByText("设计已记录。").first()).toBeVisible({ timeout: 60_000 });
      // Only one design message was sent and consumed; any cardless
      // auto-continuation is owned by E2E-M10-REQ-05 and is not required here.
      await win.waitForTimeout(1_200);
      const designPosts = messagePosts.filter((post) => (JSON.parse(post) as { content?: string }).content?.includes("/evolve-design") === true);
      expect(designPosts, "send produces exactly one effective design message").toHaveLength(1);
      expect(await apiOk(client, `/api/evolve/runs?sessionId=${sessionId}`)).toHaveLength(0);
      expect(await win.locator("body").innerText()).not.toContain(client.apiToken);
    } finally {
      await closeClient(client, stub, workRoot);
    }
  });

  /**
   * E2E-META
   * Purpose: Verify a checkpoint confirmation or adjustment affects only the current step: the next checkpoint still waits, no cascade approval happens, only one valid advance is sent, and the original fence/replies persist (card folding timing is auxiliary).
   * Steps:
   *   1. Send a design command through the create dialog; assert the confirm card and no automatic POST.
   *   2. Confirm the card while the next reply is delayed; assert one reply is sent, the answered card cannot be confirmed again, and the next checkpoint still waits without a cascade.
   *   3. Adjust the next card inside the card, assert one reply, no extra advance, and persisted user/assistant messages.
   * Environment: Installed Windows x64 client with HyperBot stack, isolated userData/dataDir and scripted loopback model.
   * Type: mocked
   * LLM: Local deterministic loopback stub returning checkpoint fences and final text.
   * WebSearch: none
   * PaperSources: none
   * MCP: none
   * OtherExternal: loopback only.
   * Credentials: generated local-access-token in isolated dataDir.
   * CostSideEffects: temporary userData/dataDir removed in teardown.
   */
  test("[windows-amd64] E2E-M10-22 a checkpoint card confirms and adjusts in the installed client with persisted fences", async ({}, info) => {
    test.setTimeout(420_000);
    requireInstalled(info);
    const workRoot = createPackagedTestDirectory("m10-22-");
    const userDataDir = join(workRoot, "userData");
    const dataDir = join(workRoot, "data");
    const cardOne = checkpointAnswer(
      { pace: "confirm", step: 1, title: "什么算“更好”", total: 4 },
      "**度量：** 压缩比 ✨\n\n**冻结：** 不许使用现成压缩库",
    );
    const cardTwo = checkpointAnswer(
      { pace: "confirm", step: 2, title: "第二次检查点", total: 4 },
      "进入第二步：评估器已定。",
    );
    const stub = await startScriptedStub((messages) => {
      const lastUser = [...messages].reverse().find((message) => message.role === "user");
      const text = typeof lastUser?.content === "string" ? lastUser.content : JSON.stringify(lastUser?.content ?? "");
      if (text.includes("确认检查点 1/3，继续。")) return { content: cardTwo, delayMs: 2_000 };
      if (text.includes("我想调整这一步：")) return "已按你的调整继续完成设计。";
      return cardOne;
    });
    let client: PackagedClientHandle | undefined;
    try {
      client = await launchPackagedClient({ skipWizard: true, portEpoch: 15, userDataDir, dataDir });
      await waitForUrlAndLocale(client);
      const profileId = await ensureShell(client, stub);
      const win = client.window;
      await openNewSessionThroughUi(win);
      await ensureModelSelectedInWindow(win, profileId);
      const sessionId = await win.locator("main[data-session-id]").getAttribute("data-session-id");
      expect(sessionId).toBeTruthy();
      const messagePosts: string[] = [];
      win.on("request", (request) => {
        if (request.method() !== "POST") return;
        if (new URL(request.url()).pathname === `/api/sessions/${sessionId}/messages`) {
          messagePosts.push(request.postData() ?? "");
        }
      });

      const dialog = await openEvolveDialog(win);
      await dialog.getByLabel("任务描述").fill("检查点任务");
      await dialog.getByRole("button", { name: "填入输入框" }).click();
      const alert = win.getByRole("alertdialog", { name: "允许无隔离运行候选代码？" });
      await expect(alert).toBeVisible();
      await alert.getByRole("button", { name: "仍然继续" }).click();
      await expect(dialog).toBeHidden();
      await win.getByRole("button", { name: "发送", exact: true }).click();

      const firstCard = win.locator(".evolve-checkpoint").first();
      await expect(firstCard).toBeVisible({ timeout: 60_000 });
      await expect(firstCard).toHaveAttribute("data-pace", "confirm");
      await expect(firstCard).toHaveAttribute("data-step", "1");
      await expect(firstCard).toContainText("检查点等待确认");
      await expect(firstCard).toContainText("1/3");
      await expect(firstCard).toContainText("什么算“更好”");
      await expect(firstCard).toContainText("压缩比 ✨");
      await win.waitForTimeout(600);
      expect(messagePosts).toHaveLength(1);
      expect(JSON.parse(messagePosts[0]!).content).toContain("/evolve-design --algorithm puct --allow-direct 检查点任务");

      // Confirm: one exact reply while the delayed turn holds the next card.
      await firstCard.getByRole("button", { name: "确认，继续" }).click();
      await expect.poll(() => messagePosts.length, { timeout: 15_000 }).toBe(2);
      expect(JSON.parse(messagePosts[1]!).content).toBe("确认检查点 1/3，继续。");
      // The confirmation affects only this step: the answered card cannot be
      // confirmed again, and while the delayed reply holds the next card no
      // cascade approval or second POST appears. Folding timing is auxiliary
      // UI detail (product confirmation #6), so accept folded or non-actionable.
      await expect.poll(async () => {
        const buttons = firstCard.locator(".evolve-checkpoint-confirm");
        if (await buttons.count() === 0) return true;
        return await buttons.first().isDisabled();
      }, { message: "answered card cannot be confirmed a second time", timeout: 15_000 }).toBe(true);
      await win.waitForTimeout(500);
      expect(messagePosts).toHaveLength(2);
      const secondCard = win.locator(".evolve-checkpoint").last();
      await expect(secondCard).toHaveAttribute("data-step", "2");
      await expect(secondCard).toContainText("第二次检查点");
      // The next checkpoint still waits for the user instead of being
      // auto-approved by the previous confirmation.
      await expect(secondCard.getByRole("button", { name: "确认，继续" })).toBeEnabled({ timeout: 30_000 });
      expect(messagePosts).toHaveLength(2);

      // Adjust from inside the card: the composer stays empty.
      const adjust = secondCard.getByRole("button", { name: "需要调整" });
      await expect(adjust).toBeEnabled({ timeout: 30_000 });
      await adjust.click();
      const note = secondCard.locator(".evolve-checkpoint-note");
      await expect(note).toBeVisible();
      await expect(win.locator("#composer-textarea")).toHaveValue("");
      await note.fill("字数少一点，别动结构");
      await secondCard.getByRole("button", { name: "确认，继续" }).click();
      await expect.poll(() => messagePosts.length, { timeout: 15_000 }).toBe(3);
      expect(JSON.parse(messagePosts[2]!).content).toBe("我想调整这一步：字数少一点，别动结构");
      await expect(win.getByText("已按你的调整继续完成设计。").first()).toBeVisible({ timeout: 60_000 });
      await win.waitForTimeout(500);
      expect(messagePosts).toHaveLength(3);

      // Persisted messages retain the original fence text and exact replies.
      const detail = await apiOk(client, `/api/sessions/${sessionId}`) as {
        messages: Array<{ content: string; role: string }>;
      };
      const assistant = detail.messages.filter((message) => message.role === "assistant").map((message) => message.content);
      const user = detail.messages.filter((message) => message.role === "user").map((message) => message.content);
      expect(assistant.some((content) => content.includes("```evolve-checkpoint") && content.includes("step: 1"))).toBe(true);
      expect(assistant.some((content) => content.includes("```evolve-checkpoint") && content.includes("step: 2"))).toBe(true);
      expect(user).toContain("确认检查点 1/3，继续。");
      expect(user).toContain("我想调整这一步：字数少一点，别动结构");
      expect(JSON.stringify(detail)).not.toContain(client.apiToken);
    } finally {
      await closeClient(client, stub, workRoot);
    }
  });

  /**
   * E2E-META
   * Purpose: Auxiliary historical display: verify the installed client renders a seeded terminal PUCT run with UI/API/disk consistency for scores, nodes, budget, source diff and full screen (real PUCT candidates/scoring are E2E-M10-REQ-06).
   * Steps:
   *   1. Create an isolated Session, close the client and seed a completed PUCT run with candidate sources into the isolated dataDir.
   *   2. Relaunch, open the Session and panel, and compare overview values against independently folded events.
   *   3. Assert chart/tree/list/best marker, candidate diff and source bytes match the API and disk, budget rows, and full-screen Escape.
   * Environment: Installed Windows x64 client with HyperBot stack, isolated userData/dataDir and loopback stub model; historical run seeded explicitly.
   * Type: mocked
   * LLM: none during seeded display; loopback stub only for shell boot.
   * WebSearch: none
   * PaperSources: none
   * MCP: none
   * OtherExternal: loopback only.
   * Credentials: generated local-access-token in isolated dataDir.
   * CostSideEffects: temporary userData/dataDir removed in teardown.
   */
  test("[windows-amd64] E2E-M10-31 installed panel renders a seeded PUCT run consistently with API and disk (historical display auxiliary)", async ({}, info) => {
    test.setTimeout(480_000);
    requireInstalled(info);
    requireSeedModules(info);
    const workRoot = createPackagedTestDirectory("m10-31-");
    const userDataDir = join(workRoot, "userData");
    const dataDir = join(workRoot, "data");
    mkdirSync(dataDir, { recursive: true });
    const stub = await startScriptedStub(() => "M10_31_STUB");
    let client: PackagedClientHandle | undefined;
    try {
      client = await launchPackagedClient({ skipWizard: true, portEpoch: 17, userDataDir, dataDir });
      await waitForUrlAndLocale(client);
      const profileId = await ensureShell(client, stub);
      const created = await apiOk(client, "/api/projects", { body: { name: "M10 seeded project" }, method: "POST" }) as {
        firstSession: { id: string };
        id?: string;
        project?: { id: string };
      };
      const projectId = created.project?.id ?? created.id!;
      const sessionId = created.firstSession.id;
      await apiOk(client, `/api/sessions/${sessionId}`, { body: { title: "M10 种子 PUCT" }, method: "PATCH" });
      await client.close();
      client = undefined;

      const sources = [
        "def solve(x):\n    return x\n",
        "def solve(x):\n    value = x * 2\n    return value # PUCT_A\n",
        "def solve(x):\n    value = x * 3\n    return value # PUCT_B\n",
      ];
      const hashes = sources.map((source) => `sha256:${createHash("sha256").update(source).digest("hex")}`);
      const events = [
        { algorithm: "puct", scorecardHash: "sha256:card", type: "search_started" },
        { baselineScore: 0.4, codeHash: hashes[0], nodeIndex: 0, type: "seeded" },
        { ancestorVisits: [{ nodeIndex: 0, visits: 1 }], nodeIndex: 0, type: "selected" },
        {
          changeSummary: "PUCT candidate A",
          codeHash: hashes[1],
          depth: 1,
          nodeIndex: 1,
          parentIndex: 0,
          score: 0.51,
          valid: true,
          type: "expanded",
        },
        { gateScore: 0.58, nodeIndex: 1, rolloutScore: 0.51, type: "evaluated" },
        { accepted: true, nodeIndex: 1, type: "merged" },
        {
          changeSummary: "PUCT candidate B",
          codeHash: hashes[2],
          depth: 1,
          nodeIndex: 2,
          parentIndex: 0,
          score: 0.55,
          valid: true,
          type: "expanded",
        },
        { gateScore: 0.62, nodeIndex: 2, rolloutScore: 0.55, type: "evaluated" },
        { accepted: true, nodeIndex: 2, type: "merged" },
        { cents: 18, tokens: 1_500, type: "cost" },
        { bestNodeIndex: 2, candidates: 3, status: "succeeded", type: "search_finished" },
      ];
      const seeded = await seedEvolveScenario({ data: dataDir, model: { id: profileId } } as unknown as Product, sessionId, projectId, {
        events,
        finish: { status: "succeeded" },
        goal: {
          algorithm: "puct",
          budget: {
            candidateTimeoutSeconds: 60,
            expansions: 20,
            maxCostCents: 100,
            maxSeconds: 900,
            maxTokens: 100_000,
            maxTokensPerCall: 32_768,
            workers: 1,
          },
          modelId: profileId,
          scorecard: seededScorecard,
          statement: "安装版 PUCT 端到端搜索",
        },
        id: "m10-31-run",
        modelId: profileId,
        patch: { bestNodeIndex: 2, candidates: 3, tokens: 1_500 },
        sessionMessages: [
          { content: "发起 PUCT 搜索", role: "user" },
          { content: "PUCT 搜索已完成，结果如下。", role: "assistant" },
        ],
        sources: sources.map((source, index) => ({ hash: hashes[index]!, source })),
      });

      client = await launchPackagedClient({ skipWizard: true, portEpoch: 17, userDataDir, dataDir });
      const win = client.window;
      await win.waitForURL((url) => url.origin === client!.apiOrigin, { timeout: 120_000 });
      await win.locator(".app-shell").waitFor({ state: "visible", timeout: 90_000 });
      const modelCallsAtLaunch = stub.calls();
      await openSeededSession(win, "M10 种子 PUCT");
      const card = win.locator(".evolve-run-card").filter({ hasText: "安装版 PUCT 端到端搜索" });
      await expect(card).toBeVisible({ timeout: 30_000 });
      await card.locator(".evolve-run-open").click();
      await expect(win.locator("#evolve-panel-title")).toHaveText("安装版 PUCT 端到端搜索");

      // Independently fold the event list and compare against the UI.
      const apiEvents = await apiOk(client, `/api/evolve/runs/${seeded.runId}/events`) as Array<{
        event: Record<string, any>;
      }>;
      const candidates = new Map<number, { depth: number; valid: boolean; score: number | null; gateScore?: number }>();
      let tokens = 0;
      let algorithm = "";
      for (const record of apiEvents) {
        const event = record.event;
        if (event.type === "search_started") algorithm = String(event.algorithm);
        if (event.type === "seeded") candidates.set(event.nodeIndex, { depth: 0, score: event.baselineScore, valid: true });
        if (event.type === "expanded") {
          const current = candidates.get(event.nodeIndex) ?? { depth: event.depth, score: null, valid: true };
          candidates.set(event.nodeIndex, { ...current, depth: event.depth, score: event.score, valid: event.valid });
        }
        if (event.type === "evaluated" && candidates.has(event.nodeIndex)) {
          candidates.get(event.nodeIndex)!.gateScore = event.gateScore;
        }
        if (event.type === "cost") tokens = event.tokens;
      }
      const list = [...candidates.values()];
      const best = list
        .filter((candidate) => candidate.valid)
        .map((candidate) => candidate.gateScore ?? candidate.score ?? -Infinity)
        .reduce((max, value) => Math.max(max, value), -Infinity);
      const validCount = list.filter((candidate) => candidate.valid).length;
      const maxDepth = Math.max(...list.map((candidate) => candidate.depth));
      const delta = expectedGainDelta(0.4, events
        .filter((event) => event.type === "evaluated")
        .map((event) => (event as { gateScore?: number }).gateScore));
      const expectedValues = [`${best.toFixed(4)}${delta}`, `${validCount}/${list.length}`, String(maxDepth), algorithm, String(tokens)];
      await expect(win.locator(".evolve-overview-value")).toHaveText(expectedValues);

      await expect(win.locator(".evolve-chart-line")).toBeVisible();
      await expect(win.locator(".evolve-node-row")).toHaveCount(list.length);
      await expect(win.locator(".evolve-tree-node")).toHaveCount(list.length);
      await expect(win.locator(".evolve-node-row .evolve-node-best")).toHaveCount(1);
      await expect(win.locator(".evolve-node-row").filter({ has: win.locator(".evolve-node-best") })).toContainText("Node #2");

      // Candidate source matches the API and the disk bytes.
      const candidate = await api(client, `/api/evolve/runs/${seeded.runId}/candidates/${hashes[2]}`);
      expect(candidate.status).toBe(200);
      expect(candidate.body.source).toBe(sources[2]);
      const diskSource = await readFile(join(dataDir, "evolve-candidates", seeded.runId, `${hashes[2]!.slice("sha256:".length)}.py`), "utf8");
      expect(diskSource).toBe(sources[2]);
      expect(createHash("sha256").update(diskSource).digest("hex")).toBe(hashes[2]!.slice("sha256:".length));

      await win.locator(".evolve-node-row").filter({ hasText: "Node #2" }).click();
      const drawer = win.locator(".evolve-drawer");
      await expect(drawer).toContainText("Node #2");
      await expect(drawer).toContainText("PUCT candidate B");
      await expect(drawer).toContainText("PUCT_B");
      await expect(drawer.locator(".evolve-diff-row.is-added")).not.toHaveCount(0);
      await drawer.locator(".evolve-drawer-close").click();
      await expect(drawer).toBeHidden();
      await win.locator(".evolve-node-row").filter({ hasText: "Node #0" }).click();
      await expect(drawer).toContainText("这是起点，没有父代。");
      await expect(drawer.locator(".evolve-diff-row.is-removed")).toHaveCount(0);
      await drawer.locator(".evolve-drawer-close").click();

      // Budget rows: three progressbars with actual/limit text, not over.
      const budgetRows = win.locator(".evolve-budget-row");
      await expect(budgetRows).toHaveCount(3);
      await expect(budgetRows.nth(0).locator("[role='progressbar']")).toHaveAttribute("aria-valuetext", "1,500 / 100,000");
      await expect(budgetRows.nth(2).locator("[role='progressbar']")).toHaveAttribute("aria-valuetext", "2 / 20");
      await expect(win.locator(".evolve-budget-track.is-over")).toHaveCount(0);

      // Full screen and Escape return to the column with the panel intact.
      await win.locator(".evolve-task-fullscreen").click();
      await expect(win.locator(".evolve-detail")).toHaveClass(/is-fullscreen/);
      await win.keyboard.press("Escape");
      await expect(win.locator(".evolve-detail")).not.toHaveClass(/is-fullscreen/);
      await expect(win.locator(".evolve-node-row")).toHaveCount(list.length);
      expect(stub.calls() - modelCallsAtLaunch, "seeded display makes no model call").toBe(0);
    } finally {
      await closeClient(client, stub, workRoot);
    }
  });

  /**
   * E2E-META
   * Purpose: Auxiliary historical display: verify the installed client renders a seeded terminal OpenEvolve run with distinct candidates, algorithm label and diff consistency (real OpenEvolve candidates/scoring are E2E-M10-REQ-07).
   * Steps:
   *   1. Seed a completed OpenEvolve run with two distinct candidate source hashes into the isolated dataDir and relaunch.
   *   2. Assert the algorithm label, best >= baseline, independent best/total/depth/tokens, chart/tree/list and budget rows.
   *   3. Open both candidate drawers and check their diffs match the API sources and no PUCT-only fields appear.
   * Environment: Installed Windows x64 client with HyperBot stack, isolated userData/dataDir and loopback stub model; historical run seeded explicitly.
   * Type: mocked
   * LLM: none during seeded display; loopback stub only for shell boot.
   * WebSearch: none
   * PaperSources: none
   * MCP: none
   * OtherExternal: loopback only.
   * Credentials: generated local-access-token in isolated dataDir.
   * CostSideEffects: temporary userData/dataDir removed in teardown.
   */
  test("[windows-amd64] E2E-M10-32 installed panel renders a seeded OpenEvolve run with distinct candidates (historical display auxiliary)", async ({}, info) => {
    test.setTimeout(480_000);
    requireInstalled(info);
    requireSeedModules(info);
    const workRoot = createPackagedTestDirectory("m10-32-");
    const userDataDir = join(workRoot, "userData");
    const dataDir = join(workRoot, "data");
    mkdirSync(dataDir, { recursive: true });
    const stub = await startScriptedStub(() => "M10_32_STUB");
    let client: PackagedClientHandle | undefined;
    try {
      client = await launchPackagedClient({ skipWizard: true, portEpoch: 19, userDataDir, dataDir });
      await waitForUrlAndLocale(client);
      const profileId = await ensureShell(client, stub);
      const created = await apiOk(client, "/api/projects", { body: { name: "M10 openEvolve project" }, method: "POST" }) as {
        firstSession: { id: string };
        id?: string;
        project?: { id: string };
      };
      const projectId = created.project?.id ?? created.id!;
      const sessionId = created.firstSession.id;
      await apiOk(client, `/api/sessions/${sessionId}`, { body: { title: "M10 种子 OpenEvolve" }, method: "PATCH" });
      await client.close();
      client = undefined;

      const sources = [
        "def solve(x):\n    return 0.4\n",
        "def solve(x):\n    return 0.5 # OPEN_A\n",
        "def solve(x):\n    return 0.6 # OPEN_B\n",
      ];
      const hashes = sources.map((source) => `sha256:${createHash("sha256").update(source).digest("hex")}`);
      expect(new Set(hashes.slice(1)).size).toBe(2);
      const events = [
        { algorithm: "openevolve", scorecardHash: "sha256:card", type: "search_started" },
        { baselineScore: 0.4, codeHash: hashes[0], nodeIndex: 0, type: "seeded" },
        {
          changeSummary: "OpenEvolve candidate A",
          codeHash: hashes[1],
          depth: 1,
          island: 0,
          nodeIndex: 1,
          parentIndex: 0,
          score: 0.5,
          valid: true,
          type: "expanded",
        },
        { gateScore: 0.52, nodeIndex: 1, rolloutScore: 0.5, type: "evaluated" },
        { accepted: true, nodeIndex: 1, type: "merged" },
        { complexityBin: 0, diversityBin: 0, island: 0, nodeIndex: 1, type: "inserted", via: "insert" },
        {
          changeSummary: "OpenEvolve candidate B",
          codeHash: hashes[2],
          depth: 1,
          island: 1,
          nodeIndex: 2,
          parentIndex: 0,
          score: 0.6,
          valid: true,
          type: "expanded",
        },
        { gateScore: 0.66, nodeIndex: 2, rolloutScore: 0.6, type: "evaluated" },
        { accepted: true, nodeIndex: 2, type: "merged" },
        { complexityBin: 1, diversityBin: 1, island: 1, nodeIndex: 2, type: "inserted", via: "insert" },
        { cents: 22, tokens: 2_100, type: "cost" },
        { bestNodeIndex: 2, candidates: 3, status: "succeeded", type: "search_finished" },
      ];
      await seedEvolveScenario({ data: dataDir, model: { id: profileId } } as unknown as Product, sessionId, projectId, {
        events,
        finish: { status: "succeeded" },
        goal: {
          algorithm: "openevolve",
          budget: {
            candidateTimeoutSeconds: 60,
            expansions: 20,
            maxCostCents: 100,
            maxSeconds: 900,
            maxTokens: 100_000,
            maxTokensPerCall: 65_536,
            workers: 1,
          },
          modelId: profileId,
          scorecard: seededScorecard,
          statement: "安装版 OpenEvolve 端到端搜索",
        },
        id: "m10-32-run",
        modelId: profileId,
        patch: { bestNodeIndex: 2, candidates: 3, tokens: 2_100 },
        sessionMessages: [
          { content: "发起 OpenEvolve 搜索", role: "user" },
          { content: "OpenEvolve 搜索已完成。", role: "assistant" },
        ],
        sources: sources.map((source, index) => ({ hash: hashes[index]!, source })),
      });

      client = await launchPackagedClient({ skipWizard: true, portEpoch: 19, userDataDir, dataDir });
      const win = client.window;
      await win.waitForURL((url) => url.origin === client!.apiOrigin, { timeout: 120_000 });
      await win.locator(".app-shell").waitFor({ state: "visible", timeout: 90_000 });
      const modelCallsAtLaunch = stub.calls();
      await openSeededSession(win, "M10 种子 OpenEvolve");
      const card = win.locator(".evolve-run-card").filter({ hasText: "安装版 OpenEvolve 端到端搜索" });
      await expect(card).toBeVisible({ timeout: 30_000 });
      await card.locator(".evolve-run-open").click();
      await expect(win.locator("#evolve-panel-title")).toHaveText("安装版 OpenEvolve 端到端搜索");

      const delta = expectedGainDelta(0.4, events
        .filter((event) => event.type === "evaluated")
        .map((event) => (event as { gateScore?: number }).gateScore));
      await expect(win.locator(".evolve-overview-value")).toHaveText([`0.6600${delta}`, "3/3", "1", "openevolve", "2100"]);
      await expect(win.locator(".evolve-chart-line")).toBeVisible();
      await expect(win.locator(".evolve-node-row")).toHaveCount(3);
      await expect(win.locator(".evolve-tree-node")).toHaveCount(3);
      await expect(win.locator(".evolve-node-row .evolve-node-best")).toHaveCount(1);
      await expect(win.locator(".evolve-node-list")).toContainText("Node #1");
      await expect(win.locator(".evolve-node-list")).toContainText("Node #2");
      await expect(win.locator(".evolve-node-list")).not.toContainText("PUCT");
      await expect(win.locator(".evolve-budget-row").nth(0).locator("[role='progressbar']"))
        .toHaveAttribute("aria-valuetext", "2,100 / 100,000");

      // Each distinct candidate matches the API/disk source and its diff differs.
      for (const [nodeIndex, hash, source] of [[1, hashes[1]!, sources[1]!], [2, hashes[2]!, sources[2]!]] as const) {
        const candidate = await api(client, `/api/evolve/runs/m10-32-run/candidates/${hash}`);
        expect(candidate.status).toBe(200);
        expect(candidate.body.source).toBe(source);
        const diskSource = await readFile(join(dataDir, "evolve-candidates", "m10-32-run", `${hash.slice("sha256:".length)}.py`), "utf8");
        expect(diskSource).toBe(source);
        await win.locator(".evolve-node-row").filter({ hasText: `Node #${nodeIndex}` }).click();
        const drawer = win.locator(".evolve-drawer");
        await expect(drawer).toContainText(`OpenEvolve candidate ${nodeIndex === 1 ? "A" : "B"}`);
        await expect(drawer).toContainText(`OPEN_${nodeIndex === 1 ? "A" : "B"}`);
        await expect(drawer.locator(".evolve-diff-row.is-added")).not.toHaveCount(0);
        await expect(drawer.locator(".evolve-diff-row.is-removed")).not.toHaveCount(0);
        await drawer.locator(".evolve-drawer-close").click();
      }

      await win.locator(".evolve-task-fullscreen").click();
      await expect(win.locator(".evolve-detail")).toHaveClass(/is-fullscreen/);
      await win.keyboard.press("Escape");
      await expect(win.locator(".evolve-detail")).not.toHaveClass(/is-fullscreen/);
      expect(stub.calls() - modelCallsAtLaunch, "seeded display makes no model call").toBe(0);
    } finally {
      await closeClient(client, stub, workRoot);
    }
  });

  /**
   * E2E-META
   * Purpose: Deterministic auxiliary display: verify the installed client shows seeded stopped, failed service-restart and budget-exhausted runs and retries the failed stub-engine run (real stop/budget/failure semantics are E2E-M10-REQ-10/12/13).
   * Steps:
   *   1. Seed stopped, failed service_restart (stub engine), budget_exhausted and retry-chain records into the isolated dataDir; relaunch.
   *   2. Assert each card, candidates readable, retry only on failed, budget no retry, stored candidate files unchanged.
   *   3. Click Retry on the failed card, assert one POST/201 new run with retryOfRunId, old card kept, new run terminal and API/run.json consistency.
   * Environment: Installed Windows x64 client with HyperBot stack, isolated userData/dataDir, loopback stub model and frozen Evolve sidecar.
   * Type: mocked
   * LLM: none; the retried stub-engine run measures nothing.
   * WebSearch: none
   * PaperSources: none
   * MCP: none
   * OtherExternal: loopback only.
   * Credentials: generated local-access-token in isolated dataDir.
   * CostSideEffects: temporary userData/dataDir removed in teardown.
   */
  test("[windows-amd64] E2E-M10-42 terminal run cards read consistently and retrying a failed search creates one new run (deterministic auxiliary)", async ({}, info) => {
    test.setTimeout(480_000);
    requireInstalled(info);
    requireSeedModules(info);
    const workRoot = createPackagedTestDirectory("m10-42-");
    const userDataDir = join(workRoot, "userData");
    const dataDir = join(workRoot, "data");
    mkdirSync(dataDir, { recursive: true });
    const stub = await startScriptedStub(() => "M10_42_STUB");
    let client: PackagedClientHandle | undefined;
    try {
      client = await launchPackagedClient({ skipWizard: true, portEpoch: 20, userDataDir, dataDir });
      await waitForUrlAndLocale(client);
      const profileId = await ensureShell(client, stub);
      const created = await apiOk(client, "/api/projects", { body: { name: "M10 terminal project" }, method: "POST" }) as {
        firstSession: { id: string };
        id?: string;
        project?: { id: string };
      };
      const projectId = created.project?.id ?? created.id!;
      const sessionId = created.firstSession.id;
      await apiOk(client, `/api/sessions/${sessionId}`, { body: { title: "M10 终态历史" }, method: "PATCH" });
      await client.close();
      client = undefined;

      const stoppedSources = [
        "def solve(x):\n    return x\n",
        "def solve(x):\n    return x + 1 # STOPPED_A\n",
      ];
      const stoppedHashes = stoppedSources.map((source) => `sha256:${createHash("sha256").update(source).digest("hex")}`);
      const stoppedEvents = [
        { algorithm: "puct", scorecardHash: "sha256:card", type: "search_started" },
        { baselineScore: 0.4, codeHash: stoppedHashes[0], nodeIndex: 0, type: "seeded" },
        {
          changeSummary: "Produced before stop",
          codeHash: stoppedHashes[1],
          depth: 1,
          nodeIndex: 1,
          parentIndex: 0,
          score: 0.52,
          valid: true,
          type: "expanded",
        },
        { gateScore: 0.55, nodeIndex: 1, rolloutScore: 0.52, type: "evaluated" },
        { accepted: true, nodeIndex: 1, type: "merged" },
        { bestNodeIndex: 1, candidates: 2, expansionsPlanned: 6, status: "stopped", stopReason: "user", type: "search_finished" },
      ];
      const stopped = await seedEvolveScenario({ data: dataDir, model: { id: profileId } } as unknown as Product, sessionId, projectId, {
        events: stoppedEvents,
        finish: { status: "stopped" },
        goal: {
          algorithm: "puct",
          budget: {
            candidateTimeoutSeconds: 60,
            expansions: 6,
            maxCostCents: 100,
            maxSeconds: 900,
            maxTokens: 100_000,
            maxTokensPerCall: 32_768,
            workers: 1,
          },
          modelId: profileId,
          scorecard: seededScorecard,
          statement: "已停止搜索",
        },
        id: "m10-42-stopped",
        modelId: profileId,
        patch: { bestNodeIndex: 1, candidates: 2, stopReason: "user" },
        sessionMessages: [
          { content: "查看终态历史", role: "user" },
          { content: "几个搜索已经结束。", role: "assistant" },
        ],
        sources: stoppedSources.map((source, index) => ({ hash: stoppedHashes[index]!, source })),
      });
      await seedEvolveScenario({ data: dataDir, model: { id: profileId } } as unknown as Product, sessionId, projectId, {
        events: [
          { algorithm: "puct", scorecardHash: "sha256:card", type: "search_started" },
          { baselineScore: 0.3, codeHash: stoppedHashes[0], nodeIndex: 0, type: "seeded" },
          { cents: 15, tokens: 1_000, type: "cost" },
          { bestNodeIndex: 0, candidates: 1, status: "budget_exhausted", stopReason: "budget", type: "search_finished" },
        ],
        finish: { status: "budget_exhausted" },
        goal: {
          algorithm: "puct",
          budget: {
            candidateTimeoutSeconds: 60,
            expansions: 4,
            maxCostCents: 100,
            maxSeconds: 900,
            maxTokens: 1_000,
            maxTokensPerCall: 32_768,
            workers: 1,
          },
          modelId: profileId,
          scorecard: seededScorecard,
          statement: "预算用尽搜索",
        },
        id: "m10-42-budget",
        modelId: profileId,
        patch: { candidates: 1, stopReason: "budget", tokens: 1_000 },
      });
      const failed = await seedEvolveScenario({ data: dataDir, model: { id: profileId } } as unknown as Product, sessionId, projectId, {
        events: [
          { algorithm: "puct", scorecardHash: "sha256:card", type: "search_started" },
          { baselineScore: 0.3, codeHash: stoppedHashes[0], nodeIndex: 0, type: "seeded" },
        ],
        finish: { failure: { code: "service_restart", message: "control plane restarted while the search was in flight" }, status: "failed" },
        goal: {
          algorithm: "puct",
          budget: {
            candidateTimeoutSeconds: 60,
            expansions: 4,
            maxCostCents: 100,
            maxSeconds: 900,
            maxTokens: 100_000,
            maxTokensPerCall: 32_768,
            workers: 1,
          },
          engine: "stub",
          modelId: profileId,
          scorecard: seededScorecard,
          statement: "服务重启搜索",
        },
        id: "m10-42-failed",
        modelId: profileId,
        patch: { candidates: 1 },
      });
      const stoppedCandidateFile = join(dataDir, "evolve-candidates", stopped.runId, `${stoppedHashes[1]!.slice("sha256:".length)}.py`);
      const stoppedBefore = await readFile(stoppedCandidateFile, "utf8");

      client = await launchPackagedClient({ skipWizard: true, portEpoch: 20, userDataDir, dataDir });
      const win = client.window;
      await win.waitForURL((url) => url.origin === client!.apiOrigin, { timeout: 120_000 });
      await win.locator(".app-shell").waitFor({ state: "visible", timeout: 90_000 });
      await openSeededSession(win, "M10 终态历史");

      const cardFor = (title: string) => win.locator(".evolve-run-card").filter({ hasText: title });
      const stoppedCard = cardFor("已停止搜索");
      const budgetCard = cardFor("预算用尽搜索");
      const failedCard = win.locator(".evolve-run-card.is-evolve-failed").filter({ hasText: "服务重启搜索" });
      await expect(stoppedCard.locator(".evolve-run-state")).toHaveText("已停止");
      await expect(stoppedCard.locator(".evolve-run-retry")).toHaveCount(0);
      await expect(budgetCard.locator(".evolve-run-state")).toHaveText("预算用尽");
      await expect(budgetCard.locator(".evolve-run-retry")).toHaveCount(0);
      await expect(failedCard.locator(".evolve-run-state")).toHaveText("失败");
      await expect(failedCard.locator(".evolve-run-reason")).toHaveText("服务已重启，搜索被中断");
      await expect(failedCard.locator(".evolve-run-retry")).toHaveText("重试");

      // Stopped run keeps its candidates readable and the stop button absent.
      await stoppedCard.locator(".evolve-run-open").click();
      await expect(win.locator(".evolve-task-stop")).toHaveCount(0);
      await expect(win.locator(".evolve-node-row")).toHaveCount(2);
      await expect(win.locator(".evolve-overview-value").first()).toContainText("0.5500");
      await win.locator(".evolve-node-row").filter({ hasText: "Node #1" }).click();
      await expect(win.locator(".evolve-drawer")).toContainText("Produced before stop");
      await win.locator(".evolve-drawer-close").first().click();
      await budgetCard.locator(".evolve-run-open").click();
      await expect(win.locator(".evolve-budget-row").nth(0).locator(".evolve-budget-head")).toContainText("1,000 / 1,000");
      await expect(win.locator(".evolve-task-stop")).toHaveCount(0);

      // Retry the failed run: one POST, one new run, the old card stays failed.
      const retryPosts: string[] = [];
      win.on("request", (request) => {
        if (request.method() === "POST" && new URL(request.url()).pathname === `/api/evolve/runs/${failed.runId}/retry`) {
          retryPosts.push(request.url());
        }
      });
      await expect.poll(async () => (await api(client!, "/api/evolve/status")).body?.state, {
        message: "installed evolve sidecar becomes ready before retry",
        timeout: 120_000,
      }).toBe("ready");
      await failedCard.locator(".evolve-run-retry").click();
      await expect.poll(() => retryPosts.length, { timeout: 15_000 }).toBe(1);
      await expect.poll(async () => {
        const runs = await apiOk(client!, `/api/evolve/runs?sessionId=${sessionId}`) as Array<{
          id: string;
          retryOfRunId?: string;
          status: string;
        }>;
        const replacement = runs.find((run) => run.retryOfRunId === failed.runId);
        return replacement && !["pending", "running"].includes(replacement.status) ? replacement.status : null;
      }, { message: "retried run reaches a terminal status", timeout: 90_000 }).not.toBeNull();
      const runs = await apiOk(client, `/api/evolve/runs?sessionId=${sessionId}`) as Array<{
        id: string;
        retryOfRunId?: string;
        status: string;
      }>;
      const replacements = runs.filter((run) => run.retryOfRunId === failed.runId);
      expect(replacements).toHaveLength(1);
      expect(replacements[0]!.id).not.toBe(failed.runId);
      expect(runs.find((run) => run.id === failed.runId)?.status).toBe("failed");
      expect(runs.filter((run) => ["pending", "running"].includes(run.status))).toHaveLength(0);
      const more = win.locator(".evolve-runs-more");
      if (await more.count() > 0) await more.click();
      await expect(failedCard.locator(".evolve-run-state")).toHaveText("失败");
      await expect(win.locator(".evolve-run-card").filter({ hasText: "已完成" })).toHaveCount(1);
      // run.json and the list agree on the retry chain.
      const runJson = JSON.parse(await readFile(join(dataDir, "evolution", "runs", replacements[0]!.id, "run.json"), "utf8")) as {
        retryOfRunId?: string;
        status: string;
      };
      expect(runJson.retryOfRunId).toBe(failed.runId);
      expect(runJson.status).toBe(replacements[0]!.status);
      // The stopped candidate file was not rewritten by the display/retry.
      expect(await readFile(stoppedCandidateFile, "utf8")).toBe(stoppedBefore);
      expect(retryPosts).toHaveLength(1);
    } finally {
      await closeClient(client, stub, workRoot);
    }
  });
});
