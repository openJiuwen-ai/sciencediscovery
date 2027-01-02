// Copyright (C) 2026 Huawei Technologies Co., Ltd.
// SPDX-License-Identifier: Apache-2.0

/**
 * E2E-META
 * Purpose: Verify swarm skill editor through the Desktop product flow.
 * Steps:
 *   1. Verify that the Desktop resource save replaces the bytes read by the next Swarm turn in the same session.
 *   2. Also verify that a delayed resource read cannot overwrite the different file being edited and later read by Swarm.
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

import { randomUUID } from "node:crypto";
import type { Locator, Page } from "@playwright/test";
import type { SessionDetail, SessionRun, SkillDetail } from "@sciencediscovery/schema";
import { expect, test as base, type Product } from "./system-fixture.js";

const test = base.extend({
  productEnvironment: [async ({}, use) => { await use({ SCIENCE_AGENT_EXECUTOR: "hyperbot" }); }, { scope: "worker" }],
});
const tag = ["@category:st", "@status:external", "@isolation:global", "@os:linux", "@arch:amd64", "@arch:arm64", "@model:mock", "@mocked"];
const resource = "references/calibration.md";
const original = "The original calibration coefficient was 0.427.";
const originalInstruction = "Read the recorded calibration before interpreting the result.";

async function prepare(product: Product, page: Page, session: string) {
  const skill = await product.api("/api/skills", {
    name: `owned-calibration-${randomUUID().slice(0, 8)}`,
    description: "A controlled resource for a calibration study.",
    instructions: originalInstruction,
    resources: [{ path: resource, content: original }, { path: "references/reference.md", content: "Check the independent reference value 0.634." }],
  }) as SkillDetail;
  const title = "Owned calibration skill session";
  await product.api(`/api/sessions/${session}`, { title, enabledSkillIds: [skill.id], skillSelectionMode: "selected" }, "PATCH");
  await page.reload();
  const heading = page.locator(".task-head-title");
  const row = page.locator(".side-session").filter({ hasText: title });
  const active = async () => await heading.isVisible() && await heading.textContent() === title;
  await expect.poll(async () => await active() || await row.isVisible()).toBe(true);
  if (!await active()) await row.click();
  await expect(heading).toHaveText(title);
  return skill;
}

async function editor(dialog: Locator, name: string) {
  await dialog.locator(".settings-card").filter({ hasText: name }).locator(".settings-card-main").click();
  await dialog.locator(".skill-detail-page-actions").getByRole("button", { name: "Edit", exact: true }).click();
  await expect(dialog.locator(".skill-editor-page")).toBeVisible();
}

const textarea = (dialog: Locator) => dialog.getByRole("textbox", { name: "Content", exact: true });
async function openCalibration(dialog: Locator) {
  await dialog.locator(".skill-tree-open").filter({ hasText: "calibration.md" }).click();
  await expect(textarea(dialog)).toBeVisible();
  return textarea(dialog);
}

async function closeSettings(page: Page, dialog: Locator) {
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
}

async function readWithSwarm(page: Page, product: Product, session: string, skill: SkillDetail, prompt: string, path?: string) {
  const root = `/api/sessions/${session}`;
  const previous = (await product.api(`${root}/runs`) as SessionRun[]).map(run => run.id);
  const previousToolResults = product.protocol.toolResults.length;
  product.protocol.toolCalls.push({ name: "read_skill", arguments: {
    name: skill.name, ...(path ? { path } : {}),
  } });
  await page.locator("#composer-textarea").fill(prompt);
  await page.getByRole("button", { name: "Send", exact: true }).click();
  await expect.poll(async () => (await product.api(`${root}/runs`) as SessionRun[])
    .filter(run => !previous.includes(run.id)).map(run => run.status), { timeout: 35_000 }).toEqual(["completed"]);
  await expect(page.getByRole("button", { name: "Stop", exact: true })).toHaveCount(0);
  const currentRuns = (await product.api(`${root}/runs`) as SessionRun[]).filter(run => !previous.includes(run.id));
  const transcript = await product.api(root) as SessionDetail;
  const captured = product.protocol.toolResults.slice(previousToolResults).at(-1);
  const tool = transcript.messages.flatMap(message => message.modelContext ?? []).findLast(message => message.role === "tool");
  const events = !captured && !tool && currentRuns[0]
    ? await product.api(`${root}/runs/${encodeURIComponent(currentRuns[0].id)}/events`) as Array<{ event?: { type?: string; trace?: unknown } }>
    : [];
  const toolEvent = events.findLast(row => row.event?.type === "tool.completed");
  const observed = captured ?? tool?.content ?? toolEvent?.event?.trace;
  expect(observed).toBeDefined();
  expect(transcript.messages.filter(message => message.role === "user" && message.content === prompt)).toHaveLength(1);
  return typeof observed === "string" ? observed : JSON.stringify(observed);
}

test("the Desktop resource save replaces the bytes read by the next Swarm turn in the same session", { tag }, async ({ page, product, workspace, openSettings }) => {
  const skill = await prepare(product, page, workspace.sessionId);
  expect(await readWithSwarm(page, product, workspace.sessionId, skill, "Read the original coefficient.", resource)).toContain(original);
  const settings = await openSettings("Skills");
  await editor(settings, skill.name);
  const replacement = "The Desk calibration coefficient is now 0.551.";
  await (await openCalibration(settings)).fill(replacement);
  await settings.getByRole("button", { name: "Save", exact: true }).click();
  await expect(settings.locator(".skill-editor-page")).toHaveCount(0);
  const stored = await product.api(`/api/skills/${skill.id}`) as SkillDetail;
  expect(stored.currentRevision).toBe(skill.currentRevision + 1);
  expect(stored.hash).not.toBe(skill.hash);
  await closeSettings(page, settings);
  const newReceipt = await readWithSwarm(page, product, workspace.sessionId, skill, "Read the updated coefficient without restarting the session.", resource);
  expect(newReceipt).toContain(replacement);
  expect(newReceipt).not.toContain(original);
});

test("a stale Desktop skill draft cannot replace an externally saved revision that is already visible to Swarm", { tag }, async ({ page, product, workspace, openSettings }) => {
  const skill = await prepare(product, page, workspace.sessionId);
  const settings = await openSettings("Skills");
  await editor(settings, skill.name);
  const input = await openCalibration(settings);
  const draft = "The stale editor draft recorded a coefficient of 0.024.";
  const accepted = "The accepted independent measurement is 0.851.";
  await input.fill(draft);
  const revision = await product.api(`/api/skills/${skill.id}/files/${encodeURIComponent(resource)}`, {
    content: accepted, expectedRevision: skill.currentRevision,
  }, "PUT") as SkillDetail;
  await settings.getByRole("button", { name: "Save", exact: true }).click();
  await expect(settings.getByRole("alert")).toHaveText("This skill changed while you were editing. Reopen it and try again.");
  await expect(input).toHaveValue(draft);
  expect((await product.api(`/api/skills/${skill.id}`) as SkillDetail).currentRevision).toBe(revision.currentRevision);
  await settings.getByRole("button", { name: "Exit editing", exact: true }).click();
  await page.getByRole("dialog", { name: "Unsaved changes", exact: true }).getByRole("button", { name: "OK", exact: true }).click();
  await closeSettings(page, settings);
  const receipt = await readWithSwarm(page, product, workspace.sessionId, skill, "Use the accepted concurrent measurement.", resource);
  expect(receipt).toContain(accepted);
  expect(receipt).not.toContain(draft);
});

test("Desktop rejects a changed skill identity and its corrected markdown becomes the next Swarm instruction", { tag }, async ({ page, product, workspace, openSettings }) => {
  const skill = await prepare(product, page, workspace.sessionId);
  const settings = await openSettings("Skills");
  await editor(settings, skill.name);
  const input = textarea(settings);
  const raw = await input.inputValue();
  const renamed = raw.replace(skill.name, "unexpected-renamed-calibration");
  expect(renamed).not.toBe(raw);
  await input.fill(renamed);
  const refusal = page.waitForResponse(response => response.request().method() === "PUT" && response.url().endsWith(`/api/skills/${skill.id}/skill-md`));
  await settings.getByRole("button", { name: "Save", exact: true }).click();
  expect((await refusal).status()).toBe(400);
  await expect(settings.getByRole("alert")).toBeVisible();
  await expect(input).toHaveValue(renamed);
  expect((await product.api(`/api/skills/${skill.id}/skill-md`)).content).toBe(raw);
  const corrected = "Compare the repeated calibration against the reference measurement before reporting.";
  await input.fill(raw.replace(originalInstruction, corrected));
  await settings.getByRole("button", { name: "Save", exact: true }).click();
  await expect(settings.locator(".skill-editor-page")).toHaveCount(0);
  await closeSettings(page, settings);
  const receipt = await readWithSwarm(page, product, workspace.sessionId, skill, "Read the corrected instructions for the unchanged skill.");
  expect(receipt).toContain(corrected);
  expect(receipt).not.toContain("unexpected-renamed-calibration");
  expect((await product.api(`/api/skills/${skill.id}`) as SkillDetail).currentRevision).toBe(skill.currentRevision + 1);
});

test("a Desktop rename collision retains both resources and a corrected rename serves the original bytes to Swarm", { tag }, async ({ page, product, workspace, openSettings }) => {
  const skill = await prepare(product, page, workspace.sessionId);
  const settings = await openSettings("Skills");
  await editor(settings, skill.name);
  await openCalibration(settings);
  await settings.locator(".skill-tree-row").filter({ hasText: /^calibration\.md$/u }).hover();
  await settings.getByRole("button", { name: "Rename references/calibration.md", exact: true }).click();
  const input = settings.getByRole("textbox", { name: "Rename references/calibration.md", exact: true });
  await input.fill("reference.md");
  await input.press("Enter");
  await expect(settings.getByRole("alert")).toBeVisible();
  expect((await product.api(`/api/skills/${skill.id}`) as SkillDetail).currentRevision).toBe(skill.currentRevision);
  expect((await product.api(`/api/skills/${skill.id}/resources/${encodeURIComponent(resource)}`)).content).toBe(original);
  await input.fill("revised-name.md");
  await input.press("Enter");
  const renamed = "references/revised-name.md";
  await expect(settings.locator(".skill-file-head")).toHaveText(renamed);
  await expect(textarea(settings)).toHaveValue(original);
  await settings.getByRole("button", { name: "Exit editing", exact: true }).click();
  await closeSettings(page, settings);
  expect(await readWithSwarm(page, product, workspace.sessionId, skill, "Read the resource from its corrected new name.", renamed)).toContain(original);
  await product.api(`/api/skills/${skill.id}/resources/${encodeURIComponent(resource)}`, undefined, "GET", 404);
  expect((await product.api(`/api/skills/${skill.id}/resources/references%2Freference.md`)).content).toContain("0.634");
});

test("a delayed resource read cannot overwrite the different file being edited and later read by Swarm", { tag }, async ({ page, product, workspace, openSettings }) => {
  const skill = await prepare(product, page, workspace.sessionId);
  const settings = await openSettings("Skills");
  await editor(settings, skill.name);
  const held = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const matched = `**/api/skills/${skill.id}/resources/${encodeURIComponent(resource)}`;
  await page.route(matched, async route => {
    const upstream = await route.fetch();
    held.resolve();
    await release.promise;
    await route.fulfill({ response: upstream });
  });
  try {
    await settings.locator(".skill-tree-open").filter({ hasText: "calibration.md" }).click();
    await held.promise;
    await settings.locator(".skill-tree-open").filter({ hasText: "reference.md" }).click();
    const text = "Use the independently verified reference value 0.793.";
    await expect(textarea(settings)).toHaveValue(/0\.634/u);
    await textarea(settings).fill(text);
    const completed = page.waitForResponse(response => response.url().endsWith(`/resources/${encodeURIComponent(resource)}`));
    release.resolve();
    expect((await completed).ok()).toBe(true);
    await expect(settings.locator(".skill-file-head")).toHaveText("references/reference.md");
    await expect(textarea(settings)).toHaveValue(text);
    await settings.getByRole("button", { name: "Save", exact: true }).click();
    await expect(settings.locator(".skill-editor-page")).toHaveCount(0);
    await closeSettings(page, settings);
    expect(await readWithSwarm(page, product, workspace.sessionId, skill, "Read the reference saved during another file's delayed response.", "references/reference.md")).toContain(text);
    expect((await product.api(`/api/skills/${skill.id}/resources/${encodeURIComponent(resource)}`)).content).toBe(original);
  } finally {
    release.resolve();
    await page.unroute(matched);
  }
});

test("creating a local Desktop folder does not change the installed skill until its first saved resource reaches Swarm", { tag: [...tag, "@swarm:required"] }, async ({ page, product, workspace, openSettings }) => {
  const skill = await prepare(product, page, workspace.sessionId);
  const settings = await openSettings("Skills");
  await editor(settings, skill.name);
  await settings.getByRole("button", { name: "New folder", exact: true }).click();
  const folder = settings.getByRole("textbox", { name: "New folder", exact: true });
  await folder.fill("results");
  await folder.press("Enter");
  const local = settings.locator(".skill-tree-row.is-folder").filter({ hasText: "results" });
  await expect(local).toBeVisible();
  expect((await product.api(`/api/skills/${skill.id}`) as SkillDetail).currentRevision).toBe(skill.currentRevision);
  await local.hover();
  await settings.getByRole("button", { name: 'New file in "results"', exact: true }).click();
  const file = settings.getByRole("textbox", { name: "New file", exact: true });
  await file.fill("paired-observation.txt");
  await file.press("Enter");
  await expect(settings.locator(".skill-file-head")).toHaveText("results/paired-observation.txt");
  const text = "The paired observations agreed within 0.005 units.";
  await textarea(settings).fill(text);
  await settings.getByRole("button", { name: "Save", exact: true }).click();
  await expect(settings.locator(".skill-editor-page")).toHaveCount(0);
  await closeSettings(page, settings);
  await product.restartApi();
  const receipt = await readWithSwarm(page, product, workspace.sessionId, skill, "Read the saved paired observations after restart.", "results/paired-observation.txt");
  expect(receipt).toContain(text);
});

test("uploading a text resource through the Desktop file picker preserves Unicode in the Swarm tool result", { tag: [...tag, "@swarm:required"] }, async ({ page, product, workspace, openSettings }) => {
  const skill = await prepare(product, page, workspace.sessionId);
  const settings = await openSettings("Skills");
  await editor(settings, skill.name);
  const path = "测量-β.txt";
  const text = "校准体积 β = 0.39 🧪";
  await settings.locator('input[type="file"]').setInputFiles({ name: path, mimeType: "text/plain", buffer: Buffer.from(text) });
  await expect(settings.locator(".skill-file-head")).toHaveText(path);
  await expect(textarea(settings)).toHaveValue(text);
  await settings.getByRole("button", { name: "Exit editing", exact: true }).click();
  await expect(settings.locator(".skill-editor-page")).toHaveCount(0);
  await closeSettings(page, settings);
  const receipt = await readWithSwarm(page, product, workspace.sessionId, skill, "Read the uploaded Unicode laboratory notes.", path);
  expect(receipt).toContain(text);
  expect((await product.api(`/api/skills/${skill.id}/resources/${encodeURIComponent(path)}`)).content).toBe(text);
});
