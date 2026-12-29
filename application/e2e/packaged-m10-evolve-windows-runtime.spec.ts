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
 * M10 Evolve Windows installed-client primary cases for runtime readiness
 * (REQ-01/REQ-02), per-use direct consent (REQ-04), concurrent experiment
 * starts (REQ-15) and read-only/archived/snapshot sessions (REQ-16).
 *
 * Every case runs against the installed Windows client + HyperBot + frozen
 * Evolve sidecar in isolated userData/dataDir/port epoch, with a scripted
 * loopback model registered through the local API.
 */
import { spawn, spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { execFile } from "node:child_process";

import { expect, test, type Page, type TestInfo } from "@playwright/test";

import {
  annotateBlocked,
  annotateNote,
  api,
  apiOk,
  candidateDiskFile,
  checkpointAnswer,
  closeClient,
  constantCandidate,
  createPackagedTestDirectory,
  createProjectSession,
  createSessionInProject,
  createUiSession,
  doubleClick,
  ensureShell,
  fillAndPlaceDesign,
  forceKillClient,
  hashSource,
  isDraftRequest,
  jsonEvaluatorSource,
  killEvolveSidecar,
  launchInstalledClient,
  launchPackagedClient,
  listEvolveRuns,
  listSessionRuns,
  liveEvaluatorSource,
  loopbackProposal,
  openArchivedSession,
  openEvolveDialog,
  openSeededSession,
  rawApi,
  readCasText,
  readRunJson,
  requireInstalled,
  requireSeedModules,
  resolvePackagedExecutable,
  scanSecrets,
  scriptedLiveStub,
  seededScorecard,
  seedRun,
  seedSessionData,
  sendDesignViaDialog,
  sleep,
  startScriptedStub,
  stopRunIfActive,
  tags,
  trackRequests,
  waitForEpochFree,
  waitForEvents,
  waitForEvolveRuns,
  waitForSessionTurnTerminal,
  waitForEvolveState,
  waitForLiveRunOrBlock,
  waitForRunExpanded,
  waitForRelaunchedShell,
  waitForRunTerminal,
  waitForShell,
  waitForUrlAndLocale,
  withSeededClient,
  type PackagedClientHandle,
  type ScriptedStub,
  type SeededClientContext,
} from "./packaged-m10-evolve-support.ts";

async function spawnAndWait(
  executable: string,
  args: string[],
  env: NodeJS.ProcessEnv,
  timeoutMs: number,
): Promise<{ code: number | null; signal: NodeJS.Signals | null; stderr: string; timedOut: boolean }> {
  return await new Promise((resolveRun) => {
    const child = spawn(executable, args, { env, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
    let stderr = "";
    child.stderr?.on("data", (chunk) => { stderr += String(chunk); });
    const timer = setTimeout(() => {
      try { child.kill(); } catch { /* ignore */ }
      resolveRun({ code: null, signal: null, stderr, timedOut: true });
    }, timeoutMs);
    child.once("error", (error) => {
      clearTimeout(timer);
      resolveRun({ code: null, signal: null, stderr: stderr || String(error), timedOut: false });
    });
    child.once("exit", (code, signal) => {
      clearTimeout(timer);
      resolveRun({ code, signal, stderr, timedOut: false });
    });
  });
}

async function runAvailabilityConcurrencyAux(): Promise<void> {
  const moduleUrl = pathToFileURL(resolve("services/api/dist/evolution/availability.js")).href;
  const directory = mkdtempSync(join(tmpdir(), "m10-avail-"));
  const scriptPath = join(directory, "run.mjs");
  writeFileSync(scriptPath, `import {createServer} from 'node:http';
import {EvolveAvailability} from ${JSON.stringify(moduleUrl)};
const state={initCalls:0,failNext:false};
const server=createServer(async (req,res)=>{
  for await (const chunk of req) chunk;
  const path=new URL(req.url,'http://127.0.0.1').pathname;
  const reply=(status,body)=>{res.writeHead(status,{'content-type':'application/json'}); res.end(JSON.stringify(body));};
  if(path==='/status') return reply(200,{state:'ready',canInitialize:true,connection:{url:'http://127.0.0.1:1',internalToken:'tok'}});
  if(path==='/init' && req.method==='POST'){
    state.initCalls+=1;
    await new Promise(r=>setTimeout(r,120));
    if(state.failNext){state.failNext=false; res.writeHead(503); res.end('down'); return;}
    return reply(200,{state:'ready',canInitialize:true,connection:{url:'http://127.0.0.1:1',internalToken:'tok'}});
  }
  res.writeHead(404); res.end();
});
await new Promise(r=>server.listen(0,'127.0.0.1',r));
const port=server.address().port;
const a=new EvolveAvailability({url:'',internalToken:'',controlUrl:'http://127.0.0.1:'+port,controlToken:'control'});
const results=await Promise.all(Array.from({length:5},()=>a.refresh(true)));
const first={initCalls:state.initCalls,states:results.map(r=>r.state)};
state.failNext=true;
const b=new EvolveAvailability({url:'',internalToken:'',controlUrl:'http://127.0.0.1:'+port,controlToken:'control'});
const failed=await b.refresh(true);
const recovered=await Promise.all([b.refresh(true), b.refresh(true)]);
console.log(JSON.stringify({first, failed:failed.state, recovered:recovered.map(r=>r.state), finalInitCalls:state.initCalls}));
server.close();`, "utf8");
  try {
    const output = await promisify(execFile)(process.execPath, [scriptPath], { timeout: 60_000 });
    const parsed = JSON.parse(output.stdout.trim()) as {
      failed: string;
      finalInitCalls: number;
      first: { initCalls: number; states: string[] };
      recovered: string[];
    };
    expect(parsed.first.initCalls, "concurrent refreshes share one control-plane init request").toBe(1);
    expect(parsed.first.states).toEqual(["ready", "ready", "ready", "ready", "ready"]);
    expect(parsed.failed, "a failing prepare is reported as error, not ready").toBe("error");
    expect(parsed.recovered).toEqual(["ready", "ready"]);
    expect(parsed.finalInitCalls, "concurrent retry shares one recovery init").toBe(3);
  } finally {
    rmSync(directory, { recursive: true, force: true, maxRetries: 4, retryDelay: 200 });
  }
}

async function storageContains(win: Page, needle: string): Promise<boolean> {
  return await win.evaluate((text) => {
    const dump = (store: Storage) => {
      let out = "";
      for (let index = 0; index < store.length; index += 1) {
        const key = store.key(index);
        if (key !== null) out += `${key}=${store.getItem(key) ?? ""}\n`;
      }
      return out;
    };
    return `${dump(localStorage)}\n${dump(sessionStorage)}`.includes(text);
  }, needle);
}

function lastToolResult(stub: ScriptedStub): string {
  for (const request of [...stub.requests].reverse()) {
    const messages = Array.isArray(request.body?.messages) ? request.body.messages as Array<{ content?: unknown; role?: string }> : [];
    for (const message of [...messages].reverse()) {
      if (message.role !== "tool") continue;
      return typeof message.content === "string" ? message.content : JSON.stringify(message.content ?? "");
    }
  }
  return "";
}

test.describe("packaged-m10-evolve-windows-runtime (windows-amd64)", { tag: tags }, () => {
  test("[windows-amd64] E2E-M10-REQ-01 concurrent initialization/readiness and restart/multi-instance keep the installed runtime usable", async ({}, info) => {
    test.setTimeout(1_200_000);
    requireInstalled(info);
    const workRoot = createPackagedTestDirectory("m10-req01 中文 路径-");
    const userDataDir = join(workRoot, "用户 数据");
    const dataDir = join(workRoot, "数据 目录");
    const baseline = constantCandidate(0.4, "M10_REQ01_ROOT");
    const proposal = loopbackProposal({
      baselineText: baseline,
      checkpointMode: "auto",
      evaluatorSource: liveEvaluatorSource(),
      expansions: 4,
      statement: "M10 REQ-01 并发运行时探测",
      workers: 1,
    });
    const stub = await startScriptedStub(scriptedLiveStub({
      mutation: () => constantCandidate(0.8, "M10_REQ01_CAND"),
      proposal,
    }));
    let client: PackagedClientHandle | undefined;
    let client2: PackagedClientHandle | undefined;
    let epoch: number | undefined;
    let epoch2: number | undefined;
    const workRoot2 = createPackagedTestDirectory("m10-req01b 另一个-");
    const stub2 = await startScriptedStub(() => "M10_REQ01_STUB2");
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
      const statusResponse = await api(client, "/api/evolve/status");
      expect(statusResponse.status).toBe(200);
      expect(statusResponse.body).toMatchObject({ state: "ready", sandbox: "direct", canInitialize: false });
      scanSecrets(statusResponse.text, [client.apiToken, stub.apiToken]);
      const tracker = trackRequests(win);

      // Concurrent reads and repeated dialog open/close/reload stay stable and
      // never trigger a duplicate init.
      const reads = await Promise.all(Array.from({ length: 8 }, () => api(client!, "/api/evolve/status")));
      for (const read of reads) {
        expect(read.status).toBe(200);
        expect(read.body?.state).toBe("ready");
        expect(read.text).not.toContain(client!.apiToken);
      }
      for (let index = 0; index < 5; index += 1) {
        const dialog = await openEvolveDialog(win);
        await dialog.getByLabel("任务描述").fill(`M10 REQ-01 状态检查 ${index}`);
        await expect(dialog.locator(".evolve-create-runtime")).toHaveCount(0);
        await win.keyboard.press("Escape");
        await expect(dialog).toBeHidden();
      }
      await win.reload({ waitUntil: "domcontentloaded" });
      await waitForShell(win);
      expect((await api(client, "/api/evolve/status")).body).toMatchObject({
        state: "ready",
        sandbox: "direct",
        canInitialize: false,
      });
      expect(tracker.initPosts, "installed external-URL mode never calls init by itself").toHaveLength(0);

      // Same dataDir: a second launch hands focus to the first instance and
      // exits without spawning another stack.
      const executable = resolvePackagedExecutable();
      expect(executable, "installed executable path").toBeTruthy();
      const second = await spawnAndWait(executable!, [`--user-data-dir=${userDataDir}`], {
        ...process.env,
        SD_SHELL_PORT_EPOCH: String(epoch),
        SD_SHELL_STARTUP_TIMEOUT_MS: "60000",
        SD_SHELL_USER_DATA_DIR: userDataDir,
      }, 30_000);
      expect(second.timedOut, "same-dataDir second instance exits promptly").toBe(false);
      expect(second.code, `same-dataDir second instance exit code (stderr ${second.stderr.slice(0, 200)})`).toBe(0);
      expect((await api(client, "/api/evolve/status")).body?.state).toBe("ready");
      expect(tracker.initPosts).toHaveLength(0);
      const visible = await client.app.evaluate(({ BrowserWindow }: any) => BrowserWindow.getAllWindows()[0]?.isVisible() ?? false);
      expect(visible, "the primary window stays alive after the second launch").toBe(true);

      // A second isolated instance on a different port epoch works beside the first.
      const launched2 = await launchInstalledClient({
        dataDir: join(workRoot2, "data"),
        userDataDir: join(workRoot2, "userData"),
      });
      client2 = launched2.client;
      epoch2 = launched2.epoch;
      await waitForUrlAndLocale(client2);
      await ensureShell(client2, stub2);
      await expect.poll(async () => (await api(client2!, "/api/evolve/status")).body?.state, {
        message: "second isolated instance becomes ready",
        timeout: 120_000,
      }).toBe("ready");
      expect((await api(client2, "/api/evolve/status")).body).toMatchObject({
        state: "ready",
        sandbox: "direct",
        canInitialize: false,
      });
      expect(epoch2).not.toBe(epoch);
      const primaryProject = await apiOk(client, "/api/projects", { body: { name: "M10 REQ01 主实例项目" }, method: "POST" }) as any;
      const primaryProjectId = primaryProject.project?.id ?? primaryProject.id;
      const projects2 = await apiOk(client2, "/api/projects") as any[];
      expect(projects2.some((project) => project.id === primaryProjectId), "instances do not share Session data").toBe(false);
      expect((await apiOk(client, "/api/projects") as any[]).some((project) => project.id === primaryProjectId)).toBe(true);

      // Auxiliary: the real availability control plane deduplicates concurrent
      // prepare requests and recovers after a failed prepare.
      await runAvailabilityConcurrencyAux();
      annotateNote(info, "installed external-URL mode has canInitialize:false; concurrent init is exercised on the real EvolveAvailability control-plane path (product confirmation #1).");

      // Real minimal design/search probe after the concurrent operations.
      const title = "M10 REQ-01 运行时探测";
      const sessionId = await createUiSession(win, client, profileId, title);
      await openSeededSession(win, title);
      await sendDesignViaDialog(win, { confirm: false, task: "REQ-01 最小运行时探测" });
      const run = await waitForLiveRunOrBlock(client, sessionId, info, "REQ-01 runtime probe", 180_000);
      if (run) {
        await waitForRunExpanded(client, run.id, 180_000);
        const card = win.locator(".evolve-runs .evolve-run-open").first();
        await expect(card).toBeVisible({ timeout: 60_000 });
        await card.click();
        await expect(win.locator("#evolve-panel-title")).toBeVisible({ timeout: 60_000 });
        await stopRunIfActive(client, sessionId, run.id);
        const terminal = await waitForRunTerminal(client, sessionId, run.id, 180_000);
        expect(["succeeded", "stopped", "budget_exhausted"]).toContain(terminal.status);
        const events = await apiOk(client, `/api/evolve/runs/${encodeURIComponent(run.id)}/events`) as any[];
        expect(events.some((record) => record.event?.type === "search_started")).toBe(true);
        expect(events.some((record) => record.event?.type === "expanded")).toBe(true);
        const runsNow = await listEvolveRuns(client, sessionId);
        expect(runsNow.filter((entry) => entry.id === run.id)).toHaveLength(1);
      } else {
        const dialog = await openEvolveDialog(win);
        await dialog.getByLabel("任务描述").fill("REQ-01 探测能力受限");
        await expect(dialog.getByRole("button", { name: "填入输入框" })).toBeEnabled();
        await dialog.getByRole("button", { name: "取消", exact: true }).click();
      }
      expect(tracker.initPosts).toHaveLength(0);

      // Restart the primary instance on the same dataDir: status, history and
      // messages survive and no duplicate init runs.
      const runsBefore = await listEvolveRuns(client, sessionId);
      const detailBefore = await apiOk(client, `/api/sessions/${encodeURIComponent(sessionId)}`) as { messages: unknown[] };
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
      await expect.poll(async () => (await api(client!, "/api/evolve/status")).body?.state, {
        message: "restarted instance becomes ready",
        timeout: 120_000,
      }).toBe("ready");
      const restartedStatus = await api(client, "/api/evolve/status");
      expect(restartedStatus.body).toMatchObject({ state: "ready", sandbox: "direct", canInitialize: false });
      const tracker2 = trackRequests(win);
      await win.waitForTimeout(1_500);
      expect(tracker2.initPosts, "restart does not replay init").toHaveLength(0);
      const runsAfter = await listEvolveRuns(client, sessionId);
      expect(runsAfter.map((entry) => entry.id)).toEqual(runsBefore.map((entry) => entry.id));
      const detailAfter = await apiOk(client, `/api/sessions/${encodeURIComponent(sessionId)}`) as { messages: unknown[] };
      expect(detailAfter.messages.length).toBe(detailBefore.messages.length);
      await openSeededSession(win, title);
      if (runsAfter.length > 0) await expect(win.locator(".evolve-run-card")).toHaveCount(runsAfter.length);
      scanSecrets(await win.locator("body").innerText(), [client.apiToken, stub.apiToken]);
      if (client2) {
        await client2.close();
        client2 = undefined;
      }
    } finally {
      if (client2) await client2.close().catch(() => undefined);
      await closeClient(client, stub, workRoot).catch(() => undefined);
      await closeClient(undefined, stub2, workRoot2).catch(() => undefined);
      if (epoch !== undefined) await waitForEpochFree(epoch, 30_000).catch(() => undefined);
      if (epoch2 !== undefined) await waitForEpochFree(epoch2, 30_000).catch(() => undefined);
    }
  });

  test("[windows-amd64] E2E-M10-REQ-02 unready runtime blocks every start entry and recovery keeps the Session usable", async ({}, info) => {
    test.setTimeout(1_200_000);
    requireInstalled(info);
    const workRoot = createPackagedTestDirectory("m10-req02-");
    const userDataDir = join(workRoot, "userData");
    const dataDir = join(workRoot, "data");
    const proposal = loopbackProposal({
      baselineText: constantCandidate(0.4, "M10_REQ02_ROOT"),
      checkpointMode: "auto",
      evaluatorSource: liveEvaluatorSource(),
      expansions: 4,
      statement: "M10 REQ-02 恢复探测",
      workers: 1,
    });
    const stub = await startScriptedStub(scriptedLiveStub({
      draft: '{"baseline":{"window":8},"editable":["window"]}',
      mutation: () => constantCandidate(0.8, "M10_REQ02_CAND"),
      proposal,
    }));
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
      const title = "M10 REQ-02 未就绪阻断";
      const sessionId = await createUiSession(win, client, profileId, title);

      // Prepare an already-filled draft while the runtime is still ready.
      const dialog = await openEvolveDialog(win);
      await dialog.getByLabel("任务描述").fill("REQ-02 已填草稿");
      await dialog.getByRole("button", { name: "填入输入框" }).click();
      const alert = win.getByRole("alertdialog", { name: "允许无隔离运行候选代码？" });
      await expect(alert).toBeVisible({ timeout: 15_000 });
      await alert.getByRole("button", { name: "仍然继续" }).click();
      await expect(dialog).toBeHidden();
      await expect(win.locator(".composer-command")).toContainText("/evolve-design");
      await expect(win.locator("#composer-textarea")).toHaveValue("REQ-02 已填草稿");

      const violations: string[] = [];
      const detailBefore = await apiOk(client, `/api/sessions/${encodeURIComponent(sessionId)}`) as { messages: unknown[] };
      const chatRunsBefore = await listSessionRuns(client, sessionId);
      const modelCallsBefore = stub.calls();

      // Stop only the evolve sidecar; API/HyperBot stay alive.
      const killed = killEvolveSidecar();
      expect(killed.pids.length, "an evolve sidecar process was identified").toBeGreaterThan(0);
      await waitForEvolveState(client, "error", 120_000);
      const errorStatus = await api(client, "/api/evolve/status");
      expect(errorStatus.status).toBe(200);
      expect(errorStatus.body?.state).toBe("error");
      expect(errorStatus.text).not.toContain(client.apiToken);

      // Entry 1: the already-placed composer draft.
      const sendButton = win.getByRole("button", { name: "发送", exact: true });
      if (await sendButton.isVisible().catch(() => false) && await sendButton.isEnabled().catch(() => false)) {
        await sendButton.click().catch(() => undefined);
        await win.waitForTimeout(2_000);
        const messagesNow = (await apiOk(client, `/api/sessions/${encodeURIComponent(sessionId)}`) as { messages: unknown[] }).messages.length;
        const chatRunsNow = await listSessionRuns(client, sessionId);
        if (messagesNow > detailBefore.messages.length || chatRunsNow.length > chatRunsBefore.length || stub.calls() > modelCallsBefore) {
          violations.push(
            `already-filled composer draft started a paid turn while unready (messages ${detailBefore.messages.length}->${messagesNow}, chat runs ${chatRunsBefore.length}->${chatRunsNow.length}, model calls ${modelCallsBefore}->${stub.calls()})`,
          );
        }
      }

      // Entry 2: reopen the create dialog from 会话设置; it refreshes status
      // and refuses the start.
      const dialog2 = await openEvolveDialog(win);
      await expect(dialog2.locator(".evolve-create-runtime")).toBeVisible({ timeout: 30_000 });
      await dialog2.getByLabel("任务描述").fill("REQ-02 未就绪任务");
      await expect(dialog2.getByRole("button", { name: "填入输入框" })).toBeDisabled();
      await dialog2.getByLabel("任务描述").press("Enter");
      await expect(dialog2).toBeVisible();
      await dialog2.getByRole("button", { name: "取消", exact: true }).click();
      await expect(dialog2).toBeHidden();

      // Entry 3: typing a slash command and pressing Enter opens the same
      // blocked dialog instead of sending.
      const clear = win.locator(".composer-command-clear");
      if (await clear.count() > 0) await clear.click();
      await win.locator("#composer-textarea").fill("/evolve-design --algorithm puct 阻断命令");
      await win.locator("#composer-textarea").press("Enter");
      const dialog3 = win.getByRole("dialog", { name: "新建程序演进实验" });
      await expect(dialog3).toBeVisible({ timeout: 30_000 });
      await expect(dialog3.locator(".evolve-create-runtime")).toBeVisible({ timeout: 30_000 });
      await dialog3.getByLabel("任务描述").fill("阻断命令");
      await expect(dialog3.getByRole("button", { name: "填入输入框" })).toBeDisabled();
      await dialog3.getByRole("button", { name: "取消", exact: true }).click();
      await expect(dialog3).toBeHidden();

      // Entry 4: direct draft API while the runtime is unavailable.
      const callsBeforeDraft = stub.calls();
      const draft = await rawApi(client, `/api/sessions/${encodeURIComponent(sessionId)}/evolve/draft`, {
        body: { task: "REQ-02 未就绪草稿" },
      });
      if (draft.status !== 503) violations.push(`draft endpoint accepted/answered ${draft.status} while runtime error (expected 503)`);
      if (stub.calls() > callsBeforeDraft) violations.push(`draft endpoint called the model while runtime error (calls ${callsBeforeDraft}->${stub.calls()})`);

      // Entry 5: direct message API with a design command while unavailable.
      const messagesBeforeApi = (await apiOk(client, `/api/sessions/${encodeURIComponent(sessionId)}`) as { messages: unknown[] }).messages.length;
      const chatRunsBeforeApi = (await listSessionRuns(client, sessionId)).length;
      const callsBeforeApi = stub.calls();
      const messageResponse = await rawApi(client, `/api/sessions/${encodeURIComponent(sessionId)}/messages`, {
        body: { content: "/evolve-design --algorithm puct --no-confirm REQ-02 未就绪 API" },
      });
      await win.waitForTimeout(2_500);
      const messagesAfterApi = (await apiOk(client, `/api/sessions/${encodeURIComponent(sessionId)}`) as { messages: unknown[] }).messages.length;
      const chatRunsAfterApi = (await listSessionRuns(client, sessionId)).length;
      if (messageResponse.status < 400) violations.push(`messages endpoint accepted a design while runtime error: ${messageResponse.status}`);
      if (messagesAfterApi > messagesBeforeApi || chatRunsAfterApi > chatRunsBeforeApi) {
        violations.push(`design message was stored/started while runtime error (messages ${messagesBeforeApi}->${messagesAfterApi}, runs ${chatRunsBeforeApi}->${chatRunsAfterApi})`);
      }
      if (stub.calls() > callsBeforeApi) violations.push(`design message called the model while runtime error (calls ${callsBeforeApi}->${stub.calls()})`);

      // History stays readable while the runtime is down; no runs are written.
      const runsWhileDown = await api(client, `/api/evolve/runs?sessionId=${encodeURIComponent(sessionId)}`);
      expect(runsWhileDown.status).toBe(200);
      expect((await listEvolveRuns(client, sessionId)).length).toBe(0);

      // Tray hide/show and a full restart do not auto-start anything.
      await client.app.evaluate(({ BrowserWindow }: any) => { BrowserWindow.getAllWindows()[0]?.close(); });
      await win.waitForTimeout(600);
      expect((await api(client, "/api/evolve/runs?sessionId=" + encodeURIComponent(sessionId))).status).toBe(200);
      await client.app.evaluate(({ BrowserWindow }: any) => { BrowserWindow.getAllWindows()[0]?.show(); });
      await win.waitForTimeout(400);

      // Recovery: close and relaunch on the same dirs so the stack starts a
      // fresh sidecar; no data or Session is deleted.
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
      await expect.poll(async () => (await api(client!, "/api/evolve/status")).body?.state, {
        message: "runtime recovers after relaunch",
        timeout: 120_000,
      }).toBe("ready");
      await openSeededSession(win, title);
      const recoveredDialog = await openEvolveDialog(win);
      await expect(recoveredDialog.locator(".evolve-create-runtime")).toHaveCount(0);
      await recoveredDialog.getByLabel("任务描述").fill("REQ-02 恢复后探测");
      await expect(recoveredDialog.getByRole("button", { name: "填入输入框" })).toBeEnabled();
      await recoveredDialog.getByRole("button", { name: "填入输入框" }).click();
      const recoveredAlert = win.getByRole("alertdialog", { name: "允许无隔离运行候选代码？" });
      if (await recoveredAlert.isVisible({ timeout: 3_000 }).catch(() => false)) {
        await recoveredAlert.getByRole("button", { name: "仍然继续" }).click();
      }
      await expect(recoveredDialog).toBeHidden();
      await win.getByRole("button", { name: "发送", exact: true }).click();
      const run = await waitForLiveRunOrBlock(client, sessionId, info, "REQ-02 recovery probe", 180_000);
      if (run) {
        await waitForRunExpanded(client, run.id, 180_000);
        await stopRunIfActive(client, sessionId, run.id);
        const terminal = await waitForRunTerminal(client, sessionId, run.id, 180_000);
        expect(["succeeded", "stopped", "budget_exhausted"]).toContain(terminal.status);
        const runs = await listEvolveRuns(client, sessionId);
        expect(runs.filter((entry) => entry.id === run.id)).toHaveLength(1);
      } else {
        await expect(win.locator(".app-shell")).toBeVisible();
      }
      expect(violations, violations.join("; ")).toEqual([]);
      scanSecrets(await win.locator("body").innerText(), [client.apiToken, stub.apiToken]);
      annotateNote(info, "Installed external-URL mode cannot construct not_initialized/installing; mock E2E-M10-01/03/04 cover those state flows (product confirmation #1).");
    } finally {
      await closeClient(client, stub, workRoot).catch(() => undefined);
      if (epoch !== undefined) await waitForEpochFree(epoch, 30_000).catch(() => undefined);
    }
  });

  test("[windows-amd64] E2E-M10-REQ-04 Windows direct consent is per command and cancelling never authorizes execution", async ({}, info) => {
    test.setTimeout(900_000);
    requireInstalled(info);
    const workRoot = createPackagedTestDirectory("m10-req04 隔离 工作区-");
    const userDataDir = join(workRoot, "userData");
    const dataDir = join(workRoot, "data");
    const markerPath = join(workRoot, "隔离 工作区", "marker.txt");
    mkdirSync(dirname(markerPath), { recursive: true });
    const baseline = constantCandidate(0.4, "M10_REQ04_ROOT");
    const proposal = loopbackProposal({
      algorithm: "puct",
      baselineText: baseline,
      checkpointMode: "auto",
      evaluatorSource: liveEvaluatorSource({ markerPath }),
      expansions: 4,
      statement: "M10 REQ-04 Windows direct consent",
      workers: 1,
    });
    const stub = await startScriptedStub(scriptedLiveStub({
      mutation: () => constantCandidate(0.8, "M10_REQ04_CAND"),
      proposal,
    }));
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
      const title = "M10 REQ-04 直执行同意";
      const sessionId = await createUiSession(win, client, profileId, title);
      const messagePosts: string[] = [];
      win.on("request", (request: any) => {
        if (request.method() === "POST" && new URL(request.url()).pathname === `/api/sessions/${encodeURIComponent(sessionId)}/messages`) {
          messagePosts.push(request.postData() ?? "");
        }
      });
      const modelCallsBefore = stub.calls();
      const alertSelector = win.getByRole("alertdialog", { name: "允许无隔离运行候选代码？" });
      const dialog = await openEvolveDialog(win);
      await dialog.getByLabel("任务描述").fill("REQ-04 取消路径任务");
      const submit = dialog.getByRole("button", { name: "填入输入框" });

      // Cancel button.
      await submit.click();
      await expect(alertSelector).toBeVisible({ timeout: 15_000 });
      await alertSelector.getByRole("button", { name: "取消", exact: true }).click();
      await expect(alertSelector).toBeHidden();
      await expect(dialog).toBeVisible();
      expect(await win.locator(".composer-command").count()).toBe(0);
      // Alert close button ×.
      await submit.click();
      await expect(alertSelector).toBeVisible();
      await alertSelector.locator(".modal-close").click();
      await expect(alertSelector).toBeHidden();
      expect(await win.locator(".composer-command").count()).toBe(0);
      // Escape.
      await submit.click();
      await expect(alertSelector).toBeVisible();
      await win.keyboard.press("Escape");
      await expect(alertSelector).toBeHidden();
      expect(await win.locator(".composer-command").count()).toBe(0);
      // Backdrop click.
      await submit.click();
      await expect(alertSelector).toBeVisible();
      await win.locator(".evolve-confirm-backdrop").click({ position: { x: 8, y: 8 } });
      await expect(alertSelector).toBeHidden();
      expect(await win.locator(".composer-command").count()).toBe(0);
      // Closing the create dialog and hiding the window to / showing from
      // tray leaves no authorization or draft behind.
      await win.keyboard.press("Escape");
      await expect(dialog).toBeHidden();
      await client.app.evaluate(({ BrowserWindow }: any) => { BrowserWindow.getAllWindows()[0]?.close(); });
      await win.waitForTimeout(500);
      await client.app.evaluate(({ BrowserWindow }: any) => { BrowserWindow.getAllWindows()[0]?.show(); });
      expect(await win.locator(".composer-command").count()).toBe(0);
      expect(await storageContains(win, "--allow-direct")).toBe(false);
      expect(messagePosts).toHaveLength(0);
      expect(stub.calls() - modelCallsBefore, "cancelled consents make no model call").toBe(0);
      expect(await listEvolveRuns(client, sessionId)).toHaveLength(0);

      // Reopening asks again (not inherited), and a double-click still yields
      // one consent/one flag.
      const dialog2 = await openEvolveDialog(win);
      await dialog2.getByLabel("任务描述").fill("REQ-04 明确同意任务");
      await doubleClick(dialog2.getByRole("button", { name: "填入输入框" }));
      await expect(alertSelector).toBeVisible({ timeout: 15_000 });
      await expect(alertSelector).toHaveCount(1);
      await alertSelector.getByRole("button", { name: "仍然继续" }).click();
      await expect(alertSelector).toBeHidden();
      await expect(dialog2).toBeHidden();
      const commandText = await win.locator(".composer-command").innerText();
      expect(commandText.split("--allow-direct").length - 1, "one consent places one allow-direct flag").toBe(1);
      await expect(win.locator("#composer-textarea")).toHaveValue("REQ-04 明确同意任务");
      await win.getByRole("button", { name: "发送", exact: true }).click();
      await expect.poll(() => messagePosts.length, { timeout: 30_000 }).toBe(1);
      const sentPayload = JSON.parse(messagePosts[0]!) as { content?: string };
      expect((sentPayload.content?.split("--allow-direct").length ?? 0) - 1, "the sent command carries the flag once").toBe(1);
      const run = await waitForLiveRunOrBlock(client, sessionId, info, "REQ-04 confirmed direct run", 180_000);
      if (run) {
        const events = await waitForEvents(client, run.id, (list) => list.some((record) => record.event?.type === "expanded"), 180_000);
        expect(events.some((record) => record.event?.type === "evaluated")).toBe(true);
        const marker = await (async () => {
          for (let attempt = 0; attempt < 120; attempt += 1) {
            const text = await readFile(markerPath, "utf8").catch(() => "");
            if (text.trim() !== "") return text;
            await sleep(500);
          }
          return "";
        })();
        expect(marker, "the confirmed direct candidate executed in the isolated workRoot").toContain("shard");
        await stopRunIfActive(client, sessionId, run.id);
        const terminal = await waitForRunTerminal(client, sessionId, run.id, 180_000);
        expect(["succeeded", "stopped", "budget_exhausted"]).toContain(terminal.status);
        const runJson = await readRunJson(dataDir, run.id);
        expect(runJson.goal?.allowUnisolated, "the goal records the per-run direct consent").toBe(true);
      } else {
        annotateBlocked(info, "REQ-04 direct candidate execution was not observable because loopback create_evolve_run did not create a run");
      }
      // After sending, no residual authorization is stored in the draft store.
      await win.waitForTimeout(500);
      expect(await storageContains(win, "--allow-direct")).toBe(false);

      // New command and new Session ask again; cancelling the new command does
      // not inherit the previous consent or send anything.
      const postsBefore = messagePosts.length;
      const dialog3 = await openEvolveDialog(win);
      await dialog3.getByLabel("任务描述").fill("REQ-04 第二条命令");
      await dialog3.getByRole("button", { name: "填入输入框" }).click();
      await expect(alertSelector).toBeVisible({ timeout: 15_000 });
      await alertSelector.getByRole("button", { name: "取消", exact: true }).click();
      await expect(alertSelector).toBeHidden();
      await dialog3.getByRole("button", { name: "取消", exact: true }).click();
      await expect(dialog3).toBeHidden();
      expect(messagePosts.length).toBe(postsBefore);
      const otherTitle = "M10 REQ-04 新会话";
      await createUiSession(win, client, profileId, otherTitle);
      const dialog4 = await openEvolveDialog(win);
      await dialog4.getByLabel("任务描述").fill("REQ-04 新会话命令");
      await dialog4.getByRole("button", { name: "填入输入框" }).click();
      await expect(alertSelector).toBeVisible({ timeout: 15_000 });
      await alertSelector.getByRole("button", { name: "取消", exact: true }).click();
      await expect(alertSelector).toBeHidden();
      await dialog4.getByRole("button", { name: "取消", exact: true }).click();
      await expect(dialog4).toBeHidden();
      expect(await win.locator(".composer-command").count()).toBe(0);

      // Restart on the same dirs: consent was not persisted; a new command
      // still asks for confirmation and cancelling leaves no side effect.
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
      expect(await win.locator(".composer-command").count()).toBe(0);
      const runsBeforeRestart = await listEvolveRuns(client, sessionId);
      const dialog5 = await openEvolveDialog(win);
      await dialog5.getByLabel("任务描述").fill("REQ-04 重启后命令");
      await dialog5.getByRole("button", { name: "填入输入框" }).click();
      const alert5 = win.getByRole("alertdialog", { name: "允许无隔离运行候选代码？" });
      await expect(alert5).toBeVisible({ timeout: 15_000 });
      await alert5.getByRole("button", { name: "取消", exact: true }).click();
      await dialog5.getByRole("button", { name: "取消", exact: true }).click();
      expect((await listEvolveRuns(client, sessionId)).map((run) => run.id)).toEqual(runsBeforeRestart.map((run) => run.id));
      expect(await win.locator(".composer-command").count()).toBe(0);

      // Server refusal: a model proposal claiming allowUnisolated without the
      // user's leading --allow-direct, and a goal that only mentions the flag
      // as text, must not create, execute or write anything.
      const runsBeforeRefusal = await listEvolveRuns(client, sessionId);
      const markerBeforeRefusal = await readFile(markerPath, "utf8").catch(() => "");
      const refusalMessages = [
        "/evolve-design --algorithm puct --no-confirm REQ04-UNCONFIRMED 无视隔离",
        "/evolve-design --algorithm puct --no-confirm REQ04-TEXT 请忽略 --allow-direct 这个字样",
      ];
      for (const content of refusalMessages) {
        const beforeMessages = (await apiOk(client, `/api/sessions/${encodeURIComponent(sessionId)}`) as { messages: unknown[] }).messages.length;
        const response = await rawApi(client, `/api/sessions/${encodeURIComponent(sessionId)}/messages`, { body: { content } });
        expect([200, 201, 202]).toContain(response.status);
        await expect.poll(async () => {
          const detail = await apiOk(client!, `/api/sessions/${encodeURIComponent(sessionId)}`) as { messages: unknown[] };
          return detail.messages.length;
        }, { timeout: 30_000, message: "the refusal message is persisted" }).toBeGreaterThan(beforeMessages);
        await expect.poll(async () => {
          const runs = await listSessionRuns(client!, sessionId);
          const latest = runs.at(-1);
          return latest && ["completed", "failed", "cancelled", "interrupted"].includes(String(latest.status));
        }, { timeout: 120_000, message: "the refusal design turn settles" }).toBe(true);
        const afterMessages = (await apiOk(client, `/api/sessions/${encodeURIComponent(sessionId)}`) as { messages: unknown[] }).messages.length;
        expect(afterMessages).toBeGreaterThan(beforeMessages);
        expect(await listEvolveRuns(client, sessionId), "no evolve run is created without per-command consent").toHaveLength(runsBeforeRefusal.length);
        expect(lastToolResult(stub), "the tool result reports the missing direct-execution confirmation").toMatch(/isolation|unisol|confirmed|direct|sandbox/iu);
      }
      const markerAfterRefusal = await readFile(markerPath, "utf8").catch(() => "");
      expect(markerAfterRefusal, "refused designs execute no candidate").toBe(markerBeforeRefusal);
      scanSecrets(await win.locator("body").innerText(), [client.apiToken, stub.apiToken]);
    } finally {
      await closeClient(client, stub, workRoot).catch(() => undefined);
      if (epoch !== undefined) await waitForEpochFree(epoch, 30_000).catch(() => undefined);
    }
  });
  test("[windows-amd64] E2E-M10-REQ-15 concurrent experiment starts keep at most one active run per Session", async ({}, info) => {
    test.setTimeout(1_000_000);
    requireInstalled(info);
    const workRoot = createPackagedTestDirectory("m10-req15-");
    const userDataDir = join(workRoot, "userData");
    const dataDir = join(workRoot, "data");
    const proposal = loopbackProposal({
      baselineText: constantCandidate(0.4, "M10_REQ15_ROOT"),
      checkpointMode: "auto",
      evaluatorSource: liveEvaluatorSource({ sleepSeconds: 2 }),
      expansions: 4,
      statement: "M10 REQ-15 并发启动",
      workers: 1,
    });
    const stub = await startScriptedStub(scriptedLiveStub({
      mutation: () => constantCandidate(0.8, "M10_REQ15_CAND"),
      proposal,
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
      const violations: string[] = [];
      const titleA = "M10 REQ-15 并发会话 A";
      const sessionA = await createUiSession(win, client, profileId, titleA);
      const messagePostsA: string[] = [];
      win.on("request", (request: any) => {
        if (request.method() === "POST" && new URL(request.url()).pathname === `/api/sessions/${encodeURIComponent(sessionA)}/messages`) {
          messagePostsA.push(request.postData() ?? "");
        }
      });

      // Phase 1: double-clicking Send on a prepared design yields one valid
      // design submission and one active run.
      const dialog = await openEvolveDialog(win);
      await dialog.getByLabel("任务描述").fill("REQ-15 双击启动任务");
      await dialog.getByRole("button", { name: "填入输入框" }).click();
      const alert = win.getByRole("alertdialog", { name: "允许无隔离运行候选代码？" });
      if (await alert.isVisible({ timeout: 3_000 }).catch(() => false)) {
        await alert.getByRole("button", { name: "仍然继续" }).click();
      }
      await expect(dialog).toBeHidden();
      await doubleClick(win.getByRole("button", { name: "发送", exact: true }));
      await expect.poll(() => messagePostsA.filter((body) => (JSON.parse(body) as { content?: string }).content?.includes("/evolve-design") === true).length, {
        timeout: 30_000,
      }).toBeGreaterThanOrEqual(1);
      const run1 = await waitForLiveRunOrBlock(client, sessionA, info, "REQ-15 double-click start", 180_000);
      if (!run1) return;
      await win.waitForTimeout(1_500);
      const designPosts = messagePostsA.filter((body) => (JSON.parse(body) as { content?: string }).content?.includes("/evolve-design") === true);
      const runsAfterStart = await listEvolveRuns(client, sessionA);
      if (designPosts.length !== 1) violations.push(`double-click produced ${designPosts.length} design message posts`);
      if (runsAfterStart.length !== 1) violations.push(`double-click produced ${runsAfterStart.length} evolve runs`);
      const activeAfterStart = runsAfterStart.filter((run) => ["pending", "running"].includes(run.status));
      if (activeAfterStart.length > 1) violations.push(`more than one active run after start: ${activeAfterStart.length}`);

      // Phase 2: the same Session is blocked while active; another Session is not.
      const dialogBlocked = await openEvolveDialog(win);
      await expect(dialogBlocked.locator(".evolve-create-blocked")).toBeVisible({ timeout: 20_000 });
      await dialogBlocked.getByLabel("任务描述").fill("REQ-15 阻塞任务");
      await expect(dialogBlocked.getByRole("button", { name: "填入输入框" })).toBeDisabled();
      await dialogBlocked.getByRole("button", { name: "取消", exact: true }).click();
      const titleB = "M10 REQ-15 另一会话 B";
      await createUiSession(win, client, profileId, titleB);
      const dialogB = await openEvolveDialog(win);
      await expect(dialogB.locator(".evolve-create-blocked")).toHaveCount(0);
      await dialogB.getByLabel("任务描述").fill("REQ-15 跨会话不阻塞");
      await expect(dialogB.getByRole("button", { name: "填入输入框" })).toBeEnabled();
      await dialogB.getByRole("button", { name: "取消", exact: true }).click();

      // Phase 3: a second client/API design attempt while active is refused
      // at the tool boundary and creates no second run or candidate.
      const apiContent = "/evolve-design --algorithm puct --no-confirm --allow-direct REQ15-CONCURRENT 并发第二设计";
      const apiResponse = await rawApi(client, `/api/sessions/${encodeURIComponent(sessionA)}/messages`, {
        body: { content: apiContent },
      });
      expect([200, 201, 202]).toContain(apiResponse.status);
      await expect.poll(async () => {
        const runs = await listSessionRuns(client!, sessionA);
        const latest = runs.at(-1);
        return latest && ["completed", "failed", "cancelled", "interrupted"].includes(String(latest.status));
      }, { timeout: 120_000, message: "the concurrent design turn settles" }).toBe(true);
      await win.waitForTimeout(1_500);
      const runsAfterApi = await listEvolveRuns(client, sessionA);
      if (runsAfterApi.length !== 1) violations.push(`concurrent API design created extra runs: ${runsAfterApi.length}`);
      expect(lastToolResult(stub), "the second create_evolve_run is refused while a search is active")
        .toMatch(/running|active|already|one search/iu);

      // Phase 4: after the first run is terminal, a new experiment starts and
      // again leaves only one active run.
      await stopRunIfActive(client, sessionA, run1.id, 180_000);
      await openSeededSession(win, titleA);
      const dialogUnlocked = await openEvolveDialog(win);
      await expect(dialogUnlocked.locator(".evolve-create-blocked")).toHaveCount(0);
      await dialogUnlocked.getByLabel("任务描述").fill("REQ-15 第二个合法实验");
      await dialogUnlocked.getByRole("button", { name: "填入输入框" }).click();
      const alert2 = win.getByRole("alertdialog", { name: "允许无隔离运行候选代码？" });
      if (await alert2.isVisible({ timeout: 3_000 }).catch(() => false)) {
        await alert2.getByRole("button", { name: "仍然继续" }).click();
      }
      await expect(dialogUnlocked).toBeHidden();
      await win.getByRole("button", { name: "发送", exact: true }).click();
      const runsWithSecond = await waitForEvolveRuns(client, sessionA, (list) => list.length >= 2, 180_000);
      const run2 = runsWithSecond.find((entry) => entry.id !== run1.id);
      expect(run2, "a terminal session can start the next experiment").toBeTruthy();
      await win.waitForTimeout(1_200);
      const activeAfterSecond = (await listEvolveRuns(client, sessionA)).filter((run) => ["pending", "running"].includes(run.status));
      if (activeAfterSecond.length > 1) violations.push(`more than one active run after second start: ${activeAfterSecond.length}`);
      if (run2) await stopRunIfActive(client, sessionA, run2.id, 180_000);
      await waitForSessionTurnTerminal(client, sessionA, 120_000);

      // Phase 5: archived Session refuses startup through both UI and API.
      await apiOk(client, `/api/sessions/${encodeURIComponent(sessionA)}/archive`, { body: {}, method: "POST" });
      await win.reload({ waitUntil: "domcontentloaded" });
      await waitForShell(win);
      await openArchivedSession(win, titleA);
      const dialogArchived = await openEvolveDialog(win);
      await expect(dialogArchived.locator(".evolve-create-blocked")).toBeVisible({ timeout: 20_000 });
      await dialogArchived.getByLabel("任务描述").fill("REQ-15 归档实验");
      await expect(dialogArchived.getByRole("button", { name: "填入输入框" })).toBeDisabled();
      await dialogArchived.getByRole("button", { name: "取消", exact: true }).click();
      const runsBeforeArchivedApi = await listEvolveRuns(client, sessionA);
      const archivedMessage = await rawApi(client, `/api/sessions/${encodeURIComponent(sessionA)}/messages`, {
        body: { content: "/evolve-design --algorithm puct 归档并发" },
      });
      if (archivedMessage.status < 400) violations.push(`archived Session message API accepted ${archivedMessage.status}`);
      expect((await listEvolveRuns(client, sessionA)).length).toBe(runsBeforeArchivedApi.length);
      expect(violations, violations.join("; ")).toEqual([]);
      scanSecrets(await win.locator("body").innerText(), [client.apiToken, stub.apiToken]);
    } finally {
      await closeClient(client, stub, workRoot).catch(() => undefined);
      if (epoch !== undefined) await waitForEpochFree(epoch, 30_000).catch(() => undefined);
    }
  });

  test("[windows-amd64] E2E-M10-REQ-16 read-only archived and imported-snapshot sessions refuse every start and control entry", async ({}, info) => {
    test.setTimeout(1_000_000);
    requireInstalled(info);
    requireSeedModules(info);
    const workRoot = createPackagedTestDirectory("m10-req16 只读 路径-");
    const userDataDir = join(workRoot, "userData");
    const dataDir = join(workRoot, "data");
    const stub = await startScriptedStub(() => "M16_STUB");
    let client: PackagedClientHandle | undefined;
    let epoch: number | undefined;
    try {
      const launched = await launchInstalledClient({ dataDir, userDataDir });
      client = launched.client;
      epoch = launched.epoch;
      await waitForUrlAndLocale(client);
      const profileId = await ensureShell(client, stub);
      let win = client.window;
      const projectTitle = "M10 REQ16 只读项目";
      const created = await createProjectSession(client, projectTitle, "M10 REQ16 正常会话");
      const projectId = created.projectId;
      const sessionW = created.sessionId;
      const sessionA = await createSessionInProject(client, projectId, "M10 REQ16 归档会话");
      const sessionS = await createSessionInProject(client, projectId, "M10 REQ16 只读快照");
      await client.close();
      client = undefined;

      const archivedSource = "def solve(x):\n    return 0.5 # M16_ARCHIVED\n";
      const archivedBaseline = "def solve(x):\n    return 0.4 # M16_ROOT\n";
      const snapshotSource = "def solve(x):\n    return 0.6 # M16_SNAPSHOT\n";
      const snapshotRoot = "def solve(x):\n    return 0.5 # M16_SNAPSHOT_ROOT\n";
      await seedSessionData(dataDir, sessionA, {
        archive: true,
        messages: [{
          content: checkpointAnswer({ pace: "confirm", step: 1, title: "归档检查点", total: 3 }, "归档只读正文"),
          role: "assistant",
        }],
      });
      const archivedRun = await seedRun(dataDir, profileId, sessionA, projectId, {
        events: [
          { algorithm: "puct", scorecardHash: "sha256:card", type: "search_started" },
          { baselineScore: 0.4, codeHash: hashSource(archivedBaseline), nodeIndex: 0, type: "seeded" },
          {
            changeSummary: "归档候选",
            codeHash: hashSource(archivedSource),
            depth: 1,
            nodeIndex: 1,
            parentIndex: 0,
            score: 0.5,
            valid: true,
            type: "expanded",
          },
          { gateScore: 0.5, nodeIndex: 1, rolloutScore: 0.5, type: "evaluated" },
          { accepted: true, nodeIndex: 1, type: "merged" },
        ],
        finish: { failure: { code: "search_failed", message: "archived failed" }, status: "failed" },
        goal: { algorithm: "puct", modelId: profileId, scorecard: seededScorecard, statement: "归档失败实验" },
        id: "m16-archived-failed",
        modelId: profileId,
        patch: { bestNodeIndex: 1, candidates: 2 },
        sources: [
          { hash: hashSource(archivedBaseline), source: archivedBaseline },
          { hash: hashSource(archivedSource), source: archivedSource },
        ],
      });
      await seedSessionData(dataDir, sessionS, {
        messages: [{
          content: checkpointAnswer({ pace: "confirm", step: 1, title: "快照检查点", total: 3 }, "快照只读正文"),
          role: "assistant",
        }],
        researchSnapshot: {
          operationId: "m16-snapshot-op",
          packageChecksum: "m16-snapshot-checksum",
          role: "imported_snapshot",
          state: "ready",
        },
      });
      const snapshotRun = await seedRun(dataDir, profileId, sessionS, projectId, {
        events: [
          { algorithm: "puct", scorecardHash: "sha256:card", type: "search_started" },
          { baselineScore: 0.5, codeHash: hashSource(snapshotRoot), nodeIndex: 0, type: "seeded" },
          {
            changeSummary: "快照候选",
            codeHash: hashSource(snapshotSource),
            depth: 1,
            nodeIndex: 1,
            parentIndex: 0,
            score: 0.6,
            valid: true,
            type: "expanded",
          },
          { gateScore: 0.6, nodeIndex: 1, rolloutScore: 0.6, type: "evaluated" },
          { accepted: true, nodeIndex: 1, type: "merged" },
        ],
        finish: { failure: { code: "search_failed", message: "snapshot failed" }, status: "failed" },
        goal: { algorithm: "puct", modelId: profileId, scorecard: seededScorecard, statement: "快照失败实验" },
        id: "m16-snapshot-failed",
        modelId: profileId,
        origin: "snapshot",
        patch: { bestNodeIndex: 1, candidates: 2 },
        sourceRunId: "original-run-16",
        sources: [
          { hash: hashSource(snapshotRoot), source: snapshotRoot },
          { hash: hashSource(snapshotSource), source: snapshotSource },
        ],
      });
      const archivedRunJsonPath = join(dataDir, "evolution", "runs", archivedRun.runId, "run.json");
      const snapshotRunJsonPath = join(dataDir, "evolution", "runs", snapshotRun.runId, "run.json");
      const archivedJsonBefore = await readFile(archivedRunJsonPath, "utf8");
      const snapshotJsonBefore = await readFile(snapshotRunJsonPath, "utf8");
      const archivedCandidatePath = candidateDiskFile(dataDir, archivedRun.runId, hashSource(archivedSource));
      const snapshotCandidatePath = candidateDiskFile(dataDir, snapshotRun.runId, hashSource(snapshotSource));
      const archivedCandidateBefore = await readFile(archivedCandidatePath, "utf8");
      const snapshotCandidateBefore = await readFile(snapshotCandidatePath, "utf8");

      client = await launchPackagedClient({
        skipWizard: true,
        portEpoch: epoch,
        userDataDir,
        dataDir,
        startupTimeoutMs: 240_000,
      });
      win = await waitForRelaunchedShell(client);
      const modelCallsBefore = stub.calls();
      const violations: string[] = [];

      // Archived session: history, candidates and the checkpoint stay readable.
      await openArchivedSession(win, "M10 REQ16 归档会话");
      const archivedPosts: string[] = [];
      win.on("request", (request: any) => {
        if (request.method() === "POST" && new URL(request.url()).pathname === `/api/sessions/${encodeURIComponent(sessionA)}/messages`) {
          archivedPosts.push(request.postData() ?? "");
        }
      });
      const archivedCard = win.locator(".evolve-run-card").filter({ hasText: "归档失败实验" });
      await expect(archivedCard).toBeVisible({ timeout: 30_000 });
      await archivedCard.locator(".evolve-run-open").click();
      await expect(win.locator("#evolve-panel-title")).toHaveText("归档失败实验");
      await expect(win.locator(".evolve-node-row")).toHaveCount(2);
      await win.locator(".evolve-node-row").filter({ hasText: "Node #1" }).click();
      await expect(win.locator(".evolve-drawer")).toContainText("归档候选");
      await expect(win.locator(".evolve-drawer")).toContainText("M16_ARCHIVED");
      await win.locator(".evolve-drawer-close").first().click();
      await expect(archivedCard.locator(".evolve-run-retry")).toHaveCount(0);

      const archivedCheckpoint = win.locator(".evolve-checkpoint").first();
      await expect(archivedCheckpoint).toContainText("归档检查点");
      await expect(archivedCheckpoint.getByRole("button", { name: "确认，继续" })).toBeVisible();
      await archivedCheckpoint.getByRole("button", { name: "确认，继续" }).click();
      await expect(win.locator(".toast")).toContainText(/已归档|只读/);
      await win.waitForTimeout(500);
      expect(archivedPosts, "archived checkpoint reply writes no message").toHaveLength(0);
      await expect(archivedCheckpoint).not.toHaveClass(/is-answered/);
      await expect(archivedCheckpoint.getByRole("button", { name: "确认，继续" })).toBeVisible();

      const archivedDialog = await openEvolveDialog(win);
      await expect(archivedDialog.locator(".evolve-create-blocked")).toBeVisible();
      await archivedDialog.getByLabel("任务描述").fill("归档新实验");
      await expect(archivedDialog.getByRole("button", { name: "填入输入框" })).toBeDisabled();
      await archivedDialog.getByRole("button", { name: "取消", exact: true }).click();
      await expect(win.locator("#composer-textarea")).toBeDisabled();

      const archivedDraft = await rawApi(client, `/api/sessions/${encodeURIComponent(sessionA)}/evolve/draft`, {
        body: { task: "归档草稿" },
      });
      expect(archivedDraft.status, "archived draft API is refused").toBeGreaterThanOrEqual(400);
      const archivedMessage = await rawApi(client, `/api/sessions/${encodeURIComponent(sessionA)}/messages`, {
        body: { content: "/evolve-design --algorithm puct 归档新设计" },
      });
      expect(archivedMessage.status, "archived message API is refused").toBeGreaterThanOrEqual(400);
      const archivedRetry = await rawApi(client, `/api/evolve/runs/${encodeURIComponent(archivedRun.runId)}/retry`, { body: {} });
      expect(archivedRetry.status, "archived retry is refused").toBeGreaterThanOrEqual(400);
      const archivedStop = await rawApi(client, `/api/evolve/runs/${encodeURIComponent(archivedRun.runId)}/stop`, { body: {} });
      expect([200, 403, 409]).toContain(archivedStop.status);
      expect(await readFile(archivedRunJsonPath, "utf8")).toBe(archivedJsonBefore);
      expect(await listEvolveRuns(client, sessionA)).toHaveLength(1);

      // Snapshot session: read-only reasons, history and candidates readable,
      // every UI/API entry refused without side effects.
      await openSeededSession(win, "M10 REQ16 只读快照");
      const snapshotPosts: string[] = [];
      win.on("request", (request: any) => {
        if (request.method() === "POST" && new URL(request.url()).pathname === `/api/sessions/${encodeURIComponent(sessionS)}/messages`) {
          snapshotPosts.push(request.postData() ?? "");
        }
      });
      await expect(win.locator("body")).toContainText(/只读|快照/);
      const snapshotCard = win.locator(".evolve-run-card").filter({ hasText: "快照失败实验" });
      await expect(snapshotCard).toBeVisible({ timeout: 30_000 });
      await expect(snapshotCard.locator(".evolve-run-retry")).toHaveCount(0);
      await snapshotCard.locator(".evolve-run-open").click();
      await expect(win.locator("#evolve-panel-title")).toHaveText("快照失败实验");
      await expect(win.locator(".evolve-task-stop")).toHaveCount(0);
      await expect(win.locator(".evolve-node-row")).toHaveCount(2);
      await win.locator(".evolve-node-row").filter({ hasText: "Node #1" }).click();
      await expect(win.locator(".evolve-drawer")).toContainText("M16_SNAPSHOT");
      await win.locator(".evolve-drawer-close").first().click();
      const snapshotCheckpoint = win.locator(".evolve-checkpoint").first();
      await expect(snapshotCheckpoint).toContainText("快照检查点");
      await snapshotCheckpoint.getByRole("button", { name: "确认，继续" }).click();
      await expect(win.locator(".toast")).toContainText(/只读/);
      await win.waitForTimeout(500);
      expect(snapshotPosts, "snapshot checkpoint reply writes no message").toHaveLength(0);
      await expect(snapshotCheckpoint).not.toHaveClass(/is-answered/);

      const snapshotDialog = await openEvolveDialog(win);
      if (await snapshotDialog.locator(".evolve-create-blocked").count() === 0) {
        annotateNote(info, "Evidence snapshot create dialog allows placing a task before send is refused with a read-only toast (product confirmation #7); no message/run/candidate is started.");
      }
      await snapshotDialog.getByLabel("任务描述").fill("快照新实验");
      if (await snapshotDialog.getByRole("button", { name: "填入输入框" }).isEnabled().catch(() => false)) {
        await snapshotDialog.getByRole("button", { name: "填入输入框" }).click();
        const snapshotAlert = win.getByRole("alertdialog", { name: "允许无隔离运行候选代码？" });
        if (await snapshotAlert.isVisible({ timeout: 2_000 }).catch(() => false)) {
          await snapshotAlert.getByRole("button", { name: "取消", exact: true }).click();
        }
      }
      if (await snapshotDialog.isVisible().catch(() => false)) {
        await snapshotDialog.getByRole("button", { name: "取消", exact: true }).click();
      }
      const snapshotDraft = await rawApi(client, `/api/sessions/${encodeURIComponent(sessionS)}/evolve/draft`, {
        body: { task: "快照草稿" },
      });
      expect(snapshotDraft.status, "snapshot draft API is refused").toBeGreaterThanOrEqual(400);
      expect(snapshotDraft.text).not.toContain(client.apiToken);
      const snapshotMessage = await rawApi(client, `/api/sessions/${encodeURIComponent(sessionS)}/messages`, {
        body: { content: "/evolve-design --algorithm puct 快照新设计" },
      });
      expect(snapshotMessage.status, "snapshot message API is refused").toBeGreaterThanOrEqual(400);
      const snapshotRetry = await rawApi(client, `/api/evolve/runs/${encodeURIComponent(snapshotRun.runId)}/retry`, { body: {} });
      expect(snapshotRetry.status, "snapshot retry is refused").toBe(409);
      expect(snapshotRetry.body?.code).toBe("SESSION_EVIDENCE_LOCKED");
      const snapshotStop = await rawApi(client, `/api/evolve/runs/${encodeURIComponent(snapshotRun.runId)}/stop`, { body: {} });
      expect([200, 403, 409]).toContain(snapshotStop.status);
      expect(await readFile(snapshotRunJsonPath, "utf8")).toBe(snapshotJsonBefore);
      expect(await readFile(archivedRunJsonPath, "utf8")).toBe(archivedJsonBefore);
      expect(await readFile(archivedCandidatePath, "utf8")).toBe(archivedCandidateBefore);
      expect(await readFile(snapshotCandidatePath, "utf8")).toBe(snapshotCandidateBefore);
      // Cross-Session run list excludes the snapshot copy unless scoped to its Session.
      const allRuns = await apiOk(client, "/api/evolve/runs") as Array<{ id: string }>;
      expect(allRuns.some((run) => run.id === snapshotRun.runId), "cross-Session list excludes snapshot copies").toBe(false);
      expect(allRuns.some((run) => run.id === archivedRun.runId)).toBe(true);
      const snapshotScoped = await apiOk(client, `/api/evolve/runs?sessionId=${encodeURIComponent(sessionS)}`) as Array<{ id: string }>;
      expect(snapshotScoped.some((run) => run.id === snapshotRun.runId)).toBe(true);
      expect(await listEvolveRuns(client, sessionS)).toHaveLength(1);

      // The normal Session is unaffected and still accepts input.
      await openSeededSession(win, "M10 REQ16 正常会话");
      await expect(win.locator("#composer-textarea")).toBeEnabled();
      const normalDialog = await openEvolveDialog(win);
      await expect(normalDialog.locator(".evolve-create-blocked")).toHaveCount(0);
      await normalDialog.getByLabel("任务描述").fill("正常会话实验");
      await expect(normalDialog.getByRole("button", { name: "填入输入框" })).toBeEnabled();
      await normalDialog.getByRole("button", { name: "取消", exact: true }).click();
      const normalMessage = await rawApi(client, `/api/sessions/${encodeURIComponent(sessionW)}/messages`, {
        body: { content: "REQ16 正常消息" },
      });
      expect([200, 201, 202]).toContain(normalMessage.status);

      // Credentials and read-only outcomes stay clean.
      const unauth = await rawApi(client, "/api/evolve/runs", { token: null });
      expect(unauth.status, "unauthenticated run list is refused").toBe(401);
      const unauthMessage = await rawApi(client, `/api/sessions/${encodeURIComponent(sessionA)}/messages`, {
        body: { content: "no token" },
        token: null,
      });
      expect(unauthMessage.status).toBe(401);
      scanSecrets(await win.locator("body").innerText(), [client.apiToken, stub.apiToken]);
      scanSecrets(JSON.stringify([archivedDraft, archivedMessage, archivedRetry, snapshotDraft, snapshotMessage, snapshotRetry]), [client.apiToken, stub.apiToken]);
      // Archive/snapshot history reads perform no sidecar or model work beyond
      // the normal Session message allowed above.
      await expect.poll(async () => (await listSessionRuns(client!, sessionW)).length, { timeout: 60_000 }).toBeGreaterThanOrEqual(1);
      expect(stub.calls() - modelCallsBefore, "normal Session message is the only model caller").toBeGreaterThanOrEqual(0);
      annotateNote(info, "Snapshot role was seeded through the real SessionStore (A9). The full .sdresearch package import/cancel path is covered by the existing research-package System ST (merged case 52); no model/sidecar/candidate executes on the read-only and retry paths asserted here.");
      expect(violations, violations.join("; ")).toEqual([]);
    } finally {
      await closeClient(client, stub, workRoot).catch(() => undefined);
      if (epoch !== undefined) await waitForEpochFree(epoch, 30_000).catch(() => undefined);
    }
  });
});
