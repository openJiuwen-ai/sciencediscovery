// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0 (the "License");
// you may not use this file except in compliance with the License.
// You may obtain a copy of the License at
//
// http://www.apache.org/licenses/LICENSE-2.0
//
// Unless required by applicable law or agreed to in writing, software
// distributed under the License is distributed on an "AS IS" BASIS,
// WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
// See the License for the specific language governing permissions and
// limitations under the License.

/**
 * E2E-META
 * Purpose: Exercise a real Desktop run's trajectory on the Windows Electron shell with the real API and Store (E2E-M07-28).
 * Steps:
 *   1. Send a controlled local-model turn and wait for the Run to complete.
 *   2. Open 轨迹, verify the request dot, user row, assistant reply and inspector match the API index and detail.
 *   3. Reload the window, restart the API and confirm the entry identities and order are unchanged.
 *   4. Open a sibling Session's trajectory and confirm no entry leaks across Sessions.
 * Environment: Native Windows/macOS Electron with the real main process, preload, API and Store; local deterministic model stub.
 * Type: mocked
 * LLM: deterministic local model fixture; no real model endpoint.
 * WebSearch: none
 * PaperSources: none
 * MCP: none
 * OtherExternal: none
 * Credentials: generated test token only
 * CostSideEffects: test-owned loopback services and temporary directories only
 */
import type { Page } from "@playwright/test";
import type { SessionRun } from "@sciencediscovery/schema";

import { test, expect } from "./native-fixture.js";
import type { Product } from "./system-fixture.js";

const tag = ["@category:st", "@isolation:global", "@os:windows", "@arch:amd64", "@model:mock", "@mocked"];

type Index = {
  sessionId: string;
  entries: Array<{ id: string; runId?: string; requestExecutionId?: string; contextId?: string; kind: string; eventType?: string; label: string }>;
  untimedEntries?: unknown[];
};

async function openWindow(native: { app: import("@playwright/test").ElectronApplication }, title: string): Promise<Page> {
  const page = await native.app.firstWindow();
  await page.evaluate(() => {
    localStorage.setItem("sciencediscovery-desktop:locale", "zh-CN");
    localStorage.setItem("sciencediscovery-desktop:guide", "1");
  });
  await page.reload();
  await expect(page.locator(".app-shell")).toBeVisible({ timeout: 30_000 });
  const row = page.locator(".side-session-name", { hasText: title });
  await expect(row).toBeVisible({ timeout: 30_000 });
  await row.click();
  await expect(page.locator(".task-head-title")).toHaveText(title);
  return page;
}

async function runs(product: Product, sessionId: string): Promise<SessionRun[]> {
  return product.api(`/api/sessions/${sessionId}/runs`) as Promise<SessionRun[]>;
}

test.describe("Native trajectory on Windows Electron", { tag }, () => {
  test("E2E-M07-28 a real run's request, tool and reply belong to its Session and survive reload and API restart", async ({ native, product, workspace }, info) => {
    test.setTimeout(180_000);
    const title = "原生轨迹会话";
    const sessionId = workspace.sessionId;
    await product.api(`/api/sessions/${sessionId}`, { title, modelId: product.model.id }, "PATCH");
    const page = await openWindow(native, title);

    // Capability: the tool row is exercised only when the fixture started the
    // real runner; otherwise the run is still a real model request and reply.
    const withRunner = product.runner !== undefined;
    if (withRunner) {
      product.protocol.toolCalls.push({ name: "run_shell", arguments: { command: "echo owned-lattice" } });
    } else {
      info.annotations.push({ type: "BLOCKED", description: "ROUND2_REAL_RUNNER is not enabled; tool row assertion skipped while model request/reply still run" });
    }
    const prompt = `原生轨迹提示 ${Date.now()}`;
    await page.locator("#composer-textarea").fill(prompt);
    await page.getByRole("button", { name: "Send", exact: true }).click();
    await expect.poll(async () => (await runs(product, sessionId)).map((run) => run.status), { timeout: 60_000 }).toEqual(["completed"]);
    const run = (await runs(product, sessionId))[0]!;

    const index = await product.api(`/api/sessions/${sessionId}/trajectory`) as Index;
    expect(index.sessionId).toBe(sessionId);
    const owned = index.entries.filter((entry) => entry.runId === run.id || entry.requestExecutionId === run.id);
    expect(owned.length).toBeGreaterThan(0);
    expect(owned.some((entry) => entry.kind === "output" && entry.eventType === "model.completed")).toBe(true);

    await page.locator(".view-toggle").getByRole("button", { name: "轨迹" }).click();
    const board = page.locator(".trajectory");
    await expect(board).toBeVisible();
    await expect(board.locator(".trajectory-request-dot").first()).toHaveAttribute("aria-label", /请求 1/);
    await expect(board).toContainText(prompt);
    await expect(board).toContainText("Owned final answer.");
    if (withRunner) {
      await expect(board.locator(".trajectory-row[data-kind='tool']")).toContainText("run_shell");
      await expect(board).toContainText("owned-lattice");
    }

    // The request inspector reads the same recorded detail as the API.
    const firstEntry = owned.find((entry) => entry.contextId !== undefined) ?? owned[0]!;
    const detail = await product.api(
      `/api/sessions/${sessionId}/trajectory/detail?id=${encodeURIComponent(firstEntry.id)}`,
    ) as { entry: { id: string }; context?: { input?: unknown } };
    expect(detail.entry.id).toBe(firstEntry.id);
    await board.locator(".trajectory-request-dot").first().click();
    const inspector = board.locator(".trajectory-inspector");
    await expect(inspector).toBeVisible();
    await inspector.getByRole("tab", { name: "原始 JSON" }).click();
    const expectedText = JSON.stringify(detail.context?.input ?? (detail as unknown), null, 2).slice(0, 80);
    if (expectedText !== "") await expect(inspector).toContainText(expectedText.slice(0, 40));
    await page.keyboard.press("Escape");

    // Reload the window, then restart the API: entry ids and order stay equal.
    await page.reload();
    await expect(page.locator(".app-shell")).toBeVisible({ timeout: 30_000 });
    await page.locator(".side-session-name", { hasText: title }).click();
    await expect(page.locator(".task-head-title")).toHaveText(title);
    await page.locator(".view-toggle").getByRole("button", { name: "轨迹" }).click();
    await expect(page.locator(".trajectory")).toContainText("Owned final answer.");
    const afterReload = await product.api(`/api/sessions/${sessionId}/trajectory`) as Index;
    expect(afterReload.entries.map((entry) => entry.id)).toEqual(index.entries.map((entry) => entry.id));

    await product.restartApi();
    const afterRestart = await product.api(`/api/sessions/${sessionId}/trajectory`) as Index;
    expect(afterRestart.entries.map((entry) => entry.id)).toEqual(index.entries.map((entry) => entry.id));
    expect(afterRestart.entries.some((entry) => entry.runId === run.id || entry.requestExecutionId === run.id)).toBe(true);
    await page.reload();
    await expect(page.locator(".app-shell")).toBeVisible({ timeout: 30_000 });
    await page.locator(".side-session-name", { hasText: title }).click();
    await expect(page.locator(".task-head-title")).toHaveText(title);
    await page.locator(".view-toggle").getByRole("button", { name: "轨迹" }).click();
    await expect(page.locator(".trajectory")).toContainText("Owned final answer.");

    // Sibling Session isolation: a fresh Session shows its empty trajectory
    // and its API index never lists the first Session's entries.
    const created = await product.api(`/api/projects/${workspace.id}/sessions`, {
      title: "隔离轨迹会话", modelId: product.model.id,
    }) as { firstSession: { id: string } };
    const siblingId = created.firstSession.id;
    await product.migrateOfflineStore(`await store.appendMessage(${JSON.stringify(siblingId)}, "assistant", "Sibling conversation only.");`);
    const siblingIndex = await product.api(`/api/sessions/${siblingId}/trajectory`) as Index;
    expect(siblingIndex.sessionId).toBe(siblingId);
    expect(siblingIndex.entries.some((entry) => entry.runId === run.id || entry.requestExecutionId === run.id)).toBe(false);
    const detailForbidden = await fetch(
      `${product.origin}/api/sessions/${siblingId}/trajectory/detail?id=${encodeURIComponent(firstEntry.id)}`,
      { headers: { authorization: `Bearer ${product.token}` } },
    );
    expect(detailForbidden.status).toBe(404);
    await page.reload();
    await expect(page.locator(".app-shell")).toBeVisible({ timeout: 30_000 });
    await page.locator(".side-session-name", { hasText: "隔离轨迹会话" }).click();
    await expect(page.locator(".task-head-title")).toHaveText("隔离轨迹会话");
    await page.locator(".view-toggle").getByRole("button", { name: "轨迹" }).click();
    await expect(page.locator(".trajectory")).toContainText("这个会话还没有轨迹。");
    await expect(page.locator(".trajectory")).not.toContainText("Owned final answer.");
  });
});
