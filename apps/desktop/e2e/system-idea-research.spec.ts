/**
 * E2E-META
 * Purpose: Verify idea research through the Desktop product flow.
 * Steps:
 *   1. Verify that research controls preserve refusals through failed readback and update their Session after panel closure.
 *   2. Also verify that ST-IDEA-TREE-WHEEL the research canvas keeps its viewport center while zooming and double-click restores the fit.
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

import { test, expect } from "./owned-research.fixture.js";

const options = (id: string, boundary: string) => ({ tag: ["@category:st", "@status:reviewed", "@isolation:global", "@os:linux", "@arch:amd64", "@arch:arm64", "@model:mock", "@mocked"], annotation: [{ type: "case", description: id }, { type: "boundary_fixture", description: boundary }] });
const boundary = "Owned durable downstream research protocol; real Desktop/API controls, list/get, credential lifecycle and SSE forwarding. No scientific inference result is claimed.";

test("R2-APPC-101 research controls preserve refusals through failed readback and update their Session after panel closure", options("R2-APPC-101", boundary), async ({ page, product, workspace, researchService }) => {
  const answer = await fetch(product.origin + `/api/sessions/${workspace.sessionId}/messages`, { method: "POST", headers: { authorization: `Bearer ${product.token}`, "content-type": "application/json" }, body: JSON.stringify({ content: "Record owned research controls." }) }); expect(answer.ok).toBe(true); await answer.text();
  const view = await researchService.seed(workspace.sessionId, workspace.id, product.model.id);
  await page.reload(); await expect(page.locator(".idea-run-card")).toBeVisible(); await page.locator(".idea-run-card").click();
  const panel = page.locator(".idea-panel"); await expect(panel.getByRole("button", { name: "Pause", exact: true })).toBeVisible();
  await panel.getByRole("button", { name: "Pause", exact: true }).click(); await expect(panel.getByRole("button", { name: "Continue", exact: true })).toBeEnabled();
  await panel.getByRole("button", { name: "Continue", exact: true }).click(); await expect(panel.getByRole("button", { name: "Pause", exact: true })).toBeEnabled();
  const ends = () => researchService.commands.filter(item => item.operation === "end").length;
  await panel.getByRole("button", { name: "End", exact: true }).click(); await expect(panel.locator(".idea-panel-confirm")).toBeVisible(); const before = ends(); await panel.getByRole("button", { name: "Cancel", exact: true }).click(); expect(ends()).toBe(before);
  researchService.refusal = true; await panel.getByRole("button", { name: "Pause", exact: true }).click();
  await expect(panel.locator(".idea-panel-error")).toContainText("Owned control conflict remains visible"); await expect(panel.locator(".idea-panel-error")).not.toContainText("Owned read unavailable");
  await panel.getByRole("button", { name: "Retry", exact: true }).click(); await expect(panel.getByRole("button", { name: "Continue", exact: true })).toBeEnabled();
  researchService.holdOperation = "continue"; const heldBefore = researchService.held; await panel.getByRole("button", { name: "Continue", exact: true }).click(); await expect.poll(() => researchService.held).toBe(heldBefore + 1);
  await panel.getByRole("button", { name: "Close settings", exact: true }).click(); await expect(panel).toHaveCount(0); researchService.release();
  await expect(page.locator(".idea-run-card")).toHaveClass(/is-running/); expect(researchService.views.get(view.research.id).research.status).toBe("running");
  await page.locator(".idea-run-card").click(); await expect(panel.getByRole("button", { name: "Pause", exact: true })).toBeVisible();
  await panel.getByRole("button", { name: "End", exact: true }).click(); await panel.getByRole("button", { name: "End", exact: true }).click();
  await expect(panel.locator(".idea-panel-progress")).toContainText("Ended"); await expect(panel.getByRole("button", { name: "Continue", exact: true })).toHaveCount(0); expect(ends()).toBe(before + 1);
  expect((await product.api(`/api/sessions/${workspace.sessionId}/idea-tree/research`, { operation: "get", researchId: view.research.id })).research.status).toBe("ended");
});

test("R2-APPC-102 live node replacement reconnects from durable state and stale lists cannot undo resume or cross Sessions", options("R2-APPC-102", boundary), async ({ page, product, workspace, researchService }) => {
  const answer = await fetch(product.origin + `/api/sessions/${workspace.sessionId}/messages`, { method: "POST", headers: { authorization: `Bearer ${product.token}`, "content-type": "application/json" }, body: JSON.stringify({ content: "Record owned live research." }) }); expect(answer.ok).toBe(true); await answer.text();
  await product.api(`/api/sessions/${workspace.sessionId}`, { title: "Owned research A" }, "PATCH");
  const view = await researchService.seed(workspace.sessionId, workspace.id, product.model.id), id = view.research.id;
  const other = await product.api(`/api/projects/${workspace.id}/sessions`, { title: "Owned research B" });
  const otherAnswer = await fetch(`${product.origin}/api/sessions/${other.id}/messages`, { method: "POST",
    headers: { authorization: `Bearer ${product.token}`, "content-type": "application/json" },
    body: JSON.stringify({ content: "Record the other owned research session." }) });
  expect(otherAnswer.ok).toBe(true);
  await otherAnswer.text();
  const otherView = await researchService.seed(other.id, workspace.id, product.model.id, "paused");
  await page.reload();
  const showSidebar = page.getByRole("button", { name: "Show sidebar", exact: true });
  if (await showSidebar.isVisible()) await showSidebar.click();
  await page.locator(".side-session").filter({ hasText: "Owned research A" }).click();
  await expect(page.locator(".task-head-title")).toHaveText("Owned research A");
  await expect(page.locator(".idea-run-card")).toBeVisible(); await page.locator(".idea-run-card").click(); const panel = page.locator(".idea-panel");
  await expect(panel.locator(".idea-tree-node")).toHaveCount(1); await panel.locator(".idea-tree-node").click(); await expect(panel).toContainText("Owned initial insight");
  await researchService.update(id, undefined, "Owned replacement insight"); researchService.emit(id); await expect(panel).toContainText("Owned replacement insight"); await expect(panel).toContainText("Owned updated assessment");
  const connections = researchService.connections;
  await researchService.update(id, undefined, "Owned reconnect insight"); researchService.disconnect(id); await expect.poll(() => researchService.connections).toBeGreaterThan(connections); await expect(panel).toContainText("Owned reconnect insight");
  // The node detail drawer is a full-height slide-over on the tree tab, so close it before using the research footer actions.
  await panel.getByRole("button", { name: "Close node detail", exact: true }).click();
  let held = false, delivered = false, release!: () => void; const gate = new Promise<void>(done => { release = done; });
  await researchService.update(id, "interrupted");
  const listPath = `**/api/sessions/${workspace.sessionId}/idea-tree/research`;
  await page.route(listPath, async route => { if (route.request().method() !== "GET" || held) { return route.continue(); } const actual = await route.fetch(); expect((await actual.json()).items[0].research.status).toBe("interrupted"); held = true; await gate; await route.fulfill({ response: actual }); delivered = true; });
  try {
    await expect.poll(() => held).toBe(true); researchService.emit(id); await expect(panel.getByRole("button", { name: "Continue", exact: true })).toBeEnabled(); await panel.getByRole("button", { name: "Continue", exact: true }).click(); await expect(page.locator(".idea-run-card")).toHaveClass(/is-running/);
    release(); await expect.poll(() => delivered).toBe(true); await page.evaluate(() => new Promise<void>(done => requestAnimationFrame(() => requestAnimationFrame(() => done())))); await expect(page.locator(".idea-run-card")).toHaveClass(/is-running/);
    await researchService.update(id, "interrupted"); researchService.emit(id); await expect(panel.getByRole("button", { name: "Continue", exact: true })).toBeEnabled(); researchService.holdOperation = "continue"; const priorHeld = researchService.held; await panel.getByRole("button", { name: "Continue", exact: true }).click(); await expect.poll(() => researchService.held).toBe(priorHeld + 1);
    if (await page.getByRole("button", { name: "Show sidebar", exact: true }).isVisible()) { await page.getByRole("button", { name: "Show sidebar", exact: true }).click(); } await page.locator(".side-session").filter({ hasText: "Owned research B" }).click();
    await expect(page.locator(".idea-run-card")).toHaveAttribute("title", new RegExp(otherView.research.objective)); researchService.release(); await expect.poll(() => researchService.views.get(id).research.status).toBe("running");
    await expect(page.locator(".idea-run-card")).toHaveClass(/is-paused/); await expect(page.locator(".idea-run-card")).toHaveCount(1); await expect(page.locator(".idea-run-card")).not.toContainText(view.research.objective);
  } finally { release(); researchService.release(); await page.unroute(listPath); }
});

test("ST-IDEA-TREE-WHEEL the research canvas keeps its viewport center while zooming and double-click restores the fit", options("ST-IDEA-TREE-WHEEL", boundary), async ({ page, product, workspace, researchService }) => {
  const message = await fetch(`${product.origin}/api/sessions/${workspace.sessionId}/messages`, {
    method: "POST", headers: { authorization: `Bearer ${product.token}`, "content-type": "application/json" },
    body: JSON.stringify({ content: "Record the wide research tree." }),
  });
  expect(message.ok).toBe(true);
  await message.text();
  const seeded = await researchService.seed(workspace.sessionId, workspace.id, product.model.id, "paused");
  const { graph } = researchService.views.get(seeded.research.id);
  const root = graph.nodes[0];
  const children = Array.from({ length: 5 }, (_, index) => ({
    ...root, id: `branch-${index}`, parentId: root.id, childrenIds: [], depth: 1, hypothesis: `Owned branch ${index}`,
  }));
  root.childrenIds = children.map(child => child.id);
  graph.nodes.push(...children);
  await researchService.update(seeded.research.id);

  await page.reload();
  await page.locator(".idea-run-card").click();
  const panel = page.locator(".idea-panel");
  const canvas = panel.locator(".idea-tree");
  const level = panel.locator(".idea-tree-zoom-level");
  await expect(canvas.locator(".idea-tree-node")).toHaveCount(6);
  await expect(level).toHaveText("60%");
  const viewport = () => canvas.evaluate(element => {
    const plane = element.querySelector<HTMLElement>(".idea-tree-plane")!;
    const scale = plane.getBoundingClientRect().width / plane.offsetWidth;
    return { center: (element.scrollLeft + element.clientWidth / 2) / scale, left: element.scrollLeft };
  });
  const before = await viewport();
  const bounds = (await canvas.boundingBox())!;
  const blank = { x: bounds.x + 8, y: bounds.y + 8 };
  await page.mouse.move(blank.x, blank.y);
  await page.mouse.wheel(0, -250);
  await expect(level).toHaveText("87%");
  const after = await viewport();
  expect(after.left).toBeGreaterThan(before.left);
  expect(Math.abs(after.center - before.center)).toBeLessThan(3);

  await page.mouse.wheel(0, -2_000);
  await expect(level).toHaveText("200%");
  await expect(panel.getByRole("button", { name: "Zoom in", exact: true })).toBeDisabled();
  await page.mouse.dblclick(blank.x, blank.y);
  await expect(level).toHaveText("60%");
  await page.mouse.move(blank.x, blank.y);
  await page.mouse.wheel(0, 2_000);
  await expect(level).toHaveText("40%");
  await expect(panel.getByRole("button", { name: "Zoom out", exact: true })).toBeDisabled();
});
