// Copyright (C) 2026 Huawei Technologies Co., Ltd.
// SPDX-License-Identifier: Apache-2.0

/**
 * E2E-META
 * Purpose: Verify about reading and chat through the Desktop product flow.
 * Steps:
 *   1. Verify that About reads the installed build from the authenticated Control API.
 *   2. Also verify that a failed Swarm turn lists and opens a Runner-written image without a declared artifact.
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

import type { Page } from "@playwright/test";
import type { SessionDetail, SessionRun } from "@sciencediscovery/schema";
import { expect, test, type Product } from "./system-fixture.js";

const tag = ["@category:st", "@status:reviewed", "@isolation:global", "@os:linux", "@arch:amd64", "@model:mock", "@mocked", "@swarm:required"];

const build = {
  appVersion: "0.99.7",
  repoCommit: "dc557580ca42a9c1dc557580ca42a9c1dc557580",
  builtAt: "2026-11-30T18:26:01Z",
};

test.use({ productEnvironment: {
  SD_BUILD_APP_VERSION: build.appVersion, SD_BUILD_COMMIT: build.repoCommit, SD_BUILD_AT: build.builtAt,
  ROUND2_REAL_RUNNER: "1",
} });

async function openSession(page: Page, product: Product, id: string, title: string) {
  const scope = `/api/sessions/${id}`;
  await product.api(scope, { title, enabledSkillIds: [], skillSelectionMode: "selected" }, "PATCH");
  await page.reload();
  const heading = page.locator(".task-head-title");
  if (await heading.textContent() !== title) await page.locator(".side-session").filter({ hasText: title }).click();
  await expect(heading).toHaveText(title);
  return scope;
}

async function send(page: Page, prompt: string) {
  await page.locator("#composer-textarea").fill(prompt);
  await page.getByRole("button", { name: "Send", exact: true }).click();
}

function runs(product: Product, scope: string): Promise<SessionRun[]> {
  return product.api(`${scope}/runs`);
}

test("R2-ISSUE-1823 About reads the installed build from the authenticated Control API", { tag }, async ({ page, product, openSettings }) => {
  const health = await product.api("/health");
  expect(health.build).toMatchObject(build);
  const liveness = await fetch(`${product.origin}/health`);
  expect(liveness.status).toBe(200);
  expect(await liveness.json()).not.toHaveProperty("build");

  const readHealth = page.waitForResponse(response => new URL(response.url()).pathname === "/api/health" && response.ok());
  const settings = await openSettings("About");
  expect((await (await readHealth).json()).build).toMatchObject(build);
  // The page is the version line (design D4): the label, the running version
  // with its leading "v", and the button that checks for an update. The commit
  // and the build time are no longer drawn here; the authenticated Control API
  // above is where they are read.
  await expect(settings.getByText("Current version", { exact: true })).toBeVisible();
  await expect(settings.getByText(`v${build.appVersion}`, { exact: true })).toBeVisible();
  await expect(settings.getByRole("button", { name: "Check for updates", exact: true })).toBeAttached();
  await expect(settings.getByRole("link", { name: build.repoCommit.slice(0, 8), exact: true })).toHaveCount(0);
  await expect(settings.getByText(build.builtAt, { exact: false })).toHaveCount(0);
});

test("R2-ISSUE-1833 copying a persisted Desktop prompt preserves the original user text", { tag }, async ({ page, product, workspace }) => {
  await page.context().grantPermissions(["clipboard-read", "clipboard-write"], { origin: product.desktop });
  const scope = await openSession(page, product, workspace.sessionId, "Owned prompt copy regression");
  const prompt = "Compare the two calibration measurements.\nKeep the value α  0.17 verbatim.";
  await send(page, prompt);
  await expect.poll(async () => (await runs(product, scope)).map(run => run.status)).toEqual(["completed"]);
  await page.reload();

  const user = page.locator(".message.user").filter({ hasText: "Compare the two calibration measurements." });
  await expect(user).toHaveCount(1);
  await user.hover();
  await user.getByRole("button", { name: "Copy prompt", exact: true }).click();
  await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe(prompt);
  expect((await runs(product, scope)).map(run => run.prompt)).toEqual([prompt]);
});

test("R2-ISSUE-1844 one click on a failed Swarm card resends the original prompt as one new durable run", { tag }, async ({ page, product, workspace }) => {
  const scope = await openSession(page, product, workspace.sessionId, "Owned retry-card regression");
  const prompt = "Record the calibration and compare both measurements.\nPreserve the original two lines.";
  product.protocol.streamFailureStatus = 503;
  try {
    await send(page, prompt);
    await expect.poll(async () => (await runs(product, scope)).map(run => run.status), { timeout: 90_000 }).toEqual(["failed"]);
  } finally {
    delete product.protocol.streamFailureStatus;
  }
  const [failed] = await runs(product, scope);
  expect(failed?.prompt).toBe(prompt);
  const retry = page.locator(".run-failure").getByRole("button", { name: "Retry", exact: true });
  await expect(retry).toBeEnabled();
  await retry.click();
  await expect.poll(async () => (await runs(product, scope)).map(run => run.status)).toEqual(["failed", "completed"]);
  const [original, replacement] = await runs(product, scope);
  expect(original?.id).toBe(failed?.id);
  expect(replacement?.id).not.toBe(original?.id);
  expect(replacement?.prompt).toBe(prompt);
  const detail: SessionDetail = await product.api(scope);
  expect(detail.messages.filter(row => row.role === "user").map(row => row.content)).toEqual([prompt, prompt]);
  await expect(page.locator(".message.assistant").filter({ hasNotText: "Owned existing conversation history." }).last()).toContainText("Owned final answer.");
});

test("R2-ISSUE-1807 a real uploaded document stays open through entering and leaving Desktop reading mode", { tag }, async ({ page, product, workspace }) => {
  await page.setViewportSize({ width: 1700, height: 980 });
  const scope = `/api/sessions/${workspace.sessionId}`;
  const filename = "field-notes.md";
  const marker = "Observed calibration offset 0.17";
  const upload = await page.request.post(`${product.origin}${scope}/workspace/upload`, {
    headers: { authorization: `Bearer ${product.token}` },
    multipart: { files: { name: filename, mimeType: "text/markdown", buffer: Buffer.from(`# Field notes\n\n${marker}\n`) } },
  });
  expect(upload.status(), await upload.text()).toBe(201);
  await openSession(page, product, workspace.sessionId, "Owned full-screen document regression");

  const workspaceTab = page.getByRole("tab", { name: "Workspace", exact: true });
  if (!await workspaceTab.isVisible()) await page.getByRole("button", { name: "Workspace panel", exact: true }).click();
  await workspaceTab.click();
  await page.locator(".panel-list-row").filter({ hasText: filename }).click();
  const panel = page.locator(".workspace-panel");
  const reading = panel.locator(".doc-body");
  await expect(reading).toContainText(marker);
  const width = await panel.evaluate(element => element.getBoundingClientRect().width);
  await panel.getByRole("button", { name: "Read full screen", exact: true }).click();
  await expect(panel).toHaveClass(/\bis-fullscreen\b/);
  await expect.poll(() => panel.evaluate(element => element.getBoundingClientRect().width)).toBeGreaterThan(width);
  await expect(reading).toContainText(marker);
  await page.keyboard.press("Escape");
  await expect(panel).not.toHaveClass(/\bis-fullscreen\b/);
  await expect(reading).toContainText(marker);
  await expect(panel.locator(".doc-tab.is-active")).toContainText(filename);
});

test("R2-ISSUE-1797 a failed Swarm turn lists and opens a Runner-written image without a declared artifact", { tag }, async ({ page, product, workspace }) => {
  const scope = await openSession(page, product, workspace.sessionId, "Owned turn file delivery regression");
  await product.api(scope, { approvalMode: "always_allow" }, "PATCH");
  const filename = "calibration-output.svg";
  const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="24" height="12"><rect width="24" height="12" fill="navy"/></svg>';
  product.protocol.toolCalls.push({ name: "run_shell", arguments: { command: `printf '%s' '${svg}' > ${filename}` } });
  product.protocol.streamFailureStatus = 503;
  try {
    await send(page, "Generate the requested calibration image in the workspace.");
    await expect.poll(async () => (await runs(product, scope)).map(run => run.status), { timeout: 90_000 }).toEqual(["failed"]);
  } finally {
    delete product.protocol.streamFailureStatus;
  }
  const output = await fetch(`${product.origin}${scope}/file?${new URLSearchParams({ path: filename })}`, {
    headers: { authorization: `Bearer ${product.token}` },
  });
  expect(output.status).toBe(200);
  expect(await output.text()).toBe(svg);
  expect(await product.api(`${scope}/artifact-outputs`)).toEqual([]);
  await expect(page.locator(".run-failure")).toBeVisible();
  const file = page.locator(".turn-files").getByRole("button", { name: /calibration-output\.svg/u });
  await expect(file).toBeVisible();
  await file.click();
  const panel = page.locator(".workspace-panel");
  const diff = panel.locator(".file-diff");
  await expect(diff.locator(".file-diff-path")).toHaveText(filename);
  await expect(diff.locator(".file-diff-unified-line.is-added .file-diff-text")).toHaveText(svg);

  await panel.getByRole("tab", { name: "Workspace", exact: true }).click();
  await panel.locator(".panel-list-row").filter({ hasText: filename }).click();
  const image = panel.locator(".doc-body img");
  await expect(image).toBeVisible();
  await expect.poll(() => image.evaluate(element => (element as HTMLImageElement).naturalWidth)).toBe(24);
});
