/**
 * E2E-META
 * Purpose: Verify runs through the Desktop product flow.
 * Steps:
 *   1. Verify that rejected active project deletion retains its real artifact tab and only successful deletion clears its membership.
 *   2. Also verify that an active real session cannot be archived and completed sessions become read-only until restored.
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

import { expectOwnedPartialAnswer, test, expect } from "./system-fixture.js";

test.describe("Round2 Desktop real run lifecycle with owned model protocol", { tag: ["@category:st", "@status:reviewed", "@isolation:global", "@os:linux", "@arch:amd64", "@arch:arm64", "@model:mock", "@mocked"] }, () => {
  test("R2-APPC-105 rejected active project deletion retains its real artifact tab and only successful deletion clears its membership", { annotation: { type: "case", description: "R2-APPC-105" } }, async ({ product, page, workspace }) => {
    await page.setViewportSize({ width: 1920, height: 1100 });
    const project = (await product.api("/api/projects")).find((entry: any) => entry.id === workspace.id);
    const other = await product.api("/api/projects", { name: "Surviving artifact project" });
    await product.api(`/api/sessions/${workspace.sessionId}`, { title: "Project A active deletion" }, "PATCH");
    await product.api(`/api/sessions/${other.firstSession.id}`, { title: "Project B cached artifact" }, "PATCH");
    const declare = async (session: string, name: string, content: string) => {
      const form = new FormData(); form.append("files", new Blob([content], { type: "application/json" }), name);
      const upload = await fetch(`${product.origin}/api/sessions/${session}/workspace/upload?conflict=rename`, { method: "POST", headers: { authorization: `Bearer ${product.token}` }, body: form });
      expect(upload.status).toBe(201); const files = await upload.json();
      product.protocol.toolCalls.push({ name: "declare_artifact", arguments: { path: files.uploaded[0].path, force_new_version: true } });
      const stream = await fetch(`${product.origin}/api/sessions/${session}/messages`, { method: "POST", headers: { authorization: `Bearer ${product.token}`, "content-type": "application/json" }, body: JSON.stringify({ content: `Publish the owned ${name}` }), signal: AbortSignal.timeout(30_000) });
      expect(stream.status).toBe(200); await stream.text();
      const outputs = await product.api(`/api/sessions/${session}/artifact-outputs`); expect(outputs.length).toBeGreaterThan(0);
      return outputs;
    };
    const otherOutputs = await declare(other.firstSession.id, "b-preserved.json", '{"project":"B preserved"}');
    await declare(workspace.sessionId, "a-active.json", '{"project":"A preserved"}');
    await product.api(`/api/sessions/${workspace.sessionId}`, { title: "Project A active deletion" }, "PATCH");
    await product.api(`/api/sessions/${other.firstSession.id}`, { title: "Project B cached artifact" }, "PATCH");
    await page.reload();
    try {
      await page.locator(".side-session").filter({ hasText: "Project B cached artifact" }).click();
      await expect(page.locator(".side-row.is-active .side-session-name")).toHaveText("Project B cached artifact");
      if (!await page.locator(".panel-group-tab").filter({ hasText: "Artifacts" }).isVisible()) await page.getByRole("button", { name: "Workspace panel", exact: true }).click();
      await page.locator(".panel-group-tab").filter({ hasText: "Artifacts" }).click();
      await expect(page.locator(".panel-list-row").filter({ hasText: "b-preserved.json" })).toBeVisible();
      const showSidebar = page.getByRole("button", { name: "Show sidebar", exact: true });
      if (await showSidebar.isVisible()) await showSidebar.click();
      const aProject = page.getByRole("button", { name: project.name, exact: true });
      if (await aProject.getAttribute("aria-expanded") === "false") await aProject.click();
      await page.locator(".side-session").filter({ hasText: "Project A active deletion" }).click();
      await expect(page.locator(".side-row.is-active .side-session-name")).toHaveText("Project A active deletion");
      if (!await page.locator(".panel-group-tab").filter({ hasText: "Artifacts" }).isVisible()) await page.getByRole("button", { name: "Workspace panel", exact: true }).click();
      await page.locator(".panel-group-tab").filter({ hasText: "Artifacts" }).click();
      await page.locator(".panel-list-row").filter({ hasText: "a-active.json" }).click();
      await expect(page.locator(".tab-content-source")).toContainText("A preserved");
      product.protocol.hold = true;
      await page.locator(".composer textarea").fill("Keep this project busy until the protocol is released");
      await page.getByRole("button", { name: "Send", exact: true }).click();
      await expect(page.getByRole("button", { name: "Stop", exact: true })).toBeVisible();
      const projectRow = page.locator(".side-row.side-project").filter({ hasText: project.name });
      const remove = async () => {
        if (await page.getByRole("button", { name: "Show sidebar", exact: true }).isVisible()) await page.getByRole("button", { name: "Show sidebar", exact: true }).click();
        await projectRow.hover(); await projectRow.getByRole("button", { name: "Project menu", exact: true }).click();
        await page.getByRole("menuitem", { name: "Delete", exact: true }).click();
        const dialog = page.locator(".confirm-dialog");
        await dialog.getByRole("textbox").fill(project.name);
        await dialog.getByRole("button", { name: "Delete", exact: true }).click();
      };
      const refused = page.waitForResponse(response => response.request().method() === "DELETE" && response.url().endsWith(`/api/projects/${workspace.id}`));
      await remove(); expect((await refused).status()).toBe(409);
      await expect(page.locator(".toast-error")).toContainText("active run");
      await expect(projectRow).toBeVisible(); await expect(page.locator(".side-row.is-active .side-session-name")).toHaveText("Project A active deletion");
      if (!await page.locator(".doc-tab.is-active").isVisible()) {
        await page.getByRole("button", { name: "Workspace panel", exact: true }).click();
      }
      await expect(page.locator(".doc-tab.is-active")).toContainText("a-active.json");
      await expect(page.locator(".tab-content-source")).toContainText("A preserved");
      expect((await product.api("/api/projects")).some((entry: any) => entry.id === workspace.id)).toBe(true);
      product.protocol.release();
      await expect.poll(async () => (await product.api(`/api/sessions/${workspace.sessionId}/runs`)).at(-1)?.status).toBe("completed");
      await expect(page.getByRole("button", { name: "Stop", exact: true })).toHaveCount(0);
      const accepted = page.waitForResponse(response => response.request().method() === "DELETE" && response.url().endsWith(`/api/projects/${workspace.id}`));
      await remove(); expect((await accepted).ok()).toBe(true);
      await expect(projectRow).toHaveCount(0); await expect(page.locator(".side-row.side-project").filter({ hasText: project.name })).toHaveCount(0);
      await expect(page.locator(".doc-tab").filter({ hasText: "a-active.json" })).toHaveCount(0);
      expect((await product.api(`/api/sessions/${other.firstSession.id}/artifact-outputs`)).map((output: any) => output.artifact.id)).toEqual(otherOutputs.map((output: any) => output.artifact.id));
      if (!await page.locator(".panel-group-tab").filter({ hasText: "Artifacts" }).isVisible()) await page.getByRole("button", { name: "Workspace panel", exact: true }).click();
      await page.locator(".panel-group-tab").filter({ hasText: "Artifacts" }).click();
      const bGroup = page.locator(".panel-output").filter({ hasText: "Project B cached artifact" });
      const heading = bGroup.locator("button[aria-expanded]").first();
      if (await heading.getAttribute("aria-expanded") === "false") await heading.click();
      await expect(page.locator(".panel-list-row").filter({ hasText: "b-preserved.json" })).toBeVisible();
    } finally { product.protocol.release(); await product.api(`/api/projects/${other.project.id}`, { confirmationId: other.project.id }, "DELETE"); }
  });
  test("R2-APP-020 a late real stream cannot alter another session and reopening recovers the completed answer from history", { annotation: { type: "case", description: "R2-APP-020" } }, async ({ product, page, workspace }) => {
    await product.api(`/api/sessions/${workspace.sessionId}`, { title: "Streaming session A" }, "PATCH");
    const second = await product.api(`/api/projects/${workspace.id}/sessions`, { title: "Independent session B" });
    await page.reload(); await page.locator(".side-session").filter({ hasText: "Streaming session A" }).click();
    await expect(page.locator(".side-row.is-active .side-session-name")).toHaveText("Streaming session A");
    product.protocol.hold = true;
    try {
      await page.locator(".composer textarea").fill("Stream an owned response"); await page.getByRole("button", { name: "Send", exact: true }).click();
      await expectOwnedPartialAnswer(page);
      await page.locator(".side-session").filter({ hasText: "Independent session B" }).click();
      await expect(page.locator(".side-row.is-active .side-session-name")).toHaveText("Independent session B");
      product.protocol.release();
      await expect.poll(async () => (await product.api(`/api/sessions/${workspace.sessionId}/runs`)).at(-1)?.status).toBe("completed");
      await expect(page.locator(".side-row.is-active .side-session-name")).toHaveText("Independent session B");
      await expect(page.getByText("Owned final answer.", { exact: false })).toHaveCount(0);
      await expect(page.getByRole("button", { name: "Stop", exact: true })).toHaveCount(0);
      await expect(page.locator(".composer textarea")).toBeEditable();
      expect((await product.api(`/api/sessions/${second.id}`)).messages).toHaveLength(0);
      const replays: string[] = []; page.on("request", request => { if (request.url().includes(`/api/sessions/${workspace.sessionId}/runs/`) && request.url().includes("/events")) replays.push(request.url()); });
      await page.locator(".side-session").filter({ hasText: "Streaming session A" }).click();
      await expect(page.getByText("Owned final answer.", { exact: false })).toBeVisible();
      await expect(page.locator(".message.assistant").filter({ hasNotText: "Owned existing conversation history." }).filter({ hasText: "Owned final answer." })).toHaveCount(1);
      await expect.poll(() => replays.some(url => new URL(url).searchParams.get("after") === "0")).toBe(true);
      const completed = (await product.api(`/api/sessions/${workspace.sessionId}/runs`)).at(-1);
      const records = await product.api(`/api/sessions/${workspace.sessionId}/runs/${completed.id}/events?after=0`);
      expect(JSON.stringify(records)).toContain("Owned reasoning before the answer.");
      await expect(page.locator(".thinking-list")).toContainText("Owned reasoning before the answer.");
    } finally { product.protocol.release(); await product.api(`/api/sessions/${workspace.sessionId}/runs/current/cancel`, {}, "POST"); }
  });

  test("R2-APPC-075 Stop after natural completion settles from the real record while the old event transport remains held", { annotation: { type: "case", description: "R2-APPC-075" } }, async ({ product, page, workspace }) => {
    await product.api(`/api/sessions/${workspace.sessionId}`, { title: "Stop completion race" }, "PATCH");
    await product.api(`/api/projects/${workspace.id}/sessions`, { title: "Race temporary view" });
    await page.reload(); await page.locator(".side-session").filter({ hasText: "Stop completion race" }).click();
    await expect(page.locator(".side-row.is-active .side-session-name")).toHaveText("Stop completion race");
    let release!: () => void, held = false; const barrier = new Promise<void>(done => { release = done; });
    const endpoint = `**/api/sessions/${workspace.sessionId}/runs/*/events*`;
    await page.route(endpoint, async route => {
      if (route.request().headers().accept !== "text/event-stream") return route.continue();
      held = true; await barrier; if (!page.isClosed()) await route.continue().catch(() => {});
    });
    let cancels = 0;
    page.on("request", request => { if (request.url().includes(`/api/sessions/${workspace.sessionId}/runs/current/cancel`)) cancels++; });
    product.protocol.hold = true;
    try {
      await page.locator(".composer textarea").fill("Complete before the stop arrives"); await page.getByRole("button", { name: "Send", exact: true }).click();
      await expectOwnedPartialAnswer(page);
      await page.locator(".side-session").filter({ hasText: "Race temporary view" }).click();
      await expect(page.locator(".side-row.is-active .side-session-name")).toHaveText("Race temporary view");
      await page.locator(".side-session").filter({ hasText: "Stop completion race" }).click();
      await expect(page.locator(".side-row.is-active .side-session-name")).toHaveText("Stop completion race");
      await expect.poll(() => held).toBe(true);
      await expect(page.getByRole("button", { name: "Stop", exact: true })).toBeVisible();
      product.protocol.release();
      await expect.poll(async () => (await product.api(`/api/sessions/${workspace.sessionId}/runs`)).at(-1)?.status).toBe("completed");
      await expect(page.getByRole("button", { name: "Stop", exact: true })).toBeVisible();
      const cancel = page.waitForResponse(response => response.url().includes(`/api/sessions/${workspace.sessionId}/runs/current/cancel`));
      await page.getByRole("button", { name: "Stop", exact: true }).click();
      expect(await (await cancel).json()).toMatchObject({ cancelled: false });
      await expect(page.getByRole("button", { name: "Stop", exact: true })).toHaveCount(0);
      await expect(page.locator(".composer textarea")).toBeEditable();
      await expect(page.getByText("Owned final answer.", { exact: false })).toBeVisible();
      expect(cancels).toBe(1);
      expect((await product.api(`/api/sessions/${workspace.sessionId}/runs`)).at(-1).status).toBe("completed");
      expect(await product.api(`/api/sessions/${workspace.sessionId}/runs/current/cancel`, {}, "POST", 200)).toMatchObject({ cancelled: false, sessionId: workspace.sessionId });
      expect(await product.api(`/api/sessions/${workspace.sessionId}/run/cancel`, {}, "POST", 202)).toMatchObject({ cancelled: true, sessionId: workspace.sessionId });
    } finally {
      product.protocol.release(); release(); if (!page.isClosed()) await page.unroute(endpoint);
      await product.api(`/api/sessions/${workspace.sessionId}/runs/current/cancel`, {}, "POST");
      await expect.poll(async () => (await product.api(`/api/sessions/${workspace.sessionId}/runs`)).some((run: any) => ["running", "queued"].includes(run.status))).toBe(false);
    }
  });
  test("R2-APPC-076 an active real session cannot be archived and completed sessions become read-only until restored", { annotation: { type: "case", description: "R2-APPC-076" } }, async ({ product, page, workspace, openSettings }) => {
    await product.api(`/api/sessions/${workspace.sessionId}`, { title: "Archive running session" }, "PATCH");
    await page.reload(); await page.locator(".side-session").filter({ hasText: "Archive running session" }).click();
    await expect(page.locator(".side-row.is-active .side-session-name")).toHaveText("Archive running session");
    product.protocol.hold = true;
    try {
      await page.locator(".composer textarea").fill("Reply with a short owned answer");
      await page.getByRole("button", { name: "Send", exact: true }).click();
      await expect(page.getByRole("button", { name: "Stop", exact: true })).toBeVisible();
      await expectOwnedPartialAnswer(page);
      const row = page.locator(".side-row").filter({ has: page.locator(".side-session").filter({ hasText: "Archive running session" }) });
      await row.hover();
      await row.getByRole("button", { name: "Session menu", exact: true }).click();
      await expect(page.getByRole("menuitem", { name: "Archive", exact: true })).toBeDisabled();
      expect((await product.api(`/api/projects/${workspace.id}/sessions?state=archived`))).toHaveLength(0);
      await page.keyboard.press("Escape"); product.protocol.release();
      await expect(page.getByRole("button", { name: "Stop", exact: true })).toHaveCount(0);
      await expect(page.getByText("Owned final answer.", { exact: false })).toBeVisible();
      await row.hover();
      await row.getByRole("button", { name: "Session menu", exact: true }).click();
      await page.getByRole("menuitem", { name: "Archive", exact: true }).click();
      await expect(row).toHaveCount(0);
      const dialog = await openSettings("Session management");
      const archive = dialog.locator(".session-management-row").filter({ hasText: "Archive running session" });
      await archive.getByRole("button", { name: "Open", exact: true }).click();
      await expect(page.locator(".composer textarea")).toBeDisabled();
      const management = await openSettings("Session management");
      await management.locator(".session-management-row").filter({ hasText: "Archive running session" }).getByRole("button", { name: "Restore", exact: true }).click();
      await expect(management.locator(".session-management-row").filter({ hasText: "Archive running session" })).toHaveCount(0);
      await page.keyboard.press("Escape");
      await expect(page.locator(".side-session").filter({ hasText: "Archive running session" })).toBeVisible();
      await expect(page.locator(".composer textarea")).toBeEditable();
    } finally {
      product.protocol.release();
      await expect.poll(async () => (await product.api(`/api/sessions/${workspace.sessionId}/runs`))
        .some((run: { status: string }) => ["queued", "running", "blocked"].includes(run.status))).toBe(false);
    }
  });
});
