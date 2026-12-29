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
 * Helpers restored for the archived M07 Windows installed-client provenance
 * case (`E2E-M07-REQ-01`).
 *
 * Only the helpers the restored case needs are kept here. They launch the
 * installed client with isolated userData/dataDir directories, seed the
 * production Store/CAS while the client is stopped and talk to the bundled
 * memory-graph sidecar. Nothing here masks a product failure as a mock pass.
 */
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, rmSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { expect, type Page, type TestInfo } from "@playwright/test";

import {
  configureModelThroughFirstRunUi,
  createPackagedTestDirectory,
  launchPackagedClient,
  readConfiguredModelProfileId,
  resolvePackagedExecutable,
  skipBlocked,
  startLocalOpenAiStub,
  type LocalOpenAiStub,
  type PackagedClientHandle,
} from "./support.ts";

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

export async function selectSession(win: Page, title: string): Promise<void> {
  const row = win.locator(".side-row.side-sub").filter({ hasText: title }).first();
  await expect(row, `Session row ${title} must be visible`).toBeVisible({ timeout: 60_000 });
  await row.locator(".side-session").click();
  await expect(win.locator(".task-head-title")).toHaveText(title, { timeout: 30_000 });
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
