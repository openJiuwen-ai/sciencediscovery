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
 * Purpose: Verify real evolve and Idea Tree runs notify the background inbox, wake an idle Session once, show the result in the Desktop, and recover after an API restart.
 * Steps:
 *   1. Run a small real evolve search or Idea Tree research through the Desktop on the real model.
 *   2. Wait for the task to settle, then for one automaticWake Run carrying a background notificationDelivery for the task id.
 *   3. Confirm the wake Run completes with an assistant reply, and both the background notice and reply are persisted and shown in the Desktop.
 *   4. Restart the isolated API/Runner stack with restartRealApi() on the same data directory, reopen the Session, and verify the notice, reply, and single wake survive without another wake.
 * Environment: Isolated API/web, Runner and evolve services on Linux with bubblewrap.
 * Type: real
 * LLM: Live OpenAI-compatible provider configured by E2E_LLM_BASE_URL and E2E_LLM_MODEL.
 * WebSearch: none requested
 * PaperSources: none requested
 * MCP: none requested
 * OtherExternal: Configured live LLM endpoint.
 * Credentials: E2E_API_TOKEN, E2E_LLM_BASE_URL, E2E_LLM_MODEL, E2E_LLM_TOKEN.
 * CostSideEffects: Billable model calls for the design/research, evolve search or judge, and wake turn; temporary project, session, model and search are removed in finally.
 */
import { expect, type Page } from "@playwright/test";

import { openProjectSession, requireRealEnv, requireRealStack, sendUserMessage, test } from "./benchmark-support.ts";
import { api, DESKTOP_UI_TIMEOUT, desktopSendButton, desktopUi } from "./support.js";
import { apiBaseUrl, authorizationHeader } from "../../../test/e2e-auth.ts";
import { cancelActiveSessionRuns, cleanupJourney, createProjectAndSession } from "../../../test/helpers/journeys.ts";
import { getIdeaResearchView, listIdeaResearches } from "../../../test/helpers/idea-research-api.ts";
import { realModelApiVariant, realModelThinking } from "../../../test/helpers/real-model-thinking.ts";
import { restartRealApi } from "../../../test/helpers/desktop-real-stack.ts";
import {
  cleanupDesktopFixture,
  createDesktopFixture,
  sendMessage as sendDesktopMessage,
  waitForNewRun,
  type DesktopFixture,
  type DesktopRun,
} from "../../../test/helpers/desktop-evolve.ts";
import { positiveNumber } from "../../../test/helpers/deepresearchbench.ts";

const REAL_TAGS = [
  "@real",
  "@category:e2e",
  "@os:linux",
  "@arch:amd64",
  "@arch:arm64",
  "@model:real",
  "@tier:l4",
  "@sandbox:bubblewrap",
];

/** The time a restarted API must stay quiet before "no duplicate wake" is asserted. */
const POST_RESTART_QUIET_MS = 15_000;

/** A small judged task: one short sentence, four expansions, one worker. */
const EVOLVE_TASK = "写一段不超过 60 字的中文说明，解释为什么海水淡化反渗透膜需要定期清洗。"
  + "评分模式必须使用 llm_judge（由评分模型按下面的 rubric 按 0-10 打分），只做 4 次扩展、1 个 worker，尽快完成搜索。";
const EVOLVE_RUBRIC = "准确性：陈述符合反渗透膜结垢与清洗的基本事实，不编造数字。";
const EVOLVE_CONTINUATION = "请按上面的准确性 rubric 使用 llm_judge 评分模式，只做 4 次扩展、1 个 worker，完成余下检查点并启动搜索。";
const EVOLVE_TERMINAL = new Set(["succeeded", "budget_exhausted", "failed", "stopped"]);

const IDEA_TASK = "Skip literature retrieval. Explore low-cost iron catalysts for near-neutral water treatment, considering recovery and leaching.";
const IDEA_TERMINAL = ["completed", "interrupted", "paused", "ended", "budget_exhausted"];

interface NotificationRecord {
  id: string;
  sessionId: string;
  agentId: string;
  kind: "execution" | "timer" | "background";
  sourceId: string;
  message: string;
  createdAt: number;
  readAt?: number;
}

interface InboxRun {
  id: string;
  status: string;
  prompt?: string;
  automaticWake?: boolean;
  assistantMessageId?: string;
  createdAt?: string;
  notificationDelivery?: {
    sessionId: string;
    agentId: string;
    notifications?: NotificationRecord[];
  };
  error?: string;
  reason?: string;
}

interface ActivityDiagnostics {
  notifications?: NotificationRecord[];
  wakeGate?: { canWake?: boolean; generation?: number; sessionId?: string; stopped?: boolean };
  agents?: Array<{ agentId: string; sessionId?: string; stopped: boolean }>;
}

interface SessionMessage {
  id: string;
  role: string;
  kind?: string;
  content: string;
  runtimeNotice?: {
    backgrounds?: number;
    records?: Array<{ agentId: string; kind: string; sourceId: string; message: string }>;
  };
}

interface TranscriptSnapshot {
  messages: SessionMessage[];
  noticeId: string;
  replyId: string;
  replyContent: string;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function backgroundNotices(run: InboxRun, sourceId: string): NotificationRecord[] {
  return (run.notificationDelivery?.notifications ?? [])
    .filter((notice) => notice.kind === "background" && notice.sourceId === sourceId);
}

async function readRuns(page: Page, sessionId: string): Promise<InboxRun[]> {
  return api<InboxRun[]>(page, `/api/sessions/${encodeURIComponent(sessionId)}/runs`, { timeout: 15_000 });
}

async function readMessages(page: Page, sessionId: string): Promise<SessionMessage[]> {
  const detail = await api<{ messages?: SessionMessage[] }>(
    page,
    `/api/sessions/${encodeURIComponent(sessionId)}`,
    { timeout: 15_000 },
  );
  return detail.messages ?? [];
}

/** Poll until an automatic wake Run carries the background notice for `sourceId`. */
async function waitForBackgroundWakeRun(page: Page, sessionId: string, sourceId: string, timeoutMs: number): Promise<InboxRun> {
  const deadline = Date.now() + timeoutMs;
  let lastRuns: InboxRun[] = [];
  let last = "no run list read";
  while (Date.now() < deadline) {
    const runs = await readRuns(page, sessionId);
    lastRuns = runs;
    const wake = runs.find((run) => run.automaticWake === true && backgroundNotices(run, sourceId).length > 0);
    if (wake) return wake;
    last = `runs=${runs.length}; automaticWake=[${runs.filter((run) => run.automaticWake)
      .map((run) => `${run.id}:${run.status}:${(run.notificationDelivery?.notifications ?? []).map((notice) => `${notice.kind}:${notice.sourceId}`).join("|")}`)
      .join(", ")}]`;
    await sleep(2_000);
  }
  let diagnostics: ActivityDiagnostics = {};
  let diagnosticError: string | undefined;
  try {
    diagnostics = await api<ActivityDiagnostics>(page, `/api/sessions/${encodeURIComponent(sessionId)}/agent-activity`, { timeout: 15_000 });
  } catch (error) {
    diagnosticError = error instanceof Error ? error.message : String(error);
  }
  const runsDetail = (lastRuns.length ? lastRuns : await readRuns(page, sessionId).catch(() => [])).map((run) => ({
    id: run.id,
    status: run.status,
    automaticWake: run.automaticWake === true,
    createdAt: run.createdAt ?? null,
    notificationDelivery: (run.notificationDelivery?.notifications ?? []).map((notice) => ({
      kind: notice.kind,
      sourceId: notice.sourceId,
      createdAt: notice.createdAt,
      readAt: notice.readAt ?? null,
    })),
    ...(run.error ? { error: run.error } : {}),
  }));
  const inbox = (diagnostics.notifications ?? []).map((notice) => ({
    kind: notice.kind,
    sourceId: notice.sourceId,
    createdAt: notice.createdAt,
    readAt: notice.readAt ?? null,
  }));
  throw new Error(`no automatic wake run delivered the background notice for ${sourceId} within ${Math.round(timeoutMs / 1000)}s (`
    + `${last}; allRuns=${JSON.stringify(runsDetail)}; inbox=${JSON.stringify(inbox)}; `
    + `wakeGate=${JSON.stringify(diagnostics.wakeGate ?? null)}; agents=${JSON.stringify(diagnostics.agents ?? [])}`
    + `${diagnosticError ? `; diagnosticError=${diagnosticError}` : ""})`);
}

/** Wait for that wake Run itself to finish, naming its failure instead of a generic timeout. */
async function waitForWakeCompleted(page: Page, sessionId: string, wakeId: string, timeoutMs: number): Promise<InboxRun> {
  const deadline = Date.now() + timeoutMs;
  let lastStatus = "absent";
  while (Date.now() < deadline) {
    const runs = await readRuns(page, sessionId);
    const current = runs.find((run) => run.id === wakeId);
    if (!current) throw new Error(`wake run ${wakeId} disappeared from the session run list`);
    lastStatus = current.status;
    if (current.status === "completed") return current;
    if (["failed", "cancelled", "interrupted"].includes(current.status)) {
      throw new Error(`wake run ${wakeId} ended as "${current.status}"${current.error ? `: ${current.error}` : ""}`);
    }
    await sleep(2_000);
  }
  throw new Error(`wake run ${wakeId} did not complete within ${Math.round(timeoutMs / 1000)}s (status=${lastStatus})`);
}

/** Assert the wake Run's notice/context and the persisted notice plus assistant reply. */
function inspectWakeTranscript(messages: SessionMessage[], sourceId: string, wake: InboxRun): TranscriptSnapshot {
  const noticeRows = messages.filter((message) => message.kind === "wake_notice"
    && (message.runtimeNotice?.records ?? []).some((record) => record.kind === "background" && record.sourceId === sourceId));
  expect(noticeRows, `exactly one wake notice should carry the background completion for ${sourceId}`).toHaveLength(1);
  const noticeRow = noticeRows[0]!;
  const record = noticeRow.runtimeNotice!.records!.find((entry) => entry.kind === "background" && entry.sourceId === sourceId)!;
  expect(record.agentId).toBe("main");
  expect(record.message).toContain(sourceId);
  expect(noticeRow.runtimeNotice?.backgrounds).toBeGreaterThan(0);
  const reply = (wake.assistantMessageId === undefined ? undefined : messages.find((message) => message.id === wake.assistantMessageId))
    ?? messages.slice(messages.indexOf(noticeRow) + 1)
      .find((message) => message.role === "assistant" && (message.kind === undefined || message.kind === "message"));
  expect(reply, "the wake run should persist an assistant reply after its notice").toBeDefined();
  expect(reply!.role).toBe("assistant");
  expect(reply!.content.trim().length, "the wake reply should not be empty").toBeGreaterThan(0);
  return { messages, noticeId: noticeRow.id, replyId: reply!.id, replyContent: reply!.content };
}

/** The first readable word/character run of a reply, kept for matching the rendered markdown. */
function replyMarker(content: string): string | undefined {
  const plain = content.replace(/[^\p{L}\p{N}]+/gu, " ").trim();
  return plain.match(/[\p{L}\p{N}]{4,}/u)?.[0];
}

/** The Desktop renders the background notice and a non-empty assistant answer from the wake turn. */
async function expectDesktopBackgroundNotice(page: Page, replyContent: string): Promise<void> {
  const notice = page.locator(".is-background-notice");
  await expect(notice).toHaveCount(1, { timeout: DESKTOP_UI_TIMEOUT });
  await expect(notice.first()).toBeVisible();
  await expect(notice.first()).toContainText(/后台任务已完成|A background task finished/);
  const replies = page.locator(".conversation .message.assistant:not(.is-notice):not(.is-divider)");
  await expect(replies.last()).toBeVisible({ timeout: DESKTOP_UI_TIMEOUT });
  const rendered = (await replies.last().innerText()).trim();
  expect(rendered.length, "the Desktop should display the wake reply").toBeGreaterThan(0);
  const marker = replyMarker(replyContent);
  if (marker !== undefined) {
    expect(rendered, "the Desktop should display the persisted wake reply text").toContain(marker);
  }
}

/** Restart the real API, let the restarted dispatcher poll, and prove the wake is not reissued. */
async function assertSurvivesApiRestart(
  page: Page,
  fixture: { project: { id: string; name: string }; session: { id: string; projectId: string; title: string } },
  sourceId: string,
  before: { wakeId: string; transcript: TranscriptSnapshot },
): Promise<void> {
  const runsBefore = await readRuns(page, fixture.session.id);
  const knownRunIds = new Set(runsBefore.map((run) => run.id));
  const restarted = await restartRealApi();
  expect(restarted.newPid, "restartRealApi should start a replacement API process").not.toBe(restarted.oldPid);

  // Give the restarted dispatcher several ticks to scan the durable inbox.
  await sleep(POST_RESTART_QUIET_MS);

  const runsAfter = await readRuns(page, fixture.session.id);
  const wakes = runsAfter.filter((run) => run.automaticWake === true && backgroundNotices(run, sourceId).length > 0);
  expect(wakes.map((run) => run.id), "the restarted API must not deliver the same notice twice").toEqual([before.wakeId]);
  expect(runsAfter.some((run) => !knownRunIds.has(run.id)), "the restarted API must not queue another run").toBe(false);

  const messagesAfter = await readMessages(page, fixture.session.id);
  const wakeAfter = runsAfter.find((run) => run.id === before.wakeId);
  expect(wakeAfter, "the original wake run should survive the API restart").toBeDefined();
  const transcriptAfter = inspectWakeTranscript(messagesAfter, sourceId, wakeAfter!);
  expect(transcriptAfter.noticeId).toBe(before.transcript.noticeId);
  expect(transcriptAfter.replyId).toBe(before.transcript.replyId);
  expect(transcriptAfter.replyContent).toBe(before.transcript.replyContent);

  await openProjectSession(page, fixture);
  await expectDesktopBackgroundNotice(page, before.transcript.replyContent);
}

test.describe("Background completion wake for evolve and Idea Tree", () => {
  test.beforeEach(() => {
    if (process.env.CI_ALLOW_REAL !== "1" && process.env.E2E_REAL !== "1") {
      throw new Error("BLOCKED: explicitly set E2E_REAL=1 or CI_ALLOW_REAL=1 before real execution");
    }
  });

  test("R3: real evolve run completes, wakes the Agent with a background notice, and recovers after API restart", {
    tag: [...REAL_TAGS],
  }, async ({ page }, info) => {
    const budget = positiveNumber("E2E_EVOLVE_RUN_TIMEOUT_MS", 7_200_000);
    test.setTimeout(budget + 1_800_000);
    const deadline = Date.now() + budget;
    await requireRealStack(info);
    requireRealEnv(info, "E2E_LLM_BASE_URL", "E2E_LLM_MODEL", "E2E_LLM_TOKEN");
    const thinking = realModelThinking();

    let fixture: DesktopFixture | undefined;
    let searches: any[] = [];
    let designRunId = "";
    try {
      fixture = await createDesktopFixture(page, {
        name: "Background completion evolve",
        model: { apiVariant: realModelApiVariant(), ...thinking },
        session: thinking,
      });
      const sessionPath = `/api/sessions/${encodeURIComponent(fixture.session.id)}`;
      const searchList = `/api/evolve/runs?sessionId=${encodeURIComponent(fixture.session.id)}`;
      await openProjectSession(page, fixture);

      await desktopUi("submit a small real evolve design", async () => {
        const area = page.locator("#composer-textarea");
        await expect(area).toBeVisible({ timeout: 30_000 });
        await area.fill(`/evolve-design --no-confirm ${EVOLVE_TASK}\n\n评分标准（冻结的 rubric）：\n${EVOLVE_RUBRIC}`);
        await area.press("Enter");

        const dialog = page.locator(".evolve-create");
        await expect(dialog).toContainText("新建程序演进实验", { timeout: 60_000 });
        await expect(dialog.getByLabel("任务描述")).toHaveValue(/反渗透膜/u);
        await expect(dialog.getByRole("switch", { name: "检查点需要人工确认" })).not.toBeChecked();
        const start = dialog.getByRole("button", { name: "填入输入框" });
        const readyDeadline = Date.now() + 90_000;
        while (Date.now() < readyDeadline && !(await start.isEnabled().catch(() => false))) {
          await page.waitForTimeout(1_000);
        }
        if (!(await start.isEnabled().catch(() => false))) {
          const banner = dialog.locator(".evolve-create-runtime");
          if (await banner.isVisible().catch(() => false)) {
            const details = banner.getByRole("button", { name: "查看详情" });
            if (await details.isVisible().catch(() => false)) await details.click();
            const prepare = page.getByRole("button", { name: "准备运行时" });
            if (await prepare.isVisible().catch(() => false)) await prepare.click();
            const close = page.locator(".evolve-runtime-dialog .modal-footer").getByRole("button", { name: "关闭" });
            if (await close.isVisible().catch(() => false)) await close.click();
          }
        }
        await expect(start).toBeEnabled({ timeout: 15 * 60_000 });
        await start.click();
        await expect(dialog).toBeHidden({ timeout: 60_000 });
        await expect(area).toHaveValue(/反渗透膜/u);
        await expect(page.locator(".composer-command")).toContainText("/evolve-design");
        await expect(page.locator(".composer-command")).toContainText("--no-confirm");
        const before = new Set((await api<DesktopRun[]>(page, `${sessionPath}/runs`)).map((run) => run.id));
        await area.press("Enter");
        const designRun = await waitForNewRun(page, fixture!.session.id, before);
        designRunId = designRun.id;
      });

      // Wait for the design turn to create the real evolve search.
      let nudge = 0;
      let completedSince = 0;
      while (Date.now() < deadline) {
        const runs = await api<DesktopRun[]>(page, `${sessionPath}/runs`);
        searches = await api<any[]>(page, searchList);
        if (searches.length > 0) break;
        const current = runs.find((run) => run.id === designRunId) ?? runs.at(-1);
        if (current?.status === "failed" || current?.status === "cancelled") {
          throw new Error(`the evolve design ended ${current.status} before creating a search: ${String((current as any).error ?? "")}`);
        }
        const active = runs.some((run) => run.status === "queued" || run.status === "running" || run.status === "blocked");
        if (current?.status === "completed" && !active) {
          completedSince ||= Date.now();
          if (Date.now() - completedSince > 20_000) {
            if (nudge++ >= 2) throw new Error("no real evolve search started after two continuations");
            const next = await sendDesktopMessage(page, fixture.session.id, EVOLVE_CONTINUATION);
            designRunId = next.id;
            completedSince = 0;
          }
        } else {
          completedSince = 0;
        }
        await page.waitForTimeout(10_000);
      }
      expect(searches.length, "the design must create a real evolve search").toBeGreaterThan(0);
      const search = [...searches].sort((left, right) => String(left.createdAt).localeCompare(String(right.createdAt))).at(-1)!;

      // Wait for the background search to reach a normal terminal status.
      const searchDeadline = Date.now() + Math.max(60_000, deadline - Date.now());
      let settled: any;
      while (Date.now() < searchDeadline) {
        searches = await api<any[]>(page, searchList);
        settled = searches.find((run) => run.id === search.id) ?? settled;
        if (settled?.status === "failed" || settled?.status === "stopped") {
          throw new Error(`real evolve search ${search.id} ended as "${settled.status}"${settled.error ? `: ${settled.error}` : ""}`);
        }
        if (EVOLVE_TERMINAL.has(settled?.status)) break;
        await page.waitForTimeout(10_000);
      }
      expect(settled?.status, "the real evolve search should finish normally").toMatch(/^(succeeded|budget_exhausted)$/);

      // The search's own id is the background inbox source; one idle Session wake carries it.
      // A design turn that is still wrapping up holds the wake until it ends, so
      // the wait covers the remaining design budget plus the wake's own turn.
      const wakeTimeout = Math.max(600_000, deadline + 900_000 - Date.now());
      const wake = await waitForBackgroundWakeRun(page, fixture.session.id, search.id, wakeTimeout);
      expect(backgroundNotices(wake, search.id)[0]!.message).toContain(search.id);
      expect(wake.notificationDelivery?.agentId).toBe("main");
      expect(wake.prompt, "the wake prompt should carry the retained background notice").toContain(search.id);
      const completedWake = await waitForWakeCompleted(page, fixture.session.id, wake.id, 600_000);
      const transcript = inspectWakeTranscript(await readMessages(page, fixture.session.id), search.id, completedWake);

      // Desktop displays the notice and result before the API is restarted.
      await openProjectSession(page, fixture);
      await expectDesktopBackgroundNotice(page, transcript.replyContent);

      // The API restart preserves the notice, session and reply and does not wake twice.
      await assertSurvivesApiRestart(page, fixture, search.id, { wakeId: wake.id, transcript });
    } finally {
      if (fixture) {
        const searchesNow = await api<any[]>(page, `/api/evolve/runs?sessionId=${encodeURIComponent(fixture.session.id)}`).catch(() => searches);
        for (const current of searchesNow) {
          if (["pending", "running"].includes(String(current?.status))) {
            await api(page, `/api/evolve/runs/${encodeURIComponent(current.id)}/stop`, { method: "POST", timeout: 15_000 }).catch(() => undefined);
          }
        }
        await cancelActiveSessionRuns({ request: page.request }, fixture.session.id).catch((error) => {
          console.warn(`[background-completion-engine] session shutdown failed: ${error instanceof Error ? error.message : String(error)}`);
        });
        await cleanupDesktopFixture(fixture).catch((error) => {
          console.warn(`[background-completion-engine] cleanup failed: ${error instanceof Error ? error.message : String(error)}`);
        });
      }
    }
  });

  test("R4: real Idea Tree research completes, wakes the Agent with a background notice, and recovers after API restart", {
    tag: [...REAL_TAGS],
  }, async ({ page }, info) => {
    const CREATE_BUDGET_MS = 600_000;
    const TERMINAL_BUDGET_MS = 1_800_000;
    const STALL_MS = 900_000;
    test.setTimeout(4_200_000);
    const real = requireRealEnv(info, "E2E_LLM_BASE_URL", "E2E_LLM_MODEL", "E2E_LLM_TOKEN");
    await requireRealStack(info);
    const headers = authorizationHeader();
    let fixture: Awaited<ReturnType<typeof createProjectAndSession>> | undefined;
    let researchId = "";
    const read = async () => listIdeaResearches(page.request, fixture!.session.id, { headers, timeout: 10_000, maxRetries: 2 });
    const summaryById = async () => (await read()).find((entry: any) => entry.research.id === researchId);
    const viewById = async () => {
      const summary = await summaryById();
      return summary === undefined ? undefined
        : await getIdeaResearchView(page.request, fixture!.session.id, summary.research.id, { headers, timeout: 10_000, maxRetries: 2 });
    };
    try {
      fixture = await createProjectAndSession(page, {
        approvalMode: "always_allow",
        model: {
          apiToken: real.E2E_LLM_TOKEN!,
          baseUrl: real.E2E_LLM_BASE_URL!,
          model: real.E2E_LLM_MODEL!,
          name: `Idea Tree background ${Date.now()}`,
          apiVariant: realModelApiVariant(),
          ...realModelThinking(),
        },
        projectName: `Idea Tree background ${Date.now()}`,
        sessionTitle: "Background completion research",
      });
      const settings = await page.request.patch(`${apiBaseUrl()}/api/sessions/${fixture.session.id}`, {
        headers,
        data: { ideaTreeOverride: { templateId: "water-treatment-materials/v1", explorationIntensity: "quick" } },
      });
      expect(settings.ok()).toBe(true);

      await openProjectSession(page, fixture);
      const prompt = `/idea-tree ${IDEA_TASK}`;
      await desktopUi("confirm Idea Tree parameters and seed the research draft", async () => {
        const timeout = DESKTOP_UI_TIMEOUT;
        const box = page.locator("#composer-textarea");
        await box.fill(prompt, { timeout });
        await desktopSendButton(page).click({ timeout });
        const parameters = page.getByRole("dialog", { name: /^(Idea Tree parameters|研究思路树参数)$/ });
        await parameters.getByRole("button", { name: /^(Confirm|确定)$/, exact: true }).click({ timeout });
        await expect(parameters).toBeHidden({ timeout });
        await expect(page.locator(".composer-command-text")).toHaveText("/idea-tree", { timeout });
        await expect(box).toHaveValue(IDEA_TASK, { timeout });
      });

      const existingIds = new Set((await read()).map((entry: any) => entry.research.id));
      const submitted = await sendUserMessage(page, fixture.session.id, prompt, { seeded: true });
      const latestRun = async () => {
        const response = await page.request.get(`${apiBaseUrl()}/api/sessions/${fixture!.session.id}/runs`, { headers, timeout: 10_000, maxRetries: 2 });
        const body = await response.json();
        return Array.isArray(body) ? body.find((entry: any) => entry.id === submitted.id) : undefined;
      };
      let run: any;
      try {
        await expect.poll(async () => {
          const started = (await read()).filter((entry: any) => !existingIds.has(entry.research.id));
          if (started.length > 0) return started.length;
          run = await latestRun();
          if (run && ["failed", "cancelled", "blocked"].includes(run.status)) {
            throw new Error(`run ${run.id} ended as "${run.status}"${run.reason ? `: ${run.reason}` : run.error ? `: ${run.error}` : ""} without starting a research`);
          }
          return 0;
        }, { timeout: CREATE_BUDGET_MS, intervals: [2_000, 5_000, 10_000], message: "the command should start exactly one new research" }).toBe(1);
      } catch (failure) {
        throw new Error(`no research was created in ${CREATE_BUDGET_MS / 1000}s: run=${run?.id ?? "none"} status=${run?.status ?? "?"} error=${run?.error ?? "none"} reason=${run?.reason ?? "none"}`, { cause: failure });
      }
      const created = (await read()).find((entry: any) => !existingIds.has(entry.research.id));
      expect(created, "the created research should be listed").toBeDefined();
      researchId = created!.research.id;
      await expect(page.locator(".idea-run-card")).toHaveCount(1, { timeout: 60_000 });

      // Wait for a terminal state; a stalled engine fails with its state instead of the whole budget.
      let last: any;
      let mark = "";
      let movedAt = Date.now();
      const progressOf = (view: any) => {
        const seen = view?.research;
        if (!seen) return "absent";
        return [seen.status, seen.phase, seen.round, seen.batchCompleted, seen.tokens, (seen.activities ?? []).length].join("|");
      };
      try {
        await expect.poll(async () => {
          last = await summaryById();
          const seen = last?.research;
          if (seen && IDEA_TERMINAL.includes(seen.status)) return seen.status;
          const now = progressOf(last);
          if (now !== mark) { mark = now; movedAt = Date.now(); }
          if (Date.now() - movedAt > STALL_MS) {
            throw new Error(`research ${researchId} stopped progressing: status=${seen?.status ?? "absent from the list"} phase=${seen?.phase ?? "?"} round=${seen?.round ?? "?"} tokens=${seen?.tokens ?? "?"} for ${Math.round((Date.now() - movedAt) / 1000)}s`);
          }
          return null;
        }, { timeout: TERMINAL_BUDGET_MS, intervals: [5_000, 10_000, 15_000], message: "the research should settle in a terminal status" }).not.toBeNull();
      } catch (failure) {
        const seen = last?.research;
        throw new Error(`research ${researchId} never settled: status=${seen?.status ?? "absent from the list"} phase=${seen?.phase ?? "?"} round=${seen?.round ?? "?"} tokens=${seen?.tokens ?? "?"} reason=${seen?.reason ?? "none"}`, { cause: failure });
      }
      const { research } = (await viewById())!;
      expect(research.status, `research settled as "${research.status}"${research.reason ? `: ${research.reason}` : ""}`).toBe("completed");

      // The research id is the background inbox source; one idle Session wake carries it.
      const wake = await waitForBackgroundWakeRun(page, fixture.session.id, researchId, 600_000);
      expect(backgroundNotices(wake, researchId)[0]!.message).toContain(researchId);
      expect(wake.notificationDelivery?.agentId).toBe("main");
      expect(wake.prompt, "the wake prompt should carry the retained background notice").toContain(researchId);
      const completedWake = await waitForWakeCompleted(page, fixture.session.id, wake.id, 600_000);
      const transcript = inspectWakeTranscript(await readMessages(page, fixture.session.id), researchId, completedWake);

      // Desktop displays the notice and result before the API is restarted.
      await openProjectSession(page, fixture);
      await expectDesktopBackgroundNotice(page, transcript.replyContent);

      // The API restart preserves the notice, session and reply and does not wake twice.
      await assertSurvivesApiRestart(page, fixture, researchId, { wakeId: wake.id, transcript });
    } finally {
      if (fixture) {
        if (researchId) {
          await page.request.post(`${apiBaseUrl()}/api/sessions/${encodeURIComponent(fixture.session.id)}/idea-tree/research`, {
            headers: { ...headers, "content-type": "application/json" },
            data: { operation: "end", researchId },
            timeout: 15_000,
          }).catch(() => undefined);
        }
        await cleanupJourney(page, fixture);
      }
    }
  });
});
