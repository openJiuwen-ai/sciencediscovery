// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd.
// SPDX-License-Identifier: Apache-2.0

/**
 * E2E-META
 * Purpose: Retain Desktop conversation layout, credential recovery, transcript and run-lifecycle invariants.
 * Steps:
 *   1. Hold a live response, queue the next prompt, stop only the active run, and verify the held queue: a new message runs alone, and Send now runs the waiting row.
 *   2. Start runs in two conversations and verify that returning to the first restores its own live stream.
 *   3. Resize an existing conversation and check transcript alignment and long-draft reachability.
 *   4. Recover from a rejected local credential on a short, narrow viewport.
 *   5. Read the full session title in a clipped sidebar and after reload.
 *   6. Resume a disconnected run without another send, and inspect timed-out child records.
 *   7. Verify the shipped timeout settings are readable in Desktop.
 *   8. Check that an interleaved approval event preserves Markdown and a background failure stays with its original prompt.
 * Environment: Desktop Chromium, standard isolated API mock and loopback SSE fixture.
 * Type: mocked
 * LLM: None; authored SSE events and persisted records only.
 * WebSearch: None.
 * PaperSources: None.
 * MCP: None.
 * OtherExternal: None.
 * Credentials: Test-owned mock local credentials only.
 * CostSideEffects: None.
 */

import { expect, type Locator, type Page } from "@playwright/test";

import { FIRST_SESSION, SECOND_SESSION, test } from "./conversation-migration.fixture.js";
import { CREATED_AT, GUIDE_STORAGE_KEY, TOKEN, TOKEN_STORAGE_KEY, installMockApi, makeSessionWithTranscript } from "./fixtures.js";

test.beforeEach(async ({ page }) => {
  await page.route("**/api/sessions/*/idea-tree/research", (route) =>
    route.request().method() === "GET" ? route.fulfill({ json: { items: [] } }) : route.fallback());
  await page.addInitScript(([guideStorageKey]) => {
    localStorage.setItem("sciencediscovery-desktop:locale", "en");
    localStorage.setItem(guideStorageKey, "1");
  }, [GUIDE_STORAGE_KEY]);
});

async function openConversation(page: Page, title = FIRST_SESSION) {
  await page.addInitScript(([key, token]) => {
    localStorage.setItem(key, token);
  }, [TOKEN_STORAGE_KEY, TOKEN] as const);
  await page.goto("/");
  await expect(page.locator(".task-head-title")).toHaveText(title);
}

function composer(page: Page) {
  return page.locator("#composer-textarea");
}

async function send(page: Page, prompt: string) {
  await composer(page).fill(prompt);
  await page.getByRole("button", { name: "Send", exact: true }).click();
}

async function expectLiveText(page: Page, text: string) {
  const body = page.getByText(text, { exact: true });
  const fold = page.locator("details.run-fold").filter({ has: body });
  await expect(fold).toBeVisible();
  if (await fold.getAttribute("open") === null) await fold.locator(":scope > summary").click();
  await expect(body).toBeVisible();
}

async function visibleBox(locator: Locator) {
  await expect(locator).toBeVisible();
  const box = await locator.boundingBox();
  if (!box) throw new Error("Expected an element with a rendered box");
  return box;
}

test("Stop cancels the current turn and holds the waiting row until it is sent", async ({ page, conversation }) => {
  await openConversation(page);
  const firstPrompt = "Hold the first reply";
  const queuedPrompt = "Handle this follow-up next";
  const directPrompt = "Run this while the queue is held";
  const stop = page.getByRole("button", { name: "Stop", exact: true });

  await send(page, firstPrompt);
  await expect(stop).toBeVisible();
  await expect.poll(() => conversation.run(firstPrompt)?.record.status).toBe("running");
  conversation.publishText(firstPrompt, "First reply in progress.");
  await expectLiveText(page, "First reply in progress.");

  const draft = composer(page);
  await draft.fill(queuedPrompt);
  await expect(stop).toBeEnabled();
  await draft.press("Enter");
  await expect.poll(() => [
    conversation.run(firstPrompt)?.record.status,
    conversation.run(queuedPrompt)?.record.status,
  ]).toEqual(["running", "queued"]);
  await expect(page.locator(".queue-card")).toContainText(queuedPrompt);
  await expect(page.locator(".message.user").filter({ hasText: queuedPrompt })).toHaveCount(0);

  await page.setViewportSize({ width: 500, height: 720 });
  await expect(stop).toBeInViewport({ ratio: 1 });
  const inputBox = await visibleBox(composer(page));
  const stopBox = await visibleBox(stop);
  expect(stopBox.y).toBeGreaterThanOrEqual(inputBox.y + inputBox.height);
  await stop.click();
  expect(conversation.cancelled).toEqual([conversation.run(firstPrompt)?.record.id]);
  // #2622: the Stop cancels only the active turn. The waiting row stays
  // queued, stays in the card, and is not followed or started.
  await expect(stop).toHaveCount(0);
  await expect(page.locator(".queue-card")).toContainText(queuedPrompt);
  expect(conversation.run(queuedPrompt)?.record.status).toBe("queued");
  expect(conversation.reads.some(({ runId }) => runId === conversation.run(queuedPrompt)?.record.id)).toBe(false);
  await expect(page.locator(".message.user").filter({ hasText: queuedPrompt })).toHaveCount(0);

  // A message sent while the queue is held runs directly on its own; the old
  // waiting row stays held in the card.
  await send(page, directPrompt);
  await expect.poll(() => conversation.run(directPrompt)?.record.status).toBe("running");
  await expect(stop).toBeVisible();
  await expect(page.locator(".queue-card")).toContainText(queuedPrompt);
  conversation.publishText(directPrompt, "Direct reply in progress.");
  await expectLiveText(page, "Direct reply in progress.");
  conversation.finish(directPrompt, "Direct reply in progress.");
  await expect(stop).toHaveCount(0);
  await expect(page.locator(".queue-card")).toContainText(queuedPrompt);
  expect(conversation.run(queuedPrompt)?.record.status).toBe("queued");

  // Send now on the waiting row sends and follows that row alone.
  const waitingRunId = conversation.run(queuedPrompt)?.record.id;
  await page.locator(".queue-card").getByRole("button", { name: "Send now", exact: true }).click();
  await expect.poll(() => conversation.reads.some(({ runId, after }) =>
    runId === waitingRunId && after === 0)).toBe(true);
  await expect(page.locator(".queue-card")).toHaveCount(0);
  await expect(stop).toBeVisible();
  await expect.poll(() => conversation.run(queuedPrompt)?.record.status).toBe("running");
  conversation.publishText(queuedPrompt, "Follow-up answered.");
  conversation.finish(queuedPrompt, "Follow-up answered.");
  await expect(stop).toHaveCount(0);
  await expect(composer(page)).toBeEditable();
  await page.reload();
  await expect(page.getByText("Follow-up answered.", { exact: true })).toHaveCount(1);
  await expect(page.getByText("Direct reply in progress.", { exact: true })).toHaveCount(1);
  await expect(page.locator(".message.user").filter({ hasText: queuedPrompt })).toHaveCount(1);
  await expect(page.locator(".queue-card")).toHaveCount(0);
});

test("two live conversations keep separate answers and returning replays the first live turn", async ({ page, conversation }) => {
  await openConversation(page);
  const firstPrompt = "Work in the first conversation";
  const secondPrompt = "Work in the second conversation";
  const firstPartial = "First conversation started.";
  const firstFinal = firstPartial + " Progress made in the background.";
  const secondFinal = "Second conversation complete.";
  const secondRow = page.locator(".side-session").filter({ hasText: SECOND_SESSION });
  const firstRow = page.locator(".side-session").filter({ hasText: FIRST_SESSION });
  const stop = page.getByRole("button", { name: "Stop", exact: true });

  await send(page, firstPrompt);
  await expect.poll(() => conversation.run(firstPrompt)?.record.status).toBe("running");
  conversation.publishText(firstPrompt, firstPartial);
  await expectLiveText(page, firstPartial);

  await secondRow.click();
  await expect(page.locator(".side-row.is-active").filter({ has: secondRow })).toBeVisible();
  await expect(page.getByText(firstPartial, { exact: true })).toHaveCount(0);
  await expect(stop).toHaveCount(0);
  await send(page, secondPrompt);
  await expect.poll(() => conversation.run(secondPrompt)?.record.sessionId).toBe("session-2");
  await expect(stop).toBeVisible();
  conversation.publishText(firstPrompt, firstFinal.slice(firstPartial.length));
  conversation.publishText(secondPrompt, secondFinal);
  await expectLiveText(page, secondFinal);
  await expect(page.getByText(firstFinal, { exact: true })).toHaveCount(0);

  await firstRow.click();
  await expect(page.locator(".task-head-title")).toHaveText(FIRST_SESSION);
  await expectLiveText(page, firstFinal);
  await expect(page.getByText(secondFinal, { exact: true })).toHaveCount(0);
  await expect(stop).toBeVisible();
  expect(conversation.cancelled).toEqual([]);

  await stop.click();
  await expect(stop).toHaveCount(0);
  expect(conversation.cancelled).toEqual([conversation.run(firstPrompt)?.record.id]);
  expect(conversation.run(secondPrompt)?.record.status).toBe("running");

  const restart = "Start another turn after stopping";
  await send(page, restart);
  await expect.poll(() => conversation.run(restart)?.record.status).toBe("running");
  conversation.publishText(restart, "The first conversation can run again.");
  conversation.finish(restart, "The first conversation can run again.");
  await expect(page.getByText("The first conversation can run again.", { exact: true })).toBeVisible();

  await secondRow.click();
  await expectLiveText(page, secondFinal);
  await stop.click();
  await expect(stop).toHaveCount(0);
  expect(conversation.cancelled).toEqual([
    conversation.run(firstPrompt)?.record.id,
    conversation.run(secondPrompt)?.record.id,
  ]);
  await expect(page.getByText(firstFinal, { exact: true })).toHaveCount(0);
});

test("a long draft stays scrollable inside the composer and leaves the transcript readable", async ({ page }) => {
  await installMockApi(page, { sessions: [makeSessionWithTranscript({ title: FIRST_SESSION })] });
  await openConversation(page);
  const sendButton = page.getByRole("button", { name: "Send", exact: true });
  const transcript = page.locator(".conversation");
  const panel = page.getByRole("button", { name: "Workspace panel", exact: true });
  const draft = Array.from({ length: 48 }, (_, index) => "Draft line " + (index + 1)).join("\n");

  for (const viewport of [{ width: 1440, height: 720 }, { width: 500, height: 590 }]) {
    await page.setViewportSize(viewport);
    if (viewport.width === 1440) await panel.click();
    await composer(page).fill("");
    const idleInput = await visibleBox(composer(page));
    const idleTranscript = await visibleBox(transcript);
    expect(idleTranscript.height).toBeGreaterThan(idleInput.height * 3);

    await composer(page).fill(draft);
    await expect.poll(() => composer(page).evaluate((input) => input.scrollHeight > input.clientHeight)).toBe(true);
    expect((await visibleBox(transcript)).height).toBeGreaterThan(Math.max(160, idleTranscript.height / 2));
    const card = await visibleBox(page.locator(".composer"));
    const button = await visibleBox(sendButton);
    expect(button.x).toBeGreaterThanOrEqual(card.x);
    expect(button.y).toBeGreaterThanOrEqual(card.y);
    expect(button.x + button.width).toBeLessThanOrEqual(card.x + card.width + 1);
    expect(button.y + button.height).toBeLessThanOrEqual(card.y + card.height + 1);
    await expect(sendButton).toBeInViewport({ ratio: 1 });
    await sendButton.click({ trial: true });
  }
});

test("conversation and composer stay aligned as the window narrows", async ({ page }) => {
  const prompt = "Keep reading a long mixed-language prompt 值得保留的消息 ".repeat(8).trim();
  const session = makeSessionWithTranscript({ title: FIRST_SESSION });
  session.messages = [
    { id: "long-prompt", role: "user", content: prompt, createdAt: session.createdAt },
    { id: "reply", role: "assistant", content: "The complete reply is visible.", createdAt: session.createdAt },
  ];
  await installMockApi(page, { sessions: [session] });
  await openConversation(page);
  await composer(page).fill("Keep this draft while resizing");
  const bubble = page.locator(".message.user .text");

  for (const width of [1600, 1120, 800, 500]) {
    await page.setViewportSize({ width, height: 760 });
    await expect(bubble).toHaveText(prompt);
    await expect(composer(page)).toHaveValue("Keep this draft while resizing");
    const transcript = await visibleBox(page.locator(".messages"));
    const input = await visibleBox(page.locator(".composer"));
    const user = await visibleBox(page.locator(".message.user .body"));
    expect(Math.abs(transcript.x - input.x)).toBeLessThanOrEqual(2);
    expect(Math.abs(transcript.width - input.width)).toBeLessThanOrEqual(2);
    expect(Math.abs(user.x + user.width - (transcript.x + transcript.width))).toBeLessThanOrEqual(4);
    expect(user.x).toBeGreaterThanOrEqual(transcript.x);
    await expect(page.getByRole("button", { name: "Send", exact: true })).toBeInViewport({ ratio: 1 });
  }
});

test("a narrow Desktop can submit a replacement after a local credential is rejected", async ({ page }) => {
  await page.setViewportSize({ width: 420, height: 480 });
  await installMockApi(page, { sessions: [makeSessionWithTranscript({ title: FIRST_SESSION })] });
  await page.route("**/api/models", (route) => {
    if (route.request().headers().authorization === "Bearer rejected-fixture-token") {
      return route.fulfill({ status: 401, json: { error: "Unauthorized" } });
    }
    return route.fallback();
  });
  await page.goto("/");

  await page.getByRole("button", { name: "Use a local access token" }).click();
  const credential = page.getByLabel("Access credential", { exact: true });
  const submit = page.getByRole("button", { name: "Continue", exact: true });
  await expect(page.getByRole("alert")).toHaveCount(0);

  await credential.fill("rejected-fixture-token");
  await submit.click();
  await expect(page.getByRole("alert")).toContainText("The local service refused this credential");
  await expect(page.locator(".toast-error")).toHaveCount(0);
  await credential.fill(TOKEN);
  await submit.click();
  await expect(page.locator(".task-head-title")).toHaveText(FIRST_SESSION);
  await page.reload();
  await expect(page.locator(".task-head-title")).toHaveText(FIRST_SESSION);
});

test("a clipped session row retains the complete display title after reload", async ({ page }) => {
  const title = "A complete session title with several distinct words that extends beyond the sidebar column";
  const mock = await installMockApi(page, { sessions: [makeSessionWithTranscript({ title })] });
  await openConversation(page, title);
  const row = page.locator(".side-session").filter({ hasText: title });
  const label = row.locator(".side-session-name");

  const checkTitle = async () => {
    await expect(label).toHaveText(title);
    await expect(row).toHaveAttribute("title", new RegExp("^" + title + " · "));
    await expect.poll(() => label.evaluate((element) => element.scrollWidth > element.clientWidth)).toBe(true);
    await expect(label).toHaveCSS("text-overflow", "ellipsis");
  };
  await checkTitle();
  await page.reload();
  await expect(page.locator(".task-head-title")).toHaveText(title);
  await checkTitle();
  expect(mock.calls.filter((call) => call.method === "PATCH" && call.path === "/api/sessions/session-1")).toEqual([]);
});

test("reopening a disconnected conversation completes the same run without sending twice", async ({ page, conversation }) => {
  await openConversation(page);
  const prompt = "Keep the accepted request";
  const partial = "The original response started.";
  const final = partial + " It finished after the reconnect.";
  const stop = page.getByRole("button", { name: "Stop", exact: true });

  await send(page, prompt);
  await expect.poll(() => conversation.run(prompt)?.record.status).toBe("running");
  conversation.publishText(prompt, partial);
  await expectLiveText(page, partial);
  const runId = conversation.run(prompt)!.record.id;
  conversation.disconnect(prompt);
  await expect.poll(() => conversation.run(prompt)?.record.status).toBe("running");

  await page.locator(".side-session").filter({ hasText: SECOND_SESSION }).click();
  await expect(page.getByText(partial, { exact: true })).toHaveCount(0);
  await page.locator(".side-session").filter({ hasText: FIRST_SESSION }).click();
  await expectLiveText(page, partial);
  expect(conversation.reads).toContainEqual({ runId, after: 0 });
  await expect(stop).toBeVisible();

  conversation.publishText(prompt, final.slice(partial.length));
  await expectLiveText(page, final);
  conversation.finish(prompt, final);
  await expect(stop).toHaveCount(0);
  await expect(page.getByText(final, { exact: true })).toHaveCount(1);
  expect(conversation.run(prompt)?.record).toMatchObject({ id: runId, status: "completed" });
  expect(conversation.submitted).toEqual([prompt]);
  expect(conversation.cancelled).toEqual([]);
  await page.reload();
  await expect(page.getByText(final, { exact: true })).toHaveCount(1);
});

test("child time and turn limits remain distinguishable in replayed Desktop detail", async ({ page }) => {
  const session = makeSessionWithTranscript({ title: FIRST_SESSION });
  const run = {
    id: "limited-children", sessionId: session.id, queueOrder: 0, status: "completed",
    userMessageId: "message-user", assistantMessageId: "message-assistant",
    createdAt: CREATED_AT, startedAt: CREATED_AT, finishedAt: CREATED_AT,
  };
  const children = [
    { id: "elapsed", description: "Elapsed time child", error: "Subagent exceeded timeout of 5 seconds." },
    { id: "turn-capped", description: "Turn limit child", error: "Subagent exceeded maxTurns (2)." },
  ].map(({ id, description, error }) => ({
    id, error, createdAt: CREATED_AT, startedAt: CREATED_AT, finishedAt: CREATED_AT,
    sessionId: session.id, parentTurnId: "turn-1", status: "timed_out",
    input: { description, prompt: "Inspect the fixture notes.", subagentType: "general-purpose" },
    maxTurns: 2, timeoutSeconds: 5, turnCount: 2, steps: [],
  }));
  await installMockApi(page, {
    sessions: [session],
    runsBySession: {
      [session.id]: [{
        run,
        events: [
          { type: "run.started", runId: run.id, model: { name: "Fixture model" }, settings: {} },
          ...children.map((subagent) => ({ type: "subagent.updated", subagent })),
          { type: "run.status", run, status: "completed" },
        ],
      }],
    },
    subagentsBySession: { [session.id]: children },
  });
  await openConversation(page);

  for (const child of children) {
    const fold = page.locator("details.run-fold");
    await expect(fold).toHaveJSProperty("open", false);
    await fold.locator(":scope > summary").click();
    const childButton = fold.getByRole("button", { name: "Subagent " + child.input.description });
    await expect(childButton).toBeVisible();
    await childButton.click();
    const error = page.locator(".subagent-error");
    await expect(error).toContainText(/timed out/i);
    await expect(error).toContainText(child.error);
    await expect(composer(page)).toBeEditable();
    await page.reload();
  }
});

test("Desktop Timeouts shows the shipped idle limit and unlimited defaults", async ({ page }) => {
  await installMockApi(page, { sessions: [makeSessionWithTranscript({ title: FIRST_SESSION })] });
  await openConversation(page);
  await page.getByRole("button", { name: "Settings", exact: true }).click();
  await page.getByRole("button", { name: "Timeouts", exact: true }).click();
  const dialog = page.getByRole("dialog");
  await expect(dialog.getByRole("spinbutton", { name: "Gateway idle timeout", exact: true })).toHaveValue("900");
  for (const name of ["Turn timeout", "Execution timeout", "Kernel idle timeout", "Approval wait timeout"]) {
    await expect(dialog.getByRole("switch", { name: name + " · Unlimited", exact: true })).toBeChecked();
    await expect(dialog.getByRole("spinbutton", { name, exact: true })).toBeDisabled();
  }
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
  await expect(composer(page)).toBeEditable();
});

test("an approval audit event between Markdown chunks preserves one response on replay", async ({ page, conversation }) => {
  await openConversation(page);
  const prompt = "Format the fixture summary";
  const prefix = "Single Markdown response with ";
  const final = prefix + "**one emphasized phrase**.";
  await send(page, prompt);
  await expect.poll(() => conversation.run(prompt)?.record.status).toBe("running");
  conversation.publishText(prompt, prefix + "**");
  await expectLiveText(page, prefix.trim() + " **");

  conversation.publish(prompt, {
    type: "session.approval_mode.changed", approvalMode: "auto", previousApprovalMode: "ask",
    permissionEpochId: "migration-approval-epoch",
  });
  conversation.publishText(prompt, "one emphasized phrase**.");
  const response = page.locator("details.run-fold p").filter({ hasText: "Single Markdown response" });
  await expect(response).toHaveCount(1);
  await expect(response.locator("strong")).toHaveText("one emphasized phrase");

  conversation.finish(prompt, final);
  await expect(page.getByRole("button", { name: "Stop", exact: true })).toHaveCount(0);
  await page.reload();
  const replay = page.locator(".message.assistant p").filter({ hasText: "Single Markdown response" });
  await expect(replay).toHaveCount(1);
  await expect(replay.locator("strong")).toHaveText("one emphasized phrase");
});

test("a background failure keeps its diagnostics and retry in the originating conversation", async ({ page, conversation }) => {
  await openConversation(page);
  const prompt = "Request the fixture summary";
  const diagnostic = "Local fixture upstream temporarily unavailable";
  const otherRow = page.locator(".side-session").filter({ hasText: SECOND_SESSION });
  const originalRow = page.locator(".side-session").filter({ hasText: FIRST_SESSION });
  const failure = page.locator(".run-failure");

  await send(page, prompt);
  await expect.poll(() => conversation.run(prompt)?.record.status).toBe("running");
  await otherRow.click();
  conversation.fail(prompt, diagnostic);
  await expect(failure).toHaveCount(0);
  await expect(composer(page)).toBeEditable();

  await originalRow.click();
  await expect(failure).toHaveCount(1);
  await expect(failure.locator(".run-failure-summary")).toContainText("The model service returned a server error");
  await expect(failure.locator("pre")).toBeHidden();
  await failure.getByText("Technical details", { exact: true }).click();
  await expect(failure.locator("pre")).toHaveText(diagnostic);

  const retry = failure.getByRole("button", { name: "Retry this turn", exact: true });
  await expect(retry).toBeEnabled();
  await retry.click();
  await expect.poll(() => conversation.submitted).toEqual([prompt, prompt]);
  await expect(page.getByRole("button", { name: "Stop", exact: true })).toBeVisible();
});
