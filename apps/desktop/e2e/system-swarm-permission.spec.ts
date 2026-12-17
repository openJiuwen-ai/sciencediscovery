// Copyright (C) 2026 Huawei Technologies Co., Ltd.
// SPDX-License-Identifier: Apache-2.0

/**
 * E2E-META
 * Purpose: Verify swarm permission through the Desktop product flow.
 * Steps:
 *   1. Verify that reloading Desktop after a real Swarm approval preserves the completed tool receipt without dispatching it again.
 *   2. Also verify that a failed desktop decision transport keeps the real Swarm approval pending and a later Allow once reaches the Runner.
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

import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import type { Page } from "@playwright/test";
import type { PermissionRequest, SessionRun } from "@sciencediscovery/schema";
import { verifySwarmRuntime } from "../../../test/api/swarm-runtime.fixture.js";
import { expect, test, type Product } from "./system-fixture.js";

test.use({ productEnvironment: { ROUND2_REAL_RUNNER: "1", SCIENCE_AGENT_EXECUTOR: "jiuwenswarm" } });
test.beforeAll(verifySwarmRuntime);

const tag = ["@category:st", "@status:external", "@isolation:global", "@os:linux", "@arch:amd64", "@arch:arm64", "@model:mock", "@mocked"];
const card = (page: Page) => page.locator(".permission-card");

async function open(page: Page, title: string) {
  const heading = page.locator(".task-head-title");
  const row = page.locator(".side-session").filter({ hasText: title });
  const active = async () => await heading.isVisible() && await heading.textContent() === title;
  await expect.poll(async () => await active() || await row.isVisible()).toBe(true);
  if (!await active()) await row.click();
  await expect(heading).toHaveText(title);
}

async function setup(page: Page, product: Product, id: string, title: string) {
  expect(product.runner?.pid).toBeGreaterThan(0);
  await product.api(`/api/sessions/${id}`, { title, enabledSkillIds: [], skillSelectionMode: "selected" }, "PATCH");
  await product.api(`/api/sessions/${id}`, { approvalMode: "ask_for_dangerous" }, "PATCH");
  await page.reload();
  await open(page, title);
}

const requests = async (product: Product, id: string) => await product.api(`/api/permission-requests?sessionId=${id}`) as PermissionRequest[];

async function writeThroughModel(page: Page, product: Product, file: string, message: string) {
  product.protocol.toolCalls.push({ name: "run_shell", arguments: { command: `printf '%s' '${message}' > ${file}` } });
  await page.locator("#composer-textarea").fill(`Place the owned calibration reading in ${file}.`);
  await page.getByRole("button", { name: "Send", exact: true }).click();
}

async function pending(page: Page, product: Product, id: string) {
  await expect(card(page)).toHaveCount(1, { timeout: 45_000 });
  const current = (await requests(product, id)).filter(item => item.state === "pending");
  expect(current).toHaveLength(1);
  expect(current[0]?.executionId).toBeTruthy();
  return current[0]!;
}

async function decision(page: Page, label: string) {
  await card(page).getByRole("button", { name: label, exact: true }).click();
  await expect(card(page)).toHaveCount(0);
}

async function finished(product: Product, id: string, status: SessionRun["status"] = "completed") {
  await expect.poll(async () => ((await product.api(`/api/sessions/${id}/runs`)) as SessionRun[]).at(-1)?.status,
    { timeout: 45_000 }).toBe(status);
}

const output = (product: Product, project: string, session: string, file: string) =>
  readFile(resolve(product.data, "projects", project, "sessions", session, "workspace", file), "utf8");

test("reloading Desktop after a real Swarm approval preserves the completed tool receipt without dispatching it again", { tag }, async ({ page, product, workspace }) => {
  const title = "Saved Swarm approval after reload";
  await setup(page, product, workspace.sessionId, title);
  const file = "reload-permission.txt";
  await writeThroughModel(page, product, file, "one authorized calibration");
  const before = await pending(page, product, workspace.sessionId);
  await expect(output(product, workspace.id, workspace.sessionId, file)).rejects.toMatchObject({ code: "ENOENT" });
  await decision(page, "Allow once");
  await finished(product, workspace.sessionId);
  await page.reload();
  await open(page, title);
  await expect(card(page)).toHaveCount(0);
  await expect(page.locator(".tool-card.is-completed")).toHaveCount(1);
  expect(await output(product, workspace.id, workspace.sessionId, file)).toBe("one authorized calibration");
  expect((await requests(product, workspace.sessionId)).filter(item => item.state === "allowed").map(item => item.id)).toEqual([before.id]);
  const executions = await product.api(`/api/sessions/${workspace.sessionId}/execution-runs`) as Array<{ status: string }>;
  expect(executions.filter(item => item.status === "succeeded")).toHaveLength(1);
});

test("Desktop Stop while an actual Swarm approval waits cancels its receipt and leaves the Runner file absent", { tag }, async ({ page, product, workspace }) => {
  await setup(page, product, workspace.sessionId, "Stop a pending Swarm approval");
  const file = "stopped-before-run.txt";
  await writeThroughModel(page, product, file, "should remain unwritten");
  const approval = await pending(page, product, workspace.sessionId);
  await page.getByRole("button", { name: "Stop", exact: true }).click();
  await finished(product, workspace.sessionId, "cancelled");
  await expect(card(page)).toHaveCount(0);
  expect((await requests(product, workspace.sessionId)).find(item => item.id === approval.id)?.state).toBe("cancelled");
  await expect(output(product, workspace.id, workspace.sessionId, file)).rejects.toMatchObject({ code: "ENOENT" });
  const executions = await product.api(`/api/sessions/${workspace.sessionId}/execution-runs`) as Array<{ status: string }>;
  expect(executions).toEqual([]);
});

test("authorizing the sibling Desktop session's real Swarm approval leaves the first session pending and its Runner file absent", { tag }, async ({ page, product, workspace }) => {
  const left = "Original pending Swarm approval";
  const right = "Sibling pending Swarm approval";
  const other = await product.api(`/api/projects/${workspace.id}/sessions`, { title: right, approvalMode: "ask_for_dangerous" });
  await setup(page, product, workspace.sessionId, left);
  await writeThroughModel(page, product, "first-scope.txt", "original scope");
  const first = await pending(page, product, workspace.sessionId);
  await open(page, right);
  await expect(card(page)).toHaveCount(0);
  await writeThroughModel(page, product, "second-scope.txt", "sibling scope");
  const second = await pending(page, product, other.id);
  expect(second.id).not.toBe(first.id);
  await decision(page, "Allow once");
  await finished(product, other.id);
  expect((await requests(product, workspace.sessionId)).find(item => item.id === first.id)?.state).toBe("pending");
  expect(await output(product, workspace.id, other.id, "second-scope.txt")).toBe("sibling scope");
  await expect(output(product, workspace.id, workspace.sessionId, "first-scope.txt")).rejects.toMatchObject({ code: "ENOENT" });
  expect((await requests(product, other.id)).find(item => item.id === second.id)?.state).toBe("allowed");
  await product.api(`/api/permission-requests/${first.id}/decision`, { decision: "deny" }, "POST");
  await finished(product, workspace.sessionId);
  expect((await requests(product, workspace.sessionId)).find(item => item.id === first.id)?.state).toBe("denied");
  await expect(output(product, workspace.id, workspace.sessionId, "first-scope.txt")).rejects.toMatchObject({ code: "ENOENT" });
});

test("a failed desktop decision transport keeps the real Swarm approval pending and a later Allow once reaches the Runner", { tag }, async ({ page, product, workspace }) => {
  await setup(page, product, workspace.sessionId, "Swarm decision transport retry");
  const file = "after-decision-retry.txt";
  await writeThroughModel(page, product, file, "approved after retry");
  const approval = await pending(page, product, workspace.sessionId);
  const endpoint = "**/api/permission-requests/*/decision";
  let attempts = 0;
  await page.route(endpoint, async route => {
    attempts++;
    if (attempts === 1) await route.fulfill({ status: 502, json: { error: "Owned decision transport outage" } });
    else await route.continue();
  });
  try {
    const allow = card(page).getByRole("button", { name: "Allow once", exact: true });
    await allow.click();
    await expect.poll(() => attempts).toBe(1);
    await expect(allow).toBeEnabled();
    expect((await requests(product, workspace.sessionId)).find(item => item.id === approval.id)?.state).toBe("pending");
    await expect(output(product, workspace.id, workspace.sessionId, file)).rejects.toMatchObject({ code: "ENOENT" });
    await decision(page, "Allow once");
    await finished(product, workspace.sessionId);
    expect(attempts).toBe(2);
    expect(await output(product, workspace.id, workspace.sessionId, file)).toBe("approved after retry");
  } finally {
    await page.unroute(endpoint);
  }
});
