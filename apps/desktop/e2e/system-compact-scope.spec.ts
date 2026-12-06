/**
 * E2E-META
 * Purpose: Verify compact scope through the Desktop product flow.
 * Steps:
 *   1. Verify that compact scalar preview cannot resurrect an archived or departed owner's card and restoration queries the current revision.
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

test("R2-PKG-004 compact scalar preview cannot resurrect an archived or departed owner's card and restoration queries the current revision", { tag: ["@category:st", "@status:reviewed", "@isolation:global", "@os:linux", "@arch:amd64", "@model:mock", "@mocked"], annotation: { type: "case", description: "R2-PKG-004" } }, async ({ page, product, workspace }) => {
  const model = await product.api("/api/models", { name: "Owned declared thinking model", model: "owned-thinking", apiVariant: "deepseek", baseUrl: product.model.baseUrl, apiToken: "owned-fixture-key",
    facts: { thinkingSupported: true, thinkingEfforts: ["low", "medium", "high"] }, thinkingMode: "enabled", thinkingEffort: "high" });
  await product.api(`/api/sessions/${workspace.sessionId}`, { title: "Compact owner A", modelId: model.id }, "PATCH");
  const other = await product.api(`/api/projects/${workspace.id}/sessions`, { title: "Compact owner B" });
  await product.api(`/api/sessions/${other.id}`, { modelId: model.id }, "PATCH");
  const settings = (id: string) => product.api(`/api/sessions/${id}/settings`);
  const beforeA = await settings(workspace.sessionId), beforeB = await settings(other.id);
  const path = `/api/sessions/${workspace.sessionId}/configuration-requests`;
  const proposal = await product.api(path, { protocolVersion: 3, capabilityId: "thinking.configure", values: { thinkingEffort: "medium" } });
  expect(proposal.state).toBe("awaiting_confirmation"); expect(proposal.previewDigest).toBeTruthy();
  const otherProposal = await product.api(`/api/sessions/${other.id}/configuration-requests`, { protocolVersion: 3, capabilityId: "thinking.configure", values: { thinkingEffort: "low" } });
  const card = page.locator(`#configuration-request-${proposal.id}`), bCard = page.locator(`#configuration-request-${otherProposal.id}`);
  const open = async (title: string) => { await page.locator(".side-session").filter({ hasText: title }).click(); await expect(page.locator(".task-head-title")).toHaveText(title); };
  let release!: () => void, held = false, delivered = false, preview: any, decisionCount = 0;
  const barrier = new Promise<void>(done => { release = done; });
  await page.route(`**${path}/${proposal.id}/preview`, async route => {
    const actual = await route.fetch(); preview = await actual.json(); held = true; await barrier;
    await route.fulfill({ response: actual }).catch(() => {}); delivered = true;
  });
  page.on("request", request => { if (request.method() === "POST" && /\/configuration-requests\/[^/]+\/decision$/u.test(new URL(request.url()).pathname)) decisionCount++; });
  try {
    await page.reload(); await open("Compact owner A"); await expect(card).toBeVisible();
    await card.getByRole("combobox").selectOption("low"); await expect.poll(() => held).toBe(true);
    expect(preview.revision).toBeGreaterThan(proposal.revision); expect(preview.previewDigest).not.toBe(proposal.previewDigest);
    await product.api(`/api/sessions/${workspace.sessionId}/archive`, {}, "POST"); await open("Compact owner B");
    await expect(bCard).toBeVisible(); await expect(bCard.getByRole("combobox")).toHaveValue("low");
    release(); await expect.poll(() => delivered).toBe(true); await page.evaluate(() => new Promise<void>(done => requestAnimationFrame(() => requestAnimationFrame(() => done()))));
    await expect(card).toHaveCount(0); await expect(bCard.getByRole("combobox")).toHaveValue("low"); expect(decisionCount).toBe(0);
    expect(await settings(workspace.sessionId)).toEqual(beforeA); expect(await settings(other.id)).toEqual(beforeB);
    await product.api(`${path}/${proposal.id}/decision`, { decision: "apply", revision: proposal.revision, previewDigest: proposal.previewDigest, selectedOptionId: "persist" }, "POST", 409);
    expect(await settings(workspace.sessionId)).toEqual(beforeA);
    // The list endpoint reconciles lifecycle, unlike an individual receipt
    // read. Restore does not reopen the archive's stopped notification gate.
    await expect.poll(async () => (await product.api(path)).items.find((row: any) => row.id === proposal.id)?.state).toBe("cancelled");
    await product.api(`/api/sessions/${workspace.sessionId}/restore`, {}, "POST");
    let queryHeld = false, releaseQuery!: () => void; const queryBarrier = new Promise<void>(done => { releaseQuery = done; });
    const reads: any[] = [];
    await page.route(`**${path}`, async route => {
      if (route.request().method() !== "GET") return route.continue();
      const actual = await route.fetch(); reads.push(await actual.json()); queryHeld = true; await queryBarrier; await route.fulfill({ response: actual }).catch(() => {});
    });
    try {
      // Reload reconnects the real Store and removes stale sidebar snapshots;
      // hold the actual configuration query while the owner becomes writable.
      await page.reload(); await open("Compact owner A"); await expect.poll(() => queryHeld).toBe(true);
      const confirms = card.getByRole("button", { name: "Confirm", exact: true });
      if (await confirms.count()) await expect(confirms).toBeDisabled();
      expect(decisionCount).toBe(0); releaseQuery();
      const current = reads.flatMap(body => body.items).find(row => row.id === proposal.id);
      // Archiving intentionally cancels pending configuration requests. A
      // restored Session must query that terminal state, never revive it.
      expect(current.state).toBe("cancelled"); expect(current.revision).toBeGreaterThanOrEqual(preview.revision);
      await expect(card.getByRole("combobox")).toHaveCount(0); await expect(card.getByRole("button", { name: "Confirm", exact: true })).toHaveCount(0);
    } finally { releaseQuery(); await page.unroute(`**${path}`); }
    await page.unroute(`**${path}/${proposal.id}/preview`);
    const renewed = await product.api(path, { protocolVersion: 3, capabilityId: "thinking.configure", values: { thinkingEffort: "medium" } });
    expect(renewed.id).not.toBe(proposal.id); expect(renewed.previewDigest).not.toBe(preview.previewDigest);
    await page.reload(); await open("Compact owner A"); const renewedCard = page.locator(`#configuration-request-${renewed.id}`);
    await expect(renewedCard.getByRole("combobox")).toHaveValue("medium");
    await expect(renewedCard.getByRole("button", { name: "Confirm", exact: true })).toBeEnabled(); await renewedCard.getByRole("button", { name: "Confirm", exact: true }).click();
    await expect.poll(async () => (await settings(workspace.sessionId)).effective.thinkingEffort).toBe("medium"); expect(decisionCount).toBe(1);
    expect(await settings(other.id)).toEqual(beforeB); await page.reload(); await open("Compact owner A");
    expect((await settings(workspace.sessionId)).effective.thinkingEffort).toBe("medium"); expect((await product.api(`${path}/${renewed.id}`)).state).toBe("applied");
    expect((await product.api(`${path}/${proposal.id}`)).state).toBe("cancelled");
  } finally { release(); await page.unroute(`**${path}/${proposal.id}/preview`); }
});
