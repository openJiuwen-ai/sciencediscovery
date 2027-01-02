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

/**
 * Shared harness for the M14 installed Windows Electron + HyperBot journeys.
 *
 * It drives the packaged client's real embedded API/SQLite/Electron window and
 * only injects controlled window routes, isolated SQLite fixtures and a local
 * loopback model where the scenario needs deterministic boundaries or faults.
 */
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { createServer, type Server } from "node:http";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

import { expect, type Locator, type Page, type Route, type TestInfo } from "@playwright/test";

import { portAvailability } from "../../scripts/lib/stack-platform.mjs";
import { MAX_PORT_EPOCH, portsForEpoch } from "../src/ports.ts";
import {
  configureModelThroughFirstRunUi,
  createPackagedTestDirectory,
  ensureModelSelectedInWindow,
  launchPackagedClient,
  readConfiguredModelProfileId,
  resolvePackagedExecutable,
  skipBlocked,
  startLocalOpenAiStub,
  type PackagedClientHandle,
  type RealLlmCredentials,
} from "./support.ts";

export const M14_WIN_TAGS = [
  "@category:e2e",
  "@suite:m14",
  "@os:windows",
  "@arch:amd64",
  "@sandbox:none",
] as const;

// A fresh isolated dataDir boots the packaged Hyperbot stack from cold; on a
// loaded Windows host the 180s default can be exceeded before the API answers.
export const M14_PACKAGED_STARTUP_TIMEOUT_MS = 600_000;
// The bundled Hyperbot worker bounds a step's control round trip to 2s unless
// this is set (CI sets 240s for the same backend); a cold host can exceed 2s.
process.env.HYPERBOT_WORKER_CONTROL_TIMEOUT_SECONDS ??= "240";

export interface M14Credentials {
  baseUrl: string;
  model: string;
  token: string;
}

export function stubCredentials(stub: { baseUrl: string; apiToken: string; model: string }): M14Credentials {
  return { baseUrl: stub.baseUrl, token: stub.apiToken, model: stub.model };
}

/** Real credentials only when real mode is allowed and all three variables exist. */
export function optionalRealLlmCredentials(): M14Credentials | undefined {
  if (process.env.CI_ALLOW_REAL !== "1" && process.env.E2E_REAL !== "1") return undefined;
  const baseUrl = process.env.E2E_LLM_BASE_URL?.trim() ?? "";
  const model = process.env.E2E_LLM_MODEL?.trim() ?? "";
  const token = process.env.E2E_LLM_TOKEN?.trim() ?? "";
  return baseUrl && model && token ? { baseUrl, model, token } : undefined;
}

export function annotateBlocked(info: TestInfo, reason: string): void {
  info.annotations.push({ type: "BLOCKED", description: `subitem: ${reason}` });
}

export function m14Suffix(): string {
  return randomUUID().slice(0, 8);
}

export async function packagedApi(
  client: PackagedClientHandle,
  path: string,
  init: { method?: "DELETE" | "GET" | "PATCH" | "POST" | "PUT"; data?: unknown; timeout?: number } = {},
): Promise<{ status: number; body: any; text: string }> {
  const method = init.method ?? "GET";
  const response = await client.window.request.fetch(`${client.apiOrigin}${path}`, {
    headers: { authorization: `Bearer ${client.apiToken}`, connection: "close" },
    method,
    ...(init.data === undefined ? {} : { data: init.data as Record<string, unknown> }),
    timeout: init.timeout ?? 20_000,
  });
  const text = await response.text();
  let body: any = {};
  if (text) {
    try { body = JSON.parse(text); } catch { body = {}; }
  }
  return { status: response.status(), body, text };
}

export function sessionPath(sessionId: string): string {
  return `/api/sessions/${encodeURIComponent(sessionId)}`;
}

export function schedulesPath(sessionId: string): string {
  return `${sessionPath(sessionId)}/schedules`;
}

export function schedulePath(sessionId: string, id: string): string {
  return `${schedulesPath(sessionId)}/${encodeURIComponent(id)}`;
}

export function backgroundTasksPath(sessionId: string): string {
  return `${sessionPath(sessionId)}/background-tasks`;
}

export async function waitUntil<T>(
  read: () => Promise<T>,
  done: (value: T) => boolean,
  timeout = 120_000,
  interval = 1_000,
): Promise<T> {
  const deadline = Date.now() + timeout;
  let last: T;
  do {
    last = await read();
    if (done(last)) return last;
    await delay(interval);
  } while (Date.now() < deadline);
  return last!;
}

/**
 * Wait until the packaged Runner's managed Shell route is ready. On Windows
 * the Runner answers /api/health before its starter Shell environment has
 * settled; a fast real model can call run_shell during that window and the
 * tool is refused with "managed shell unavailable". Tests that drive real
 * run_shell tool calls wait on the API's Runner readiness before prompting.
 */
export async function waitForRunnerShellReady(client: PackagedClientHandle, timeout = 180_000): Promise<void> {
  await waitUntil(async () => {
    const health = await packagedApi(client, "/api/health", { timeout: 20_000 }).catch(() => undefined);
    return health?.status === 200 && health.body?.runner?.execution?.readyFor?.shell === true ? health.body : undefined;
  }, Boolean, timeout, 2_000);
}

export async function ensureHyperbot(client: PackagedClientHandle): Promise<any> {
  const health = await packagedApi(client, "/api/health");
  expect(health.status).toBe(200);
  expect(health.body.agentExecutor).toBe("hyperbot");
  expect(health.body.hyperbotConfigured).toBe(true);
  return health.body;
}

export async function waitForPortsFree(epoch: number, timeoutMs = 30_000): Promise<void> {
  const ports = portsForEpoch(epoch);
  const all = [ports.publicPort, ports.runnerPort, ports.legacyPort, ports.memoryGraphPort, ports.evolvePort];
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const checks = await Promise.all(all.map(async (port) => ({ port, ...await portAvailability("127.0.0.1", port) })));
    const blocked = checks.filter((check) => !check.ok);
    if (blocked.length === 0) return;
    if (Date.now() >= deadline) {
      throw new Error(`ports for epoch ${epoch} are still busy: ${blocked.map((c) => `${c.port}:${c.code}`).join(", ")}`);
    }
    await delay(400);
  }
}

export async function allocatePortEpoch(): Promise<number> {
  for (let epoch = 0; epoch <= MAX_PORT_EPOCH; epoch += 1) {
    const ports = portsForEpoch(epoch);
    const all = [ports.publicPort, ports.runnerPort, ports.legacyPort, ports.memoryGraphPort, ports.evolvePort];
    const checks = await Promise.all(all.map((port) => portAvailability("127.0.0.1", port)));
    if ((checks as Array<{ ok?: boolean }>).every((check) => check.ok)) return epoch;
  }
  throw new Error("no free packaged client port epoch is available");
}

export async function configureM14Client(client: PackagedClientHandle, creds: M14Credentials): Promise<string> {
  const win = client.window;
  await win.waitForURL((url) => url.origin === client.apiOrigin, { timeout: 90_000 });
  await win.evaluate(() => {
    localStorage.setItem("sciencediscovery-desktop:locale", "zh-CN");
    localStorage.setItem("sciencediscovery-desktop:guide", "1");
  });
  await win.reload({ waitUntil: "domcontentloaded" });
  await configureModelThroughFirstRunUi(win, {
    baseUrl: creds.baseUrl,
    token: creds.token,
    model: creds.model,
  });
  await expect(win.getByRole("button", { name: "设置", exact: true })).toBeVisible({ timeout: 30_000 });
  return readConfiguredModelProfileId(client, creds.model);
}

export interface M14ClientSession {
  client: PackagedClientHandle;
  workRoot: string;
  userDataDir: string;
  dataDir: string;
  portEpoch: number;
  modelProfileId: string;
}

export async function launchM14Client(
  info: TestInfo,
  options: {
    prefix: string;
    creds: M14Credentials;
    workRoot?: string;
    userDataDir?: string;
    dataDir?: string;
    portEpoch?: number;
    skipPlatformGate?: boolean;
  },
): Promise<M14ClientSession> {
  if (!options.skipPlatformGate) {
    if (process.platform !== "win32") skipBlocked(info, `requires win32 host (current: ${process.platform})`);
    if (!resolvePackagedExecutable()) skipBlocked(info, "packaged Electron executable not found; set SD_E2E_ELECTRON_EXE");
  }
  const workRoot = options.workRoot ?? createPackagedTestDirectory(options.prefix);
  const userDataDir = options.userDataDir ?? join(workRoot, "userData");
  const dataDir = options.dataDir ?? join(workRoot, "data");
  mkdirSync(userDataDir, { recursive: true });
  mkdirSync(dataDir, { recursive: true });
  const portEpoch = options.portEpoch ?? await allocatePortEpoch();
  const client = await launchPackagedClient({
    skipWizard: true,
    portEpoch,
    userDataDir,
    dataDir,
    startupTimeoutMs: M14_PACKAGED_STARTUP_TIMEOUT_MS,
  });
  try {
    // Isolate this fresh dataDir from the Windows host's system proxy: the
    // shell mirrors that proxy into the stack environment, and a broken local
    // proxy would otherwise make the first-run model probe fail before the
    // configured endpoint is even reached. The product keeps its own proxy
    // features; these journeys talk to the loopback stack and the configured
    // model endpoint directly.
    const directProxy = await packagedApi(client, "/api/proxy/settings", { method: "PUT", data: { defaultPolicy: "none" } });
    expect(directProxy.status, directProxy.text).toBe(200);
    const modelProfileId = await configureM14Client(client, options.creds);
    return { client, workRoot, userDataDir, dataDir, portEpoch, modelProfileId };
  } catch (error) {
    await client.close().catch(() => undefined);
    client.cleanup();
    rmSync(workRoot, { recursive: true, force: true, maxRetries: 8, retryDelay: 250 });
    throw error;
  }
}

export async function relaunchM14Client(
  session: M14ClientSession,
  previous: PackagedClientHandle,
): Promise<PackagedClientHandle> {
  await previous.close();
  await waitForPortsFree(session.portEpoch);
  return launchPackagedClient({
    skipWizard: true,
    portEpoch: session.portEpoch,
    userDataDir: session.userDataDir,
    dataDir: session.dataDir,
    startupTimeoutMs: M14_PACKAGED_STARTUP_TIMEOUT_MS,
  });
}

export async function closeM14Client(client: PackagedClientHandle | undefined, portEpoch?: number): Promise<void> {
  if (client === undefined) return;
  await client.close().catch(() => undefined);
  if (portEpoch !== undefined) await waitForPortsFree(portEpoch).catch(() => undefined);
}

export interface M14SessionFixture {
  projectId: string;
  projectName: string;
  sessionId: string;
  title: string;
}

export async function createM14ProjectSession(
  client: PackagedClientHandle,
  modelProfileId: string,
  title: string,
  options: { approvalMode?: string; projectName?: string } = {},
): Promise<M14SessionFixture> {
  const projectName = options.projectName ?? `M14 项目 ${m14Suffix()}`;
  const created = await packagedApi(client, "/api/projects", { method: "POST", data: { name: projectName } });
  expect(created.status, created.text).toBe(201);
  const project = created.body.project ?? created.body;
  const firstSession = created.body.firstSession;
  const sessionId = String(firstSession.id);
  const updated = await packagedApi(client, sessionPath(sessionId), {
    method: "PATCH",
    data: { modelId: modelProfileId, title },
  });
  expect(updated.status, updated.text).toBe(200);
  if (options.approvalMode !== undefined) {
    const mode = await packagedApi(client, sessionPath(sessionId), {
      method: "PATCH",
      data: { approvalMode: options.approvalMode },
    });
    expect(mode.status, mode.text).toBe(200);
  }
  return { projectId: String(project.id), projectName, sessionId, title };
}

export async function createM14SessionInProject(
  client: PackagedClientHandle,
  fixture: Pick<M14SessionFixture, "projectId">,
  modelProfileId: string,
  title: string,
  approvalMode?: string,
): Promise<M14SessionFixture> {
  const created = await packagedApi(client, `/api/projects/${encodeURIComponent(fixture.projectId)}/sessions`, {
    method: "POST",
    data: { title, modelId: modelProfileId },
  });
  expect(created.status, created.text).toBe(201);
  const sessionId = String(created.body.id);
  if (approvalMode !== undefined) {
    const mode = await packagedApi(client, sessionPath(sessionId), { method: "PATCH", data: { approvalMode } });
    expect(mode.status, mode.text).toBe(200);
  }
  return { projectId: fixture.projectId, projectName: "", sessionId, title };
}

export async function deleteM14Schedule(client: PackagedClientHandle, sessionId: string, id: string | undefined): Promise<void> {
  if (!id) return;
  await packagedApi(client, schedulePath(sessionId, id), { method: "DELETE" }).catch(() => undefined);
}

export async function deleteM14Session(client: PackagedClientHandle, sessionId: string | undefined): Promise<void> {
  if (!sessionId) return;
  await packagedApi(client, `${sessionPath(sessionId)}/runs/current/cancel`, { method: "POST", data: {} }).catch(() => undefined);
  await packagedApi(client, sessionPath(sessionId), { method: "DELETE", data: { confirmationId: sessionId } }).catch(() => undefined);
}

export async function deleteM14Project(client: PackagedClientHandle, fixture: M14SessionFixture | undefined): Promise<void> {
  if (!fixture) return;
  await packagedApi(client, `/api/projects/${encodeURIComponent(fixture.projectId)}`, {
    method: "DELETE",
    data: { confirmationId: fixture.projectId },
  }).catch(() => undefined);
}

export async function readSessionDetail(client: PackagedClientHandle, sessionId: string): Promise<any> {
  const response = await packagedApi(client, sessionPath(sessionId));
  expect(response.status, response.text).toBe(200);
  return response.body;
}

export async function readRuns(client: PackagedClientHandle, sessionId: string): Promise<any[]> {
  const response = await packagedApi(client, `${sessionPath(sessionId)}/runs`);
  expect(response.status, response.text).toBe(200);
  return Array.isArray(response.body) ? response.body : [];
}

export async function readSchedule(client: PackagedClientHandle, sessionId: string, id: string): Promise<any> {
  const response = await packagedApi(client, schedulePath(sessionId, id));
  expect(response.status, response.text).toBe(200);
  return response.body;
}

export async function readHistory(client: PackagedClientHandle, sessionId: string, id: string, limit?: number): Promise<any[]> {
  const query = limit === undefined ? "" : `?limit=${limit}`;
  const response = await packagedApi(client, `${schedulePath(sessionId, id)}/history${query}`);
  expect(response.status, response.text).toBe(200);
  return Array.isArray(response.body.deliveries) ? response.body.deliveries : [];
}

export async function listSchedules(client: PackagedClientHandle, sessionId: string): Promise<{ schedules: any[]; total: number }> {
  const response = await packagedApi(client, `${schedulesPath(sessionId)}?limit=100`);
  expect(response.status, response.text).toBe(200);
  return { schedules: response.body.schedules ?? [], total: Number(response.body.total ?? 0) };
}

export async function createScheduleApi(
  client: PackagedClientHandle,
  sessionId: string,
  data: Record<string, unknown>,
): Promise<{ status: number; body: any; text: string }> {
  return packagedApi(client, schedulesPath(sessionId), { method: "POST", data });
}

export async function sendSessionMessageApi(client: PackagedClientHandle, sessionId: string, content: string): Promise<{ status: number; body: any; text: string }> {
  return packagedApi(client, `${sessionPath(sessionId)}/messages`, { method: "POST", data: { content } });
}

export const TERMINAL_RUN = /^(cancelled|completed|failed|interrupted)$/;

export async function waitForRunTerminal(
  client: PackagedClientHandle,
  sessionId: string,
  runId: string,
  timeout = 180_000,
): Promise<any> {
  let run: any;
  await waitUntil(async () => {
    const runs = await readRuns(client, sessionId);
    run = runs.find((entry) => entry.id === runId);
    return run;
  }, (value) => Boolean(value && TERMINAL_RUN.test(String(value.status))), timeout, 1_500);
  return run;
}

export async function waitForRunWithPrompt(
  client: PackagedClientHandle,
  sessionId: string,
  predicate: (run: any) => boolean,
  timeout = 180_000,
): Promise<any> {
  let run: any;
  await waitUntil(async () => {
    const runs = await readRuns(client, sessionId);
    run = runs.find(predicate);
    return run;
  }, (value) => Boolean(value), timeout, 1_000);
  expect(run, "expected run was not created").toBeDefined();
  return run;
}

export async function waitForDelivery(
  client: PackagedClientHandle,
  sessionId: string,
  scheduleId: string,
  expectedDeliveries: number,
  timeout = 140_000,
): Promise<{ task: any; history: any[]; runs: any[] }> {
  let history: any[] = [];
  await waitUntil(async () => {
    history = await readHistory(client, sessionId, scheduleId);
    return history;
  }, (value) => value.length >= expectedDeliveries, timeout, 1_200);
  expect(history.length, `schedule ${scheduleId} delivery count`).toBeGreaterThanOrEqual(expectedDeliveries);
  const task = await readSchedule(client, sessionId, scheduleId);
  const runs = (await readRuns(client, sessionId)).filter((run) => run.scheduleDelivery?.scheduleId === scheduleId);
  for (const run of runs) {
    if (!TERMINAL_RUN.test(String(run.status))) await waitForRunTerminal(client, sessionId, run.id, timeout);
  }
  const settled = (await readRuns(client, sessionId)).filter((run) => run.scheduleDelivery?.scheduleId === scheduleId);
  return { task, history, runs: settled };
}

export async function waitForPersistedAssistant(
  client: PackagedClientHandle,
  sessionId: string,
  marker: string,
  timeout = 90_000,
): Promise<void> {
  let found = false;
  await waitUntil(async () => {
    const detail = await readSessionDetail(client, sessionId);
    found = Boolean(detail.messages?.some((message: any) => message.role === "assistant" && String(message.content ?? "").includes(marker)));
    return found;
  }, Boolean, timeout, 1_500);
  expect(found, `assistant reply should persist marker ${marker}`).toBe(true);
}

export function zonedFields(iso: string, timezone: string): { hour: number; minute: number; weekday: string } {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: timezone, hour: "2-digit", minute: "2-digit", weekday: "short", hourCycle: "h23",
  }).formatToParts(new Date(iso));
  const pick = (type: string): string => parts.find((part) => part.type === type)?.value ?? "";
  return { hour: Number(pick("hour")), minute: Number(pick("minute")), weekday: pick("weekday") };
}

/* ------------------------------ SQLite fixture ----------------------------- */

export interface CatalogDb {
  prepare: (sql: string) => {
    run: (...args: unknown[]) => { changes?: number };
    all: (...args: unknown[]) => any[];
    get: (...args: unknown[]) => any;
  };
  exec: (sql: string) => unknown;
  close: () => void;
}

export async function withCatalogDb<T>(dataDir: string, operation: (db: CatalogDb) => T | Promise<T>): Promise<T> {
  const { DatabaseSync } = await import("node:sqlite");
  const db = new DatabaseSync(join(dataDir, "catalog.sqlite")) as unknown as CatalogDb;
  try {
    db.exec("PRAGMA busy_timeout = 8000");
    return await operation(db);
  } finally {
    db.close();
  }
}

/** Move the stored slot to the past and return the exact due instant the dispatcher will claim. */
export async function moveNextAtDue(dataDir: string, scheduleId: string, due = Date.now() - 1): Promise<string> {
  await withCatalogDb(dataDir, (db) => {
    db.prepare("UPDATE schedules SET next_at = ? WHERE id = ?").run(due, scheduleId);
  });
  return new Date(due).toISOString();
}

export async function scheduleRow(dataDir: string, scheduleId: string): Promise<any> {
  return withCatalogDb(dataDir, (db) => db.prepare("SELECT * FROM schedules WHERE id = ?").get(scheduleId));
}

export async function scheduleSessionRows(dataDir: string, sessionId: string): Promise<any[]> {
  return withCatalogDb(dataDir, (db) => db.prepare("SELECT * FROM schedules WHERE session = ? ORDER BY created").all(sessionId));
}

export async function deliveryRows(dataDir: string, scheduleId: string): Promise<any[]> {
  return withCatalogDb(dataDir, (db) => db.prepare("SELECT * FROM schedule_deliveries WHERE schedule = ? ORDER BY delivered_at").all(scheduleId));
}

export async function insertDeliveries(dataDir: string, schedule: { id: string; sessionId: string; agentId?: string }, count: number, startAt = Date.now() - 10_000): Promise<void> {
  await withCatalogDb(dataDir, (db) => {
    for (let index = 0; index < count; index += 1) {
      const deliveredAt = startAt + index * 10;
      db.prepare(`INSERT INTO schedule_deliveries
        (id, schedule, session, agent, due_at, delivered_at, state, target, target_session, run_id, error)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
        `fixture-delivery-${schedule.id}-${index}`, schedule.id, schedule.sessionId, schedule.agentId ?? "main",
        deliveredAt, deliveredAt, "delivered", "this_session", schedule.sessionId, `fixture-run-${index}`, null,
      );
    }
  });
}

export async function insertShellExecutionRows(
  dataDir: string,
  sessionId: string,
  count: number,
  prefix: string,
): Promise<string[]> {
  const ids: string[] = [];
  await withCatalogDb(dataDir, (db) => {
    const now = new Date().toISOString();
    for (let index = 0; index < count; index += 1) {
      const id = `${prefix}-${index + 1}`;
      ids.push(id);
      const record = {
        id,
        sessionId,
        agentId: "main",
        runnerId: "local",
        workspaceId: `workspace-${sessionId}`,
        turnId: `turn-${prefix}-${index + 1}`,
        background: true,
        command: `echo fixture-${prefix}-${index + 1}`,
        queuedAt: now,
        startedAt: now,
        finishedAt: now,
        state: "completed",
        outcome: "succeeded",
        accepted: true,
        provenance: "committed",
      };
      db.prepare("INSERT OR REPLACE INTO shell_executions (id, session, agent, record) VALUES (?, ?, ?, ?)").run(
        id, sessionId, "main", JSON.stringify(record),
      );
    }
  });
  return ids;
}

export async function deleteShellExecutionRows(dataDir: string, ids: readonly string[]): Promise<void> {
  if (!ids.length) return;
  await withCatalogDb(dataDir, (db) => {
    for (const id of ids) db.prepare("DELETE FROM shell_executions WHERE id = ?").run(id);
  });
}

export async function insertBackgroundNotification(
  dataDir: string,
  sessionId: string,
  sourceId: string,
  message = `Background task ${sourceId} finished with status completed.`,
  agentId = "main",
): Promise<{ changes: number }> {
  return withCatalogDb(dataDir, (db) => {
    const result = db.prepare(`INSERT OR IGNORE INTO agent_notifications
      (id, session, agent, kind, source, message, created, read_at)
      VALUES (?, ?, ?, 'background', ?, ?, ?, NULL)`).run(
      `fixture-notification-${randomUUID()}`, sessionId, agentId, sourceId, message, Date.now(),
    );
    return { changes: Number(result.changes ?? 0) };
  });
}

export async function notificationRows(dataDir: string, sessionId: string): Promise<any[]> {
  return withCatalogDb(dataDir, (db) => db.prepare("SELECT * FROM agent_notifications WHERE session = ? ORDER BY created, id").all(sessionId));
}

/* ------------------------------ UI navigation ------------------------------ */

export async function ensureSidebarVisible(win: Page): Promise<void> {
  await expect(win.locator(".side-toggle").first()).toBeVisible({ timeout: 20_000 });
  const expand = win.getByRole("button", { name: /^(显示侧栏|Show sidebar)$/ });
  if (await expand.count()) await expand.first().click({ timeout: 20_000 });
  await expect(win.locator("aside.sidebar")).toBeVisible({ timeout: 20_000 });
}

export async function closeAutomationPanel(win: Page): Promise<void> {
  for (let attempt = 0; attempt < 12 && await win.locator(".automation-panel").count() > 0; attempt += 1) {
    const close = win.locator(".automation-panel .automation-tab-close").last();
    if (await close.count() === 0) break;
    await close.click();
  }
  if (await win.locator(".automation-panel").count() > 0) {
    // The list view draws no tab close button; collapsing the workspace closes the panel.
    const collapse = win.locator(".panel-head-actions .panel-icon-button").first();
    await expect(collapse).toBeVisible({ timeout: 10_000 });
    await collapse.click();
  }
  await expect(win.locator(".automation-panel")).toHaveCount(0);
}

/** Kill any OS process still holding the test's isolated data directory.
 *  A stopped background shell can leave a child process alive; cleaning the
 *  workspace must not hang the worker or fail with EPERM because of it. */
export function killProcessesUnder(root: string): void {
  if (process.platform !== "win32" || !root) return;
  const script = `$root = $env:M14_KILL_ROOT
if (-not $root) { exit 0 }
$prefix = $root.TrimEnd('\\') + '\\'
$owned = @(Get-CimInstance Win32_Process | Where-Object { $_.ExecutablePath -and $_.ExecutablePath.StartsWith($prefix, [StringComparison]::OrdinalIgnoreCase) })
foreach ($proc in $owned) { & taskkill.exe /PID $proc.ProcessId /T /F | Out-Null }
exit 0`;
  try {
    spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script], {
      env: { ...process.env, M14_KILL_ROOT: root }, timeout: 30_000, windowsHide: true,
    });
  } catch { /* best effort */ }
}

export async function openM14Session(
  client: PackagedClientHandle,
  fixture: Pick<M14SessionFixture, "sessionId" | "title" | "projectName">,
  options: { reload?: boolean } = {},
): Promise<void> {
  const win = client.window;
  if (options.reload !== false) {
    await win.reload({ waitUntil: "domcontentloaded" });
  }
  await ensureSidebarVisible(win);
  if (fixture.projectName) {
    const projectToggle = win.locator(".side-project-toggle").filter({ hasText: fixture.projectName }).first();
    await expect(projectToggle).toBeVisible({ timeout: 20_000 });
    if (await projectToggle.getAttribute("aria-expanded") === "false") await projectToggle.click();
  }
  const row = win.locator(".side-row.side-sub").filter({
    has: win.locator(".side-session-name").filter({ hasText: fixture.title }),
  }).filter({ has: win.locator(".side-session") }).first();
  await expect(row).toBeVisible({ timeout: 25_000 });
  await row.locator(".side-session").click();
  await expect(win.locator("main[data-session-id]")).toHaveAttribute("data-session-id", fixture.sessionId, { timeout: 20_000 });
  await expect(win.locator("#composer-textarea")).toBeEditable({ timeout: 20_000 });
}

export async function currentSessionId(win: Page): Promise<string> {
  const value = await win.locator("main[data-session-id]").getAttribute("data-session-id");
  expect(value, "an open Session is required").toBeTruthy();
  return value!;
}

export async function sendUiPrompt(
  client: PackagedClientHandle,
  prompt: string,
  options: { waitForRun?: boolean; modelProfileId?: string; timeout?: number } = {},
): Promise<{ sessionId: string; response: any; runId?: string }> {
  const win = client.window;
  const sessionId = await currentSessionId(win);
  if (options.modelProfileId) {
    // The model picker is locked while a run is active (including an automatic
    // wake or an evolve-design turn that outlives the helper that started it).
    await waitUntil(async () => readRuns(client, sessionId), (runs) => !runs.some((run) =>
      ["queued", "running", "blocked"].includes(String(run.status))), 180_000, 1_000);
    await ensureModelSelectedInWindow(win, options.modelProfileId);
  }
  const before = new Set((await readRuns(client, sessionId)).map((run) => run.id));
  const composer = win.locator("#composer-textarea");
  await expect(composer).toBeVisible({ timeout: 20_000 });
  await expect(composer).toBeEnabled({ timeout: 30_000 });
  const responsePromise = win.waitForResponse((response) => response.request().method() === "POST"
    && new URL(response.url()).pathname === `${sessionPath(sessionId)}/messages`, { timeout: 60_000 });
  await composer.fill(prompt);
  await composer.press("Enter");
  const response = await responsePromise;
  expect(response.status(), `POST messages for ${sessionId} returned HTTP ${response.status()}`).toBe(200);
  if (options.waitForRun === false) return { sessionId, response };
  let runId: string | undefined;
  await waitUntil(async () => {
    const runs = await readRuns(client, sessionId);
    runId = runs.find((run) => !before.has(run.id))?.id;
    return runId;
  }, Boolean, options.timeout ?? 30_000, 800);
  return { sessionId, response, runId };
}

export async function seedAssistantTurn(
  client: PackagedClientHandle,
  fixture: Pick<M14SessionFixture, "sessionId" | "title" | "projectName">,
  modelProfileId: string,
  prompt: string,
  marker: string,
  timeout = 120_000,
): Promise<string> {
  await openM14Session(client, fixture);
  const { runId } = await sendUiPrompt(client, prompt, { modelProfileId });
  const terminal = await waitForRunTerminal(client, fixture.sessionId, runId!, timeout);
  expect(terminal.status, terminal.error).toBe("completed");
  await waitForPersistedAssistant(client, fixture.sessionId, marker, timeout);
  return runId!;
}

/* ------------------------------ schedule UI ------------------------------ */

export async function waitForTaskCard(win: Page, title: string, timeout = 45_000): Promise<Locator> {
  const card = win.locator(".schedule-task-card").filter({ hasText: title });
  await waitUntil(async () => card.count(), (count) => count >= 1, timeout, 1_000);
  return card.first();
}

export async function openSchedulePanelFromCard(win: Page, title: string): Promise<Locator> {
  const card = await waitForTaskCard(win, title);
  await card.locator(".schedule-task-card-open").click();
  const panel = win.locator(".automation-panel");
  await expect(panel).toBeVisible({ timeout: 20_000 });
  await expect(panel.locator(".automation-detail-title")).toHaveText(title, { timeout: 20_000 });
  return panel;
}

export async function fillAndCreateTask(
  panel: Locator,
  values: {
    title: string;
    prompt: string;
    repeat?: "everyMinutes" | "everyHours" | "everyDays" | "daily" | "weekly" | "cron";
    interval?: string;
    time?: string;
    weekday?: string;
    cron?: string;
    timezone?: string;
    target?: "this_session" | "new_once" | "new";
  },
): Promise<void> {
  await panel.getByRole("button", { name: "新建定时任务" }).click();
  await panel.locator('input[placeholder*="每 5 分钟"]').fill(values.title);
  await panel.locator("textarea").fill(values.prompt);
  if (values.target !== undefined) await panel.getByLabel("执行位置").selectOption(values.target);
  if (values.repeat !== undefined) await panel.getByLabel("重复", { exact: true }).selectOption(values.repeat);
  if (values.interval !== undefined) await panel.locator("#automation-repeat-interval").fill(values.interval);
  if (values.time !== undefined) await panel.getByLabel("时间", { exact: true }).fill(values.time);
  if (values.weekday !== undefined) await panel.getByLabel("星期", { exact: true }).selectOption(values.weekday);
  if (values.cron !== undefined) await panel.locator('input[placeholder*="*/5"]').fill(values.cron);
  if (values.timezone !== undefined) await panel.getByLabel("时区", { exact: true }).selectOption(values.timezone);
  await panel.getByRole("button", { name: "创建任务", exact: true }).click();
  await expect(panel.locator(".automation-detail-title")).toHaveText(values.title, { timeout: 30_000 });
}

export async function saveScheduleUi(
  client: PackagedClientHandle,
  panel: Locator,
  sessionId: string,
  scheduleId: string,
  action: () => Promise<void>,
  timeout = 30_000,
): Promise<any> {
  const responsePromise = client.window.waitForResponse((response) => {
    const url = new URL(response.url());
    return (response.request().method() === "PATCH" || response.request().method() === "DELETE")
      && url.pathname === schedulePath(sessionId, scheduleId);
  }, { timeout });
  await action();
  const response = await responsePromise;
  const text = await response.text();
  let body: any = {};
  if (text) { try { body = JSON.parse(text); } catch { body = {}; } }
  return { status: response.status(), body, text };
}

export async function openTaskInPanel(panel: Locator, title: string): Promise<void> {
  if (await panel.getByRole("button", { name: "返回列表" }).count()) {
    await panel.getByRole("button", { name: "返回列表" }).click();
  }
  const card = panel.locator(".automation-card").filter({ hasText: title });
  await expect(card).toHaveCount(1, { timeout: 15_000 });
  await card.getByRole("button", { name: "编辑", exact: true }).click();
  await expect(panel.locator(".automation-detail-title")).toHaveText(title, { timeout: 15_000 });
}

/* ------------------------------ request capture ------------------------------ */

export interface CapturedRequest {
  method: string;
  pathname: string;
  query: string;
  body?: unknown;
}

export function captureWindowRequests(win: Page): CapturedRequest[] {
  const captured: CapturedRequest[] = [];
  win.on("request", (request) => {
    let body: unknown;
    try { body = request.postDataJSON(); } catch { body = undefined; }
    const url = new URL(request.url());
    captured.push({ method: request.method(), pathname: url.pathname, query: url.search, ...(body === undefined ? {} : { body }) });
  });
  return captured;
}

/* ------------------------------ window routes ------------------------------ */

export type RouteAbort = boolean | "failed" | "connectionreset" | "timedout";

export interface ControlledRouteReply {
  status?: number;
  body?: unknown;
  abort?: RouteAbort;
  delayMs?: number;
  headers?: Record<string, string>;
}

/**
 * Playwright's route.fulfill() reaches this packaged Electron renderer with
 * status 0 and no headers, so the page sees `response.ok === false` even
 * though the body arrives. A per-route local HTTP responder keeps the status
 * and headers intact: the page request is continued to the loopback responder
 * (same request method and body), and the responder replays the controlled
 * reply so the real renderer fetch path stays exercised.
 */
export async function createRouteResponder(): Promise<{
  fulfill: (route: Route, reply: ControlledRouteReply) => Promise<void>;
  close: () => Promise<void>;
}> {
  const pending = new Map<string, { status: number; headers: Record<string, string>; body: string }>();
  const server: Server = createServer((request, response) => {
    const key = (request.url ?? "").replace(/^\/+/, "").split("?")[0] ?? "";
    const reply = pending.get(key);
    if (reply === undefined) {
      response.writeHead(404, { "content-type": "application/json" });
      response.end("{}");
      return;
    }
    pending.delete(key);
    response.writeHead(reply.status, reply.headers);
    response.end(reply.body);
  });
  await new Promise<void>((resolveListen, rejectListen) => {
    server.once("error", rejectListen);
    server.listen(0, "127.0.0.1", () => resolveListen());
  });
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("mock route responder did not bind a TCP port");
  const base = `http://127.0.0.1:${address.port}`;
  return {
    async fulfill(route, reply) {
      const key = randomUUID();
      pending.set(key, {
        status: reply.status ?? 200,
        headers: {
          "content-type": "application/json",
          "access-control-allow-origin": "*",
          ...(reply.headers ?? {}),
        },
        body: JSON.stringify(reply.body ?? {}),
      });
      await route.continue({ url: `${base}/${key}` });
    },
    close: () => new Promise<void>((resolveClose) => { server.close(() => resolveClose()); }),
  };
}

export interface BackgroundRouteRequest {
  method: string;
  pathname: string;
  url: string;
  sessionId: string;
  kind?: string;
  id?: string;
  action?: string;
  postData?: unknown;
  raw: Route;
}

export interface ControlledBackgroundRoute {
  requests: BackgroundRouteRequest[];
  dispose: () => Promise<void>;
}

const EMPTY_BACKGROUND = { tasks: [], counts: { active: 0, blocked: 0, paused: 0, completed: 0 } };

export async function installBackgroundRoute(
  win: Page,
  handler: (request: BackgroundRouteRequest) => ControlledRouteReply | undefined | Promise<ControlledRouteReply | undefined>,
): Promise<ControlledBackgroundRoute> {
  const requests: BackgroundRouteRequest[] = [];
  const responder = await createRouteResponder();
  const pattern = "**/api/sessions/*/background-tasks**";
  const routeHandler = async (route: Route): Promise<void> => {
    const raw = route.request();
    const url = new URL(raw.url());
    const match = /^\/api\/sessions\/([^/]+)\/background-tasks(?:\/([^/]+)\/([^/]+)\/actions\/([^/]+))?$/.exec(url.pathname);
    const sessionId = match?.[1] ? decodeURIComponent(match[1]) : "";
    let postData: unknown;
    try { postData = raw.postDataJSON(); } catch { postData = undefined; }
    const request: BackgroundRouteRequest = {
      method: raw.method(),
      pathname: url.pathname,
      url: raw.url(),
      sessionId,
      ...(match?.[2] ? { kind: decodeURIComponent(match[2]) } : {}),
      ...(match?.[3] ? { id: decodeURIComponent(match[3]) } : {}),
      ...(match?.[4] ? { action: decodeURIComponent(match[4]) } : {}),
      ...(postData === undefined ? {} : { postData }),
      raw: route,
    };
    requests.push(request);
    const reply = await handler(request) ?? { status: 200, body: EMPTY_BACKGROUND };
    if (reply.delayMs) await delay(reply.delayMs);
    if (reply.abort) {
      await route.abort(typeof reply.abort === "string" ? reply.abort : "failed");
      return;
    }
    await responder.fulfill(route, reply);
  };
  await win.route(pattern, routeHandler);
  return {
    requests,
    dispose: async () => {
      await win.unroute(pattern, routeHandler).catch(() => undefined);
      await responder.close();
    },
  };
}

export interface ScheduleRouteRequest {
  method: string;
  pathname: string;
  url: string;
  query: string;
  sessionId: string;
  id?: string;
  history: boolean;
  body?: unknown;
  raw: Route;
}

export interface ControlledScheduleRoute {
  requests: ScheduleRouteRequest[];
  dispose: () => Promise<void>;
}

export async function installScheduleRoute(
  win: Page,
  handler: (request: ScheduleRouteRequest) => ControlledRouteReply | undefined | Promise<ControlledRouteReply | undefined>,
): Promise<ControlledScheduleRoute> {
  const requests: ScheduleRouteRequest[] = [];
  const responder = await createRouteResponder();
  const pattern = "**/api/sessions/*/schedules**";
  const routeHandler = async (route: Route): Promise<void> => {
    const raw = route.request();
    const url = new URL(raw.url());
    const match = /^\/api\/sessions\/([^/]+)\/schedules(?:\/([^/]+)(?:\/(history))?)?$/.exec(url.pathname);
    const sessionId = match?.[1] ? decodeURIComponent(match[1]) : "";
    let body: unknown;
    try { body = raw.postDataJSON(); } catch { body = undefined; }
    const request: ScheduleRouteRequest = {
      method: raw.method(),
      pathname: url.pathname,
      url: raw.url(),
      query: url.search,
      sessionId,
      ...(match?.[2] ? { id: decodeURIComponent(match[2]) } : {}),
      history: match?.[3] === "history",
      ...(body === undefined ? {} : { body }),
      raw: route,
    };
    requests.push(request);
    const reply = await handler(request);
    if (reply === undefined) {
      await route.continue();
      return;
    }
    if (reply.delayMs) await delay(reply.delayMs);
    if (reply.abort) {
      await route.abort(typeof reply.abort === "string" ? reply.abort : "failed");
      return;
    }
    await responder.fulfill(route, reply);
  };
  await win.route(pattern, routeHandler);
  return {
    requests,
    dispose: async () => {
      await win.unroute(pattern, routeHandler).catch(() => undefined);
      await responder.close();
    },
  };
}

/* ------------------------------ background tasks ------------------------------ */

export async function listBackgroundTasks(client: PackagedClientHandle, sessionId: string): Promise<{ tasks: any[]; counts: any }> {
  const response = await packagedApi(client, backgroundTasksPath(sessionId));
  expect(response.status, response.text).toBe(200);
  return { tasks: response.body.tasks ?? [], counts: response.body.counts ?? { active: 0, blocked: 0, paused: 0, completed: 0 } };
}

export async function stopBackgroundTaskApi(
  client: PackagedClientHandle,
  sessionId: string,
  kind: string,
  id: string,
): Promise<{ status: number; body: any; text: string }> {
  return packagedApi(client, `${backgroundTasksPath(sessionId)}/${encodeURIComponent(kind)}/${encodeURIComponent(id)}/actions/stop`, {
    method: "POST",
    data: {},
  });
}

export async function waitForBackgroundTask(
  client: PackagedClientHandle,
  sessionId: string,
  match: (task: any) => boolean,
  expected: string | string[],
  timeout = 180_000,
): Promise<any> {
  const wanted = Array.isArray(expected) ? expected : [expected];
  let task: any;
  await waitUntil(async () => {
    const list = await listBackgroundTasks(client, sessionId);
    task = list.tasks.find(match);
    return task;
  }, (value) => Boolean(value && wanted.includes(value.status)), timeout, 1_500);
  expect(task, "background task should reach the expected state").toBeDefined();
  return task;
}

export async function openBackgroundPopover(win: Page): Promise<Locator> {
  const entry = win.locator(".background-tasks-entry");
  await expect(entry).toBeVisible({ timeout: 30_000 });
  if (await entry.getAttribute("aria-expanded") !== "true") await entry.click();
  const popover = win.locator(".background-tasks-popover");
  await expect(popover).toBeVisible({ timeout: 10_000 });
  return popover;
}

export function backgroundPopoverRow(popover: Locator, kind: string, id: string): Locator {
  return popover.locator(`.background-task-row[data-task-key="${kind}:${id}"]`);
}

export async function expandBackgroundRow(popover: Locator, kind: string, id: string): Promise<Locator> {
  const row = backgroundPopoverRow(popover, kind, id);
  await expect(row).toHaveCount(1, { timeout: 15_000 });
  if (await row.locator(".background-task-expand").getAttribute("aria-expanded") !== "true") {
    await row.locator(".background-task-expand").click();
  }
  return row;
}

export async function readClipboard(client: PackagedClientHandle): Promise<string> {
  return client.app.evaluate(({ clipboard }) => clipboard.readText());
}

export async function writeClipboard(client: PackagedClientHandle, text: string): Promise<void> {
  await client.app.evaluate(({ clipboard }, value) => clipboard.writeText(value), text);
}

export function trackRendererErrors(win: Page): { errors: string[]; dispose: () => void } {
  const errors: string[] = [];
  const onPageError = (error: Error) => { errors.push(error.message); };
  win.on("pageerror", onPageError);
  void win.addInitScript(() => {
    const store = window as unknown as { __m14Unhandled?: string[] };
    store.__m14Unhandled = [];
    window.addEventListener("unhandledrejection", (event) => {
      store.__m14Unhandled!.push(String((event as PromiseRejectionEvent).reason));
    });
  });
  return { errors, dispose: () => win.off("pageerror", onPageError) };
}

export async function rendererErrors(win: Page, tracker: { errors: string[] }): Promise<string[]> {
  const unhandled = await win.evaluate(() => (window as unknown as { __m14Unhandled?: string[] }).__m14Unhandled ?? []).catch(() => []);
  return [...tracker.errors, ...unhandled];
}

export function workspacePath(dataDir: string, projectId: string, sessionId: string, name: string): string {
  return join(dataDir, "projects", projectId, "sessions", sessionId, "workspace", name);
}

export function writeWorkspaceMarker(dataDir: string, projectId: string, sessionId: string, name: string, content = "release\n"): string {
  const path = workspacePath(dataDir, projectId, sessionId, name);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content, "utf8");
  return path;
}

export async function waitForBackgroundNotice(
  client: PackagedClientHandle,
  sessionId: string,
  sourceId: string,
  timeout = 180_000,
): Promise<{ run: any; message: any }> {
  let run: any;
  await waitUntil(async () => {
    const runs = await readRuns(client, sessionId);
    run = runs.find((candidate) => candidate.automaticWake === true
      && (candidate.notificationDelivery?.notifications ?? []).some((notice: any) => notice.sourceId === sourceId));
    return run;
  }, Boolean, timeout, 1_500);
  expect(run, `automatic wake for ${sourceId}`).toBeDefined();
  const terminal = await waitForRunTerminal(client, sessionId, run.id, timeout);
  expect(terminal.status, terminal.error).toBe("completed");
  const detail = await readSessionDetail(client, sessionId);
  const message = detail.messages?.find((entry: any) => entry.kind === "wake_notice"
    && (entry.runtimeNotice?.records ?? []).some((record: any) => record.sourceId === sourceId));
  return { run: terminal, message };
}

export async function cursorLog(context: string): Promise<void> {
  const line = `${new Date().toISOString()} ${context}\n`;
  if (process.env.M14_DEBUG) process.stderr.write(line);
}

export async function startStubForM14(info: TestInfo, options: { replyText?: string; optional?: boolean } = {}) {
  const suffix = m14Suffix();
  const replyText = options.replyText ?? `M14-STUB-${suffix}`;
  const stub = await startLocalOpenAiStub({ replyText });
  const real = options.optional ? optionalRealLlmCredentials() : undefined;
  if (options.optional && !real) {
    annotateBlocked(info, "real model credentials are unavailable; using the local loopback stub for this run");
  }
  return { stub, replyText, real, creds: real ?? stubCredentials(stub), suffix };
}

export interface M14ScriptedToolCall {
  name: string;
  arguments: Record<string, unknown>;
  id?: string;
}

export interface M14ScriptedModelRequest {
  stream: boolean;
  prompt: string;
  toolNames: string[];
  messages: unknown[];
  at: string;
}

export interface M14ScriptedModelStub {
  baseUrl: string;
  model: string;
  apiToken: string;
  /** Queue one tool call for the next user turn. A deferred tool first asks
   *  tool_search for its schema and then calls it in the same turn. */
  queueToolCall: (name: string, args: Record<string, unknown>, id?: string) => void;
  pendingToolCalls: () => number;
  requests: M14ScriptedModelRequest[];
  setReplyText: (text: string) => void;
  setWakeReplyText: (text: string) => void;
  setDelay: (ms: number) => void;
  setFailure: (mode: "none" | "http-500" | "http-503" | "abort") => void;
  stop: () => Promise<void>;
}

function scriptedTextOf(message: any): string {
  if (typeof message?.content === "string") return message.content;
  if (Array.isArray(message?.content)) {
    return message.content.map((part: any) => typeof part?.text === "string" ? part.text : "").join("");
  }
  return "";
}

function scriptedVisiblePrompt(messages: any[]): string {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (message?.role !== "user") continue;
    const text = scriptedTextOf(message);
    if (text.startsWith("<runtime_context_data ") || text.startsWith("<system-reminder>")) continue;
    const contract = /^<run_contract>[\s\S]*?\nContract:\n([\s\S]*?)\n<\/run_contract>$/u.exec(text);
    if (contract) return contract[1]!;
    if (text.startsWith("<run_contract>")) continue;
    return text;
  }
  return "";
}

function scriptedExactMarker(prompt: string): string | undefined {
  const explicit = /Reply with exactly\s+([^\s,.;:!?"']+)/u.exec(prompt);
  if (explicit) return explicit[1];
  const short = /Reply with\s+([^\s,.;:!?"']+)/u.exec(prompt);
  return short?.[1];
}

/**
 * Deterministic OpenAI-compatible loopback model that can issue real tool
 * calls (run_shell, schedule_create/edit) through the packaged Hyperbot tool
 * loop without E2E_LLM_* credentials. Tool calls are queued per user turn;
 * after a tool result (or a tool_search discovery) the stub answers with a
 * short final reply. Scheduled prompts carrying "Reply with exactly X" answer
 * X, and notification wakes use the wake reply text.
 */
export async function startM14ScriptedModelStub(options: {
  replyText?: string;
  wakeReplyText?: string;
  model?: string;
  apiToken?: string;
} = {}): Promise<M14ScriptedModelStub> {
  const model = options.model ?? "m14-scripted-model";
  const apiToken = options.apiToken ?? "m14-scripted-stub-token";
  let replyText = options.replyText ?? "M14-SCRIPTED-REPLY";
  let wakeReplyText = options.wakeReplyText ?? replyText;
  let delayMs = 0;
  let failureMode: "none" | "http-500" | "http-503" | "abort" = "none";
  let seq = 0;
  let callSeq = 0;
  const toolQueue: M14ScriptedToolCall[] = [];
  const requests: M14ScriptedModelRequest[] = [];
  let lastEmittedTool: { name: string; messageCount: number } | undefined;
  const server: Server = createServer((req, res) => {
    const url = req.url ?? "/";
    if (req.method === "GET" && url.endsWith("/models")) {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ object: "list", data: [{ id: model, object: "model" }] }));
      return;
    }
    const chunks: Buffer[] = [];
    req.on("data", (chunk) => chunks.push(Buffer.from(chunk)));
    req.on("end", async () => {
      let body: any = {};
      try { body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}"); } catch { body = {}; }
      if (failureMode !== "none") {
        if (failureMode === "abort") { req.socket.destroy(); return; }
        const status = failureMode === "http-500" ? 500 : 503;
        res.writeHead(status, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { message: `scripted stub injected ${status}`, type: "server_error" } }));
        return;
      }
      if (delayMs > 0) await delay(delayMs);
      if (res.destroyed) return;
      const messages: any[] = Array.isArray(body.messages) ? body.messages : [];
      const toolNames: string[] = Array.isArray(body.tools)
        ? body.tools.map((tool: any) => String(tool?.function?.name ?? tool?.name ?? "")).filter(Boolean)
        : [];
      const prompt = scriptedVisiblePrompt(messages);
      requests.push({ at: new Date().toISOString(), messages, prompt, stream: body.stream === true, toolNames });
      const last = messages.at(-1);
      const hasLastTool = last?.role === "tool" || last?.role === "function";
      let emitTool: { id: string; name: string; arguments: Record<string, unknown> } | undefined;
      if (toolNames.length > 0 && toolQueue.length > 0) {
        const planned = toolQueue[0]!;
        const offered = toolNames.includes(planned.name);
        if (!hasLastTool && last?.role === "user") {
          if (offered) {
            emitTool = { id: planned.id ?? `m14-call-${++callSeq}`, name: planned.name, arguments: planned.arguments };
            toolQueue.shift();
          } else if (toolNames.includes("tool_search")) {
            emitTool = { id: `m14-search-${++callSeq}`, name: "tool_search", arguments: { query: `select:${planned.name}` } };
          }
        } else if (hasLastTool) {
          const assistant = [...messages].reverse().find((message) => message?.role === "assistant" && Array.isArray(message.tool_calls));
          const lastCallName = String(assistant?.tool_calls?.at(-1)?.function?.name ?? "");
          const afterSearch = lastCallName === "tool_search"
            || (lastEmittedTool?.name === "tool_search" && messages.length > lastEmittedTool.messageCount);
          if (afterSearch && offered) {
            emitTool = { id: planned.id ?? `m14-call-${++callSeq}`, name: planned.name, arguments: planned.arguments };
            toolQueue.shift();
          }
        }
      }
      if (emitTool) lastEmittedTool = { name: emitTool.name, messageCount: messages.length };
      const exact = scriptedExactMarker(prompt);
      const isWake = /\[Execution notifications\]|\[Interruption notice\]|Background task .* finished/u.test(prompt);
      const content = exact ?? (isWake ? wakeReplyText : replyText);
      seq += 1;
      const id = `chatcmpl-m14-scripted-${seq}`;
      const created = Math.floor(Date.now() / 1000);
      const activeModel = body.model || model;
      const delta = emitTool
        ? { role: "assistant", tool_calls: [{ index: 0, id: emitTool.id, type: "function", function: { name: emitTool.name, arguments: JSON.stringify(emitTool.arguments) } }] }
        : { role: "assistant", content };
      const finishReason = emitTool ? "tool_calls" : "stop";
      const usage = { prompt_tokens: 10, completion_tokens: 6, total_tokens: 16 };
      if (body.stream) {
        res.writeHead(200, { "cache-control": "no-cache", "content-type": "text/event-stream" });
        res.write(`data: ${JSON.stringify({ id, object: "chat.completion.chunk", created, model: activeModel, choices: [{ index: 0, delta, finish_reason: null }] })}\n\n`);
        res.write(`data: ${JSON.stringify({ id, object: "chat.completion.chunk", created, model: activeModel, choices: [{ index: 0, delta: {}, finish_reason: finishReason }], usage })}\n\n`);
        res.end("data: [DONE]\n\n");
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({
        id, object: "chat.completion", created, model: activeModel,
        choices: [{ index: 0, message: delta, finish_reason: finishReason }], usage,
      }));
    });
  });
  await new Promise<void>((resolveListen, rejectListen) => {
    server.once("error", rejectListen);
    server.listen(0, "127.0.0.1", () => resolveListen());
  });
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("scripted model stub did not bind a TCP port");
  return {
    baseUrl: `http://127.0.0.1:${address.port}/v1`,
    model,
    apiToken,
    requests,
    queueToolCall: (name, args, id) => {
      toolQueue.push({ name, arguments: args, ...(id ? { id } : {}) });
    },
    pendingToolCalls: () => toolQueue.length,
    setReplyText: (text) => { replyText = text; },
    setWakeReplyText: (text) => { wakeReplyText = text; },
    setDelay: (ms) => { delayMs = Math.max(0, Math.floor(ms)); },
    setFailure: (mode) => { failureMode = mode; },
    stop: () => new Promise<void>((resolveClose) => {
      server.close(() => resolveClose());
      server.closeAllConnections();
    }),
  };
}
