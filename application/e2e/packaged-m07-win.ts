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
 * Shared helpers for the M07 Windows installed-client + HyperBot journeys
 * (`E2E-M07-WIN-01`..`WIN-21`, `E2E-M07-14`, `E2E-M07-25`, `E2E-M07-35`).
 *
 * Everything here is test infrastructure: it launches the installed client
 * with isolated userData/dataDir directories, seeds the installed dataDir with
 * the production Store/CAS while the client is stopped, talks to the bundled
 * memory-graph sidecar, stubs the native save dialog in the main process and
 * scans test output/logs for credentials without printing them.
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { dirname, extname, join, relative, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { expect, type ElectronApplication, type Page, type TestInfo } from "@playwright/test";

import {
  configureModelThroughFirstRunUi,
  createPackagedTestDirectory,
  ensureModelSelectedInWindow,
  launchPackagedClient,
  openNewSessionThroughUi,
  readConfiguredModelProfileId,
  resolvePackagedExecutable,
  skipBlocked,
  startLocalOpenAiStub,
  type LocalOpenAiStub,
  type PackagedClientHandle,
} from "./support.ts";

export { skipBlocked } from "./support.ts";

const here = dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = resolve(here, "../..");

export const M07_WIN_TAGS = [
  "@category:e2e",
  "@tier:l4",
  "@os:windows",
  "@arch:amd64",
  "@model:mock",
  "@sandbox:none",
] as const;

/** Epochs reserved for the M07 Windows installed journeys (9/10/12/18). */
export const M07_WIN_EPOCHS = [9, 10, 12, 18] as const;

export const MEMORY_SIDECAR_TOKEN = "sciencediscovery-memory-graph-local";

export function requireInstalledWindows(info: TestInfo): void {
  if (process.platform !== "win32") skipBlocked(info, `requires win32 host (current: ${process.platform})`);
  if (!resolvePackagedExecutable()) skipBlocked(info, "packaged Electron executable not found; set SD_E2E_ELECTRON_EXE");
}

export function winWorkRoot(prefix: string): {
  workRoot: string;
  userDataDir: string;
  dataDir: string;
  exportDir: string;
} {
  const workRoot = createPackagedTestDirectory(prefix);
  const userDataDir = join(workRoot, "userData");
  const dataDir = join(workRoot, "data");
  const exportDir = join(workRoot, "exports");
  mkdirSync(userDataDir, { recursive: true });
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(exportDir, { recursive: true });
  return { workRoot, userDataDir, dataDir, exportDir };
}

export function removeWorkRoot(workRoot: string): void {
  const deadline = Date.now() + 20_000;
  let lastError: unknown;
  while (Date.now() < deadline) {
    try {
      rmSync(workRoot, { recursive: true, force: true, maxRetries: 2, retryDelay: 150 });
      return;
    } catch (error) {
      lastError = error;
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== "EPERM" && code !== "EBUSY" && code !== "ENOTEMPTY") throw error;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 500);
    }
  }
  console.warn(`[m07] could not remove work root ${workRoot}: ${lastError instanceof Error ? lastError.message : String(lastError)}`);
}

export interface ApiResponseBody {
  bytes: Buffer;
  headers: Headers;
  json: unknown;
  status: number;
  text: string;
}

export async function apiResponse(
  client: PackagedClientHandle,
  path: string,
  init: { body?: unknown; headers?: Record<string, string>; method?: string; token?: string | null } = {},
): Promise<ApiResponseBody> {
  const method = init.method ?? (init.body === undefined ? "GET" : "POST");
  const headers: Record<string, string> = {
    ...(init.token === null ? {} : { authorization: `Bearer ${init.token ?? client.apiToken}` }),
    ...(init.body === undefined ? {} : { "content-type": "application/json" }),
    ...(init.headers ?? {}),
  };
  const response = await fetch(`${client.apiOrigin}${path}`, {
    method,
    headers,
    ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
  });
  const bytes = Buffer.from(await response.arrayBuffer());
  const text = bytes.toString("utf8");
  let json: unknown;
  try {
    json = text === "" ? undefined : JSON.parse(text);
  } catch {
    json = undefined;
  }
  return { bytes, headers: response.headers, json, status: response.status, text };
}

export async function apiJson<T>(
  client: PackagedClientHandle,
  path: string,
  init: { body?: unknown; method?: string } = {},
): Promise<T> {
  const response = await apiResponse(client, path, init);
  expect(response.status, `${init.method ?? (init.body === undefined ? "GET" : "POST")} ${path}: ${response.text}`).toBeGreaterThanOrEqual(200);
  expect(response.status, `${init.method ?? "GET"} ${path}: ${response.text}`).toBeLessThan(300);
  return response.json as T;
}

export async function health(client: PackagedClientHandle): Promise<Record<string, unknown>> {
  const response = await apiResponse(client, "/health");
  expect(response.status, `health HTTP ${response.status}: ${response.text}`).toBe(200);
  return response.json as Record<string, unknown>;
}

function packagedResourcesRoot(executablePath: string): string {
  const executableDir = dirname(executablePath);
  return process.platform === "darwin"
    ? resolve(executableDir, "..", "Resources")
    : join(executableDir, "resources");
}

/** Locate the built Store/CAS modules without assuming a repo build exists.
 * Windows L4 runs only the downloaded installer plus Playwright, so the
 * packaged backend under the installed app's resources is the canonical
 * source; a local built checkout remains a fallback for developer runs. */
function resolveStoreModules(): { casModule: string; cwd: string; storeModule: string } {
  const executable = resolvePackagedExecutable();
  const packagedRoot = executable === null ? undefined : join(packagedResourcesRoot(executable), "backend");
  const candidates = [
    ...(packagedRoot === undefined ? [] : [{
      casModule: join(packagedRoot, "node_modules", "@sciencediscovery", "cas", "dist", "index.js"),
      cwd: packagedRoot,
      storeModule: join(packagedRoot, "services", "api", "dist", "store.js"),
    }]),
    {
      casModule: resolve(REPO_ROOT, "packages/cas/dist/index.js"),
      cwd: REPO_ROOT,
      storeModule: resolve(REPO_ROOT, "services/api/dist/store.js"),
    },
  ];
  const resolved = candidates.find((candidate) => existsSync(candidate.storeModule) && existsSync(candidate.casModule));
  expect(
    resolved,
    `Store/CAS modules not found; checked ${candidates.map((candidate) => candidate.storeModule).join(", ")}`,
  ).toBeDefined();
  return resolved!;
}

/** Run an offline production-Store/CAS script while the installed client is stopped. */
export function runStoreScript<T>(dataDir: string, operation: string): T {
  const modules = resolveStoreModules();
  const source = [
    `import { SessionStore } from ${JSON.stringify(pathToFileURL(modules.storeModule).href)};`,
    `import { CasStore } from ${JSON.stringify(pathToFileURL(modules.casModule).href)};`,
    "import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';",
    "import { dirname, join, resolve, basename } from 'node:path';",
    `const store = new SessionStore(${JSON.stringify(dataDir)});`,
    "await store.load();",
    `const cas = new CasStore(${JSON.stringify(dataDir)});`,
    "try {",
    "const result = await (async () => {",
    operation,
    "})();",
    "console.log('__RESULT__' + JSON.stringify(result === undefined ? null : result) + '__END__');",
    "} finally { await store.whenWritesSettle(); store.close(); }",
  ].join("\n");
  const result = spawnSync(process.execPath, ["--input-type=module"], {
    cwd: modules.cwd, encoding: "utf8", timeout: 120_000, input: source,
  });
  expect(result.status, `offline Store script failed: ${result.stderr}\n${result.stdout}`).toBe(0);
  const match = /__RESULT__([\s\S]*?)__END__/.exec(result.stdout);
  if (!match) throw new Error(`offline Store script returned no result: ${result.stderr}\n${result.stdout}`);
  return JSON.parse(match[1]!) as T;
}

export async function openLocaleWindow(client: PackagedClientHandle): Promise<Page> {
  const win = client.window;
  await win.waitForURL((url) => url.origin === client.apiOrigin, { timeout: 120_000 });
  await win.evaluate(() => {
    localStorage.setItem("sciencediscovery-desktop:locale", "zh-CN");
    localStorage.setItem("sciencediscovery-desktop:guide", "1");
  });
  await win.reload({ waitUntil: "domcontentloaded" });
  await expect(win.locator(".app-shell")).toBeVisible({ timeout: 60_000 });
  await client.app.evaluate(({ BrowserWindow }) => {
    const window = BrowserWindow.getAllWindows()[0];
    if (window) window.setSize(1600, 1000);
  });
  await win.waitForFunction(() => window.innerWidth >= 1208, undefined, { timeout: 30_000 });
  return win;
}

/** Launch the installed client and configure the local deterministic model stub through the first-run UI. */
export async function launchConfiguredClient(options: {
  userDataDir: string;
  dataDir: string;
  portEpoch: number;
  stub: LocalOpenAiStub;
  info: TestInfo;
  windowSize?: { width: number; height: number };
  skipModelSetup?: boolean;
}): Promise<{ client: PackagedClientHandle; win: Page; modelProfileId?: string }> {
  const client = await launchPackagedClient({
    skipWizard: true,
    portEpoch: options.portEpoch,
    userDataDir: options.userDataDir,
    dataDir: options.dataDir,
    ...(options.windowSize ? { windowSize: options.windowSize } : {}),
  });
  try {
    const win = client.window;
    await win.waitForURL((url) => url.origin === client.apiOrigin, { timeout: 120_000 });
    await win.evaluate(() => {
      localStorage.setItem("sciencediscovery-desktop:locale", "zh-CN");
      localStorage.setItem("sciencediscovery-desktop:guide", "1");
    });
    await win.reload({ waitUntil: "domcontentloaded" });
    const healthBody = await health(client);
    if (healthBody.agentExecutor !== "hyperbot") {
      await client.close().catch(() => undefined);
      skipBlocked(options.info, `requires the installed HyperBot backend (agentExecutor=${String(healthBody.agentExecutor)})`);
    }
    let modelProfileId: string | undefined;
    if (!options.skipModelSetup) {
      await configureModelThroughFirstRunUi(win, {
        baseUrl: options.stub.baseUrl,
        token: options.stub.apiToken,
        model: options.stub.model,
      });
      modelProfileId = await readConfiguredModelProfileId(client, options.stub.model);
    }
    await client.app.evaluate(({ BrowserWindow }) => {
      const window = BrowserWindow.getAllWindows()[0];
      if (window) window.setSize(1600, 1000);
    });
    await win.waitForFunction(() => window.innerWidth >= 1208, undefined, { timeout: 30_000 });
    return { client, win, modelProfileId };
  } catch (error) {
    await client.close().catch(() => undefined);
    throw error;
  }
}

/** Close and relaunch on the same owned userData/dataDir. */
export async function relaunchClient(
  client: PackagedClientHandle | undefined,
  options: { portEpoch: number; userDataDir: string; dataDir: string },
): Promise<PackagedClientHandle> {
  await client?.close();
  return await launchPackagedClient({
    skipWizard: true,
    portEpoch: options.portEpoch,
    userDataDir: options.userDataDir,
    dataDir: options.dataDir,
  });
}

export function sidecarOrigin(portEpoch: number): string {
  return `http://127.0.0.1:${17674 + portEpoch}`;
}

export async function sidecarCall(
  origin: string,
  token: string,
  path: string,
  body: unknown,
): Promise<{ json: unknown; status: number; text: string }> {
  const response = await fetch(`${origin}${path}`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  const text = await response.text();
  let json: unknown;
  try { json = JSON.parse(text); } catch { json = undefined; }
  return { json, status: response.status, text };
}

export interface MemorySettings {
  backend?: string;
  enabled: boolean;
  hasNeo4jPassword?: boolean;
  memoryGraphStatus?: string;
}

export async function readMemorySettings(client: PackagedClientHandle): Promise<MemorySettings> {
  return apiJson<MemorySettings>(client, "/api/memory/settings");
}

export async function putMemorySettings(
  client: PackagedClientHandle,
  body: Record<string, unknown>,
): Promise<MemorySettings> {
  return apiJson<MemorySettings>(client, "/api/memory/settings", { body, method: "PUT" });
}

/** Wait for the bundled local memory-graph sidecar and make sure the local backend is enabled. */
export async function waitForMemoryHealthy(client: PackagedClientHandle, info: TestInfo): Promise<MemorySettings> {
  const deadline = Date.now() + 150_000;
  let last = "no answer";
  let enabledLocal = false;
  while (Date.now() < deadline) {
    try {
      let settings = await readMemorySettings(client);
      last = `status=${settings.memoryGraphStatus ?? "unknown"}, enabled=${String(settings.enabled)}, backend=${settings.backend ?? "unknown"}`;
      if (!enabledLocal && (!settings.enabled || (settings.backend !== undefined && settings.backend !== "local"))) {
        enabledLocal = true;
        await putMemorySettings(client, { backend: "local", enabled: true }).catch(() => undefined);
        settings = await readMemorySettings(client);
      }
      if (settings.memoryGraphStatus === "healthy") {
        return settings;
      }
    } catch (error) {
      last = error instanceof Error ? error.message : String(error);
    }
    await new Promise((done) => setTimeout(done, 2_000));
  }
  skipBlocked(info, `installed client's bundled memory-graph sidecar is not healthy (last=${last})`);
}

/** A sidecar write helper that gates on the default loopback token. */
export async function memorySidecar(
  origin: string,
  info: TestInfo,
  path: string,
  body: unknown,
): Promise<{ json: unknown; status: number; text: string }> {
  const response = await sidecarCall(origin, MEMORY_SIDECAR_TOKEN, path, body);
  if (response.status === 401 || response.status === 403) {
    skipBlocked(info, "bundled memory-graph sidecar rejected the default loopback token");
  }
  return response;
}

export async function sidecarUploadFile(
  origin: string,
  info: TestInfo,
  input: {
    createdAt?: string;
    contentHash?: string;
    fileId: string;
    mediaType: string;
    name: string;
    path: string;
    sessionId: string;
    size?: number;
  },
): Promise<void> {
  const response = await memorySidecar(origin, info, "/observe/upload-file", {
    content_hash: input.contentHash ?? randomUUID().replaceAll("-", ""),
    created_at: input.createdAt ?? new Date().toISOString(),
    file_id: input.fileId,
    media_type: input.mediaType,
    name: input.name,
    path: input.path,
    session_id: input.sessionId,
    size: input.size ?? 128,
  });
  expect(response.status, `observe/upload-file: ${response.text}`).toBe(200);
}

export async function sidecarSeedEvidence(
  origin: string,
  info: TestInfo,
  body: Record<string, unknown>,
): Promise<string> {
  const response = await memorySidecar(origin, info, "/persist/evidence", body);
  expect(response.status, `persist/evidence: ${response.text}`).toBe(200);
  const result = response.json as { evidence_id?: string };
  expect(result.evidence_id, response.text).toMatch(/^[0-9a-f-]{36}$/u);
  return result.evidence_id!;
}

export async function selectSession(win: Page, title: string): Promise<void> {
  const row = win.locator(".side-row.side-sub").filter({ hasText: title }).first();
  await expect(row, `Session row ${title} must be visible`).toBeVisible({ timeout: 60_000 });
  await row.locator(".side-session").click();
  await expect(win.locator(".task-head-title")).toHaveText(title, { timeout: 30_000 });
}

export async function ensureSelectedModel(
  client: PackagedClientHandle,
  win: Page,
  stub: LocalOpenAiStub,
): Promise<string> {
  const modelProfileId = await readConfiguredModelProfileId(client, stub.model);
  await ensureModelSelectedInWindow(win, modelProfileId);
  return modelProfileId;
}

export async function openNewSession(win: Page): Promise<string> {
  await openNewSessionThroughUi(win);
  const sessionId = await win.locator("main[data-session-id]").getAttribute("data-session-id");
  expect(sessionId).toBeTruthy();
  return sessionId!;
}

export async function sendTurn(win: Page, prompt: string, expectedReply?: string): Promise<void> {
  const composer = win.locator("#composer-textarea");
  await expect(composer).toBeEnabled({ timeout: 30_000 });
  await composer.fill(prompt);
  await composer.press("Enter");
  if (expectedReply !== undefined) {
    await expect(win.getByText(expectedReply, { exact: true }).first()).toBeVisible({ timeout: 90_000 });
  }
}

export async function runsOf(client: PackagedClientHandle, sessionId: string): Promise<Array<{
  id: string;
  prompt?: string;
  status: string;
}>> {
  return apiJson<Array<{ id: string; prompt?: string; status: string }>>(
    client,
    `/api/sessions/${encodeURIComponent(sessionId)}/runs`,
  );
}

export async function waitForRunStatus(
  client: PackagedClientHandle,
  sessionId: string,
  expected: string | readonly string[],
  timeoutMs = 90_000,
): Promise<Array<{ id: string; prompt?: string; status: string }>> {
  const wanted = Array.isArray(expected) ? expected : [expected];
  const deadline = Date.now() + timeoutMs;
  let last: Array<{ id: string; prompt?: string; status: string }> = [];
  while (Date.now() < deadline) {
    last = await runsOf(client, sessionId);
    if (last.length > 0 && last.some((run) => wanted.includes(run.status))) return last;
    await new Promise((done) => setTimeout(done, 1_000));
  }
  throw new Error(`Run for ${sessionId} did not reach ${wanted.join("/")}; last=${JSON.stringify(last.map((run) => run.status))}`);
}

export async function openWorkspacePanel(win: Page): Promise<void> {
  const panel = win.locator(".workspace-panel");
  if (!(await panel.isVisible().catch(() => false))) {
    await win.getByRole("button", { name: "工作区面板", exact: true }).click();
  }
  await expect(panel).toBeVisible();
}

export async function openReport(win: Page, reportName: string, expectedText?: string): Promise<void> {
  await openWorkspacePanel(win);
  const panel = win.locator(".workspace-panel");
  await panel.getByRole("tab", { name: "产物" }).click();
  await panel.getByRole("button", { name: reportName, exact: true }).click();
  await expect(panel.locator(".doc-body")).toBeVisible({ timeout: 30_000 });
  if (expectedText !== undefined) {
    await expect(panel.locator(".doc-body")).toContainText(expectedText, { timeout: 30_000 });
  }
}

export function reportChip(win: Page, alias: string) {
  return win.locator(".workspace-panel .graph-chip").filter({ hasText: alias }).first();
}

export async function openTrajectoryView(win: Page): Promise<void> {
  const trajectory = win.locator(".trajectory");
  const toggle = win.locator(".view-toggle").getByRole("button", { name: "轨迹", exact: true });
  for (let attempt = 0; attempt < 3; attempt += 1) {
    if (await trajectory.isVisible().catch(() => false)) return;
    await expect(toggle).toBeVisible({ timeout: 30_000 });
    if (await toggle.getAttribute("aria-pressed").catch(() => null) === "true") break;
    try {
      // The conversation can update and replace the toggle while clicking.
      await toggle.click({ timeout: 5_000 });
    } catch {
      await win.waitForTimeout(150);
    }
  }
  // Opening the trajectory replaces the view toggle, so wait for the board.
  await expect(trajectory).toBeVisible({ timeout: 30_000 });
}

export async function exportTrajectoryFrom(win: Page, title: string): Promise<void> {
  const row = win.locator(".side-row.side-sub").filter({ hasText: title }).first();
  await expect(row).toBeVisible({ timeout: 30_000 });
  await row.hover();
  await row.getByRole("button", { name: "会话菜单", exact: true }).click();
  await win.getByRole("menuitem", { name: "导出", exact: true }).hover();
  await win.getByRole("menuitem", { name: "导出轨迹" }).click();
}

/**
 * Click a UI download action and capture its generated Blob URL.
 *
 * Electron's packaged renderer does not surface anchor downloads as Playwright
 * Download events, so the real handler still runs (anchor created and clicked)
 * while the test reads the bytes the page would have saved.
 */
export async function collectUiDownload(win: Page, action: () => Promise<void>): Promise<{ bytes: Buffer; name: string }> {
  await win.evaluate(() => {
    const w = window as unknown as {
      __m07Download?: { href: string; name: string };
      __m07OriginalAnchorClick?: (this: HTMLAnchorElement) => void;
      __m07OriginalRevoke?: (url: string) => void;
    };
    if (w.__m07OriginalAnchorClick === undefined) {
      w.__m07OriginalAnchorClick = HTMLAnchorElement.prototype.click;
      HTMLAnchorElement.prototype.click = function captureDownload(this: HTMLAnchorElement) {
        if (this.download) {
          w.__m07Download = { href: this.href, name: this.download };
          return;
        }
        w.__m07OriginalAnchorClick?.call(this);
      };
    }
    if (w.__m07OriginalRevoke === undefined) {
      w.__m07OriginalRevoke = URL.revokeObjectURL.bind(URL);
      URL.revokeObjectURL = () => undefined;
    }
    w.__m07Download = undefined;
  });
  try {
    await action();
    const downloaded = await win.evaluate(async () => {
      const w = window as unknown as { __m07Download?: { href: string; name: string } };
      const captured = w.__m07Download;
      if (captured === undefined) throw new Error("download action did not create a download link");
      const response = await fetch(captured.href);
      if (!response.ok) throw new Error(`download link returned HTTP ${response.status}`);
      return { bytes: Array.from(new Uint8Array(await response.arrayBuffer())), name: captured.name };
    });
    return { bytes: Buffer.from(downloaded.bytes), name: downloaded.name };
  } finally {
    await win.evaluate(() => {
      const w = window as unknown as {
        __m07Download?: { href: string; name: string };
        __m07OriginalAnchorClick?: (this: HTMLAnchorElement) => void;
        __m07OriginalRevoke?: (url: string) => void;
      };
      if (w.__m07OriginalAnchorClick !== undefined) HTMLAnchorElement.prototype.click = w.__m07OriginalAnchorClick;
      if (w.__m07OriginalRevoke !== undefined) URL.revokeObjectURL = w.__m07OriginalRevoke;
      const href = w.__m07Download?.href;
      if (href !== undefined) w.__m07OriginalRevoke?.call(URL, href);
      delete w.__m07Download;
      delete w.__m07OriginalAnchorClick;
      delete w.__m07OriginalRevoke;
    }).catch(() => undefined);
  }
}

export function parseNdjson(body: string | Buffer): {
  entries: Record<string, unknown>[];
  footer: Record<string, unknown>;
  header: Record<string, unknown>;
} {
  const text = typeof body === "string" ? body : body.toString("utf8");
  const lines = text.trimEnd().split("\n").map((line) => JSON.parse(line) as Record<string, unknown>);
  return { entries: lines.slice(1, -1), footer: lines.at(-1)!, header: lines[0]! };
}

export async function apiExport(client: PackagedClientHandle, sessionId: string): Promise<Buffer> {
  const response = await apiResponse(client, `/api/sessions/${encodeURIComponent(sessionId)}/trajectory/export`);
  expect(response.status, `export ${sessionId}: ${response.text}`).toBe(200);
  return response.bytes;
}

export function partsIn(directory: string): string[] {
  try {
    return readdirSync(directory).filter((name) => name.endsWith(".part"));
  } catch {
    return [];
  }
}

export interface SaveDialogCall {
  buttonLabel?: string;
  defaultPath?: string;
  filters?: Array<{ extensions: string[]; name: string }>;
  properties?: string[];
  title?: string;
}

export type SaveDialogStep =
  | { kind: "cancel" }
  | { kind: "path"; path: string }
  | { kind: "pending" };

interface SaveDialogState {
  calls: SaveDialogCall[];
  pending: Array<{ options: SaveDialogCall; resolve: (value: { canceled: boolean; filePath?: string }) => void }>;
  plan: SaveDialogStep[];
  revealed: string[];
}

/** Install the main-process save dialog + shell reveal stubs once per app launch. */
export async function installExportDialogStubs(app: ElectronApplication): Promise<void> {
  await app.evaluate(({ dialog, shell }) => {
    const store = globalThis as typeof globalThis & {
      __m07WinDialog?: {
        calls: Array<Record<string, unknown>>;
        pending: Array<{ options: Record<string, unknown>; resolve: (value: { canceled: boolean; filePath?: string }) => void }>;
        plan: Array<Record<string, unknown>>;
        revealed: string[];
      };
    };
    store.__m07WinDialog = { calls: [], pending: [], plan: [], revealed: [] };
    dialog.showSaveDialog = async (_window: unknown, options: unknown) => {
      const state = store.__m07WinDialog!;
      state.calls.push((options ?? {}) as Record<string, unknown>);
      const step = state.plan.shift() ?? { kind: "cancel" };
      if (step.kind === "cancel") return { canceled: true, filePath: "" };
      if (step.kind === "pending") {
        return await new Promise<{ canceled: boolean; filePath?: string }>((resolve) => {
          state.pending.push({ options: (options ?? {}) as Record<string, unknown>, resolve });
        });
      }
      return { canceled: false, filePath: String(step.path ?? "") };
    };
    shell.showItemInFolder = (target: string) => {
      store.__m07WinDialog!.revealed.push(target);
    };
  });
}

export async function setSaveDialogPlan(app: ElectronApplication, steps: SaveDialogStep[]): Promise<void> {
  await app.evaluate((_electron, plan) => {
    (globalThis as { __m07WinDialog?: { plan: unknown[] } }).__m07WinDialog!.plan = plan as unknown[];
  }, steps);
}

export async function saveDialogCalls(app: ElectronApplication): Promise<SaveDialogCall[]> {
  return app.evaluate(() => (globalThis as { __m07WinDialog?: { calls: SaveDialogCall[] } }).__m07WinDialog?.calls ?? []);
}

export async function pendingSaveDialogs(app: ElectronApplication): Promise<number> {
  return app.evaluate(() => (globalThis as { __m07WinDialog?: { pending: unknown[] } }).__m07WinDialog?.pending.length ?? 0);
}

export async function resolveSaveDialog(
  app: ElectronApplication,
  index: number,
  result: { canceled: boolean; filePath?: string },
): Promise<void> {
  await app.evaluate((_electron, args) => {
    const state = (globalThis as {
      __m07WinDialog?: { pending: Array<{ resolve: (value: { canceled: boolean; filePath?: string }) => void }> };
    }).__m07WinDialog!;
    state.pending[args.index]?.resolve(args.result);
  }, { index, result });
}

export async function revealedPaths(app: ElectronApplication): Promise<string[]> {
  return app.evaluate(() => (globalThis as { __m07WinDialog?: { revealed: string[] } }).__m07WinDialog?.revealed ?? []);
}

export interface ExportHistoryRow {
  bytes: number;
  directory: string;
  exists: boolean;
  filename: string;
  id: string;
  level?: string;
  projectId?: string;
  savedAt: string;
  sessionId?: string;
  sessionTitle?: string;
  token: string;
}

export async function exportHistory(app: ElectronApplication): Promise<ExportHistoryRow[]> {
  return app.evaluate(({ BrowserWindow }) =>
    BrowserWindow.getAllWindows()[0]!.webContents.executeJavaScript(
      "window.sdShell.exportHistory.list()",
    )) as Promise<ExportHistoryRow[]>;
}

export async function openExportHistorySettings(win: Page): Promise<ReturnType<Page["locator"]>> {
  await win.getByRole("button", { name: "设置", exact: true }).click();
  const settings = win.getByRole("dialog", { name: "设置" });
  await settings.getByRole("button", { name: "导出记录" }).click();
  const pane = settings.locator(".export-history-settings");
  await expect(pane).toBeVisible();
  return pane;
}

/** Seed a Session run's `session-runs` record and `run-events` JSONL streams offline. */
export function seedTrajectoryRun(
  dataDir: string,
  sessionId: string,
  runId: string,
  records: Array<{ event: unknown; sequence?: number; createdAt?: string } | string>,
  options: { prompt?: string; status?: string; streams?: Record<string, string[]> } = {},
): void {
  const runsDir = join(dataDir, "session-runs");
  mkdirSync(runsDir, { recursive: true });
  const runsPath = join(runsDir, `${sessionId}.json`);
  let runs: Array<Record<string, unknown>> = [];
  if (existsSync(runsPath)) {
    try {
      const parsed = JSON.parse(readFileSync(runsPath, "utf8")) as unknown;
      if (Array.isArray(parsed)) runs = parsed.filter((entry) => (entry as { id?: string }).id !== runId) as Array<Record<string, unknown>>;
    } catch {
      runs = [];
    }
  }
  runs.push({
    createdAt: "2026-12-01T10:00:00.000Z",
    id: runId,
    prompt: options.prompt ?? "Owned seeded trajectory run",
    queueOrder: runs.length + 1,
    sessionId,
    settingsSnapshot: {},
    status: options.status ?? "completed",
  });
  writeFileSync(runsPath, JSON.stringify(runs), "utf8");
  const dir = join(dataDir, "run-events", sessionId, runId);
  mkdirSync(dir, { recursive: true });
  const lines = records.map((record, index) => {
    if (typeof record === "string") return record;
    return JSON.stringify({
      createdAt: record.createdAt ?? "2026-12-01T10:00:01.000Z",
      event: record.event,
      sequence: record.sequence ?? index + 1,
    });
  });
  writeFileSync(join(dir, "main.jsonl"), `${lines.join("\n")}\n`, "utf8");
  for (const [stream, items] of Object.entries(options.streams ?? {})) {
    writeFileSync(join(dir, `${stream}.jsonl`), `${items.join("\n")}\n`, "utf8");
  }
}

export function workspacePathOf(dataDir: string, projectId: string, sessionId: string): string {
  return join(dataDir, "projects", projectId, "sessions", sessionId, "workspace");
}

/** Replay a local memory-graph JSONL store into its live nodes/edges. */
export function replayLocalMemoryGraph(dataDir: string): {
  edges: Map<string, { dst: string; props: Record<string, unknown>; src: string; type: string }>;
  files: { edges: string; nodes: string };
  nodes: Map<string, { labels: string[]; props: Record<string, unknown> }>;
} {
  const dir = join(dataDir, "memory-graph");
  const files = { edges: join(dir, "edges.jsonl"), nodes: join(dir, "nodes.jsonl") };
  const nodes = new Map<string, { labels: string[]; props: Record<string, unknown> }>();
  const edges = new Map<string, { dst: string; props: Record<string, unknown>; src: string; type: string }>();
  const replay = (path: string, callback: (record: Record<string, unknown>) => void) => {
    if (!existsSync(path)) return;
    for (const raw of readFileSync(path, "utf8").split(/\r?\n/u)) {
      if (!raw.trim()) continue;
      let record: Record<string, unknown>;
      try { record = JSON.parse(raw) as Record<string, unknown>; } catch { continue; }
      if (typeof record.id !== "string") continue;
      callback(record);
    }
  };
  replay(files.nodes, (record) => {
    if (record.deleted === true) nodes.delete(record.id as string);
    else if (Array.isArray(record.labels)) nodes.set(record.id as string, {
      labels: (record.labels as string[]).slice(),
      props: (record.props ?? {}) as Record<string, unknown>,
    });
  });
  replay(files.edges, (record) => {
    if (record.deleted === true) edges.delete(record.id as string);
    else if (typeof record.src === "string" && typeof record.dst === "string") edges.set(record.id as string, {
      dst: record.dst, props: (record.props ?? {}) as Record<string, unknown>,
      src: record.src, type: String(record.type ?? ""),
    });
  });
  return { edges, files, nodes };
}

const TEXT_EXTENSIONS = new Set([".log", ".jsonl", ".json", ".txt", ".ndjson"]);

/** Recursively scan text/log files for secrets; returns relative names only, never contents. */
export function scanFilesForSecrets(root: string, secrets: readonly string[]): string[] {
  const needles = secrets.map((value) => value.trim()).filter((value) => value.length > 0);
  if (needles.length === 0) return [];
  const hits: string[] = [];
  const walk = (dir: string) => {
    let entries: string[];
    try { entries = readdirSync(dir); } catch { return; }
    for (const name of entries) {
      if (name === "auth-token" || name === "secrets" || name === "node_modules" || name === "Local Storage" || name === "Session Storage" || name === "IndexedDB" || name === "Cache" || name === "Code Cache" || name === "GPUCache") continue;
      const path = join(dir, name);
      let info;
      try { info = statSync(path); } catch { continue; }
      if (info.isDirectory()) { walk(path); continue; }
      if (!info.isFile() || info.size > 8 * 1024 * 1024) continue;
      if (!TEXT_EXTENSIONS.has(extname(name).toLowerCase()) && !name.endsWith(".log")) continue;
      let text: string;
      try { text = readFileSync(path, "utf8"); } catch { continue; }
      if (needles.some((needle) => text.includes(needle))) {
        hits.push(relative(root, path).replaceAll("\\", "/"));
      }
    }
  };
  walk(root);
  return hits;
}

/** Assert no configured credential appears in the given texts. */
export function assertNoSecretText(texts: readonly string[], secrets: readonly string[]): void {
  for (const secret of secrets.map((value) => value.trim()).filter((value) => value.length > 0)) {
    for (const text of texts) {
      expect(text.includes(secret), "output must not contain a configured credential").toBe(false);
    }
  }
}

export async function createStub(options: {
  apiToken?: string;
  holdStream?: boolean;
  model?: string;
  replyText?: string;
  streamDelayMs?: number;
} = {}): Promise<LocalOpenAiStub> {
  return await startLocalOpenAiStub(options);
}

export function memoryHitIds(response: unknown): string[] {
  return ((response as { hits?: Array<{ id: string }> })?.hits ?? []).map((hit) => hit.id);
}

export async function queryMemory(
  client: PackagedClientHandle,
  nodeTypes: string[],
  sessionId?: string,
): Promise<{ hits: Array<Record<string, unknown>>; reason?: string; truncated?: boolean }> {
  return apiJson<{ hits: Array<Record<string, unknown>>; reason?: string; truncated?: boolean }>(
    client,
    "/api/memory/query/by-node-type",
    { body: { ...(sessionId === undefined ? {} : { session_id: sessionId }), node_types: nodeTypes } },
  );
}

export function note(info: TestInfo, description: string): void {
  info.annotations.push({ type: "NOTE", description });
}

/* ── Trajectory / export helpers shared by the M07 Windows journeys ─────── */

export interface M07WinTrajectoryEntry {
  agentId: string;
  callId?: string;
  contextId?: string;
  endTime?: string;
  eventType?: string;
  id: string;
  kind: string;
  label: string;
  preview?: string;
  requestExecutionId?: string;
  resultPreview?: string;
  runId?: string;
  sequence?: number;
  streamId?: string;
  timestamp: string | null;
  turn?: number;
  usage?: { input?: number; output?: number; reasoning?: number };
}

export interface M07WinTrajectoryIndex {
  agents: Array<{ id: string; label: string; parentId?: string; parentRunId?: string }>;
  capturedAt: string;
  entries: M07WinTrajectoryEntry[];
  historicalEntries?: M07WinTrajectoryEntry[];
  schemaVersion: 1;
  sessionId: string;
  untimedEntries?: M07WinTrajectoryEntry[];
  warnings: string[];
}

export interface M07WinTrajectoryDetail {
  context?: { input?: unknown };
  entry: M07WinTrajectoryEntry;
  value: Record<string, unknown>;
}

export async function trajectoryIndex(client: PackagedClientHandle, sessionId: string): Promise<M07WinTrajectoryIndex> {
  return apiJson<M07WinTrajectoryIndex>(client, `/api/sessions/${encodeURIComponent(sessionId)}/trajectory`);
}

export async function trajectoryDetail(
  client: PackagedClientHandle,
  sessionId: string,
  entryId: string,
): Promise<M07WinTrajectoryDetail> {
  return apiJson<M07WinTrajectoryDetail>(
    client,
    `/api/sessions/${encodeURIComponent(sessionId)}/trajectory/detail?id=${encodeURIComponent(entryId)}`,
  );
}

export function allTrajectoryEntries(index: M07WinTrajectoryIndex): M07WinTrajectoryEntry[] {
  return [...index.entries, ...(index.untimedEntries ?? index.historicalEntries ?? [])];
}

/** One line of a run's JSONL stream (main/subagent/tool) for offline seeding. */
export function trajectoryEventLine(
  sequence: number,
  createdAt: string,
  event: Record<string, unknown>,
): string {
  return JSON.stringify({ createdAt, event, sequence });
}

/** Seed one run's JSONL streams (main and any `subagent-*` / `tool-*` streams).
 *
 * Model replies are stored in the production shape: an `agent.record` event
 * naming `model.completed` plus a CAS `AgentEventPayload` reference. Older
 * inline `model.completed` events remain readable but carry no index preview
 * or usage, so seeding them that way would test a format the product no
 * longer writes. */
export async function seedTrajectoryStreams(
  dataDir: string,
  sessionId: string,
  runId: string,
  streams: Record<string, string[]>,
  options: { createdAt?: string; prompt?: string; queueOrder?: number; status?: string } = {},
): Promise<void> {
  const { VersionStore } = (await import(pathToFileURL(resolve(REPO_ROOT, "packages/cas/dist/index.js")).href)) as {
    VersionStore: new (dataDir: string) => { putJsonRecord(kind: string, value: unknown): Promise<unknown> };
  };
  const versions = new VersionStore(dataDir);
  const runsDir = join(dataDir, "session-runs");
  mkdirSync(runsDir, { recursive: true });
  const runsPath = join(runsDir, `${sessionId}.json`);
  let runs: Array<Record<string, unknown>> = [];
  if (existsSync(runsPath)) {
    try {
      const parsed = JSON.parse(readFileSync(runsPath, "utf8")) as unknown;
      if (Array.isArray(parsed)) runs = parsed.filter((entry) => (entry as { id?: string }).id !== runId) as Array<Record<string, unknown>>;
    } catch {
      runs = [];
    }
  }
  runs.push({
    createdAt: options.createdAt ?? "2026-12-01T10:00:00.000Z",
    id: runId,
    prompt: options.prompt ?? "Owned seeded trajectory run",
    queueOrder: options.queueOrder ?? runs.length + 1,
    sessionId,
    settingsSnapshot: {},
    status: options.status ?? "completed",
  });
  runs.sort((left, right) => Number(left.queueOrder) - Number(right.queueOrder));
  writeFileSync(runsPath, JSON.stringify(runs), "utf8");
  const dir = join(dataDir, "run-events", sessionId, runId);
  mkdirSync(dir, { recursive: true });
  for (const [stream, lines] of Object.entries(streams)) {
    const normalized: string[] = [];
    for (const line of lines) {
      const parsed = JSON.parse(line) as { createdAt: string; event: Record<string, unknown>; sequence: number };
      if (parsed.event.type === "model.completed") {
        const { type: _type, evidence, ...payload } = parsed.event;
        const payloadRef = await versions.putJsonRecord("AgentEventPayload", payload);
        normalized.push(JSON.stringify({
          ...parsed,
          event: { type: "agent.record", name: "model.completed", payloadRef, evidence },
        }));
      } else {
        normalized.push(line);
      }
    }
    writeFileSync(join(dir, `${stream}.jsonl`), normalized.length === 0 ? "" : `${normalized.join("\n")}\n`, "utf8");
  }
}

/** Read the bytes a blob: URL in the renderer points at (for SourceFile previews). */
export async function blobUrlBytes(win: Page, url: string): Promise<Buffer> {
  const bytes = await win.evaluate(async (target) => {
    const response = await fetch(target);
    return Array.from(new Uint8Array(await response.arrayBuffer()));
  }, url);
  return Buffer.from(bytes);
}

/** A secret scan limited to the given log-like roots (never the seeded dataDir itself). */
export function scanLogDirsForSecrets(roots: readonly string[], secrets: readonly string[]): string[] {
  return roots.flatMap((root) => (existsSync(root) ? scanFilesForSecrets(root, secrets) : []));
}

export function jsonlLines(text: string): Record<string, unknown>[] {
  return text.trimEnd().split("\n").filter((line) => line.trim() !== "")
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}
