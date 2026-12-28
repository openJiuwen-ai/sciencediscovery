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
 * Purpose: Verify M14 background tasks on a real stack: real shell completion
 *          with one wake and panel aggregation (M14-43), real Idea Tree and
 *          Evolve runs in the background menu with one completion wake
 *          (M14-44), manual stop of execution/Idea/Evolve without a wake
 *          (M14-47), visibility polling, stop wake-gate, archive and busy-wait
 *          contracts (M14-48), large-output truncation and foreground
 *          exclusion (M14-50), clearing ended rows without stopping an active
 *          run (M14-64), and real long-output UI/copy/non-zero exit details
 *          (M14-66).
 * Steps:
 *   1. Gate real credentials and stack health, create an owned Project,
 *      Session and model profile, and clean them up in finally.
 *   2. Start real background shell commands through the model's run_shell
 *      tool (background=true) and observe the Desktop menu, sidebar state,
 *      completion notice and automatic wake.
 *   3. Start real Idea Tree research and Evolve searches, show both in the
 *      background menu, and stop them from the menu or background action
 *      route; verify no completion wake is issued for manual stops.
 *   4. Restart the isolated API on the same data directory for recovery
 *      checks where stated.
 * Environment: Isolated product stack selected by E2E_BASE_URL with real API,
 *              Runner, SQLite, Evolve sidecar, Idea Tree engine and the
 *              Desktop Vite entry on 4176.
 * Type: real
 * LLM: Real OpenAI-compatible endpoint (E2E_MODEL_ID or E2E_LLM_*); tests skip
 *      BLOCKED when those credentials are absent.
 * WebSearch: none requested
 * PaperSources: none
 * MCP: none
 * OtherExternal: Configured model endpoint only; local API, Runner, sandbox,
 *               Evolve sidecar and Idea Tree engine.
 * Credentials: E2E_API_TOKEN; E2E_MODEL_ID or E2E_LLM_BASE_URL/E2E_LLM_MODEL/E2E_LLM_TOKEN.
 * CostSideEffects: Billable model turns and real background commands; temporary
 *                  sessions, projects, model profiles and tasks are removed in finally.
 */

// M14 scope note (stage 4): this file implements 正/态/边 cases only. The following
// 并/故/权/存 cases are intentionally NOT implemented in this round:
//   并 (concurrency/idempotency): E2E-M14-12, 13, 30, 31, 32, 51, 52, 53, 67
//   故 (fault/fallback): E2E-M14-14, 15, 16, 33, 34, 35, 54, 55, 68
//   权 (permission/isolation): E2E-M14-17, 18, 36, 37, 38, 56, 57 (M14-04 权 exempt per map; E2E-M14-OPT-01 not included)
//   存 (persistence/consistency): E2E-M14-19, 20, 39, 40, 41, 58, 59, 60, 69, 70
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

import { expect, test, type Page } from "@playwright/test";

import { authorizationHeader } from "../../../test/e2e-auth.ts";
import { restartRealApi } from "../../../test/helpers/desktop-real-stack.ts";
import { getIdeaResearchView, listIdeaResearches } from "../../../test/helpers/idea-research-api.ts";
import {
  API_ORIGIN,
  api,
  cleanupFixture,
  createFixture,
  openSession,
  requireEnv,
  requireModelSource,
  requireStack,
  seedToken,
  sendMessage,
  skipReal,
  waitForRun,
  type RealFixture,
  type RealRun,
} from "./support.js";

const M14_TAGS = [
  "@real",
  "@desktop-smoke",
  "@os:linux",
  "@arch:amd64",
  "@tier:l3",
  "@model:real",
] as const;
const M14_L4_TAGS = [
  "@real",
  "@desktop-smoke",
  "@os:linux",
  "@arch:amd64",
  "@tier:l4",
  "@model:real",
] as const;

const TERMINAL_RUN = /^(cancelled|completed|failed|interrupted)$/;

interface RunView extends RealRun {
  error?: string;
  reason?: string;
  automaticWake?: boolean;
  assistantMessageId?: string;
  notificationDelivery?: {
    agentId?: string;
    notifications?: Array<{ id?: string; kind?: string; sourceId?: string; message?: string }>;
  };
}

interface SessionMessageView {
  id: string;
  role: string;
  kind?: string;
  content: string;
  runtimeNotice?: {
    backgrounds?: number;
    executions?: number;
    prompt?: string;
    records?: Array<{ agentId?: string; kind?: string; sourceId?: string; message?: string }>;
  };
}

interface SessionDetailView {
  id: string;
  title: string;
  messages?: SessionMessageView[];
}

interface BackgroundTaskView {
  id: string;
  kind: string;
  status: string;
  title: string;
  command?: string;
  exitCode?: number;
  output?: string;
  summary: string;
  startedAt: string;
  finishedAt?: string;
  elapsedMs?: number;
  progress?: { current?: number; total?: number; percent?: number };
  target?: { kind?: string; id?: string; title?: string };
  actions: string[];
  detailRef?: { kind?: string; id?: string };
}

interface BackgroundListView {
  counts: { active: number; blocked: number; paused: number; completed: number };
  tasks: BackgroundTaskView[];
}

function sessionPath(sessionId: string): string {
  return `/api/sessions/${encodeURIComponent(sessionId)}`;
}

function listRuns(page: Page, sessionId: string): Promise<RunView[]> {
  return api<RunView[]>(page, `${sessionPath(sessionId)}/runs`, { timeout: 15_000 });
}

function readSessionDetail(page: Page, sessionId: string): Promise<SessionDetailView> {
  return api<SessionDetailView>(page, sessionPath(sessionId), { timeout: 15_000 });
}

function listBackgroundTasks(page: Page, sessionId: string): Promise<BackgroundListView> {
  return api<BackgroundListView>(page, `${sessionPath(sessionId)}/background-tasks`, { timeout: 15_000 });
}

function stopBackgroundTask(page: Page, sessionId: string, kind: string, id: string) {
  return api<{ task?: BackgroundTaskView }>(
    page,
    `${sessionPath(sessionId)}/background-tasks/${encodeURIComponent(kind)}/${encodeURIComponent(id)}/actions/stop`,
    { method: "POST" },
  );
}

function backgroundFixture(): { token: string; signal: string; result: string; command: string } {
  const token = randomUUID().replaceAll("-", "").slice(0, 10);
  const signal = `m14-bg-release-${token}.txt`;
  const result = `m14-bg-result-${token}.txt`;
  return {
    token,
    signal,
    result,
    command: `until test -f ${signal}; do sleep 0.2; done; echo ${token} > ${result}; echo ${token}`,
  };
}

function backgroundPrompt(command: string): string {
  return [
    `Use the run_shell tool exactly once to start this command in the background: ${command}`,
    `Pass only these two tool fields: {"command": ${JSON.stringify(command)}, "background": true}.`,
    "Do not include scriptPath, arguments, wait_ms, timeout, or any other field.",
    "Do not change the command, run it in the foreground, wait for it, or call execution_status or any other tool after that call.",
    "The command waits for a file before finishing. After run_shell accepts the background command, reply with one short sentence that it started and end your turn.",
  ].join("\n");
}

async function prepareMinimalProject(page: Page, fixture: RealFixture): Promise<void> {
  const plugins = `/api/projects/${encodeURIComponent(fixture.project.id)}/plugins`;
  const baseline = await api<{ revision: number; settings: { overrides: Record<string, unknown> } }>(page, plugins);
  await api(page, `${plugins}/bridge`, {
    method: "POST",
    data: {
      apiVersion: 1,
      pluginId: "host.settings",
      scope: { projectId: fixture.project.id },
      kind: "command",
      method: "replace",
      input: {
        expectedRevision: baseline.revision,
        overrides: {
          ...baseline.settings.overrides,
          plugins: Object.fromEntries(["skill", "plan", "scheduler"].map((name) => [name, { enabled: false }])),
        },
      },
    },
  });
  await api(page, sessionPath(fixture.session.id), {
    method: "PATCH",
    data: {
      skillSelectionMode: "selected",
      enabledSkillIds: [],
      enabledSkillLibraries: [],
      enabledConnectorIds: [],
      specialistId: null,
    },
  });
}

function markerDataDir(info: Parameters<typeof skipReal>[0]): string {
  const dataDir = process.env.SCIENCE_DISCOVERY_DATA_DIR?.trim();
  if (!dataDir) skipReal(info, "BLOCKED", "requires SCIENCE_DISCOVERY_DATA_DIR to release or inspect isolated workspace markers");
  return dataDir!;
}

function releaseWorkspaceMarker(fixture: RealFixture, sessionId: string, name: string, dataDir = process.env.SCIENCE_DISCOVERY_DATA_DIR?.trim()): void {
  if (!dataDir) throw new Error("SCIENCE_DISCOVERY_DATA_DIR is required to release the isolated workspace marker");
  const workspace = join(dataDir, "projects", fixture.project.id, "sessions", sessionId, "workspace");
  mkdirSync(workspace, { recursive: true });
  writeFileSync(join(workspace, name), "release\n");
}

async function readWorkspaceFile(page: Page, sessionId: string, name: string): Promise<string> {
  const response = await page.request.get(
    `${API_ORIGIN}${sessionPath(sessionId)}/file?path=${encodeURIComponent(name)}`,
    { headers: { ...authorizationHeader(), connection: "close" } },
  );
  expect(response.ok(), `read ${name} returned HTTP ${response.status()}`).toBe(true);
  return response.text();
}

async function waitForBackgroundTask(
  page: Page,
  sessionId: string,
  match: (task: BackgroundTaskView) => boolean,
  expected: string,
  timeout = 90_000,
): Promise<BackgroundTaskView> {
  let task: BackgroundTaskView | undefined;
  await expect.poll(async () => {
    const list = await listBackgroundTasks(page, sessionId);
    task = list.tasks.find(match);
    if (expected === "completed" && task && ["failed", "stopped", "interrupted"].includes(task.status)) {
      throw new Error(`Background task ${task.id} ended ${task.status} instead of completing`);
    }
    return task?.status;
  }, {
    intervals: [250, 500, 1_000],
    message: `background task should reach ${expected}`,
    timeout,
  }).toBe(expected);
  return task!;
}

async function startBackgroundCommand(
  page: Page,
  fixture: RealFixture,
  command: string,
  matchToken: string,
): Promise<{ run: RealRun; task: BackgroundTaskView }> {
  await openSession(page, fixture);
  const run = await sendMessage(page, fixture.session.id, backgroundPrompt(command));
  const terminal = await waitForRun(page, fixture.session.id, run.id, 240_000);
  expect(terminal.status, (terminal as RunView).error).toBe("completed");
  const list = await listBackgroundTasks(page, fixture.session.id);
  const task = list.tasks.find((candidate) => candidate.kind === "execution" && (candidate.command ?? candidate.title).includes(matchToken));
  expect(task, "the background execution should be listed after the model's run_shell call").toBeDefined();
  return { run, task: task! };
}

function messageText(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content.map((part) => {
      if (typeof part === "string") return part;
      if (part && typeof part === "object" && typeof (part as { text?: unknown }).text === "string") {
        return (part as { text: string }).text;
      }
      return "";
    }).join("\n");
  }
  return "";
}

async function waitForSingleExecutionWake(page: Page, sessionId: string, taskId: string, timeout = 180_000): Promise<RunView> {
  let runs: RunView[] = [];
  await expect.poll(async () => {
    runs = await listRuns(page, sessionId);
    const wakes = runs.filter((run) => run.automaticWake === true);
    if (wakes.length > 1) return `multiple:${wakes.length}`;
    const wake = wakes[0];
    if (wake === undefined) return "none";
    if (["failed", "cancelled", "interrupted"].includes(wake.status)) {
      throw new Error(`Automatic wake run ${wake.id} ended ${wake.status}: ${wake.error ?? "no error recorded"}`);
    }
    return wake.status === "completed" ? "completed" : wake.status;
  }, {
    intervals: [500, 1_000, 2_000],
    message: `exactly one automatic wake run should complete for execution ${taskId}`,
    timeout,
  }).toBe("completed");
  const wakes = runs.filter((run) => run.automaticWake === true);
  expect(wakes).toHaveLength(1);
  const wake = wakes[0]!;
  const notices = wake.notificationDelivery?.notifications ?? [];
  expect(notices.filter((notice) => notice.sourceId === taskId)).toHaveLength(1);
  expect(wake.assistantMessageId).toBeTruthy();
  return wake;
}

async function waitForBackgroundWakeRun(page: Page, sessionId: string, sourceId: string, timeout = 180_000): Promise<RunView> {
  let runs: RunView[] = [];
  await expect.poll(async () => {
    runs = await listRuns(page, sessionId);
    return runs.find((run) => run.automaticWake === true
      && (run.notificationDelivery?.notifications ?? []).some((notice) => notice.kind === "background" && notice.sourceId === sourceId))?.id;
  }, { intervals: [1_000, 2_000], message: `an automatic wake should carry the background notice for ${sourceId}`, timeout }).toBeTruthy();
  const wake = runs.find((run) => run.automaticWake === true
    && (run.notificationDelivery?.notifications ?? []).some((notice) => notice.kind === "background" && notice.sourceId === sourceId))!;
  const terminal = await waitForRun(page, sessionId, wake.id, 240_000);
  expect(terminal.status, (terminal as RunView).error).toBe("completed");
  return (await listRuns(page, sessionId)).find((run) => run.id === wake.id)!;
}

async function expectNoAutomaticWake(page: Page, sessionId: string, quietMs = 8_000): Promise<void> {
  await delay(quietMs);
  const runs = await listRuns(page, sessionId);
  expect(runs.filter((run) => run.automaticWake === true)).toHaveLength(0);
}

async function openBackgroundPopover(page: Page): Promise<ReturnType<Page["locator"]>> {
  const entry = page.locator(".background-tasks-entry");
  await expect(entry).toBeVisible({ timeout: 30_000 });
  if (await entry.getAttribute("aria-expanded") !== "true") await entry.click();
  const popover = page.locator(".background-tasks-popover");
  await expect(popover).toBeVisible();
  return popover;
}

async function cancelSession(page: Page, sessionId: string): Promise<void> {
  await page.request.post(`${API_ORIGIN}${sessionPath(sessionId)}/runs/current/cancel`, {
    headers: { ...authorizationHeader(), connection: "close" },
    data: {},
  }).catch(() => undefined);
}

async function stopActiveBackgroundTasks(page: Page, sessionId: string): Promise<void> {
  const list = await listBackgroundTasks(page, sessionId).catch(() => undefined);
  for (const task of list?.tasks ?? []) {
    if (task.actions?.includes("stop")) {
      await stopBackgroundTask(page, sessionId, task.kind, task.id).catch(() => undefined);
    }
  }
}

async function createIdeaResearch(page: Page, sessionId: string, content: string): Promise<string> {
  const created = await api<{ research?: { id?: string }; id?: string }>(
    page,
    `${sessionPath(sessionId)}/idea-tree/research`,
    {
      method: "POST",
      timeout: 60_000,
      data: {
        operation: "create",
        content,
        settings: { templateId: "water-treatment-materials/v1", explorationIntensity: "quick" },
      },
    },
  );
  const id = created.research?.id ?? created.id;
  expect(id, "the Idea Tree create response should carry the research id").toBeTruthy();
  return id!;
}

const IDEA_TERMINAL = new Set(["completed", "interrupted", "ended", "budget_exhausted", "failed", "error"]);

async function waitForIdeaTerminal(page: Page, sessionId: string, researchId: string, timeout = 1_800_000): Promise<string> {
  let last = "absent";
  await expect.poll(async () => {
    const items = await listIdeaResearches(page.request, sessionId);
    const summary = items.find((entry: any) => entry.research?.id === researchId);
    last = String(summary?.research?.status ?? "absent");
    return IDEA_TERMINAL.has(last) ? last : "running";
  }, { intervals: [2_000, 5_000], message: `Idea research ${researchId} should settle`, timeout }).not.toBe("running");
  const view = await getIdeaResearchView(page.request, sessionId, researchId);
  return String((view as any).research?.status ?? last);
}

async function evolveReady(page: Page, info: Parameters<typeof skipReal>[0]): Promise<void> {
  const status = await api<{ state?: string }>(page, "/api/evolve/status").catch(() => ({ state: "unavailable" }));
  if (status.state !== "ready") skipReal(info, "BLOCKED", `Evolve runtime is not ready (state=${status.state ?? "unknown"})`);
}

async function startEvolveViaDesign(page: Page, fixture: RealFixture, marker: string): Promise<any> {
  const task = `写一段不超过 60 字的中文说明，解释为什么海水淡化反渗透膜需要定期清洗（${marker}）。`
    + "评分模式必须使用 llm_judge（由评分模型按下面的 rubric 按 0-10 打分），只做 4 次扩展、1 个 worker，尽快完成搜索。";
  const rubric = "准确性：陈述符合反渗透膜结垢与清洗的基本事实，不编造数字。";
  await openSession(page, fixture);
  const area = page.locator("#composer-textarea");
  await expect(area).toBeVisible({ timeout: 30_000 });
  await area.fill(`/evolve-design --no-confirm ${task}\n\n评分标准（冻结的 rubric）：\n${rubric}`);
  await area.press("Enter");
  const dialog = page.locator(".evolve-create");
  await expect(dialog).toContainText("新建程序演进实验", { timeout: 60_000 });
  const start = dialog.getByRole("button", { name: "填入输入框" });
  await expect(start).toBeEnabled({ timeout: 15 * 60_000 });
  await start.click();
  await expect(dialog).toBeHidden({ timeout: 60_000 });
  await expect(area).toHaveValue(/反渗透膜/u);
  const before = new Set((await listRuns(page, fixture.session.id)).map((run) => run.id));
  const sendResponse = page.waitForResponse((response) => response.request().method() === "POST"
    && new URL(response.url()).pathname === `${sessionPath(fixture.session.id)}/messages`, { timeout: 30_000 });
  await area.press("Enter");
  await sendResponse;
  const searchList = `/api/evolve/runs?sessionId=${encodeURIComponent(fixture.session.id)}`;
  const deadline = Date.now() + 10 * 60_000;
  let lastRun: RunView | undefined;
  while (Date.now() < deadline) {
    const searches = await api<any[]>(page, searchList);
    if (searches.length > 0) return [...searches].sort((left, right) => String(left.createdAt).localeCompare(String(right.createdAt))).at(-1);
    const runs = await listRuns(page, fixture.session.id);
    lastRun = runs.find((run) => !before.has(run.id) && run.status !== "completed") ?? runs.filter((run) => !before.has(run.id)).at(-1);
    if (lastRun && ["failed", "cancelled"].includes(lastRun.status)) {
      throw new Error(`evolve design run ended ${lastRun.status} before creating a search: ${lastRun.error ?? ""}`);
    }
    await delay(5_000);
  }
  throw new Error("no real evolve search started from /evolve-design");
}

test.beforeEach(async ({ page }) => {
  await seedToken(page);
  await page.addInitScript(() => localStorage.setItem("sciencediscovery-desktop:locale", "zh-CN"));
});

test("E2E-M14-43: 真实后台命令完成后进入菜单、一次唤醒并在重启后保持一致", { tag: [...M14_TAGS] }, async ({ page }, info) => {
  test.setTimeout(480_000);
  requireEnv(info, "E2E_API_TOKEN");
  requireModelSource(info);
  await requireStack(info);
  const dataDir = markerDataDir(info);
  let fixture: RealFixture | undefined;
  try {
    fixture = await createFixture(page, { approvalMode: "always_allow" });
    const { token, signal, result, command } = backgroundFixture();
    await prepareMinimalProject(page, fixture);
    await openSession(page, fixture);
    const { task } = await startBackgroundCommand(page, fixture, command, token);
    expect(task).toMatchObject({ kind: "execution", status: "running" });
    await expect(page.locator(".side-bg-status.is-running")).toBeVisible({ timeout: 20_000 });
    const entry = page.locator(".background-tasks-entry");
    await expect(entry).toContainText("1 个后台任务", { timeout: 20_000 });
    const popover = await openBackgroundPopover(page);
    await expect(popover).toContainText("进行中 · 1");
    const runningRow = popover.locator(`.background-task-row[data-task-key="execution:${task.id}"]`);
    await runningRow.locator(".background-task-expand").click();
    await expect(runningRow.locator(".background-task-command")).toContainText(token);
    await expect(runningRow).toContainText("运行中");

    releaseWorkspaceMarker(fixture, fixture.session.id, signal, dataDir);
    const completed = await waitForBackgroundTask(page, fixture.session.id, (entryTask) => entryTask.id === task.id, "completed");
    expect(completed.exitCode).toBe(0);
    expect(await readWorkspaceFile(page, fixture.session.id, result)).toBe(`${token}\n`);
    const wake = await waitForSingleExecutionWake(page, fixture.session.id, task.id);
    const detail = await readSessionDetail(page, fixture.session.id);
    expect(detail.messages?.filter((message) => message.kind === "wake_notice")).toHaveLength(1);
    const notice = detail.messages?.find((message) => message.kind === "wake_notice")!;
    expect(notice.runtimeNotice?.records ?? []).toEqual(expect.arrayContaining([
      expect.objectContaining({ kind: "execution", sourceId: task.id }),
    ]));
    expect(detail.messages?.some((message) => message.id === wake.assistantMessageId && message.role === "assistant")).toBe(true);

    await openSession(page, fixture);
    const completedPopover = await openBackgroundPopover(page);
    await expect(completedPopover).toContainText("已结束 · 1");
    const completedRow = completedPopover.locator(`.background-task-row[data-task-key="execution:${task.id}"]`);
    await expect(completedRow).toHaveClass(/is-completed/);
    await expect(completedRow).toContainText("exit code: 0");
    await completedRow.locator(".background-task-expand").click();
    await expect(completedRow.locator(".background-task-output")).toContainText(token);
    await expect(page.locator(".is-background-notice")).toContainText(/后台任务已完成|A background task finished/);
    await expect(page.locator(".side-bg-status")).toHaveCount(0);

    const restarted = await restartRealApi();
    expect(restarted.newPid).not.toBe(restarted.oldPid);
    await delay(6_000);
    const afterRestart = await listBackgroundTasks(page, fixture.session.id);
    expect(afterRestart.tasks.filter((candidate) => candidate.id === task.id)).toHaveLength(1);
    expect(afterRestart.tasks.find((candidate) => candidate.id === task.id)?.status).toBe("completed");
    const runsAfter = await listRuns(page, fixture.session.id);
    expect(runsAfter.filter((run) => run.automaticWake === true)).toHaveLength(1);
    await openSession(page, fixture);
    await expect(page.locator(".background-tasks-entry")).toContainText("1 个后台任务", { timeout: 30_000 });
  } finally {
    if (fixture) {
      await stopActiveBackgroundTasks(page, fixture.session.id);
      await cancelSession(page, fixture.session.id);
      await cleanupFixture(fixture);
    }
  }
});

test("E2E-M14-44: 真实 Evolve 与 Idea Tree 运行在后台菜单聚合、完成一次唤醒并重启保持", { tag: [...M14_L4_TAGS] }, async ({ page }, info) => {
  test.setTimeout(2_400_000);
  requireEnv(info, "E2E_API_TOKEN");
  requireModelSource(info);
  await requireStack(info);
  await evolveReady(page, info);
  let fixture: RealFixture | undefined;
  let researchId: string | undefined;
  let evolveRunId: string | undefined;
  try {
    fixture = await createFixture(page, { approvalMode: "always_allow" });
    const marker = `M14-44-${randomUUID().slice(0, 8)}`;
    researchId = await createIdeaResearch(page, fixture.session.id,
      "Skip literature retrieval. Explore low-cost iron catalysts for near-neutral water treatment, considering recovery and leaching.");
    const view = await getIdeaResearchView(page.request, fixture.session.id, researchId);
    const ideaId = String((view as any).research?.id ?? researchId);
    let ideaStatus = "running";
    await expect.poll(async () => {
      const items = await listIdeaResearches(page.request, fixture.session.id);
      const summary = items.find((entry: any) => entry.research?.id === ideaId);
      ideaStatus = String(summary?.research?.status ?? "absent");
      return IDEA_TERMINAL.has(ideaStatus) ? "settled" : "running";
    }, { intervals: [2_000, 5_000], message: "real Idea Tree research should settle", timeout: 1_800_000 }).toBe("settled");
    expect(["completed", "failed", "budget_exhausted"]).toContain(ideaStatus);
    const evolveSearch = await startEvolveViaDesign(page, fixture, marker);
    evolveRunId = String(evolveSearch.id);

    // Menu shows both kinds while/after they run, with summary, progress/elapsed and start time.
    await openSession(page, fixture);
    const popover = await openBackgroundPopover(page);
    const ideaRow = popover.locator(`.background-task-row[data-task-key="idea:${ideaId}"]`);
    const evolveRow = popover.locator(`.background-task-row[data-task-key="evolve:${evolveRunId}"]`);
    await expect(ideaRow).toHaveCount(1);
    await expect(evolveRow).toHaveCount(1);
    await ideaRow.locator(".background-task-expand").click();
    await expect(ideaRow.locator(".background-task-detail-title")).toContainText(/铁|iron|催化剂|catalyst|water/i);
    await expect(ideaRow.locator(".background-task-detail-value")).not.toHaveText("");
    await expect(ideaRow.locator(".background-task-detail-meta")).not.toHaveText("");
    await evolveRow.locator(".background-task-expand").click();
    await expect(evolveRow.locator(".background-task-detail-title")).toContainText(/反渗透膜|海水淡化/);
    await expect(evolveRow.locator(".background-task-detail-value")).not.toHaveText("");
    await expect(evolveRow.locator(".background-task-detail-meta")).not.toHaveText("");

    // Wait for the Evolve search to finish and produce one background wake.
    const evolveDeadline = Date.now() + (Number(process.env.E2E_EVOLVE_RUN_TIMEOUT_MS ?? 1_800_000) + 300_000);
    let terminalStatus = "";
    await expect.poll(async () => {
      const searches = await api<any[]>(page, `/api/evolve/runs?sessionId=${encodeURIComponent(fixture!.session.id)}`);
      terminalStatus = String(searches.find((entry) => entry.id === evolveRunId)?.status ?? "absent");
      return ["succeeded", "budget_exhausted", "failed", "stopped"].includes(terminalStatus) ? terminalStatus : "running";
    }, { intervals: [5_000, 10_000], message: "real evolve search should settle", timeout: Math.max(60_000, evolveDeadline - Date.now()) }).not.toBe("running");
    expect(terminalStatus).not.toBe("failed");

    const ideaWake = await waitForBackgroundWakeRun(page, fixture.session.id, ideaId, 600_000);
    const evolveWake = await waitForBackgroundWakeRun(page, fixture.session.id, evolveRunId!, 900_000);
    expect(ideaWake.id).toBeTruthy();
    expect(evolveWake.id).toBeTruthy();
    await openSession(page, fixture);
    await expect(page.locator(".is-background-notice").first()).toBeVisible({ timeout: 60_000 });
    const beforeRuns = await listRuns(page, fixture.session.id);
    const automaticBefore = beforeRuns.filter((run) => run.automaticWake === true).map((run) => run.id).sort();
    expect(automaticBefore.length).toBeGreaterThanOrEqual(1);

    const restarted = await restartRealApi();
    expect(restarted.newPid).not.toBe(restarted.oldPid);
    await delay(10_000);
    const afterRuns = await listRuns(page, fixture.session.id);
    expect(afterRuns.filter((run) => run.automaticWake === true).map((run) => run.id).sort()).toEqual(automaticBefore);
    const afterTasks = await listBackgroundTasks(page, fixture.session.id);
    expect(afterTasks.tasks.filter((task) => task.kind === "idea" && task.id === ideaId)).toHaveLength(1);
    expect(afterTasks.tasks.filter((task) => task.kind === "evolve" && task.id === evolveRunId)).toHaveLength(1);
    await openSession(page, fixture);
    const reopened = await openBackgroundPopover(page);
    await expect(reopened.locator(`.background-task-row[data-task-key="idea:${ideaId}"]`)).toHaveCount(1);
    await expect(reopened.locator(`.background-task-row[data-task-key="evolve:${evolveRunId}"]`)).toHaveCount(1);
  } finally {
    if (fixture) {
      if (evolveRunId) {
        await api(page, `/api/evolve/runs/${encodeURIComponent(evolveRunId)}/stop`, { method: "POST", timeout: 15_000 }).catch(() => undefined);
      }
      if (researchId) {
        await api(page, `${sessionPath(fixture.session.id)}/idea-tree/research`, {
          method: "POST",
          data: { operation: "end", researchId },
        }).catch(() => undefined);
      }
      await stopActiveBackgroundTasks(page, fixture.session.id);
      await cancelSession(page, fixture.session.id);
      await cleanupFixture(fixture);
    }
  }
});

test("E2E-M14-47: 手动停止三类真实后台任务后无完成通知或唤醒且重启保持终态", { tag: [...M14_L4_TAGS] }, async ({ page }, info) => {
  test.setTimeout(1_800_000);
  requireEnv(info, "E2E_API_TOKEN");
  requireModelSource(info);
  await requireStack(info);
  await evolveReady(page, info);
  const dataDir = markerDataDir(info);
  let fixture: RealFixture | undefined;
  let evolveRunId: string | undefined;
  let researchId: string | undefined;
  try {
    fixture = await createFixture(page, { approvalMode: "always_allow" });
    await prepareMinimalProject(page, fixture);
    const { token, signal, result, command } = backgroundFixture();
    const { task: executionTask } = await startBackgroundCommand(page, fixture, command, token);

    // Stop the running execution from the Desktop menu with the two-press confirmation.
    await openSession(page, fixture);
    const popover = await openBackgroundPopover(page);
    const row = popover.locator(`.background-task-row[data-task-key="execution:${executionTask.id}"]`);
    await row.locator(".background-task-stop").click();
    await expect(row.locator(".background-task-stop")).toHaveText("确认停止");
    await row.locator(".background-task-stop").click();
    await expect.poll(async () => (await listBackgroundTasks(page, fixture!.session.id))
      .tasks.find((candidate) => candidate.id === executionTask.id)?.status).toBe("stopped");
    expect(await readBackgroundTask(page, fixture.session.id, "execution", executionTask.id)).toMatchObject({
      status: "stopped", actions: [],
    });
    expect(existsWorkspaceMarker(fixture, fixture.session.id, result, dataDir)).toBe(false);
    await expectNoAutomaticWake(page, fixture.session.id, 10_000);
    const activity = await api<{ executions: Array<{ id: string; state: string; background?: boolean }> }>(
      page, `${sessionPath(fixture.session.id)}/agent-activity`,
    );
    expect(activity.executions.find((entry) => entry.id === executionTask.id)?.state).toBe("cancelled");

    // Real Idea Tree research stopped from the background action route does not wake.
    researchId = await createIdeaResearch(page, fixture.session.id,
      "Skip literature retrieval. Explore low-cost iron catalysts for near-neutral water treatment.");
    const ideaView = await getIdeaResearchView(page.request, fixture.session.id, researchId);
    const ideaId = String((ideaView as any).research?.id ?? researchId);
    await stopBackgroundTask(page, fixture.session.id, "idea", ideaId);
    await expect.poll(async () => (await listBackgroundTasks(page, fixture!.session.id))
      .tasks.find((candidate) => candidate.id === ideaId)?.status, { timeout: 30_000 }).toBe("stopped");
    await expectNoAutomaticWake(page, fixture.session.id, 15_000);

    // Real Evolve search stopped while running does not wake.
    const evolveSearch = await startEvolveViaDesign(page, fixture, `M14-47-${randomUUID().slice(0, 8)}`);
    evolveRunId = String(evolveSearch.id);
    await stopBackgroundTask(page, fixture.session.id, "evolve", evolveRunId);
    await expect.poll(async () => (await readBackgroundTask(page, fixture!.session.id, "evolve", evolveRunId!)).status,
      { timeout: 30_000 }).toBe("stopped");
    const again = await rawStop(page, fixture.session.id, "evolve", evolveRunId);
    expect(again.status).toBe(409);
    await expectNoAutomaticWake(page, fixture.session.id, 15_000);

    const restarted = await restartRealApi();
    expect(restarted.newPid).not.toBe(restarted.oldPid);
    await delay(6_000);
    const tasks = await listBackgroundTasks(page, fixture.session.id);
    expect(tasks.tasks.find((candidate) => candidate.id === executionTask.id)?.status).toBe("stopped");
    expect(tasks.tasks.find((candidate) => candidate.kind === "evolve" && candidate.id === evolveRunId)?.status).toBe("stopped");
    expect((await listRuns(page, fixture.session.id)).filter((run) => run.automaticWake === true)).toHaveLength(0);
    expect(token).toBeTruthy();
    expect(signal).toBeTruthy();
  } finally {
    if (fixture) {
      if (evolveRunId) {
        await api(page, `/api/evolve/runs/${encodeURIComponent(evolveRunId)}/stop`, { method: "POST", timeout: 15_000 }).catch(() => undefined);
      }
      if (researchId) {
        await api(page, `${sessionPath(fixture.session.id)}/idea-tree/research`, {
          method: "POST", data: { operation: "end", researchId },
        }).catch(() => undefined);
      }
      await stopActiveBackgroundTasks(page, fixture.session.id);
      await cancelSession(page, fixture.session.id);
      await cleanupFixture(fixture);
    }
  }
});

function existsWorkspaceMarker(fixture: RealFixture, sessionId: string, name: string, dataDir?: string): boolean {
  if (!dataDir) return false;
  return existsSync(join(dataDir, "projects", fixture.project.id, "sessions", sessionId, "workspace", name));
}

async function rawStop(page: Page, sessionId: string, kind: string, id: string) {
  const response = await page.request.post(
    `${API_ORIGIN}${sessionPath(sessionId)}/background-tasks/${encodeURIComponent(kind)}/${encodeURIComponent(id)}/actions/stop`,
    { headers: { ...authorizationHeader(), connection: "close" }, data: {} },
  );
  return { status: response.status(), body: await response.json().catch(() => ({})) };
}

async function readBackgroundTask(page: Page, sessionId: string, kind: string, id: string): Promise<BackgroundTaskView> {
  const list = await listBackgroundTasks(page, sessionId);
  const task = list.tasks.find((candidate) => candidate.kind === kind && candidate.id === id);
  if (!task) throw new Error(`background task ${kind} ${id} not found`);
  return task;
}

test("E2E-M14-48: 后台任务轮询可见性、手动停止关闭唤醒门与归档恢复不唤醒", { tag: [...M14_L4_TAGS] }, async ({ page }, info) => {
  test.setTimeout(720_000);
  requireEnv(info, "E2E_API_TOKEN");
  requireModelSource(info);
  await requireStack(info);
  const dataDir = markerDataDir(info);
  let fixture: RealFixture | undefined;
  try {
    fixture = await createFixture(page, { approvalMode: "always_allow" });
    await prepareMinimalProject(page, fixture);
    const { token, signal, result, command } = backgroundFixture();
    const { task } = await startBackgroundCommand(page, fixture, command, token);
    await openSession(page, fixture);

    // Hidden window stops background polling; becoming visible refreshes immediately.
    const backgroundListRequests: number[] = [];
    page.on("request", (request) => {
      if (new URL(request.url()).pathname.endsWith(`/api/sessions/${fixture!.session.id}/background-tasks`)) {
        backgroundListRequests.push(Date.now());
      }
    });
    await expect.poll(() => backgroundListRequests.length, { timeout: 15_000 }).toBeGreaterThan(0);
    await page.evaluate(() => {
      Object.defineProperty(document, "visibilityState", { configurable: true, get: () => "hidden" });
      document.dispatchEvent(new Event("visibilitychange"));
    });
    await delay(600);
    const hiddenCount = backgroundListRequests.length;
    await delay(3_200);
    expect(backgroundListRequests.length).toBe(hiddenCount);
    await page.evaluate(() => {
      Object.defineProperty(document, "visibilityState", { configurable: true, get: () => "visible" });
      document.dispatchEvent(new Event("visibilitychange"));
    });
    await expect.poll(() => backgroundListRequests.length, { timeout: 5_000 }).toBeGreaterThan(hiddenCount);

    // Archiving closes the wake gate; completing the task after archiving must not wake.
    const archived = await page.request.post(`${API_ORIGIN}${sessionPath(fixture.session.id)}/archive`, {
      headers: { ...authorizationHeader(), connection: "close" }, data: {},
    });
    expect(archived.ok()).toBe(true);
    releaseWorkspaceMarker(fixture, fixture.session.id, signal, dataDir);
    const completed = await waitForBackgroundTask(page, fixture.session.id, (entry) => entry.id === task.id, "completed");
    expect(completed.exitCode).toBe(0);
    expect(await readWorkspaceFile(page, fixture.session.id, result)).toBe(`${token}\n`);
    await delay(8_000);
    expect((await listRuns(page, fixture.session.id)).filter((run) => run.automaticWake === true)).toHaveLength(0);
    const restored = await page.request.post(`${API_ORIGIN}${sessionPath(fixture.session.id)}/restore`, {
      headers: { ...authorizationHeader(), connection: "close" }, data: {},
    });
    expect(restored.ok()).toBe(true);
    await delay(6_000);
    expect((await listRuns(page, fixture.session.id)).filter((run) => run.automaticWake === true)).toHaveLength(0);
    const tasks = await listBackgroundTasks(page, fixture.session.id);
    expect(tasks.tasks.find((candidate) => candidate.id === task.id)?.status).toBe("completed");
  } finally {
    if (fixture) {
      await page.request.post(`${API_ORIGIN}${sessionPath(fixture.session.id)}/restore`, {
        headers: { ...authorizationHeader(), connection: "close" }, data: {},
      }).catch(() => undefined);
      await stopActiveBackgroundTasks(page, fixture.session.id);
      await cancelSession(page, fixture.session.id);
      await cleanupFixture(fixture);
    }
  }
});

test("E2E-M14-50: 真实后台命令长输出截断、非零退出码与前台 run_shell 不入聚合", { tag: [...M14_L4_TAGS] }, async ({ page }, info) => {
  test.setTimeout(720_000);
  requireEnv(info, "E2E_API_TOKEN");
  requireModelSource(info);
  await requireStack(info);
  let fixture: RealFixture | undefined;
  try {
    fixture = await createFixture(page, { approvalMode: "always_allow" });
    await prepareMinimalProject(page, fixture);
    const token = randomUUID().replaceAll("-", "").slice(0, 10);
    const head = `HEAD-${token}`;
    const tail = `TAIL-${token}`;
    const command = `python -c "print('${head}'); print('X' * 5000); print('${tail}'); import sys; sys.exit(3)"`;
    const { task } = await startBackgroundCommand(page, fixture, command, token);
    const completed = await waitForBackgroundTask(page, fixture.session.id, (entry) => entry.id === task.id, "completed");
    expect(completed.status).not.toBe("running");
    expect(completed.exitCode).toBe(3);
    expect(completed.output).toBeTruthy();
    expect(completed.output!.length).toBeLessThanOrEqual(4_000);
    expect(completed.output!.endsWith(tail)).toBe(true);
    expect(completed.output!.includes(head)).toBe(false);

    // Foreground run_shell must never enter the background aggregation or stop route.
    const foreground = `echo FG-${token}`;
    const run = await sendMessage(page, fixture.session.id,
      `Use the run_shell tool once in the foreground with this command and then reply with one short sentence: ${foreground}`);
    const terminal = await waitForRun(page, fixture.session.id, run.id, 240_000);
    expect(terminal.status, (terminal as RunView).error).toBe("completed");
    const list = await listBackgroundTasks(page, fixture.session.id);
    expect(list.tasks.some((entry) => (entry.command ?? entry.title).includes(`FG-${token}`))).toBe(false);
    expect(list.tasks.filter((entry) => entry.kind === "execution").map((entry) => entry.id)).toContain(task.id);
  } finally {
    if (fixture) {
      await stopActiveBackgroundTasks(page, fixture.session.id);
      await cancelSession(page, fixture.session.id);
      await cleanupFixture(fixture);
    }
  }
});

test("E2E-M14-64: 清空已结束后台任务不停止真实活动任务且后续操作正常", { tag: [...M14_L4_TAGS] }, async ({ page }, info) => {
  test.setTimeout(720_000);
  requireEnv(info, "E2E_API_TOKEN");
  requireModelSource(info);
  await requireStack(info);
  const dataDir = markerDataDir(info);
  let fixture: RealFixture | undefined;
  try {
    fixture = await createFixture(page, { approvalMode: "always_allow" });
    await prepareMinimalProject(page, fixture);
    const { token, signal, result, command } = backgroundFixture();
    const { task: longTask } = await startBackgroundCommand(page, fixture, command, token);
    const shortToken = `short-${randomUUID().slice(0, 8)}`;
    await openSession(page, fixture);
    const shortRun = await sendMessage(page, fixture.session.id, backgroundPrompt(`echo ${shortToken}`));
    const shortTerminal = await waitForRun(page, fixture.session.id, shortRun.id, 240_000);
    expect(shortTerminal.status, (shortTerminal as RunView).error).toBe("completed");
    await waitForBackgroundTask(page, fixture.session.id,
      (entry) => entry.kind === "execution" && (entry.command ?? "").includes(shortToken), "completed");

    await openSession(page, fixture);
    const popover = await openBackgroundPopover(page);
    await expect(popover).toContainText("进行中 · 1");
    await expect(popover).toContainText("已结束 · 1");
    await popover.locator(".background-tasks-group-toggle").click();
    await expect(popover.locator(`.background-task-row[data-task-key="execution:${longTask.id}"]`)).toContainText("运行中");
    await popover.locator(".background-tasks-clear").click();
    await expect(popover).not.toContainText(/已结束/);
    await expect(popover).toContainText("进行中 · 1");
    await expect(popover.locator(`.background-task-row[data-task-key="execution:${longTask.id}"]`)).toHaveClass(/is-running/);

    // The server and Runner still report the active command running (clear only hid ended rows locally).
    const stillRunning = await readBackgroundTask(page, fixture.session.id, "execution", longTask.id);
    expect(stillRunning.status).toBe("running");
    const activity = await api<{ executions: Array<{ id: string; state: string; background?: boolean }> }>(
      page, `${sessionPath(fixture.session.id)}/agent-activity`,
    );
    expect(activity.executions.find((entry) => entry.id === longTask.id)?.state).toBe("running");
    expect(existsWorkspaceMarker(fixture, fixture.session.id, result, dataDir)).toBe(false);

    // Releasing the marker lets the active task finish, then one wake is issued and the operation remains normal.
    releaseWorkspaceMarker(fixture, fixture.session.id, signal, dataDir);
    const completed = await waitForBackgroundTask(page, fixture.session.id, (entry) => entry.id === longTask.id, "completed");
    expect(completed.exitCode).toBe(0);
    const wake = await waitForSingleExecutionWake(page, fixture.session.id, longTask.id);
    expect(wake.id).toBeTruthy();
    await page.reload();
    await openSession(page, fixture);
    const reopened = await openBackgroundPopover(page);
    await expect(reopened.locator(`.background-task-row[data-task-key="execution:${longTask.id}"]`)).toBeVisible();
    expect(await readBackgroundTask(page, fixture.session.id, "execution", longTask.id)).toMatchObject({ status: "completed" });
    const list = await listBackgroundTasks(page, fixture.session.id);
    expect(list.tasks.filter((entry) => entry.status === "completed" && entry.kind === "execution").length).toBeGreaterThanOrEqual(2);
  } finally {
    if (fixture) {
      await stopActiveBackgroundTasks(page, fixture.session.id);
      await cancelSession(page, fixture.session.id);
      await cleanupFixture(fixture);
    }
  }
});

test("E2E-M14-66: 真实长输出在展开详情显示末尾 4000 字符、完整命令复制与非零退出提示", { tag: [...M14_L4_TAGS] }, async ({ page }, info) => {
  test.setTimeout(720_000);
  requireEnv(info, "E2E_API_TOKEN");
  requireModelSource(info);
  await requireStack(info);
  let fixture: RealFixture | undefined;
  try {
    await page.addInitScript(() => {
      const state = { writes: [] as string[] };
      Object.defineProperty(window, "__m14Clipboard", { value: state, configurable: true });
      Object.defineProperty(navigator, "clipboard", {
        configurable: true,
        value: { writeText: async (text: string) => { state.writes.push(String(text)); } },
      });
    });
    fixture = await createFixture(page, { approvalMode: "always_allow" });
    await prepareMinimalProject(page, fixture);
    const token = randomUUID().replaceAll("-", "").slice(0, 10);
    const tail = `END-${token}`;
    const padding = "Z".repeat(4_500);
    const command = `python -c "print('${padding}'); print('${tail}'); import sys; sys.exit(2)"`;
    const { task } = await startBackgroundCommand(page, fixture, command, token);
    const completed = await waitForBackgroundTask(page, fixture.session.id, (entry) => entry.id === task.id, "completed");
    expect(completed.exitCode).toBe(2);
    expect(completed.output!.endsWith(tail)).toBe(true);
    expect(completed.output!.length).toBeLessThanOrEqual(4_000);

    await openSession(page, fixture);
    const popover = await openBackgroundPopover(page);
    const row = popover.locator(`.background-task-row[data-task-key="execution:${task.id}"]`);
    await expect(row).toHaveClass(/is-failed|is-completed/);
    await row.locator(".background-task-expand").click();
    await expect(row.locator(".background-task-output")).toContainText(tail);
    await expect(row.locator(".background-task-output")).not.toContainText(padding);
    await expect(row.locator(".background-task-status-mark.is-warning, .background-task-status-mark.is-failed")).toHaveCount(1);
    await expect(row).toContainText("exit code: 2");
    const copy = row.locator(".background-task-command-row .answer-tool");
    await copy.click();
    await expect(copy).toHaveText("✓");
    const writes = await page.evaluate(() => (window as unknown as { __m14Clipboard: { writes: string[] } }).__m14Clipboard.writes);
    expect(writes.at(-1)).toBe(command);
    const list = await listBackgroundTasks(page, fixture.session.id);
    expect(list.counts.completed).toBeGreaterThanOrEqual(1);
    expect(list.tasks.filter((entry) => entry.id === task.id)).toHaveLength(1);
  } finally {
    if (fixture) {
      await stopActiveBackgroundTasks(page, fixture.session.id);
      await cancelSession(page, fixture.session.id);
      await cleanupFixture(fixture);
    }
  }
});
