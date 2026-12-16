// Copyright (C) 2026 Huawei Technologies Co., Ltd.
// SPDX-License-Identifier: Apache-2.0

/**
 * E2E-META
 * Purpose: Verify swarm tool details through the Desktop product flow.
 * Steps:
 *   1. Verify that Desktop opens a clipped Swarm tool result by keyboard and renders all persisted Unicode lines in its detail panel.
 *   2. Also verify that Desktop clears an open Swarm tool result on session change and resolves the original output afresh on return.
 * Environment: Desktop Chromium with a loopback Control API and an isolated Store. The local Runner requires Linux and Bubblewrap. JiuwenSwarm is attached when the system fixture starts.
 * Type: mocked
 * LLM: Deterministic local model responses when a test sends a turn.
 * WebSearch: None.
 * PaperSources: None.
 * MCP: None.
 * OtherExternal: No external service calls required.
 * Credentials: Generated test credentials only.
 * CostSideEffects: Uses test-owned loopback services, app state and temporary files.
 */

import type { Locator, Page } from "@playwright/test";
import type { SessionRun, SessionRunEvent } from "@sciencediscovery/schema";
import { verifySwarmRuntime } from "../../../test/api/swarm-runtime.fixture.js";
import { expect, test, type Product } from "./system-fixture.js";

test.use({ productEnvironment: { ROUND2_REAL_RUNNER: "1", SCIENCE_AGENT_EXECUTOR: "jiuwenswarm" } });
test.beforeAll(verifySwarmRuntime);

const tag = ["@category:st", "@status:external", "@isolation:global", "@os:linux", "@arch:amd64", "@arch:arm64", "@model:mock", "@mocked"];
const panel = (page: Page) => page.locator(".panel-body.is-tool .tool-detail");
const body = (block: Locator) => block.locator(".tool-io-code-text");
const section = (container: Locator, label: string) => container.locator(".tool-io-block").filter({
  has: container.page().locator(".tool-io-label").filter({ hasText: new RegExp(`^${label}$`, "u") }),
});

async function select(page: Page, title: string) {
  const heading = page.locator(".task-head-title");
  if (!await heading.isVisible() || await heading.textContent() !== title) await page.locator(".side-session-name").filter({ hasText: title }).click();
  await expect(heading).toHaveText(title);
}

async function prepare(page: Page, product: Product, sessionId: string, title: string) {
  await product.api(`/api/sessions/${sessionId}`, { title, enabledSkillIds: [], skillSelectionMode: "selected" }, "PATCH");
  await product.api(`/api/sessions/${sessionId}`, { approvalMode: "always_allow" }, "PATCH");
  await page.reload();
  await select(page, title);
}

async function send(page: Page, product: Product, sessionId: string, prompt: string, name: string, args: Record<string, unknown>) {
  product.protocol.toolCalls.push({ name, arguments: args });
  await page.locator("#composer-textarea").fill(prompt);
  await page.getByRole("button", { name: "Send", exact: true }).click();
  const routes = (async () => await product.api(`/api/sessions/${sessionId}/runs`) as SessionRun[]);
  await expect.poll(async () => (await routes()).find(run => run.prompt === prompt)?.status, { timeout: 45_000 }).toBe("completed");
  const run = (await routes()).find(row => row.prompt === prompt)!;
  const events = await product.api(`/api/sessions/${sessionId}/runs/${run.id}/events?after=0`) as SessionRunEvent[];
  const calls = events.flatMap(row => row.event.type === "tool.completed" && row.event.trace.name === name ? [row.event.trace] : []);
  expect(calls).toHaveLength(1);
  return { run, trace: calls[0]!, events };
}

async function openCard(page: Page, status: "completed" | "failed", index?: number) {
  const rows = page.locator(`.tool-card.is-${status}`);
  const card = index === undefined ? rows.last() : rows.nth(index);
  await expect(card).toBeAttached();
  const fold = card.locator("xpath=ancestor::details[contains(concat(' ', normalize-space(@class), ' '), ' run-fold ')][1]");
  if (await fold.count() && await fold.getAttribute("open") === null) await fold.locator(":scope > summary").click();
  if (await card.getAttribute("open") === null) await card.locator(":scope > summary").click();
  await expect(card).toHaveAttribute("open", "");
  return card;
}

async function upload(page: Page, product: Product, sessionId: string, path: string, content: string, conflict: "rename" | "overwrite" = "rename") {
  const response = await page.request.post(`${product.origin}/api/sessions/${sessionId}/workspace/upload?conflict=${conflict}`, {
    headers: { authorization: `Bearer ${product.token}` }, multipart: { files: { name: path, mimeType: "text/plain", buffer: Buffer.from(content) } },
  });
  expect(response.status(), await response.text()).toBe(201);
}

function outputEndpoint(sessionId: string, runId: string, streamId: string) {
  const path = `/api/sessions/${sessionId}/runs/${runId}/streams/${streamId}/events`;
  return (url: URL) => url.pathname === path;
}

async function refold(card: Locator) {
  const summary = card.locator(":scope > summary");
  await summary.click();
  await expect(card).not.toHaveAttribute("open", "");
  await summary.click();
  await expect(card).toHaveAttribute("open", "");
}

test("Desktop opens a clipped Swarm tool result by keyboard and renders all persisted Unicode lines in its detail panel", { tag }, async ({ page, product, workspace }) => {
  const id = workspace.sessionId;
  await prepare(page, product, id, "Read the complete tool observation");
  const path = "multiline-calibration.txt";
  const text = Array.from({ length: 40 }, (_, index) => `测量 ${index + 1} 的校准结果 α。`).join("\n");
  await upload(page, product, id, path, text);
  const { run, trace } = await send(page, product, id, "Display the long calibration text.", "read_file", { path });
  expect(trace.outputStream).toBeTruthy();
  const expected = await product.api(`/api/sessions/${id}/runs/${run.id}/streams/${trace.outputStream}/events?after=0`) as SessionRunEvent[];
  const chunks = expected.flatMap(row => row.event.type === "tool.output" && !row.event.progress ? [row.event.chunk] : []);
  expect(chunks.join("").trimEnd()).toBe(text);
  const card = await openCard(page, "completed");
  const output = section(card, "Output");
  await expect(output.locator(".tool-io-code")).toHaveClass(/is-clipped/u);
  await output.getByRole("button").press("Enter");
  await expect(panel(page)).toBeVisible();
  expect(await body(panel(page)).textContent()).toBe(text);
  await expect(panel(page).getByRole("button")).toHaveCount(0);
});

test("Desktop switches the open panel between stdout and stderr from one actual Swarm Runner execution", { tag }, async ({ page, product, workspace }) => {
  const id = workspace.sessionId;
  await prepare(page, product, id, "Separate the two Runner streams");
  const { trace } = await send(page, product, id, "Report both calibration channels.", "run_shell", {
    command: "printf 'observable result α\\n'; printf 'diagnostic channel β\\n' >&2",
  });
  expect(trace.name).toBe("run_shell");
  const card = await openCard(page, "completed");
  await section(card, "stdout").getByRole("button").click();
  await expect(body(panel(page))).toHaveText("observable result α");
  await section(card, "stderr").getByRole("button").press("Space");
  await expect(body(panel(page))).toHaveText("diagnostic channel β");
  await expect(panel(page)).not.toContainText("observable result α");
});

test("Desktop keeps a failed Swarm file result separate from a later successful file read in the same conversation", { tag }, async ({ page, product, workspace }) => {
  const id = workspace.sessionId;
  await prepare(page, product, id, "Repair a failed file lookup");
  const path = "measurement-to-restore.txt";
  const failure = await send(page, product, id, "Read the currently unavailable observation.", "read_file", { path });
  expect(failure.trace.status).toBe("failed");
  const failedCard = await openCard(page, "failed");
  await section(failedCard, "Error").getByRole("button").click();
  await expect(body(panel(page))).toContainText(path);
  const message = "The restored observation is 0.448 µm.";
  await upload(page, product, id, path, message);
  const success = await send(page, product, id, "Read the same file after uploading it.", "read_file", { path });
  expect(success.trace.id).not.toBe(failure.trace.id);
  const completeCard = await openCard(page, "completed");
  await section(completeCard, "Output").getByRole("button").click();
  await expect(body(panel(page))).toHaveText(message);
  await section(failedCard, "Error").getByRole("button").click();
  await expect(body(panel(page))).toContainText(path);
  await expect(body(panel(page))).not.toContainText(message);
});

test("Desktop keeps the exact multi-argument Swarm input open on repeated selection and returns to the prior panel group", { tag }, async ({ page, product, workspace }) => {
  const id = workspace.sessionId;
  await prepare(page, product, id, "Calibrate a paged observation");
  const path = "calibration-offset-α.txt";
  await upload(page, product, id, path, "First line\nRead from the second line\nLast line");
  const { trace, events } = await send(page, product, id, "Read the second calibration line.", "read_file", { path, offset: 2, limit: 1 });
  const started = events.flatMap(row => row.event.type === "tool.started" && row.event.trace.id === trace.id ? [row.event.trace] : []);
  expect(started).toHaveLength(1);
  expect(started[0]?.args).toMatchObject({ path, offset: 2, limit: 1 });
  const card = await openCard(page, "completed");
  const input = section(card, "Input").getByRole("button");
  await input.click();
  const text = await body(panel(page)).textContent();
  expect(text?.split("\n").slice(0, 1)).toEqual([path]);
  expect(text?.split("\n").slice(1).sort()).toEqual(["limit: 1", "offset: 2"]);
  await input.press("Enter");
  await expect(body(panel(page))).toHaveText(text!);
  await page.getByRole("button", { name: "Back to artifacts and files" }).click();
  await expect(panel(page)).toHaveCount(0);
  await expect(page.locator(".panel-group-tabs").getByRole("tab", { selected: true })).toBeVisible();
});

test("Desktop reopens the original Swarm result after the workspace file is overwritten and a later run reads the new bytes", { tag }, async ({ page, product, workspace }) => {
  const id = workspace.sessionId;
  const title = "Read dated calibration observations";
  await prepare(page, product, id, title);
  const path = "observations.txt";
  const firstText = "Original instrument observation: 0.25 μm.";
  const secondText = "Revised instrument observation: 0.40 μm.";
  await upload(page, product, id, path, firstText);
  const first = await send(page, product, id, "Read the original instrument observation.", "read_file", { path });
  await upload(page, product, id, path, secondText, "overwrite");
  const second = await send(page, product, id, "Read the updated instrument observation.", "read_file", { path });
  expect(first.trace.outputStream).toBeTruthy();
  expect(second.trace.outputStream).toBeTruthy();
  expect(first.trace.outputStream).not.toBe(second.trace.outputStream);
  await page.reload();
  await select(page, title);
  const original = await openCard(page, "completed", 0);
  await section(original, "Output").getByRole("button").click();
  await expect(body(panel(page))).toHaveText(firstText);
  const updated = await openCard(page, "completed", 1);
  await section(updated, "Output").getByRole("button").click();
  await expect(body(panel(page))).toHaveText(secondText);
});

test("a failed Desktop read of a Swarm output stream is remembered on toggle and recovers after reloading", { tag }, async ({ page, product, workspace }) => {
  const id = workspace.sessionId;
  const title = "Recover a stored observation stream";
  await prepare(page, product, id, title);
  const path = "recover-output.txt";
  const text = Array.from({ length: 35 }, (_, index) => `Durable reading ${index + 1} β`).join("\n");
  await upload(page, product, id, path, text);
  const { run, trace } = await send(page, product, id, "Keep the complete recoverable result.", "read_file", { path });
  expect(trace.outputStream).toBeTruthy();
  const endpoint = outputEndpoint(id, run.id, trace.outputStream!);
  let requests = 0;
  await page.route(endpoint, async route => {
    requests++;
    await route.fulfill({ status: 503, json: { error: "Owned temporary output stream fault" } });
  });
  const failedRead = page.waitForResponse(response => endpoint(new URL(response.url())) && response.status() === 503);
  const card = await openCard(page, "completed");
  await failedRead;
  await expect(card).not.toContainText("Durable reading 35 β");
  await refold(card);
  expect(requests).toBe(1);
  await page.unroute(endpoint);
  await page.reload();
  await select(page, title);
  const restored = await openCard(page, "completed");
  await expect(body(section(restored, "Output"))).toContainText("Durable reading 35 β");
  await section(restored, "Output").getByRole("button").click();
  expect((await body(panel(page)).textContent())?.trimEnd()).toBe(text);
});

test("Desktop clears an open Swarm tool result on session change and resolves the original output afresh on return", { tag }, async ({ page, product, workspace }) => {
  const id = workspace.sessionId;
  const title = "Original calibration task";
  const sibling = "Independent calibration task";
  const siblingSession = await product.api(`/api/projects/${workspace.id}/sessions`, { title: sibling }, "POST");
  expect(siblingSession.id).toBeTruthy();
  await prepare(page, product, id, title);
  const path = "original-owner.txt";
  const text = "This observation belongs to the original calibration task.";
  await upload(page, product, id, path, text);
  const { run, trace } = await send(page, product, id, "Read the original task's calibration result.", "read_file", { path });
  expect(trace.outputStream).toBeTruthy();
  await section(await openCard(page, "completed"), "Output").getByRole("button").click();
  await expect(body(panel(page))).toHaveText(text);
  // An empty Session intentionally renders Landing, without SessionBar. Verify
  // the real detail response and selected sidebar row instead of requiring a
  // transcript header that this Session must not have.
  const detailResponse = (sessionId: string) => page.waitForResponse(response =>
    new URL(response.url()).pathname === `/api/sessions/${sessionId}`
    && response.request().method() === "GET" && response.ok());
  const siblingDetail = detailResponse(siblingSession.id);
  await page.locator(".side-session-name").filter({ hasText: sibling }).click();
  expect(await (await siblingDetail).json()).toMatchObject({ id: siblingSession.id, title: sibling, messages: [] });
  await expect(page.locator(".side-row.is-active .side-session-name")).toHaveText(sibling);
  await expect(page.locator(".task-head-title")).toHaveCount(0);
  await expect(page.getByPlaceholder("What can I help you with…", { exact: true })).toBeVisible();
  await expect(panel(page)).toHaveCount(0);
  await expect(page.locator(".tool-card")).toHaveCount(0);
  await expect(page.getByText(text, { exact: true })).toHaveCount(0);
  const originalDetail = detailResponse(id);
  const endpoint = outputEndpoint(id, run.id, trace.outputStream!);
  // Register before returning: the card may fetch its output as it mounts.
  const reread = page.waitForResponse(response => endpoint(new URL(response.url()))
    && response.request().method() === "GET" && response.ok());
  await select(page, title);
  expect(await (await originalDetail).json()).toMatchObject({ id, title });
  await expect(page.locator(".side-row.is-active .side-session-name")).toHaveText(title);
  await expect(panel(page)).toHaveCount(0);
  await section(await openCard(page, "completed"), "Output").getByRole("button").click();
  const records = await (await reread).json() as SessionRunEvent[];
  const chunks = records.flatMap(row => row.event.type === "tool.output" && !row.event.progress ? [row.event.chunk] : []);
  expect(chunks.join("").trimEnd()).toBe(text);
  await expect(body(panel(page))).toHaveText(text);
});
