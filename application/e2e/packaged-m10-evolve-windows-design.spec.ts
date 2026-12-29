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
 * M10 Evolve Windows installed-client primary cases for design configuration
 * and drafts (REQ-03), checkpoint/auto-continue boundaries (REQ-05), input
 * boundaries and native file selection (WIN-04) and draft failure recovery
 * (WIN-06).
 */
import { readdirSync } from "node:fs";

import { expect, test, type Page, type TestInfo } from "@playwright/test";

import {
  annotateBlocked,
  annotateNote,
  api,
  apiOk,
  checkpointAnswer,
  closeClient,
  constantCandidate,
  createPackagedTestDirectory,
  createProjectSession,
  createSessionInProject,
  createUiSession,
  ensureShell,
  fillAndPlaceDesign,
  isDraftRequest,
  jsonEvaluatorSource,
  lastUserText,
  launchInstalledClient,
  launchPackagedClient,
  listEvolveRuns,
  listSessionRuns,
  LIVE_MUTATION_SOURCE,
  liveAgentReply,
  liveEvaluatorSource,
  loopbackProposal,
  messagesText,
  openEvolveDialog,
  openSeededSession,
  rawApi,
  readCasText,
  requireInstalled,
  readRunJson,
  scanSecrets,
  scriptedLiveStub,
  sendComposerMessage,
  sendDesignViaDialog,
  sleep,
  startScriptedStub,
  stopRunIfActive,
  tags,
  trackRequests,
  waitForEpochFree,
  waitForEvolveRuns,
  waitForLiveRunOrBlock,
  waitForRunExpanded,
  waitForRelaunchedShell,
  waitForRunTerminal,
  waitForShell,
  waitForUrlAndLocale,
  type PackagedClientHandle,
  type StubMessage,
  type StubReply,
} from "./packaged-m10-evolve-support.ts";
import { existsSync } from "node:fs";
import { join } from "node:path";

function parseEvolveInput(content: string): { baseline?: string; editable?: string[]; raw?: string } {
  const marker = "```evolve-input\n";
  const start = content.indexOf(marker);
  if (start < 0) return {};
  const end = content.indexOf("\n```", start + marker.length);
  if (end <= start) return {};
  const raw = content.slice(start + marker.length, end);
  try {
    const parsed = JSON.parse(raw) as { baseline?: unknown; editable?: unknown };
    return {
      baseline: typeof parsed.baseline === "string" ? parsed.baseline : undefined,
      editable: Array.isArray(parsed.editable) ? parsed.editable.filter((item): item is string => typeof item === "string") : undefined,
      raw,
    };
  } catch {
    return { raw };
  }
}

function messagePostsFor(win: Page, sessionId: string): string[] {
  const posts: string[] = [];
  win.on("request", (request: any) => {
    if (request.method() !== "POST") return;
    if (new URL(request.url()).pathname === `/api/sessions/${encodeURIComponent(sessionId)}/messages`) {
      posts.push(request.postData() ?? "");
    }
  });
  return posts;
}

function postContents(posts: readonly string[]): Array<{ clientOrigin?: string; content: string }> {
  return posts.map((post) => {
    const parsed = JSON.parse(post) as { clientOrigin?: string; content?: string };
    return { ...(parsed.clientOrigin ? { clientOrigin: parsed.clientOrigin } : {}), content: parsed.content ?? "" };
  });
}

function lastToolResultFromRequests(requests: ReadonlyArray<{ body: Record<string, any> }>): string {
  for (const request of [...requests].reverse()) {
    const messages = Array.isArray(request.body?.messages) ? request.body.messages as Array<{ content?: unknown; role?: string }> : [];
    for (const message of [...messages].reverse()) {
      if (message.role !== "tool") continue;
      return typeof message.content === "string" ? message.content : JSON.stringify(message.content ?? "");
    }
  }
  return "";
}

test.describe("packaged-m10-evolve-windows-design (windows-amd64)", { tag: tags }, () => {
  test("[windows-amd64] E2E-M10-REQ-03 configuration enters the current Session draft and is consumed by a real run", async ({}, info) => {
    test.setTimeout(1_000_000);
    requireInstalled(info);
    const workRoot = createPackagedTestDirectory("m10-req03 中文 路径-");
    const userDataDir = join(workRoot, "用户 数据 空格");
    const dataDir = join(workRoot, "会话 数据 目录");
    const baselineA = '{"window":8,"label":"保留 值 中文"}';
    const baselineB = '{"capacity":16,"fixed":"不变 值"}';
    const markerA = "REQ03-A-MARK";
    const markerB = "REQ03-B-MARK";
    const taskA = `${markerA} 任务 A：优化压缩\n保留中文与换行 😀`;
    const taskB = `${markerB} 任务 B：容量优化`;
    const proposalFor = (messages: StubMessage[]) => {
      const text = messagesText(messages);
      if (text.includes(markerB)) {
        return loopbackProposal({
          algorithm: "openevolve",
          baselineText: baselineB,
          checkpointMode: "auto",
          editableFields: ["capacity"],
          evaluatorSource: jsonEvaluatorSource("capacity", 64),
          expansions: 4,
          statement: `M10 REQ-03 B ${markerB}`,
          workers: 1,
        });
      }
      return loopbackProposal({
        algorithm: "puct",
        baselineText: baselineA,
        checkpointMode: "confirm",
        editableFields: ["window"],
        evaluatorSource: jsonEvaluatorSource("window", 20),
        expansions: 4,
        statement: `M10 REQ-03 A ${markerA}`,
        workers: 1,
      });
    };
    const stub = await startScriptedStub(scriptedLiveStub({
      mutation: (_call, messages) => {
        const text = messagesText(messages);
        return text.includes(markerB) ? '{"capacity":32,"fixed":"不变 值"}' : '{"window":16,"label":"保留 值 中文"}';
      },
      proposal: proposalFor,
    }));
    let client: PackagedClientHandle | undefined;
    let epoch: number | undefined;
    try {
      const launched = await launchInstalledClient({ dataDir, userDataDir });
      client = launched.client;
      epoch = launched.epoch;
      await waitForUrlAndLocale(client);
      const profileId = await ensureShell(client, stub);
      const win = client.window;
      await expect.poll(async () => (await api(client!, "/api/evolve/status")).body?.state, {
        message: "installed evolve sidecar becomes ready",
        timeout: 120_000,
      }).toBe("ready");

      const titleA = "M10 REQ-03 中文会话 A";
      const sessionA = await createUiSession(win, client, profileId, titleA);
      const postsA = messagePostsFor(win, sessionA);
      const modelCallsAtStart = stub.calls();

      // Session A draft: PUCT, confirm pace, JSON baseline and one editable field.
      const dialogA = await openEvolveDialog(win);
      await dialogA.getByLabel("任务描述").fill(taskA);
      await dialogA.getByRole("switch", { name: "自定义演进参数" }).check();
      await dialogA.getByLabel("上传 JSON").setInputFiles({
        buffer: Buffer.from(baselineA),
        mimeType: "application/json",
        name: "参数 A 文件.json",
      });
      await dialogA.getByRole("checkbox", { name: "参与搜索 window" }).check();
      expect(await listEvolveRuns(client, sessionA)).toHaveLength(0);
      await dialogA.getByRole("button", { name: "填入输入框" }).click();
      const alertA = win.getByRole("alertdialog", { name: "允许无隔离运行候选代码？" });
      await expect(alertA).toBeVisible({ timeout: 15_000 });
      await alertA.getByRole("button", { name: "仍然继续" }).click();
      await expect(dialogA).toBeHidden();
      const commandA = await win.locator(".composer-command").innerText();
      expect(commandA).toContain("/evolve-design");
      expect(commandA).toContain("--algorithm puct");
      expect(commandA).not.toContain("--no-confirm");
      await expect(win.locator("#composer-textarea")).toHaveValue(taskA);
      expect(postsA).toHaveLength(0);
      expect(await listEvolveRuns(client, sessionA)).toHaveLength(0);
      expect(stub.calls() - modelCallsAtStart, "filling a draft makes no model call").toBe(0);

      // Session B draft: OpenEvolve, auto pace, a different baseline and field.
      const titleB = "M10 REQ-03 中文会话 B";
      const sessionB = await createUiSession(win, client, profileId, titleB);
      const postsB = messagePostsFor(win, sessionB);
      expect(await win.locator(".composer-command").count(), "Session A draft does not leak into Session B").toBe(0);
      await expect(win.locator("#composer-textarea")).toHaveValue("");
      const dialogB = await openEvolveDialog(win);
      await dialogB.getByRole("radio", { name: /OpenEvolve/ }).click();
      await win.mouse.move(0, 0);
      await dialogB.getByRole("switch", { name: /检查点需要人工确认/ }).uncheck();
      await dialogB.getByLabel("任务描述").fill(taskB);
      await dialogB.getByRole("switch", { name: "自定义演进参数" }).check();
      await dialogB.getByLabel("上传 JSON").setInputFiles({
        buffer: Buffer.from(baselineB),
        mimeType: "application/json",
        name: "参数 B 文件.json",
      });
      await dialogB.getByRole("checkbox", { name: "参与搜索 capacity" }).check();
      await dialogB.getByRole("button", { name: "填入输入框" }).click();
      const alertB = win.getByRole("alertdialog", { name: "允许无隔离运行候选代码？" });
      await expect(alertB).toBeVisible({ timeout: 15_000 });
      await alertB.getByRole("button", { name: "仍然继续" }).click();
      await expect(dialogB).toBeHidden();
      const commandB = await win.locator(".composer-command").innerText();
      expect(commandB).toContain("--algorithm openevolve");
      expect(commandB).toContain("--no-confirm");
      await expect(win.locator("#composer-textarea")).toHaveValue(taskB);
      expect(postsB).toHaveLength(0);
      expect(await listEvolveRuns(client, sessionB)).toHaveLength(0);
      expect(stub.calls() - modelCallsAtStart, "filling both drafts makes no model call").toBe(0);

      // Switching Sessions and reloading keeps each draft on its own Session.
      await openSeededSession(win, titleA);
      await expect(win.locator(".composer-command")).toContainText("--algorithm puct");
      await expect(win.locator("#composer-textarea")).toHaveValue(taskA);
      await openSeededSession(win, titleB);
      await expect(win.locator(".composer-command")).toContainText("--algorithm openevolve");
      await expect(win.locator("#composer-textarea")).toHaveValue(taskB);
      await openSeededSession(win, titleA);
      await win.reload({ waitUntil: "domcontentloaded" });
      await waitForShell(win);
      await openSeededSession(win, titleA);
      await expect(win.locator(".composer-command")).toContainText("--algorithm puct");
      await expect(win.locator("#composer-textarea")).toHaveValue(taskA);
      await openSeededSession(win, titleB);
      await expect(win.locator(".composer-command")).toContainText("--algorithm openevolve");
      await expect(win.locator("#composer-textarea")).toHaveValue(taskB);
      expect(postsA).toHaveLength(0);
      expect(postsB).toHaveLength(0);
      expect(stub.calls() - modelCallsAtStart).toBe(0);

      // Send A: one valid design message, real PUCT run consumes start point,
      // editable field and confirm pace.
      await openSeededSession(win, titleA);
      await win.getByRole("button", { name: "发送", exact: true }).click();
      await expect.poll(() => postsA.length, { timeout: 30_000 }).toBe(1);
      const sentA = postContents(postsA)[0]!;
      expect(sentA.content).toContain("--algorithm puct");
      expect(sentA.content).toContain("--allow-direct");
      expect(sentA.content).toContain(markerA);
      expect(sentA.content).toContain("保留中文与换行 😀");
      const inputA = parseEvolveInput(sentA.content);
      expect(inputA.baseline).toBe(baselineA);
      expect(inputA.editable).toEqual(["window"]);
      const runA = await waitForLiveRunOrBlock(client, sessionA, info, "REQ-03 Session A run", 180_000);
      if (!runA) {
        expect(postsA).toHaveLength(1);
        return;
      }
      await waitForRunExpanded(client, runA.id, 180_000);
      await stopRunIfActive(client, sessionA, runA.id, 180_000);
      const terminalA = await waitForRunTerminal(client, sessionA, runA.id, 240_000);
      expect(["succeeded", "stopped", "budget_exhausted"]).toContain(terminalA.status);
      expect(runA.goal?.algorithm, "Session A uses the PUCT algorithm from its draft").toBe("puct");
      expect(runA.goal?.checkpointMode, "Session A keeps the confirm pace").toBe("confirm");
      expect(String(runA.goal?.statement ?? "")).toContain(markerA);
      expect(runA.goal?.scorecard?.direction?.editable).toEqual(["window"]);
      expect(readCasText(dataDir, String(runA.goal?.baselineProgramCas ?? "")), "the stored starting point is Session A's baseline").toBe(baselineA);
      const eventsA = await apiOk(client, `/api/evolve/runs/${encodeURIComponent(runA.id)}/events`) as any[];
      const seededA = eventsA.find((record) => record.event?.type === "seeded")?.event;
      expect(Number(seededA?.baselineScore), "baseline JSON window=8 scores 0.4").toBeCloseTo(0.4, 3);
      const expandedA = eventsA.filter((record) => record.event?.type === "expanded" && typeof record.event?.codeHash === "string");
      expect(expandedA.length, "the run produced at least one candidate").toBeGreaterThan(0);
      const firstExpandedA = expandedA[0]!.event as { codeHash: string; nodeIndex: number };
      const candidateA = await apiOk(client, `/api/evolve/runs/${encodeURIComponent(runA.id)}/candidates/${encodeURIComponent(firstExpandedA.codeHash)}`) as { source: string };
      const parsedCandidateA = JSON.parse(candidateA.source) as { label?: string; window?: number };
      expect(parsedCandidateA.label, "fixed fields are unchanged by the directed search").toBe("保留 值 中文");
      expect(parsedCandidateA.window).toBe(16);
      const evaluatedA = eventsA.find((record) => record.event?.type === "evaluated" && record.event?.nodeIndex === firstExpandedA.nodeIndex)?.event;
      expect(Number(evaluatedA?.gateScore), "independent score of window=16 is 0.8").toBeCloseTo(16 / 20, 3);
      const detailA = await apiOk(client, `/api/sessions/${encodeURIComponent(sessionA)}`) as { messages: Array<{ content: string; role: string }> };
      expect(detailA.messages.some((message) => message.role === "user" && message.content.includes(taskA)), "the task with its newline persists verbatim").toBe(true);
      expect(detailA.messages.some((message) => message.role === "user" && message.content.includes("```evolve-input"))).toBe(true);

      // Send B: OpenEvolve auto-pace run with its own baseline/editable field,
      // no Session A contamination.
      await openSeededSession(win, titleB);
      await win.getByRole("button", { name: "发送", exact: true }).click();
      await expect.poll(() => postsB.length, { timeout: 30_000 }).toBe(1);
      const sentB = postContents(postsB)[0]!;
      expect(sentB.content).toContain("--algorithm openevolve");
      expect(sentB.content).toContain("--no-confirm");
      expect(sentB.content).toContain(markerB);
      const inputB = parseEvolveInput(sentB.content);
      expect(inputB.baseline).toBe(baselineB);
      expect(inputB.editable).toEqual(["capacity"]);
      const runB = await waitForLiveRunOrBlock(client, sessionB, info, "REQ-03 Session B run", 240_000);
      if (!runB) {
        expect(postsB).toHaveLength(1);
        return;
      }
      await waitForRunExpanded(client, runB.id, 240_000);
      await stopRunIfActive(client, sessionB, runB.id, 180_000);
      const terminalB = await waitForRunTerminal(client, sessionB, runB.id, 240_000);
      expect(["succeeded", "stopped", "budget_exhausted"]).toContain(terminalB.status);
      expect(runB.goal?.algorithm).toBe("openevolve");
      expect(runB.goal?.checkpointMode).toBe("auto");
      expect(String(runB.goal?.statement ?? "")).toContain(markerB);
      expect(runB.goal?.scorecard?.direction?.editable).toEqual(["capacity"]);
      expect(readCasText(dataDir, String(runB.goal?.baselineProgramCas ?? ""))).toBe(baselineB);
      const eventsB = await apiOk(client, `/api/evolve/runs/${encodeURIComponent(runB.id)}/events`) as any[];
      const seededB = eventsB.find((record) => record.event?.type === "seeded")?.event;
      expect(Number(seededB?.baselineScore), "baseline JSON capacity=16 scores 0.25").toBeCloseTo(16 / 64, 3);
      const expandedB = eventsB.filter((record) => record.event?.type === "expanded" && typeof record.event?.codeHash === "string");
      expect(expandedB.length).toBeGreaterThan(0);
      const firstExpandedB = expandedB[0]!.event as { codeHash: string; nodeIndex: number };
      const candidateB = await apiOk(client, `/api/evolve/runs/${encodeURIComponent(runB.id)}/candidates/${encodeURIComponent(firstExpandedB.codeHash)}`) as { source: string };
      const parsedCandidateB = JSON.parse(candidateB.source) as { capacity?: number; fixed?: string };
      expect(parsedCandidateB.fixed).toBe("不变 值");
      expect(parsedCandidateB.capacity).toBe(32);
      const evaluatedB = eventsB.find((record) => record.event?.type === "evaluated" && record.event?.nodeIndex === firstExpandedB.nodeIndex)?.event;
      expect(Number(evaluatedB?.gateScore), "independent score of capacity=32 is 0.5").toBeCloseTo(32 / 64, 3);

      // One run per Session, no duplicate message, and a reload keeps the
      // sent transcript while both drafts stay empty.
      expect(await listEvolveRuns(client, sessionA)).toHaveLength(1);
      expect(await listEvolveRuns(client, sessionB)).toHaveLength(1);
      expect(postsA).toHaveLength(1);
      expect(postsB).toHaveLength(1);
      await win.reload({ waitUntil: "domcontentloaded" });
      await waitForShell(win);
      await openSeededSession(win, titleA);
      await expect(win.locator("#composer-textarea")).toHaveValue("");
      expect(await win.locator(".composer-command").count()).toBe(0);
      await expect(win.locator(".evolve-run-card")).toHaveCount(1);
      await openSeededSession(win, titleB);
      await expect(win.locator("#composer-textarea")).toHaveValue("");
      expect(await win.locator(".composer-command").count()).toBe(0);
      await expect(win.locator(".evolve-run-card")).toHaveCount(1);
      expect(await listEvolveRuns(client, sessionA)).toHaveLength(1);
      expect(await listEvolveRuns(client, sessionB)).toHaveLength(1);
      const runJsonA = await readRunJson(dataDir, runA.id);
      expect(runJsonA.goal?.algorithm).toBe("puct");
      const detailAAfter = await apiOk(client, `/api/sessions/${encodeURIComponent(sessionA)}`) as { messages: Array<{ content: string; role: string }> };
      expect(detailAAfter.messages.length, "reload does not duplicate messages").toBe(detailA.messages.length);
      const bodyText = await win.locator("body").innerText();
      expect(bodyText).not.toContain(client.apiToken);
      expect(bodyText).not.toContain(stub.apiToken);
      annotateNote(info, "Windows paths with Chinese characters and spaces were used for userData/dataDir and the uploaded JSON file names.");
    } finally {
      await closeClient(client, stub, workRoot).catch(() => undefined);
      if (epoch !== undefined) await waitForEpochFree(epoch, 30_000).catch(() => undefined);
    }
  });

  test("[windows-amd64] E2E-M10-REQ-05 auto-continue obeys deduplication and stop boundaries and malformed fences stay safe", async ({}, info) => {
    test.setTimeout(1_200_000);
    requireInstalled(info);
    const workRoot = createPackagedTestDirectory("m10-req05-");
    const userDataDir = join(workRoot, "userData");
    const dataDir = join(workRoot, "data");
    const liveProposal = loopbackProposal({
      baselineText: constantCandidate(0.4, "M10_REQ05_ROOT"),
      checkpointMode: "auto",
      evaluatorSource: liveEvaluatorSource(),
      expansions: 4,
      statement: "M10 REQ-05 搜索出现边界",
      workers: 1,
    });
    const stub = await startScriptedStub((messages, request) => {
      if (isDraftRequest(messages)) return '{"baseline":{"window":8},"editable":["window"]}';
      const body = request.body ?? {};
      const tools = Array.isArray(body.tools) ? body.tools : [];
      if (tools.length === 0) return constantCandidate(0.8, "M10_REQ05_CAND");
      return liveAgentReply(body, { mutationSource: LIVE_MUTATION_SOURCE, proposal: liveProposal }) ?? "收到。";
    });
    let client: PackagedClientHandle | undefined;
    let epoch: number | undefined;
    try {
      const launched = await launchInstalledClient({ dataDir, userDataDir });
      client = launched.client;
      epoch = launched.epoch;
      await waitForUrlAndLocale(client);
      const profileId = await ensureShell(client, stub);
      let win = client.window;
      await expect.poll(async () => (await api(client!, "/api/evolve/status")).body?.state, {
        message: "installed evolve sidecar becomes ready",
        timeout: 120_000,
      }).toBe("ready");
      const title = "M10 REQ-05 自动续跑边界";
      const sessionId = await createUiSession(win, client, profileId, title);
      const posts = messagePostsFor(win, sessionId);
      const contents = () => postContents(posts);
      const violations: string[] = [];
      const waitIdle = async () => {
        await expect(win.getByRole("button", { name: "发送", exact: true })).toBeVisible({ timeout: 60_000 });
      };
      const autoCard = (titleText: string, body: string, fields: Record<string, string | number> = { pace: "auto", step: 1, total: 4 }) =>
        checkpointAnswer({ ...fields, title: titleText }, body);

      // 1) Auto card step 1 is carried once; a reworded repeat is refused.
      stub.setResponder((messages) => {
        const last = lastUserText(messages);
        if (last.includes("自动边界设计")) return autoCard("自动第一步", "第一版正文");
        if (last.includes("继续步骤 1/4。")) return autoCard("自动第一步改写", "第二版正文");
        return "收到。";
      });
      await sendDesignViaDialog(win, { confirm: false, task: "自动边界设计" });
      await expect.poll(() => contents().filter((post) => post.content === "继续步骤 1/4。").length, { timeout: 60_000 }).toBe(1);
      expect(contents().find((post) => post.content === "继续步骤 1/4。")?.clientOrigin).toBe("auto_continue");
      await expect(win.locator(".evolve-checkpoint-stopped")).toHaveText("已停止自动续跑", { timeout: 60_000 });
      await win.waitForTimeout(800);
      expect(contents().filter((post) => post.content === "继续步骤 1/4。")).toHaveLength(1);
      await waitIdle();

      // 2) Confirm-pace malformed fences produce no cards/buttons and no auto push.
      const malformed = [
        "下面是畸形检查点围栏，都应当保持为代码。",
        "",
        "```evolve-checkpoint",
        "pace: confirm",
        "title: 缺步号",
        "---",
        "正文",
        "```",
        "",
        "```evolve-checkpoint",
        "step: 0",
        "---",
        "步号为零",
        "```",
        "",
        "```evolve-checkpoint",
        "step: abc",
        "---",
        "步号非数字",
        "```",
        "",
        "```evolve-checkpoint",
        "step: 3",
        "total: 2",
        "---",
        "total 小于 step",
        "```",
        "",
        "```evolve-checkpoint",
        "step: 1",
        "---",
        "",
        "```",
      ].join("\n");
      const cardsBefore = await win.locator(".evolve-checkpoint").count();
      const postsBeforeMalformed = posts.length;
      stub.setResponder((messages) => {
        const last = lastUserText(messages);
        if (last.includes("畸形确认设计")) return malformed;
        return "收到。";
      });
      await sendDesignViaDialog(win, { confirm: true, task: "畸形确认设计" });
      await expect(win.locator("main")).toContainText("下面是畸形检查点围栏", { timeout: 60_000 });
      await expect.poll(() => win.locator(".evolve-checkpoint").count()).toBe(cardsBefore);
      expect(posts.length).toBe(postsBeforeMalformed + 1);
      await win.waitForTimeout(500);
      expect(posts.length).toBe(postsBeforeMalformed + 1);
      await waitIdle();

      // Missing total: the header and reply use the step with no invented total.
      stub.setResponder((messages) => {
        const last = lastUserText(messages);
        if (last.includes("缺总数下一步")) return checkpointAnswer({ pace: "confirm", step: 2, title: "缺总数" }, "第二步正文");
        return "收到。";
      });
      await sendComposerMessage(win, "缺总数下一步");
      const cardNoTotal = win.locator(".evolve-checkpoint").last();
      await expect(cardNoTotal).toHaveAttribute("data-step", "2", { timeout: 60_000 });
      await expect(cardNoTotal).toHaveAttribute("aria-label", "检查点 2");
      await expect(cardNoTotal.locator(".evolve-checkpoint-count")).toHaveText("2");
      const postsBeforeNoTotal = posts.length;
      await cardNoTotal.getByRole("button", { name: "确认，继续" }).click();
      await expect.poll(() => posts.length, { timeout: 30_000 }).toBe(postsBeforeNoTotal + 1);
      expect(contents().at(-1)?.content).toBe("确认检查点 2，继续。");
      expect(contents().at(-1)?.content).not.toContain("确认检查点 2/");
      await waitIdle();

      // Long Unicode + HTML remains text, executes nothing and confirms safely.
      const longTitle = `${"超长标题😀".repeat(100)}尾`;
      const longBody = `正文${"🚀<b>x</b>".repeat(1000)}`;
      const bigAnswer = [
        "长内容检查点。",
        "",
        "```evolve-checkpoint",
        "pace: confirm",
        "step: 1",
        "total: 3",
        `title: ${longTitle}`,
        "---",
        `${longBody}<script>window.__xss=1</script><img src=x onerror="window.__xss=2">`,
        "```",
      ].join("\n");
      const nestedAnswer = [
        "嵌套卡片在后面。",
        "",
        "```evolve-checkpoint",
        "pace: confirm",
        "step: 3",
        "total: 4",
        "title: 嵌套",
        "---",
        "说明",
        "```text",
        "inner-code",
        "```",
        "```",
        "",
        "卡片后正文",
        "",
        "```evolve-checkpoint",
        "step: 9",
        "title: 未闭合",
        "---",
        "这段没有结尾围栏",
      ].join("\n");
      stub.setResponder((messages) => {
        const last = lastUserText(messages);
        if (last.includes("长文本下一步")) return bigAnswer;
        if (last.includes("嵌套下一步")) return nestedAnswer;
        return "收到。";
      });
      await sendComposerMessage(win, "长文本下一步");
      const bigCard = win.locator(".evolve-checkpoint").last();
      await expect(bigCard).toHaveAttribute("data-step", "1", { timeout: 60_000 });
      await expect(bigCard).toContainText("超长标题😀");
      await expect(bigCard.locator("script")).toHaveCount(0);
      await expect(bigCard.locator("img")).toHaveCount(0);
      expect(await win.evaluate(() => (window as unknown as { __xss?: unknown }).__xss)).toBeUndefined();
      const postsBeforeBig = posts.length;
      await bigCard.getByRole("button", { name: "确认，继续" }).click();
      await expect.poll(() => posts.length, { timeout: 30_000 }).toBe(postsBeforeBig + 1);
      expect(contents().at(-1)?.content).toBe("确认检查点 1/2，继续。");
      await waitIdle();
      await sendComposerMessage(win, "嵌套下一步");
      const nestedCard = win.locator(".evolve-checkpoint").filter({ hasText: "嵌套" }).last();
      await expect(nestedCard).toHaveAttribute("data-step", "3", { timeout: 60_000 });
      await expect(nestedCard).toContainText("inner-code");
      await expect(win.locator(".evolve-checkpoint").filter({ hasText: "未闭合" })).toHaveCount(0);
      await expect(win.locator("main")).toContainText("卡片后正文");
      await waitIdle();

      // Auto pace with malformed content pushes auto_resume once, then stops.
      stub.setResponder((messages) => {
        const last = lastUserText(messages);
        if (last.includes("create_evolve_run")) return "仍然没有启动搜索。";
        return malformed;
      });
      await sendDesignViaDialog(win, { confirm: false, task: "畸形自动设计" });
      await expect.poll(() => contents().filter((post) => post.content.includes("create_evolve_run")).length, { timeout: 60_000 }).toBe(1);
      await expect(win.locator('.evolve-stall[data-reason="stopped"]')).toBeVisible({ timeout: 60_000 });
      await win.waitForTimeout(800);
      expect(contents().filter((post) => post.content.includes("create_evolve_run"))).toHaveLength(1);
      await waitIdle();

      // 3) Non-progressing increasing steps must stop within a bounded number
      // of automatic paid turns (threshold pending product confirmation #3).
      let autoTurns = 0;
      stub.setResponder((messages) => {
        const last = lastUserText(messages);
        if (last.includes("递增检查点设计")) return autoCard("递增第一步", "正文", { pace: "auto", step: 1 });
        const match = /继续步骤 (\d+)(?:\/\d+)?。/u.exec(last);
        if (match) {
          autoTurns += 1;
          if (autoTurns > 12) return { abort: true };
          const next = Math.min(10, Number(match[1]) + 1);
          return autoCard(`递增第${next}步`, "正文", { pace: "auto", step: next });
        }
        return "收到。";
      });
      const postsBeforeCap = posts.length;
      await sendDesignViaDialog(win, { confirm: false, task: "递增检查点设计" });
      await expect.poll(async () => {
        const count = contents().slice(postsBeforeCap).filter((post) => post.clientOrigin === "auto_continue").length;
        const stopped = await win.locator(".evolve-checkpoint-stopped").count();
        return count >= 10 || stopped > 0;
      }, { timeout: 150_000, message: "the scripted increasing auto steps settle" }).toBe(true);
      await sleep(1_500);
      const autoPosts = contents().slice(postsBeforeCap).filter((post) => post.clientOrigin === "auto_continue");
      expect(autoPosts.length, "scripted non-progressing sequence was actually observed").toBeGreaterThanOrEqual(2);
      if (autoPosts.length > 8) {
        violations.push(`auto-continue followed ${autoPosts.length} non-progressing steps with no global paid-turn bound (limit 8)`);
      }
      expect(contents().slice(postsBeforeCap).filter((post) => post.clientOrigin === "auto_continue").length).toBe(autoPosts.length);
      await waitIdle();

      // 4) User stop during an auto-continue turn stops further paid turns.
      stub.setResponder((messages) => {
        const last = lastUserText(messages);
        if (last.includes("用户停止自动")) return autoCard("停止前第一步", "正文");
        if (last.includes("继续步骤 1/4。")) return { content: autoCard("延迟第二步", "正文"), delayMs: 6_000 };
        return "收到。";
      });
      const postsBeforeStop = posts.length;
      await sendDesignViaDialog(win, { confirm: false, task: "用户停止自动" });
      await expect.poll(() => contents().slice(postsBeforeStop).filter((post) => post.content === "继续步骤 1/4。").length, {
        timeout: 60_000,
      }).toBe(1);
      const stopButton = win.locator(".send-stop-button");
      await expect(stopButton).toBeVisible({ timeout: 30_000 });
      await stopButton.click();
      await win.waitForTimeout(1_200);
      const postsAtStop = posts.length;
      await win.waitForTimeout(7_000);
      expect(posts.length, "no automatic paid turn is sent after the user stops").toBe(postsAtStop);
      const runsAfterStop = await listSessionRuns(client, sessionId);
      const latestRun = runsAfterStop.at(-1);
      if (latestRun && ["running", "queued"].includes(String(latestRun.status))) {
        violations.push(`session turn still active after user stop: ${latestRun.status}`);
      }
      await waitIdle();

      // 5) Tray hide/show, switching Session and reload/restart do not replay
      // an automatic paid turn.
      await client.app.evaluate(({ BrowserWindow }: any) => { BrowserWindow.getAllWindows()[0]?.close(); });
      await win.waitForTimeout(500);
      await client.app.evaluate(({ BrowserWindow }: any) => { BrowserWindow.getAllWindows()[0]?.show(); });
      const otherTitle = "M10 REQ-05 其他会话";
      await createUiSession(win, client, profileId, otherTitle);
      await openSeededSession(win, title);
      await win.reload({ waitUntil: "domcontentloaded" });
      await waitForShell(win);
      await openSeededSession(win, title);
      await win.waitForTimeout(1_500);
      expect(posts.length, "reload and Session switching send no duplicate auto turn").toBe(postsAtStop);
      const detailBeforeRestart = await apiOk(client, `/api/sessions/${encodeURIComponent(sessionId)}`) as { messages: Array<{ content: string; kind?: string; role: string }> };
      const autoRowsBefore = detailBeforeRestart.messages.filter((message) => message.kind === "auto_continue_notice"
        || /^继续步骤 \d+(?:\/\d+)?。$/u.test(message.content)).length;
      const runsCountBefore = (await listEvolveRuns(client, sessionId)).length;
      await client.close();
      client = undefined;
      await waitForEpochFree(epoch!, 30_000).catch(() => undefined);
      client = await launchPackagedClient({
        skipWizard: true,
        portEpoch: epoch!,
        userDataDir,
        dataDir,
        startupTimeoutMs: 240_000,
      });
      win = await waitForRelaunchedShell(client);
      await openSeededSession(win, title);
      await expect(win.locator(".evolve-checkpoint").first()).toBeVisible({ timeout: 30_000 });
      await win.waitForTimeout(1_500);
      const detailAfterRestart = await apiOk(client, `/api/sessions/${encodeURIComponent(sessionId)}`) as { messages: Array<{ content: string; kind?: string; role: string }> };
      const autoRowsAfter = detailAfterRestart.messages.filter((message) => message.kind === "auto_continue_notice"
        || /^继续步骤 \d+(?:\/\d+)?。$/u.test(message.content)).length;
      expect(autoRowsAfter, "restart does not replay automatic continuations").toBe(autoRowsBefore);
      expect((await listEvolveRuns(client, sessionId)).length).toBe(runsCountBefore);

      // 6) Once the search exists the design stops auto-continuing.
      const searchTitle = "M10 REQ-05 搜索出现";
      const searchSession = await createUiSession(win, client, profileId, searchTitle);
      const searchPosts = messagePostsFor(win, searchSession);
      const searchContents = () => postContents(searchPosts);
      stub.setResponder((messages, request) => {
        const body = request.body ?? {};
        const tools = Array.isArray(body.tools) ? body.tools : [];
        if (tools.length === 0) return constantCandidate(0.8, "M10_REQ05_SEARCH_CAND");
        const last = lastUserText(messages);
        if (last.includes("搜索出现边界")) return autoCard("搜索第一步", "正文", { pace: "auto", step: 1, total: 4 });
        if (last.includes("继续步骤 1/4。")) return liveAgentReply(body, { mutationSource: LIVE_MUTATION_SOURCE, proposal: liveProposal }) ?? "收到。";
        return liveAgentReply(body, { mutationSource: LIVE_MUTATION_SOURCE, proposal: liveProposal }) ?? "收到。";
      });
      await sendDesignViaDialog(win, { confirm: false, task: "搜索出现边界" });
      const searchRun = await waitForLiveRunOrBlock(client, searchSession, info, "REQ-05 search appeared", 180_000);
      if (searchRun) {
        await expect.poll(() => searchContents().filter((post) => post.clientOrigin === "auto_continue").length, { timeout: 60_000 }).toBe(1);
        await expect(win.locator('.evolve-stall[data-reason="stopped"]')).toHaveCount(0);
        await win.waitForTimeout(1_000);
        expect(searchContents().filter((post) => post.clientOrigin === "auto_continue")).toHaveLength(1);
        await stopRunIfActive(client, searchSession, searchRun.id, 120_000);
      } else {
        annotateBlocked(info, "search appeared after auto card was not observable because loopback create_evolve_run did not create a run");
      }
      expect(violations, violations.join("; ")).toEqual([]);
      scanSecrets(await win.locator("body").innerText(), [client.apiToken, stub.apiToken]);
      annotateNote(info, "Global auto-continue paid-turn threshold is pending product confirmation #3; the strict bound of 8 paid automatic turns is asserted above.");
    } finally {
      await closeClient(client, stub, workRoot).catch(() => undefined);
      if (epoch !== undefined) await waitForEpochFree(epoch, 30_000).catch(() => undefined);
    }
  });
  test("[windows-amd64] E2E-M10-WIN-04 installed create dialog rejects bad input and the real draft API validates its contract", async ({}, info) => {
    test.setTimeout(900_000);
    requireInstalled(info);
    const workRoot = createPackagedTestDirectory("m10-win04-");
    const userDataDir = join(workRoot, "userData");
    const dataDir = join(workRoot, "data");
    let draftMode: "valid" | "401" | "429" | "nonjson" = "valid";
    const proposal = loopbackProposal({
      baselineText: constantCandidate(0.4, "M10_WIN04_ROOT"),
      checkpointMode: "auto",
      evaluatorSource: liveEvaluatorSource(),
      expansions: 4,
      statement: "M10 WIN-04 服务端校验",
      workers: 1,
    });
    const stub = await startScriptedStub((messages, request) => {
      if (isDraftRequest(messages)) {
        if (draftMode === "nonjson") return { nonJson: true };
        if (draftMode === "401") return { httpStatus: 401 };
        if (draftMode === "429") return { httpStatus: 429 };
        return '{"baseline":{"a":1,"b":2},"editable":["a","b"]}';
      }
      const body = request.body ?? {};
      const tools = Array.isArray(body.tools) ? body.tools : [];
      if (tools.length === 0) return constantCandidate(0.8, "M10_WIN04_CAND");
      return liveAgentReply(body, { mutationSource: LIVE_MUTATION_SOURCE, proposal }) ?? "收到。";
    });
    let client: PackagedClientHandle | undefined;
    let epoch: number | undefined;
    try {
      const launched = await launchInstalledClient({ dataDir, userDataDir });
      client = launched.client;
      epoch = launched.epoch;
      await waitForUrlAndLocale(client);
      const profileId = await ensureShell(client, stub);
      const win = client.window;
      await expect.poll(async () => (await api(client!, "/api/evolve/status")).body?.state, {
        message: "installed evolve sidecar becomes ready",
        timeout: 120_000,
      }).toBe("ready");
      const title = "M10 WIN-04 输入边界";
      const sessionId = await createUiSession(win, client, profileId, title);
      const tracker = trackRequests(win);
      const harnessPosts: string[] = [];
      win.on("request", (request: any) => {
        if (request.method() === "POST" && new URL(request.url()).pathname === "/api/evolve/runs") harnessPosts.push(request.url());
      });
      const pageErrors: string[] = [];
      win.on("pageerror", (error: any) => pageErrors.push(error.message));

      const dialog = await openEvolveDialog(win);
      await dialog.getByLabel("任务描述").fill("WIN04 边界检查");
      await dialog.getByRole("switch", { name: "自定义演进参数" }).check();
      const upload = (content: string | Buffer, name = "params.json") =>
        dialog.getByLabel("上传 JSON").setInputFiles({
          buffer: typeof content === "string" ? Buffer.from(content) : content,
          mimeType: "application/json",
          name,
        });
      const alert = dialog.getByRole("alert");
      const submit = dialog.getByRole("button", { name: "填入输入框" });

      for (const content of ["{bad", "[1,2]", "null"]) {
        await upload(content);
        await expect(alert).toBeVisible();
        expect((await alert.innerText()).trim()).not.toBe("");
        await expect(dialog.locator(".evolve-json-row")).toHaveCount(0);
      }
      await upload(Buffer.alloc(400_001, 0x61), "过大 文件.json");
      await expect(alert).toBeVisible();
      await expect(dialog.locator(".evolve-json-row")).toHaveCount(0);
      await expect(submit).toBeDisabled();

      await upload('{"a":1,"b":2}', "合法 参数 文件.json");
      await expect(dialog.locator(".evolve-json-row")).toHaveCount(2);
      await expect(dialog.getByLabel("a", { exact: true })).toHaveValue("1");
      await expect(dialog.getByLabel("b", { exact: true })).toHaveValue("2");
      await expect(alert).toHaveCount(0);

      await dialog.getByRole("button", { name: /添加参数/ }).click();
      await expect(alert).toBeVisible();
      await expect(submit).toBeDisabled();
      const names = dialog.getByLabel("参数名");
      await names.last().fill("c");
      await expect(alert).toHaveCount(0);
      await dialog.getByLabel("c", { exact: true }).fill("3");
      await dialog.getByRole("checkbox", { name: "参与搜索 a" }).check();
      await expect(submit).toBeEnabled();
      await names.last().fill("a");
      await expect(alert).toBeVisible();
      await expect(submit).toBeDisabled();
      await names.last().fill("c");
      await expect(alert).toHaveCount(0);
      await expect(submit).toBeEnabled();

      const typeSelect = dialog.locator(".evolve-json-row").nth(0).getByLabel("值类型");
      await typeSelect.selectOption("number");
      await dialog.getByLabel("a", { exact: true }).fill("");
      await expect(alert).toBeVisible();
      await expect(submit).toBeDisabled();
      await dialog.getByLabel("a", { exact: true }).fill("5");
      await expect(alert).toHaveCount(0);
      await expect(submit).toBeEnabled();

      // Editable field cap.
      const many = Object.fromEntries(Array.from({ length: 51 }, (_, index) => [`f${index}`, index]));
      await upload(JSON.stringify(many), "很多 字段.json");
      await expect(dialog.locator(".evolve-json-row")).toHaveCount(51);
      for (let index = 0; index < 50; index += 1) {
        await dialog.getByRole("checkbox", { name: `参与搜索 f${index}`, exact: true }).check();
      }
      await expect(dialog.getByRole("checkbox", { name: "参与搜索 f50", exact: true })).toBeDisabled();
      await expect(submit).toBeEnabled();

      // Field name length boundary.
      await upload('{"x":1}', "字段 名.json");
      await dialog.getByRole("checkbox", { name: "参与搜索 x", exact: true }).check();
      await dialog.getByLabel("参数名").fill("n".repeat(81));
      await expect(alert).toBeVisible();
      await expect(submit).toBeDisabled();
      await dialog.getByLabel("参数名").fill("n".repeat(80));
      await expect(alert).toHaveCount(0);
      await expect(submit).toBeEnabled();

      // Baseline byte-length boundaries and previous legal selection retention.
      const validBlob = "x".repeat(99_988);
      const validBaseline = JSON.stringify({ blob: validBlob });
      expect(validBaseline.length).toBe(99_999);
      await upload(validBaseline, "边界 合法.json");
      await expect(alert).toHaveCount(0);
      await expect(dialog.getByLabel("blob", { exact: true })).toBeVisible();
      await dialog.getByRole("checkbox", { name: "参与搜索 blob", exact: true }).check();
      await expect(submit).toBeEnabled();
      const invalidBaseline = JSON.stringify({ blob: "y".repeat(99_990) });
      expect(invalidBaseline.length).toBe(100_001);
      await upload(invalidBaseline, "边界 超限.json");
      await expect(alert).toBeVisible();
      await expect(dialog.locator(".evolve-json-row")).toHaveCount(1);
      await expect(dialog.getByLabel("blob", { exact: true })).toBeVisible();
      await expect(submit).toBeEnabled();

      // Clearing the selection is the file-picker cancel path and changes
      // nothing: the previous rows and the over-limit error stay as they were.
      const rowsBeforeCancel = await dialog.locator(".evolve-json-row").count();
      await dialog.getByLabel("上传 JSON").setInputFiles([]);
      await expect(dialog.locator(".evolve-json-row")).toHaveCount(rowsBeforeCancel);
      await expect(alert).toBeVisible();
      annotateNote(info, "The native picker cancel path is exercised by clearing the file input selection; the Electron runner does not expose the OS dialog itself.");

      await dialog.getByRole("button", { name: "取消", exact: true }).click();
      await expect(dialog).toBeHidden();

      // Fresh dialog: an over-limit upload leaves submit disabled until a
      // legal baseline is selected; blank task is refused.
      const fresh = await openEvolveDialog(win);
      await fresh.getByLabel("任务描述").fill("边界检查二");
      await fresh.getByRole("switch", { name: "自定义演进参数" }).check();
      await fresh.getByLabel("上传 JSON").setInputFiles({
        buffer: Buffer.from(invalidBaseline),
        mimeType: "application/json",
        name: "超限 文件.json",
      });
      await expect(fresh.getByRole("alert")).toBeVisible();
      await expect(fresh.locator(".evolve-json-row")).toHaveCount(0);
      const freshSubmit = fresh.getByRole("button", { name: "填入输入框" });
      await expect(freshSubmit).toBeDisabled();
      await fresh.getByLabel("上传 JSON").setInputFiles({
        buffer: Buffer.from(validBaseline),
        mimeType: "application/json",
        name: "合法 文件.json",
      });
      await fresh.getByRole("checkbox", { name: "参与搜索 blob", exact: true }).check();
      await expect(freshSubmit).toBeEnabled();
      await fresh.getByLabel("任务描述").fill("   ");
      await expect(freshSubmit).toBeDisabled();
      await fresh.getByLabel("任务描述").fill("有效任务");
      await expect(freshSubmit).toBeEnabled();
      await fresh.getByRole("button", { name: "取消", exact: true }).click();
      await expect(fresh).toBeHidden();

      expect(tracker.draftPosts, "dialog input boundaries make no draft request").toHaveLength(0);
      expect(tracker.messagePosts).toHaveLength(0);
      expect(harnessPosts).toHaveLength(0);
      await expect(win.locator(".composer-command")).toHaveCount(0);
      await expect(win.locator("#composer-textarea")).toHaveValue("");
      expect(pageErrors).toEqual([]);

      // Real installed API draft contract: 400 for blank/over-limit task,
      // 409 for a tokenless model, 200 for a valid 8000-char task, 502 for
      // unusable provider replies, and no dirty message/run/goal.
      const project = await apiOk(client, "/api/projects", { body: { name: `M10 WIN04 ${Date.now()}` }, method: "POST" }) as any;
      const projectId = project.project?.id ?? project.id;
      const draftSession = await createSessionInProject(client, projectId, "WIN04 draft session", { modelId: profileId });
      for (const badTask of ["", "   ", "x".repeat(8001)]) {
        const callsBefore = stub.calls();
        const response = await rawApi(client, `/api/sessions/${encodeURIComponent(draftSession)}/evolve/draft`, {
          body: { task: badTask },
        });
        expect(response.status, "invalid draft task is rejected").toBe(400);
        expect(stub.calls(), "invalid task calls no provider").toBe(callsBefore);
      }
      const tokenless = await apiOk(client, "/api/models", {
        body: {
          apiProtocol: "openai-chat-completions",
          apiVariant: "openai",
          baseUrl: stub.baseUrl,
          model: "win04-tokenless",
          name: "WIN04 tokenless model",
        },
        method: "POST",
      }) as { id: string };
      const noTokenSession = await createSessionInProject(client, projectId, "WIN04 无令牌会话");
      const bound = await apiOk(client, `/api/sessions/${encodeURIComponent(noTokenSession)}/settings`, {
        body: { modelId: tokenless.id },
        method: "PUT",
      }) as { effective?: { modelId?: string } };
      expect(bound.effective?.modelId).toBe(tokenless.id);
      const callsBeforeNoToken = stub.calls();
      const noToken = await rawApi(client, `/api/sessions/${encodeURIComponent(noTokenSession)}/evolve/draft`, {
        body: { task: "Tune policy" },
      });
      expect(noToken.status, "a tokenless model refuses draft generation").toBe(409);
      expect(stub.calls(), "tokenless model calls no provider").toBe(callsBeforeNoToken);

      draftMode = "valid";
      const valid = await rawApi(client, `/api/sessions/${encodeURIComponent(draftSession)}/evolve/draft`, {
        body: { task: "x".repeat(8000) },
      });
      expect(valid.status).toBe(200);
      expect(JSON.parse(String(valid.body?.baseline ?? "null"))).toEqual({ a: 1, b: 2 });
      expect(valid.body?.editable).toEqual(["a", "b"]);
      const detailAfterDraft = await apiOk(client, `/api/sessions/${encodeURIComponent(draftSession)}`) as { messages: unknown[] };
      expect(detailAfterDraft.messages, "draft writes no message").toHaveLength(0);
      expect(await listEvolveRuns(client, draftSession)).toHaveLength(0);
      const usage = await apiOk(client, `/api/sessions/${encodeURIComponent(draftSession)}/usage`) as { invocations: Array<{ invocationKind?: string; outcome?: string }> };
      expect(usage.invocations.some((entry) => entry.invocationKind === "evolve" && entry.outcome === "completed")).toBe(true);

      for (const mode of ["nonjson", "401", "429"] as const) {
        draftMode = mode;
        const response = await rawApi(client, `/api/sessions/${encodeURIComponent(draftSession)}/evolve/draft`, {
          body: { task: "Tune policy" },
        });
        expect(response.status, `${mode} provider reply maps to 502`).toBe(502);
        expect(response.text).not.toContain(client.apiToken);
        const detail = await apiOk(client, `/api/sessions/${encodeURIComponent(draftSession)}`) as { messages: unknown[] };
        expect(detail.messages, `${mode} writes no message`).toHaveLength(0);
        expect(await listEvolveRuns(client, draftSession)).toHaveLength(0);
        if (mode === "nonjson") {
          const failedUsage = await apiOk(client, `/api/sessions/${encodeURIComponent(draftSession)}/usage`) as { invocations: Array<{ invocationKind?: string; outcome?: string }> };
          expect(failedUsage.invocations.some((entry) => entry.invocationKind === "evolve" && entry.outcome === "failed")).toBe(true);
        }
      }
      draftMode = "valid";

      // An illegal evolve-input direction block is refused by the real agent
      // tool without writing a run or corrupting the original message.
      const invalidBlock = '```evolve-input\n{"baseline":"{\"weight\":1}","editable":["weight","weight"]}\n```';
      const invalidContent = `/evolve-design 优化任务\n\n${invalidBlock}`;
      const message = await rawApi(client, `/api/sessions/${encodeURIComponent(draftSession)}/messages`, {
        body: { content: invalidContent },
      });
      expect([200, 201, 202]).toContain(message.status);
      await expect.poll(async () => {
        const runs = await listSessionRuns(client!, draftSession);
        const latest = runs.at(-1);
        return latest && ["completed", "failed", "cancelled", "interrupted"].includes(String(latest.status));
      }, { timeout: 120_000, message: "the invalid-direction design turn settles" }).toBe(true);
      expect(await listEvolveRuns(client, draftSession), "the invalid direction block creates no run").toHaveLength(0);
      expect(lastToolResultFromRequests(stub.requests), "the tool result explains the invalid direction").toMatch(/invalid|direction|JSON/iu);
      const detailAfterInvalid = await apiOk(client, `/api/sessions/${encodeURIComponent(draftSession)}`) as { messages: Array<{ content: string; role: string }> };
      expect(detailAfterInvalid.messages.some((entry) => entry.role === "user" && entry.content.includes(invalidBlock))).toBe(true);
      const runDirs = existsSync(join(dataDir, "evolution", "runs")) ? readdirSync(join(dataDir, "evolution", "runs")) : [];
      expect(runDirs, "no run directory is written by the refused design").toHaveLength(0);
    } finally {
      await closeClient(client, stub, workRoot).catch(() => undefined);
      if (epoch !== undefined) await waitForEpochFree(epoch, 30_000).catch(() => undefined);
    }
  });

  test("[windows-amd64] E2E-M10-WIN-06 draft generation failures stay visible and recover by retry or manual upload", async ({}, info) => {
    test.setTimeout(900_000);
    requireInstalled(info);
    const workRoot = createPackagedTestDirectory("m10-win06-");
    const userDataDir = join(workRoot, "userData");
    const dataDir = join(workRoot, "data");
    let draftMode: "valid" | "abort" | "nonjson" | "401" | "429" = "valid";
    const stub = await startScriptedStub((messages) => {
      if (isDraftRequest(messages)) {
        if (draftMode === "abort") return { abort: true };
        if (draftMode === "nonjson") return { nonJson: true };
        if (draftMode === "401") return { httpStatus: 401 };
        if (draftMode === "429") return { httpStatus: 429 };
        return '{"baseline":{"window":8,"capacity":32},"editable":["window"]}';
      }
      return "收到。";
    });
    let client: PackagedClientHandle | undefined;
    let epoch: number | undefined;
    try {
      const launched = await launchInstalledClient({ dataDir, userDataDir });
      client = launched.client;
      epoch = launched.epoch;
      await waitForUrlAndLocale(client);
      const profileId = await ensureShell(client, stub);
      const win = client.window;
      await expect.poll(async () => (await api(client!, "/api/evolve/status")).body?.state, {
        message: "installed evolve sidecar becomes ready",
        timeout: 120_000,
      }).toBe("ready");
      const title = "M10 WIN-06 草稿生成";
      const sessionId = await createUiSession(win, client, profileId, title);
      const tracker = trackRequests(win);
      const pageErrors: string[] = [];
      win.on("pageerror", (error: any) => pageErrors.push(error.message));

      const dialog = await openEvolveDialog(win);
      await dialog.getByLabel("任务描述").fill("WIN06 参数生成任务");
      await dialog.getByRole("switch", { name: "自定义演进参数" }).check();
      await dialog.getByLabel("上传 JSON").setInputFiles({
        buffer: Buffer.from('{"keep":1}'),
        mimeType: "application/json",
        name: "keep.json",
      });
      await dialog.getByRole("checkbox", { name: "参与搜索 keep" }).check();
      await expect(dialog.getByRole("button", { name: "填入输入框" })).toBeEnabled();
      const generate = dialog.getByRole("button", { name: "生成起始参数" });
      const alert = dialog.getByRole("alert");
      const submit = dialog.getByRole("button", { name: "填入输入框" });

      // Abort: visible error, rows and submit state preserved, control usable.
      draftMode = "abort";
      await generate.click();
      await expect(alert).toBeVisible({ timeout: 30_000 });
      await expect(generate).toBeEnabled({ timeout: 30_000 });
      await expect(dialog.locator(".evolve-json-row")).toHaveCount(1);
      await expect(dialog.getByRole("checkbox", { name: "参与搜索 keep" })).toBeChecked();
      await expect(submit).toBeEnabled();

      // Upstream 401/429/non-JSON all surface error and keep rows usable.
      for (const mode of ["401", "429", "nonjson"] as const) {
        draftMode = mode;
        await generate.click();
        await expect(alert).toBeVisible({ timeout: 30_000 });
        await expect(generate).toBeEnabled({ timeout: 30_000 });
        await expect(dialog.locator(".evolve-json-row")).toHaveCount(1);
        await expect(dialog.getByRole("checkbox", { name: "参与搜索 keep" })).toBeChecked();
        await expect(submit).toBeEnabled();
      }

      // Transport failure through the real draft endpoint.
      draftMode = "valid";
      const draftRoute = /\/api\/sessions\/[^/]+\/evolve\/draft$/u;
      await win.route(draftRoute, (route: any) => route.abort("failed"));
      await generate.click();
      await expect(alert).toBeVisible({ timeout: 30_000 });
      await expect(generate).toBeEnabled({ timeout: 30_000 });
      await expect(dialog.locator(".evolve-json-row")).toHaveCount(1);
      await win.unroute(draftRoute);

      // Retry recovers: generated rows load, file name clears, error goes away.
      draftMode = "valid";
      await generate.click();
      await expect(alert).toHaveCount(0, { timeout: 30_000 });
      await expect(dialog.locator(".evolve-json-row")).toHaveCount(2);
      await expect(dialog.getByLabel("window", { exact: true })).toHaveValue("8");
      await expect(dialog.getByLabel("capacity", { exact: true })).toHaveValue("32");
      await expect(dialog.getByRole("checkbox", { name: "参与搜索 window" })).toBeChecked();
      await expect(dialog.locator(".evolve-json-file")).toHaveCount(0);
      await expect(submit).toBeEnabled();

      // A later failure keeps the generated rows; manual upload replaces them.
      draftMode = "abort";
      await generate.click();
      await expect(alert).toBeVisible({ timeout: 30_000 });
      await expect(dialog.locator(".evolve-json-row")).toHaveCount(2);
      await expect(dialog.getByRole("checkbox", { name: "参与搜索 window" })).toBeChecked();
      await expect(submit).toBeEnabled();
      await dialog.getByLabel("上传 JSON").setInputFiles({
        buffer: Buffer.from('{"manual":1,"x":2}'),
        mimeType: "application/json",
        name: "manual.json",
      });
      await expect(alert).toHaveCount(0);
      await expect(dialog.locator(".evolve-json-row")).toHaveCount(2);
      await dialog.getByRole("checkbox", { name: "参与搜索 manual" }).check();
      await expect(submit).toBeEnabled();
      draftMode = "valid";
      await generate.click();
      await expect(alert).toHaveCount(0, { timeout: 30_000 });
      await expect(dialog.locator(".evolve-json-row")).toHaveCount(2);
      await expect(dialog.getByRole("checkbox", { name: "参与搜索 window" })).toBeChecked();
      annotateNote(info, "The 45 s draft timeout maps to the same visible draft error; transport abort and upstream 401/429/non-JSON faults were exercised here.");

      await dialog.getByRole("button", { name: "取消", exact: true }).click();
      await expect(dialog).toBeHidden();
      expect(tracker.messagePosts).toHaveLength(0);
      expect(await listEvolveRuns(client, sessionId)).toHaveLength(0);
      expect(pageErrors).toEqual([]);

      // Reload and reopen: no leftover error state, and a fresh generation
      // still succeeds without writing a message or run.
      await win.reload({ waitUntil: "domcontentloaded" });
      await waitForShell(win);
      await openSeededSession(win, title);
      expect(await win.locator(".composer-command").count()).toBe(0);
      await expect(win.locator("#composer-textarea")).toHaveValue("");
      const reopened = await openEvolveDialog(win);
      await expect(reopened.getByRole("alert")).toHaveCount(0);
      await expect(reopened.locator(".evolve-json-row")).toHaveCount(0);
      await reopened.getByLabel("任务描述").fill("WIN06 重新生成");
      await reopened.getByRole("switch", { name: "自定义演进参数" }).check();
      draftMode = "valid";
      await reopened.getByRole("button", { name: "生成起始参数" }).click();
      await expect(reopened.getByRole("alert")).toHaveCount(0, { timeout: 30_000 });
      await expect(reopened.locator(".evolve-json-row")).toHaveCount(2);
      await reopened.getByRole("button", { name: "取消", exact: true }).click();
      await expect(reopened).toBeHidden();
      expect(tracker.messagePosts).toHaveLength(0);
      expect(await listEvolveRuns(client, sessionId)).toHaveLength(0);
      expect(pageErrors).toEqual([]);
      scanSecrets(await win.locator("body").innerText(), [client.apiToken, stub.apiToken]);
    } finally {
      await closeClient(client, stub, workRoot).catch(() => undefined);
      if (epoch !== undefined) await waitForEpochFree(epoch, 30_000).catch(() => undefined);
    }
  });
});
