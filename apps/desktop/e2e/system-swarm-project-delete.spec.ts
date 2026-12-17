// Copyright (C) 2026 Huawei Technologies Co., Ltd.
// SPDX-License-Identifier: Apache-2.0

/**
 * E2E-META
 * Purpose: Verify swarm project delete through the Desktop product flow.
 * Steps:
 *   1. Verify that Desktop requires the exact project name and an intentional Enter before deleting a completed Swarm project.
 *   2. Also verify that a delayed successful project deletion response leaves the newly selected Swarm conversation open.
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
import type { SessionDetail, SessionRun } from "@sciencediscovery/schema";
import { verifySwarmRuntime } from "../../../test/api/swarm-runtime.fixture.js";
import { expectOwnedPartialAnswer, expect, test as base, type Product } from "./system-fixture.js";

const test = base.extend({
  productEnvironment: [async ({}, use) => { await use({ SCIENCE_AGENT_EXECUTOR: "jiuwenswarm" }); }, { scope: "worker" }],
});
test.beforeAll(verifySwarmRuntime);
const tag = ["@category:st", "@status:external", "@isolation:global", "@os:linux", "@arch:amd64", "@arch:arm64", "@model:mock", "@mocked"];

type OwnedProject = { id: string; title: string; session: string; sessionTitle: string };

async function nameProject(product: Product, id: string, session: string, title: string): Promise<OwnedProject> {
  const sessionTitle = `${title} session`;
  const project = await product.api(`/api/projects/${id}`, { name: title }, "PATCH");
  expect(project.name).toBe(title);
  await product.api(`/api/sessions/${session}`, { title: sessionTitle, modelId: product.model.id, enabledSkillIds: [], skillSelectionMode: "selected" }, "PATCH");
  return { id, title, session, sessionTitle };
}

async function createProject(product: Product, title: string) {
  const created = await product.api("/api/projects", { name: title });
  return nameProject(product, created.project.id, created.firstSession.id, title);
}

const heading = (page: Page) => page.locator(".side-row.is-active .side-session-name");
const projectRow = (page: Page, project: OwnedProject) => page.locator(".side-row.side-project").filter({ hasText: project.title });

async function showSidebar(page: Page) {
  const show = page.getByRole("button", { name: "Show sidebar", exact: true });
  if (await show.isVisible()) await show.click();
}

async function openSession(page: Page, project: OwnedProject) {
  await showSidebar(page);
  await expect(projectRow(page, project)).toBeVisible();
  const group = page.getByRole("button", { name: project.title, exact: true });
  if (await group.getAttribute("aria-expanded") === "false") await group.click();
  const row = page.locator(".side-session").filter({ hasText: project.sessionTitle });
  await row.click();
  await expect(heading(page)).toHaveText(project.sessionTitle);
  await expect(page.locator("#composer-textarea")).toBeVisible();
}

async function askToDelete(page: Page, project: OwnedProject) {
  await showSidebar(page);
  await projectRow(page, project).hover();
  await projectRow(page, project).getByRole("button", { name: "Project menu", exact: true }).click();
  await page.getByRole("menuitem", { name: "Delete", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: project.title, exact: true });
  await expect(dialog).toBeVisible();
  return { dialog, field: dialog.getByRole("textbox"), accept: dialog.getByRole("button", { name: "Delete", exact: true }) };
}

function deleteResponse(page: Page, project: OwnedProject) {
  return page.waitForResponse(response => response.request().method() === "DELETE" && new URL(response.url()).pathname === `/api/projects/${project.id}`);
}

async function send(page: Page, prompt: string) {
  await page.locator("#composer-textarea").fill(prompt);
  await page.getByRole("button", { name: "Send", exact: true }).click();
}

async function completed(product: Product, session: string, prompt: string) {
  const path = `/api/sessions/${session}`;
  const state = () => product.api(`${path}/runs`) as Promise<SessionRun[]>;
  await expect.poll(async () => (await state()).at(-1)?.status, { timeout: 35_000 }).toBe("completed");
  const detail = await product.api(path) as SessionDetail;
  expect(detail.messages.filter(message => message.role === "user" && message.content === prompt)).toHaveLength(1);
  return (await state()).at(-1)!;
}

test("Desktop requires the exact project name and an intentional Enter before deleting a completed Swarm project", { tag }, async ({ page, product, workspace }) => {
  const project = await nameProject(product, workspace.id, workspace.sessionId, "Calibration β Project");
  await page.reload();
  await openSession(page, project);
  const prompt = "Record the last measurement before the project is retired.";
  await send(page, prompt);
  await completed(product, project.session, prompt);
  let attempts = 0;
  page.on("request", request => {
    if (request.method() === "DELETE" && new URL(request.url()).pathname === `/api/projects/${project.id}`) attempts++;
  });
  const { field, accept, dialog } = await askToDelete(page, project);
  for (const wrong of [project.title.toLowerCase(), `${project.title} `]) {
    await field.fill(wrong);
    await expect(accept).toBeDisabled();
    await field.press("Enter");
    await expect(dialog).toBeVisible();
  }
  await field.fill(project.title);
  await expect(accept).toBeEnabled();
  await field.evaluate(input => input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, isComposing: true })));
  await expect(dialog).toBeVisible();
  expect(attempts).toBe(0);
  const done = deleteResponse(page, project);
  await field.press("Enter");
  expect((await done).ok()).toBe(true);
  await expect(projectRow(page, project)).toHaveCount(0);
  expect(attempts).toBe(1);
  await product.api(`/api/sessions/${project.session}`, undefined, "GET", 404);
});

test("dismissing a completed project's confirmation clears its typed approval and preserves the Swarm conversation", { tag }, async ({ page, product, workspace }) => {
  const project = await nameProject(product, workspace.id, workspace.sessionId, "Keep calibration records");
  await page.reload();
  await openSession(page, project);
  const prompt = "Preserve the calibration and cancel the pending deletion.";
  await send(page, prompt);
  const original = await completed(product, project.session, prompt);
  const first = await askToDelete(page, project);
  await first.field.fill(project.title);
  await expect(first.accept).toBeEnabled();
  await page.keyboard.press("Escape");
  await expect(first.dialog).toHaveCount(0);
  const second = await askToDelete(page, project);
  await expect(second.field).toHaveValue("");
  await expect(second.accept).toBeDisabled();
  await second.field.press("Enter");
  await expect(second.dialog).toBeVisible();
  await second.dialog.getByRole("button", { name: "Cancel", exact: true }).last().click();
  await expect(heading(page)).toHaveText(project.sessionTitle);
  expect((await completed(product, project.session, prompt)).id).toBe(original.id);
});

test("a sibling Swarm run blocks project deletion while Desktop remains on another project's conversation", { tag }, async ({ page, product, workspace }) => {
  const survivor = await nameProject(product, workspace.id, workspace.sessionId, "Surviving calibration");
  const target = await createProject(product, "Running equipment calibration");
  await page.reload();
  await openSession(page, target);
  const prompt = "Keep this equipment calibration active until released.";
  product.protocol.hold = true;
  try {
    await send(page, prompt);
    await expectOwnedPartialAnswer(page);
    await openSession(page, survivor);
    const confirmation = await askToDelete(page, target);
    await confirmation.field.fill(target.title);
    const response = deleteResponse(page, target);
    await confirmation.accept.click();
    expect((await response).status()).toBe(409);
    await expect(page.locator(".toast-error")).toContainText("active run");
    await expect(heading(page)).toHaveText(survivor.sessionTitle);
    expect((await product.api(`/api/sessions/${target.session}/runs`) as SessionRun[]).map(row => row.status)).toEqual(["running"]);
    product.protocol.release();
    await completed(product, target.session, prompt);
    const retry = await askToDelete(page, target);
    await retry.field.fill(target.title);
    const accepted = deleteResponse(page, target);
    await retry.accept.click();
    expect((await accepted).ok()).toBe(true);
    await expect(projectRow(page, target)).toHaveCount(0);
    await expect(heading(page)).toHaveText(survivor.sessionTitle);
    await send(page, "Record the independent replacement measurement here.");
    await completed(product, survivor.session, "Record the independent replacement measurement here.");
  } finally {
    product.protocol.release();
  }
});

test("a delayed successful project deletion response leaves the newly selected Swarm conversation open", { tag }, async ({ page, product, workspace }) => {
  const survivor = await nameProject(product, workspace.id, workspace.sessionId, "Preserve the selected study");
  const target = await createProject(product, "Study to retire in background");
  await page.reload();
  await openSession(page, target);
  const prompt = "Finish the last comparison in the retiring study.";
  await send(page, prompt);
  await completed(product, target.session, prompt);
  const endpoint = `**/api/projects/${target.id}`;
  const held = Promise.withResolvers<number>();
  const release = Promise.withResolvers<void>();
  await page.route(endpoint, async route => {
    if (route.request().method() !== "DELETE") return route.continue();
    const actual = await route.fetch();
    held.resolve(actual.status());
    await release.promise;
    await route.fulfill({ response: actual });
  });
  try {
    const confirmation = await askToDelete(page, target);
    await confirmation.field.fill(target.title);
    await confirmation.accept.click();
    expect(await held.promise).toBe(200);
    await openSession(page, survivor);
    const received = deleteResponse(page, target);
    release.resolve();
    expect((await received).ok()).toBe(true);
    await expect(projectRow(page, target)).toHaveCount(0);
    await expect(heading(page)).toHaveText(survivor.sessionTitle);
    await send(page, "Continue the selected study after the other project disappeared.");
    await completed(product, survivor.session, "Continue the selected study after the other project disappeared.");
  } finally {
    release.resolve();
    await page.unroute(endpoint);
  }
});
