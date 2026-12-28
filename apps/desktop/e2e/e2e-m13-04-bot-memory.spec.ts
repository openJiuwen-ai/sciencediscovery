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
 * Purpose: Deterministic L2-mock/API auxiliary regressions for M13-04 Bot memory: boundary text rendering and
 *   owner-credential restriction (E2E-M13-35/36), decision/expiry/external-resolve race injection (E2E-M13-39) and
 *   Hyperbot /v1/actions 500/timeout/malformed/owner-403 fault injection (E2E-M13-40); NOT Windows acceptance evidence.
 * Steps:
 *   1. Render missing-text and boundary-text proposal cards without XSS or layout break; deny/allow decisions land on
 *      the right action, accepted text is preserved verbatim and missing text never becomes "undefined"; a failed
 *      owner-credential decision shows a user-visible restriction with zero successful resolves.
 *   2. Inject action expiry, external owner resolution, concurrent decision requests and a corrected retry; verify no
 *      double resolve, no conflicting state and clear errors.
 *   3. Inject /v1/actions 500/timeout/malformed responses and an owner 403 resolve failure; verify explicit failure,
 *      no auto-approval or write, existing memory preserved and recovery after a successful decision.
 * Environment: Isolated Desktop Vite app with deterministic local API mocks; no product parser is imported as the
 *   sole proof of owner-credential behavior.
 * Type: mocked
 * LLM: none; deterministic fixture transcripts and permission requests.
 * WebSearch: none.
 * PaperSources: none
 * MCP: none
 * OtherExternal: none.
 * Credentials: synthetic env tokens only; never printed.
 * CostSideEffects: isolated browser state only.
 *
 * Final-case mapping: auxiliary E2E-M13-35/36/39/40 (realRequired=false). Windows installation acceptance lives in
 * E2E-M13-WIN-21..27 (packaged-m13-04-bot-memory-test.spec.ts).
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

function errorToast(page: import("@playwright/test").Page): Locator {
  return page.locator(".toast.toast-error").first();
}

test("E2E-M13-35 a missing text detail renders safely, a failed owner-credential decision is visibly restricted with zero resolves, and a denial lands on its own action", async ({ page }) => {
  const noText = hyperbotApproval("action-notext-1", "propose_bot_memory", undefined);
  const ownerRestricted = hyperbotApproval("action-owner-1", "propose_bot_memory", `M13_OWNER_${randomUUID()}`);
  const requests = [noText, ownerRestricted];
  const mock = await installMockApi(page, {
    runsBySession: { [SESSION]: [blockedReplay(SESSION, requests)] },
    sessions: [
      makeSessionWithTranscript({ title: "No text session" }),
      makeSession({
        id: "session-2",
        title: "Existing memory",
        messages: [
          { content: "已有记忆是什么？", createdAt: CREATED_AT, id: "m-u", role: "user" },
          { content: `既有记忆 M13_EXISTING_${randomUUID()}`, createdAt: CREATED_AT, id: "m-a", role: "assistant" },
        ],
      }),
    ],
  });
  let ownerAttempts = 0;
  const permissions = await installPermissionMock(page, requests, {
    onDecision: (target) => {
      if (target.id === ownerRestricted.id) {
        ownerAttempts += 1;
        return {
          body: { code: "OWNER_CREDENTIAL_MISSING", error: "Hyperbot owner credential is not configured; approval is restricted" },
          status: 403,
        };
      }
      return undefined;
    },
  });
  try {
    await page.goto("/");
    await page.locator(".side-session-name", { hasText: "No text session" }).click();
    await expect(page.locator(".permission-card")).toHaveCount(2);
    const noTextCard = cardFor(page, noText.id);
    await expect(noTextCard).toContainText("在本会话中运行工具 propose_bot_memory");
    await expect(noTextCard).toContainText("hyperbot:propose_bot_memory");
    await expect(noTextCard).not.toContainText("undefined");

    // Owner-credential restriction: the failed decision is user-visible, keeps the card pending, and performs zero
    // successful resolves/writes (no product parser import is used as the only proof).
    const restrictedCard = cardFor(page, ownerRestricted.id);
    await expect(restrictedCard).toBeVisible();
    await restrictedCard.getByRole("button", { name: "仅允许一次", exact: true }).click();
    await expect(errorToast(page)).toContainText(/owner credential|not configured|restricted/iu, { timeout: 15_000 });
    expect(ownerAttempts).toBe(1);
    await expect(restrictedCard).toBeVisible();
    expect(permissions.requests.find((entry) => entry.id === ownerRestricted.id)?.state).toBe("pending");
    expect(permissions.calls.filter((call) => call.id === ownerRestricted.id && call.status === 200)).toHaveLength(0);

    // Denying the other card records exactly one decision against its own action id.
    await noTextCard.getByRole("button", { name: "拒绝", exact: true }).click();
    await expect(noTextCard).toHaveCount(0);
    const posts = permissions.calls.filter((call) => call.method === "POST");
    expect(posts.filter((call) => call.id === noText.id)).toHaveLength(1);
    expect(posts.find((call) => call.id === noText.id)?.body).toEqual({ decision: "deny" });
    expect(permissions.requests.find((entry) => entry.id === noText.id)?.state).toBe("denied");
    expect(permissions.requests.find((entry) => entry.id === ownerRestricted.id)?.state).toBe("pending");
    for (const request of permissions.requests) {
      expect(String((request.description as { detail?: unknown } | undefined)?.detail ?? "")).not.toBe("undefined");
    }
    // Existing unrelated memory is untouched.
    await page.locator(".side-session-name", { hasText: "Existing memory" }).click();
    await expect(page.locator("main[data-session-id]")).toContainText("既有记忆 M13_EXISTING_");
    expect(mock.state.sessions.find((entry) => entry.id === "session-2")?.messages).toBeDefined();
  } finally {
    await permissions.unroute();
  }
});

test("E2E-M13-36 boundary proposal text renders without XSS or layout break, accepted text stays verbatim and denied text never becomes undefined", async ({ page }) => {
  const longText = `M13_LONG_${"长".repeat(5_000)}`;
  const multiline = "多行\n第二行 😀 中文\ttab";
  const html = `<img src=x onerror="window.__m13xss=1"> <script>window.__m13xss=2</script>`;
  const texts: Array<{ id: string; text: string | undefined }> = [
    { id: "action-text-1", text: "" },
    { id: "action-text-2", text: "   " },
    { id: "action-text-3", text: longText },
    { id: "action-text-4", text: multiline },
    { id: "action-text-5", text: html },
    { id: "action-text-6", text: undefined },
  ];
  const requests = texts.map(({ id, text }) => hyperbotApproval(id, "propose_bot_memory", text));
  const mock = await installMockApi(page, {
    runsBySession: { [SESSION]: [blockedReplay(SESSION, requests)] },
    sessions: [
      makeSessionWithTranscript({ title: "Text boundary session" }),
      makeSession({
        id: "session-2",
        title: "Keep memory",
        messages: [
          { content: "既有内容", createdAt: CREATED_AT, id: "m-u", role: "user" },
          { content: `M13_KEEP_${randomUUID()}`, createdAt: CREATED_AT, id: "m-a", role: "assistant" },
        ],
      }),
    ],
  });
  const permissions = await installPermissionMock(page, requests);
  try {
    await page.goto("/");
    await page.locator(".side-session-name", { hasText: "Text boundary session" }).click();
    await expect(page.locator(".permission-card")).toHaveCount(6);
    const htmlCard = cardFor(page, "action-text-5");
    await expect(htmlCard).toContainText("<img src=x onerror=");
    await expect(htmlCard.locator("img")).toHaveCount(0);
    await expect(htmlCard.locator("script")).toHaveCount(0);
    expect(await page.evaluate(() => (window as unknown as { __m13xss?: number }).__m13xss)).toBeUndefined();
    const multilineCard = cardFor(page, "action-text-4");
    await expect(multilineCard).toContainText("多行");
    await expect(multilineCard).toContainText("第二行 😀 中文");
    await expect(cardFor(page, "action-text-3")).toContainText("M13_LONG_");
    for (const id of ["action-text-1", "action-text-2", "action-text-6"]) {
      await expect(cardFor(page, id)).toContainText("在本会话中运行工具 propose_bot_memory");
      await expect(cardFor(page, id)).not.toContainText("undefined");
    }
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1)).toBe(true);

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
    // Accepted boundary text remains verbatim in the authoritative request; denied text stays denied and no entry
    // ever turns into the literal "undefined".
    for (const { id, text } of texts) {
      const settled = permissions.requests.find((entry) => entry.id === id)!;
      if (decisions[id] === "allow_once") {
        expect(settled.state).toBe("allowed");
        if (text !== undefined && text.trim().length > 0) {
          expect((settled.description as { detail?: string } | undefined)?.detail).toBe(text);
        } else {
          expect(String((settled.description as { detail?: unknown } | undefined)?.detail ?? "")).not.toBe("undefined");
        }
      } else {
        expect(settled.state).toBe("denied");
        expect(settled.state).not.toBe("allowed");
      }
      expect(String((settled.description as { detail?: unknown } | undefined)?.detail ?? "")).not.toBe("undefined");
    }
    await expect(page.locator(".permission-card")).toHaveCount(0);
    expect(permissions.calls.every((call) => call.status === 200)).toBe(true);
    // The denied text never touched the unrelated Session's existing memory.
    await page.locator(".side-session-name", { hasText: "Keep memory" }).click();
    await expect(page.locator("main[data-session-id]")).toContainText("M13_KEEP_");
    expect(mock.state.sessions.find((entry) => entry.id === "session-2")?.messages).toBeDefined();
  } finally {
    await permissions.unroute();
  }
});

test("E2E-M13-39 bot memory decision races with expiry, external owner resolution and duplicate/concurrent submissions never double-resolve", async ({ page }) => {
  const requests = [
    hyperbotApproval("action-expired-race", "propose_bot_memory", `M13_EXPIRED_${randomUUID()}`),
    hyperbotApproval("action-external-race", "propose_bot_memory", `M13_EXTERNAL_${randomUUID()}`),
    hyperbotApproval("action-concurrent-race", "propose_bot_memory", `M13_CONCURRENT_${randomUUID()}`),
    hyperbotApproval("action-recover-race", "propose_bot_memory", `M13_RECOVER_${randomUUID()}`),
  ];
  const successfulResolves: string[] = [];
  const externalResolves: string[] = [];
  await installMockApi(page, {
    runsBySession: { [SESSION]: [blockedReplay(SESSION, requests)] },
    sessions: [makeSessionWithTranscript({ title: "Race session" })],
  });
  const permissions = await installPermissionMock(page, requests, {
    onDecision: (target, decision) => {
      if (target.id === "action-expired-race") {
        target.state = "expired";
        return {
          body: { code: "action_expired", error: "Hyperbot closed this approval pause (action_expired) before the decision; propose_bot_memory was not resolved." },
          status: 409,
        };
      }
      if (decision === "allow_once" || decision === "allow_matching") successfulResolves.push(target.id);
      return undefined;
    },
  });
  try {
    await page.goto("/");
    await page.locator(".side-session-name", { hasText: "Race session" }).click();
    await expect(page.locator(".permission-card")).toHaveCount(4);

    // 1) Action expires between render and click: SD refuses, no second resolve, card remains non-successful.
    const expiredCard = cardFor(page, "action-expired-race");
    await expiredCard.getByRole("button", { name: "仅允许一次", exact: true }).click();
    await expect(errorToast(page)).toContainText(/action_expired|closed this approval/u, { timeout: 15_000 });
    expect(permissions.requests.find((entry) => entry.id === "action-expired-race")?.state).toBe("expired");
    expect(successfulResolves).not.toContain("action-expired-race");
    await expect(expiredCard).toBeVisible();

    // 2) External owner resolves approve before the UI click: the UI's opposite decision conflicts and the external
    // decision remains authoritative.
    const external = permissions.requests.find((entry) => entry.id === "action-external-race")!;
    external.state = "allowed";
    (external as PermissionRequestRecord & { decision?: string }).decision = "allowed";
    externalResolves.push(external.id);
    const externalCard = cardFor(page, "action-external-race");
    await externalCard.getByRole("button", { name: "拒绝", exact: true }).click();
    await expect(errorToast(page)).toContainText(/no longer pending|already resolved|conflict/iu, { timeout: 15_000 });
    expect(permissions.requests.find((entry) => entry.id === "action-external-race")?.state).toBe("allowed");
    expect(successfulResolves).not.toContain("action-external-race");
    expect(permissions.calls.filter((call) => call.id === "action-external-race" && call.status === 200)).toHaveLength(0);

    // 3) Two concurrent decision POSTs for the same pending action: one succeeds, the other conflicts; resolve once.
    const concurrent = await page.evaluate(async (id) => {
      const send = () => fetch(`/api/permission-requests/${id}/decision`, {
        body: JSON.stringify({ decision: "allow_once" }),
        headers: { authorization: "Bearer e2e-token", "content-type": "application/json" },
        method: "POST",
      }).then((response) => response.status);
      return Promise.all([send(), send()]);
    }, "action-concurrent-race");
    expect(concurrent.sort((left, right) => left - right)).toEqual([200, 409]);
    expect(successfulResolves.filter((id) => id === "action-concurrent-race")).toHaveLength(1);
    expect(permissions.requests.find((entry) => entry.id === "action-concurrent-race")?.state).toBe("allowed");

    // 4) A later decision on the externally settled request is refused and the catalog stays externally decided.
    const lateExternal = await page.evaluate(async (id) => {
      const response = await fetch(`/api/permission-requests/${id}/decision`, {
        body: JSON.stringify({ decision: "deny" }),
        headers: { authorization: "Bearer e2e-token", "content-type": "application/json" },
        method: "POST",
      });
      return response.status;
    }, "action-external-race");
    expect([409, 410]).toContain(lateExternal);
    expect(permissions.requests.find((entry) => entry.id === "action-external-race")?.state).toBe("allowed");

    // 5) Recovery: a still-pending request approves once and the action settles.
    const recoverCard = cardFor(page, "action-recover-race");
    await recoverCard.getByRole("button", { name: "仅允许一次", exact: true }).click();
    await expect(recoverCard).toHaveCount(0);
    await expect.poll(() => successfulResolves.filter((id) => id === "action-recover-race").length).toBe(1);
    expect(permissions.requests.find((entry) => entry.id === "action-recover-race")?.state).toBe("allowed");
    expect(successfulResolves.length).toBe(2); // concurrent + recovered action only
  } finally {
    await permissions.unroute();
  }
});

test("E2E-M13-40 Hyperbot actions 500/timeout/malformed and owner 403 fault injections fail explicitly without auto-approval, preserve existing memory and recover", async ({ page }) => {
  const request = hyperbotApproval("action-fault-1", "propose_bot_memory", `M13_FAULT_${randomUUID()}`);
  const existingMemory = `M13_BASE_${randomUUID()}`;
  const mock = await installMockApi(page, {
    runsBySession: { [SESSION]: [blockedReplay(SESSION, [request])] },
    sessions: [
      makeSessionWithTranscript({ title: "Fault session" }),
      makeSession({
        id: "session-2",
        title: "Baseline memory",
        messages: [
          { content: "已有记忆是什么？", createdAt: CREATED_AT, id: "m-u", role: "user" },
          { content: `既有记忆 ${existingMemory}`, createdAt: CREATED_AT, id: "m-a", role: "assistant" },
        ],
      }),
    ],
  });
  let mode: "500" | "timeout" | "malformed" | "403" | "ok" = "500";
  let resolveSuccesses = 0;
  const permissions = await installPermissionMock(page, [request], {
    onDecision: () => {
      if (mode === "500") {
        return { body: { code: "HYPERBOT_ACTIONS_ERROR", error: "Hyperbot /v1/actions failed with HTTP 500" }, status: 500 };
      }
      if (mode === "timeout") {
        return { body: { code: "HYPERBOT_ACTIONS_TIMEOUT", error: "Hyperbot /v1/actions timed out" }, status: 504 };
      }
      if (mode === "malformed") {
        return { body: { code: "INVALID_HYPERBOT_ACTION_LIST", error: "Invalid Hyperbot action list" }, status: 502 };
      }
      if (mode === "403") {
        return { body: { code: "HYPERBOT_OWNER_FORBIDDEN", error: "Owner resolve was forbidden (403)" }, status: 403 };
      }
      resolveSuccesses += 1;
      return undefined;
    },
  });
  try {
    await page.goto("/");
    await page.locator(".side-session-name", { hasText: "Fault session" }).click();
    const card = cardFor(page, request.id);
    await expect(card).toBeVisible();

    const faults: Array<{ mode: "500" | "timeout" | "malformed" | "403" | "ok"; pattern: RegExp }> = [
      { mode: "500", pattern: /HTTP 500|failed/u },
      { mode: "timeout", pattern: /timed out|timeout/u },
      { mode: "malformed", pattern: /Invalid Hyperbot action list|malformed/u },
      { mode: "403", pattern: /403|forbidden|owner/u },
    ];
    for (const fault of faults) {
      mode = fault.mode;
      const beforePosts = permissions.calls.filter((call) => call.id === request.id).length;
      await card.getByRole("button", { name: "仅允许一次", exact: true }).click();
      await expect(errorToast(page)).toContainText(fault.pattern, { timeout: 15_000 });
      await expect(card).toBeVisible();
      expect(permissions.requests.find((entry) => entry.id === request.id)?.state).toBe("pending");
      expect(permissions.calls.filter((call) => call.id === request.id && call.status === 200)).toHaveLength(0);
      expect(permissions.calls.filter((call) => call.id === request.id).length).toBe(beforePosts + 1);
      expect(resolveSuccesses, `${fault.mode} must not record a successful resolve`).toBe(0);
      // Reloading while the action still waits does not revive a ghost success or auto-approve.
      if (fault.mode === "403") {
        await page.reload();
        await page.locator(".side-session-name", { hasText: "Fault session" }).click();
        await expect(cardFor(page, request.id)).toBeVisible();
        expect(permissions.requests.find((entry) => entry.id === request.id)?.state).toBe("pending");
      }
    }

    // Recovery: the service returns to normal; one decision succeeds and the card disappears.
    mode = "ok";
    await card.getByRole("button", { name: "仅允许一次", exact: true }).click();
    await expect(card).toHaveCount(0);
    await expect.poll(() => resolveSuccesses).toBe(1);
    expect(permissions.requests.find((entry) => entry.id === request.id)?.state).toBe("allowed");
    expect(permissions.calls.filter((call) => call.id === request.id && call.status === 200)).toHaveLength(1);

    // Existing memory in the unrelated Session remains intact throughout and after recovery.
    await page.locator(".side-session-name", { hasText: "Baseline memory" }).click();
    await expect(page.locator("main[data-session-id]")).toContainText(existingMemory);
    expect(mock.state.sessions.find((entry) => entry.id === "session-2")?.messages).toBeDefined();
  } finally {
    await permissions.unroute();
  }
});
