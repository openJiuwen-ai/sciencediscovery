/**
 * E2E-META
 * Purpose: Verify first session through the Desktop product flow.
 * Steps:
 *   1. Verify that first upload and send join one real session creation while changed projects reject late adoption and a failed creation leaves a retryable draft.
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

import { test, expect } from "./system-fixture.js";

test("R2-APPC-070 first upload and send join one real session creation while changed projects reject late adoption and a failed creation leaves a retryable draft", { tag: ["@category:st", "@status:reviewed", "@isolation:global", "@os:linux", "@arch:amd64", "@arch:arm64", "@model:mock", "@mocked"], annotation: { type: "case", description: "R2-APPC-070" } }, async ({ page, product, workspace }) => {
  await product.api(`/api/sessions/${workspace.sessionId}`, { title: "Named first-session baseline A" }, "PATCH");
  const aProject = (await product.api("/api/projects")).find((project: any) => project.id === workspace.id);
  const other = await product.api("/api/projects", { name: "First-session destination B" });
  await product.api(`/api/sessions/${other.firstSession.id}`, { title: "Named first-session baseline B" }, "PATCH");
  try {
  await page.reload();
  const posted: string[] = [];
  page.on("request", request => { if (request.method() === "POST" && /\/api\/sessions\/[^/]+\/messages$/.test(new URL(request.url()).pathname)) posted.push(new URL(request.url()).pathname); });
  const newIn = async (name: string) => {
    if (await page.getByRole("button", { name: "Show sidebar", exact: true }).isVisible()) await page.getByRole("button", { name: "Show sidebar", exact: true }).click();
    await page.locator(".side-row.side-project").filter({ hasText: name }).hover();
    await page.getByRole("button", { name: `New session in ${name}`, exact: true }).click();
  };
  const holdCreation = async (project: string, fail = false) => {
    let calls = 0, release!: () => void; const barrier = new Promise<void>(done => { release = done; });
    const endpoint = `**/api/projects/${project}/sessions`;
    await page.route(endpoint, async route => {
      if (route.request().method() !== "POST") return route.continue();
      calls++; await barrier; await (fail ? route.abort("failed") : route.continue()).catch(() => {});
    });
    return { endpoint, calls: () => calls, release };
  };
  const first = await holdCreation(workspace.id);
  try {
    await newIn(aProject.name); await expect.poll(first.calls).toBe(1);
    const chooser = page.waitForEvent("filechooser"); await page.getByRole("button", { name: "Upload files", exact: true }).click();
    await (await chooser).setFiles({ name: "owned-first-upload.csv", mimeType: "text/csv", buffer: Buffer.from("owned,value\nfirst,1\n") });
    await page.locator(".composer textarea").fill("First send shares the in-flight uploaded session");
    await page.getByRole("button", { name: "Send", exact: true }).click();
    expect(first.calls()).toBe(1); expect(posted).toEqual([]);
    const createdResponse = page.waitForResponse(response => response.request().method() === "POST" && new URL(response.url()).pathname === `/api/projects/${workspace.id}/sessions`);
    first.release(); const created = await (await createdResponse).json();
    await expect(page.getByText("Owned final answer.", { exact: false })).toBeVisible();
    await expect.poll(async () => (await product.api(`/api/sessions/${created.id}/files`)).some((file: any) => file.path === "owned-first-upload.csv")).toBe(true);
    expect((await product.api(`/api/sessions/${created.id}`)).messages.filter((message: any) => message.role === "user").map((message: any) => message.content)).toEqual(["First send shares the in-flight uploaded session"]);
    expect(posted).toEqual([`/api/sessions/${created.id}/messages`]); expect(first.calls()).toBe(1);
    await expect(page.getByRole("button", { name: "Stop", exact: true })).toHaveCount(0);
  } finally { first.release(); await page.unroute(first.endpoint); }
  const late = await holdCreation(workspace.id);
  try {
    await newIn(aProject.name); await expect.poll(late.calls).toBe(1);
    const projectPicker = page.getByRole("button", { name: "Choose a project", exact: true });
    await projectPicker.press("Space");
    await expect(projectPicker).toHaveAttribute("aria-expanded", "true");
    await page.getByRole("menuitem", { name: "First-session destination B", exact: true }).click();
    await page.locator(".composer textarea").fill("Only the current B project receives this first send");
    const bCreation = page.waitForResponse(response => response.request().method() === "POST" && new URL(response.url()).pathname === `/api/projects/${other.project.id}/sessions`);
    await page.getByRole("button", { name: "Send", exact: true }).click(); const b = await (await bCreation).json();
    await expect(page.getByText("Owned final answer.", { exact: false })).toBeVisible();
    const oldCreation = page.waitForResponse(response => response.request().method() === "POST" && new URL(response.url()).pathname === `/api/projects/${workspace.id}/sessions`);
    late.release(); const a = await (await oldCreation).json();
    await expect(page.locator(".task-head-meta")).toContainText("First-session destination B");
    await expect(page.locator(".message.user")).toContainText("Only the current B project receives this first send");
    expect((await product.api(`/api/sessions/${a.id}`)).messages).toHaveLength(0);
    expect((await product.api(`/api/sessions/${b.id}`)).messages.filter((message: any) => message.role === "user")).toHaveLength(1);
    expect(posted).not.toContain(`/api/sessions/${a.id}/messages`);
    await expect(page.getByRole("button", { name: "Stop", exact: true })).toHaveCount(0);
  } finally { late.release(); await page.unroute(late.endpoint); }
  const failed = await holdCreation(other.project.id, true);
  try {
    await newIn(other.project.name); await expect.poll(failed.calls).toBe(1);
    await page.locator(".composer textarea").fill("Retained draft retries after the failed creation");
    const rejected = page.waitForEvent("requestfailed", request => request.method() === "POST" && new URL(request.url()).pathname === `/api/projects/${other.project.id}/sessions`);
    failed.release(); await rejected;
    await expect(page.locator(".toast-error")).toBeVisible();
    await expect(page.locator(".composer textarea")).toHaveValue("Retained draft retries after the failed creation");
  } finally { failed.release(); await page.unroute(failed.endpoint); }
  const retried = page.waitForResponse(response => response.request().method() === "POST" && new URL(response.url()).pathname === `/api/projects/${other.project.id}/sessions`);
  await page.getByRole("button", { name: "Send", exact: true }).click(); const created = await (await retried).json();
  await expect(page.getByText("Owned final answer.", { exact: false })).toBeVisible();
  await expect.poll(async () => (await product.api(`/api/sessions/${created.id}/runs`)).at(-1)?.status).toBe("completed");
  expect((await product.api(`/api/sessions/${created.id}`)).messages.filter((message: any) => message.role === "user").map((message: any) => message.content)).toEqual(["Retained draft retries after the failed creation"]);
  } finally { await product.api(`/api/projects/${other.project.id}`, { confirmationId: other.project.id }, "DELETE"); }
});
