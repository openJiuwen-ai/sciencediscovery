/**
 * E2E-META
 * Purpose: Verify the two M10 auxiliary multi-view concurrency cases (at most one effective auto-continue paid turn per step and multi-view/run switching isolation) against the Desktop System ST product fixture.
 * Steps:
 *   1. Open one design in two browser pages of the same Session and assert the stored transcript and paid turns contain at most one automatic continuation for the step.
 *   2. Seed two Sessions with several historical runs, open them in two pages, switch Sessions/runs with delayed and replayed responses, and assert each view stays isolated and closing the panel stops updates.
 * Environment: Desktop Chromium with a loopback Control API and an isolated Store. JiuwenSwarm is attached when the system fixture starts; the installed Windows client has one main window, so these two-page views are the documented single-window limitation auxiliary.
 * Type: mocked
 * LLM: Deterministic local model responses when a test sends a turn.
 * WebSearch: None.
 * PaperSources: None.
 * MCP: None.
 * OtherExternal: Loopback evolve/stub endpoints only, owned by the test worker.
 * Credentials: Generated test credentials only.
 * CostSideEffects: Uses test-owned loopback services, app state and temporary files.
 */
// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
//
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

import { createHash, randomUUID } from "node:crypto";
import { createServer, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";

import { seedEvolveScenario } from "./evolve-history.fixture.js";
import { GUIDE_STORAGE_KEY, LOCALE_STORAGE_KEY, TOKEN_STORAGE_KEY } from "../src/state/storage.js";
import { expect, test as base, type Product } from "./system-fixture.js";

interface FakeEvolveSidecar {
  origin: string;
  token: string;
}

const test = base.extend<{}, { evolveSidecar: FakeEvolveSidecar }>({
  evolveSidecar: [async ({}, use) => {
    const token = `evolve-internal-${randomUUID()}`;
    const sendJson = (response: ServerResponse, status: number, body: unknown) => {
      response.writeHead(status, { "content-type": "application/json" });
      response.end(JSON.stringify(body));
    };
    const server = createServer(async (request, response) => {
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(Buffer.from(chunk));
      const path = new URL(request.url ?? "/", "http://127.0.0.1").pathname;
      if (request.method === "GET" && path === "/health") {
        sendJson(response, 200, { engine: "stub", running: false, sandbox_local: true, status: "healthy" });
        return;
      }
      if (request.method === "POST" && /^\/runs\/readiness-[^/]+\/stop$/.test(path)) {
        sendJson(response, 200, { stopped: false });
        return;
      }
      if (request.method === "POST" && /^\/runs\/[^/]+\/stop$/.test(path)) {
        sendJson(response, 200, { stopped: false });
        return;
      }
      sendJson(response, 404, { detail: "not found" });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as AddressInfo).port;
    try {
      await use({ origin: `http://127.0.0.1:${port}`, token });
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  }, { scope: "worker" }],
  productEnvironment: [async ({ evolveSidecar }, use) => {
    await use({
      SCIENCE_AGENT_EVOLVE_INTERNAL_TOKEN: evolveSidecar.token,
      SCIENCE_AGENT_EVOLVE_URL: evolveSidecar.origin,
    });
  }, { scope: "worker" }],
});

const tags = [
  "@category:st",
  "@status:reviewed",
  "@isolation:global",
  "@os:linux",
  "@arch:amd64",
  "@arch:arm64",
  "@model:mock",
  "@mocked",
];

test.use({ desktopLanguage: "zh-CN" });

async function newSessionInProject(product: Product, projectId: string, title: string): Promise<string> {
  const created = await product.api(`/api/projects/${projectId}/sessions`, {
    title,
  }, "POST", 201) as { id: string };
  return created.id;
}

async function openSecondTab(page: import("@playwright/test").Page, product: Product): Promise<import("@playwright/test").Page> {
  const tab = await page.context().newPage();
  await tab.addInitScript((entries) => {
    for (const [key, value] of entries) localStorage.setItem(key, value);
  }, [
    [TOKEN_STORAGE_KEY, product.token],
    [GUIDE_STORAGE_KEY, "1"],
    [LOCALE_STORAGE_KEY, "zh-CN"],
  ] as const);
  await tab.goto(product.desktop);
  await expect(tab.locator(".app-shell")).toBeVisible();
  return tab;
}

async function openSessionByTitle(page: import("@playwright/test").Page, title: string): Promise<void> {
  const row = page.locator(".side-session").filter({ hasText: title }).first();
  await expect(row).toBeVisible({ timeout: 30_000 });
  await row.click();
  await expect(page.locator(".side-row.is-active .side-session-name")).toHaveText(title, { timeout: 20_000 });
}

async function startAutoCardProvider() {
  const autoCard = [
    "评分卡仍需要补充。",
    "",
    "```evolve-checkpoint",
    "pace: auto",
    "step: 1",
    "total: 4",
    "title: 双页检查点",
    "---",
    "这一页记录第一步，等待客户端继续。",
    "```",
  ].join("\n");
  const calls: Array<{ lastUser: string }> = [];
  const server = createServer(async (request, response) => {
    const path = new URL(request.url ?? "/", "http://127.0.0.1").pathname;
    if (request.method === "GET" && path.endsWith("/models")) {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ data: [{ id: "m10-pair-model", object: "model" }], object: "list" }));
      return;
    }
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(Buffer.from(chunk));
    const raw = Buffer.concat(chunks).toString("utf8");
    const body = raw ? JSON.parse(raw) as { messages?: Array<{ content?: unknown; role?: string }>; stream?: boolean } : {};
    const messages = body.messages ?? [];
    const lastUser = [...messages].reverse().find((message) => message.role === "user");
    calls.push({ lastUser: typeof lastUser?.content === "string" ? lastUser.content : JSON.stringify(lastUser?.content ?? "") });
    // Leave a visible window during which both open pages can observe the turn.
    await new Promise((done) => setTimeout(done, 800));
    if (body.stream) {
      response.writeHead(200, { "cache-control": "no-cache", "content-type": "text/event-stream" });
      response.write(`data: ${JSON.stringify({ choices: [{ delta: { content: autoCard, role: "assistant" }, finish_reason: null, index: 0 }], created: 1, id: "m10-pair", model: "m10-pair-model", object: "chat.completion.chunk" })}\n\n`);
      response.write(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: "stop", index: 0 }], created: 1, id: "m10-pair", model: "m10-pair-model", object: "chat.completion.chunk", usage: { completion_tokens: 20, prompt_tokens: 10, total_tokens: 30 } })}\n\n`);
      response.end("data: [DONE]\n\n");
      return;
    }
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify({
      choices: [{ finish_reason: "stop", message: { content: autoCard, role: "assistant" } }],
      created: 1,
      id: "m10-pair",
      model: "m10-pair-model",
      object: "chat.completion",
      usage: { completion_tokens: 20, prompt_tokens: 10, total_tokens: 30 },
    }));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  return {
    calls,
    baseUrl: `http://127.0.0.1:${port}/v1`,
    async close() {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

function sourceSet(prefix: string) {
  const texts = [
    `def solve(x):\n    return x  # ${prefix}_ROOT\n`,
    `def solve(x):\n    return x + 1  # ${prefix}_A\n`,
    `def solve(x):\n    return x + 2  # ${prefix}_B\n`,
  ];
  return texts.map((source) => ({
    hash: `sha256:${createHash("sha256").update(source).digest("hex")}`,
    source,
    text: source,
  }));
}

test.describe("system-m10-evolve.spec", { tag: tags }, () => {
  test("E2E-M10-25 two open pages at the same auto-continue step store at most one effective paid turn", {
    annotation: [{ type: "case", description: "E2E-M10-25" }, { type: "boundary_fixture", description: "Single-window limitation auxiliary: two browser pages against the real loopback API and Store." }],
  }, async ({ page, product, workspace }) => {
    test.setTimeout(240_000);
    const provider = await startAutoCardProvider();
    const owned = await product.api("/api/projects", { name: `M10 25 pair ${randomUUID()}` }, "POST", 201) as {
      firstSession: { id: string };
      id?: string;
      project?: { id: string };
    };
    const projectId = owned.project?.id ?? owned.id!;
    const sessionId = workspace.sessionId;
    try {
      const model = await product.api("/api/models", {
        apiProtocol: "openai-chat-completions",
        apiToken: "pair-loopback-key",
        apiVariant: "openai",
        baseUrl: provider.baseUrl,
        model: "m10-pair-model",
        name: "M10 pair loopback",
      }, "POST", 201) as { id: string };
      await product.api(`/api/sessions/${sessionId}`, { title: "M10 双页自动续跑" }, "PATCH", 200);
      await product.api(`/api/sessions/${sessionId}`, { modelId: model.id }, "PATCH", 200);
      await product.api(`/api/sessions/${sessionId}`, { approvalMode: "always_allow" }, "PATCH", 200);
      await page.reload();
      await expect(page.locator(".app-shell")).toBeVisible();
      const tab = await openSecondTab(page, product);
      await openSessionByTitle(page, "M10 双页自动续跑");
      await openSessionByTitle(tab, "M10 双页自动续跑");

      const autoRequests: string[] = [];
      for (const target of [page, tab]) {
        target.on("request", (request) => {
          if (request.method() !== "POST" || !new URL(request.url()).pathname.endsWith("/messages")) return;
          const body = request.postData() ?? "";
          if (body.includes("继续步骤 1/4。")) autoRequests.push(`${target === page ? "page" : "tab"}:${body}`);
        });
      }

      await page.locator("#composer-textarea").fill("/evolve-design --no-confirm 双页自动续跑任务");
      await page.locator("#composer-textarea").press("Enter");
      const dialog = page.getByRole("dialog", { name: "新建程序演进实验" });
      await expect(dialog).toBeVisible();
      await dialog.getByRole("button", { name: "填入输入框" }).click();
      const alert = page.getByRole("alertdialog", { name: "允许无隔离运行候选代码？" });
      if (await alert.isVisible({ timeout: 3_000 }).catch(() => false)) {
        await alert.getByRole("button", { name: "仍然继续" }).click();
      }
      await expect(dialog).toBeHidden();
      await page.getByRole("button", { name: "发送", exact: true }).click();

      // Both clients observe the same transcript and the server settles one
      // automatic continuation for this design step.
      await expect.poll(async () => {
        const detail = await product.api(`/api/sessions/${sessionId}`) as {
          messages: Array<{ clientOrigin?: string; content: string; kind?: string; role: string }>;
        };
        return detail.messages.filter((message) => message.role === "user"
          && (message.content === "继续步骤 1/4。" || message.kind === "auto_continue_notice")).length;
      }, { timeout: 90_000, message: "the one automatic continuation is stored" }).toBe(1);
      await expect.poll(async () => {
        const runs = await product.api(`/api/sessions/${sessionId}/runs`) as Array<{ status: string }>;
        return runs.length >= 2 && runs.every((run) => ["completed", "failed", "cancelled", "interrupted"].includes(run.status));
      }, { timeout: 120_000, message: "the design and its continuation settle" }).toBe(true);
      await page.waitForTimeout(2_000);
      const detail = await product.api(`/api/sessions/${sessionId}`) as {
        messages: Array<{ clientOrigin?: string; content: string; kind?: string; role: string }>;
      };
      const autoMessages = detail.messages.filter((message) => message.role === "user"
        && (message.content === "继续步骤 1/4。" || message.kind === "auto_continue_notice"));
      expect(autoMessages, "at most one automatic continuation is stored for step 1").toHaveLength(1);
      const runs = await product.api(`/api/sessions/${sessionId}/runs`) as Array<{ status: string }>;
      expect(runs.length, "one design turn and one continuation turn are paid, no third").toBeLessThanOrEqual(2);
      const continuationProviderCalls = provider.calls.filter((call) => call.lastUser.includes("继续步骤 1/4。"));
      expect(continuationProviderCalls.length, "the model is paid for the continuation at most once").toBeLessThanOrEqual(1);
      expect(autoRequests.length, "the page-side request burst is also deduplicated by the result").toBeLessThanOrEqual(1);

      // Both pages show the same persisted transcript without duplicating the
      // card or the auto-continuation row.
      await tab.reload();
      await expect(tab.locator(".app-shell")).toBeVisible();
      await openSessionByTitle(tab, "M10 双页自动续跑");
      await expect(page.locator(".evolve-checkpoint").last()).toContainText("双页检查点");
      await expect(tab.locator(".evolve-checkpoint").last()).toContainText("双页检查点");
      // The stop badge is live client state, not part of the stored transcript:
      // the page that observed the refusal carries it, while a reloaded tab
      // reads the same persisted cards and continuation row without it.
      await expect(page.locator(".evolve-checkpoint-stopped")).toHaveText("已停止自动续跑");
      await expect(page.locator(".evolve-checkpoint-stopped")).toHaveCount(1);
      await expect(tab.locator(".evolve-checkpoint")).toHaveCount(2);
    } finally {
      await provider.close();
      await product.api(`/api/projects/${projectId}`, { confirmationId: projectId }, "DELETE").catch(() => undefined);
    }
  });

  test("E2E-M10-36 two pages isolate multi-view session/run switches, delayed responses and panel cleanup", {
    annotation: [{ type: "case", description: "E2E-M10-36" }, { type: "boundary_fixture", description: "Single-window limitation auxiliary: two browser pages against the real loopback API, Store and seeded EvolutionStore." }],
  }, async ({ page, product, workspace }) => {
    test.setTimeout(240_000);
    const sessionA = workspace.sessionId;
    const projectId = workspace.id;
    await product.api(`/api/sessions/${sessionA}`, { title: "M10 双页会话 A" }, "PATCH", 200);
    const sessionB = await newSessionInProject(product, projectId, "M10 双页会话 B");
    const sessionC = await newSessionInProject(product, projectId, "M10 双页会话 C");

    const seedRun = async (
      sessionId: string,
      id: string,
      statement: string,
      scores: number[],
      prefix: string,
      sessionMessages?: Array<{ content: string; role: "assistant" | "user" }>,
    ) => {
      const sources = sourceSet(prefix);
      const events: unknown[] = [
        { algorithm: "puct", scorecardHash: "sha256:seed", type: "search_started" },
        { baselineScore: 0.2, codeHash: sources[0]!.hash, nodeIndex: 0, type: "seeded" },
      ];
      scores.forEach((score, index) => {
        events.push(
          {
            changeSummary: `${prefix} node ${index + 1}`,
            codeHash: sources[index + 1]!.hash,
            depth: 1,
            nodeIndex: index + 1,
            parentIndex: 0,
            score,
            valid: true,
            type: "expanded",
          },
          { gateScore: score, nodeIndex: index + 1, rolloutScore: score, type: "evaluated" },
          { accepted: true, nodeIndex: index + 1, type: "merged" },
        );
      });
      events.push(
        { cents: 5, tokens: 500, type: "cost" },
        { bestNodeIndex: scores.length, candidates: scores.length + 1, status: "succeeded", type: "search_finished" },
      );
      return await seedEvolveScenario(product, sessionId, projectId, {
        events,
        finish: { status: "succeeded" },
        goal: { algorithm: "puct", modelId: product.model.id, statement },
        id,
        modelId: product.model.id,
        patch: { bestNodeIndex: scores.length, candidates: scores.length + 1, tokens: 500 },
        ...(sessionMessages === undefined ? {} : { sessionMessages }),
        sources: sources.map((entry) => ({ hash: entry.hash, source: entry.source })),
      });
    };
    const a1 = await seedRun(sessionA, "m10-36-a1", "双页实验 A1", [0.5, 0.6], "A1");
    const a2 = await seedRun(sessionA, "m10-36-a2", "双页实验 A2", [0.7], "A2");
    await seedRun(sessionB, "m10-36-b1", "双页实验 B1", [0.8], "B1", [
      { content: "发起双页实验 B。", role: "user" },
      { content: "双页实验 B 已完成。", role: "assistant" },
    ]);
    await seedRun(sessionC, "m10-36-c1", "双页实验 C1", [0.9], "C1", [
      { content: "发起双页实验 C。", role: "user" },
      { content: "双页实验 C 已完成。", role: "assistant" },
    ]);

    await page.reload();
    await expect(page.locator(".app-shell")).toBeVisible();
    const tab = await openSecondTab(page, product);

    // Open session B in both pages first, then arm a delayed list response on
    // session A in the first page and switch to A, switch away to B, and only
    // then release the stale A response.
    await openSessionByTitle(page, "M10 双页会话 B");
    await openSessionByTitle(tab, "M10 双页会话 C");
    let releaseStaleA: (() => void) | undefined;
    const staleGate = new Promise<void>((resolve) => { releaseStaleA = resolve; });
    let heldStaleRequests = 0;
    const staleARoute = (url: URL) => url.pathname === "/api/evolve/runs"
      && url.searchParams.get("sessionId") === sessionA;
    await page.route(staleARoute, async (route) => {
      heldStaleRequests += 1;
      const actual = await route.fetch();
      await staleGate;
      await route.fulfill({ response: actual });
    });
    await openSessionByTitle(page, "M10 双页会话 A");
    await expect.poll(() => heldStaleRequests).toBeGreaterThanOrEqual(1);
    await openSessionByTitle(page, "M10 双页会话 B");
    await page.locator(".evolve-run-card").filter({ hasText: "双页实验 B1" }).locator(".evolve-run-open").click();
    await expect(page.locator("#evolve-panel-title")).toHaveText("双页实验 B1");
    await expect(page.locator(".evolve-node-row")).toHaveCount(2);
    releaseStaleA?.();
    await page.waitForTimeout(800);
    await expect(page.locator("#evolve-panel-title")).toHaveText("双页实验 B1");
    await expect(page.locator(".evolve-node-row")).toHaveCount(2);
    await expect(page.locator(".evolve-overview-value").first()).toContainText("0.8000");
    await page.unroute(staleARoute);

    // Run switching inside session A: a held A1 events response released after
    // A2 is opened must not overwrite A2.
    let releaseA1: (() => void) | undefined;
    const a1Gate = new Promise<void>((resolve) => { releaseA1 = resolve; });
    let heldA1 = 0;
    await page.route(`**/api/evolve/runs/${a1.runId}/events?*`, async (route) => {
      heldA1 += 1;
      const actual = await route.fetch();
      await a1Gate;
      await route.fulfill({ response: actual });
    });
    await openSessionByTitle(page, "M10 双页会话 A");
    const cardA1 = page.locator(".evolve-run-card").filter({ hasText: "双页实验 A1" });
    const cardA2 = page.locator(".evolve-run-card").filter({ hasText: "双页实验 A2" });
    await expect(cardA1).toBeVisible();
    await cardA1.locator(".evolve-run-open").click();
    await expect.poll(() => heldA1).toBeGreaterThanOrEqual(1);
    await cardA2.locator(".evolve-run-open").click();
    await expect(page.locator("#evolve-panel-title")).toHaveText("双页实验 A2");
    await expect(page.locator(".evolve-node-row")).toHaveCount(2);
    releaseA1?.();
    await page.waitForTimeout(800);
    await expect(page.locator("#evolve-panel-title")).toHaveText("双页实验 A2");
    await expect(page.locator(".evolve-node-row")).toHaveCount(2);
    await expect(page.locator(".evolve-overview-value").first()).toContainText("0.7000");
    await page.unroute(`**/api/evolve/runs/${a1.runId}/events?*`);

    // Replay duplicated and reordered records for A2: the panel keeps one copy
    // of every node and the terminal succeeded status.
    const a2Events = await product.api(`/api/evolve/runs/${a2.runId}/events`) as Array<{ event: unknown; sequence: number }>;
    expect(a2Events.length).toBeGreaterThanOrEqual(4);
    const replay = [a2Events[2]!, a2Events[1]!, a2Events[1]!, ...a2Events];
    const sse = replay.map((record) => `id: ${record.sequence}\ndata: ${JSON.stringify({ createdAt: new Date().toISOString(), event: record.event, sequence: record.sequence })}\n\n`).join("");
    await page.route(`**/api/evolve/runs/${a2.runId}/events?*`, async (route) => {
      await route.fulfill({ body: sse, contentType: "text/event-stream", status: 200 });
    });
    await page.reload();
    await expect(page.locator(".app-shell")).toBeVisible();
    await openSessionByTitle(page, "M10 双页会话 A");
    await page.locator(".evolve-run-card").filter({ hasText: "双页实验 A2" }).locator(".evolve-run-open").click();
    await expect(page.locator("#evolve-panel-title")).toHaveText("双页实验 A2");
    await expect(page.locator(".evolve-node-row")).toHaveCount(2);
    await expect(page.locator(".evolve-overview-value").first()).toContainText("0.7000");
    await expect(page.locator(".evolve-node-row .evolve-node-best")).toHaveCount(1);
    await page.unroute(`**/api/evolve/runs/${a2.runId}/events?*`);

    // The second page stayed on its own session and run throughout.
    await expect(tab.locator(".side-row.is-active .side-session-name")).toHaveText("M10 双页会话 C");
    await tab.locator(".evolve-run-card").filter({ hasText: "双页实验 C1" }).locator(".evolve-run-open").click();
    await expect(tab.locator("#evolve-panel-title")).toHaveText("双页实验 C1");
    await expect(tab.locator(".evolve-node-row")).toHaveCount(2);
    await expect(tab.locator(".evolve-overview-value").first()).toContainText("0.9000");

    // Closing the panel stops its event subscription: no further events request
    // for the closed run arrives after the close.
    let closedEventsReads = 0;
    page.on("request", (request) => {
      const path = new URL(request.url()).pathname;
      if (path === `/api/evolve/runs/${a2.runId}/events`) closedEventsReads += 1;
    });
    await page.getByRole("button", { name: "收起面板", exact: true }).click();
    const readsAtClose = closedEventsReads;
    await page.waitForTimeout(2_500);
    expect(closedEventsReads, "closing the panel disposes its event stream").toBe(readsAtClose);
    const sessionRuns = await product.api(`/api/evolve/runs?sessionId=${sessionA}`) as Array<{ id: string; status: string }>;
    expect(sessionRuns.map((run) => run.id).sort()).toEqual([a1.runId, a2.runId].sort());
    expect(sessionRuns.every((run) => run.status === "succeeded")).toBe(true);
  });
});
