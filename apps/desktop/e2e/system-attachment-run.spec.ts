// Copyright (C) 2026 Huawei Technologies Co., Ltd.
// SPDX-License-Identifier: Apache-2.0

/**
 * E2E-META
 * Purpose: Verify attachment run through the Desktop product flow.
 * Steps:
 *   1. Verify that a renamed composer upload feeds the new file to the actual Agent while the pre-existing bytes stay intact.
 *   2. Also verify that an upload reply arriving after card removal keeps only the workspace file the next actual Agent can read.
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
import type { SessionDetail, SessionRun, SessionRunEvent } from "@sciencediscovery/schema";
import { verifySwarmRuntime } from "../../../test/api/swarm-runtime.fixture.js";
import { expect, test, type Product } from "./system-fixture.js";

const tags = ["@category:st", "@status:external", "@isolation:global", "@os:linux", "@arch:amd64", "@arch:arm64", "@model:mock", "@mocked"];

test.use({ productEnvironment: { SCIENCE_AGENT_EXECUTOR: "jiuwenswarm" } });
test.beforeAll(verifySwarmRuntime);

async function openSession(page: Page, product: Product, session: string, title: string) {
  await product.api(`/api/sessions/${session}`, { title }, "PATCH");
  await page.reload();
  const heading = page.locator(".task-head-title");
  const row = page.locator(".side-session").filter({ hasText: title });
  const hasTitle = async () => await heading.isVisible() && await heading.textContent() === title;
  await expect.poll(async () => await hasTitle() || await row.isVisible()).toBe(true);
  if (!await hasTitle()) await row.click();
  await expect(heading).toHaveText(title);
  await expect(page.locator("#composer-textarea")).toBeEditable();
}

function choose(page: Page, name: string, text: string) {
  return page.locator(".composer-file-input").setInputFiles({ name, mimeType: "text/plain", buffer: Buffer.from(text, "utf8") });
}

async function send(page: Page, text: string) {
  await page.locator("#composer-textarea").fill(text);
  await page.getByRole("button", { name: "Send", exact: true }).click();
}

async function completedRead(page: Page, product: Product, session: string, file: string, storedText: string, expectedRuns: number) {
  product.protocol.toolCalls.push({ name: "read_file", arguments: { path: file } });
  await send(page, `Read the workspace measurement in ${file}.`);
  const entry = `/api/sessions/${session}`;
  const runs = () => product.api(`${entry}/runs`) as Promise<SessionRun[]>;
  await expect.poll(async () => (await runs()).map(run => run.status), { timeout: 35_000 })
    .toEqual(Array(expectedRuns).fill("completed"));
  await expect(page.getByRole("button", { name: "Stop", exact: true })).toHaveCount(0);
  const run = (await runs()).at(-1)!;
  const events = await product.api(`${entry}/runs/${run.id}/events`) as SessionRunEvent[];
  expect(events.filter(record => record.event.type === "tool.completed" && record.event.trace.name === "read_file")).toHaveLength(1);
  const transcript = await product.api(entry) as SessionDetail;
  const receipt = transcript.messages.at(-1)?.modelContext?.find(item => item.role === "tool" && item.name === "read_file");
  expect(String(receipt?.content)).toContain(storedText);
  await expect(page.locator(".message.assistant").filter({ hasNotText: "Owned existing conversation history." }).last()).toContainText("Owned final answer.");
}

async function download(product: Product, session: string, path: string) {
  const response = await fetch(`${product.origin}/api/sessions/${session}/file?${new URLSearchParams({ path })}`, {
    headers: { authorization: `Bearer ${product.token}` },
    signal: AbortSignal.timeout(15_000),
  });
  expect(response.status).toBe(200);
  return response.text();
}

test("a renamed composer upload feeds the new file to the actual Agent while the pre-existing bytes stay intact", { tag: tags }, async ({ page, product, workspace }) => {
  await openSession(page, product, workspace.sessionId, "Desktop attachment collision");
  const name = "calibration.txt";
  await choose(page, name, "original reference Ω 5");
  await expect(page.locator(".attach-card.is-uploaded")).toHaveCount(1);
  const response = page.waitForResponse(reply => reply.request().method() === "POST" && reply.url().includes("/workspace/upload"));
  await choose(page, name, "new reference Ω 11");
  const result = await (await response).json() as { uploaded: Array<{ path: string; originalName: string; status: string }> };
  const renamed = result.uploaded[0];
  expect(renamed).toMatchObject({ originalName: name, status: "renamed" });
  expect(renamed!.path).not.toBe(name);
  await expect(page.locator(".attach-card.is-uploaded")).toHaveCount(2);
  await completedRead(page, product, workspace.sessionId, renamed!.path, "new reference Ω 11", 1);
  await expect(page.locator(".attach-card")).toHaveCount(0);
  expect(await download(product, workspace.sessionId, name)).toBe("original reference Ω 5");
  expect(await download(product, workspace.sessionId, renamed!.path)).toBe("new reference Ω 11");
});

test("a failed upload stays actionable after a completed turn and its repaired bytes reach the next actual Agent run", { tag: tags }, async ({ page, product, workspace }) => {
  await openSession(page, product, workspace.sessionId, "Desktop retry between turns");
  const file = "validation.txt";
  const route = `**/api/sessions/${workspace.sessionId}/workspace/upload*`;
  await page.route(route, handler => handler.abort("failed"), { times: 1 });
  await choose(page, file, "recovered measurement: 42");
  const failed = page.locator(".attach-card.is-failed");
  await expect(failed).toContainText(file);
  await send(page, "Record that the measurement file will be repaired.");
  const entry = `/api/sessions/${workspace.sessionId}`;
  await expect.poll(async () => (await product.api(`${entry}/runs`) as SessionRun[]).map(run => run.status),
    { timeout: 35_000 }).toEqual(["completed"]);
  await expect(page.getByRole("button", { name: "Stop", exact: true })).toHaveCount(0);
  await expect(failed).toContainText(file);
  await failed.getByRole("button", { name: "Retry", exact: true }).click();
  await expect(page.locator(".attach-card.is-uploaded")).toContainText(file);
  await completedRead(page, product, workspace.sessionId, file, "recovered measurement: 42", 2);
  await expect(page.locator(".attach-card")).toHaveCount(0);
  expect(await download(product, workspace.sessionId, file)).toBe("recovered measurement: 42");
});

test("an upload reply arriving after card removal keeps only the workspace file the next actual Agent can read", { tag: tags }, async ({ page, product, workspace }) => {
  await openSession(page, product, workspace.sessionId, "Desktop remove pending attachment");
  const file = "retained-after-remove.txt";
  const route = `**/api/sessions/${workspace.sessionId}/workspace/upload*`;
  const release = Promise.withResolvers<void>();
  const arrived = Promise.withResolvers<void>();
  await page.route(route, async request => {
    arrived.resolve();
    await release.promise;
    await request.continue();
  });
  try {
    await choose(page, file, "retained workspace measurement: 6.2");
    await arrived.promise;
    await expect(page.locator(".attach-card.is-uploading")).toContainText(file);
    await page.getByRole("button", { name: `Remove ${file}`, exact: true }).click();
    await expect(page.locator(".attach-card")).toHaveCount(0);
    const finished = page.waitForResponse(reply => reply.request().method() === "POST" && reply.url().includes("/workspace/upload"));
    release.resolve();
    expect((await finished).status()).toBe(201);
    await expect(page.getByRole("button", { name: "Upload files", exact: true })).toBeEnabled();
    await expect(page.locator(".attach-card")).toHaveCount(0);
    await completedRead(page, product, workspace.sessionId, file, "retained workspace measurement: 6.2", 1);
    expect(await download(product, workspace.sessionId, file)).toBe("retained workspace measurement: 6.2");
  } finally {
    release.resolve();
    await page.unroute(route);
  }
});
