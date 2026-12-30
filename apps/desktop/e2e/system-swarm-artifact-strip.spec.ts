// Copyright (C) 2026 Huawei Technologies Co., Ltd.
// SPDX-License-Identifier: Apache-2.0

/**
 * E2E-META
 * Purpose: Verify swarm artifact strip through the Desktop product flow.
 * Steps:
 *   1. Verify that each Desktop turn opens the exact version that Swarm published even after the next revision and API restart.
 *   2. Also verify that Desktop leaves an unchanged user upload out of the Swarm reply when declaration reuses its existing version.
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
import type { ScientificArtifact, SessionArtifactOutput, SessionRun } from "@sciencediscovery/schema";
import { verifySwarmRuntime } from "../../../test/api/swarm-runtime.fixture.js";
import { expect, test, type Product } from "./system-fixture.js";

// [windows-desktop, issue #1690] The sessions here run with `always_allow`,
// which the API now refuses unless a sandboxed provider backs it (F16); the
// real bubblewrap Runner is therefore started for this spec too.
test.use({ productEnvironment: { SCIENCE_AGENT_EXECUTOR: "jiuwenswarm", ROUND2_REAL_RUNNER: "1" } });
test.beforeAll(verifySwarmRuntime);

const tag = ["@category:st", "@status:external", "@isolation:global", "@os:linux", "@arch:amd64", "@arch:arm64", "@model:mock", "@mocked", "@swarm:required"];

async function setup(page: Page, product: Product, sessionId: string) {
  const root = `/api/sessions/${sessionId}`;
  const title = "Live Swarm publication history";
  await product.api(root, { title, enabledSkillIds: [], skillSelectionMode: "selected" }, "PATCH");
  await product.api(root, { approvalMode: "always_allow" }, "PATCH");
  const select = async () => {
    const heading = page.locator(".task-head-title");
    if (!await heading.isVisible() || await heading.textContent() !== title) await page.locator(".side-session-name").filter({ hasText: title }).click();
    await expect(heading).toHaveText(title);
  };
  await page.reload();
  await select();
  const upload = async (name: string, value: string, mimeType: string) => {
    const response = await page.request.post(`${product.origin}${root}/workspace/upload?conflict=rename`, {
      headers: { authorization: `Bearer ${product.token}` }, multipart: { files: { name, mimeType, buffer: Buffer.from(value) } },
    });
    expect(response.status(), await response.text()).toBe(201);
    expect((await response.json()).uploaded).toEqual([expect.objectContaining({ path: name, status: "created" })]);
    return name;
  };
  const artifacts = () => product.api(`${root}/artifacts`) as Promise<ScientificArtifact[]>;
  const outputs = () => product.api(`${root}/artifact-outputs`) as Promise<SessionArtifactOutput[]>;
  const publish = async (prompt: string, args: Record<string, unknown>) => {
    product.protocol.toolCalls.push({ name: "declare_artifact", arguments: args });
    await page.locator("#composer-textarea").fill(prompt);
    await page.getByRole("button", { name: "Send", exact: true }).click();
    const runs = () => product.api(`${root}/runs`) as Promise<SessionRun[]>;
    await expect.poll(async () => (await runs()).find(row => row.prompt === prompt)?.status, { timeout: 45_000 }).toBe("completed");
    const run = (await runs()).find(row => row.prompt === prompt)!;
    return (await outputs()).filter(row => row.version.turnId === run.id);
  };
  return { artifacts, outputs, publish, select, upload };
}

test("each Desktop turn opens the exact version that Swarm published even after the next revision and API restart", { tag }, async ({ page, product, workspace }) => {
  const f = await setup(page, product, workspace.sessionId);
  const original = "# First calibration\nThe original observation was 0.14.";
  const corrected = "# Revised calibration\nThe verified observation is 0.18.";
  const path = await f.upload("original-calibration.md", original, "text/markdown");
  const [first] = await f.publish("Publish the first calibration report.", { path, name: "calibration-report.md" });
  expect(first?.version.version).toBe(1);
  const changed = await f.upload("revised-calibration.md", corrected, "text/markdown");
  const [second] = await f.publish("Publish a revision of the calibration report.", { path: changed, artifact_id: first!.artifact.id, base_version_id: first!.version.id });
  expect(second?.artifact.id).toBe(first?.artifact.id);
  expect(second?.version.version).toBe(2);
  await product.restartApi();
  await page.reload();
  await f.select();
  const cards = page.locator(".turn-artifacts .turn-artifact:not(.turn-artifact-rest)");
  await expect(cards).toHaveCount(2);
  const earlier = cards.filter({ hasText: /\bv1\b/u });
  const later = cards.filter({ hasText: /\bv2\b/u });
  await expect(later.locator(".turn-artifact-badge")).toBeVisible();
  await expect(earlier.locator(".turn-artifact-badge")).toHaveCount(0);
  const body = page.locator(".doc-body");
  await earlier.click();
  await expect(body).toContainText("The original observation was 0.14.");
  await expect(page.locator(".doc-version-button")).toHaveText("v1");
  await later.click();
  await expect(body).toContainText("The verified observation is 0.18.");
  await expect(page.locator(".doc-version-button")).toHaveText("v2");
});

test("the Desktop overflow card exposes every persisted Swarm publication including a folded JSON result", { tag }, async ({ page, product, workspace }) => {
  const f = await setup(page, product, workspace.sessionId);
  const paths = [];
  for (let index = 1; index <= 6; index += 1) {
    paths.push(await f.upload(`observation-${index}.md`, `# Calibration observation ${index}`, "text/markdown"));
  }
  const jsonName = await f.upload("intermediate-observations.json", '{"entries":[0.17,0.19]}', "application/json");
  const published = await f.publish("Publish all measurement notes and their intermediate JSON as one batch.", {
    paths: [...paths, jsonName],
    new_artifact: true,
  });
  expect(new Set(published.map(row => row.artifact.name))).toEqual(new Set([...paths, jsonName]));
  const cards = page.locator(".turn-artifacts .turn-artifact:not(.turn-artifact-rest)");
  await expect(cards).toHaveCount(5);
  await expect(cards.filter({ hasText: jsonName })).toHaveCount(0);
  const rest = page.locator(".turn-artifact-rest");
  await expect(rest).toContainText(/2 more/u);
  await rest.click();
  await expect(page.getByRole("tab", { name: "Artifacts", exact: true })).toHaveAttribute("aria-selected", "true");
  const generated = published.find(row => row.artifact.name === jsonName);
  expect(generated).toBeDefined();
  const selected = page.locator(`[data-artifact-id="${generated!.artifact.id}"]`);
  await selected.click();
  await expect(page.locator(".doc-body")).toContainText("0.19");
});

test("Desktop shows a JSON-only Swarm publication without attributing an unrelated upload to the turn", { tag }, async ({ page, product, workspace }) => {
  const f = await setup(page, product, workspace.sessionId);
  const path = await f.upload("raw-observations.json", '{"signal":0.76}', "application/json");
  const standalone = await f.upload("unrelated-input.txt", "Uploaded as an independent input", "text/plain");
  const [published] = await f.publish("Publish only the generated JSON observation.", { path, name: "valid-observation.json" });
  expect(published?.artifact.name).toBe("valid-observation.json");
  expect(await f.artifacts()).toEqual(expect.arrayContaining([expect.objectContaining({ name: standalone, origin: "user_upload" })]));
  expect((await f.outputs()).some(row => row.artifact.name === standalone)).toBe(false);
  const strip = page.locator(".turn-artifacts");
  await expect(strip.locator(".turn-artifact")).toHaveCount(1);
  await expect(strip.locator(".turn-artifact-rest")).toHaveCount(0);
  await expect(strip).not.toContainText(standalone);
  await strip.getByRole("button").click();
  await expect(page.locator(".doc-body")).toContainText("0.76");
});

test("Desktop leaves an unchanged user upload out of the Swarm reply when declaration reuses its existing version", { tag }, async ({ page, product, workspace }) => {
  const f = await setup(page, product, workspace.sessionId);
  const path = await f.upload("unchanged-source.md", "# Independent calibration source", "text/markdown");
  const before = (await f.artifacts()).find(row => row.name === path);
  expect(before).toMatchObject({ currentVersion: 1, origin: "user_upload" });

  expect(await f.publish("Re-declare the unchanged calibration source under its existing name.", { path })).toEqual([]);
  await expect(page.getByText("Owned final answer.", { exact: false }).first()).toBeVisible();
  await expect(page.locator(".turn-artifacts")).toHaveCount(0);
  const current = (await f.artifacts()).filter(row => row.name === path);
  expect(current).toEqual([before]);
});
