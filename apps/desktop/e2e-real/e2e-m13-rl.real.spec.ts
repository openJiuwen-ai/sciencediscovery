// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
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
 * Purpose: M13 real-LLM supplement: prove real-model Bot memory proposal/approval, deny-then-approve lifecycle and
 *   cross-Session recall, plus a real literature MCP tool call whose Evidence card resolves a source paper.
 * Steps:
 *   1. With real credentials and a real Hyperbot backend whose connection, owner credential and Bot binding are usable,
 *      ask the real model to propose a Bot memory note containing a unique code, approve the card once, and recall the
 *      code in the same Session, a new Session, and a new Session after an app restart.
 *   2. Ask the real model to propose another unique code, deny the approval, verify the denied code is not recalled in
 *      a new Session and that the settled card cannot be replayed; then propose a second code, approve it once, and
 *      verify after reload/restart that only the approved code is recalled.
 *   3. Enable a ready, reachable literature MCP source and the scientific memory, ask the real model for a concrete paper,
 *      verify its successful MCP search invocation and declared Evidence-cited report, compare the Evidence card source
 *      paper title/URL with the returned record, and reopen it after reload.
 * Environment: Desktop Playwright entry proxied to an isolated real stack at E2E_BASE_URL with a healthy Runner; Bot
 *   memory cases require the Hyperbot executor and an owner credential, otherwise they skip as BLOCKED.
 * Type: real
 * LLM: Live OpenAI-compatible generator through E2E_LLM_BASE_URL/E2E_LLM_MODEL/E2E_LLM_TOKEN; never mocked.
 * WebSearch: none; the literature case uses only the enabled scientific literature connector.
 * PaperSources: built-in PubMed or arXiv MCP source (PubMed preferred) for E2E-M13-RL-03; source must be ready and reachable.
 * MCP: Hyperbot native Bot memory tools (propose_bot_memory/search_bot_memory) for RL-01/02; mcp__pubmed__search or
 *   mcp__arxiv__search plus the platform citation tools for RL-03.
 * OtherExternal: Configured LLM endpoint, local ScienceDiscovery API/Runner, and the public PubMed/arXiv metadata API
 *   and article URL reachability probe in RL-03.
 * Credentials: E2E_API_TOKEN, E2E_LLM_BASE_URL/E2E_LLM_MODEL/E2E_LLM_TOKEN (never printed); the Hyperbot owner
 *   credential lives in the API process and is neither read nor printed by this spec.
 * CostSideEffects: Billable real model calls; owned Projects/Sessions/model profiles are removed in finally. RL-01/02
 *   write unique-code Bot memory notes on the stack's Bot; isolated CI/installer dataDir is discarded after the run.
 *
 * Case coverage for M13 real-llm supplement (正/态):
 *   implemented: E2E-M13-RL-01 (M13-04 / 正 / P0), E2E-M13-RL-02 (M13-04 / 态 / P0), E2E-M13-RL-03 (M13-02 / 正 / P1)
 *   existing real cases E2E-M13-12/22/45/53 remain in e2e-m13.real.spec.ts; E2E-M13-01 remains covered elsewhere.
 *   pending dimensions (not implemented in this change): 并 / 故 / 权 / 存
 */
import { randomUUID } from "node:crypto";

import {
  expect,
  type Browser,
  type BrowserContext,
  type Locator,
  type Page,
} from "@playwright/test";

import type { McpInvocation } from "@sciencediscovery/schema";
import { requireRealEnv, requireRealStack, test } from "./benchmark-support.ts";
import { openSession, skipReal } from "./support.ts";
import {
  API_ORIGIN,
  api,
  cleanupDesktopFixture,
  createDesktopFixture,
  sendMessage,
  type DesktopFixture,
} from "../../../test/helpers/desktop-evolve.ts";
import { waitForRunTerminal } from "../../../test/helpers/journeys.ts";
import { authorizationHeader } from "../../../test/e2e-auth.ts";
import { realModelApiVariant, realModelThinking } from "../../../test/helpers/real-model-thinking.ts";
import {
  artifactVersionContent,
  assertNoCredentialExposure,
  assistantAnswer,
  createSessionInProject,
  HYPERBOT_PROPOSE_RESOURCE,
  latestArtifactVersion,
  listArtifacts,
  listPermissionRequests,
  openFreshDesktopPage,
  readRun,
  requireHyperbotMemoryCapability,
  setSessionApprovalMode,
  skipBlocked,
  waitForCitedReport,
  waitForPendingBotMemoryProposal,
  watchPermissionDecisions,
  type ArtifactVersionRow,
  type McpRecordRow,
  type PermissionRequestRow,
} from "./m13-rl-helpers.ts";

const REAL_TAGS = [
  "@real",
  "@category:e2e",
  "@os:linux",
  "@arch:amd64",
  "@arch:arm64",
  "@model:real",
  "@tier:l4",
  "@sandbox:bubblewrap",
] as const;

const BOT_MEMORY_01_PREFIX = "M13BOTMEM01-";
const BOT_MEMORY_02_PREFIX = "M13BOTMEM02-";
const REPORT_NAME = "m13_literature_evidence.md";

test.beforeEach(async ({}, info) => {
  if (process.env.CI_ALLOW_REAL !== "1" && process.env.E2E_REAL !== "1") {
    skipReal(info, "BLOCKED", "set E2E_REAL=1 or CI_ALLOW_REAL=1 to opt in to real execution");
  }
});

function rememberPrompt(code: string): string {
  return [
    "Long-term memory request: save a note with your Bot memory tool propose_bot_memory.",
    `The note text must contain this exact verification code: ${code}`,
    "Call propose_bot_memory once, with the exact code in the note text. Do not call other tools and do not use web search.",
    "After the approval is resolved, reply briefly about the outcome.",
    "If the approval is denied, do not retry the proposal; simply reply that the note was not saved.",
  ].join("\n");
}

function sameSessionRecallPrompt(): string {
  return "You just handled a long-term memory note. Reply with the exact verification code from that note, and nothing else.";
}

function newSessionRecallPrompt(prefix: string): string {
  return [
    `Use your Bot memory (for example search_bot_memory or your saved-memory recall) to look up any long-term note containing a verification code that starts with ${prefix}.`,
    "List the exact full codes you find, one per line. If no such saved note exists, reply exactly NONE.",
    "Do not use web search and do not call any other tools.",
  ].join("\n");
}

function cardForProposal(page: Page): Locator {
  return page.locator(".permission-card").filter({ hasText: "propose_bot_memory" });
}

async function approveOnce(
  page: Page,
  watcher: ReturnType<typeof watchPermissionDecisions>,
  request: PermissionRequestRow,
): Promise<void> {
  const cards = cardForProposal(page);
  await expect(cards.first()).toBeVisible({ timeout: 60_000 });
  await expect(cards.first()).toContainText(HYPERBOT_PROPOSE_RESOURCE);
  const button = cards.first().getByRole("button", { name: /^(仅允许一次|Allow once)$/u });
  await expect(button).toBeEnabled();
  expect(watcher.posts.filter((post) => post.id === request.id), "no decision is submitted before the click")
    .toHaveLength(0);
  await button.click();
  await expect(cards).toHaveCount(0, { timeout: 30_000 });
  await expect.poll(() => watcher.posts.filter((post) => post.id === request.id).length, { timeout: 30_000 }).toBe(1);
  expect(watcher.posts.find((post) => post.id === request.id)?.body).toEqual({ decision: "allow_once" });
}

async function denyOnce(
  page: Page,
  watcher: ReturnType<typeof watchPermissionDecisions>,
  request: PermissionRequestRow,
): Promise<void> {
  const cards = cardForProposal(page);
  await expect(cards.first()).toBeVisible({ timeout: 60_000 });
  await expect(cards.first()).toContainText(HYPERBOT_PROPOSE_RESOURCE);
  const button = cards.first().getByRole("button", { name: /^(拒绝|Deny)$/u });
  await expect(button).toBeEnabled();
  expect(watcher.posts.filter((post) => post.id === request.id), "no decision is submitted before the click")
    .toHaveLength(0);
  await button.click();
  await expect(cards).toHaveCount(0, { timeout: 30_000 });
  await expect.poll(() => watcher.posts.filter((post) => post.id === request.id).length, { timeout: 30_000 }).toBe(1);
  expect(watcher.posts.find((post) => post.id === request.id)?.body).toEqual({ decision: "deny" });
}

async function assertNoCredentialLeak(
  page: Page,
  fixture: DesktopFixture,
  sessionIds: string[],
  extraContext: BrowserContext | undefined,
  consoleLines: string[],
): Promise<void> {
  assertNoCredentialExposure(await page.locator("body").innerText(), "desktop screen text");
  assertNoCredentialExposure(consoleLines.join("\n"), "desktop console log");
  for (const sessionId of sessionIds) {
    const detail = await api<unknown>(page, `/api/sessions/${encodeURIComponent(sessionId)}`);
    assertNoCredentialExposure(JSON.stringify(detail), `Session ${sessionId} payload`);
  }
  const permissions = await listPermissionRequests(page, fixture.session.id);
  assertNoCredentialExposure(JSON.stringify(permissions), "permission request payload");
  if (extraContext !== undefined) {
    for (const fresh of extraContext.pages()) {
      assertNoCredentialExposure(await fresh.locator("body").innerText(), "restarted desktop screen text");
    }
  }
}

test("E2E-M13-RL-01 a real model proposes Bot memory, approval is submitted once, and the code is recalled across Sessions and after restart", {
  tag: [...REAL_TAGS],
}, async ({ page, journey, browser }, info) => {
  test.setTimeout(28 * 60_000);
  journey.scenario({
    goal: "Ask a real model to save a unique verification code in Bot memory, approve the proposal once, and recall it "
      + "in the same Session, a new Session, and after restarting the app.",
    preconditions: [
      "CI_ALLOW_REAL=1 and E2E_LLM_* credentials are set",
      "Isolated real stack with an enabled, configured Hyperbot executor, Bot binding and owner credential",
      "Desktop entry on 4176 proxied to the stack",
    ],
  });
  const code = `${BOT_MEMORY_01_PREFIX}${randomUUID()}`;
  const watcher = watchPermissionDecisions(page);
  const sessionIds: string[] = [];
  const consoleLines: string[] = [];
  page.on("console", (message) => consoleLines.push(message.text()));
  const runTimeout = 10 * 60_000;
  let fixture: DesktopFixture | undefined;
  let restartedContext: BrowserContext | undefined;
  let proposal: PermissionRequestRow | undefined;
  let rememberRunId = "";
  try {
    await journey.step("Gate the real stack, real model and Hyperbot Bot memory capability", "The stack, model credentials "
      + "and Hyperbot connection (including owner credential and Bot binding) are usable; otherwise the case is BLOCKED.", async () => {
      requireRealEnv(info, "E2E_API_TOKEN", "E2E_LLM_BASE_URL", "E2E_LLM_MODEL", "E2E_LLM_TOKEN");
      await requireRealStack(info);
      await requireHyperbotMemoryCapability(page, info);
    });

    await journey.step("Open an owned Session whose approval cards are required", "The Session uses the real model and "
      + "parks real tool approvals instead of auto-approving them.", async () => {
      const thinking = realModelThinking();
      fixture = await createDesktopFixture(page, {
        model: { apiVariant: realModelApiVariant(), ...thinking },
        name: `M13 bot memory real ${Date.now()}`,
        session: thinking,
      });
      sessionIds.push(fixture.session.id);
      await setSessionApprovalMode(page, fixture.session.id, "ask_for_dangerous");
      await openSession(page, fixture);
    });

    await journey.step("The real model proposes a Bot memory note and the run waits on one approval card", "A pending "
      + "propose_bot_memory request exists from the real model, the run is blocked, and no decision was sent.", async () => {
      const run = await sendMessage(page, fixture!.session.id, rememberPrompt(code));
      rememberRunId = run.id;
      proposal = await waitForPendingBotMemoryProposal(page, fixture!.session.id);
      expect(proposal.resource).toBe(HYPERBOT_PROPOSE_RESOURCE);
      await expect.poll(async () => (await readRun(page, fixture!.session.id, run.id)).status, { timeout: 30_000 })
        .toBe("blocked");
      const card = cardForProposal(page).first();
      await expect(card).toBeVisible({ timeout: 60_000 });
      await expect(card).toContainText(HYPERBOT_PROPOSE_RESOURCE);
      await expect(card.getByRole("button", { name: /^(仅允许一次|Allow once)$/u })).toBeEnabled();
      expect(watcher.posts.filter((post) => post.id === proposal!.id), "no decision is sent while the card waits")
        .toHaveLength(0);
      info.annotations.push({ type: "m13-bot-memory-proposal", description: `pending ${proposal!.id} for ${proposal!.resource}` });
    });

    await journey.step("Approve the proposal once and wait for the real run to finish", "Exactly one allow_once decision "
      + "is submitted for the pending request, the card disappears, and the run completes.", async () => {
      await approveOnce(page, watcher, proposal!);
      const terminal = await waitForRunTerminal(page, fixture!.session.id, rememberRunId, runTimeout);
      expect(terminal.status, terminal.error ?? "the memory proposal run should complete").toBe("completed");
      expect(watcher.posts.filter((post) => post.id === proposal!.id)).toHaveLength(1);
      const settled = (await listPermissionRequests(page, fixture!.session.id))
        .find((request) => request.id === proposal!.id);
      expect(settled?.state).toBe("allowed");
      expect(settled?.decision).toBe("allowed");
      await expect(cardForProposal(page)).toHaveCount(0);
    });

    await journey.step("A follow-up turn in the same Session recalls the approved code", "The real model repeats the "
      + "unique code from the memory note.", async () => {
      const run = await sendMessage(page, fixture!.session.id, sameSessionRecallPrompt());
      const terminal = await waitForRunTerminal(page, fixture!.session.id, run.id, runTimeout);
      expect(terminal.status, terminal.error ?? "the same-Session recall should complete").toBe("completed");
      expect(await assistantAnswer(page, fixture!.session.id, run.id)).toContain(code);
    });

    await journey.step("A new Session in the same Project recalls the code from Bot memory", "With no code in the new "
      + "Session history, the real model still answers with the exact approved code.", async () => {
      const session = await createSessionInProject(
        page, fixture!.project, fixture!.model!.id, `M13 bot memory recall ${Date.now()}`, realModelThinking(),
      );
      sessionIds.push(session.id);
      await openSession(page, { project: fixture!.project, session });
      const run = await sendMessage(page, session.id, newSessionRecallPrompt(BOT_MEMORY_01_PREFIX));
      const terminal = await waitForRunTerminal(page, session.id, run.id, runTimeout);
      expect(terminal.status, terminal.error ?? "the cross-Session recall should complete").toBe("completed");
      expect(await assistantAnswer(page, session.id, run.id)).toContain(code);
    });

    await journey.step("After an app restart a fresh Session still recalls the code", "A new desktop renderer process "
      + "over the same stack creates another Session and recalls the exact code from persisted Bot memory.", async () => {
      const origin = new URL(page.url()).origin;
      const restarted = await openFreshDesktopPage(browser, origin);
      restartedContext = restarted.context;
      restarted.page.on("console", (message) => consoleLines.push(message.text()));
      info.annotations.push({ type: "application-restart", description: "fresh browser context against the same stack" });
      const session = await createSessionInProject(
        restarted.page, fixture!.project, fixture!.model!.id,
        `M13 bot memory after restart ${Date.now()}`, realModelThinking(),
      );
      sessionIds.push(session.id);
      await openSession(restarted.page, { project: fixture!.project, session });
      const run = await sendMessage(restarted.page, session.id, newSessionRecallPrompt(BOT_MEMORY_01_PREFIX));
      const terminal = await waitForRunTerminal(restarted.page, session.id, run.id, runTimeout);
      expect(terminal.status, terminal.error ?? "the post-restart recall should complete").toBe("completed");
      expect(await assistantAnswer(restarted.page, session.id, run.id)).toContain(code);
    });

    await journey.step("No configured credential appears on screen or in Session/approval payloads", "The rendered text, "
      + "Session details and permission-request payloads contain none of the configured token values.", async () => {
      await assertNoCredentialLeak(page, fixture!, sessionIds, restartedContext, consoleLines);
    });
  } finally {
    watcher.dispose();
    await restartedContext?.close().catch(() => undefined);
    await cleanupDesktopFixture(fixture);
  }
});

test("E2E-M13-RL-02 denied Bot memory is not written or recalled, a later approved proposal is recalled, and stale cards do not replay", {
  tag: [...REAL_TAGS],
}, async ({ page, journey, browser }, info) => {
  test.setTimeout(28 * 60_000);
  journey.scenario({
    goal: "Deny a real model's Bot memory proposal, see that the code is not recalled in a new Session, then approve a "
      + "new proposal for another code and verify only the approved code is recalled after reload and restart.",
    preconditions: [
      "CI_ALLOW_REAL=1 and E2E_LLM_* credentials are set",
      "Isolated real stack with an enabled, configured Hyperbot executor, Bot binding and owner credential",
      "Desktop entry on 4176 proxied to the stack",
    ],
  });
  const deniedCode = `${BOT_MEMORY_02_PREFIX}A-${randomUUID()}`;
  const approvedCode = `${BOT_MEMORY_02_PREFIX}B-${randomUUID()}`;
  const watcher = watchPermissionDecisions(page);
  const sessionIds: string[] = [];
  const consoleLines: string[] = [];
  page.on("console", (message) => consoleLines.push(message.text()));
  const runTimeout = 10 * 60_000;
  let fixture: DesktopFixture | undefined;
  let restartedContext: BrowserContext | undefined;
  let deniedRequest: PermissionRequestRow | undefined;
  let approvedRequest: PermissionRequestRow | undefined;
  try {
    await journey.step("Gate the real stack, real model and Hyperbot Bot memory capability", "The stack, model credentials "
      + "and Hyperbot connection (including owner credential and Bot binding) are usable; otherwise the case is BLOCKED.", async () => {
      requireRealEnv(info, "E2E_API_TOKEN", "E2E_LLM_BASE_URL", "E2E_LLM_MODEL", "E2E_LLM_TOKEN");
      await requireRealStack(info);
      await requireHyperbotMemoryCapability(page, info);
    });

    await journey.step("Open an owned Session whose approval cards are required", "The Session uses the real model and "
      + "parks real tool approvals instead of auto-approving them.", async () => {
      const thinking = realModelThinking();
      fixture = await createDesktopFixture(page, {
        model: { apiVariant: realModelApiVariant(), ...thinking },
        name: `M13 bot memory deny state ${Date.now()}`,
        session: thinking,
      });
      sessionIds.push(fixture.session.id);
      await setSessionApprovalMode(page, fixture.session.id, "ask_for_dangerous");
      await openSession(page, fixture);
    });

    await journey.step("The real model proposes the first code and the user denies the card", "Exactly one deny decision "
      + "is submitted, the request settles denied, and the run completes without saving the memory.", async () => {
      const run = await sendMessage(page, fixture!.session.id, rememberPrompt(deniedCode));
      deniedRequest = await waitForPendingBotMemoryProposal(page, fixture!.session.id);
      expect(deniedRequest.resource).toBe(HYPERBOT_PROPOSE_RESOURCE);
      await expect.poll(async () => (await readRun(page, fixture!.session.id, run.id)).status, { timeout: 30_000 })
        .toBe("blocked");
      await denyOnce(page, watcher, deniedRequest);
      const terminal = await waitForRunTerminal(page, fixture!.session.id, run.id, runTimeout);
      expect(terminal.status, terminal.error ?? "the denied proposal run should complete").toBe("completed");
      expect(watcher.posts.filter((post) => post.id === deniedRequest!.id)).toHaveLength(1);
      const settled = (await listPermissionRequests(page, fixture!.session.id))
        .find((request) => request.id === deniedRequest!.id);
      expect(settled?.state).toBe("denied");
      expect(settled?.decision).toBe("denied");
      await expect(cardForProposal(page)).toHaveCount(0);
    });

    await journey.step("Reloading keeps the denied card settled and a stale decision is refused", "No card revives, a "
      + "late allow_once on the settled request answers 409 PERMISSION_ALREADY_RESOLVED, and the request stays denied.", async () => {
      await openSession(page, fixture!);
      await expect(page.locator(".permission-card")).toHaveCount(0);
      const stale = await page.request.post(
        `${API_ORIGIN}/api/permission-requests/${encodeURIComponent(deniedRequest!.id)}/decision`,
        {
          data: { decision: "allow_once" },
          headers: { ...authorizationHeader(), "content-type": "application/json" },
        },
      );
      expect(stale.status(), "a settled permission request must refuse a late decision").toBe(409);
      expect((await stale.json() as { code?: string }).code).toBe("PERMISSION_ALREADY_RESOLVED");
      const afterStale = (await listPermissionRequests(page, fixture!.session.id))
        .find((request) => request.id === deniedRequest!.id);
      expect(afterStale?.state).toBe("denied");
      expect(afterStale?.decision).toBe("denied");
      expect(watcher.posts.filter((post) => post.id === deniedRequest!.id)).toHaveLength(1);
    });

    await journey.step("A new Session cannot recall the denied code", "The real model searches its Bot memory and does "
      + "not answer with the code whose proposal was denied.", async () => {
      const session = await createSessionInProject(
        page, fixture!.project, fixture!.model!.id, `M13 bot memory denied recall ${Date.now()}`, realModelThinking(),
      );
      sessionIds.push(session.id);
      await openSession(page, { project: fixture!.project, session });
      const run = await sendMessage(page, session.id, newSessionRecallPrompt(BOT_MEMORY_02_PREFIX));
      const terminal = await waitForRunTerminal(page, session.id, run.id, runTimeout);
      expect(terminal.status, terminal.error ?? "the denied-code recall check should complete").toBe("completed");
      const answer = await assistantAnswer(page, session.id, run.id);
      expect(answer, "a denied proposal must not be recalled").not.toContain(deniedCode);
      info.annotations.push({ type: "denied-code-recall", description: "the denied unique code was not returned" });
    });

    await journey.step("A second proposal for a new code is approved once", "The new request has its own id, one "
      + "allow_once decision is submitted, and the run completes.", async () => {
      await openSession(page, fixture!);
      const run = await sendMessage(page, fixture!.session.id, rememberPrompt(approvedCode));
      approvedRequest = await waitForPendingBotMemoryProposal(page, fixture!.session.id);
      expect(approvedRequest.id).not.toBe(deniedRequest!.id);
      expect(approvedRequest.resource).toBe(HYPERBOT_PROPOSE_RESOURCE);
      await expect.poll(async () => (await readRun(page, fixture!.session.id, run.id)).status, { timeout: 30_000 })
        .toBe("blocked");
      await approveOnce(page, watcher, approvedRequest);
      const terminal = await waitForRunTerminal(page, fixture!.session.id, run.id, runTimeout);
      expect(terminal.status, terminal.error ?? "the approved proposal run should complete").toBe("completed");
      const settled = (await listPermissionRequests(page, fixture!.session.id))
        .find((request) => request.id === approvedRequest!.id);
      expect(settled?.state).toBe("allowed");
      expect(settled?.decision).toBe("allowed");
      expect(watcher.posts.filter((post) => post.id === deniedRequest!.id)).toHaveLength(1);
      expect(watcher.posts.filter((post) => post.id === approvedRequest!.id)).toHaveLength(1);
      await expect(cardForProposal(page)).toHaveCount(0);
    });

    await journey.step("Reopening the Session shows consistent states with no revived cards", "The Session has exactly "
      + "the denied and approved requests in their terminal states, no pending card, and no duplicate decision.", async () => {
      await openSession(page, fixture!);
      await expect(page.locator(".permission-card")).toHaveCount(0);
      const requests = (await listPermissionRequests(page, fixture!.session.id))
        .filter((request) => request.resource === "hyperbot:propose_bot_memory"
          || request.resource === "hyperbot:revise_bot_memory");
      expect(requests).toHaveLength(2);
      expect(requests.find((request) => request.id === deniedRequest!.id)?.state).toBe("denied");
      expect(requests.find((request) => request.id === approvedRequest!.id)?.state).toBe("allowed");
      expect(requests.filter((request) => request.state === "pending")).toHaveLength(0);
      expect(watcher.posts.filter((post) => post.id === deniedRequest!.id)).toHaveLength(1);
      expect(watcher.posts.filter((post) => post.id === approvedRequest!.id)).toHaveLength(1);
    });

    await journey.step("After a restart a fresh Session recalls only the approved code", "A new desktop renderer "
      + "process opens the same stack, keeps the settled approval state, and a new Session returns the approved code but "
      + "not the denied one.", async () => {
      const origin = new URL(page.url()).origin;
      const restarted = await openFreshDesktopPage(browser, origin);
      restartedContext = restarted.context;
      restarted.page.on("console", (message) => consoleLines.push(message.text()));
      info.annotations.push({ type: "application-restart", description: "fresh browser context against the same stack" });
      await openSession(restarted.page, fixture!);
      await expect(restarted.page.locator(".permission-card")).toHaveCount(0);
      const requests = (await listPermissionRequests(restarted.page, fixture!.session.id))
        .filter((request) => request.resource === "hyperbot:propose_bot_memory"
          || request.resource === "hyperbot:revise_bot_memory");
      expect(requests.find((request) => request.id === deniedRequest!.id)?.state).toBe("denied");
      expect(requests.find((request) => request.id === approvedRequest!.id)?.state).toBe("allowed");
      const session = await createSessionInProject(
        restarted.page, fixture!.project, fixture!.model!.id,
        `M13 bot memory approved recall ${Date.now()}`, realModelThinking(),
      );
      sessionIds.push(session.id);
      await openSession(restarted.page, { project: fixture!.project, session });
      const run = await sendMessage(restarted.page, session.id, newSessionRecallPrompt(BOT_MEMORY_02_PREFIX));
      const terminal = await waitForRunTerminal(restarted.page, session.id, run.id, runTimeout);
      expect(terminal.status, terminal.error ?? "the approved-code recall check should complete").toBe("completed");
      const answer = await assistantAnswer(restarted.page, session.id, run.id);
      expect(answer, "the approved code must be recalled").toContain(approvedCode);
      expect(answer, "the denied code must not be recalled").not.toContain(deniedCode);
    });

    await journey.step("No configured credential appears on screen or in Session/approval payloads", "The rendered text, "
      + "Session details and permission-request payloads contain none of the configured token values.", async () => {
      await assertNoCredentialLeak(page, fixture!, sessionIds, restartedContext, consoleLines);
    });
  } finally {
    watcher.dispose();
    await restartedContext?.close().catch(() => undefined);
    await cleanupDesktopFixture(fixture);
  }
});

interface McpSourceRow {
  manifest: { id: string; kinds?: string[] };
  status: { status: string; error?: string };
}

interface LiteratureCandidate {
  id: "pubmed" | "arxiv";
  identifier: string;
  probe: string;
  prompt: string;
}

const LITERATURE_CANDIDATES: LiteratureCandidate[] = [
  {
    id: "pubmed",
    identifier: "26017442",
    probe: "https://eutils.ncbi.nlm.nih.gov/entrez/eutils/esearch.fcgi?db=pubmed&retmode=json&term=brca1&retmax=1",
    prompt: [
      "Use the enabled PubMed connector to answer a literature question. Do not use web search.",
      "1. Call the PubMed search tool (mcp__pubmed__search) with a query for the paper PMID 26017442, \"Deep learning\" by LeCun, Bengio and Hinton, Nature 2015 (for example query: Deep learning LeCun Nature 2015 26017442). You must call the tool and use only a record it returns; never invent a paper.",
      "2. From the returned record, call declare_evidence with content a one-sentence finding from the paper, evidence_type \"literature\", confidence \"high\", locator \"PubMed 26017442\", and source_paper_link set to the record's exact article URL (https://pubmed.ncbi.nlm.nih.gov/26017442/ or the exact URL shown in the result). If declare_evidence returns source_paper_not_found, wait a few seconds and retry declare_evidence up to three times with the same URL.",
      "3. Call declare_claim with content containing the inline token [evidence1] and cites_evidence_aliases={\"evidence1\":\"<evidence_id>\"} using the evidence_id returned in step 2.",
      `4. Write a short Markdown file ${REPORT_NAME} in the workspace root with one sentence about the paper that includes the inline token [evidence1].`,
      `5. Call declare_artifact for ${REPORT_NAME} LAST, after declare_claim.`,
      "6. In your final reply, name the paper's exact title and include the inline token [evidence1].",
      "If the tool fails or returns no matching record, say so explicitly and do not declare evidence, a claim, or a citation.",
    ].join("\n"),
  },
  {
    id: "arxiv",
    identifier: "1706.03762",
    probe: "https://export.arxiv.org/api/query?search_query=all:electron&max_results=1",
    prompt: [
      "Use the enabled arXiv connector to answer a literature question. Do not use web search.",
      "1. Call the arXiv search tool (mcp__arxiv__search) with a query for the paper \"Attention Is All You Need\", arXiv:1706.03762. You must call the tool and use only a record it returns; never invent a paper.",
      "2. From the returned record, call declare_evidence with content a one-sentence finding from the paper, evidence_type \"literature\", confidence \"high\", locator \"arXiv 1706.03762\", and source_paper_link set to the record's exact article URL (the https://arxiv.org/abs/... URL shown in the result). If declare_evidence returns source_paper_not_found, wait a few seconds and retry declare_evidence up to three times with the same URL.",
      "3. Call declare_claim with content containing the inline token [evidence1] and cites_evidence_aliases={\"evidence1\":\"<evidence_id>\"} using the evidence_id returned in step 2.",
      `4. Write a short Markdown file ${REPORT_NAME} in the workspace root with one sentence about the paper that includes the inline token [evidence1].`,
      `5. Call declare_artifact for ${REPORT_NAME} LAST, after declare_claim.`,
      "6. In your final reply, name the paper's exact title and include the inline token [evidence1].",
      "If the tool fails or returns no matching record, say so explicitly and do not declare evidence, a claim, or a citation.",
    ].join("\n"),
  },
];

function titleKey(value: string | undefined): string {
  return (value ?? "").replace(/\s+/gu, " ").trim().replace(/[.。]+$/u, "").toLocaleLowerCase();
}

function comparableUrl(value: string | undefined): string {
  const raw = (value ?? "").trim();
  if (!raw) return "";
  try {
    const url = new URL(raw);
    let path = url.pathname.replace(/\/+$/u, "");
    if (url.hostname.toLowerCase().endsWith("arxiv.org") && path.startsWith("/abs/")) {
      path = path.replace(/v\d+$/iu, "");
    }
    return `${url.protocol.toLocaleLowerCase()}//${url.host.toLocaleLowerCase()}${path}`.replace(/\/+$/u, "");
  } catch {
    return raw.toLocaleLowerCase().replace(/\/+$/u, "");
  }
}

function matchesCandidate(record: McpRecordRow, candidate: LiteratureCandidate): boolean {
  const identifier = record.identifier ?? "";
  if (candidate.id === "pubmed") {
    return identifier === candidate.identifier
      || record.url.includes(`/pubmed.ncbi.nlm.nih.gov/${candidate.identifier}`);
  }
  return identifier === candidate.identifier || identifier.startsWith(`${candidate.identifier}v`)
    || record.url.includes(`arxiv.org/abs/${candidate.identifier}`);
}

async function openCitedReportCard(
  page: Page,
  reportName: string,
  alias: string,
): Promise<Locator> {
  const panel = page.locator("aside.workspace-panel");
  const toggle = page.getByRole("button", { name: "工作区面板" });
  if (await toggle.isVisible().catch(() => false)) await toggle.click();
  const artifactsTab = panel.getByRole("tab", { name: "产物" });
  await expect(artifactsTab).toBeVisible({ timeout: 60_000 });
  if (await artifactsTab.getAttribute("aria-selected") !== "true") await artifactsTab.click();
  const row = panel.locator(".panel-list-row", { hasText: reportName });
  await expect(row.first()).toBeVisible({ timeout: 120_000 });
  await row.first().click();
  const body = panel.locator(".doc-body");
  await expect(body).toContainText(alias, { timeout: 60_000 });
  await body.getByRole("button", { name: alias, exact: true }).first().click();
  const card = page.getByRole("dialog", { name: "科学记忆" });
  await expect(card).toBeVisible({ timeout: 60_000 });
  await expect(card).not.toContainText("没有找到这条记忆");
  return card;
}

async function verifyEvidenceSourceCard(
  card: Locator,
  expectedTitle: string,
  expectedUrl: string,
): Promise<void> {
  await expect(card.locator(".evidence-detail, .memory-facts").first()).toBeVisible({ timeout: 60_000 });
  const provenance = card.getByRole("button", { name: "溯源" });
  if (await provenance.isVisible().catch(() => false)) await provenance.click();
  const paper = card.locator(".evidence-source-paper").first();
  await expect(paper).toBeVisible({ timeout: 60_000 });
  const shownTitle = await paper.locator(".evidence-source-paper-title").innerText();
  expect(titleKey(shownTitle), "the Evidence card's Paper title must match the search record").toBe(expectedTitle);
  const link = paper.locator(".evidence-source-paper-link");
  await expect(link).toBeVisible({ timeout: 60_000 });
  const href = await link.getAttribute("href");
  expect(comparableUrl(href ?? ""), "the Evidence card's Paper URL must match the search record")
    .toBe(comparableUrl(expectedUrl));
}

test("E2E-M13-RL-03 a real model calls an enabled literature tool and its cited Evidence card shows the returned source", {
  tag: [...REAL_TAGS],
}, async ({ page, journey }, info) => {
  test.setTimeout(25 * 60_000);
  journey.scenario({
    goal: "Enable a ready literature MCP source, have the real model retrieve a specific paper and declare an "
      + "Evidence-cited report, then check the citation card's source paper title and URL after reload.",
    preconditions: [
      "CI_ALLOW_REAL=1 and E2E_LLM_* credentials are set",
      "Real stack with a healthy local scientific memory service",
      "A ready built-in literature MCP source (PubMed or arXiv) reachable from this host",
      "Desktop entry on 4176 proxied to the stack",
    ],
  });
  const runTimeout = 18 * 60_000;
  const consoleLines: string[] = [];
  page.on("console", (message) => consoleLines.push(message.text()));
  let fixture: DesktopFixture | undefined;
  let memoryBefore: { backend: string; enabled: boolean } | undefined;
  let memoryChanged = false;
  let source: LiteratureCandidate | undefined;
  let expectedTitle = "";
  let expectedUrl = "";
  let reportArtifactId = "";
  let reportVersion: ArtifactVersionRow | undefined;
  let evidenceAlias = "";
  let searchRunId = "";
  try {
    await journey.step("Gate the real stack, memory graph and a ready reachable literature MCP source", "The real model "
      + "and stack are usable, scientific memory is healthy, and a built-in literature source is ready and reachable; "
      + "otherwise the case is BLOCKED.", async () => {
      requireRealEnv(info, "E2E_API_TOKEN", "E2E_LLM_BASE_URL", "E2E_LLM_MODEL", "E2E_LLM_TOKEN");
      await requireRealStack(info);
      const settings = await api<{ backend: string; enabled: boolean; memoryGraphStatus: string }>(page, "/api/memory/settings");
      memoryBefore = { backend: settings.backend, enabled: settings.enabled };
      if (!settings.enabled || settings.backend !== "local") {
        await api(page, "/api/memory/settings", { data: { backend: "local", enabled: true }, method: "PUT" });
        memoryChanged = true;
      }
      const memory = await api<{ backend: string; enabled: boolean; memoryGraphStatus: string }>(page, "/api/memory/settings");
      if (!memory.enabled || memory.backend !== "local") {
        skipBlocked(info, "scientific memory is not enabled on the local backend");
      }
      if (memory.memoryGraphStatus !== "healthy") {
        skipBlocked(info, `scientific memory graph is not healthy (status=${memory.memoryGraphStatus})`);
      }
      let sources = await api<McpSourceRow[]>(page, "/api/mcp/sources");
      const readyStatus = (id: string) => sources.find((entry) => entry.manifest.id === id)?.status.status;
      if (!LITERATURE_CANDIDATES.some((candidate) => readyStatus(candidate.id) === "ready")) {
        await api(page, "/api/mcp/sources/reload", { data: {}, method: "POST" });
        sources = await api<McpSourceRow[]>(page, "/api/mcp/sources");
      }
      const probe = async (url: string): Promise<boolean> => {
        try {
          const response = await fetch(url, { redirect: "error", signal: AbortSignal.timeout(12_000) });
          return response.ok;
        } catch {
          return false;
        }
      };
      for (const candidate of LITERATURE_CANDIDATES) {
        const entry = sources.find((item) => item.manifest.id === candidate.id);
        if (!entry || !(entry.manifest.kinds ?? []).includes("literature") || entry.status.status !== "ready") continue;
        if (await probe(candidate.probe)) {
          source = candidate;
          break;
        }
      }
      if (!source) {
        const statuses = LITERATURE_CANDIDATES.map((candidate) => {
          const entry = sources.find((item) => item.manifest.id === candidate.id);
          return `${candidate.id}=${entry?.status.status ?? "missing"}`;
        }).join(", ");
        skipBlocked(info, `no ready reachable literature MCP source (sources: ${statuses})`);
      }
      info.annotations.push({
        type: "literature-source",
        description: `${source.id} ready and reachable; memory graph healthy`,
      });
    });

    await journey.step("Create an owned Session with only the selected literature connector enabled", "The Session "
      + "uses the real model, has the chosen literature connector enabled and no skill whitelist.", async () => {
      const thinking = realModelThinking();
      fixture = await createDesktopFixture(page, {
        model: { apiVariant: realModelApiVariant(), ...thinking },
        name: `M13 literature evidence real ${Date.now()}`,
        session: thinking,
      });
      const sessionPath = `/api/sessions/${encodeURIComponent(fixture.session.id)}`;
      const configured = await api<{ enabledConnectorIds?: string[] }>(page, sessionPath, {
        data: {
          enabledConnectorIds: [source!.id],
          enabledSkillIds: [],
          enabledSkillLibraries: [],
          skillSelectionMode: "selected",
          specialistId: null,
        },
        method: "PATCH",
      });
      expect(configured.enabledConnectorIds).toContain(source!.id);
      await openSession(page, fixture);
    });

    await journey.step("The real model calls the literature tool and declares an Evidence-cited report", "The run "
      + "completes after a real MCP search and a declared Markdown report that carries an [evidenceN] chip.", async () => {
      const run = await sendMessage(page, fixture!.session.id, source!.prompt);
      searchRunId = run.id;
      const terminal = await waitForRunTerminal(page, fixture!.session.id, run.id, runTimeout);
      expect(terminal.status, terminal.error ?? "the literature evidence run should complete").toBe("completed");
    });

    await journey.step("Verify the real tool invocation, normalized record, report citation and Evidence provenance", "A "
      + "successful real literature search returned the source paper, the declared report cites an Evidence Extracted from "
      + "it, the source URL opens, and the history chain matches the returned title and URL.", async () => {
      const invocations = await api<McpInvocation[]>(
        page, `/api/sessions/${encodeURIComponent(fixture!.session.id)}/mcp/invocations`,
      );
      const search = invocations.find((invocation) =>
        invocation.sourceId === source!.id && invocation.toolId === "search"
        && invocation.status === "succeeded" && invocation.resultCount > 0);
      expect(search, `the real model must successfully call ${source!.id}/search`).toBeDefined();
      const hash = search!.normalizedResult?.hash;
      expect(hash, "the MCP invocation must retain its normalized search result").toBeTruthy();
      const normalizedResponse = await page.request.get(`${API_ORIGIN}/api/cas/${hash}`, {
        headers: authorizationHeader(),
      });
      expect(normalizedResponse.ok(), `the normalized search result must be readable (HTTP ${normalizedResponse.status()})`)
        .toBe(true);
      const normalized = await normalizedResponse.json() as { records?: McpRecordRow[] };
      const record = normalized.records?.find((entry) => matchesCandidate(entry, source!));
      expect(record, "the real search result must contain the requested paper").toBeDefined();
      expectedTitle = titleKey(record!.title);
      expectedUrl = record!.url;
      expect(expectedUrl, "the returned paper must have an http(s) URL").toMatch(/^https?:\/\//iu);
      const opened = await fetch(expectedUrl, { redirect: "follow", signal: AbortSignal.timeout(20_000) });
      expect(opened.ok, `the returned paper URL must open (HTTP ${opened.status})`).toBe(true);

      const report = await waitForCitedReport(page, fixture!.session.id, REPORT_NAME);
      reportArtifactId = report.artifact.id;
      reportVersion = report.version;
      const body = await artifactVersionContent(page, fixture!.session.id, report.version.id);
      const aliases = [...new Set(
        [...body.matchAll(/\[((?:evidence|artifact|sourcefile|dbrecord)\d+)\]/gu)].map((match) => match[1]!),
      )];
      evidenceAlias = aliases.find((alias) => alias.startsWith("evidence")) ?? "";
      expect(evidenceAlias, `the report body must carry an [evidenceN] token:\n${body.slice(0, 800)}`).not.toBe("");
      const reference = report.version.references?.find((entry) => entry.label === evidenceAlias);
      expect(reference?.kind, `[${evidenceAlias}] must point at an Evidence node`).toBe("evidence");
      const answer = await assistantAnswer(page, fixture!.session.id, searchRunId);
      expect(answer, "the final answer must include the evidence alias").toContain(evidenceAlias);
      const answerLower = answer.toLocaleLowerCase();
      expect(
        answerLower.includes(expectedTitle)
          || answer.includes(source!.identifier)
          || answerLower.includes(comparableUrl(expectedUrl).toLocaleLowerCase()),
        "the final answer must name the returned paper title or identifier/URL",
      ).toBe(true);

      const chain = await api<{
        nodes: Array<{ extra?: Record<string, unknown>; id: string; label: string }>;
        reason?: string;
      }>(page, "/api/memory/query/chain", {
        data: { kind: "viewSourcePaper", node_id: reference!.id, session_id: fixture!.session.id },
        method: "POST",
      });
      expect(chain.reason).toBeUndefined();
      const paper = chain.nodes.find((node) => node.label === "Paper" && node.id !== reference!.id);
      expect(paper, "the Evidence must trace to the Paper mirrored from the literature search").toBeDefined();
      expect(titleKey(typeof paper!.extra?.title === "string" ? paper!.extra.title : undefined))
        .toBe(expectedTitle);
      const paperLink = typeof paper!.extra?.link === "string" ? paper!.extra.link
        : typeof paper!.extra?.url === "string" ? paper!.extra.url : "";
      expect(comparableUrl(paperLink)).toBe(comparableUrl(expectedUrl));
    });

    await journey.step("Open the citation's Evidence card, verify the source paper title/URL, and reopen it", "The "
      + "card shows the same Paper title and link as the real record, and they remain readable after reloading the app.", async () => {
      let card = await openCitedReportCard(page, REPORT_NAME, evidenceAlias);
      await verifyEvidenceSourceCard(card, expectedTitle, expectedUrl);
      await page.keyboard.press("Escape");
      await expect(page.locator(".memory-dialog")).toHaveCount(0);
      await openSession(page, fixture!);
      const artifactStillListed = (await listArtifacts(page, fixture!.session.id))
        .some((artifact) => artifact.id === reportArtifactId);
      expect(artifactStillListed, "the declared report must remain listed after reloading").toBe(true);
      const persisted = await latestArtifactVersion(page, fixture!.session.id, reportArtifactId);
      expect(persisted.references?.some((entry) => entry.label === evidenceAlias && entry.kind === "evidence")).toBe(true);
      card = await openCitedReportCard(page, REPORT_NAME, evidenceAlias);
      await verifyEvidenceSourceCard(card, expectedTitle, expectedUrl);
      await page.keyboard.press("Escape");
    });

    await journey.step("No configured credential appears on screen or in Session, invocation or report payloads", "The "
      + "rendered text, Session detail, MCP invocations and report content contain none of the configured token values.", async () => {
      const detail = await api<unknown>(page, `/api/sessions/${encodeURIComponent(fixture!.session.id)}`);
      const invocations = await api<unknown>(
        page, `/api/sessions/${encodeURIComponent(fixture!.session.id)}/mcp/invocations`,
      );
      const content = await artifactVersionContent(page, fixture!.session.id, reportVersion!.id);
      assertNoCredentialExposure(await page.locator("body").innerText(), "desktop screen text");
      assertNoCredentialExposure(consoleLines.join("\n"), "desktop console log");
      assertNoCredentialExposure(JSON.stringify(detail), "Session payload");
      assertNoCredentialExposure(JSON.stringify(invocations), "MCP invocation payload");
      assertNoCredentialExposure(content, "report artifact content");
    });
  } finally {
    if (memoryChanged && memoryBefore !== undefined) {
      await api(page, "/api/memory/settings", {
        data: { backend: memoryBefore.backend, enabled: memoryBefore.enabled },
        method: "PUT",
      }).catch(() => undefined);
    }
    await cleanupDesktopFixture(fixture);
  }
});
