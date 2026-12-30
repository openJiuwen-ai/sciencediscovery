/**
 * E2E-META
 * Purpose: Verify inheritance through the Desktop product flow.
 * Steps:
 *   1. Verify that explicit model and approval choices survive opening an older session while new session overrides preserve review model and tolerate blocked storage.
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

// [windows-desktop, issue #1690] This case switches a session to Full access
// (always_allow), which the API now refuses unless a sandboxed provider backs
// it (F16). Without a Runner the route reads as unsandboxed and the switch
// never lands (409 APPROVAL_MODE_REQUIRES_SANDBOX), so the real bubblewrap
// Runner is started for this spec like the other Runner-backed system specs.
test.use({ productEnvironment: { ROUND2_REAL_RUNNER: "1" } });

test("R2-APPC-099 explicit model and approval choices survive opening an older session while new session overrides preserve review model and tolerate blocked storage", { tag: ["@category:st", "@status:reviewed", "@isolation:global", "@os:linux", "@arch:amd64", "@arch:arm64", "@model:mock", "@mocked"], annotation: [{ type: "case", description: "R2-APPC-099" }, { type: "boundary_fixture", description: "Creation fixture adds only a unique title to the real POST; preference fields are unchanged. Second phase blocks only the two preference Storage keys; real Desktop/API/Store remain active" }] }, async ({ page, product, workspace }) => {
  const modelB = await product.api("/api/models", { name: "Explicit preferred B", model: "round2-other", baseUrl: product.model.baseUrl, apiVariant: "openai", apiToken: "owned-preference-key" });
  const previous = await product.api("/api/settings");
  const project = (await product.api("/api/projects")).find((item: any) => item.id === workspace.id);
  await product.api("/api/settings", { ...previous.overrides, modelId: product.model.id, reviewModelId: product.model.id }, "PUT");
  await product.api(`/api/sessions/${workspace.sessionId}`, { title: "Existing model A ask session" }, "PATCH");
  const source = await product.api(`/api/projects/${workspace.id}/sessions`, { title: "Explicit preference source" });
  const createdBodies: any[] = [];
  page.on("request", request => { if (request.method() === "POST" && new URL(request.url()).pathname === `/api/projects/${workspace.id}/sessions`) createdBodies.push(request.postDataJSON()); });
  const pickB = async () => {
    await page.getByRole("button", { name: "Choose a model", exact: true }).click();
    await page.locator(".model-option").filter({ hasText: "Explicit preferred B" }).click();
    await expect(page.getByRole("button", { name: "Choose a model", exact: true })).toContainText("Explicit preferred B");
    await page.locator(".composer-permission").click();
    await page.locator(".session-menu-flyout").getByRole("button", { name: "Full access", exact: true }).click();
    await expect(page.locator(".composer-permission")).toHaveText("Full access");
  };
  const openSession = async (title: string, id: string) => {
    await page.locator(".side-session").filter({ hasText: title }).click();
    await expect(page.locator("main")).toHaveAttribute("data-session-id", id);
    await expect(page.locator("main")).toHaveAttribute("aria-busy", "false");
  };
  const createdIds = new Set<string>();
  const creationPath = `/api/projects/${workspace.id}/sessions`;
  let sequence = 0;
  // Give each owned fixture a name in the real create request. Both the create
  // response and subsequent list read then contain the same title, so the
  // renderer cannot retain an untitled draft after an out-of-band rename.
  // Model/approval/review-model fields are passed through without alteration.
  await page.route(`**${creationPath}`, async route => {
    if (route.request().method() !== "POST") return route.continue();
    const body = route.request().postDataJSON();
    await route.continue({ postData: JSON.stringify({ ...body, title: `Created preferred ${++sequence}` }) });
  });
  const createAndRead = async () => {
    const before = createdBodies.length;
    const pending = page.waitForResponse(response => response.request().method() === "POST" && new URL(response.url()).pathname === `/api/projects/${workspace.id}/sessions`);
    await page.locator(".side-row.side-project").filter({ hasText: project.name }).hover();
    await page.getByRole("button", { name: `New session in ${project.name}`, exact: true }).click();
    const response = await pending;
    expect(response.status()).toBe(201);
    const created = await response.json();
    expect(createdBodies).toHaveLength(before + 1);
    expect(createdIds.has(created.id)).toBe(false);
    createdIds.add(created.id);
    await expect.poll(async () => (await product.api(`/api/sessions/${created.id}`)).modelId).toBe(created.modelId);
    // The POST response precedes the renderer adopting the new session.
    await expect(page.locator("main")).toHaveAttribute("data-session-id", created.id);
    await expect(page.locator("main")).toHaveAttribute("aria-busy", "false");
    await expect(page.locator(".side-session-name").filter({ hasText: created.title })).toHaveText(created.title);
    await expect.poll(async () => (await product.api(`/api/sessions/${created.id}`)).title).toBe(created.title);
    return product.api(`/api/sessions/${created.id}`);
  };
  const assertPreferred = (detail: any) => {
    expect(detail).toMatchObject({ modelId: modelB.id, approvalMode: "always_allow" });
    expect(detail.settingsOverrides.modelId).toBe(modelB.id); expect(detail.reviewModelId).toBe(product.model.id);
    expect(createdBodies.at(-1)).toMatchObject({ approvalMode: "always_allow", settingsOverrides: { modelId: modelB.id } });
    expect(createdBodies.at(-1).modelId).toBeUndefined(); expect(createdBodies.at(-1).settingsOverrides.reviewModelId).toBeUndefined();
  };
  try {
    await page.reload(); await openSession("Explicit preference source", source.id);
    await pickB(); assertPreferred(await createAndRead());
    await openSession("Existing model A ask session", workspace.sessionId);
    await expect(page.getByRole("button", { name: "Choose a model", exact: true })).toContainText("Round2 local model");
    await expect(page.locator(".composer-permission")).toHaveText("Ask for approval");
    assertPreferred(await createAndRead());
    await page.reload(); assertPreferred(await createAndRead());
    await product.api(`/api/models/${modelB.id}`, { replacementModelId: product.model.id }, "DELETE");
    await page.reload(); const fallback = await createAndRead();
    expect(fallback.modelId).toBe(product.model.id); expect(fallback.reviewModelId).toBe(product.model.id);
    expect(createdBodies.at(-1).settingsOverrides?.modelId).toBeUndefined();
    const blocked = await product.api("/api/models", { name: "Explicit preferred B", model: "round2-other", baseUrl: product.model.baseUrl, apiVariant: "openai", apiToken: "owned-blocked-storage-key" });
    try {
      await page.evaluate(() => { localStorage.removeItem("sciencediscovery-desktop:last-model"); localStorage.removeItem("sciencediscovery-desktop:approval-mode"); });
      await page.addInitScript(() => {
        const read = Storage.prototype.getItem, write = Storage.prototype.setItem;
        const blocked = (key: string) => key === "sciencediscovery-desktop:last-model" || key === "sciencediscovery-desktop:approval-mode";
        Storage.prototype.getItem = function(key) { if (blocked(key)) { throw new DOMException("owned blocked preference", "SecurityError"); } return read.call(this, key); };
        Storage.prototype.setItem = function(key, value) { if (blocked(key)) { throw new DOMException("owned blocked preference", "SecurityError"); } write.call(this, key, value); };
      });
      await page.reload(); await openSession("Explicit preference source", source.id); await pickB();
      const current = await product.api(`/api/sessions/${source.id}`);
      expect(current.modelId).toBe(blocked.id); expect(current.approvalMode).toBe("always_allow");
      const transient = await createAndRead(); expect(transient.modelId).toBe(blocked.id);
      await page.reload();
      const older = page.locator(".side-session").filter({ hasText: "Existing model A ask session" });
      if (!await older.isVisible()) await page.locator(".side-more").click();
      await older.click();
      await expect(page.locator("main")).toHaveAttribute("data-session-id", workspace.sessionId);
      await expect(page.locator("main")).toHaveAttribute("aria-busy", "false");
      const forgotten = await createAndRead(); expect(forgotten.modelId).toBe(product.model.id); expect(forgotten.approvalMode).toBe("ask_for_dangerous");
    } finally { await product.api(`/api/models/${blocked.id}`, { replacementModelId: product.model.id }, "DELETE"); }
  } finally {
    await page.unroute(`**${creationPath}`);
    if ((await product.api("/api/models")).some((model: any) => model.id === modelB.id)) await product.api(`/api/models/${modelB.id}`, { replacementModelId: product.model.id }, "DELETE");
    await product.api("/api/settings", previous.overrides, "PUT");
  }
});
