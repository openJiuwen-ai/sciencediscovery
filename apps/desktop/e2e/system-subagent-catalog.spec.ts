/**
 * E2E-META
 * Purpose: Verify subagent catalog through the Desktop product flow.
 * Steps:
 *   1. Verify that real child stream retries the same cursor, merges repeated tool steps and discards a late read after switching sessions.
 * Environment: Desktop Chromium with a loopback Control API and an isolated Store. The local Runner requires Linux and Bubblewrap. JiuwenSwarm is attached when the system fixture starts.
 * Type: mocked
 * LLM: Deterministic local model responses when a test sends a turn.
 * WebSearch: None.
 * PaperSources: None.
 * MCP: None.
 * OtherExternal: No external service calls required.
 * Credentials: Generated test credentials only.
 * CostSideEffects: Uses test-owned loopback services, app state and temporary files.
 */

import { writeFile } from "node:fs/promises";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { Page } from "@playwright/test";
import type { Subagent, SessionRunEvent } from "@sciencediscovery/schema";
import { test, expect, type Product } from "./system-fixture.js";

test.use({ productEnvironment: { ROUND2_REAL_RUNNER: "1" } });

const nativeVisibilityTest = test.extend({
  page: async ({ playwright }, use) => {
    const child = spawn("xvfb-run", ["-a", process.execPath, fileURLToPath(new URL("./visible-browser.fixture.mjs", import.meta.url)), playwright.chromium.executablePath()], { stdio: ["pipe", "pipe", "pipe"] });
    const exited = once(child, "exit");
    let logs = "";
    child.stderr.on("data", bytes => { logs = (logs + bytes).slice(-8000); });
    const endpoint = await new Promise<string>((done, reject) => {
      const timer = setTimeout(() => reject(new Error(`Owned native visibility browser unavailable (requires Xvfb, xauth, openbox): ${logs}`)), 20_000);
      child.stdout.on("data", bytes => { const found = /OWNED_VISIBLE_BROWSER (ws:\/\/\S+)/u.exec(String(bytes))?.[1]; if (found) { clearTimeout(timer); done(found); } });
      child.once("error", error => { clearTimeout(timer); reject(error); });
      child.once("exit", code => { clearTimeout(timer); reject(new Error(`Owned visibility browser exited ${code}: ${logs}`)); });
    });
    const browser = await playwright.chromium.connectOverCDP(endpoint, { noDefaults: true });
    const context = browser.contexts()[0]!;
    const page = context.pages()[0] ?? await context.newPage();
    await page.setViewportSize({ width: 1440, height: 1000 });
    try { await use(page); }
    finally { child.stdin.end("close owned native browser\n"); await exited; await browser.close().catch(() => {}); }
  },
});

async function selectSession(page: Page, title: string) {
  if (await page.getByRole("button", { name: "Show sidebar", exact: true }).isVisible()) await page.getByRole("button", { name: "Show sidebar", exact: true }).click();
  await page.locator(".side-session").filter({ hasText: title }).click();
  await expect(page.locator(".side-row.is-active .side-session-name")).toHaveText(title);
}

async function openChild(page: Page, description: string) {
  const fold = page.locator(".run-fold");
  if (await fold.getAttribute("open") === null) await fold.locator(":scope > summary").click();
  await page.locator(".subagent-line").filter({ hasText: description }).click();
  await expect(page.locator(".subagent-detail")).toBeVisible();
  const execution = page.locator(".subagent-execution");
  if (await execution.getAttribute("open") === null) await execution.locator(":scope > summary").click();
}

async function startChild(product: Product, page: Page, workspace: { id: string; sessionId: string }, label: string, tools = false) {
  const source = `Owned child ${label}`, other = `Independent child view ${label}`, description = `owned background ${label}`;
  await product.api(`/api/sessions/${workspace.sessionId}`, { title: source }, "PATCH");
  await product.api(`/api/sessions/${workspace.sessionId}`, { approvalMode: "always_allow" }, "PATCH");
  const otherSession = await product.api(`/api/projects/${workspace.id}/sessions`, { title: other });
  await page.reload(); await selectSession(page, source);
  product.protocol.hold = true;
  product.protocol.toolCalls.push({ name: "task", arguments: { description, prompt: `Perform the owned ${label} task and return the final answer.`,
    brief: { goal: `Owned ${label} task`, constraints: ["Use only the owned local workspace"], collaborationRules: ["Keep work in the owned local workspace"], outputRequirements: ["Return the owned final answer"], version: 1 }, max_turns: 8, timeout_seconds: 150 } });
  if (tools) product.protocol.toolCalls.push(
    { name: "run_shell", arguments: { command: "printf 'owned-step-one-start'; while ! test -f release-child-step; do sleep 0.1; done; printf 'owned-step-one-end'", wait_ms: 30000 } },
    { name: "run_shell", arguments: { command: "printf 'owned-step-two-completed'" } },
  );
  await page.locator(".composer textarea").fill(`Delegate the owned ${label} task.`);
  await page.getByRole("button", { name: "Send", exact: true }).click();
  let child: Subagent | undefined;
  await expect.poll(async () => {
    child = (await product.api(`/api/sessions/${workspace.sessionId}/subagents`) as Subagent[]).find(value => value.input.description === description);
    return child?.status;
  }, { timeout: 30_000 }).toBe("running").catch(async error => {
    product.protocol.release();
    await product.api(`/api/sessions/${workspace.sessionId}/runs/current/cancel`, {}, "POST");
    await expect.poll(async () => (await product.api(`/api/sessions/${workspace.sessionId}/runs`)).at(-1)?.status).not.toBe("running");
    throw error;
  });
  const read = () => product.api(`/api/sessions/${workspace.sessionId}/subagents/${child!.id}`) as Promise<Subagent>;
  const releaseCommand = async () => {
    if (!tools) return;
    const current = await read(), workspaceId = current.handoff?.workspaceId;
    expect(workspaceId).toBeTruthy(); expect(workspaceId).toMatch(/^[a-zA-Z0-9_-]+$/);
    // Handoff privateWorkspacePath is a logical audit path. The independent
    // production child Workspace is physically keyed by its persisted identity.
    const directory = resolve(product.data, "projects", workspace.id, "sessions", workspace.sessionId, "agent-workspaces", workspaceId!);
    await writeFile(resolve(directory, "release-child-step"), "release only the owned process barrier");
  };
  const settle = async () => {
    await releaseCommand(); product.protocol.release();
    await expect.poll(async () => (await read()).status).toBe("completed");
    await expect.poll(async () => (await product.api(`/api/sessions/${workspace.sessionId}/runs`)).at(-1)?.status).toBe("completed");
  };
  return { source, other, otherId: otherSession.id as string, description, child: child!, read, releaseCommand, settle };
}

test.describe("Round2 Desktop actual background task record transport", { tag: ["@category:st", "@status:reviewed", "@isolation:global", "@os:linux", "@arch:amd64", "@arch:arm64", "@model:mock", "@mocked"] }, () => {
  nativeVisibilityTest("R2-APPC-095 real child catalog becomes stale on wire failures, pauses while hidden and refreshes without overlap or cross-session writes", { annotation: [{ type: "case", description: "R2-APPC-095" }, { type: "boundary_fixture", description: "Actual Native child/API/Runner; raw headed Chromium on isolated Xvfb/openbox, public CDP noDefaults attachment and native minimize/restore. Browser visibility sensor and production five-second timer unchanged. Local model protocol; only transparent catalog abort/delay." }] }, async ({ product, page, workspace }) => {
    const f = await startChild(product, page, workspace, "catalog");
    const endpoint = `**/api/sessions/${workspace.sessionId}/subagents/${f.child.id}`;
    let reads = 0, active = 0, maximum = 0, releaseRead: (() => void) | undefined, held = false;
    const visibility: Array<{ state: string; reads: number }> = [];
    let mode: "fail" | "hold" | "pass" = "fail";
    await page.route(endpoint, async route => {
      reads++; active++; maximum = Math.max(maximum, active);
      try {
        if (mode === "fail") return await route.abort("failed");
        if (mode === "hold") { held = true; await new Promise<void>(done => { releaseRead = done; }); }
        await route.continue().catch(() => {});
      } finally { active--; }
    });
    try {
      await openChild(page, f.description);
      await expect(page.locator(".subagent-stale")).toBeVisible({ timeout: 20_000 });
      expect(reads).toBe(3); await expect(page.locator(".subagent-status.is-running")).toBeVisible();
      expect((await f.read()).status).toBe("running");
      const cdp = await page.context().newCDPSession(page), { windowId } = await cdp.send("Browser.getWindowForTarget");
      await cdp.send("Browser.setWindowBounds", { windowId, bounds: { windowState: "minimized" } });
      try {
        await expect.poll(() => page.evaluate(() => document.visibilityState)).toBe("hidden");
        visibility.push({ state: await page.evaluate(() => document.visibilityState), reads });
        const beforeHidden = reads; await new Promise(done => setTimeout(done, 6_000)); expect(reads).toBe(beforeHidden);
        mode = "hold"; await cdp.send("Browser.setWindowBounds", { windowId, bounds: { windowState: "normal" } }); await page.bringToFront();
        await expect.poll(() => page.evaluate(() => document.visibilityState)).toBe("visible");
        visibility.push({ state: await page.evaluate(() => document.visibilityState), reads });
        await expect.poll(() => held, { timeout: 2_000 }).toBe(true);
        expect(reads).toBe(beforeHidden + 1);
        await new Promise(done => setTimeout(done, 6_000)); expect(reads).toBe(beforeHidden + 1); expect(maximum).toBe(1);
        mode = "pass"; releaseRead!();
        await expect(page.locator(".subagent-stale")).toHaveCount(0);
      } finally { await cdp.send("Browser.setWindowBounds", { windowId, bounds: { windowState: "normal" } }); }
      held = false; mode = "hold";
      await expect.poll(() => held, { timeout: 7_000 }).toBe(true);
      await selectSession(page, f.other);
      const beforeLeaving = reads; releaseRead!(); mode = "pass";
      await expect(page.locator(".subagent-detail")).toHaveCount(0);
      await new Promise(done => setTimeout(done, 6_000)); expect(reads).toBe(beforeLeaving);
      await expect(page.locator(".side-row.is-active .side-session-name")).toHaveText(f.other);
      await expect(page.locator(".subagent-stale")).toHaveCount(0);
      expect((await product.api(`/api/sessions/${f.otherId}`)).messages).toHaveLength(0);
      expect((await f.read()).status).toBe("running");
    } finally {
      await test.info().attach("actual-native-visibility-and-catalog", { body: Buffer.from(JSON.stringify({ visibility, reads, maximumConcurrentReads: maximum }, null, 2)), contentType: "application/json" });
      releaseRead?.(); await page.unroute(endpoint); await f.settle();
    }
  });

  test("R2-APPC-096 real child stream retries the same cursor, merges repeated tool steps and discards a late read after switching sessions", { annotation: [{ type: "case", description: "R2-APPC-096" }, { type: "boundary_fixture", description: "Actual UI-delegated Native child and two production bubblewrap Runner shell executions. Real persisted child stream pages/sequence cursors, transparent abort and delayed original requests only; local model protocol. No product API fulfillment or fabricated Store steps." }] }, async ({ product, page, workspace }) => {
    const f = await startChild(product, page, workspace, "cursor", true);
    const stream = `/api/sessions/${workspace.sessionId}/runs/${f.child.parentTurnId}/streams/subagent-${f.child.id}/events`;
    const endpoint = `**${stream}*`, requests: number[] = [], pages: SessionRunEvent[][] = [];
    const releases: Array<() => void> = []; let held = 0;
    await page.route(`**/api/sessions/${workspace.sessionId}/subagents/${f.child.id}`, route => route.abort("failed"));
    // Switching away drops the original POST live stream. Reopening rebuilds
    // the parent from its slim durable milestones; child steps live in their
    // own persisted stream. Catalog reads are failed to isolate that stream.
    await page.route(endpoint, async route => {
      requests.push(Number(new URL(route.request().url()).searchParams.get("after")));
      if (requests.length === 2) return await route.abort("failed");
      if (requests.length >= 3) { held++; await new Promise<void>(done => releases.push(done)); }
      await route.continue().catch(() => {});
    });
    page.on("response", async response => { if (response.url().includes(stream) && response.ok()) pages.push(await response.json() as SessionRunEvent[]); });
    try {
      await expect.poll(async () => (await f.read()).steps.filter(step => step.kind === "tool" && step.status === "running").length).toBe(1);
      await selectSession(page, f.other); await selectSession(page, f.source); await openChild(page, f.description);
      await expect(page.locator(".subagent-step.is-tool.is-running")).toHaveCount(1);
      await expect.poll(() => requests.length).toBeGreaterThanOrEqual(3);
      expect(requests[0]).toBe(0); expect(requests[1]).toBeGreaterThan(0); expect(requests[2]).toBe(requests[1]);
      await expect(page.locator(".subagent-status.is-running")).toBeVisible(); expect((await f.read()).status).toBe("running");
      await f.releaseCommand();
      await expect.poll(async () => (await f.read()).steps.filter(step => step.kind === "tool" && step.status === "completed").length).toBe(2);
      releases.shift()!();
      await expect(page.locator(".subagent-step.is-tool.is-completed")).toHaveCount(2);
      await expect.poll(() => pages.length).toBe(2);
      const firstTools = pages[0]!.flatMap(record => record.event.type === "subagent.step" && record.event.step.kind === "tool" ? [record.event.step] : []);
      const nextTools = pages[1]!.flatMap(record => record.event.type === "subagent.step" && record.event.step.kind === "tool" ? [record.event.step] : []);
      expect(firstTools).toHaveLength(1); expect(firstTools[0]!.status).toBe("running");
      expect(nextTools.some(step => step.id === firstTools[0]!.id && step.status === "completed")).toBe(true);
      expect(new Set([...firstTools, ...nextTools].map(step => step.id)).size).toBe(2);
      await expect.poll(() => held).toBe(2); expect(requests[3]).toBeGreaterThan(requests[2]!);
      await selectSession(page, f.other); const leaving = requests.length;
      product.protocol.release();
      await expect.poll(async () => (await f.read()).status).toBe("completed");
      releases.shift()!(); await new Promise(done => setTimeout(done, 2_000));
      expect(requests).toHaveLength(leaving); await expect(page.locator(".subagent-detail")).toHaveCount(0);
      await expect(page.getByText("Owned final answer.", { exact: false })).toHaveCount(0);
      expect((await product.api(`/api/sessions/${f.otherId}`)).messages).toHaveLength(0);
      await page.unroute(endpoint);
      await page.unroute(`**/api/sessions/${workspace.sessionId}/subagents/${f.child.id}`);
      await expect.poll(async () => (await product.api(`/api/sessions/${workspace.sessionId}/runs`)).at(-1)?.status).toBe("completed");
      await selectSession(page, f.source); await openChild(page, f.description);
      await expect(page.locator(".subagent-status.is-completed")).toBeVisible();
      await expect(page.locator(".subagent-output")).toContainText("Owned final answer.");
      await expect(page.locator(".subagent-step.is-tool")).toHaveCount(2);
      expect((await f.read()).steps.filter(step => step.kind === "tool")).toHaveLength(2);
    } finally {
      await test.info().attach("actual-child-stream-pages", { body: Buffer.from(JSON.stringify({ requests, pages, child: await f.read() }, null, 2)), contentType: "application/json" });
      for (const done of releases) done(); await page.unroute(endpoint);
      await f.settle();
    }
  });
});
