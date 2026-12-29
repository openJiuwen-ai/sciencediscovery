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
 * Shared test-side helpers for the M13 Windows installed-client + HyperBot
 * journeys. Everything here lives in the test support layer: no product code
 * is changed, no secret is printed, and every missing capability is reported
 * as a BLOCKED annotation instead of a fabricated pass.
 */
import { createHash, randomUUID } from "node:crypto";
import { spawn, spawnSync } from "node:child_process";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { dirname, join } from "node:path";

import { expect, type Page, type Request, type TestInfo } from "@playwright/test";

import { portAvailability, portOccupant } from "../../scripts/lib/stack-platform.mjs";
import { portsForEpoch } from "../src/ports.ts";
import {
  configureModelThinkingThroughSettingsUi,
  configureModelThroughFirstRunUi,
  createPackagedTestDirectory,
  ensureFullAccessPermission,
  ensureModelSelectedInWindow,
  launchPackagedClient,
  openNewSessionThroughUi,
  readConfiguredModelProfileId,
  requireRealLlmCredentials,
  resolvePackagedExecutable,
  skipBlocked,
  type PackagedClientHandle,
  type RealLlmCredentials,
} from "./support.ts";

export const M13_EPOCH_MOCK = 12;
export const M13_EPOCH_REAL = 13;

export type JsonRecord = Record<string, any>;

export function m13WinTags(model: "mock" | "real" = "mock"): string[] {
  return ["@category:e2e", "@suite:m13", "@os:windows", "@arch:amd64", "@sandbox:none", `@model:${model}`];
}

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function waitUntil<T>(
  read: () => Promise<T>,
  done: (value: T) => boolean,
  timeoutMs = 120_000,
  intervalMs = 1_000,
  message = "condition was not met",
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let last: T | undefined;
  while (Date.now() < deadline) {
    last = await read();
    if (done(last)) return last;
    await sleep(intervalMs);
  }
  throw new Error(`${message} within ${timeoutMs}ms`);
}

export interface PackagedVersionInfo {
  agentBackend?: string;
  appVersion?: string;
  repoCommit?: string;
}

export function readPackagedVersionInfo(executablePath: string): PackagedVersionInfo {
  const resources = process.platform === "darwin"
    ? join(dirname(executablePath), "..", "Resources")
    : join(dirname(executablePath), "resources");
  const manifestPath = join(resources, "version.json");
  if (!existsSync(manifestPath)) return {};
  try {
    const parsed = JSON.parse(readFileSync(manifestPath, "utf8")) as JsonRecord;
    return {
      agentBackend: typeof parsed.agentBackend === "string" ? parsed.agentBackend : undefined,
      appVersion: typeof parsed.appVersion === "string" ? parsed.appVersion : undefined,
      repoCommit: typeof parsed.repoCommit === "string" ? parsed.repoCommit : undefined,
    };
  } catch {
    return {};
  }
}

/** Gate a Windows installed-client case: win32 host, packaged executable and a HyperBot payload. */
export function requireM13WindowsHost(info: TestInfo): { executable: string; version: PackagedVersionInfo } {
  if (process.platform !== "win32") {
    skipBlocked(info, `requires win32 host (current: ${process.platform})`);
  }
  const executable = resolvePackagedExecutable();
  if (!executable) {
    skipBlocked(info, "packaged Electron executable not found; set SD_E2E_ELECTRON_EXE");
  }
  const version = readPackagedVersionInfo(executable);
  if (version.agentBackend !== "hyperbot") {
    skipBlocked(info, `requires a HyperBot installer/payload (agentBackend=${version.agentBackend ?? "unknown"})`);
  }
  info.annotations.push({
    type: "m13-interception",
    description: `installed client ${version.appVersion ?? "unknown"} commit ${version.repoCommit ?? "unknown"} backend ${version.agentBackend}`,
  });
  return { executable, version };
}

export async function waitForM13PortsFree(
  portEpoch: number,
  phase: string,
  timeoutMs = 30_000,
): Promise<void> {
  const ports = portsForEpoch(portEpoch);
  const listeners = [
    ["adapter", ports.publicPort],
    ["runner", ports.runnerPort],
    ["control API", ports.legacyPort],
    ["memory graph", ports.memoryGraphPort],
    ["evolve", ports.evolvePort],
  ] as const;
  const deadline = Date.now() + timeoutMs;
  while (true) {
    const checks = await Promise.all(listeners.map(async ([name, port]) => ({
      name, port, ...await portAvailability("127.0.0.1", port),
    })));
    const blocked = checks.filter((check) => !check.ok);
    if (blocked.length === 0) return;
    if (Date.now() >= deadline || blocked.some((check) => check.code !== "EADDRINUSE")) {
      const details = blocked.map(({ name, port, code }) => {
        const owner = code === "EADDRINUSE" ? portOccupant(port) : null;
        return `${name} 127.0.0.1:${port} (${owner ? `${code}, ${owner}` : code})`;
      });
      throw new Error(`M13 epoch ${portEpoch} ${phase}: ${details.join("; ")}`);
    }
    await sleep(500);
  }
}

export interface ApiResult<T = JsonRecord> {
  body: T;
  headers: Record<string, string>;
  ok: boolean;
  status: number;
  text: string;
}

export async function packagedApi<T = JsonRecord>(
  client: PackagedClientHandle,
  path: string,
  init: {
    data?: unknown;
    headers?: Record<string, string>;
    method?: "DELETE" | "GET" | "PATCH" | "POST" | "PUT";
    timeout?: number;
  } = {},
): Promise<ApiResult<T>> {
  const method = init.method ?? "GET";
  const response = await client.window.request.fetch(`${client.apiOrigin}${path}`, {
    headers: {
      authorization: `Bearer ${client.apiToken}`,
      connection: "close",
      ...(init.headers ?? {}),
    },
    method,
    ...(init.data === undefined ? {} : { data: init.data as JsonRecord }),
    timeout: init.timeout ?? 30_000,
  });
  const text = await response.text();
  let body: any = {};
  if (text) {
    try { body = JSON.parse(text); } catch { body = {}; }
  }
  const headers: Record<string, string> = {};
  for (const [key, value] of Object.entries(response.headers())) headers[key.toLowerCase()] = String(value);
  return { body: body as T, headers, ok: response.ok(), status: response.status(), text };
}

export interface PackagedHealth {
  agentExecutor?: string;
  hyperbotConfigured?: boolean;
  memoryGraph?: string;
  status?: string;
  [key: string]: unknown;
}

/**
 * Wait for the installed client's embedded API: HyperBot executor configured,
 * optional memory-graph healthy and optional scientific environment ready.
 */
export async function waitForPackagedReady(
  client: PackagedClientHandle,
  options: {
    environmentReady?: boolean;
    info?: TestInfo;
    memoryHealthy?: boolean;
    memoryTimeoutMs?: number;
    timeoutMs?: number;
  } = {},
): Promise<{
  environmentState?: string;
  health: PackagedHealth;
  memoryElapsedMs?: number;
  memoryGraph?: string;
}> {
  const timeoutMs = options.timeoutMs ?? 240_000;
  const health = await waitUntil(async () => {
    const response = await packagedApi<PackagedHealth>(client, "/api/health");
    return { ok: response.ok, status: response.status, body: response.body };
  }, (value) => value.ok
    && (value.body.status === "ok" || value.body.status === "degraded")
    && value.body.agentExecutor === "hyperbot"
    && value.body.hyperbotConfigured === true,
  timeoutMs, 2_000, "installed client /api/health did not report HyperBot readiness");
  let memoryGraph = health.body.memoryGraph;
  let memoryElapsedMs: number | undefined;
  if (options.memoryHealthy) {
    const memoryTimeout = options.memoryTimeoutMs ?? 240_000;
    const startedAt = Date.now();
    const first = health.body.memoryGraph;
    const ready = await waitUntil(async () => {
      const current = await packagedApi<PackagedHealth>(client, "/api/health");
      return current.body.memoryGraph;
    }, (value) => value === "healthy", memoryTimeout, 2_000, `memory graph did not become healthy (initial ${String(first)})`);
    memoryGraph = ready;
    memoryElapsedMs = Date.now() - startedAt;
    options.info?.annotations.push({
      type: "m13-memory-health",
      description: `first=${String(first)} recovered=${ready} in ${memoryElapsedMs}ms`,
    });
  }
  let environmentState: string | undefined;
  if (options.environmentReady) {
    const setup = await waitUntil(async () => {
      const current = await packagedApi(client, "/api/environment-setup");
      return current.body as { state?: string };
    }, (value) => value?.state === "ready" || value?.state === "failed",
    240_000, 2_000, "scientific environment setup did not settle");
    environmentState = setup?.state;
    if (environmentState !== "ready") {
      skipBlocked(options.info!, `scientific environment setup state=${environmentState ?? "unknown"}`);
    }
  }
  return { environmentState, health: health.body, memoryElapsedMs, memoryGraph };
}

export interface M13LaunchOptions {
  environmentReady?: boolean;
  info?: TestInfo;
  memoryHealthy?: boolean;
  memoryTimeoutMs?: number;
  portEpoch: number;
  prefix?: string;
  startupTimeoutMs?: number;
  workRoot?: string;
}

export interface M13ClientContext {
  client: PackagedClientHandle;
  dataDir: string;
  portEpoch: number;
  userDataDir: string;
  workRoot: string;
}

export async function launchM13Client(options: M13LaunchOptions): Promise<M13ClientContext> {
  await waitForM13PortsFree(options.portEpoch, "before launch", 30_000);
  const workRoot = options.workRoot ?? createPackagedTestDirectory(options.prefix ?? "m13-win-");
  const userDataDir = join(workRoot, "userData");
  const dataDir = join(workRoot, "data");
  mkdirSync(userDataDir, { recursive: true });
  mkdirSync(dataDir, { recursive: true });
  const client = await launchPackagedClient({
    skipWizard: true,
    portEpoch: options.portEpoch,
    startupTimeoutMs: options.startupTimeoutMs ?? 600_000,
    userDataDir,
    dataDir,
    windowSize: { width: 1_440, height: 960 },
  });
  await waitForPackagedReady(client, {
    environmentReady: options.environmentReady,
    info: options.info,
    memoryHealthy: options.memoryHealthy,
    memoryTimeoutMs: options.memoryTimeoutMs,
  });
  const directProxy = await packagedApi(client, "/api/proxy/settings", { method: "PUT", data: { defaultPolicy: "none" } });
  expect(directProxy.status, directProxy.text).toBe(200);
  return { client, dataDir, portEpoch: options.portEpoch, userDataDir, workRoot };
}

export async function closeM13Client(
  client: PackagedClientHandle | undefined,
  portEpoch?: number,
  verifyPorts = true,
): Promise<void> {
  if (!client) return;
  try { await client.close(); } catch (error) { console.error("M13 client close failed:", error); }
  if (portEpoch !== undefined && verifyPorts) {
    await waitForM13PortsFree(portEpoch, "after close", 20_000);
  }
}

export async function restartM13Client(
  context: M13ClientContext,
  options: {
    info?: TestInfo;
    memoryHealthy?: boolean;
    startupTimeoutMs?: number;
  } = {},
): Promise<PackagedClientHandle> {
  const { client, dataDir, portEpoch, userDataDir } = context;
  await closeM13Client(client, portEpoch, true);
  const next = await launchPackagedClient({
    skipWizard: true,
    portEpoch,
    startupTimeoutMs: options.startupTimeoutMs ?? 600_000,
    userDataDir,
    dataDir,
    windowSize: { width: 1_440, height: 960 },
  });
  await waitForPackagedReady(next, { info: options.info, memoryHealthy: options.memoryHealthy });
  const directProxy = await packagedApi(next, "/api/proxy/settings", { method: "PUT", data: { defaultPolicy: "none" } });
  expect(directProxy.status, directProxy.text).toBe(200);
  return next;
}

export async function disposeM13Work(
  context: M13ClientContext | undefined,
  servers: Array<{ stop(): Promise<void> }> = [],
  clientRef?: () => PackagedClientHandle | undefined,
): Promise<void> {
  const active = clientRef ? clientRef() : context?.client;
  await closeM13Client(active, context?.portEpoch, false).catch((error) => console.error("M13 cleanup close:", error));
  for (const server of servers) {
    await server.stop().catch((error) => console.error("M13 loopback server stop:", error));
  }
  if (context?.workRoot) {
    for (let attempt = 0; attempt < 5; attempt += 1) {
      try {
        rmSync(context.workRoot, { recursive: true, force: true, maxRetries: 8, retryDelay: 250 });
        break;
      } catch (error) {
        if (attempt === 4) console.error("M13 work root removal failed:", error);
        else await sleep(1_000);
      }
    }
  }
}

/** Configure the installed client through the first-run UI with a loopback or real model. */
export async function configureM13ModelThroughUi(
  client: PackagedClientHandle,
  creds: RealLlmCredentials,
  options: { thinkingLow?: boolean } = {},
): Promise<string> {
  const win = client.window;
  await win.waitForURL((url) => url.origin === client.apiOrigin, { timeout: 90_000 });
  await win.evaluate(() => {
    localStorage.setItem("sciencediscovery-desktop:locale", "zh-CN");
    localStorage.setItem("sciencediscovery-desktop:guide", "1");
  });
  await win.reload({ waitUntil: "domcontentloaded" });
  await configureModelThroughFirstRunUi(win, creds);
  const profileId = await readConfiguredModelProfileId(client, creds.model);
  if (options.thinkingLow) {
    await configureModelThinkingThroughSettingsUi(win, creds.model, "low");
  }
  await expect(win.getByRole("button", { name: "设置", exact: true })).toBeVisible({ timeout: 30_000 });
  return profileId;
}

export async function configureM13StubClient(
  client: PackagedClientHandle,
  stub: Pick<ScriptedOpenAiStub, "baseUrl" | "apiToken" | "model">,
): Promise<string> {
  return configureM13ModelThroughUi(client, {
    baseUrl: stub.baseUrl,
    model: stub.model,
    token: stub.apiToken,
  });
}

export async function configureM13RealClient(
  client: PackagedClientHandle,
  info: TestInfo,
): Promise<{ creds: RealLlmCredentials; profileId: string }> {
  const creds = requireRealLlmCredentials(info);
  const profileId = await configureM13ModelThroughUi(client, creds, { thinkingLow: true });
  return { creds, profileId };
}

export async function ensureInboxProject(client: PackagedClientHandle): Promise<{ id: string }> {
  const inbox = await packagedApi(client, "/api/inbox", { method: "POST" });
  expect(inbox.ok, `POST /api/inbox -> HTTP ${inbox.status}`).toBe(true);
  return inbox.body as { id: string };
}

export async function createM13Session(
  client: PackagedClientHandle,
  options: {
    approvalMode?: "always_allow" | "ask_for_dangerous" | "auto";
    enabledConnectorIds?: string[];
    modelId: string;
    projectId?: string;
    settingsOverrides?: JsonRecord;
    title?: string;
  },
): Promise<{ projectId: string; sessionId: string }> {
  const projectId = options.projectId ?? (await ensureInboxProject(client)).id;
  const created = await packagedApi<{ id: string }>(client, `/api/projects/${encodeURIComponent(projectId)}/sessions`, {
    data: {
      modelId: options.modelId,
      title: options.title ?? `M13 ${randomUUID().slice(0, 8)}`,
      ...(options.settingsOverrides ? { settingsOverrides: options.settingsOverrides } : {}),
      ...(options.approvalMode ? { approvalMode: options.approvalMode } : {}),
    },
    method: "POST",
  });
  expect(created.ok, `POST session -> HTTP ${created.status}: ${created.text.slice(0, 400)}`).toBe(true);
  const sessionId = (created.body as { id: string }).id;
  if (options.enabledConnectorIds !== undefined) {
    await replaceSessionSettings(client, sessionId, { enabledConnectorIds: options.enabledConnectorIds });
  }
  return { projectId, sessionId };
}

export async function replaceSessionSettings(
  client: PackagedClientHandle,
  sessionId: string,
  patch: JsonRecord,
): Promise<JsonRecord> {
  const current = await packagedApi(client, `/api/sessions/${encodeURIComponent(sessionId)}/settings`);
  expect(current.ok, `GET session settings -> HTTP ${current.status}`).toBe(true);
  const overrides = (current.body as { overrides?: JsonRecord }).overrides ?? {};
  const saved = await packagedApi(client, `/api/sessions/${encodeURIComponent(sessionId)}/settings`, {
    data: { ...overrides, ...patch },
    method: "PUT",
  });
  expect(saved.ok, `PUT session settings -> HTTP ${saved.status}: ${saved.text.slice(0, 400)}`).toBe(true);
  return saved.body as JsonRecord;
}

export async function setSessionApprovalMode(
  client: PackagedClientHandle,
  sessionId: string,
  approvalMode: "always_allow" | "ask_for_dangerous" | "auto",
): Promise<void> {
  const response = await packagedApi(client, `/api/sessions/${encodeURIComponent(sessionId)}`, {
    data: { approvalMode },
    method: "PATCH",
  });
  expect(response.ok, `PATCH session approvalMode -> HTTP ${response.status}: ${response.text.slice(0, 400)}`).toBe(true);
}

export async function cancelM13Run(
  client: PackagedClientHandle,
  sessionId: string,
  runId: string,
): Promise<void> {
  await packagedApi(client, `/api/sessions/${encodeURIComponent(sessionId)}/runs/${encodeURIComponent(runId)}/cancel`, {
    data: {},
    method: "POST",
    timeout: 15_000,
  }).catch(() => undefined);
}

export async function deleteM13Session(client: PackagedClientHandle, sessionId: string): Promise<void> {
  await packagedApi(client, `/api/sessions/${encodeURIComponent(sessionId)}`, {
    data: { confirmationId: sessionId },
    method: "DELETE",
    timeout: 15_000,
  }).catch(() => undefined);
}

export async function deleteM13Project(client: PackagedClientHandle, projectId: string): Promise<void> {
  await packagedApi(client, `/api/projects/${encodeURIComponent(projectId)}`, {
    data: { confirmationId: projectId },
    method: "DELETE",
    timeout: 15_000,
  }).catch(() => undefined);
}

export async function listM13Runs(client: PackagedClientHandle, sessionId: string): Promise<JsonRecord[]> {
  const response = await packagedApi<JsonRecord[]>(client, `/api/sessions/${encodeURIComponent(sessionId)}/runs`);
  expect(response.ok, `GET runs -> HTTP ${response.status}`).toBe(true);
  return Array.isArray(response.body) ? response.body : [];
}

export async function waitForRunTerminal(
  client: PackagedClientHandle,
  sessionId: string,
  runId: string,
  timeoutMs = 180_000,
): Promise<JsonRecord> {
  let run: JsonRecord | undefined;
  await waitUntil(async () => {
    run = (await listM13Runs(client, sessionId)).find((entry) => entry.id === runId);
    return run;
  }, (value) => Boolean(value && ["completed", "failed", "cancelled", "interrupted"].includes(String(value.status))),
  timeoutMs, 1_500, `run ${runId} did not reach a terminal state`);
  return run!;
}

export async function waitForRunStatus(
  client: PackagedClientHandle,
  sessionId: string,
  runId: string,
  status: string,
  timeoutMs = 120_000,
): Promise<JsonRecord> {
  let run: JsonRecord | undefined;
  await waitUntil(async () => {
    run = (await listM13Runs(client, sessionId)).find((entry) => entry.id === runId);
    return run;
  }, (value) => value?.status === status, timeoutMs, 1_000, `run ${runId} did not reach status ${status}`);
  return run!;
}

export async function startM13Run(
  client: PackagedClientHandle,
  sessionId: string,
  content: string,
): Promise<JsonRecord> {
  const response = await packagedApi(client, `/api/sessions/${encodeURIComponent(sessionId)}/runs`, {
    data: { content },
    method: "POST",
  });
  expect(response.ok, `POST run -> HTTP ${response.status}: ${response.text.slice(0, 400)}`).toBe(true);
  return response.body as JsonRecord;
}

/** Create a session through the real Desktop UI and select the configured model. */
export async function openM13SessionViaUi(
  client: PackagedClientHandle,
  modelProfileId: string,
): Promise<{ projectId: string; sessionId: string }> {
  const win = client.window;
  await openNewSessionThroughUi(win);
  await expect(win.getByRole("heading", { name: "ScienceDiscovery" })).toBeVisible({ timeout: 15_000 });
  await ensureModelSelectedInWindow(win, modelProfileId);
  const sessionId = await win.locator("main[data-session-id]").getAttribute("data-session-id");
  expect(sessionId, "the Desktop session view should name its session").toBeTruthy();
  const detail = await packagedApi(client, `/api/sessions/${encodeURIComponent(sessionId!)}`);
  expect(detail.ok, `GET session -> HTTP ${detail.status}`).toBe(true);
  return { projectId: String(detail.body.projectId), sessionId: sessionId! };
}

export async function sendM13PromptInUi(
  client: PackagedClientHandle,
  prompt: string,
  options: { requireFullAccess?: boolean; timeoutMs?: number } = {},
): Promise<JsonRecord> {
  const win = client.window;
  if (options.requireFullAccess) await ensureFullAccessPermission(win);
  const composer = win.locator("#composer-textarea");
  await expect(composer).toBeVisible({ timeout: 20_000 });
  await expect(composer).toBeEnabled({ timeout: 30_000 });
  const responsePromise = win.waitForResponse((response) => response.request().method() === "POST"
    && /\/api\/sessions\/[^/]+\/runs$/.test(new URL(response.url()).pathname), { timeout: options.timeoutMs ?? 60_000 });
  await composer.click();
  await composer.fill(prompt);
  await expect(composer).toHaveValue(prompt);
  await composer.press("Enter");
  const response = await responsePromise;
  expect(response.ok(), `POST run from composer -> HTTP ${response.status()}`).toBe(true);
  return await response.json() as JsonRecord;
}

export async function openSessionInUi(client: PackagedClientHandle, title: string): Promise<void> {
  const win = client.window;
  await win.reload({ waitUntil: "domcontentloaded" });
  const row = win.locator(".side-session-name", { hasText: title }).first();
  await expect(row, `session ${title} should be visible in the sidebar`).toBeVisible({ timeout: 30_000 });
  await row.click();
}

/** Upload bytes into a Session workspace through the packaged API. */
export async function uploadM13WorkspaceFile(
  client: PackagedClientHandle,
  sessionId: string,
  file: { buffer: Buffer | string; mimeType: string; name: string },
): Promise<JsonRecord> {
  const response = await client.window.request.fetch(
    `${client.apiOrigin}/api/sessions/${encodeURIComponent(sessionId)}/workspace/upload?conflict=rename`,
    {
      headers: { authorization: `Bearer ${client.apiToken}`, connection: "close" },
      method: "POST",
      multipart: {
        files: {
          buffer: typeof file.buffer === "string" ? Buffer.from(file.buffer, "utf8") : file.buffer,
          mimeType: file.mimeType,
          name: file.name,
        },
      },
      timeout: 60_000,
    },
  );
  const text = await response.text();
  expect(response.ok(), `workspace upload ${file.name} -> HTTP ${response.status()}: ${text.slice(0, 300)}`).toBe(true);
  return text ? JSON.parse(text) as JsonRecord : {};
}

/** Minimal PDF bytes that a workspace upload records as an application/pdf SourceFile. */
export function minimalPdfBytes(marker: string): Buffer {
  const body = `%PDF-1.4\n1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj\n2 0 obj<</Type/Pages/Kids[3 0 R]/Count 1>>endobj\n3 0 obj<</Type/Page/Parent 2 0 R/MediaBox[0 0 300 200]/Contents 4 0 R>>endobj\n4 0 obj<</Length 44>>stream\nBT /F1 12 Tf 20 100 Td (${marker}) Tj ET\nendstream endobj\ntrailer<</Root 1 0 R>>\n%%EOF\n`;
  return Buffer.from(body, "utf8");
}

export function listArtifacts(client: PackagedClientHandle, sessionId: string): Promise<ApiResult<JsonRecord[]>> {
  return packagedApi<JsonRecord[]>(client, `/api/sessions/${encodeURIComponent(sessionId)}/artifacts`);
}

export async function listArtifactVersions(
  client: PackagedClientHandle,
  sessionId: string,
  artifactId: string,
): Promise<JsonRecord[]> {
  const response = await packagedApi<JsonRecord[]>(client,
    `/api/sessions/${encodeURIComponent(sessionId)}/artifacts/${encodeURIComponent(artifactId)}/versions`);
  expect(response.ok, `GET artifact versions -> HTTP ${response.status}`).toBe(true);
  return Array.isArray(response.body) ? response.body : [];
}

export async function waitForReportArtifact(
  client: PackagedClientHandle,
  sessionId: string,
  name: string,
  timeoutMs = 120_000,
): Promise<{ artifact: JsonRecord; version: JsonRecord }> {
  let artifact: JsonRecord | undefined;
  await waitUntil(async () => {
    const response = await listArtifacts(client, sessionId);
    const rows = Array.isArray(response.body) ? response.body : [];
    artifact = rows.find((entry) => entry.logicalName === name || entry.name === name);
    return artifact;
  }, (value) => Boolean(value?.id), timeoutMs, 1_500, `report artifact ${name} was not declared`);
  const versions = await listArtifactVersions(client, sessionId, String(artifact!.id));
  const latest = [...versions].sort((left, right) => Number(left.version ?? 0) - Number(right.version ?? 0)).at(-1);
  if (!latest) throw new Error(`artifact ${artifact!.id} has no versions`);
  return { artifact: artifact!, version: latest };
}

export interface MemoryNodeRow {
  extra?: Record<string, unknown>;
  id: string;
  label: string;
  sessionId?: string;
  [key: string]: unknown;
}

export async function memorySubgraph(
  client: PackagedClientHandle,
  sessionId: string,
): Promise<{ edges: JsonRecord[]; nodes: MemoryNodeRow[]; reason?: string }> {
  const response = await packagedApi(client, `/api/memory/subgraph?session_id=${encodeURIComponent(sessionId)}`);
  expect(response.ok, `GET memory subgraph -> HTTP ${response.status}`).toBe(true);
  const body = response.body as { edges?: JsonRecord[]; nodes?: MemoryNodeRow[]; reason?: string };
  return { edges: body.edges ?? [], nodes: body.nodes ?? [], reason: body.reason };
}

export async function waitForMemoryNode(
  client: PackagedClientHandle,
  sessionId: string,
  predicate: (node: MemoryNodeRow) => boolean,
  label = "memory node",
  timeoutMs = 90_000,
): Promise<MemoryNodeRow> {
  let found: MemoryNodeRow | undefined;
  await waitUntil(async () => {
    const graph = await memorySubgraph(client, sessionId);
    found = graph.nodes.find(predicate);
    return found;
  }, (value) => Boolean(value), timeoutMs, 1_000, `${label} was not found in the memory graph`);
  return found!;
}

export async function listPermissionRequests(
  client: PackagedClientHandle,
  sessionId: string,
): Promise<JsonRecord[]> {
  const response = await packagedApi(client, `/api/permission-requests?sessionId=${encodeURIComponent(sessionId)}`);
  expect(response.ok, `GET permission requests -> HTTP ${response.status}`).toBe(true);
  return Array.isArray(response.body) ? response.body : [];
}

export async function listArtifactReviews(
  client: PackagedClientHandle,
  sessionId: string,
): Promise<JsonRecord[]> {
  const response = await packagedApi(client, `/api/sessions/${encodeURIComponent(sessionId)}/artifact-reviews`);
  expect(response.ok, `GET artifact reviews -> HTTP ${response.status}`).toBe(true);
  return Array.isArray(response.body) ? response.body : [];
}

export async function listReviewerAuditTasks(
  client: PackagedClientHandle,
  sessionId: string,
): Promise<JsonRecord[]> {
  const response = await packagedApi(client, `/api/sessions/${encodeURIComponent(sessionId)}/reviewer-audit-tasks`);
  expect(response.ok, `GET reviewer audit tasks -> HTTP ${response.status}`).toBe(true);
  return Array.isArray(response.body) ? response.body : [];
}

export async function listReviewFeedback(
  client: PackagedClientHandle,
  sessionId: string,
): Promise<JsonRecord[]> {
  const response = await packagedApi(client, `/api/sessions/${encodeURIComponent(sessionId)}/review-feedback`);
  expect(response.ok, `GET review feedback -> HTTP ${response.status}`).toBe(true);
  return Array.isArray(response.body) ? response.body : [];
}

export async function waitForReviewerTaskTerminal(
  client: PackagedClientHandle,
  sessionId: string,
  timeoutMs = 240_000,
): Promise<JsonRecord> {
  let task: JsonRecord | undefined;
  await waitUntil(async () => {
    const tasks = await listReviewerAuditTasks(client, sessionId);
    task = tasks.find((entry) => ["completed", "failed", "cancelled", "skipped"].includes(String(entry.status))) ?? task;
    return task;
  }, (value) => Boolean(value && ["completed", "failed", "cancelled", "skipped"].includes(String(value.status))),
  timeoutMs, 2_000, "reviewer audit task did not reach a terminal state");
  return task!;
}

/* ───────────────────────── scripted loopback OpenAI model ───────────────────────── */

export interface ScriptedToolResult {
  content: string;
  name?: string;
}

export interface ScriptedStubContext {
  body: JsonRecord;
  callIndex: number;
  messages: JsonRecord[];
  offeredToolSchemas: Record<string, JsonRecord>;
  offeredTools: string[];
  systemText: string;
  toolResults: ScriptedToolResult[];
  userText: string;
}

export interface ScriptedToolCall {
  arguments?: JsonRecord | string | ((context: ScriptedStubContext) => JsonRecord | string);
  name: string;
  rawArguments?: string;
}

export interface ScriptedOpenAiStep {
  delayMs?: number;
  empty?: boolean;
  fallbackText?: string;
  gate?: string;
  httpStatus?: number;
  malformed?: boolean;
  omitCompletion?: boolean;
  text?: string;
  toolCalls?: ScriptedToolCall[];
}

export interface ScriptedOpenAiCall {
  aborted?: boolean;
  callIndex: number;
  emittedTools: string[];
  endedAt?: number;
  messages: JsonRecord[];
  offeredTools: string[];
  startedAt: number;
  step?: ScriptedOpenAiStep;
  text?: string;
  toolResults: ScriptedToolResult[];
  unavailableTools: string[];
  userText: string;
}

export interface ScriptedOpenAiStub {
  apiToken: string;
  baseUrl: string;
  calls: ScriptedOpenAiCall[];
  clearScript(): void;
  errors: string[];
  model: string;
  releaseGate(name: string): void;
  setSteps(steps: ScriptedOpenAiStep[]): void;
  stop(): Promise<void>;
  waitForCall(predicate: (call: ScriptedOpenAiCall) => boolean, timeoutMs?: number, message?: string): Promise<ScriptedOpenAiCall>;
}

export function extractToolResults(messages: JsonRecord[]): ScriptedToolResult[] {
  const names = new Map<string, string>();
  const results: ScriptedToolResult[] = [];
  for (const message of messages) {
    for (const call of message.tool_calls ?? []) {
      if (call?.id && call?.function?.name) names.set(String(call.id), String(call.function.name));
    }
    if (message.role === "tool") {
      const content = typeof message.content === "string"
        ? message.content
        : Array.isArray(message.content)
          ? message.content.map((part: JsonRecord) => String(part?.text ?? "")).join("\n")
          : JSON.stringify(message.content ?? "");
      const name = typeof message.name === "string" ? message.name : names.get(String(message.tool_call_id ?? ""));
      results.push({ content, ...(name ? { name } : {}) });
    }
  }
  return results;
}

export function lastToolResult(messages: JsonRecord[], name: string): string | undefined {
  const results = extractToolResults(messages).filter((entry) => entry.name === name);
  return results.at(-1)?.content;
}

export function messageText(messages: JsonRecord[], role: string): string {
  return messages.filter((message) => message.role === role)
    .map((message) => typeof message.content === "string"
      ? message.content
      : Array.isArray(message.content)
        ? message.content.map((part: JsonRecord) => String(part?.text ?? "")).join("\n")
        : JSON.stringify(message.content ?? ""))
    .join("\n");
}

export function userMessageText(messages: JsonRecord[]): string {
  const users = messages.filter((message) => message.role === "user");
  return users.map((message) => {
    const raw = typeof message.content === "string" ? message.content : JSON.stringify(message.content ?? "");
    const envelope = /^[^\n{]{0,80}[:：]\s*(\{[\s\S]*\})\s*$/u.exec(raw);
    if (envelope) {
      try {
        const parsed = JSON.parse(envelope[1]!) as { content?: unknown };
        if (typeof parsed.content === "string") return parsed.content;
      } catch { /* plain user text */ }
    }
    return raw;
  }).join("\n");
}

/**
 * Local OpenAI-compatible model with scripted tool calls, delays, gates,
 * HTTP failures and malformed streams. The first-run probe and title/compaction
 * requests receive a plain reply and do not consume scripted steps.
 */
export async function startScriptedOpenAiStub(options: {
  apiToken?: string;
  fault?: { delayMs?: number; httpStatus?: number; malformed?: boolean; text?: string };
  model?: string;
  replyText?: string;
  selectStep?: (context: ScriptedStubContext) => ScriptedOpenAiStep | undefined;
  steps?: ScriptedOpenAiStep[];
} = {}): Promise<ScriptedOpenAiStub> {
  const model = options.model ?? "m13-win-scripted-model";
  const apiToken = options.apiToken ?? `m13-win-stub-${randomUUID()}`;
  const replyText = options.replyText ?? "M13_WIN_STUB_OK";
  const calls: ScriptedOpenAiCall[] = [];
  const errors: string[] = [];
  const gates = new Map<string, { promised: Promise<void>; release: () => void }>();
  const gate = (name: string) => {
    if (!gates.has(name)) {
      let release!: () => void;
      const promised = new Promise<void>((done) => { release = done; });
      gates.set(name, { promised, release });
    }
    return gates.get(name)!;
  };
  let sequence = 0;
  let stepIndex = 0;
  let toolCallSequence = 0;
  let dynamicSteps: ScriptedOpenAiStep[] | undefined;
  let dynamicStepIndex = 0;

  const server: Server = createServer(async (request, response) => {
    let aborted = false;
    const closed = new Promise<void>((done) => {
      response.once("close", () => { aborted = !response.writableEnded; done(); });
    });
    try {
      const url = request.url ?? "/";
      if (request.method === "GET" && url.endsWith("/models")) {
        response.writeHead(200, { "content-type": "application/json" });
        response.end(JSON.stringify({ object: "list", data: [{ id: model, object: "model" }] }));
        return;
      }
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(Buffer.from(chunk));
      const body = (chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : {}) as JsonRecord;
      const messages = Array.isArray(body.messages) ? body.messages as JsonRecord[] : [];
      const offeredTools = (Array.isArray(body.tools) ? body.tools as JsonRecord[] : [])
        .map((tool) => String(tool?.function?.name ?? tool?.name ?? "")).filter(Boolean);
      const offeredToolSchemas: Record<string, JsonRecord> = {};
      for (const tool of Array.isArray(body.tools) ? body.tools as JsonRecord[] : []) {
        const name = String(tool?.function?.name ?? tool?.name ?? "");
        if (name) offeredToolSchemas[name] = (tool?.function?.parameters ?? tool?.parameters ?? {}) as JsonRecord;
      }
      const callIndex = calls.length;
      const context: ScriptedStubContext = {
        body,
        callIndex,
        messages,
        offeredToolSchemas,
        offeredTools,
        systemText: messageText(messages, "system"),
        toolResults: extractToolResults(messages),
        userText: userMessageText(messages),
      };
      const call: ScriptedOpenAiCall = {
        callIndex,
        emittedTools: [],
        messages,
        offeredTools,
        startedAt: Date.now(),
        toolResults: context.toolResults,
        unavailableTools: [],
        userText: context.userText,
      };
      calls.push(call);
      const finishCall = () => { call.endedAt = Date.now(); if (aborted) call.aborted = true; };
      const writeChunk = (delta: JsonRecord, finishReason: string | null = null, usage?: JsonRecord) => {
        const payload: JsonRecord = {
          choices: [{ delta, finish_reason: finishReason, index: 0 }],
          created: 1,
          id: `chatcmpl-m13-${sequence}`,
          model: body.model ?? model,
          object: "chat.completion.chunk",
        };
        if (usage) payload.usage = usage;
        response.write(`data: ${JSON.stringify(payload)}\n\n`);
      };
      const plainReply = (text = "OK") => {
        sequence += 1;
        if (body.stream) {
          response.writeHead(200, { "cache-control": "no-cache", "content-type": "text/event-stream" });
          writeChunk({ content: text, role: "assistant" });
          writeChunk({}, "stop", { completion_tokens: 3, prompt_tokens: 10, total_tokens: 13 });
          response.end("data: [DONE]\n\n");
        } else {
          response.writeHead(200, { "content-type": "application/json" });
          response.end(JSON.stringify({
            choices: [{ finish_reason: "stop", index: 0, message: { content: text, role: "assistant" } }],
            created: 1,
            id: `chatcmpl-m13-${sequence}`,
            model: body.model ?? model,
            object: "chat.completion",
            usage: { completion_tokens: 3, prompt_tokens: 10, total_tokens: 13 },
          }));
        }
        finishCall();
      };

      if (options.fault) {
        if (options.fault.delayMs && options.fault.delayMs > 0) {
          await Promise.race([sleep(options.fault.delayMs), closed]);
          if (aborted) { finishCall(); return; }
        }
        if (options.fault.httpStatus) {
          response.writeHead(options.fault.httpStatus, { "content-type": "application/json" });
          response.end(JSON.stringify({ error: { message: `M13 scripted global HTTP ${options.fault.httpStatus}` } }));
          finishCall();
          return;
        }
        if (options.fault.malformed) {
          response.writeHead(200, { "cache-control": "no-cache", "content-type": "text/event-stream" });
          response.write("data: {\"choices\":[{\"delta\":");
          response.end();
          finishCall();
          return;
        }
        if (options.fault.text !== undefined) {
          plainReply(options.fault.text);
          return;
        }
      }

      if (!offeredTools.length) {
        plainReply();
        return;
      }

      let step = dynamicSteps ? dynamicSteps[dynamicStepIndex] : options.selectStep?.(context);
      if (step === undefined && options.steps && !dynamicSteps) step = options.steps[stepIndex];
      call.step = step;
      if (step === undefined) {
        plainReply(replyText);
        return;
      }

      let toolCalls = step.toolCalls ?? [];
      const missingTools = [...new Set(toolCalls.map((entry) => entry.name).filter((name) => !offeredTools.includes(name)))];
      if (missingTools.length > 0) {
        const query = `select:${missingTools.join(",")}`;
        const alreadySearched = messages.some((message) => (message.tool_calls ?? []).some((entry: JsonRecord) =>
          String(entry?.id ?? "").startsWith("m13disc-")
          && entry?.function?.arguments === JSON.stringify({ query })));
        if (offeredTools.includes("tool_search") && !alreadySearched) {
          // Ask Hyperbot to disclose the deferred schema; the scripted step is not consumed.
          sequence += 1;
          const discoveryId = `m13disc-${callIndex}`;
          if (body.stream) {
            response.writeHead(200, { "cache-control": "no-cache", "content-type": "text/event-stream" });
            writeChunk({ role: "assistant", tool_calls: [{
              function: { arguments: JSON.stringify({ query }), name: "tool_search" },
              id: discoveryId, index: 0, type: "function",
            }] });
            writeChunk({}, "tool_calls");
            response.end("data: [DONE]\n\n");
          } else {
            response.writeHead(200, { "content-type": "application/json" });
            response.end(JSON.stringify({
              choices: [{ finish_reason: "tool_calls", index: 0, message: { content: null, role: "assistant", tool_calls: [{
                function: { arguments: JSON.stringify({ query }), name: "tool_search" }, id: discoveryId, type: "function",
              }] } }],
              model: body.model ?? model, object: "chat.completion",
            }));
          }
          call.text = undefined;
          finishCall();
          return;
        }
        call.unavailableTools = missingTools;
        const fallback = step.fallbackText ?? `Tool unavailable in this run: ${missingTools.join(", ")}`;
        call.text = fallback;
        if (dynamicSteps) dynamicStepIndex += 1;
        else if (options.steps && options.selectStep === undefined) stepIndex += 1;
        if (body.stream) {
          response.writeHead(200, { "cache-control": "no-cache", "content-type": "text/event-stream" });
          writeChunk({ content: fallback, role: "assistant" });
          writeChunk({}, "stop");
          response.end("data: [DONE]\n\n");
        } else {
          response.writeHead(200, { "content-type": "application/json" });
          response.end(JSON.stringify({
            choices: [{ finish_reason: "stop", index: 0, message: { content: fallback, role: "assistant" } }],
            model: body.model ?? model, object: "chat.completion",
          }));
        }
        finishCall();
        return;
      }

      if (dynamicSteps) dynamicStepIndex += 1;
      else if (options.steps && options.selectStep === undefined) stepIndex += 1;

      if (step.httpStatus) {
        response.writeHead(step.httpStatus, { "content-type": "application/json" });
        response.end(JSON.stringify({ error: { message: `M13 scripted HTTP ${step.httpStatus}` } }));
        finishCall();
        return;
      }
      if (step.delayMs && step.delayMs > 0) await Promise.race([sleep(step.delayMs), closed]);
      if (step.gate) await Promise.race([gate(step.gate).promised, closed]);
      if (aborted) { finishCall(); return; }

      if (step.malformed) {
        response.writeHead(200, { "cache-control": "no-cache", "content-type": "text/event-stream" });
        response.write("data: {\"choices\":[{\"delta\":");
        response.end();
        finishCall();
        return;
      }

      const resolvedCalls: Array<{ arguments: string; id: string; name: string }> = [];
      for (const entry of toolCalls) {
        const raw = entry.rawArguments ?? (typeof entry.arguments === "function"
          ? JSON.stringify(entry.arguments(context))
          : typeof entry.arguments === "string"
            ? entry.arguments
            : JSON.stringify(entry.arguments ?? {}));
        toolCallSequence += 1;
        resolvedCalls.push({ arguments: raw, id: `m13call-${callIndex}-${resolvedCalls.length}-${toolCallSequence}`, name: entry.name });
      }
      call.emittedTools = resolvedCalls.map((entry) => entry.name);
      call.text = step.text;

      if (body.stream) {
        response.writeHead(200, { "cache-control": "no-cache", "content-type": "text/event-stream" });
        writeChunk({ role: "assistant" });
        if (resolvedCalls.length > 0) {
          writeChunk({
            tool_calls: resolvedCalls.map((entry, index) => ({
              function: { arguments: entry.arguments, name: entry.name },
              id: entry.id, index, type: "function",
            })),
          });
        }
        if (step.text && !step.empty) writeChunk({ content: step.text });
        if (step.omitCompletion) {
          response.end();
          finishCall();
          return;
        }
        writeChunk({}, resolvedCalls.length > 0 ? "tool_calls" : "stop", {
          completion_tokens: 10, prompt_tokens: 10, total_tokens: 20,
        });
        response.end("data: [DONE]\n\n");
      } else {
        response.writeHead(200, { "content-type": "application/json" });
        response.end(JSON.stringify({
          choices: [{
            finish_reason: resolvedCalls.length > 0 ? "tool_calls" : "stop",
            index: 0,
            message: {
              content: step.empty ? null : step.text ?? null,
              role: "assistant",
              ...(resolvedCalls.length > 0 ? { tool_calls: resolvedCalls.map((entry) => ({
                function: { arguments: entry.arguments, name: entry.name }, id: entry.id, type: "function",
              })) } : {}),
            },
          }],
          model: body.model ?? model, object: "chat.completion",
        }));
      }
      finishCall();
    } catch (error) {
      errors.push(error instanceof Error ? error.message : String(error));
      if (!response.headersSent) response.writeHead(500, { "content-type": "application/json" });
      response.end(JSON.stringify({ error: "M13 scripted model fixture error" }));
    }
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const address = server.address() as AddressInfo;
  return {
    apiToken,
    baseUrl: `http://127.0.0.1:${address.port}/v1`,
    calls,
    clearScript: () => {
      dynamicSteps = undefined;
      dynamicStepIndex = 0;
    },
    errors,
    model,
    releaseGate: (name: string) => gate(name).release(),
    setSteps: (steps: ScriptedOpenAiStep[]) => {
      dynamicSteps = steps;
      dynamicStepIndex = 0;
    },
    stop: async () => {
      for (const entry of gates.values()) entry.release();
      await new Promise<void>((resolve) => { server.close(() => resolve()); server.closeAllConnections(); });
    },
    waitForCall: async (predicate, timeoutMs = 120_000, message = "scripted model call was not observed") => {
      let found: ScriptedOpenAiCall | undefined;
      await waitUntil(async () => {
        found = calls.find(predicate);
        return found;
      }, (value) => Boolean(value), timeoutMs, 1_000, message);
      return found!;
    },
  };
}

/* ───────────────────────── loopback page / MCP / LLM Wiki ───────────────────────── */

export interface LoopbackPageServer {
  marker: string;
  origin: string;
  requests: Array<{ path: string }>;
  setDelayMs(ms: number): void;
  stop(): Promise<void>;
  url(path?: string): string;
}

export async function startLoopbackPageServer(options: { marker?: string } = {}): Promise<LoopbackPageServer> {
  const marker = options.marker ?? `M13_WIN_PAGE_${randomUUID()}`;
  let delayMs = 0;
  const requests: Array<{ path: string }> = [];
  const server = createServer(async (request, response) => {
    const url = new URL(request.url ?? "/", "http://127.0.0.1");
    requests.push({ path: url.pathname });
    if (url.pathname === "/slow") { await sleep(delayMs || 15_000); }
    if (url.pathname.startsWith("/status/")) {
      const code = Number(url.pathname.slice("/status/".length)) || 500;
      response.writeHead(Number.isInteger(code) ? code : 500, { "content-type": "text/plain" });
      response.end(`status ${code}`);
      return;
    }
    if (url.pathname === "/missing") {
      response.writeHead(404, { "content-type": "text/plain" });
      response.end("not found");
      return;
    }
    const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>M13 Loopback Page</title></head>`
      + `<body><main><h1>M13 Loopback Page</h1><p id="marker">${marker}</p>`
      + `<p>This page is served from 127.0.0.1 for the installed-client web evidence journey.</p></main></body></html>`;
    response.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    response.end(html);
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const address = server.address() as AddressInfo;
  const origin = `http://127.0.0.1:${address.port}`;
  return {
    marker,
    origin,
    requests,
    setDelayMs: (ms) => { delayMs = ms; },
    stop: async () => { await new Promise<void>((resolve) => { server.close(() => resolve()); server.closeAllConnections(); }); },
    url: (path = "/page") => `${origin}${path}`,
  };
}

export type LoopbackMcpMode = "ok" | "empty" | "malformed" | "handshake-malformed" | "rpc-error" | "credential-error" | "http429" | "http503" | "http406" | "timeout";

export interface LoopbackMcpServer {
  calls: Array<{ arguments: JsonRecord; name: string; tool: string }>;
  marker: string;
  origin: string;
  setMode(mode: LoopbackMcpMode): void;
  stop(): Promise<void>;
  toolsCalls(): Array<{ arguments: JsonRecord; name: string; tool: string }>;
  url: string;
}

export async function startLoopbackMcpServer(options: {
  marker?: string;
  mode?: LoopbackMcpMode;
  toolName?: string;
} = {}): Promise<LoopbackMcpServer> {
  const marker = options.marker ?? `M13_WIN_SOURCE_${randomUUID()}`;
  const toolName = options.toolName ?? "lookup";
  let mode: LoopbackMcpMode = options.mode ?? "ok";
  const calls: Array<{ arguments: JsonRecord; name: string; tool: string }> = [];
  const server: Server = createServer(async (request, response) => {
    if (request.method === "DELETE") { response.writeHead(200); response.end(); return; }
    if (request.method !== "POST") { response.writeHead(405); response.end(); return; }
    let raw = "";
    for await (const chunk of request) raw += String(chunk);
    const rpc = raw ? JSON.parse(raw) as { id?: unknown; method?: string; params?: JsonRecord } : {};
    if (rpc.id === undefined) { response.writeHead(202); response.end(); return; }
    if (mode === "handshake-malformed") {
      response.writeHead(200, { "content-type": "application/json" });
      response.end("{not-json");
      return;
    }
    const send = (result: unknown, headers: Record<string, string> = {}) => {
      if (response.destroyed) return;
      response.writeHead(200, { "content-type": "application/json", "mcp-session-id": "m13-loopback-session", ...headers });
      response.end(JSON.stringify({ id: rpc.id, jsonrpc: "2.0", result }));
    };
    if (rpc.method === "initialize") {
      send({ capabilities: { tools: {} }, protocolVersion: "2025-06-18", serverInfo: { name: "M13 loopback MCP", version: "1" } });
      return;
    }
    if (rpc.method === "tools/list") {
      send({ tools: [{
        description: "Look up a fixture record from the loopback MCP source.",
        inputSchema: { type: "object", properties: { query: { type: "string" } }, required: [] },
        name: toolName,
      }] });
      return;
    }
    if (rpc.method !== "tools/call") {
      response.writeHead(400); response.end(); return;
    }
    const tool = String(rpc.params?.name ?? toolName);
    const args = (rpc.params?.arguments ?? {}) as JsonRecord;
    calls.push({ arguments: args, name: String(rpc.params?.name ?? ""), tool });
    if (mode === "timeout") {
      await sleep(120_000);
      if (!response.destroyed) response.destroy();
      return;
    }
    if (mode === "http429" || mode === "http503" || mode === "http406") {
      const status = mode === "http429" ? 429 : mode === "http503" ? 503 : 406;
      response.writeHead(status, { "content-type": "application/json" });
      response.end(JSON.stringify({ error: "M13 loopback fault", status }));
      return;
    }
    if (mode === "malformed") {
      response.writeHead(200, { "content-type": "application/json" });
      response.end("{not-json");
      return;
    }
    if (mode === "rpc-error") {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ error: { code: -32602, message: "M13 loopback invalid params" }, id: rpc.id, jsonrpc: "2.0" }));
      return;
    }
    if (mode === "credential-error") {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({
        error: { code: -32001, message: `provider rejected credential ${String(request.headers.authorization ?? "none")}` },
        id: rpc.id,
        jsonrpc: "2.0",
      }));
      return;
    }
    if (mode === "empty") {
      send({ content: [{ text: "No matching records.", type: "text" }], structuredContent: { records: [] } });
      return;
    }
    send({
      content: [{ text: marker, type: "text" }],
      structuredContent: {
        records: [{
          identifier: marker,
          title: `M13 loopback record ${marker}`,
          url: `https://loopback.example.test/m13/${encodeURIComponent(marker)}`,
        }],
      },
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const address = server.address() as AddressInfo;
  const origin = `http://127.0.0.1:${address.port}`;
  return {
    calls,
    marker,
    origin,
    setMode: (next) => { mode = next; },
    stop: async () => { await new Promise<void>((resolve) => { server.close(() => resolve()); server.closeAllConnections(); }); },
    toolsCalls: () => calls,
    url: `${origin}/mcp`,
  };
}

export type LoopbackWikiMode = "ok" | "empty" | "error" | "slow" | "unreachable";

export interface LoopbackLlmWikiServer {
  calls: Array<{ authorizationPresent: boolean; method: string; path: string }>;
  marker: string;
  origin: string;
  pagePath: string;
  setMode(mode: LoopbackWikiMode): void;
  stop(): Promise<void>;
}

export async function startLoopbackLlmWikiServer(options: {
  marker?: string;
  mode?: LoopbackWikiMode;
  requireToken?: string;
} = {}): Promise<LoopbackLlmWikiServer> {
  const marker = options.marker ?? `M13_WIN_WIKI_${randomUUID()}`;
  const pagePath = "notes/M13 Overview.md";
  let mode: LoopbackWikiMode = options.mode ?? "ok";
  const calls: Array<{ authorizationPresent: boolean; method: string; path: string }> = [];
  const page = {
    content: `Fixture page body ${marker}`,
    page_id: pagePath,
    path: pagePath,
    source_refs: ["manual:m13-win"],
    sources: ["manual:m13-win"],
    summary: `Fixture wiki summary ${marker}`,
    title: `M13 Wiki ${marker}`,
  };
  const server: Server = createServer(async (request, response) => {
    const url = new URL(request.url ?? "/", "http://127.0.0.1");
    calls.push({
      authorizationPresent: Boolean(request.headers.authorization),
      method: request.method ?? "GET",
      path: url.pathname,
    });
    if (mode === "unreachable") {
      request.socket.destroy();
      return;
    }
    if (options.requireToken) {
      const given = request.headers.authorization;
      if (given !== `Bearer ${options.requireToken}`) {
        response.writeHead(401, { "content-type": "application/json" });
        response.end(JSON.stringify({ error: "unauthorized" }));
        return;
      }
    }
    if (mode === "slow") await sleep(15_000);
    if (mode === "error") {
      response.writeHead(500, { "content-type": "application/json" });
      response.end(JSON.stringify({ error: "fixture wiki failure" }));
      return;
    }
    for await (const _chunk of request) { /* consume body */ }
    const json = (body: unknown) => {
      if (response.destroyed) return;
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify(body));
    };
    if (request.method === "POST" && url.pathname === "/api/v1/query/structured") {
      json(mode === "empty" ? { sources: [] } : { sources: [{ ...page, relevance_score: 0.9 }] });
      return;
    }
    if (request.method === "POST" && url.pathname === "/api/v1/wiki/pages/batch") {
      json(mode === "empty" ? { missing: [pagePath], pages: [] } : { missing: [], pages: [page] });
      return;
    }
    if (request.method === "GET" && url.pathname.startsWith("/api/v1/wiki/")) {
      if (mode === "empty") {
        response.writeHead(404, { "content-type": "application/json" });
        response.end(JSON.stringify({ error: "not found" }));
      } else {
        json(page);
      }
      return;
    }
    response.writeHead(404, { "content-type": "application/json" });
    response.end(JSON.stringify({ error: "not found" }));
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const address = server.address() as AddressInfo;
  return {
    calls,
    marker,
    origin: `http://127.0.0.1:${address.port}`,
    pagePath,
    setMode: (next) => { mode = next; },
    stop: async () => { await new Promise<void>((resolve) => { server.close(() => resolve()); server.closeAllConnections(); }); },
  };
}

/* ───────────────────────── Hyperbot binding / secret scanning ───────────────────────── */

export interface HyperbotBindingPresence {
  exists: boolean;
  keys: string[];
  missing: string[];
}

const BINDING_KEYS = ["appId", "userId", "botId", "token", "gatewayToken", "ownerToken"] as const;

export function hyperbotBindingPath(dataDir: string): string {
  return join(dataDir, "hyperbot", "binding.json");
}

/** Presence-only view of the bundled binding file; never returns a value. */
export function readHyperbotBindingPresence(dataDir: string): HyperbotBindingPresence {
  const path = hyperbotBindingPath(dataDir);
  if (!existsSync(path)) return { exists: false, keys: [], missing: [...BINDING_KEYS] };
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8")) as JsonRecord;
    const keys = BINDING_KEYS.filter((key) => typeof parsed[key] === "string" && String(parsed[key]).length > 0);
    return { exists: true, keys, missing: BINDING_KEYS.filter((key) => !keys.includes(key)) };
  } catch {
    return { exists: true, keys: [], missing: [...BINDING_KEYS] };
  }
}

/** Internal read used only to make a direct authenticated/unauthenticated call; never print values. */
export function readHyperbotBindingInternal(dataDir: string): Record<string, string> | undefined {
  const path = hyperbotBindingPath(dataDir);
  if (!existsSync(path)) return undefined;
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8")) as JsonRecord;
    const out: Record<string, string> = {};
    for (const key of BINDING_KEYS) {
      if (typeof parsed[key] === "string" && parsed[key]) out[key] = parsed[key] as string;
    }
    return out;
  } catch {
    return undefined;
  }
}

export function assertNoSecretLeak(
  secrets: Array<string | undefined>,
  samples: Array<{ text: string; where: string }>,
): void {
  for (const secret of secrets) {
    if (!secret || secret.length < 6) continue;
    for (const sample of samples) {
      expect(sample.text.includes(secret), `${sample.where} must not expose a test credential`).toBe(false);
    }
  }
}

/** Scan text-like files under an isolated directory for a secret; binary/encrypted files are skipped. */
export function scanDirectoryForSecret(root: string, secrets: Array<string | undefined>): { files: number; hits: number } {
  const active = secrets.filter((value): value is string => Boolean(value && value.length >= 6));
  if (!active.length) return { files: 0, hits: 0 };
  let files = 0;
  let hits = 0;
  const pending = [root];
  while (pending.length) {
    const directory = pending.pop()!;
    for (const name of readdirSync(directory)) {
      const path = join(directory, name);
      let stat;
      try { stat = statSync(path); } catch { continue; }
      if (stat.isDirectory()) {
        pending.push(path);
        continue;
      }
      if (!stat.isFile() || stat.size > 2_000_000) continue;
      // The bundled Hyperbot binding is the credential's intentional home; it is
      // protected by the OS ACL and audited separately, never scanned as a leak.
      if (name === "binding.json") continue;
      if (/\.(sqlite|sqlite3|db|dll|exe|png|jpg|jpeg|gif|zip|gz|pdf|node|so|dylib)$/iu.test(name)) continue;
      let text: string;
      try {
        const raw = readFileSync(path);
        if (raw.includes(0)) continue;
        text = raw.toString("utf8");
      } catch { continue; }
      files += 1;
      if (active.some((secret) => text.includes(secret))) hits += 1;
    }
  }
  return { files, hits };
}

/** Read-only Windows ACL summary for the isolated data directory (never a secret). */
export function readAclSummary(path: string): string {
  if (process.platform !== "win32") return "non-windows";
  const result = spawnSync("icacls", [path], { encoding: "utf8", timeout: 15_000, windowsHide: true });
  const output = `${result.stdout ?? ""}${result.stderr ?? ""}`.trim();
  return output.split(/\r?\n/u).slice(0, 12).join("\n");
}

/* ───────────────────────── cited report seeding via scripted model ───────────────────────── */

export interface SeededCitedReport {
  artifact: JsonRecord;
  evidenceId: string;
  evidenceMarker: string;
  fileId: string;
  reportName: string;
  version: JsonRecord;
}

/**
 * Seed a cited Markdown report through the installed client's real HyperBot
 * pipeline: upload a PDF SourceFile, then drive the scripted model through
 * declare_evidence -> declare_claim -> write_file -> declare_artifact.
 */
export async function seedCitedReportThroughModel(options: {
  client: PackagedClientHandle;
  evidenceMarker?: string;
  info?: TestInfo;
  memoryHealthyRequired?: boolean;
  reportContent?: string;
  reportName?: string;
  sessionId: string;
  stub: ScriptedOpenAiStub;
}): Promise<SeededCitedReport> {
  const { client, sessionId, stub } = options;
  const reportName = options.reportName ?? "report.md";
  const evidenceMarker = options.evidenceMarker ?? `M13_WIN_EVIDENCE_${randomUUID()}`;
  const pdfName = `paper-${randomUUID().slice(0, 8)}.pdf`;
  await uploadM13WorkspaceFile(client, sessionId, {
    buffer: minimalPdfBytes(evidenceMarker),
    mimeType: "application/pdf",
    name: pdfName,
  });
  const fileId = `source_file:session:${sessionId}:${pdfName}`;
  // Wait until the fire-and-forget upload mirror is visible in the graph.
  await waitForMemoryNode(client, sessionId,
    (node) => node.label === "SourceFile" && (node.id === fileId || JSON.stringify(node).includes(fileId)),
    `uploaded SourceFile ${pdfName}`, 90_000);

  const reportContent = options.reportContent ?? [
    `# M13 Windows report`,
    ``,
    `The fixture evidence ${evidenceMarker} supports this statement [evidence1].`,
    ``,
  ].join("\n");
  const steps: ScriptedOpenAiStep[] = [
    {
      toolCalls: [{
        arguments: {
          confidence: "high",
          content: `Evidence ${evidenceMarker} extracted from the uploaded PDF.`,
          evidence_type: "literature",
          locator: "page 1",
          source_file_id: fileId,
          strength: "strong",
        },
        name: "declare_evidence",
      }],
    },
    {
      toolCalls: [{
        arguments: (context) => {
          const result = lastToolResult(context.messages, "declare_evidence") ?? "";
          const evidenceId = /"evidence(?:Id|_id)"\s*:\s*"([^"]+)"/u.exec(result)?.[1];
          if (!evidenceId) throw new Error("declare_evidence did not return an evidence id");
          return {
            cites_evidence_aliases: { evidence1: evidenceId },
            claim_type: "fact",
            confidence: "high",
            content: `The fixture evidence supports the report statement [evidence1].`,
            locator: "page 1",
          };
        },
        name: "declare_claim",
      }],
    },
    { toolCalls: [{ arguments: { content: reportContent, path: reportName }, name: "write_file" }] },
    { toolCalls: [{ arguments: { path: reportName }, name: "declare_artifact" }] },
    { text: "Report declared." },
  ];
  const scripted = startScriptedSteps(stub, steps);
  const run = await startM13Run(client, sessionId, "Write and declare the cited report.");
  try {
    const terminal = await waitForRunTerminal(client, sessionId, String(run.id), 240_000);
    expect(terminal.status, `cited-report run failed: ${String(terminal.error ?? "")}`).toBe("completed");
  } finally {
    scripted.dispose();
  }
  const skipped = stub.calls.find((call) => call.unavailableTools.length > 0);
  if (skipped) {
    if (options.info) {
      skipBlocked(options.info, `scripted model was not offered ${skipped.unavailableTools.join(", ")} in the installed client`);
    }
    throw new Error(`BLOCKED: scripted model was not offered ${skipped.unavailableTools.join(", ")} in the installed client`);
  }
  const { artifact, version } = await waitForReportArtifact(client, sessionId, reportName, 120_000);
  const evidence = await waitForMemoryNode(client, sessionId,
    (node) => node.label === "Evidence" && JSON.stringify(node).includes(evidenceMarker),
    "declared Evidence node", 90_000);
  return { artifact, evidenceId: String(evidence.id), evidenceMarker, fileId, reportName, version };
}

/**
 * Install a per-session scripted step list on a shared stub. The stub only has
 * one global script, so tests using this helper must run one model session at
 * a time (or supply their own selectStep for concurrent sessions).
 */
export function startScriptedSteps(stub: ScriptedOpenAiStub, steps: ScriptedOpenAiStep[]): { dispose(): void } {
  stub.setSteps(steps);
  return { dispose: () => stub.clearScript() };
}

/* ───────────────────────── settings restore helpers ───────────────────────── */

export interface WebSettingsSnapshot {
  deepseekEnabled?: boolean;
  fetchCacheTtlSeconds?: number;
  fetchProvider?: string;
  freeSearchEngines?: Record<string, boolean>;
  paidSearchProviders?: string[];
  proxyPolicy?: string;
  searchCacheTtlSeconds?: number;
}

export async function readWebSettings(client: PackagedClientHandle): Promise<JsonRecord> {
  const response = await packagedApi<JsonRecord>(client, "/api/web/settings");
  expect(response.ok, `GET /api/web/settings -> HTTP ${response.status}`).toBe(true);
  return response.body;
}

export function webSettingsPatchFrom(snapshot: JsonRecord): JsonRecord {
  const patch: JsonRecord = {};
  for (const key of ["deepseekEnabled", "fetchCacheTtlSeconds", "fetchProvider", "freeSearchEngines",
    "paidSearchProviders", "proxyPolicy", "searchCacheTtlSeconds"]) {
    if (snapshot[key] !== undefined) patch[key] = snapshot[key];
  }
  return patch;
}

export async function restoreWebSettings(
  client: PackagedClientHandle,
  baseline: JsonRecord,
  clearProviders: string[] = [],
): Promise<void> {
  const patch = webSettingsPatchFrom(baseline);
  const keys: Record<string, null> = {};
  for (const provider of clearProviders) keys[provider] = null;
  if (Object.keys(keys).length) patch.providerApiKeys = keys;
  if (!Object.keys(patch).length) return;
  await packagedApi(client, "/api/web/settings", { data: patch, method: "PUT" }).catch(() => undefined);
}

export async function openSettingsPage(client: PackagedClientHandle, group: string): Promise<void> {
  const win = client.window;
  const dialog = win.getByRole("dialog", { name: "设置", exact: true });
  if (group === "MCP 服务器") {
    // MCP is a first-class rail capability page, not an entry inside the settings directory.
    if (await dialog.isVisible().catch(() => false)) {
      await win.keyboard.press("Escape");
      await expect(dialog).toBeHidden({ timeout: 10_000 });
    }
    await win.getByRole("button", { name: "MCP", exact: true }).click();
    await expect(dialog).toBeVisible({ timeout: 20_000 });
    return;
  }
  await win.getByRole("button", { name: "设置", exact: true }).click();
  await expect(dialog).toBeVisible({ timeout: 20_000 });
  await dialog.getByRole("button", { name: group, exact: true }).click();
}

export async function closeSettingsPage(client: PackagedClientHandle): Promise<void> {
  const dialog = client.window.getByRole("dialog", { name: "设置", exact: true });
  if (await dialog.isVisible().catch(() => false)) await client.window.keyboard.press("Escape");
  await expect(dialog).toBeHidden({ timeout: 10_000 }).catch(() => undefined);
}

/* ───────────────────────────── M13 Windows case helpers ───────────────────────────── */

export function annotate(info: TestInfo, type: string, description: string): void {
  info.annotations.push({ type, description });
}

export function capabilityGated(info: TestInfo, reason: string): void {
  info.annotations.push({ type: "capability-gated", description: reason });
}

export function createM13UnicodeWorkRoot(prefix = "m13 中文 路径-"): string {
  const configuredRoot = process.platform === "win32" ? process.env.SD_E2E_TEMP_ROOT?.trim() : undefined;
  const root = configuredRoot || tmpdir();
  const directory = join(root, `${prefix}${randomUUID().slice(0, 8)}`);
  mkdirSync(join(directory, "userData"), { recursive: true });
  mkdirSync(join(directory, "data"), { recursive: true });
  return directory;
}

export async function m13Api<T = JsonRecord>(
  client: PackagedClientHandle,
  method: "DELETE" | "GET" | "PATCH" | "POST" | "PUT",
  path: string,
  data?: unknown,
  options: { headers?: Record<string, string>; timeout?: number } = {},
): Promise<ApiResult<T>> {
  return packagedApi<T>(client, path, {
    method,
    ...(data === undefined ? {} : { data }),
    ...(options.headers ? { headers: options.headers } : {}),
    ...(options.timeout ? { timeout: options.timeout } : {}),
  });
}

export async function m13ApiOk<T = JsonRecord>(
  client: PackagedClientHandle,
  method: "DELETE" | "GET" | "PATCH" | "POST" | "PUT",
  path: string,
  data?: unknown,
  options: { headers?: Record<string, string>; timeout?: number; label?: string } = {},
): Promise<T> {
  const response = await m13Api<T>(client, method, path, data, options);
  expect(response.ok, `${options.label ?? `${method} ${path}`} -> HTTP ${response.status}: ${response.text.slice(0, 400)}`).toBe(true);
  return response.body;
}

export async function m13GetSession(client: PackagedClientHandle, sessionId: string): Promise<JsonRecord> {
  return m13ApiOk(client, "GET", `/api/sessions/${encodeURIComponent(sessionId)}`);
}

export async function m13PatchSession(client: PackagedClientHandle, sessionId: string, data: JsonRecord): Promise<JsonRecord> {
  return m13ApiOk(client, "PATCH", `/api/sessions/${encodeURIComponent(sessionId)}`, data);
}

export async function m13SessionSettings(client: PackagedClientHandle, sessionId: string): Promise<JsonRecord> {
  return m13ApiOk(client, "GET", `/api/sessions/${encodeURIComponent(sessionId)}/settings`);
}

export async function m13PutSessionSettings(client: PackagedClientHandle, sessionId: string, patch: JsonRecord): Promise<JsonRecord> {
  return m13ApiOk(client, "PUT", `/api/sessions/${encodeURIComponent(sessionId)}/settings`, patch);
}

export async function m13GlobalSettings(client: PackagedClientHandle): Promise<JsonRecord> {
  return m13ApiOk(client, "GET", "/api/settings");
}

export async function m13PutGlobalSettings(client: PackagedClientHandle, patch: JsonRecord): Promise<JsonRecord> {
  return m13ApiOk(client, "PUT", "/api/settings", patch);
}

export async function m13SessionRuns(client: PackagedClientHandle, sessionId: string): Promise<JsonRecord[]> {
  const response = await m13Api<JsonRecord[]>(client, "GET", `/api/sessions/${encodeURIComponent(sessionId)}/runs`);
  expect(response.ok, `GET runs -> HTTP ${response.status}`).toBe(true);
  return Array.isArray(response.body) ? response.body : [];
}

export async function m13Run(client: PackagedClientHandle, sessionId: string, runId: string): Promise<JsonRecord> {
  return m13ApiOk(client, "GET", `/api/sessions/${encodeURIComponent(sessionId)}/runs/${encodeURIComponent(runId)}`);
}

export async function m13RunEvents(client: PackagedClientHandle, sessionId: string, runId: string): Promise<JsonRecord[]> {
  const response = await m13Api<JsonRecord[]>(client, "GET",
    `/api/sessions/${encodeURIComponent(sessionId)}/runs/${encodeURIComponent(runId)}/events`);
  expect(response.ok, `GET run events -> HTTP ${response.status}`).toBe(true);
  return Array.isArray(response.body) ? response.body : [];
}

function contentText(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content.map((part) => (part && typeof part === "object" && "text" in (part as JsonRecord))
      ? String((part as JsonRecord).text ?? "")
      : "").join("");
  }
  return "";
}

export async function m13AssistantText(client: PackagedClientHandle, sessionId: string): Promise<string> {
  const detail = await m13GetSession(client, sessionId);
  const messages = Array.isArray(detail.messages) ? detail.messages as JsonRecord[] : [];
  return messages.filter((message) => message.role === "assistant")
    .map((message) => contentText(message.content))
    .join("\n");
}

export async function m13WaitAssistantText(
  client: PackagedClientHandle,
  sessionId: string,
  predicate: (text: string) => boolean,
  timeoutMs = 240_000,
  label = "assistant answer",
): Promise<string> {
  let last = "";
  await waitUntil(async () => {
    last = await m13AssistantText(client, sessionId);
    return last;
  }, (text) => predicate(text), timeoutMs, 1_500, `${label} was not produced`);
  return last;
}

export interface M13DecisionPost {
  body?: JsonRecord;
  id: string;
}

export function watchM13PermissionDecisions(client: PackagedClientHandle): { dispose(): void; posts: M13DecisionPost[] } {
  const posts: M13DecisionPost[] = [];
  const handler = (request: Request): void => {
    if (request.method() !== "POST") return;
    let id: string | undefined;
    try {
      const match = /\/api\/permission-requests\/([^/]+)\/decision$/u.exec(new URL(request.url()).pathname);
      if (match?.[1]) id = decodeURIComponent(match[1]);
    } catch { return; }
    if (!id) return;
    let body: JsonRecord | undefined;
    try { body = request.postDataJSON() as JsonRecord; } catch { body = undefined; }
    posts.push({ ...(body === undefined ? {} : { body }), id });
  };
  client.window.on("request", handler);
  return { dispose: () => client.window.off("request", handler), posts };
}

export async function m13PermissionRequests(client: PackagedClientHandle, sessionId?: string): Promise<JsonRecord[]> {
  const query = sessionId ? `?sessionId=${encodeURIComponent(sessionId)}` : "";
  const response = await m13Api<JsonRecord[]>(client, "GET", `/api/permission-requests${query}`);
  expect(response.ok, `GET permission requests -> HTTP ${response.status}`).toBe(true);
  return Array.isArray(response.body) ? response.body : [];
}

export async function m13WaitPendingPermission(
  client: PackagedClientHandle,
  sessionId: string,
  predicate: (request: JsonRecord) => boolean,
  label = "pending permission request",
  timeoutMs = 240_000,
): Promise<JsonRecord> {
  let found: JsonRecord | undefined;
  await waitUntil(async () => {
    const requests = await m13PermissionRequests(client, sessionId);
    found = requests.find((request) => request.state === "pending" && predicate(request));
    return found;
  }, (value) => Boolean(value), timeoutMs, 1_000, `${label} was not observed`);
  return found!;
}

/** Approve every pending tool-permission request for the given Sessions until disposed. */
export function startM13PermissionAutoApproval(
  client: PackagedClientHandle,
  sessionIds: () => readonly string[],
  decision: "allow_matching" | "allow_once" = "allow_once",
): { readonly approved: number; dispose(): Promise<void> } {
  let running = true;
  let approved = 0;
  const decided = new Set<string>();
  const loop = (async () => {
    while (running) {
      for (const sessionId of sessionIds()) {
        let requests: JsonRecord[] = [];
        try { requests = await m13PermissionRequests(client, sessionId); } catch { continue; }
        for (const request of requests) {
          const id = String(request.id ?? "");
          if (!id || request.state !== "pending" || decided.has(id)) continue;
          decided.add(id);
          try {
            const result = await m13DecidePermission(client, id, decision);
            if (result.ok) approved += 1;
          } catch { /* the request may have been withdrawn with its run */ }
        }
      }
      await sleep(250);
    }
  })();
  return {
    get approved() { return approved; },
    dispose: async () => { running = false; await loop; },
  };
}

export async function m13WaitNoPendingPermissions(
  client: PackagedClientHandle,
  sessionId: string,
  timeoutMs = 60_000,
): Promise<JsonRecord[]> {
  let remaining: JsonRecord[] = [];
  await waitUntil(async () => {
    const requests = await m13PermissionRequests(client, sessionId);
    remaining = requests.filter((request) => request.state === "pending");
    return requests;
  }, (requests) => requests.filter((request) => request.state === "pending").length === 0,
  timeoutMs, 1_000, `pending permission requests remain: ${remaining.map((request) => String(request.id)).join(", ")}`);
  return m13PermissionRequests(client, sessionId);
}

export function m13DecidePermission(
  client: PackagedClientHandle,
  requestId: string,
  decision: "allow_matching" | "allow_once" | "deny",
): Promise<ApiResult<JsonRecord>> {
  return m13Api(client, "POST", `/api/permission-requests/${encodeURIComponent(requestId)}/decision`, { decision });
}

export async function m13ClickPermissionButton(
  client: PackagedClientHandle,
  cardText: string,
  buttonName: string,
  timeoutMs = 90_000,
): Promise<void> {
  const card = client.window.locator(".permission-card").filter({ hasText: cardText }).first();
  await expect(card, `permission card ${cardText}`).toBeVisible({ timeout: timeoutMs });
  const button = card.getByRole("button", { name: buttonName, exact: true });
  await expect(button, `permission button ${buttonName}`).toBeEnabled({ timeout: 30_000 });
  await button.click();
}

export async function m13ConfigurationRequests(client: PackagedClientHandle, sessionId: string): Promise<JsonRecord[]> {
  const body = await m13ApiOk<{ items?: JsonRecord[] }>(client, "GET",
    `/api/sessions/${encodeURIComponent(sessionId)}/configuration-requests`);
  return Array.isArray(body.items) ? body.items : [];
}

export async function m13WaitConfigurationRequest(
  client: PackagedClientHandle,
  sessionId: string,
  predicate: (request: JsonRecord) => boolean,
  label = "configuration request",
  timeoutMs = 240_000,
): Promise<JsonRecord> {
  let found: JsonRecord | undefined;
  await waitUntil(async () => {
    const items = await m13ConfigurationRequests(client, sessionId);
    found = items.find((item) => predicate(item) && ["awaiting_confirmation", "collecting_input"].includes(String(item.state)))
      ?? items.find(predicate);
    return found;
  }, (value) => Boolean(value), timeoutMs, 1_000, `${label} was not observed`);
  return found!;
}

export async function m13PreviewAndDecideConfiguration(
  client: PackagedClientHandle,
  sessionId: string,
  requestId: string,
  decision: "apply" | "dismiss",
): Promise<ApiResult<JsonRecord>> {
  const base = `/api/sessions/${encodeURIComponent(sessionId)}/configuration-requests/${encodeURIComponent(requestId)}`;
  const current = await m13ApiOk<JsonRecord>(client, "GET", base);
  if (!("capabilityId" in current)) {
    return m13Api(client, "POST", `${base}/decision`, { decision });
  }
  const values: JsonRecord = {};
  for (const field of Array.isArray(current.fields) ? current.fields as JsonRecord[] : []) {
    if (field && field.kind !== "credential" && field.value !== undefined && typeof field.id === "string") {
      values[field.id] = field.value;
    }
  }
  let view = current;
  let selectedOptionId: string | undefined;
  if (current.protocolVersion === 3) {
    const options = Array.isArray(current.options) ? current.options as JsonRecord[] : [];
    const wanted = decision === "apply" ? "persisted_apply" : "dismiss";
    const option = options.find((entry) => entry.available !== false && entry.kind === wanted);
    if (!option && decision === "apply") return m13Api(client, "POST", `${base}/decision`, { decision });
    selectedOptionId = typeof option?.id === "string" ? option.id : undefined;
    if (selectedOptionId && current.selectedOptionId === selectedOptionId && current.previewDigest
      && current.state === "awaiting_confirmation") {
      return m13Api(client, "POST", `${base}/decision`, {
        decision, previewDigest: current.previewDigest, revision: current.revision,
        ...(selectedOptionId ? { selectedOptionId } : {}),
      });
    }
  } else if (current.previewDigest && current.state === "awaiting_confirmation") {
    return m13Api(client, "POST", `${base}/decision`, {
      decision, previewDigest: current.previewDigest, revision: current.revision,
    });
  }
  const preview = await m13Api<JsonRecord>(client, "POST", `${base}/preview`, {
    expectedRevision: current.revision, values,
    ...(selectedOptionId ? { selectedOptionId } : {}),
  });
  if (!preview.ok) return preview;
  view = preview.body;
  return m13Api(client, "POST", `${base}/decision`, {
    decision,
    previewDigest: view.previewDigest,
    revision: view.revision,
    ...(selectedOptionId ? { selectedOptionId } : {}),
  });
}

export async function m13Artifacts(client: PackagedClientHandle, sessionId: string): Promise<JsonRecord[]> {
  const response = await m13Api<JsonRecord[]>(client, "GET", `/api/sessions/${encodeURIComponent(sessionId)}/artifacts`);
  expect(response.ok, `GET artifacts -> HTTP ${response.status}`).toBe(true);
  return Array.isArray(response.body) ? response.body : [];
}

export async function m13ArtifactVersions(
  client: PackagedClientHandle,
  sessionId: string,
  artifactId: string,
): Promise<JsonRecord[]> {
  return listArtifactVersions(client, sessionId, artifactId);
}

export async function m13ArtifactVersionContent(
  client: PackagedClientHandle,
  sessionId: string,
  versionId: string,
): Promise<ApiResult<string>> {
  const response = await client.window.request.fetch(
    `${client.apiOrigin}/api/sessions/${encodeURIComponent(sessionId)}/artifact-versions/${encodeURIComponent(versionId)}/content`,
    { headers: { authorization: `Bearer ${client.apiToken}`, connection: "close" }, timeout: 30_000 },
  );
  const text = await response.text();
  return { body: text as unknown as string, headers: {}, ok: response.ok(), status: response.status(), text };
}

export async function m13ArtifactVersionProvenance(
  client: PackagedClientHandle,
  sessionId: string,
  versionId: string,
): Promise<ApiResult<JsonRecord>> {
  return m13Api(client, "GET",
    `/api/sessions/${encodeURIComponent(sessionId)}/artifact-versions/${encodeURIComponent(versionId)}/provenance`);
}

export async function m13MemorySettings(client: PackagedClientHandle): Promise<JsonRecord> {
  return m13ApiOk(client, "GET", "/api/memory/settings");
}

export async function m13PutMemorySettings(client: PackagedClientHandle, patch: JsonRecord): Promise<JsonRecord> {
  return m13ApiOk(client, "PUT", "/api/memory/settings", patch);
}

export async function m13WaitMemoryStatus(
  client: PackagedClientHandle,
  info: TestInfo,
  wanted: (status: string) => boolean,
  timeoutMs = 240_000,
  label = "scientific memory status",
): Promise<string> {
  let status = "";
  try {
    await waitUntil(async () => {
      const settings = await m13MemorySettings(client);
      status = String(settings.memoryGraphStatus ?? "unknown");
      return status;
    }, wanted, timeoutMs, 2_000, `${label} did not settle`);
  } catch (error) {
    skipBlocked(info, `${label} unavailable (last=${status || "unknown"}): ${error instanceof Error ? error.message : String(error)}`);
  }
  annotate(info, "m13-memory-status", `${label}=${status}`);
  return status;
}

export async function m13EnableMemory(client: PackagedClientHandle, info: TestInfo): Promise<string> {
  const settings = await m13MemorySettings(client);
  if (settings.enabled !== true) await m13PutMemorySettings(client, { enabled: true, backend: "local" });
  return m13WaitMemoryStatus(client, info, (status) => status === "healthy", 240_000, "memory graph healthy");
}

export async function m13MemorySubgraph(
  client: PackagedClientHandle,
  sessionId: string,
): Promise<{ edges: JsonRecord[]; nodes: JsonRecord[]; reason?: string; truncated?: boolean }> {
  const response = await m13Api<JsonRecord>(client, "GET", `/api/memory/subgraph?session_id=${encodeURIComponent(sessionId)}`);
  expect(response.ok, `GET memory subgraph -> HTTP ${response.status}`).toBe(true);
  return {
    edges: Array.isArray(response.body.edges) ? response.body.edges as JsonRecord[] : [],
    nodes: Array.isArray(response.body.nodes) ? response.body.nodes as JsonRecord[] : [],
    ...(response.body.reason ? { reason: String(response.body.reason) } : {}),
    ...(response.body.truncated !== undefined ? { truncated: Boolean(response.body.truncated) } : {}),
  };
}

export async function m13DeleteMemoryNode(
  client: PackagedClientHandle,
  body: { node_id: string; node_type: string; session_id?: string },
): Promise<ApiResult<JsonRecord>> {
  return m13Api(client, "POST", "/api/memory/delete/node", body);
}

export async function m13ReviewerSettings(client: PackagedClientHandle): Promise<JsonRecord> {
  return m13ApiOk(client, "GET", "/api/reviewer-specialist/settings");
}

export async function m13PutReviewerSettings(client: PackagedClientHandle, patch: JsonRecord): Promise<JsonRecord> {
  return m13ApiOk(client, "PUT", "/api/reviewer-specialist/settings", patch);
}

export async function m13SessionReviewerSettings(client: PackagedClientHandle, sessionId: string): Promise<JsonRecord> {
  return m13ApiOk(client, "GET", `/api/sessions/${encodeURIComponent(sessionId)}/reviewer-specialist/settings`);
}

export async function m13PutSessionReviewerSettings(
  client: PackagedClientHandle,
  sessionId: string,
  patch: JsonRecord,
): Promise<JsonRecord> {
  return m13ApiOk(client, "PUT", `/api/sessions/${encodeURIComponent(sessionId)}/reviewer-specialist/settings`, patch);
}

export function m13RequestManualReview(
  client: PackagedClientHandle,
  sessionId: string,
  messageId: string = randomUUID(),
): Promise<ApiResult<JsonRecord>> {
  return m13Api(client, "POST", `/api/sessions/${encodeURIComponent(sessionId)}/reviewer-specialist/review`, { messageId });
}

export function m13CancelReview(client: PackagedClientHandle, sessionId: string): Promise<ApiResult<JsonRecord>> {
  return m13Api(client, "POST", `/api/sessions/${encodeURIComponent(sessionId)}/reviewer-specialist/cancel`, {});
}

export async function m13Reviews(client: PackagedClientHandle, sessionId: string): Promise<JsonRecord[]> {
  const response = await m13Api<JsonRecord[]>(client, "GET", `/api/sessions/${encodeURIComponent(sessionId)}/artifact-reviews`);
  expect(response.ok, `GET artifact reviews -> HTTP ${response.status}`).toBe(true);
  return Array.isArray(response.body) ? response.body : [];
}

export async function m13AuditTasks(client: PackagedClientHandle, sessionId: string): Promise<JsonRecord[]> {
  const response = await m13Api<JsonRecord[]>(client, "GET", `/api/sessions/${encodeURIComponent(sessionId)}/reviewer-audit-tasks`);
  expect(response.ok, `GET reviewer audit tasks -> HTTP ${response.status}`).toBe(true);
  return Array.isArray(response.body) ? response.body : [];
}

export async function m13ReviewFeedback(client: PackagedClientHandle, sessionId: string): Promise<JsonRecord[]> {
  const response = await m13Api<JsonRecord[]>(client, "GET", `/api/sessions/${encodeURIComponent(sessionId)}/review-feedback`);
  expect(response.ok, `GET review feedback -> HTTP ${response.status}`).toBe(true);
  return Array.isArray(response.body) ? response.body : [];
}

export async function m13WaitAuditTaskTerminal(
  client: PackagedClientHandle,
  sessionId: string,
  predicate: (task: JsonRecord) => boolean = () => true,
  timeoutMs = 600_000,
  label = "reviewer audit task",
): Promise<JsonRecord> {
  let task: JsonRecord | undefined;
  await waitUntil(async () => {
    const tasks = await m13AuditTasks(client, sessionId);
    task = tasks.filter(predicate).find((entry) => ["completed", "failed", "cancelled", "skipped", "superseded"].includes(String(entry.status)))
      ?? tasks.filter(predicate).at(-1);
    return task;
  }, (value) => Boolean(value && ["completed", "failed", "cancelled", "skipped", "superseded"].includes(String(value.status))),
  timeoutMs, 2_000, `${label} did not reach a terminal state`);
  return task!;
}

export async function m13McpSources(client: PackagedClientHandle): Promise<JsonRecord[]> {
  const response = await m13Api<JsonRecord[]>(client, "GET", "/api/mcp/sources");
  expect(response.ok, `GET MCP sources -> HTTP ${response.status}`).toBe(true);
  return Array.isArray(response.body) ? response.body : [];
}

export async function m13McpServers(client: PackagedClientHandle): Promise<JsonRecord[]> {
  const response = await m13Api<JsonRecord[]>(client, "GET", "/api/mcp/servers");
  expect(response.ok, `GET MCP servers -> HTTP ${response.status}`).toBe(true);
  return Array.isArray(response.body) ? response.body : [];
}

export async function m13McpInvocations(client: PackagedClientHandle, sessionId: string): Promise<JsonRecord[]> {
  const response = await m13Api<JsonRecord[]>(client, "GET", `/api/sessions/${encodeURIComponent(sessionId)}/mcp/invocations`);
  expect(response.ok, `GET MCP invocations -> HTTP ${response.status}`).toBe(true);
  return Array.isArray(response.body) ? response.body : [];
}

export async function m13SaveCustomMcp(client: PackagedClientHandle, input: JsonRecord): Promise<JsonRecord> {
  return m13ApiOk(client, "POST", "/api/mcp/servers", input);
}

export async function m13UpdateCustomMcp(client: PackagedClientHandle, id: string, input: JsonRecord): Promise<JsonRecord> {
  return m13ApiOk(client, "PUT", `/api/mcp/servers/${encodeURIComponent(id)}`, input);
}

export function m13TestCustomMcp(client: PackagedClientHandle, id: string): Promise<ApiResult<JsonRecord>> {
  return m13Api(client, "POST", `/api/mcp/servers/${encodeURIComponent(id)}/test`, {});
}

export function m13DeleteCustomMcp(client: PackagedClientHandle, id: string): Promise<ApiResult<JsonRecord>> {
  return m13Api(client, "DELETE", `/api/mcp/servers/${encodeURIComponent(id)}`);
}

export async function m13ReloadMcpSources(client: PackagedClientHandle): Promise<JsonRecord> {
  return m13ApiOk(client, "POST", "/api/mcp/sources/reload", {});
}

export async function m13WikiSettings(client: PackagedClientHandle): Promise<JsonRecord> {
  return m13ApiOk(client, "GET", "/api/mcp/llm-wiki/settings");
}

export function m13PutWikiSettings(client: PackagedClientHandle, body: JsonRecord): Promise<ApiResult<JsonRecord>> {
  return m13Api(client, "PUT", "/api/mcp/llm-wiki/settings", body);
}

export function m13CustomMcpInput(options: {
  enabled?: boolean;
  name: string;
  url: string;
}): JsonRecord {
  return {
    args: [],
    authMode: "headers",
    command: "",
    cwd: "",
    description: `M13 loopback MCP ${options.name}`,
    enabled: options.enabled ?? true,
    env: {},
    headers: {},
    name: options.name,
    timeoutSeconds: 30,
    transport: "http",
    url: options.url,
  };
}

function customMcpLocalToolId(name: string): string {
  return `${name.replace(/[^A-Za-z0-9_]/g, "_").slice(0, 27)}_${createHash("sha256").update(name).digest("hex").slice(0, 8)}`;
}

export function m13CustomMcpToolEntry(server: JsonRecord, preferred?: string): { id: string; name: string } {
  const tools = Array.isArray(server.tools) ? server.tools as JsonRecord[] : [];
  const tool = tools.find((entry) => entry.name === preferred) ?? tools[0];
  if (!tool) throw new Error("custom MCP server has no discovered tools yet");
  const name = String(tool.name ?? preferred ?? "lookup");
  const id = typeof tool.id === "string" && tool.id ? tool.id : customMcpLocalToolId(name);
  return { id, name };
}

export function m13CustomMcpToolName(serverId: string, toolId: string): string {
  return `mcp__${serverId}__${toolId}`;
}

export async function m13PutWebSettings(client: PackagedClientHandle, patch: JsonRecord): Promise<JsonRecord> {
  return m13ApiOk(client, "PUT", "/api/web/settings", patch);
}

export async function m13HyperbotSearchGateway(
  client: PackagedClientHandle,
  body: JsonRecord,
  token: string | undefined,
): Promise<ApiResult<JsonRecord>> {
  const response = await client.window.request.fetch(
    `${client.apiOrigin}/internal/hyperbot-search/v1/tools/search`,
    {
      data: body,
      headers: {
        connection: "close",
        "content-type": "application/json",
        ...(token === undefined ? {} : { authorization: `Bearer ${token}` }),
      },
      method: "POST",
      timeout: 60_000,
    },
  );
  const text = await response.text();
  let parsed: JsonRecord = {};
  try { parsed = text ? JSON.parse(text) as JsonRecord : {}; } catch { parsed = {}; }
  const headers: Record<string, string> = {};
  for (const [key, value] of Object.entries(response.headers())) headers[key.toLowerCase()] = String(value);
  return { body: parsed, headers, ok: response.ok(), status: response.status(), text };
}

export interface M13HyperbotStatus {
  botId?: string;
  configured?: boolean;
  enabled?: boolean;
  error?: string;
  hasGatewayToken?: boolean;
  hasOwnerToken?: boolean;
  hasToken?: boolean;
  missing?: string[];
  modelRoute?: string;
  url?: string;
  [key: string]: unknown;
}

export async function m13HyperbotConnection(client: PackagedClientHandle): Promise<M13HyperbotStatus> {
  return m13ApiOk<M13HyperbotStatus>(client, "GET", "/api/hyperbot/connection");
}

export const M13_HYPERBOT_MEMORY_TOOLS = ["propose_bot_memory", "revise_bot_memory"] as const;

export interface M13HyperbotContext {
  binding: Record<string, string>;
  status: M13HyperbotStatus;
  url: string;
}

/** Read the bundled binding internally; values are only used for authenticated calls. */
export function m13HyperbotBindingSecrets(dataDir: string): string[] {
  const binding = readHyperbotBindingInternal(dataDir);
  if (!binding) return [];
  return [binding.token, binding.ownerToken, binding.gatewayToken].filter((value): value is string => Boolean(value));
}

export async function m13HyperbotRequest<T = JsonRecord>(
  client: PackagedClientHandle,
  context: M13HyperbotContext,
  options: { data?: unknown; method?: string; path: string; timeout?: number; token: "app" | "owner" },
): Promise<ApiResult<T>> {
  const token = options.token === "owner" ? context.binding.ownerToken : context.binding.token;
  if (!token) throw new Error(`Hyperbot ${options.token} credential is unavailable`);
  const response = await client.window.request.fetch(`${context.url.replace(/\/$/u, "")}${options.path}`, {
    method: options.method ?? "GET",
    headers: {
      authorization: `Bearer ${token}`,
      connection: "close",
      ...(options.data === undefined ? {} : { "content-type": "application/json" }),
    },
    ...(options.data === undefined ? {} : { data: options.data as JsonRecord }),
    timeout: options.timeout ?? 30_000,
  });
  const text = await response.text();
  let body: any = {};
  if (text) { try { body = JSON.parse(text); } catch { body = {}; } }
  const headers: Record<string, string> = {};
  for (const [key, value] of Object.entries(response.headers())) headers[key.toLowerCase()] = String(value);
  return { body: body as T, headers, ok: response.ok(), status: response.status(), text };
}

/** Gate the Bot-memory journeys on the bundled HyperBot connection, owner credential and Bot tools. */
export async function requireM13HyperbotMemory(
  client: PackagedClientHandle,
  dataDir: string,
  info: TestInfo,
  options: { requireApproveTools?: boolean } = {},
): Promise<M13HyperbotContext> {
  const status = await m13HyperbotConnection(client);
  if (!status.enabled) skipBlocked(info, "Hyperbot executor is not enabled on this installation");
  if (status.error) skipBlocked(info, `Hyperbot connection is invalid: ${status.error}`);
  if (!status.configured) skipBlocked(info, `Hyperbot connection is incomplete: missing ${(status.missing ?? []).join(", ") || "unknown"}`);
  if (!status.hasOwnerToken) skipBlocked(info, "Hyperbot owner credential is not configured; Bot memory approvals cannot be bridged");
  if (!status.botId) skipBlocked(info, "Hyperbot Bot binding (botId) is not configured");
  if (!status.url) skipBlocked(info, "Hyperbot connection URL is not exposed");
  const binding = readHyperbotBindingInternal(dataDir);
  if (!binding || ["appId", "userId", "botId", "token", "gatewayToken", "ownerToken"].some((key) => !binding[key])) {
    skipBlocked(info, "Hyperbot binding.json is incomplete in the isolated data directory");
  }
  const context: M13HyperbotContext = { binding: binding!, status, url: status.url! };
  const tools = await m13HyperbotRequest<JsonRecord[]>(client, context, {
    path: `/v1/bots/${encodeURIComponent(String(status.botId))}/tools`,
    token: "app",
  });
  if (!tools.ok || !Array.isArray(tools.body)) {
    skipBlocked(info, `could not read the Bot tool grants (HTTP ${tools.status})`);
  }
  const enabled = new Set(tools.body.filter((tool) => tool?.enabled === true).map((tool) => String(tool.name)));
  const required = options.requireApproveTools === false ? [] : [...M13_HYPERBOT_MEMORY_TOOLS];
  const missing = required.filter((name) => !enabled.has(name));
  if (missing.length) {
    let changed = true;
    for (const name of missing) {
      const updated = await m13HyperbotRequest(client, context, {
        data: { enabled: true },
        method: "PUT",
        path: `/v1/bots/${encodeURIComponent(String(status.botId))}/tools/${encodeURIComponent(name)}`,
        token: "app",
      });
      if (!updated.ok) changed = false;
    }
    if (!changed) skipBlocked(info, `Bot memory tools are not granted and could not be enabled: ${missing.join(", ")}`);
    annotate(info, "m13-hyperbot-grants", `enabled ${missing.join(", ")} on the isolated Bot`);
  }
  const capture = await m13HyperbotRequest<{ enabled?: boolean }>(client, context, {
    path: `/v1/bots/${encodeURIComponent(String(status.botId))}/memory-capture`,
    token: "app",
  });
  if (capture.ok && capture.body?.enabled !== true) {
    const updated = await m13HyperbotRequest(client, context, {
      data: { enabled: true },
      method: "PUT",
      path: `/v1/bots/${encodeURIComponent(String(status.botId))}/memory-capture`,
      token: "owner",
    });
    if (!updated.ok) skipBlocked(info, `Bot memory capture is off and could not be enabled (HTTP ${updated.status})`);
  }
  annotate(info, "m13-hyperbot-capability", `bot=${String(status.botId)} owner=present capture=${capture.ok ? String(capture.body?.enabled ?? "unknown") : "unreadable"}`);
  return context;
}

export async function m13HyperbotTools(client: PackagedClientHandle, context: M13HyperbotContext): Promise<JsonRecord[]> {
  const response = await m13HyperbotRequest<JsonRecord[]>(client, context, {
    path: `/v1/bots/${encodeURIComponent(String(context.status.botId))}/tools`,
    token: "app",
  });
  expect(response.ok, `GET Hyperbot Bot tools -> HTTP ${response.status}`).toBe(true);
  return Array.isArray(response.body) ? response.body : [];
}

export async function m13HyperbotSetTool(
  client: PackagedClientHandle,
  context: M13HyperbotContext,
  name: string,
  enabled: boolean,
): Promise<ApiResult<JsonRecord>> {
  return m13HyperbotRequest(client, context, {
    data: { enabled },
    method: "PUT",
    path: `/v1/bots/${encodeURIComponent(String(context.status.botId))}/tools/${encodeURIComponent(name)}`,
    token: "app",
  });
}

export async function m13HyperbotMemories(client: PackagedClientHandle, context: M13HyperbotContext): Promise<JsonRecord[]> {
  const response = await m13HyperbotRequest<unknown>(client, context, {
    path: `/v1/bots/${encodeURIComponent(String(context.status.botId))}/memories`,
    token: "app",
  });
  expect(response.ok, `GET Hyperbot Bot memories -> HTTP ${response.status}`).toBe(true);
  const body = response.body as unknown;
  if (Array.isArray(body)) return body as JsonRecord[];
  if (body && typeof body === "object") {
    const record = body as JsonRecord;
    if (Array.isArray(record.memories)) return record.memories as JsonRecord[];
    if (Array.isArray(record.notes)) return record.notes as JsonRecord[];
    if (Array.isArray(record.items)) return record.items as JsonRecord[];
  }
  return [];
}

export async function m13HyperbotMemoryTexts(client: PackagedClientHandle, context: M13HyperbotContext): Promise<string[]> {
  const memories = await m13HyperbotMemories(client, context);
  return memories.map((memory) => {
    for (const key of ["text", "content", "note", "value"]) {
      if (typeof memory[key] === "string") return String(memory[key]);
    }
    return JSON.stringify(memory);
  });
}

export async function m13HyperbotSetMemoryCapture(
  client: PackagedClientHandle,
  context: M13HyperbotContext,
  enabled: boolean,
): Promise<ApiResult<JsonRecord>> {
  // memory-capture is a human-owner setting (HyperBot returns 403 human_required
  // for the app credential); the desktop UI acts with the owner credential.
  return m13HyperbotRequest(client, context, {
    data: { enabled },
    method: "PUT",
    path: `/v1/bots/${encodeURIComponent(String(context.status.botId))}/memory-capture`,
    token: "owner",
  });
}

export async function m13HyperbotActions(
  client: PackagedClientHandle,
  context: M13HyperbotContext,
  runId?: string,
): Promise<JsonRecord[]> {
  const response = await m13HyperbotRequest<JsonRecord[]>(client, context, {
    path: `/v1/actions${runId ? `?runId=${encodeURIComponent(runId)}` : ""}`,
    token: "owner",
  });
  expect(response.ok, `GET Hyperbot actions -> HTTP ${response.status}`).toBe(true);
  return Array.isArray(response.body) ? response.body : [];
}

export async function m13HyperbotResolveAction(
  client: PackagedClientHandle,
  context: M13HyperbotContext,
  actionId: string,
  decision: "approve" | "deny",
  token: "app" | "owner" = "owner",
): Promise<ApiResult<JsonRecord>> {
  return m13HyperbotRequest(client, context, {
    data: { decision },
    method: "POST",
    path: `/v1/actions/${encodeURIComponent(actionId)}/resolve`,
    token,
  });
}

export async function m13CreateStubModelProfile(
  client: PackagedClientHandle,
  stub: Pick<ScriptedOpenAiStub, "apiToken" | "baseUrl" | "model">,
  name = `M13 scripted model ${randomUUID().slice(0, 8)}`,
): Promise<string> {
  const created = await m13ApiOk<{ id?: string }>(client, "POST", "/api/models", {
    apiProtocol: "openai-chat-completions",
    apiToken: stub.apiToken,
    apiVariant: "openai",
    baseUrl: stub.baseUrl,
    model: stub.model,
    name,
  });
  expect(created.id, "created model profile must have an id").toBeTruthy();
  return String(created.id);
}

export async function m13DeleteModelProfile(client: PackagedClientHandle, id: string): Promise<void> {
  await m13Api(client, "DELETE", `/api/models/${encodeURIComponent(id)}`).catch(() => undefined);
}

export async function seedPlainReportThroughModel(options: {
  client: PackagedClientHandle;
  content?: string;
  info?: TestInfo;
  newArtifact?: boolean;
  reportName?: string;
  sessionId: string;
  stub: ScriptedOpenAiStub;
}): Promise<{ artifact: JsonRecord; reportName: string; version: JsonRecord }> {
  const { client, sessionId, stub } = options;
  const reportName = options.reportName ?? "report.md";
  const marker = `M13_WIN_REPORT_${randomUUID()}`;
  const content = options.content ?? `# M13 Windows report\n\nMarker ${marker}.\n`;
  const steps: ScriptedOpenAiStep[] = [
    { toolCalls: [{ arguments: { content, path: reportName }, name: "write_file" }] },
    { toolCalls: [{ arguments: { ...(options.newArtifact ? { new_artifact: true } : {}), path: reportName }, name: "declare_artifact" }] },
    { text: "Report declared." },
  ];
  const scripted = startScriptedSteps(stub, steps);
  const run = await startM13Run(client, sessionId, "Write and declare the report.");
  try {
    const terminal = await waitForRunTerminal(client, sessionId, String(run.id), 240_000);
    expect(terminal.status, `report run failed: ${String(terminal.error ?? "")}`).toBe("completed");
  } finally {
    scripted.dispose();
  }
  const skipped = stub.calls.find((call) => call.unavailableTools.length > 0);
  if (skipped) {
    if (options.info) {
      skipBlocked(options.info, `scripted model was not offered ${skipped.unavailableTools.join(", ")} in the installed client`);
    }
    throw new Error(`BLOCKED: scripted model was not offered ${skipped.unavailableTools.join(", ")}`);
  }
  const { artifact, version } = await waitForReportArtifact(client, sessionId, reportName, 120_000);
  return { artifact, reportName, version };
}

export async function m13AssertNoSecretLeak(
  client: PackagedClientHandle,
  dataDir: string,
  secrets: Array<string | undefined>,
  extraTexts: Array<{ text: string; where: string }> = [],
): Promise<{ files: number; hits: number }> {
  const bodyText = await client.window.locator("body").innerText().catch(() => "");
  const html = await client.window.content().catch(() => "");
  const samples = [
    { text: bodyText, where: "desktop screen text" },
    { text: html, where: "desktop DOM" },
    ...extraTexts,
  ];
  assertNoSecretLeak(secrets, samples);
  const scan = scanDirectoryForSecret(dataDir, secrets);
  expect(scan.hits, `isolated data directory must not store a scanned test credential in plaintext (${scan.files} text files)`).toBe(0);
  return scan;
}

function findFiles(root: string, predicate: (name: string) => boolean, limit = 500): string[] {
  const found: string[] = [];
  const pending = [root];
  while (pending.length && found.length < limit) {
    const directory = pending.pop()!;
    let names: string[];
    try { names = readdirSync(directory); } catch { continue; }
    for (const name of names) {
      const path = join(directory, name);
      let stat;
      try { stat = statSync(path); } catch { continue; }
      if (stat.isDirectory()) pending.push(path);
      else if (stat.isFile() && predicate(name)) found.push(path);
    }
  }
  return found;
}

export function m13FindFile(root: string, predicate: (name: string) => boolean): string | undefined {
  return findFiles(root, predicate, 1)[0];
}

/** Stop the process listening on one loopback port owned by this isolated epoch. */
export function m13StopLoopbackListener(port: number, info?: TestInfo): { port: number; stopped: boolean; detail: string } {
  if (process.platform !== "win32") return { detail: "non-windows", port, stopped: false };
  const script = `$conn = Get-NetTCPConnection -State Listen -LocalPort ${port} -ErrorAction SilentlyContinue | Select-Object -First 1
if (-not $conn) { Write-Output 'NO_LISTENER'; exit 0 }
$pidValue = $conn.OwningProcess
$proc = Get-CimInstance Win32_Process -Filter "ProcessId = $pidValue"
Write-Output ("TARGET pid={0} name={1} path={2}" -f $pidValue, $proc.Name, $proc.ExecutablePath)
& taskkill.exe /PID $pidValue /T /F | Out-String | Write-Output
exit 0`;
  const encoded = Buffer.from(script, "utf16le").toString("base64");
  const result = spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-EncodedCommand", encoded], {
    encoding: "utf8",
    timeout: 30_000,
    windowsHide: true,
  });
  const detail = `${result.stdout ?? ""}${result.stderr ?? ""}`.trim().split(/\r?\n/u).slice(0, 4).join(" | ");
  const stopped = Boolean(result.stdout && !result.stdout.includes("NO_LISTENER") && result.status === 0);
  if (info) annotate(info, "m13-sidecar-stop", `port=${port} stopped=${stopped} ${detail}`);
  return { detail, port, stopped };
}

/** Hold an exclusive Windows share lock on one file for the requested duration. */
export function m13HoldExclusiveFileLock(path: string, durationMs: number): { child: ReturnType<typeof spawn>; encodedPath: string } {
  const base64 = Buffer.from(path, "utf8").toString("base64");
  const script = `$p = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${base64}'))
$cfg = [System.IO.FileStreamOptions]::new()
try {
  $stream = [System.IO.File]::Open($p, [System.IO.FileMode]::Open, [System.IO.FileAccess]::ReadWrite, [System.IO.FileShare]::None)
  Write-Output 'LOCKED'
  Start-Sleep -Milliseconds ${Math.max(1_000, Math.floor(durationMs))}
  $stream.Close()
} catch {
  Write-Output ('LOCK_FAILED ' + $_.Exception.Message)
}`;
  const encoded = Buffer.from(script, "utf16le").toString("base64");
  const child = spawn("powershell.exe", ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-EncodedCommand", encoded], {
    stdio: "ignore",
    windowsHide: true,
  });
  return { child, encodedPath: base64 };
}

/** Find a regular store file under the isolated data directory that is safe to lock. */
export function m13FindDataJson(dataDir: string, names: string[]): string | undefined {
  return findFiles(dataDir, (name) => names.includes(name), 20)[0];
}

export async function m13WaitPortFree(port: number, timeoutMs = 30_000): Promise<void> {
  await waitUntil(async () => {
    const result = await portAvailability("127.0.0.1", port);
    return result;
  }, (value: { ok: boolean }) => value.ok, timeoutMs, 500, `port ${port} did not become free`);
}

export interface M13CaseBase {
  client: PackagedClientHandle;
  closeVerified(): Promise<void>;
  dataDir: string;
  portEpoch: number;
  profileId: string;
  servers: Array<{ stop(): Promise<void> }>;
  userDataDir: string;
  workRoot: string;
  dispose(): Promise<void>;
  restart(options?: { info?: TestInfo; memoryHealthy?: boolean }): Promise<PackagedClientHandle>;
}

export interface M13StubCase extends M13CaseBase {
  stub: ScriptedOpenAiStub;
}

export interface M13RealCase extends M13CaseBase {
  creds: RealLlmCredentials;
}

interface M13MutableCase extends M13CaseBase {
  context: M13ClientContext;
}

function buildM13Case(context: M13ClientContext, profileId: string): M13MutableCase {
  let closed = false;
  const state: M13MutableCase = {
    client: context.client,
    context,
    dataDir: context.dataDir,
    portEpoch: context.portEpoch,
    profileId,
    servers: [],
    userDataDir: context.userDataDir,
    workRoot: context.workRoot,
    async closeVerified() {
      await closeM13Client(state.context.client, state.context.portEpoch, true);
      closed = true;
    },
    async dispose() {
      if (closed) {
        await disposeM13Work({ ...state.context, client: undefined as unknown as PackagedClientHandle }, state.servers);
      } else {
        await disposeM13Work(state.context, state.servers);
      }
    },
    async restart(options = {}) {
      await closeM13Client(state.context.client, state.context.portEpoch, true);
      const next = await launchPackagedClient({
        skipWizard: true,
        portEpoch: state.context.portEpoch,
        startupTimeoutMs: 600_000,
        userDataDir: state.context.userDataDir,
        dataDir: state.context.dataDir,
        windowSize: { width: 1_440, height: 960 },
      });
      state.context.client = next;
      state.client = next;
      closed = false;
      await waitForPackagedReady(next, { info: options.info, memoryHealthy: options.memoryHealthy });
      const directProxy = await packagedApi(next, "/api/proxy/settings", { method: "PUT", data: { defaultPolicy: "none" } });
      expect(directProxy.status, directProxy.text).toBe(200);
      return next;
    },
  };
  return state;
}

export async function startM13StubCase(
  info: TestInfo,
  options: {
    environmentReady?: boolean;
    memoryHealthy?: boolean;
    portEpoch?: number;
    prefix?: string;
    stub?: Parameters<typeof startScriptedOpenAiStub>[0];
    workRoot?: string;
  } = {},
): Promise<M13StubCase> {
  const stub = await startScriptedOpenAiStub(options.stub ?? {});
  let context: M13ClientContext | undefined;
  try {
    const workRoot = options.workRoot ?? createPackagedTestDirectory(options.prefix ?? "m13-win-");
    context = await launchM13Client({
      environmentReady: options.environmentReady,
      info,
      memoryHealthy: options.memoryHealthy,
      portEpoch: options.portEpoch ?? M13_EPOCH_MOCK,
      workRoot,
    });
    const profileId = await configureM13StubClient(context.client, stub);
    const state = Object.assign(buildM13Case(context, profileId), { stub });
    state.servers.push(stub);
    return state as unknown as M13StubCase;
  } catch (error) {
    if (context) await disposeM13Work(context, [stub]).catch(() => undefined);
    else await stub.stop().catch(() => undefined);
    throw error;
  }
}

export async function startM13RealCase(
  info: TestInfo,
  options: {
    environmentReady?: boolean;
    memoryHealthy?: boolean;
    portEpoch?: number;
    prefix?: string;
    workRoot?: string;
  } = {},
): Promise<M13RealCase> {
  let context: M13ClientContext | undefined;
  try {
    const workRoot = options.workRoot ?? createPackagedTestDirectory(options.prefix ?? "m13-win-real-");
    context = await launchM13Client({
      environmentReady: options.environmentReady,
      info,
      memoryHealthy: options.memoryHealthy,
      portEpoch: options.portEpoch ?? M13_EPOCH_REAL,
      workRoot,
    });
    const { creds, profileId } = await configureM13RealClient(context.client, info);
    const state = buildM13Case(context, profileId);
    return Object.assign(state, { creds }) as unknown as M13RealCase;
  } catch (error) {
    if (context) await disposeM13Work(context).catch(() => undefined);
    throw error;
  }
}

export { expect, skipBlocked };
export type { Page };
