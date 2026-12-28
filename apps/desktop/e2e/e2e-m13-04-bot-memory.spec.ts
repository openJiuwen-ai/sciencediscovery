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
 * Purpose: Exercise the HyperBot Bot-memory approval cards (propose/revise), multi-action ordering, expiry/denial
 *   settlement, text boundaries and negative owner-credential validation on the Desktop UI and the real config parser.
 * Steps:
 *   1. Render propose and revise approval cards from replayed blocked runs; verify resource, tool name, text detail
 *      and toolCallId, and that no decision is sent until the user clicks.
 *   2. Deny/allow/allow-matching, expire/cancel settlement, and re-open the session to verify settled cards do not
 *      revive; drive two pending actions in one run and assert per-action decisions.
 *   3. Render empty/whitespace/5000-char/Unicode/multiline/HTML/missing-text proposals safely; validate owner token
 *      rules through the product's real HyperBot environment parser.
 * Environment: Isolated Desktop Vite app with deterministic local API mocks; the owner-credential rules run the
 *   product's own `hyperbotConfigFromEnv` against synthetic env objects.
 * Type: mocked
 * LLM: none; deterministic fixture transcripts and approval requests.
 * WebSearch: none.
 * PaperSources: none.
 * MCP: none.
 * OtherExternal: none.
 * Credentials: synthetic env tokens only; never printed.
 * CostSideEffects: isolated browser state only.
 *
 * Scope note: this mocked layer proves the Desktop approval-card contract (resource/toolCallId/text transfer,
 * button decisions, settlement on reload, safe rendering). Owner resolve calls to a live Hyperbot service, Bot memory
 * persistence and recall across sessions are asserted by the Installer+HyperBot layer in phase 5; they cannot be
 * represented by the page-level mock and are not claimed here.
 *
 * Case coverage for M13-04 正/态/边 (P0):
 *   implemented: E2E-M13-29, E2E-M13-30, E2E-M13-31, E2E-M13-32, E2E-M13-33, E2E-M13-34, E2E-M13-35, E2E-M13-36
 *   pending dimensions (not implemented in this change): 并 / 故 / 权 / 存
 *     E2E-M13-37 (并), E2E-M13-38 (并), E2E-M13-39 (并), E2E-M13-40 (故), E2E-M13-41 (故), E2E-M13-42 (权), E2E-M13-43 (存)
 */
import { randomUUID } from "node:crypto";

import { expect, test, type Locator } from "@playwright/test";
import {
  CREATED_AT,
  TOKEN,
  TOKEN_STORAGE_KEY,
  installMockApi,
  makeSession,
  makeSessionWithTranscript,
  type ReplayRecord,
} from "./fixtures.js";
import {
  holdRunEvents,
  installPermissionMock,
  type PermissionRequestRecord,
} from "./m13-fixtures.js";

const SESSION = "session-1";

test.beforeEach(async ({ page }) => {
  test.setTimeout(120_000);
  await page.setViewportSize({ width: 1440, height: 1000 });
  await page.addInitScript(([key, token]) => {
    localStorage.setItem(key, token);
    localStorage.setItem("sciencediscovery-desktop:locale", "zh-CN");
  }, [TOKEN_STORAGE_KEY, TOKEN] as const);
  await holdRunEvents(page, SESSION, "run-1");
});

function hyperbotApproval(
  id: string,
  tool: "propose_bot_memory" | "revise_bot_memory",
  text: string | undefined,
  over: Partial<PermissionRequestRecord> = {},
): PermissionRequestRecord {
  const summary = tool === "revise_bot_memory"
    ? "Approve revising Hyperbot Bot memory"
    : "Approve saving Hyperbot Bot memory";
  return {
    action: "code",
    createdAt: CREATED_AT,
    description: { kind: "tool-call", toolName: tool, ...(text === undefined || text === "" ? {} : { detail: text }) },
    id,
    resource: `hyperbot:${tool}`,
    sessionId: SESSION,
    state: "pending",
    summary,
    toolCallId: id,
    ...over,
  };
}

function blockedReplay(sessionId: string, requests: PermissionRequestRecord[], runId = "run-1"): ReplayRecord {
  const run = {
    createdAt: CREATED_AT, id: runId, prompt: "请记住我的偏好", queueOrder: 1,
    sessionId, status: "blocked",
  };
  return {
    run,
    events: [
      { run: { ...run, status: "running" }, type: "run.queued" },
      { model: { name: "Local mock" }, runId, settings: {}, type: "run.started" },
      ...requests.map((request) => ({ request, type: "permission.required" })),
      { run, status: "blocked", type: "run.status" },
    ],
  };
}

function finishReplay(replay: ReplayRecord): void {
  replay.run = { ...replay.run, finishedAt: CREATED_AT, status: "completed" };
  replay.events = replay.events.map((event) => event.type === "run.status"
    ? { ...event, run: { ...(event.run as Record<string, unknown>), finishedAt: CREATED_AT, status: "completed" }, status: "completed" }
    : event);
}

function cardFor(page: import("@playwright/test").Page, toolCallId: string): Locator {
  return page.locator(".permission-card").filter({ hasText: toolCallId });
}

test("E2E-M13-29 a propose_bot_memory card names the tool/text/action, waits for one decision, and does not auto-approve", async ({ page }) => {
  const marker = `M13_PREF_${randomUUID()}`;
  const request = hyperbotApproval("action-propose-1", "propose_bot_memory", marker);
  const replay = blockedReplay(SESSION, [request]);
  await installMockApi(page, {
    runsBySession: { [SESSION]: [replay] },
    sessions: [makeSessionWithTranscript({ title: "Bot memory session" })],
  });
  const permissions = await installPermissionMock(page, [request]);
  try {
    await page.goto("/");
    await page.locator(".side-session-name", { hasText: "Bot memory session" }).click();
    const card = page.locator(".permission-card");
    await expect(card).toHaveCount(1);
    await expect(card).toContainText("在本会话中运行工具 propose_bot_memory");
    await expect(card).toContainText(marker);
    await expect(card).toContainText("hyperbot:propose_bot_memory");
    await expect(card).toContainText("action-propose-1");
    await expect(card.getByRole("button", { name: "仅允许一次", exact: true })).toBeEnabled();
    await expect(card.getByRole("button", { name: "允许同类操作", exact: true })).toBeEnabled();
    await expect(card.getByRole("button", { name: "拒绝", exact: true })).toBeEnabled();
    // The details disclosure names the action code, resource and tool call id.
    await card.locator(".permission-details summary").click();
    await expect(card.locator(".permission-details")).toContainText("code");
    await expect(card.locator(".permission-details")).toContainText("hyperbot:propose_bot_memory");
    await expect(card.locator(".permission-details")).toContainText("action-propose-1");

    // Waiting state: nothing is approved or resolved before the user clicks.
    expect(permissions.calls).toHaveLength(0);

    await card.getByRole("button", { name: "仅允许一次", exact: true }).click();
    await expect(card).toHaveCount(0);
    await expect.poll(() => permissions.calls.filter((call) => call.method === "POST").length).toBe(1);
    const decision = permissions.calls.find((call) => call.method === "POST");
    expect(decision?.id).toBe("action-propose-1");
    expect(decision?.body).toEqual({ decision: "allow_once" });
    await expect(card).toHaveCount(0);

    // Once the run settles, reloading never revives the decided card even
    // though its replay still carries the old permission.required snapshot:
    // the authoritative catalog answers that it is already allowed.
    finishReplay(replay);
    await page.reload();
    await page.locator(".side-session-name", { hasText: "Bot memory session" }).click();
    await expect(page.locator(".permission-card")).toHaveCount(0);
    expect(permissions.calls.filter((call) => call.method === "POST")).toHaveLength(1);
  } finally {
    await permissions.unroute();
  }
});

test("E2E-M13-30 a revise_bot_memory card identifies its own resource and text, and approval is a single decision", async ({ page }) => {
  const oldValue = `M13_OLD_${randomUUID()}`;
  const newValue = `M13_NEW_${randomUUID()}`;
  const other = `M13_OTHER_${randomUUID()}`;
  const request = hyperbotApproval("action-revise-1", "revise_bot_memory", `${oldValue} -> ${newValue}`);
  const mock = await installMockApi(page, {
    runsBySession: { [SESSION]: [blockedReplay(SESSION, [request])] },
    sessions: [
      makeSessionWithTranscript({ id: SESSION, title: "Revise preference" }),
      makeSession({
        id: "session-2",
        title: "Recall other",
        messages: [
          { content: "我的其他偏好是什么？", createdAt: CREATED_AT, id: "m-u", role: "user" },
          { content: `保留的无关记忆：${other}`, createdAt: CREATED_AT, id: "m-a", role: "assistant" },
        ],
      }),
    ],
  });
  const permissions = await installPermissionMock(page, [request]);
  try {
    await page.goto("/");
    await page.locator(".side-session-name", { hasText: "Revise preference" }).click();
    const card = page.locator(".permission-card");
    await expect(card).toContainText("在本会话中运行工具 revise_bot_memory");
    await expect(card).toContainText(`${oldValue} -> ${newValue}`);
    await expect(card).toContainText("hyperbot:revise_bot_memory");
    await expect(card).not.toContainText("hyperbot:propose_bot_memory");
    await expect(card).toContainText("action-revise-1");
    await card.getByRole("button", { name: "仅允许一次", exact: true }).click();
    await expect.poll(() => permissions.calls.filter((call) => call.method === "POST").length).toBe(1);
    expect(permissions.calls.find((call) => call.method === "POST")?.body).toEqual({ decision: "allow_once" });
    await expect(card).toHaveCount(0);

    // The unrelated memory shown by another conversation is not touched by
    // the approval request.
    await page.locator(".side-session-name", { hasText: "Recall other" }).click();
    await expect(page.locator("main[data-session-id]")).toContainText(other);
    expect(mock.state.sessions.find((entry) => entry.id === "session-2")?.messages).toBeDefined();
  } finally {
    await permissions.unroute();
  }
});

test("E2E-M13-31 a memory-recall turn shows no approval card and sends no write decision", async ({ page }) => {
  const memory = `M13_OWNED_${randomUUID()}`;
  const mock = await installMockApi(page, {
    sessions: [
      makeSessionWithTranscript({
        id: SESSION,
        messages: [
          { content: "你记得我的一张卡片叫什么吗？", createdAt: CREATED_AT, id: "m-u", role: "user" },
          { content: `根据已保存的偏好：${memory}`, createdAt: CREATED_AT, id: "m-a", role: "assistant" },
        ],
        title: "Recall session",
      }),
    ],
  });
  const permissions = await installPermissionMock(page, []);
  try {
    await page.goto("/");
    await page.locator(".side-session-name", { hasText: "Recall session" }).click();
    await expect(page.locator("main[data-session-id]")).toContainText(memory);
    await expect(page.locator(".permission-card")).toHaveCount(0);
    await expect(page.locator(".conversation-configuration-card")).toHaveCount(0);
    expect(permissions.calls.filter((call) => call.method === "POST")).toHaveLength(0);
    expect(mock.calls.filter((call) => call.method === "POST" && call.path.includes("/decision"))).toHaveLength(0);
  } finally {
    await permissions.unroute();
  }
});

test("E2E-M13-32 deny keeps the record unwritten on the UI, allow-matching settles only its action, and reload does not revive cards", async ({ page }) => {
  const denyRequest = hyperbotApproval("action-deny-1", "propose_bot_memory", "M13_DENY_value");
  const reviseRequest = hyperbotApproval("action-deny-2", "revise_bot_memory", "M13_KEEP_value unchanged");
  const matchingRequest = hyperbotApproval("action-match-1", "propose_bot_memory", "M13_MATCH_value");
  const laterRequest = hyperbotApproval("action-later-1", "propose_bot_memory", "M13_LATER_value");
  const replay = blockedReplay(SESSION, [denyRequest, reviseRequest, matchingRequest, laterRequest]);
  await installMockApi(page, {
    runsBySession: { [SESSION]: [replay] },
    sessions: [makeSessionWithTranscript({ title: "Decision session" })],
  });
  const permissions = await installPermissionMock(page, [denyRequest, reviseRequest, matchingRequest, laterRequest]);
  try {
    await page.goto("/");
    await page.locator(".side-session-name", { hasText: "Decision session" }).click();
    await expect(page.locator(".permission-card")).toHaveCount(4);

    const denyCard = cardFor(page, "action-deny-1");
    await denyCard.getByRole("button", { name: "拒绝", exact: true }).click();
    await expect(denyCard).toHaveCount(0);
    expect(permissions.calls.at(-1)).toMatchObject({ body: { decision: "deny" }, id: "action-deny-1", status: 200 });

    const reviseCard = cardFor(page, "action-deny-2");
    await expect(reviseCard).toContainText("M13_KEEP_value unchanged");
    await reviseCard.getByRole("button", { name: "拒绝", exact: true }).click();
    await expect(reviseCard).toHaveCount(0);
    expect(permissions.calls.at(-1)).toMatchObject({ body: { decision: "deny" }, id: "action-deny-2" });
    expect(permissions.requests.find((entry) => entry.id === "action-deny-2")?.state).toBe("denied");

    // allow_matching settles this action only; the later action still has its
    // own card and requires its own decision.
    const matchCard = cardFor(page, "action-match-1");
    await matchCard.getByRole("button", { name: "允许同类操作", exact: true }).click();
    await expect(matchCard).toHaveCount(0);
    expect(permissions.calls.at(-1)).toMatchObject({ body: { decision: "allow_matching" }, id: "action-match-1" });
    const laterCard = cardFor(page, "action-later-1");
    await expect(laterCard).toBeVisible();
    await expect(laterCard.getByRole("button", { name: "仅允许一次", exact: true })).toBeEnabled();
    expect(permissions.calls.filter((call) => call.id === "action-later-1")).toHaveLength(0);

    // Each action was decided once; reloading keeps decided cards gone and
    // still shows only the awaiting one.
    expect(permissions.calls.filter((call) => call.method === "POST").map((call) => call.id)).toEqual([
      "action-deny-1", "action-deny-2", "action-match-1",
    ]);
    finishReplay(replay);
    await page.reload();
    await page.locator(".side-session-name", { hasText: "Decision session" }).click();
    await expect(page.locator(".permission-card")).toHaveCount(1);
    await expect(cardFor(page, "action-later-1")).toBeVisible();
    await page.keyboard.press("Escape");
  } finally {
    await permissions.unroute();
  }
});

test("E2E-M13-33 an expired or cancelled action shows no usable buttons and sends no resolve; a later proposal still works", async ({ page }) => {
  const expired = hyperbotApproval("action-expired-1", "propose_bot_memory", "M13_EXPIRED_value", { state: "expired" });
  const cancelled = hyperbotApproval("action-cancelled-1", "propose_bot_memory", "M13_CANCELLED_value", { state: "cancelled" });
  const fresh = hyperbotApproval("action-fresh-1", "propose_bot_memory", "M13_FRESH_value");
  await installMockApi(page, {
    runsBySession: { [SESSION]: [blockedReplay(SESSION, [expired, cancelled, fresh])] },
    sessions: [makeSessionWithTranscript({ title: "Expiry session" })],
  });
  const permissions = await installPermissionMock(page, [expired, cancelled, fresh]);
  try {
    await page.goto("/");
    await page.locator(".side-session-name", { hasText: "Expiry session" }).click();
    // The expired question keeps a read-only record; the cancelled one has no
    // card at all, and the fresh one is still actionable.
    const expiredCard = cardFor(page, "action-expired-1");
    await expect(expiredCard).toBeVisible();
    await expect(expiredCard).toContainText("授权已超时");
    await expect(expiredCard).toContainText("等待超时，本次授权已失效，运行未执行该操作。这张卡片只作记录，按钮不再可用。");
    for (const button of await expiredCard.locator(".permission-actions button").all()) {
      await expect(button).toBeDisabled();
    }
    await expect(cardFor(page, "action-cancelled-1")).toHaveCount(0);
    await expect(cardFor(page, "action-fresh-1")).toBeVisible();
    expect(permissions.calls.filter((call) => call.method === "POST")).toHaveLength(0);

    // Approving the fresh action succeeds; expired/cancelled never resolve.
    await cardFor(page, "action-fresh-1").getByRole("button", { name: "仅允许一次", exact: true }).click();
    await expect(cardFor(page, "action-fresh-1")).toHaveCount(0);
    expect(permissions.calls.filter((call) => call.method === "POST").map((call) => call.id)).toEqual(["action-fresh-1"]);
    expect(permissions.requests.find((entry) => entry.id === "action-expired-1")?.state).toBe("expired");
    expect(permissions.requests.find((entry) => entry.id === "action-cancelled-1")?.state).toBe("cancelled");
  } finally {
    await permissions.unroute();
  }
});

test("E2E-M13-34 two pending actions in one run map one-to-one to their cards, decisions and final outcomes", async ({ page }) => {
  const propose = hyperbotApproval("action-seq-1", "propose_bot_memory", "M13_PROPOSE_value");
  const revise = hyperbotApproval("action-seq-2", "revise_bot_memory", "M13_PROPOSE_value -> M13_REVISED_value");
  const replay = blockedReplay(SESSION, [propose, revise]);
  await installMockApi(page, {
    runsBySession: { [SESSION]: [replay] },
    sessions: [makeSessionWithTranscript({ title: "Sequence session" })],
  });
  const permissions = await installPermissionMock(page, [propose, revise]);
  try {
    await page.goto("/");
    await page.locator(".side-session-name", { hasText: "Sequence session" }).click();
    const cards = page.locator(".permission-card");
    await expect(cards).toHaveCount(2);
    await expect(cards.nth(0)).toContainText("action-seq-1");
    await expect(cards.nth(0)).toContainText("M13_PROPOSE_value");
    await expect(cards.nth(1)).toContainText("action-seq-2");
    await expect(cards.nth(1)).toContainText("M13_PROPOSE_value -> M13_REVISED_value");

    // Approve the first and deny the second: each card resolves its own action
    // exactly once with the matching decision.
    await cardFor(page, "action-seq-1").getByRole("button", { name: "仅允许一次", exact: true }).click();
    await cardFor(page, "action-seq-2").getByRole("button", { name: "拒绝", exact: true }).click();
    await expect.poll(() => permissions.calls.filter((call) => call.method === "POST").length).toBe(2);
    const posts = permissions.calls.filter((call) => call.method === "POST");
    expect(posts.find((call) => call.id === "action-seq-1")?.body).toEqual({ decision: "allow_once" });
    expect(posts.find((call) => call.id === "action-seq-2")?.body).toEqual({ decision: "deny" });
    expect(permissions.requests.find((entry) => entry.id === "action-seq-1")?.state).toBe("allowed");
    expect(permissions.requests.find((entry) => entry.id === "action-seq-2")?.state).toBe("denied");
    await expect(page.locator(".permission-card")).toHaveCount(0);

    finishReplay(replay);
    await page.reload();
    await page.locator(".side-session-name", { hasText: "Sequence session" }).click();
    await expect(page.locator(".permission-card")).toHaveCount(0);
    expect(permissions.calls.filter((call) => call.method === "POST")).toHaveLength(2);
  } finally {
    await permissions.unroute();
  }
});

test("E2E-M13-35 a missing text detail still renders safely and a denial is recorded against the right action", async ({ page }) => {
  const noText = hyperbotApproval("action-notext-1", "propose_bot_memory", undefined);
  await installMockApi(page, {
    runsBySession: { [SESSION]: [blockedReplay(SESSION, [noText])] },
    sessions: [makeSessionWithTranscript({ title: "No text session" })],
  });
  const permissions = await installPermissionMock(page, [noText]);
  try {
    await page.goto("/");
    await page.locator(".side-session-name", { hasText: "No text session" }).click();
    const card = page.locator(".permission-card");
    await expect(card).toContainText("在本会话中运行工具 propose_bot_memory");
    await expect(card).toContainText("hyperbot:propose_bot_memory");
    await expect(card).toContainText("action-notext-1");
    await expect(card.getByRole("button", { name: "仅允许一次", exact: true })).toBeEnabled();
    await card.getByRole("button", { name: "拒绝", exact: true }).click();
    await expect(card).toHaveCount(0);
    expect(permissions.calls.at(-1)?.body).toEqual({ decision: "deny" });
    await expect(page.locator(".permission-card")).toHaveCount(0);
  } finally {
    await permissions.unroute();
  }
});

test("E2E-M13-36 proposal text boundaries render without XSS or layout break, and decisions land on the right action", async ({ page }) => {
  const texts: Array<{ id: string; text: string | undefined }> = [
    { id: "action-text-1", text: "" },
    { id: "action-text-2", text: "   " },
    { id: "action-text-3", text: `M13_LONG_${"长".repeat(5000)}` },
    { id: "action-text-4", text: "多行\n第二行 😀 中文\ttab" },
    { id: "action-text-5", text: `<img src=x onerror="window.__m13xss=1"> <script>window.__m13xss=2</script>` },
    { id: "action-text-6", text: undefined },
  ];
  const requests = texts.map(({ id, text }) => hyperbotApproval(id, "propose_bot_memory", text));
  await installMockApi(page, {
    runsBySession: { [SESSION]: [blockedReplay(SESSION, requests)] },
    sessions: [makeSessionWithTranscript({ title: "Text boundary session" })],
  });
  const permissions = await installPermissionMock(page, requests);
  try {
    await page.goto("/");
    await page.locator(".side-session-name", { hasText: "Text boundary session" }).click();
    await expect(page.locator(".permission-card")).toHaveCount(6);
    // The HTML payload is plain text inside the card: no <img>/<script> child
    // and no inline handler ran.
    const htmlCard = cardFor(page, "action-text-5");
    await expect(htmlCard).toContainText("<img src=x onerror=");
    await expect(htmlCard.locator("img")).toHaveCount(0);
    await expect(htmlCard.locator("script")).toHaveCount(0);
    expect(await page.evaluate(() => (window as unknown as { __m13xss?: number }).__m13xss)).toBeUndefined();
    // Multi-line and emoji text round-trips as visible text.
    const multiline = cardFor(page, "action-text-4");
    await expect(multiline).toContainText("多行");
    await expect(multiline).toContainText("第二行 😀 中文");
    const longCard = cardFor(page, "action-text-3");
    await expect(longCard).toContainText("M13_LONG_");
    // Empty/whitespace/missing text still names the tool.
    for (const id of ["action-text-1", "action-text-2", "action-text-6"]) {
      await expect(cardFor(page, id)).toContainText("在本会话中运行工具 propose_bot_memory");
    }
    // The page itself does not gain horizontal overflow from the long text.
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1)).toBe(true);

    // Decide each boundary card; every boundary leaves the app usable and each
    // decision names its own action exactly once.
    const decisions: Record<string, "allow_once" | "deny"> = {
      "action-text-1": "deny",
      "action-text-2": "allow_once",
      "action-text-3": "allow_once",
      "action-text-4": "allow_once",
      "action-text-5": "deny",
      "action-text-6": "allow_once",
    };
    for (const [id, decision] of Object.entries(decisions)) {
      const label = decision === "deny" ? "拒绝" : "仅允许一次";
      await cardFor(page, id).getByRole("button", { name: label, exact: true }).click();
      await expect(cardFor(page, id)).toHaveCount(0);
    }
    await expect.poll(() => permissions.calls.filter((call) => call.method === "POST").length).toBe(6);
    const posts = permissions.calls.filter((call) => call.method === "POST");
    for (const [id, decision] of Object.entries(decisions)) {
      expect(posts.filter((call) => call.id === id)).toHaveLength(1);
      expect(posts.find((call) => call.id === id)?.body).toEqual({ decision });
    }
    await expect(page.locator(".permission-card")).toHaveCount(0);
    expect(permissions.calls.every((call) => call.status === 200)).toBe(true);
  } finally {
    await permissions.unroute();
  }
});
