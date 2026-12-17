import { expectOwnedPartialAnswer, test, expect } from "./system-fixture.js";
import { randomUUID } from "node:crypto";

test("R2-STORE-002 Desktop keeps each concurrent lead message and Reviewer checkpoint after refresh and actual API restart", { tag: ["@category:st", "@status:external", "@isolation:global", "@os:linux", "@arch:amd64", "@model:mock", "@mocked"], annotation: [{ type: "case", description: "R2-STORE-002" }, { type: "backend_source", description: "Requires ROUND2_API_ROOT selecting the isolated data-ci compiled production backend; UI comes from the client branch; no Store implementation copied into client branch" }] }, async ({ page, product, workspace }) => {
  expect(process.env.ROUND2_API_ROOT, "Explicit compiled data-ci production API dependency").toBeTruthy();
  test.info().annotations.push({ type: "actual_backend_root", description: process.env.ROUND2_API_ROOT! });
  await product.api(`/api/sessions/${workspace.sessionId}/reviewer-specialist/settings`, { automaticReviewEnabled: false, level: "quick" }, "PUT");
  const form = new FormData(); form.append("files", new Blob(["# Owned concurrent report\nA preliminary observation is recorded.\n"], { type: "text/markdown" }), "owned-concurrent-report.md");
  const uploaded = await fetch(`${product.origin}/api/sessions/${workspace.sessionId}/workspace/upload?conflict=rename`, { method: "POST", headers: { authorization: `Bearer ${product.token}` }, body: form });
  expect(uploaded.status).toBe(201); const files = await uploaded.json();
  product.protocol.toolCalls.push({ name: "declare_artifact", arguments: { path: files.uploaded[0].path, force_new_version: true } });
  const prepared = await fetch(`${product.origin}/api/sessions/${workspace.sessionId}/messages`, { method: "POST", headers: { authorization: `Bearer ${product.token}`, "content-type": "application/json" }, body: JSON.stringify({ content: "Publish the owned concurrent report" }) });
  expect(prepared.status).toBe(200); await prepared.text();
  await product.api(`/api/sessions/${workspace.sessionId}`, { title: "Concurrent Reviewer DOM evidence" }, "PATCH");
  await page.reload(); await page.locator(".side-session").filter({ hasText: "Concurrent Reviewer DOM evidence" }).click();
  const expectedIds = new Set<string>(), prompts: string[] = [];
  const assertStoreAndDom = async (cards: number) => {
    const detail = await product.api(`/api/sessions/${workspace.sessionId}`);
    for (const id of expectedIds) expect(detail.messages.filter((message: any) => message.id === id), `exactly one persisted message ${id}`).toHaveLength(1);
    for (const prompt of prompts) await expect(page.locator(".message.user .text").filter({ hasText: prompt })).toHaveCount(1);
    await expect(page.locator(".message.assistant").filter({ hasText: "Owned final answer." })).toHaveCount(cards + 1);
    await expect(page.getByTestId("review-card")).toHaveCount(cards);
    await expect(page.getByTestId("review-card-running")).toHaveCount(0);
    expect(detail.messages.filter((message: any) => expectedIds.has(message.id) && message.kind === "reviewer_checkpoint").every((message: any) => message.reviewerCheckpoint.status === "completed")).toBe(true);
    return detail.messages;
  };
  for (let batch = 0; batch < 3; batch++) {
    const prompt = `Owned concurrent Desktop user ${batch}`, checkpoint = randomUUID(); prompts.push(prompt);
    const previousCards = await page.getByTestId("review-card").allTextContents();
    product.protocol.hold = true;
    try {
      const posted = page.waitForResponse(response => response.request().method() === "POST" && new URL(response.url()).pathname === `/api/sessions/${workspace.sessionId}/messages`);
      await page.locator(".composer textarea").fill(prompt);
      const reviewing = product.api(`/api/sessions/${workspace.sessionId}/reviewer-specialist/review`, { messageId: checkpoint }, "POST", 202);
      await page.getByRole("button", { name: "Send", exact: true }).click();
      await expectOwnedPartialAnswer(page);
      const { task } = await reviewing;
      await expect.poll(async () => (await product.api(`/api/sessions/${workspace.sessionId}/reviewer-audit-tasks`)).find((row: any) => row.id === task.id)?.status).toBe("completed");
      product.protocol.release(); await posted;
      await expect.poll(async () => (await product.api(`/api/sessions/${workspace.sessionId}/runs`)).at(-1)?.status).toBe("completed");
      const run = (await product.api(`/api/sessions/${workspace.sessionId}/runs`)).at(-1);
      expectedIds.add(run.userMessageId); expectedIds.add(run.assistantMessageId); expectedIds.add(checkpoint);
      await page.reload(); await expect(page.locator(".task-head-title")).toHaveText("Concurrent Reviewer DOM evidence");
      const persisted = await assertStoreAndDom(batch + 1);
      expect((await page.getByTestId("review-card").allTextContents()).slice(0, previousCards.length)).toEqual(previousCards);
      const previousPid = product.pid; await product.restartApi(); expect(product.pid).not.toBe(previousPid);
      await page.reload(); await expect(page.locator(".task-head-title")).toHaveText("Concurrent Reviewer DOM evidence");
      expect(await assertStoreAndDom(batch + 1)).toEqual(persisted);
    } finally { product.protocol.release(); }
  }
});
