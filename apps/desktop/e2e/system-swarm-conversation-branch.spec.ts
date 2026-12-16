// Copyright (C) 2026 Huawei Technologies Co., Ltd.
// SPDX-License-Identifier: Apache-2.0

/**
 * E2E-META
 * Purpose: Verify swarm conversation branch through the Desktop product flow.
 * Steps:
 *   1. Verify that dismissing Desktop branch confirmation sends no creation request and leaves the completed Swarm reply selected.
 *   2. Also verify that Desktop retries a lost successful branch admission with the same key and opens the one durable copy.
 * Environment: Desktop Chromium with a loopback Control API and an isolated Store. JiuwenSwarm is attached when the system fixture starts.
 * Type: mocked
 * LLM: Deterministic local model responses when a test sends a turn.
 * WebSearch: None.
 * PaperSources: None.
 * MCP: None.
 * OtherExternal: No external service calls required.
 * Credentials: Generated test credentials only.
 * CostSideEffects: Uses test-owned loopback services, app state and temporary files.
 */

import type { Page } from "@playwright/test";
import type { ResearchContinuationOperation, SessionDetail, SessionRun } from "@sciencediscovery/schema";
import { verifySwarmRuntime } from "../../../test/api/swarm-runtime.fixture.js";
import { expect, test as base, type Product } from "./system-fixture.js";

const test = base.extend({
  productEnvironment: [async ({}, use) => { await use({ SCIENCE_AGENT_EXECUTOR: "jiuwenswarm" }); }, { scope: "worker" }],
});
test.beforeAll(verifySwarmRuntime);
const tag = ["@category:st", "@status:external", "@isolation:global", "@os:linux", "@arch:amd64", "@arch:arm64", "@model:mock", "@mocked"];

const title = "Calibration branch source";
const branchLabel = "Create branch chat";
const heading = (page: Page) => page.locator(".task-head-title");
const replies = (page: Page) => page.locator(".message.assistant").filter({ hasNotText: "Owned existing conversation history." }).getByRole("button", { name: "Reply menu", exact: true });
const branchPath = (session: string) => `/api/sessions/${session}/conversation-branches`;
const confirm = (page: Page) => page.getByRole("dialog").getByRole("button", { name: branchLabel, exact: true });

async function openSource(page: Page, product: Product, session: string) {
  await product.api(`/api/sessions/${session}`, { title, modelId: product.model.id, enabledSkillIds: [], skillSelectionMode: "selected" }, "PATCH");
  await page.reload();
  const show = page.getByRole("button", { name: "Show sidebar", exact: true });
  if (await show.isVisible()) await show.click();
  await page.locator(".side-session-name").filter({ hasText: title }).click();
  await expect(heading(page)).toHaveText(title);
}

async function send(page: Page, prompt: string) {
  await page.locator("#composer-textarea").fill(prompt);
  await page.getByRole("button", { name: "Send", exact: true }).click();
}

async function finish(product: Product, session: string, prompt: string) {
  const scope = `/api/sessions/${session}`;
  const find = async () => (await product.api(`${scope}/runs`) as SessionRun[]).find(row => row.prompt === prompt);
  await expect.poll(async () => (await find())?.status, { timeout: 35_000 }).toBe("completed");
  const run = (await find())!;
  expect(run.assistantMessageId).toBeTruthy();
  const detail = await product.api(scope) as SessionDetail;
  expect(detail.messages.filter(row => row.role === "user" && row.content === prompt)).toHaveLength(1);
  return run;
}

async function openConfirmation(page: Page, index = 0) {
  await replies(page).nth(index).click();
  await page.getByRole("menuitem", { name: branchLabel, exact: true }).click();
  await expect(confirm(page)).toBeVisible();
  return confirm(page);
}

function waitBranch(page: Page, session: string) {
  return page.waitForResponse(response => response.request().method() === "POST" && new URL(response.url()).pathname === branchPath(session));
}

async function acceptBranch(page: Page, product: Product, session: string, accept: ReturnType<typeof confirm>) {
  const response = waitBranch(page, session);
  await accept.click();
  const admission = await response;
  expect(admission.status()).toBe(202);
  const result = await admission.json() as ResearchContinuationOperation;
  const read = () => product.api(`/api/sessions/${session}/research-continuations/${result.id}`) as Promise<ResearchContinuationOperation>;
  await expect.poll(async () => (await read()).state).toBe("ready");
  const ready = await read();
  expect(ready.entrySessionId).toBeTruthy();
  await expect(page.getByRole("button", { name: "Return to source", exact: true })).toBeVisible();
  return ready;
}

test("dismissing Desktop branch confirmation sends no creation request and leaves the completed Swarm reply selected", { tag }, async ({ page, product, workspace }) => {
  await openSource(page, product, workspace.sessionId);
  const prompt = "Save the calibration before deciding whether to branch.";
  await send(page, prompt);
  const original = await finish(product, workspace.sessionId, prompt);
  let posts = 0;
  page.on("request", request => {
    if (request.method() === "POST" && new URL(request.url()).pathname === branchPath(workspace.sessionId)) posts++;
  });
  await openConfirmation(page);
  await page.keyboard.press("Escape");
  await expect(confirm(page)).toHaveCount(0);
  await expect(heading(page)).toHaveText(title);
  await expect(page.locator(".conversation")).toContainText(prompt);
  expect(posts).toBe(0);
  const sessions = await product.api(`/api/projects/${workspace.id}/sessions`) as SessionDetail[];
  expect(sessions.map(row => row.id)).toEqual([workspace.sessionId]);
  expect((await finish(product, workspace.sessionId, prompt)).id).toBe(original.id);
});

test("Desktop opens the exact prefix of an earlier Swarm reply and its source link restores the full conversation", { tag }, async ({ page, product, workspace }) => {
  await openSource(page, product, workspace.sessionId);
  const first = "Store the original coefficient 0.31.";
  const later = "Replace the comparison value with 0.58.";
  await send(page, first);
  const original = await finish(product, workspace.sessionId, first);
  await send(page, later);
  await finish(product, workspace.sessionId, later);
  await expect(replies(page)).toHaveCount(2);
  const branch = await acceptBranch(page, product, workspace.sessionId, await openConfirmation(page));
  expect(branch.sourceMessageId).toBe(original.assistantMessageId);
  const conversation = page.locator(".conversation");
  await expect(conversation).toContainText(first);
  await expect(conversation).not.toContainText(later);
  await expect(page.locator(".side-sub.is-active .side-session-name")).toHaveText(await heading(page).innerText());
  await page.getByRole("button", { name: "Return to source", exact: true }).click();
  await expect(heading(page)).toHaveText(title);
  await expect(conversation).toContainText(later);
});

test("Desktop removes branch actions during a later live Swarm turn and restores the original anchor after it completes", { tag }, async ({ page, product, workspace }) => {
  await openSource(page, product, workspace.sessionId);
  const first = "Record the validated reference wavelength.";
  const second = "Keep the follow-up wavelength run active.";
  await send(page, first);
  const original = await finish(product, workspace.sessionId, first);
  await expect(replies(page)).toHaveCount(1);
  product.protocol.hold = true;
  try {
    await send(page, second);
    await expect(page.getByRole("button", { name: "Stop", exact: true })).toBeVisible();
    await expect(replies(page)).toHaveCount(0);
    await expect.poll(async () => (await product.api(`/api/sessions/${workspace.sessionId}/runs`) as SessionRun[]).at(-1)?.status).toBe("running");
  } finally {
    product.protocol.release();
  }
  await finish(product, workspace.sessionId, second);
  await expect(replies(page)).toHaveCount(2);
  const branch = await acceptBranch(page, product, workspace.sessionId, await openConfirmation(page));
  expect(branch.sourceMessageId).toBe(original.assistantMessageId);
});

test("Desktop retries a lost successful branch admission with the same key and opens the one durable copy", { tag }, async ({ page, product, workspace }) => {
  await openSource(page, product, workspace.sessionId);
  const prompt = "Keep one checkout from this confirmed observation.";
  await send(page, prompt);
  await finish(product, workspace.sessionId, prompt);
  const requests: string[] = [];
  let firstAdmission: ResearchContinuationOperation | undefined;
  await page.route(`**${branchPath(workspace.sessionId)}`, async route => {
    requests.push(route.request().postDataJSON().requestId);
    if (requests.length > 1) return route.continue();
    const result = await route.fetch();
    expect(result.status()).toBe(202);
    firstAdmission = await result.json() as ResearchContinuationOperation;
    await route.abort("connectionreset");
  });
  const accept = await openConfirmation(page);
  await accept.click();
  await expect.poll(() => firstAdmission?.id).toBeTruthy();
  await expect(accept).toHaveText(branchLabel);
  await expect(accept).toBeEnabled();
  const recovered = await acceptBranch(page, product, workspace.sessionId, accept);
  expect(requests).toHaveLength(2);
  expect(requests[0]).toBe(requests[1]);
  expect(recovered.id).toBe(firstAdmission?.id);
  const sessions = await product.api(`/api/projects/${workspace.id}/sessions`) as SessionDetail[];
  expect(sessions.filter(row => row.conversationBranch?.sourceSessionId === workspace.sessionId).map(row => row.id)).toEqual([recovered.entrySessionId]);
});
