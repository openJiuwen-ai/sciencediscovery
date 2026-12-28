// Copyright (C) 2026 Huawei Technologies Co., Ltd.
// SPDX-License-Identifier: Apache-2.0

/**
 * E2E-META
 * Purpose: Verify swarm session through the Electron shell.
 * Steps:
 *   1. Verify that Windows Electron reopens the live Swarm run after restarting and preserves one completed conversation.
 *   2. Also verify that a crashed Windows renderer records the failure and reloads the same in-flight Swarm conversation.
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

import { boundPort, requireValue } from "../../../test/helpers/st-assertions.js";
import { randomUUID } from "node:crypto";
import { mkdir, readFile } from "node:fs/promises";
import { createServer, request } from "node:http";
import { resolve } from "node:path";
import type { ElectronApplication, Page } from "@playwright/test";
import type { SessionDetail, SessionRun } from "@sciencediscovery/schema";
import { verifySwarmRuntime } from "../../../test/api/swarm-runtime.fixture.js";
import { expect, test as base } from "./native-fixture.js";
import { expectOwnedPartialAnswer, type Product } from "./system-fixture.js";

const test = base.extend({
  productEnvironment: [async ({ browserName: _browserName }, use) => {
    await use({ SCIENCE_AGENT_EXECUTOR: "jiuwenswarm" });
  }, { scope: "worker" }],
  nativeEnvironment: async ({ product }, use) => {
    const adapter = process.env.SCIENCE_AGENT_ADAPTER_URL;
    if (!adapter) throw new Error("The native shell fixture requires a running JiuwenSwarm Adapter");
    // The installed shell reaches /agent/info on its UI origin. The dev Vite
    // proxy serves only Control routes, so relay readiness to the live Adapter.
    const server = createServer((incoming, outgoing) => {
      const url = new URL(incoming.url ?? "/", product.desktop);
      const readiness = url.pathname === "/agent/info";
      const target = new URL(url.pathname + url.search, readiness ? adapter : product.desktop);
      const headers = { ...incoming.headers, host: target.host };
      if (readiness) {
        const token = process.env.SCIENCE_AGENT_ADAPTER_TOKEN;
        if (token) headers.authorization = `Bearer ${token}`;
        else delete headers.authorization;
      }
      const upstream = request(target, { method: incoming.method, headers }, response => {
        outgoing.writeHead(response.statusCode ?? 502, response.headers);
        response.pipe(outgoing);
      });
      upstream.on("error", () => {
        if (!outgoing.headersSent) outgoing.writeHead(502);
        outgoing.end();
      });
      outgoing.on("close", () => upstream.destroy());
      incoming.pipe(upstream);
    });
    await new Promise<void>(done => server.listen(0, "127.0.0.1", done));
    try {
      await use({ SD_SHELL_UI_URL: `http://127.0.0.1:${boundPort(server)}` });
    } finally {
      server.closeAllConnections();
      await new Promise<void>(done => server.close(() => done()));
    }
  },
});
test.beforeAll(verifySwarmRuntime);

const tag = ["@category:st", "@status:external", "@isolation:global", "@os:windows", "@arch:amd64", "@model:mock", "@mocked"];
const composer = (page: Page) => page.locator("#composer-textarea");
const sendButton = (page: Page) => page.getByRole("button", { name: "Send", exact: true });

async function newSession(product: Product, title: string) {
  const created = await product.api("/api/projects", { name: `Owned native ${randomUUID()}` });
  const id = created.firstSession.id;
  await product.api(`/api/sessions/${id}`, { title, modelId: product.model.id, enabledSkillIds: [], skillSelectionMode: "selected" }, "PATCH");
  return id as string;
}

async function openSession(app: ElectronApplication, title: string) {
  const page = await app.firstWindow();
  await page.addInitScript(() => {
    localStorage.setItem("sciencediscovery-desktop:locale", "en");
    localStorage.setItem("sciencediscovery-desktop:guide", "1");
  });
  await page.reload();
  await selectSession(page, title);
  return page;
}

// The sidebar marks the open session's row, whichever view the main area shows: a session without messages opens on the welcome view, which has no task header.
const openSessionRow = (page: Page, title: string) => page.locator(".side-row.side-sub.is-active .side-session").filter({ hasText: title });

async function selectSession(page: Page, title: string) {
  // Each read answers at once: the main area can switch views between them, and a waiting read would fail the poll.
  const heading = page.locator(".task-head-title");
  const active = async () => (await heading.allTextContents())[0] === title || await openSessionRow(page, title).isVisible();
  const row = page.locator(".side-session").filter({ hasText: title });
  await expect.poll(async () => await active() || await row.isVisible()).toBe(true);
  if (!await active()) await row.click();
  await expect.poll(active).toBe(true);
  await expect(composer(page)).toBeVisible();
}

async function send(page: Page, text: string) {
  await composer(page).fill(text);
  await sendButton(page).click();
}

async function runs(product: Product, session: string) {
  return await product.api(`/api/sessions/${session}/runs`) as SessionRun[];
}

async function expectReply(product: Product, session: string, page: Page, prompt: string, count = 1) {
  await expect.poll(async () => (await runs(product, session)).map(run => run.status), { timeout: 45_000 }).toEqual(Array(count).fill("completed"));
  await expect(page.getByText("Owned partial answer. Owned final answer.", { exact: true }).last()).toBeVisible();
  const detail = await product.api(`/api/sessions/${session}`) as SessionDetail;
  expect(detail.messages.filter(message => message.role === "user" && message.content === prompt)).toHaveLength(1);
  expect(detail.messages.at(-1)?.content).toBe("Owned partial answer. Owned final answer.");
}

async function exportDialog(page: Page, title: string) {
  const row = page.locator(".side-row").filter({ has: page.getByText(title, { exact: true }) });
  await row.hover();
  await row.getByRole("button", { name: "Session menu", exact: true }).click();
  await page.getByRole("menuitem", { name: "Export", exact: true }).press("ArrowRight");
  await page.getByRole("menu", { name: "Export", exact: true }).getByRole("menuitem", { name: "Export conversation", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Export conversation", exact: true });
  await expect(dialog.getByRole("button", { name: "Start export", exact: true })).toBeEnabled({ timeout: 30_000 });
  return dialog;
}

async function chooseExportDestination(app: ElectronApplication, filePath?: string) {
  await app.evaluate(({ dialog }, path) => {
    dialog.showSaveDialog = async () => {
      (globalThis as { ownedExportPickerUsed?: boolean }).ownedExportPickerUsed = true;
      return path ? { canceled: false, filePath: path } : { canceled: true, filePath: "" };
    };
  }, filePath);
}

async function exportHistory(app: ElectronApplication): Promise<Array<{ id: string; filename: string; sessionId: string; bytes: number }>> {
  return await app.evaluate(({ BrowserWindow }) =>
    BrowserWindow.getAllWindows()[0]!.webContents.executeJavaScript("window.sdShell.exportHistory.list()"));
}

async function restoredFromFile(product: Product, bytes: Buffer<ArrayBuffer>, prompt: string) {
  const target = await product.api("/api/projects", { name: `Owned archive restore ${randomUUID()}` });
  const projectId = target.project?.id ?? target.id;
  const sessionId = target.firstSession.id;
  const response = await fetch(`${product.origin}/api/projects/${projectId}/research-package/import?sessionId=${sessionId}`, {
    method: "POST", headers: { authorization: `Bearer ${product.token}`, "content-type": "application/octet-stream" }, body: bytes,
    signal: AbortSignal.timeout(30_000),
  });
  expect(response.status, await response.clone().text()).toBe(201);
  const restored = await product.api(`/api/sessions/${sessionId}`) as SessionDetail;
  expect(restored.messages.slice(-2).map(message => message.content)).toEqual([prompt, "Owned partial answer. Owned final answer."]);
}

test("Windows Electron reopens the live Swarm run after restarting and preserves one completed conversation", { tag }, async ({ native, product }) => {
  const title = "Native reopened Swarm session";
  const id = await newSession(product, title);
  const prompt = "Retain the native calibration result across application restart.";
  const first = await openSession(native.app, title);
  product.protocol.hold = true;
  try {
    await send(first, prompt);
    await expectOwnedPartialAnswer(first);
    const previousPid = await native.app.evaluate(() => process.pid);
    const [original] = await runs(product, id);
    expect(original?.status).toBe("running");
    await native.restart();
    expect(await native.app.evaluate(() => process.pid)).not.toBe(previousPid);
    await expect.poll(() => native.renderer(() => {
      const title = "Native reopened Swarm session";
      if (document.querySelector(".task-head-title")?.textContent === title) return true;
      if (document.querySelector(".side-row.side-sub.is-active .side-session-name")?.textContent === title) return true;
      const row = [...document.querySelectorAll<HTMLElement>(".side-session")].find(item => item.textContent?.includes(title));
      row?.click();
      return false;
    })).toBe(true);
    expect((await runs(product, id)).map(run => run.id)).toEqual([requireValue(original, "original").id]);
    await expect.poll(() => native.renderer(() => Boolean(document.querySelector('button[aria-label="Stop"]')))).toBe(true);
    product.protocol.release();
    await expect.poll(async () => (await runs(product, id)).map(run => run.status), { timeout: 45_000 }).toEqual(["completed"]);
    await expect.poll(() => native.renderer(() => document.body.innerText.includes("Owned partial answer. Owned final answer."))).toBe(true);
    const detail = await product.api(`/api/sessions/${id}`) as SessionDetail;
    expect(detail.messages.filter(message => message.role === "user").map(message => message.content)).toEqual([prompt]);
  } finally {
    product.protocol.release();
  }
});

test("the Windows tray preserves an active Swarm conversation while hidden and delivers the completed reply when shown", { tag }, async ({ native, product }) => {
  const title = "Native Swarm task in tray";
  const id = await newSession(product, title);
  const prompt = "Finish the calibration while the native window is hidden.";
  const page = await openSession(native.app, title);
  product.protocol.hold = true;
  try {
    await send(page, prompt);
    await expectOwnedPartialAnswer(page);
    const windowId = await native.app.evaluate(({ BrowserWindow }) => {
      const window = BrowserWindow.getAllWindows()[0]!;
      window.close();
      return window.id;
    });
    await expect.poll(() => native.app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.isVisible())).toBe(false);
    product.protocol.release();
    await expect.poll(async () => (await runs(product, id)).map(run => run.status), { timeout: 45_000 }).toEqual(["completed"]);
    await native.app.evaluate(({ BrowserWindow }) => {
      const existing = BrowserWindow.getAllWindows()[0]!;
      type TrayEntry = { label: string; click(event: object, window: typeof existing, contents: typeof existing.webContents): void };
      const menu = (globalThis as { round2TrayMenu?: { items: TrayEntry[] } }).round2TrayMenu;
      const show = menu?.items.find(item => item.label === "打开 ScienceDiscovery");
      if (!show) throw new Error("Missing production tray action");
      show.click({}, existing, existing.webContents);
    });
    await expect.poll(() => native.app.evaluate(({ BrowserWindow }) => {
      const window = BrowserWindow.getAllWindows()[0]!;
      return { id: window.id, visible: window.isVisible() };
    })).toEqual({ id: windowId, visible: true });
    await expectReply(product, id, page, prompt);
  } finally {
    product.protocol.release();
  }
});

test("the open Windows renderer can send a second Swarm turn after the Control API process restarts", { tag }, async ({ native, product }) => {
  const title = "Native backend restart session";
  const id = await newSession(product, title);
  const page = await openSession(native.app, title);
  const first = "Persist the first calibration reading.";
  await send(page, first);
  await expectReply(product, id, page, first);
  const before = await native.app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]!.webContents.id);
  const oldApi = product.pid;
  await product.restartApi();
  expect(product.pid).not.toBe(oldApi);
  expect(await native.app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]!.webContents.id)).toBe(before);
  const next = "Add the second calibration reading after Control returns.";
  await send(page, next);
  await expectReply(product, id, page, next, 2);
  const detail = await product.api(`/api/sessions/${id}`) as SessionDetail;
  expect(detail.messages.filter(message => message.role === "user").map(message => message.content)).toEqual([first, next]);
});

test("the Windows shell saves an actual Swarm conversation from the export dialog and the saved package restores its transcript", { tag }, async ({ native, product }) => {
  const title = "Native research archive from Swarm";
  const id = await newSession(product, title);
  const page = await openSession(native.app, title);
  const prompt = "Save this calibration transcript as a portable study package.";
  await send(page, prompt);
  await expectReply(product, id, page, prompt);
  const path = resolve(native.directory, "owned-swarmed-transcript.sdresearch");
  await chooseExportDestination(native.app, path);
  const dialog = await exportDialog(page, title);
  await dialog.getByRole("button", { name: "Start export", exact: true }).click();
  await expect.poll(() => exportHistory(native.app), { timeout: 30_000 }).toEqual([
    expect.objectContaining({ filename: "owned-swarmed-transcript.sdresearch", sessionId: id }),
  ]);
  const actual = await readFile(path);
  expect((await exportHistory(native.app))[0]?.bytes).toBe(actual.length);
  await restoredFromFile(product, actual, prompt);
});

test("cancelling the Windows file dialog leaves a completed Swarm conversation available and starts no background export", { tag }, async ({ native, product }) => {
  const title = "Native cancelled Swarm export";
  const id = await newSession(product, title);
  const page = await openSession(native.app, title);
  const prompt = "Preserve the calibration even when export destination selection is cancelled.";
  await send(page, prompt);
  await expectReply(product, id, page, prompt);
  let starts = 0;
  page.on("request", incoming => {
    if (incoming.method() === "POST" && new URL(incoming.url()).pathname.endsWith("/research-package/exports")) starts++;
  });
  await chooseExportDestination(native.app);
  const dialog = await exportDialog(page, title);
  const start = dialog.getByRole("button", { name: "Start export", exact: true });
  await start.click();
  await expect.poll(() => native.app.evaluate(() => (globalThis as { ownedExportPickerUsed?: boolean }).ownedExportPickerUsed)).toBe(true);
  await expect(start).toBeEnabled();
  await expect(dialog).toBeVisible();
  expect(starts).toBe(0);
  expect(await exportHistory(native.app)).toEqual([]);
  expect((await runs(product, id)).map(run => run.status)).toEqual(["completed"]);
});

test("retrying a failed Windows save reuses the completed Swarm archive without scheduling packaging again", { tag }, async ({ native, product }) => {
  const title = "Native Swarm archive save recovery";
  const id = await newSession(product, title);
  const page = await openSession(native.app, title);
  const prompt = "Generate one transcript for a native disk recovery exercise.";
  await send(page, prompt);
  await expectReply(product, id, page, prompt);
  const folder = resolve(native.directory, "created-after-first-save");
  const path = resolve(folder, "owned-recovered.sdresearch");
  let starts = 0;
  page.on("request", incoming => {
    if (incoming.method() === "POST" && new URL(incoming.url()).pathname.endsWith("/research-package/exports")) starts++;
  });
  await chooseExportDestination(native.app, path);
  const dialog = await exportDialog(page, title);
  await dialog.getByRole("button", { name: "Start export", exact: true }).click();
  await expect(page.getByText("Failed to save the package", { exact: false }).first()).toBeVisible({ timeout: 30_000 });
  expect(await exportHistory(native.app)).toEqual([]);
  await mkdir(folder);
  const retry = (await exportDialog(page, title)).getByRole("button", { name: "Retry save", exact: true });
  await retry.click();
  await expect.poll(() => exportHistory(native.app), { timeout: 30_000 }).toEqual([
    expect.objectContaining({ filename: "owned-recovered.sdresearch", sessionId: id }),
  ]);
  expect(starts).toBe(1);
  await restoredFromFile(product, await readFile(path), prompt);
});

test("Windows can restore a saved Swarm package even when the native export history cannot be persisted", { tag }, async ({ native, product }) => {
  const title = "Native archive without writable history";
  const id = await newSession(product, title);
  const page = await openSession(native.app, title);
  const prompt = "Keep the calibration archive when the shell history cannot be written.";
  await send(page, prompt);
  await expectReply(product, id, page, prompt);

  // The history store writes a temp file and then renames it to this path.
  // A directory at the final path makes that final write fail on Windows.
  await mkdir(resolve(native.userData, "export-history.json"));
  const path = resolve(native.directory, "calibration-without-history.sdresearch");
  await chooseExportDestination(native.app, path);
  await (await exportDialog(page, title)).getByRole("button", { name: "Start export", exact: true }).click();
  const logPath = resolve(native.userData, "logs", "shell.log");
  await expect.poll(() => readFile(logPath, "utf8"), { timeout: 30_000 }).toContain("[export] history row not recorded:");
  const beforeRestart = await readFile(path);
  expect(beforeRestart.subarray(0, 2).toString("hex")).toBe("1f8b");

  await native.restart();
  expect(await exportHistory(native.app)).toEqual([]);
  expect(await readFile(path)).toEqual(beforeRestart);
  await restoredFromFile(product, beforeRestart, prompt);
});

test("Windows keeps an in-flight Swarm research archive associated with its original session after the user switches chats", { tag }, async ({ native, product }) => {
  const title = "Native source of calibration archive";
  const otherTitle = "Native destination of sidebar switch";
  const id = await newSession(product, title);
  const otherId = await newSession(product, otherTitle);
  const page = await openSession(native.app, title);
  const prompt = "Archive the reading for the original instrument only.";
  await send(page, prompt);
  await expectReply(product, id, page, prompt);

  const path = resolve(native.directory, "original-instrument-calibration.sdresearch");
  await chooseExportDestination(native.app, path);
  let reached = false;
  let release = () => {};
  const delayed = new Promise<void>(done => { release = done; });
  const download = "**/research-package/exports/*/download";
  await page.route(download, async route => {
    reached = true;
    await delayed;
    await route.continue();
  });
  try {
    const dialog = await exportDialog(page, title);
    await dialog.getByRole("button", { name: "Start export", exact: true }).click();
    await expect.poll(() => reached, { timeout: 30_000 }).toBe(true);
    await expect(dialog).toBeHidden();
    await selectSession(page, otherTitle);
    const later = "Record the other instrument in this different chat.";
    await send(page, later);
    await expectReply(product, otherId, page, later);
    release();
    await expect.poll(() => exportHistory(native.app), { timeout: 30_000 }).toEqual([
      expect.objectContaining({ filename: "original-instrument-calibration.sdresearch", sessionId: id, sessionTitle: title }),
    ]);
    await expect(openSessionRow(page, otherTitle)).toBeVisible();
    await restoredFromFile(product, await readFile(path), prompt);
  } finally {
    release();
    await page.unroute(download);
  }
});

test("a second launch restores the Windows singleton and keeps its in-flight Swarm turn in the original window", { tag }, async ({ native, product }) => {
  const title = "Native singleton Swarm turn";
  const id = await newSession(product, title);
  const page = await openSession(native.app, title);
  const prompt = "Keep the calibration computation active while opening the application again.";
  product.protocol.hold = true;
  try {
    await send(page, prompt);
    await expectOwnedPartialAnswer(page);
    const idBefore = await native.app.evaluate(({ BrowserWindow }) => {
      const window = BrowserWindow.getAllWindows()[0]!;
      window.close();
      return { pid: process.pid, window: window.id, contents: window.webContents.id };
    });
    const [original] = await runs(product, id);
    expect(original?.status).toBe("running");
    await expect.poll(() => native.app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.isVisible())).toBe(false);
    expect((await native.launchSecond()).code).toBe(0);
    await expect.poll(() => native.app.evaluate(({ BrowserWindow }) => {
      const window = BrowserWindow.getAllWindows()[0]!;
      return { pid: process.pid, window: window.id, contents: window.webContents.id, visible: window.isVisible() };
    })).toEqual({ ...idBefore, visible: true });
    expect((await runs(product, id)).map(run => run.id)).toEqual([requireValue(original, "original").id]);
    product.protocol.release();
    await expectReply(product, id, page, prompt);
  } finally {
    product.protocol.release();
  }
});

test("Windows Desktop Stop cancels a Swarm response in progress and a later turn completes in the same session", { tag }, async ({ native, product }) => {
  const title = "Native stopped Swarm response";
  const id = await newSession(product, title);
  const page = await openSession(native.app, title);
  const prompt = "Begin the trial that will be stopped before the final measurement.";
  product.protocol.hold = true;
  try {
    await send(page, prompt);
    await expectOwnedPartialAnswer(page);
    await page.getByRole("button", { name: "Stop", exact: true }).click();
    await expect.poll(async () => (await runs(product, id)).map(run => run.status), { timeout: 45_000 }).toEqual(["cancelled"]);
    await expect(page.getByText("Owned partial answer. Owned final answer.", { exact: true })).toHaveCount(0);
    product.protocol.release();
    const followup = "Complete the next calibration trial after the earlier turn was cancelled.";
    await send(page, followup);
    await expect.poll(async () => (await runs(product, id)).map(run => run.status), { timeout: 45_000 })
      .toEqual(["cancelled", "completed"]);
    await expect(page.getByText("Owned partial answer. Owned final answer.", { exact: true })).toHaveCount(1);
    const detail = await product.api(`/api/sessions/${id}`) as SessionDetail;
    expect(detail.messages.filter(message => message.role === "user").map(message => message.content)).toEqual([prompt, followup]);
    expect(detail.messages.filter(message => message.role === "assistant" && message.content === "Owned partial answer. Owned final answer.")).toHaveLength(1);
  } finally {
    product.protocol.release();
  }
});

test("switching Windows Desktop sessions keeps the in-flight Swarm result attached to the original conversation", { tag }, async ({ native, product }) => {
  const leftTitle = "Native long-running calibration";
  const rightTitle = "Native separate instrument";
  const left = await newSession(product, leftTitle);
  const right = await newSession(product, rightTitle);
  const page = await openSession(native.app, leftTitle);
  const leftPrompt = "Measure the calibration for the left instrument.";
  product.protocol.hold = true;
  try {
    await send(page, leftPrompt);
    await expectOwnedPartialAnswer(page);
    const [original] = await runs(product, left);
    await selectSession(page, rightTitle);
    await expect(page.getByText(leftPrompt, { exact: true })).toHaveCount(0);
    await expect(page.getByRole("button", { name: "Stop", exact: true })).toHaveCount(0);
    expect(await runs(product, right)).toEqual([]);
    product.protocol.release();
    await expect.poll(async () => (await runs(product, left)).map(run => [run.id, run.status]), { timeout: 45_000 })
      .toEqual([[requireValue(original, "original").id, "completed"]]);
    await expect(openSessionRow(page, rightTitle)).toBeVisible();
    await expect(page.getByText("Owned partial answer. Owned final answer.", { exact: true })).toHaveCount(0);
    const rightPrompt = "Run a separate calibration on the right instrument.";
    await send(page, rightPrompt);
    await expectReply(product, right, page, rightPrompt);
    await selectSession(page, leftTitle);
    await expectReply(product, left, page, leftPrompt);
    await expect(page.getByText(rightPrompt, { exact: true })).toHaveCount(0);
  } finally {
    product.protocol.release();
  }
});

test("a Windows renderer reload follows the original active Swarm run without submitting the prompt again", { tag }, async ({ native, product }) => {
  const title = "Native renderer reload during calibration";
  const id = await newSession(product, title);
  const page = await openSession(native.app, title);
  const prompt = "Continue one calibration through a renderer reload.";
  product.protocol.hold = true;
  try {
    await send(page, prompt);
    await expectOwnedPartialAnswer(page);
    const [original] = await runs(product, id);
    const contents = await native.app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]!.webContents.id);
    const replay = page.waitForRequest(incoming => {
      const url = new URL(incoming.url());
      return url.pathname === `/api/sessions/${id}/runs/${requireValue(original, "original").id}/events` && incoming.headers().accept === "text/event-stream";
    });
    await page.reload();
    await selectSession(page, title);
    await replay;
    await expect(page.getByRole("button", { name: "Stop", exact: true })).toBeVisible();
    expect(await native.app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]!.webContents.id)).toBe(contents);
    expect((await runs(product, id)).map(run => [run.id, run.status])).toEqual([[requireValue(original, "original").id, "running"]]);
    product.protocol.release();
    await expectReply(product, id, page, prompt);
    await expect(page.getByText("Owned partial answer. Owned final answer.", { exact: true })).toHaveCount(1);
  } finally {
    product.protocol.release();
  }
});

test("the Windows tray recreates a destroyed window and attaches its new renderer to the same live Swarm run", { tag }, async ({ native, product }) => {
  const title = "Native tray window recreated during calibration";
  const id = await newSession(product, title);
  const first = await openSession(native.app, title);
  const prompt = "Preserve the active calibration when the window is destroyed.";
  product.protocol.hold = true;
  try {
    await send(first, prompt);
    await expectOwnedPartialAnswer(first);
    const [original] = await runs(product, id);
    const old = await native.app.evaluate(({ BrowserWindow }) => {
      const window = BrowserWindow.getAllWindows()[0]!;
      const id = window.id;
      const pid = process.pid;
      window.destroy();
      return { id, pid };
    });
    await expect.poll(() => native.app.windows().length).toBe(0);
    const opened = native.app.waitForEvent("window");
    await native.app.evaluate(() => {
      const { round2TrayMenu } = globalThis as { round2TrayMenu?: { items: Array<{ label: string; click(): void }> } };
      const show = round2TrayMenu?.items.find(item => item.label === "打开 ScienceDiscovery");
      if (!show) throw new Error("Missing production tray action");
      show.click();
    });
    const page = await opened;
    await selectSession(page, title);
    const current = await native.app.evaluate(({ BrowserWindow }) => ({ id: BrowserWindow.getAllWindows()[0]!.id, pid: process.pid }));
    expect(current.pid).toBe(old.pid);
    expect(current.id).not.toBe(old.id);
    await expect(page.getByRole("button", { name: "Stop", exact: true })).toBeVisible();
    expect((await runs(product, id)).map(run => [run.id, run.status])).toEqual([[requireValue(original, "original").id, "running"]]);
    product.protocol.release();
    await expectReply(product, id, page, prompt);
  } finally {
    product.protocol.release();
  }
});

test("Windows Desktop stops only the selected session when two Swarm conversations are running", { tag }, async ({ native, product }) => {
  const leftTitle = "Native calibration that stays active";
  const rightTitle = "Native calibration selected for Stop";
  const left = await newSession(product, leftTitle);
  const right = await newSession(product, rightTitle);
  const page = await openSession(native.app, leftTitle);
  const leftPrompt = "Retain the first instrument measurement.";
  const rightPrompt = "Stop only the second instrument measurement.";
  product.protocol.hold = true;
  try {
    await send(page, leftPrompt);
    await expectOwnedPartialAnswer(page);
    const [leftRun] = await runs(product, left);
    await selectSession(page, rightTitle);
    await expect(page.getByText(leftPrompt, { exact: true })).toHaveCount(0);
    await send(page, rightPrompt);
    await expectOwnedPartialAnswer(page);
    const [rightRun] = await runs(product, right);
    await page.getByRole("button", { name: "Stop", exact: true }).click();
    await expect.poll(async () => (await runs(product, right)).map(run => [run.id, run.status]), { timeout: 45_000 })
      .toEqual([[requireValue(rightRun, "rightRun").id, "cancelled"]]);
    expect((await runs(product, left)).map(run => [run.id, run.status])).toEqual([[requireValue(leftRun, "leftRun").id, "running"]]);
    await selectSession(page, leftTitle);
    await expect(page.getByRole("button", { name: "Stop", exact: true })).toBeVisible();
    product.protocol.release();
    await expectReply(product, left, page, leftPrompt);
    const other = await product.api(`/api/sessions/${right}`) as SessionDetail;
    expect(other.messages.filter(message => message.role === "user").map(message => message.content)).toEqual([rightPrompt]);
    expect(other.messages.some(message => message.content === "Owned partial answer. Owned final answer.")).toBe(false);
  } finally {
    product.protocol.release();
  }
});

test("a crashed Windows renderer records the failure and reloads the same in-flight Swarm conversation", { tag }, async ({ native, product }, info) => {
  const title = "Native calibration after a renderer crash";
  const prompt = "Keep the same calibration run while the renderer recovers from a crash.";
  info.annotations.push({ type: "sdk_prompt", description: prompt });
  const id = await newSession(product, title);
  const startingPage = await native.app.firstWindow();
  await expect(startingPage.locator(".app-shell")).toBeVisible({ timeout: 30_000 });
  await startingPage.waitForLoadState("load");
  const page = await openSession(native.app, title);
  product.protocol.hold = true;
  try {
    await send(page, prompt);
    await expectOwnedPartialAnswer(page);
    const [run] = await runs(product, id);
    expect(run?.status).toBe("running");
    const windowId = await native.app.evaluate(({ BrowserWindow }) => {
      const window = BrowserWindow.getAllWindows()[0]!;
      const previousId = window.id;
      window.webContents.forcefullyCrashRenderer();
      return previousId;
    });
    const log = resolve(native.userData, "logs", "shell.log");
    await expect.poll(() => readFile(log, "utf8"), { timeout: 20_000 }).toMatch(/\[renderer:gone\] reason=(crashed|killed)/u);
    expect((await runs(product, id)).map(row => [row.id, row.status])).toEqual([[requireValue(run, "run").id, "running"]]);
    await native.app.evaluate(async ({ BrowserWindow }, sessionTitle) => {
      const contents = BrowserWindow.getAllWindows()[0]!.webContents;
      const loaded = new Promise<void>(done => contents.once("did-finish-load", () => done()));
      contents.reload();
      await loaded;
      await contents.executeJavaScript(`
        (() => {
          const name = ${JSON.stringify(sessionTitle)};
          if (document.querySelector('.task-head-title')?.textContent === name) return;
          if (document.querySelector('.side-row.side-sub.is-active .side-session-name')?.textContent === name) return;
          const row = [...document.querySelectorAll('.side-session')].find(item => item.querySelector('.side-session-name')?.textContent === name);
          if (row instanceof HTMLElement) row.click();
        })()
      `);
    }, title);
    await expect.poll(() => native.renderer(() => document.querySelector(".side-row.side-sub.is-active .side-session-name")?.textContent)).toBe(title);
    await expect.poll(() => native.renderer(() => [...document.querySelectorAll("button")].some(button => button.getAttribute("aria-label") === "Stop"))).toBe(true);
    expect(await native.app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]!.id)).toBe(windowId);
    product.protocol.release();
    await expect.poll(async () => (await runs(product, id)).map(row => [row.id, row.status]), { timeout: 45_000 })
      .toEqual([[requireValue(run, "run").id, "completed"]]);
    await expect.poll(() => native.renderer(() => document.body.textContent?.includes("Owned partial answer. Owned final answer.")), { timeout: 45_000 }).toBe(true);
    const saved = await product.api(`/api/sessions/${id}`) as SessionDetail;
    expect(saved.messages.filter(message => message.role === "user" && message.content === prompt)).toHaveLength(1);
  } finally {
    product.protocol.release();
  }
});
