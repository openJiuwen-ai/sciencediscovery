// Copyright (C) 2026 Huawei Technologies Co., Ltd.
// SPDX-License-Identifier: Apache-2.0

/**
 * E2E-META
 * Purpose: Verify swarm readiness through the Electron shell.
 * Steps:
 *   1. Verify that Windows Electron gates sending through repeated adapter 503 responses and unlocks on the real Swarm verdict.
 *   2. Also verify that an unanswered catalog warmup does not delay Windows Electron from completing its first Swarm task.
 * Environment: Native Windows Electron and an isolated local product stack. JiuwenSwarm is attached when the system fixture starts.
 * Type: mocked
 * LLM: Deterministic local model responses when a test sends a turn.
 * WebSearch: None.
 * PaperSources: None.
 * MCP: None.
 * OtherExternal: No external service calls required.
 * Credentials: Generated test credentials only.
 * CostSideEffects: Uses test-owned loopback services, app state and temporary files.
 */

import { boundPort } from "../../../test/helpers/st-assertions.js";
import { createServer, request } from "node:http";
import type { Page } from "@playwright/test";
import type { SessionDetail, SessionRun } from "@sciencediscovery/schema";
import { verifySwarmRuntime } from "../../../test/api/swarm-runtime.fixture.js";
import { expect, test as base } from "./native-fixture.js";
import type { Product } from "./system-fixture.js";

type ProbeReply = "unavailable" | "malformed" | "offline" | "adapter";
type Warmup = { method?: string; hasControlToken: boolean; status?: number };
type ReadinessRelay = {
  mode: ProbeReply;
  url: string;
  probes: Array<{ mode: ProbeReply; status?: number; hasControlToken: boolean }>;
  warmupMode: "forward" | "unavailable" | "hold";
  warmups: Warmup[];
  releaseWarmup?: () => void;
};

const test = base.extend<{ readinessRelay: ReadinessRelay }>({
  productEnvironment: [async ({ browserName: _browserName }, use) => { await use({ SCIENCE_AGENT_EXECUTOR: "jiuwenswarm" }); }, { scope: "worker" }],
  readinessRelay: async ({ product }, use) => {
    const adapter = process.env.SCIENCE_AGENT_ADAPTER_URL;
    if (!adapter) throw new Error("Expected the real JiuwenSwarm Adapter URL");
    const probes: ReadinessRelay["probes"] = [];
    const relay: ReadinessRelay = { mode: "unavailable", url: "", probes, warmupMode: "forward", warmups: [] };
    const server = createServer((incoming, outgoing) => {
      const url = new URL(incoming.url ?? "/", product.desktop);
      const readiness = url.pathname === "/agent/info";
      const probe = { mode: relay.mode, hasControlToken: incoming.headers.authorization === `Bearer ${product.token}`, status: undefined as number | undefined };
      let warmup: Warmup | undefined;
      if (url.pathname === "/api/mcp/sources/reload") {
        const entry: Warmup = { method: incoming.method, hasControlToken: probe.hasControlToken };
        relay.warmups.push(entry);
        warmup = entry;
        if (relay.warmupMode === "unavailable") {
          entry.status = 503;
          outgoing.writeHead(503).end();
          return;
        }
        if (relay.warmupMode === "hold") {
          relay.releaseWarmup = () => {
            entry.status = 503;
            outgoing.writeHead(503).end();
          };
          return;
        }
      }
      if (readiness) {
        probes.push(probe);
        if (relay.mode !== "adapter") {
          probe.status = relay.mode === "unavailable" ? 503 : 200;
          const body = relay.mode === "malformed" ? "{" : '{"jiuwenswarm":{"reachable":false}}';
          outgoing.writeHead(probe.status, { "content-type": "application/json" }).end(body);
          return;
        }
      }
      const target = new URL(url.pathname + url.search, readiness ? adapter : product.desktop);
      const headers = { ...incoming.headers, host: target.host };
      if (readiness) {
        const token = process.env.SCIENCE_AGENT_ADAPTER_TOKEN;
        if (token) headers.authorization = `Bearer ${token}`;
        else delete headers.authorization;
      }
      const upstream = request(target, { method: incoming.method, headers }, result => {
        if (readiness) probe.status = result.statusCode;
        if (warmup) warmup.status = result.statusCode;
        outgoing.writeHead(result.statusCode ?? 502, result.headers);
        result.pipe(outgoing);
      });
      upstream.on("error", () => {
        if (readiness) probe.status = 502;
        if (!outgoing.headersSent) outgoing.writeHead(502);
        outgoing.end();
      });
      outgoing.on("close", () => upstream.destroy());
      incoming.pipe(upstream);
    });
    await new Promise<void>(done => server.listen(0, "127.0.0.1", done));
    relay.url = `http://127.0.0.1:${boundPort(server)}`;
    try {
      await use(relay);
    } finally {
      server.closeAllConnections();
      await new Promise<void>(done => server.close(() => done()));
    }
  },
  nativeEnvironment: async ({ readinessRelay }, use) => { await use({ SD_SHELL_UI_URL: readinessRelay.url }); },
});
test.beforeAll(verifySwarmRuntime);

const tag = ["@category:st", "@status:external", "@isolation:global", "@os:windows", "@arch:amd64", "@model:mock", "@mocked"];
const composer = (page: Page) => page.locator("#composer-textarea");
const banner = (page: Page) => page.locator(".jw-banner");
const send = (page: Page) => page.getByRole("button", { name: "Send", exact: true });
// The sidebar marks the open session's row, whichever view the main area shows: a session without messages opens on the welcome view, which has no task header.
const openSessionRow = (page: Page, title: string) => page.locator(".side-row.side-sub.is-active .side-session").filter({ hasText: title });

async function openSession(page: Page, product: Product, name: string) {
  const created = await product.api("/api/projects", { name });
  const id = created.firstSession.id as string;
  await product.api(`/api/sessions/${id}`, { title: name, modelId: product.model.id, enabledSkillIds: [], skillSelectionMode: "selected" }, "PATCH");
  // Set before every load, not once from inside the page: the shell can navigate while a direct evaluate runs.
  await page.addInitScript(() => {
    localStorage.setItem("sciencediscovery-desktop:locale", "en");
    localStorage.setItem("sciencediscovery-desktop:guide", "1");
  });
  await page.reload();
  await page.locator(".side-session-name").filter({ hasText: name }).click();
  await expect(openSessionRow(page, name)).toBeVisible();
  return id;
}

async function sendOwned(page: Page, product: Product, id: string, prompt: string) {
  await expect(banner(page)).toHaveCount(0);
  await expect(composer(page)).toBeEditable();
  await composer(page).fill(prompt);
  await send(page).click();
  await expect.poll(async () => (await product.api(`/api/sessions/${id}/runs`) as SessionRun[]).find(row => row.prompt === prompt)?.status,
    { timeout: 45_000 }).toBe("completed");
  const detail = await product.api(`/api/sessions/${id}`) as SessionDetail;
  expect(detail.messages.filter(row => row.role === "user" && row.content === prompt)).toHaveLength(1);
  expect(detail.messages.at(-1)?.content).toBe("Owned partial answer. Owned final answer.");
  test.info().annotations.push({ type: "sdk_prompt", description: prompt });
}

test("Windows Electron gates sending through repeated adapter 503 responses and unlocks on the real Swarm verdict", { tag }, async ({ native, product, readinessRelay }) => {
  const page = await native.app.firstWindow();
  const id = await openSession(page, product, "Wait for the actual Swarm runtime");
  await expect.poll(() => readinessRelay.probes.filter(row => row.status === 503).length).toBeGreaterThan(1);
  expect(readinessRelay.probes.every(row => row.hasControlToken)).toBe(true);
  await expect(banner(page)).toHaveText(/Agent cluster starting/u);
  await expect(composer(page)).toBeDisabled();
  await expect(send(page)).toBeDisabled();
  expect(await product.api(`/api/sessions/${id}/runs`)).toEqual([]);
  readinessRelay.mode = "adapter";
  await sendOwned(page, product, id, "Record the reading after the actual runtime becomes reachable.");
  expect(readinessRelay.probes.filter(row => row.mode === "adapter" && row.status === 200)).toHaveLength(1);
});

test("Windows Electron keeps a reloaded renderer gated through invalid adapter JSON and a valid unreachable receipt", { tag }, async ({ native, product, readinessRelay }) => {
  readinessRelay.mode = "malformed";
  const page = await native.app.firstWindow();
  const id = await openSession(page, product, "Renderer reload while Swarm starts");
  await expect.poll(() => readinessRelay.probes.some(row => row.mode === "malformed" && row.status === 200)).toBe(true);
  await expect(composer(page)).toBeDisabled();
  readinessRelay.mode = "offline";
  await page.reload();
  await expect(openSessionRow(page, "Renderer reload while Swarm starts")).toBeVisible();
  await expect.poll(() => readinessRelay.probes.some(row => row.mode === "offline" && row.status === 200)).toBe(true);
  await expect(banner(page)).toBeVisible();
  await expect(composer(page)).toBeDisabled();
  readinessRelay.mode = "adapter";
  await sendOwned(page, product, id, "Record the signal in the reloaded renderer after readiness.");
});

test("the Windows preload returns the last real Swarm verdict after a renderer reload without proxying another readiness poll", { tag }, async ({ native, product, readinessRelay }) => {
  const page = await native.app.firstWindow();
  const id = await openSession(page, product, "Retained Electron readiness verdict");
  readinessRelay.mode = "adapter";
  await sendOwned(page, product, id, "Complete the first turn after the readiness poll.");
  const attempts = readinessRelay.probes.length;
  await page.reload();
  await expect(openSessionRow(page, "Retained Electron readiness verdict")).toBeVisible();
  const latest = await page.evaluate(() => (window as unknown as { sdShell: { getJiuwenState: () => Promise<{ ready: boolean }> } }).sdShell.getJiuwenState());
  expect(latest).toEqual({ ready: true });
  await sendOwned(page, product, id, "Complete a second turn from the retained preload verdict.");
  expect(readinessRelay.probes).toHaveLength(attempts);
});

test("Windows Electron reloads the live tool catalog once after Swarm readiness and before the first Desktop task", { tag }, async ({ native, product, readinessRelay }) => {
  const page = await native.app.firstWindow();
  const id = await openSession(page, product, "First task after catalog warmup");
  await expect.poll(() => readinessRelay.probes.length).toBeGreaterThan(0);
  expect(readinessRelay.warmups).toEqual([]);
  readinessRelay.mode = "adapter";
  await expect.poll(() => readinessRelay.warmups).toEqual([{ method: "POST", hasControlToken: true, status: 200 }]);
  expect(await product.api(`/api/sessions/${id}/runs`)).toEqual([]);
  await sendOwned(page, product, id, "Record the observation after the catalog has been refreshed.");
  expect(readinessRelay.warmups).toHaveLength(1);
});

test("a catalog warmup HTTP failure leaves the first Windows Electron Swarm task usable", { tag }, async ({ native, product, readinessRelay }) => {
  const page = await native.app.firstWindow();
  const id = await openSession(page, product, "First task after rejected warmup");
  readinessRelay.warmupMode = "unavailable";
  readinessRelay.mode = "adapter";
  await expect.poll(() => readinessRelay.warmups).toEqual([{ method: "POST", hasControlToken: true, status: 503 }]);
  await sendOwned(page, product, id, "Continue with the first observation after a failed background request.");
  expect(readinessRelay.warmups).toHaveLength(1);
});

test("an unanswered catalog warmup does not delay Windows Electron from completing its first Swarm task", { tag }, async ({ native, product, readinessRelay }) => {
  const page = await native.app.firstWindow();
  const id = await openSession(page, product, "First task during pending warmup");
  readinessRelay.warmupMode = "hold";
  readinessRelay.mode = "adapter";
  await expect.poll(() => readinessRelay.warmups).toEqual([{ method: "POST", hasControlToken: true, status: undefined }]);
  try {
    await sendOwned(page, product, id, "Save the first observation while the catalog request is still pending.");
    expect(readinessRelay.warmups[0]?.status).toBeUndefined();
  } finally {
    readinessRelay.releaseWarmup?.();
  }
});
