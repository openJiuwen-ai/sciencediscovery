// Copyright (C) 2026 Huawei Technologies Co., Ltd.
// SPDX-License-Identifier: Apache-2.0

/**
 * E2E-META
 * Purpose: Verify git swarm through the Desktop product flow.
 * Steps:
 *   1. Verify that a repeated Git import at the same revision preserves one installed version and the SDK reads those inspected bytes.
 *   2. Also verify that a disconnected filtered Git fetch retries the same commit before the SDK reads the recovered package.
 * Environment: Desktop Chromium with a loopback Control API and an isolated Store. JiuwenSwarm is attached when the system fixture starts.
 * Type: mocked
 * LLM: Deterministic local model responses when a test sends a turn.
 * WebSearch: None.
 * PaperSources: None.
 * MCP: None.
 * OtherExternal: Owned loopback Git service and local git.
 * Credentials: Generated test credentials only.
 * CostSideEffects: Uses test-owned loopback services, app state and temporary files.
 */

import { requireValue } from "../../../test/helpers/st-assertions.js";
import type { Page } from "@playwright/test";
import type { GitSkillImportJob, GitSkillRepositoryInspection, SessionDetail, SessionRun, SkillDetail } from "@sciencediscovery/schema";
import { expect, test as base } from "./git-protocol-fixture.js";
import type { Product } from "./system-fixture.js";

const tags = ["@category:st", "@status:external", "@isolation:global", "@os:linux", "@arch:amd64", "@arch:arm64", "@model:mock", "@mocked"];

const test = base.extend({
  productEnvironment: [async ({ git }, use) => {
    await use({ GIT_SSL_CAINFO: git.ca, SCIENCE_AGENT_EXECUTOR: "hyperbot" });
  }, { scope: "worker" }],
});

async function loadSkill(page: Page, product: Product, session: string, skill: SkillDetail, resource?: { path: string; text: string }) {
  await product.api(`/api/sessions/${session}`, { title: "Read pinned Git skill", enabledSkillIds: [skill.id], skillSelectionMode: "selected" }, "PATCH");
  await page.reload();
  const heading = page.locator(".task-head-title");
  const row = page.locator(".side-session").filter({ hasText: "Read pinned Git skill" });
  const active = async () => await heading.isVisible() && await heading.textContent() === "Read pinned Git skill";
  await expect.poll(async () => await active() || await row.isVisible()).toBe(true);
  if (!await active()) await row.click();
  await expect(heading).toHaveText("Read pinned Git skill");
  const previousToolResults = product.protocol.toolResults.length;
  product.protocol.toolCalls.push({ name: "read_skill", arguments: {
    name: skill.name,
    ...(resource ? { path: resource.path } : {}),
  } });
  await page.locator("#composer-textarea").fill("Read the installed instructions from the pinned Git checkout.");
  await page.getByRole("button", { name: "Send", exact: true }).click();
  const entry = `/api/sessions/${session}`;
  await expect.poll(async () => (await product.api(`${entry}/runs`) as SessionRun[]).map(run => run.status),
    { timeout: 30_000 }).toEqual(["completed"]);
  await expect(page.getByRole("button", { name: "Stop", exact: true })).toHaveCount(0);
  const runs = await product.api(`${entry}/runs`) as SessionRun[];
  const transcript = await product.api(entry) as SessionDetail;
  const captured = product.protocol.toolResults.slice(previousToolResults).at(-1);
  const tool = transcript.messages.flatMap(message => message.modelContext ?? []).findLast(message => message.role === "tool");
  const events = !captured && !tool && runs[0]
    ? await product.api(`${entry}/runs/${encodeURIComponent(runs[0].id)}/events`) as Array<{ event?: { type?: string; trace?: unknown } }>
    : [];
  const toolEvent = events.findLast(row => row.event?.type === "tool.completed");
  const observed = captured ?? tool?.content ?? toolEvent?.event?.trace;
  expect(observed).toBeDefined();
  const observedText = typeof observed === "string" ? observed : JSON.stringify(observed);
  if (resource) {
    expect(observedText).toContain(resource.text.trimEnd());
  } else {
    expect(observedText).toContain("Use only owned fixture data.");
    expect(observedText).toContain(skill.name);
  }
}

async function inspect(product: Product, url: string, ref = "main") {
  return product.api("/api/skills/import-git/inspect", { repositoryUrl: url, ref }) as Promise<GitSkillRepositoryInspection>;
}

async function skillCatalog(product: Product) {
  return product.api("/api/skills") as Promise<SkillDetail[]>;
}

test("a repeated Git import at the same revision preserves one installed version and the SDK reads those inspected bytes", { tag: tags }, async ({ page, product, workspace, git }) => {
  const inspection = await inspect(product, git.first.url);
  expect(inspection.commit).toBe(git.first.commit);
  const path = "/api/skills/import-git";
  const inputs = { repositoryUrl: git.first.url, ref: "main", commit: inspection.commit, subdirectory: "owned-first-only" };
  const original = await product.api(path, inputs, "POST", 201) as SkillDetail;
  const revised = await product.api(path, { ...inputs, overwrite: true, expectedRevision: original.currentRevision }, "POST", 201) as SkillDetail;
  expect(revised).toMatchObject({ id: original.id, currentRevision: original.currentRevision, hash: original.hash });
  const after = await inspect(product, git.first.url);
  expect(after.candidates).toEqual([expect.objectContaining({ subdirectory: inputs.subdirectory, status: "unchanged" })]);
  await product.restartApi();
  expect((await skillCatalog(product)).filter(skill => skill.id === original.id)).toHaveLength(1);
  await loadSkill(page, product, workspace.sessionId, original);
});

test("a Git commit from another inspection is rejected before publishing and the correct commit remains usable by the SDK", { tag: tags }, async ({ page, product, workspace, git }) => {
  const inspection = await inspect(product, git.second.url);
  expect(inspection.commit).toBe(git.second.commit);
  const path = "/api/skills/import-git";
  const inputs = { repositoryUrl: git.second.url, ref: "main", subdirectory: "owned-second-only" };
  const refused = await product.api(path, { ...inputs, commit: git.first.commit }, "POST", 409);
  expect(JSON.stringify(refused)).toContain("Git ref moved after inspection");
  expect((await skillCatalog(product)).some(skill => skill.name === inputs.subdirectory)).toBe(false);
  const corrected = await product.api(path, { ...inputs, commit: inspection.commit }, "POST", 201) as SkillDetail;
  await loadSkill(page, product, workspace.sessionId, corrected);
});

test("a background Git import keeps the successful package when the other selected directory fails", { tag: tags }, async ({ page, product, workspace, git }) => {
  const inspection = await inspect(product, git.paged.url);
  const valid = "owned-page-0000";
  const missing = "owned-absent-directory";
  const began = await product.api("/api/skills/import-git/jobs", {
    repositoryUrl: git.paged.url, ref: "main", commit: inspection.commit,
    items: [{ subdirectory: missing }, { subdirectory: valid }],
  }, "POST", 202) as GitSkillImportJob;
  const read = () => product.api(`/api/skills/import-git/jobs/${began.id}`) as Promise<GitSkillImportJob>;
  await expect.poll(async () => (await read()).status, { timeout: 30_000 }).toBe("done");
  const done = await read();
  expect(done).toMatchObject({ commit: git.paged.commit, done: 2, total: 2 });
  expect(done.failures).toEqual([expect.objectContaining({ subdirectory: missing, message: expect.stringContaining("regular directory") })]);
  expect(done.imported).toHaveLength(1);
  const installed = (await skillCatalog(product)).find(skill => skill.id === done.imported[0]?.id);
  expect(installed?.name).toBe(valid);
  expect((await skillCatalog(product)).some(skill => skill.name === missing)).toBe(false);
  await loadSkill(page, product, workspace.sessionId, requireValue(installed, "installed"));
});

test("a filtered Git inspection defers its resource blob until the pinned import and the SDK can then read it", { tag: tags }, async ({ page, product, workspace, git }) => {
  const partial = git.partial;
  const start = partial.fetches.length;
  const inspection = await inspect(product, partial.url);
  expect(inspection.commit).toBe(partial.commit);
  expect(inspection.candidates).toEqual([expect.objectContaining({ subdirectory: partial.subdirectory, status: "new" })]);
  const inspected = partial.fetches.length;
  expect(partial.fetches.slice(start, inspected)).toContainEqual(expect.objectContaining({ filtered: true, wants: [partial.commit] }));
  expect(partial.fetches.slice(start, inspected).flatMap(fetch => fetch.wants)).not.toContain(partial.resourceOid);
  const installed = await product.api("/api/skills/import-git", {
    repositoryUrl: partial.url, ref: "main", commit: inspection.commit, subdirectory: partial.subdirectory,
  }, "POST", 201) as SkillDetail;
  expect(partial.fetches.slice(inspected)).toContainEqual(expect.objectContaining({ wants: expect.arrayContaining([partial.resourceOid]), outcome: "served" }));
  await loadSkill(page, product, workspace.sessionId, installed, { path: partial.resource, text: partial.resourceText });
});

test("a real Git filter refusal falls back to an unfiltered pack and retains the inspected resource for SDK use", { tag: tags }, async ({ page, product, workspace, git }) => {
  const partial = git.refused;
  const start = partial.fetches.length;
  partial.faults.push("refused");
  try {
    const inspection = await inspect(product, partial.url);
    expect(inspection.commit).toBe(partial.commit);
    expect(partial.fetches.slice(start)).toEqual([
      { filtered: true, wants: [partial.commit], outcome: "refused" },
      { filtered: false, wants: [partial.commit], outcome: "served" },
    ]);
    const inspected = partial.fetches.length;
    const installed = await product.api("/api/skills/import-git", {
      repositoryUrl: partial.url, ref: "main", commit: inspection.commit, subdirectory: partial.subdirectory,
    }, "POST", 201) as SkillDetail;
    expect(partial.fetches).toHaveLength(inspected);
    await loadSkill(page, product, workspace.sessionId, installed, { path: partial.resource, text: partial.resourceText });
  } finally {
    partial.faults.length = 0;
  }
});

test("a disconnected filtered Git fetch retries the same commit before the SDK reads the recovered package", { tag: tags }, async ({ page, product, workspace, git }) => {
  const partial = git.disconnected;
  const start = partial.fetches.length;
  partial.faults.push("disconnected");
  try {
    const inspection = await inspect(product, partial.url);
    expect(inspection.commit).toBe(partial.commit);
    const commitFetches = partial.fetches.slice(start).filter(fetch => fetch.wants.includes(partial.commit));
    expect(commitFetches).toEqual([
      { filtered: true, wants: [partial.commit], outcome: "disconnected" },
      { filtered: true, wants: [partial.commit], outcome: "served" },
    ]);
    const installed = await product.api("/api/skills/import-git", {
      repositoryUrl: partial.url, ref: "main", commit: inspection.commit, subdirectory: partial.subdirectory,
    }, "POST", 201) as SkillDetail;
    await loadSkill(page, product, workspace.sessionId, installed, { path: partial.resource, text: partial.resourceText });
  } finally {
    partial.faults.length = 0;
  }
});
