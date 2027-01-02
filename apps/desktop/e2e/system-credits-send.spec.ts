// Copyright (C) 2026 Huawei Technologies Co., Ltd.
// SPDX-License-Identifier: Apache-2.0

/**
 * E2E-META
 * Purpose: Verify credits send through the Desktop product flow.
 * Steps:
 *   1. Verify that a resumed credits send rotates its stored credentials before the durable Run reaches the provider.
 *   2. Also verify that a stale Desktop tab reuses the rotated stored session on its later send without refreshing again.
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

import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import type { Page } from "@playwright/test";
import type { AccountCredit, AccountUser } from "@sciencediscovery/account-session";
import { expect, test as base, type Product } from "./system-fixture.js";

const tags = ["@category:st", "@status:reviewed", "@isolation:global", "@os:windows", "@os:linux", "@arch:amd64", "@arch:arm64", "@model:mock", "@mocked"];
const oldAccess = "owned-credits-access-a";
const newAccess = "owned-credits-access-b";
const oldRefresh = "owned-refresh-a";
const creditsModel = "credits-model";
const clockStart = new Date("2026-01-10T00:00:00Z");
const afterExpiry = new Date("2026-01-10T00:10:00Z");
const accountKey = "sciencediscovery-session";

type CreditsGateway = {
  url: string;
  refreshOutcome: "rotate" | "unavailable";
  holdRefresh?: Promise<void>;
  refreshes: string[];
  runs: Array<{ access: string; model: string }>;
};

const test = base.extend<{}, { credits: CreditsGateway }>({
  credits: [async ({}, use) => {
    const state: CreditsGateway = { url: "", refreshOutcome: "rotate", refreshes: [], runs: [] };
    const createdAt = clockStart.toISOString();
    const user: AccountUser = {
      id: 4071, openid: "owned-credits-user", openidTail: "user", displayName: "Owned credits fixture",
      email: null, avatarUrl: null, status: 0, createdAt, lastLoginAt: createdAt,
    };
    const credit: AccountCredit = {
      balance: 60_000, balanceCredits: 60, frozen: 0, frozenCredits: 0,
      totalEarned: 60_000, totalEarnedCredits: 60, totalSpent: 0, totalSpentCredits: 0, updatedAt: createdAt,
    };
    const server = createServer((request, response) => {
      const answer = async () => {
        response.setHeader("access-control-allow-origin", "*");
        if (request.method === "OPTIONS") {
          response.setHeader("access-control-allow-methods", "GET,POST,OPTIONS");
          response.setHeader("access-control-allow-headers", "authorization,content-type");
          response.writeHead(204).end();
          return;
        }
        const parts: Uint8Array[] = [];
        for await (const chunk of request) parts.push(chunk);
        const body = parts.length ? JSON.parse(Buffer.concat(parts).toString("utf8")) : {};
        const json = (status: number, value: unknown) => response.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(value));
        const access = request.headers.authorization?.replace(/^Bearer /, "") ?? "";
        if (request.url === "/v1/auth/refresh") {
          state.refreshes.push(body.refreshToken);
          await state.holdRefresh;
          if (state.refreshOutcome === "unavailable") return json(503, { error: { message: "Owned account refresh unavailable" } });
          if (body.refreshToken !== oldRefresh || state.refreshes.length !== 1) return json(401, { error: { message: "Refresh was already consumed" } });
          return json(200, { accessToken: newAccess, refreshToken: "owned-refresh-b", accessExpiresIn: 3600,
            refreshExpiresAt: "2026-02-01T00:00:00Z", user, credit });
        }
        if (access !== oldAccess && access !== newAccess) return json(401, { error: { message: "Missing fixture account token" } });
        if (request.url === "/v1/me") return json(200, { user, credit, currentSessionId: "owned", onlineSessions: 1, activeSessions: 1 });
        // The client offers the model the gateway lists first; no name is held in the build.
        if (request.url === "/v1/models") return json(200, { data: [{ id: creditsModel }] });
        if (request.url === "/v1/chat/completions") {
          const message = "Owned credits gateway answer.";
          if (!body.stream) return json(200, { choices: [{ message: { role: "assistant", content: message }, finish_reason: "stop" }] });
          state.runs.push({ access, model: body.model });
          return response.writeHead(200, { "content-type": "text/event-stream" }).end(
            "data: " + JSON.stringify({ choices: [{ delta: { content: message }, finish_reason: "stop" }],
              usage: { prompt_tokens: 2, completion_tokens: 2, total_tokens: 4 } }) + "\n\ndata: [DONE]\n\n",
          );
        }
        return json(404, { error: { message: "Unexpected fixture endpoint" } });
      };
      void answer().catch(error => response.destroy(error));
    });
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    state.url = "http://127.0.0.1:" + (server.address() as AddressInfo).port;
    try { await use(state); }
    finally {
      server.closeAllConnections();
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
  }, { scope: "worker" }],
  productEnvironment: [async ({ credits }, use) => {
    await use({ ROUND2_ACCOUNTS_URL: credits.url });
  }, { scope: "worker" }],
});

async function storedAccess(page: Page) {
  return page.evaluate(key => JSON.parse(localStorage.getItem(key) ?? "null")?.accessToken ?? null, accountKey);
}

async function setupAccount(page: Page, product: Product, credits: CreditsGateway) {
  credits.holdRefresh = undefined;
  credits.refreshOutcome = "rotate";
  credits.refreshes.length = 0;
  credits.runs.length = 0;
  await page.route(credits.url + "/**", route => route.continue());
  await page.clock.setSystemTime(clockStart);
  await page.evaluate(({ key, token, refresh }) => {
    localStorage.setItem(key, JSON.stringify({
      userId: 4071, openId: "owned-credits-user", displayName: "Owned credits fixture",
      accessToken: token, refreshToken: refresh, accessExpiresAt: "2026-01-10T00:03:00Z",
      balanceCredits: 60, createdAt: "2026-01-10T00:00:00Z", isNewUser: false,
    }));
  }, { key: accountKey, token: oldAccess, refresh: oldRefresh });
  const synced = page.waitForResponse(response => {
    const request = response.request();
    return new URL(request.url()).pathname.startsWith("/api/providers")
      && ["POST", "PUT"].includes(request.method())
      && response.ok()
      && request.postDataJSON()?.apiToken === oldAccess;
  });
  await page.reload();
  await expect(page.locator(".app-shell")).toBeVisible();
  await synced;
  await expect.poll(async () => {
    const choices: Array<{ id: string; model: string }> = await product.api("/api/models");
    return choices.some(choice => choice.model === creditsModel);
  }).toBe(true);
}

async function useCredits(page: Page, product: Product, title: string, sessionId: string) {
  const models: Array<{ id: string; model: string }> = await product.api("/api/models");
  const id = models.find(model => model.model === creditsModel)?.id;
  expect(id).toBeTruthy();
  await product.api("/api/settings", { modelId: id }, "PUT");
  await product.api("/api/sessions/" + sessionId, { title }, "PATCH");
  await page.reload();
  await page.locator(".side-session").filter({ hasText: title }).click();
  await expect(page.locator(".side-row.is-active .side-session-name")).toHaveText(title);
  await expect(page.getByRole("button", { name: "Choose a model" })).toContainText(creditsModel);
}

async function send(page: Page, message: string) {
  await page.locator(".composer textarea").fill(message);
  await page.getByRole("button", { name: "Send", exact: true }).click();
}

async function recordedRuns(product: Product, sessionId: string) {
  return await product.api("/api/sessions/" + sessionId + "/runs") as Array<{ status: string }>;
}

async function openCreditsSibling(page: Page, product: Product, credits: CreditsGateway, projectId: string) {
  const sibling = await product.api(`/api/projects/${projectId}/sessions`, { title: "Second desktop tab" });
  const tab = await page.context().newPage();
  await tab.route(credits.url + "/**", route => route.continue());
  await tab.clock.setSystemTime(clockStart);
  await tab.goto(product.desktop);
  await useCredits(tab, product, "Second desktop tab", sibling.id);
  expect(await tab.evaluate(() => Boolean(navigator.locks))).toBe(true);
  return { id: sibling.id as string, tab };
}

test.describe("Desktop account refresh at the actual composer and model endpoints", { tag: tags }, () => {
  test("a resumed credits send rotates its stored credentials before the durable Run reaches the provider", async ({ page, product, workspace, credits }) => {
    await setupAccount(page, product, credits);
    await useCredits(page, product, "Owned refresh before send", workspace.sessionId);
    await page.clock.setSystemTime(afterExpiry);
    await send(page, "Explain the owned calibration summary.");
    await expect(page.getByText("Owned credits gateway answer.", { exact: true })).toBeVisible();
    expect(credits.refreshes).toEqual([oldRefresh]);
    expect(credits.runs).toEqual([{ access: newAccess, model: creditsModel }]);
    expect(await storedAccess(page)).toBe(newAccess);
    await expect.poll(() => recordedRuns(product, workspace.sessionId).then(runs => runs.map(run => run.status))).toEqual(["completed"]);
  });

  test("an unreachable refresh still sends the authored message and keeps its persisted account session", async ({ page, product, workspace, credits }) => {
    await setupAccount(page, product, credits);
    await useCredits(page, product, "Owned unavailable refresh", workspace.sessionId);
    credits.refreshOutcome = "unavailable";
    await page.clock.setSystemTime(afterExpiry);
    const message = "Keep this authored message after a failed account refresh.";
    await send(page, message);
    await expect(page.getByText("Owned credits gateway answer.", { exact: true })).toBeVisible();
    expect(credits.refreshes).toEqual([oldRefresh]);
    expect(credits.runs).toEqual([{ access: oldAccess, model: creditsModel }]);
    expect(await storedAccess(page)).toBe(oldAccess);
    expect(JSON.stringify(await product.api("/api/sessions/" + workspace.sessionId))).toContain(message);
    await expect.poll(() => recordedRuns(product, workspace.sessionId).then(runs => runs.map(run => run.status))).toEqual(["completed"]);
  });

  test("a user may send on a local model while their account token is due for renewal", async ({ page, product, workspace, credits }) => {
    await setupAccount(page, product, credits);
    const title = "Owned custom provider send";
    await product.api("/api/settings", { modelId: product.model.id }, "PUT");
    await product.api("/api/sessions/" + workspace.sessionId, { title }, "PATCH");
    await page.reload();
    await page.locator(".side-session").filter({ hasText: title }).click();
    await expect(page.getByRole("button", { name: "Choose a model" })).toContainText("Round2 local model");
    await page.clock.setSystemTime(afterExpiry);
    await send(page, "Run a local calculation without account credentials.");
    await expect(page.getByText("Owned partial answer. Owned final answer.", { exact: true })).toBeVisible();
    expect(credits.refreshes).toEqual([]);
    expect(credits.runs).toEqual([]);
    await expect.poll(() => recordedRuns(product, workspace.sessionId).then(runs => runs.map(run => run.status))).toEqual(["completed"]);
  });

  test("the credits send deadline releases the Run and a later send sees the new provider credential", async ({ page, product, workspace, credits }) => {
    await setupAccount(page, product, credits);
    await useCredits(page, product, "Owned delayed refresh", workspace.sessionId);
    const gate = Promise.withResolvers<void>();
    credits.holdRefresh = gate.promise;
    await page.clock.setSystemTime(afterExpiry);
    try {
      await send(page, "Finish the first run without waiting for the account service.");
      await expect.poll(() => credits.refreshes.length).toBe(1);
      await expect.poll(() => credits.runs, { message: "the gateway receives the original credential while refresh is held" })
        .toEqual([{ access: oldAccess, model: creditsModel }]);
      await expect.poll(() => recordedRuns(product, workspace.sessionId).then(runs => runs.map(run => run.status)),
        { message: "the original turn completes while refresh is held" }).toEqual(["completed"]);
      await expect(page.getByText("Owned credits gateway answer.", { exact: true })).toBeVisible();
    } finally {
      gate.resolve();
    }
    await expect.poll(() => storedAccess(page)).toBe(newAccess);
    await send(page, "Now run with the newly persisted account session.");
    await expect.poll(() => credits.runs.map(run => run.access)).toEqual([oldAccess, newAccess]);
    await expect.poll(() => recordedRuns(product, workspace.sessionId).then(runs => runs.map(run => run.status))).toEqual(["completed", "completed"]);
    expect(credits.refreshes).toEqual([oldRefresh]);
  });

  test("switching sessions during a blocked credits send keeps the other session free of the pending message", async ({ page, product, workspace, credits }) => {
    await setupAccount(page, product, credits);
    await useCredits(page, product, "Owned first credits session", workspace.sessionId);
    const second = await product.api("/api/projects", { name: "Owned sibling credits project" });
    const otherId = second.firstSession.id as string;
    await product.api("/api/sessions/" + otherId, { title: "Owned second credits session" }, "PATCH");
    await page.reload();
    await page.locator(".side-session").filter({ hasText: "Owned first credits session" }).click();
    await expect(page.locator(".side-row.is-active .side-session-name")).toHaveText("Owned first credits session");
    const gate = Promise.withResolvers<void>();
    const providerGate = Promise.withResolvers<void>();
    let providerSyncStarted = false;
    await page.route("**/api/providers/**", async route => {
      const request = route.request();
      if (request.method() === "PUT" && request.postDataJSON()?.apiToken === newAccess) {
        providerSyncStarted = true;
        await providerGate.promise;
      }
      await route.fallback();
    });
    credits.holdRefresh = gate.promise;
    await page.clock.setSystemTime(afterExpiry);
    const message = "Do not send this message to the second session.";
    try {
      await send(page, message);
      await expect.poll(() => credits.refreshes.length).toBe(1);
      await page.locator(".side-session").filter({ hasText: "Owned second credits session" }).click();
      await expect(page.locator(".side-row.is-active .side-session-name")).toHaveText("Owned second credits session");
      gate.resolve();
      await expect.poll(() => providerSyncStarted).toBe(true);
      await page.locator(".side-session").filter({ hasText: "Owned first credits session" }).click();
      await expect(page.locator(".side-row.is-active .side-session-name")).toHaveText("Owned first credits session");
    } finally {
      gate.resolve();
      providerGate.resolve();
    }
    await expect.poll(() => storedAccess(page)).toBe(newAccess);
    await expect(page.locator(".composer textarea")).toHaveValue(message);
    expect(await recordedRuns(product, otherId)).toEqual([]);
    expect(await recordedRuns(product, workspace.sessionId)).toEqual([]);
    expect(credits.runs).toEqual([]);
  });

  test("simultaneous credit sends in two Desktop tabs share a single real browser refresh lock", async ({ page, product, workspace, credits }) => {
    await setupAccount(page, product, credits);
    await useCredits(page, product, "First desktop tab", workspace.sessionId);
    const sibling = await openCreditsSibling(page, product, credits, workspace.id);
    const gate = Promise.withResolvers<void>();
    credits.holdRefresh = gate.promise;
    try {
      await Promise.all([page.clock.setSystemTime(afterExpiry), sibling.tab.clock.setSystemTime(afterExpiry)]);
      await Promise.all([send(page, "Run only in the first tab."), send(sibling.tab, "Run only in the second tab.")]);
      await expect.poll(() => credits.refreshes).toEqual([oldRefresh]);
      await expect.poll(() => page.evaluate(async () => (await navigator.locks.query()).pending
        ?.some(lock => lock.name === "sciencediscovery-account-session-refresh") ?? false)).toBe(true);
      expect(credits.runs).toEqual([]);
      gate.resolve();
      await expect.poll(() => storedAccess(page), { message: "the shared refresh persists the rotated credential" }).toBe(newAccess);
      await expect.poll(() => credits.runs.map(run => run.access),
        { message: "both tabs send through the gateway with the rotated credential" }).toEqual([newAccess, newAccess]);
      await expect.poll(() => recordedRuns(product, workspace.sessionId).then(runs => runs.map(run => run.status))).toEqual(["completed"]);
      await expect.poll(() => recordedRuns(product, sibling.id).then(runs => runs.map(run => run.status))).toEqual(["completed"]);
      expect(credits.refreshes).toEqual([oldRefresh]);
      expect(credits.runs).toEqual([{ access: newAccess, model: creditsModel }, { access: newAccess, model: creditsModel }]);
    } finally {
      gate.resolve();
      await sibling.tab.close();
    }
  });

  test("a stale Desktop tab reuses the rotated stored session on its later send without refreshing again", async ({ page, product, workspace, credits }) => {
    await setupAccount(page, product, credits);
    await useCredits(page, product, "First desktop tab", workspace.sessionId);
    const sibling = await openCreditsSibling(page, product, credits, workspace.id);
    try {
      await page.clock.setSystemTime(afterExpiry);
      await send(page, "This turn refreshes the account once.");
      await expect.poll(() => recordedRuns(product, workspace.sessionId).then(runs => runs.map(run => run.status))).toEqual(["completed"]);
      await expect.poll(() => storedAccess(sibling.tab)).toBe(newAccess);
      expect(credits.refreshes).toEqual([oldRefresh]);
      await sibling.tab.clock.setSystemTime(afterExpiry);
      await send(sibling.tab, "This stale tab uses only the stored successor.");
      await expect.poll(() => recordedRuns(product, sibling.id).then(runs => runs.map(run => run.status))).toEqual(["completed"]);
      expect(credits.refreshes).toEqual([oldRefresh]);
      expect(credits.runs.map(run => run.access)).toEqual([newAccess, newAccess]);
    } finally { await sibling.tab.close(); }
  });
});
