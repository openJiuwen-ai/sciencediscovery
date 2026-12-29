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

import { createHash } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { gunzipSync, gzipSync } from "node:zlib";

import { expect, type Page, type TestInfo } from "@playwright/test";

import {
  ensureModelSelectedInWindow as ensureModelSelectedInWindowShared,
  resolvePackagedExecutable,
  skipBlocked,
  stubSaveDialog,
  type PackagedClientHandle,
} from "../support.ts";

export interface PackagedEnvironment {
  executable: string;
  version: Record<string, unknown>;
  executableSha256: string;
}

export interface ProjectRecord {
  id: string;
  name: string;
  firstSession: { id: string };
}

export interface SessionRecord {
  id: string;
  projectId: string;
  title: string;
  modelId?: string;
  messages?: Array<Record<string, unknown>>;
  researchSnapshot?: Record<string, unknown>;
  readOnly?: boolean;
  [key: string]: unknown;
}

export interface RunRecord {
  id: string;
  prompt: string;
  status: string;
  error?: string;
  automaticWake?: boolean;
  [key: string]: unknown;
}

export function sha256Bytes(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

export function sha256File(path: string): string {
  return sha256Bytes(readFileSync(path));
}

/** Fail as BLOCKED before launch when the Windows packaged HyperBot prerequisite is absent. */
export function requirePackagedEnvironment(info: TestInfo): PackagedEnvironment {
  if (process.platform !== "win32") {
    skipBlocked(info, "Windows packaged layer requires win32");
  }
  const executable = resolvePackagedExecutable();
  if (!executable) {
    skipBlocked(info, "No packaged ScienceDiscovery executable found (expected application/release/win-unpacked or installed app)");
  }
  const versionPath = join(dirname(executable), "resources", "version.json");
  if (!existsSync(versionPath)) {
    skipBlocked(info, `Packaged app has no resources/version.json at ${versionPath}`);
  }
  const version = JSON.parse(readFileSync(versionPath, "utf8")) as Record<string, unknown>;
  if (printableVersion(version.agentBackend) !== "hyperbot") {
    skipBlocked(info, `Packaged app is not a HyperBot build: agentBackend=${String(version.agentBackend)}`);
  }
  return { executable, version, executableSha256: sha256File(executable) };
}

function printableVersion(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function redacted(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(redacted);
  if (!value || typeof value !== "object") return value;
  const result: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
    result[key] = /token|secret|password|authorization/iu.test(key) ? "<redacted>" : redacted(entry);
  }
  return result;
}

export async function apiFetch(
  client: PackagedClientHandle,
  path: string,
  init: { method?: string; body?: BodyInit | Buffer; headers?: Record<string, string> } = {},
): Promise<Response> {
  const method = init.method ?? "GET";
  const options: RequestInit = {
    method,
    headers: {
      authorization: `Bearer ${client.apiToken}`,
      connection: "close",
      ...(init.headers ?? {}),
    },
    ...(init.body === undefined ? {} : { body: init.body as BodyInit }),
  };
  const attempts = method === "GET" || method === "HEAD" ? 3 : 1;
  let lastError: unknown;
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    try {
      return await fetch(client.apiOrigin + path, options);
    } catch (error) {
      lastError = error;
      if (attempt + 1 < attempts) await new Promise(resolve => setTimeout(resolve, 250));
    }
  }
  throw lastError;
}

export async function apiJson<T>(
  client: PackagedClientHandle,
  path: string,
  init: { method?: string; body?: unknown; headers?: Record<string, string> } = {},
): Promise<T> {
  const response = await apiFetch(client, path, {
    method: init.method ?? (init.body === undefined ? "GET" : "POST"),
    headers: {
      ...(init.body === undefined ? {} : { "content-type": "application/json" }),
      ...(init.headers ?? {}),
    },
    ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
  });
  const text = await response.text();
  if (!response.ok) {
    throw new Error(`${init.method ?? "GET"} ${path} -> HTTP ${response.status}: ${text}`);
  }
  return (text ? JSON.parse(text) : undefined) as T;
}

export async function readHealth(client: PackagedClientHandle): Promise<Record<string, unknown>> {
  const health = await apiJson<Record<string, unknown>>(client, "/api/health");
  expect(health.agentExecutor, "W/R layer must execute with HyperBot").toBe("hyperbot");
  expect(health.hyperbotConfigured, "HyperBot connection must be configured").toBe(true);
  return health;
}

/** Read-only evidence for the HyperBot build, Bot binding/capability and Runner. */
export function readHyperbotBinding(client: PackagedClientHandle): Record<string, unknown> {
  const directory = join(client.dataDir, "hyperbot");
  const connectionPath = join(directory, "connection.json");
  const bindingPath = join(directory, "binding.json");
  const result: Record<string, unknown> = {
    connectionPath,
    connectionPresent: existsSync(connectionPath),
    bindingPath,
    bindingPresent: existsSync(bindingPath),
  };
  for (const [key, path] of [["connection", connectionPath], ["binding", bindingPath]] as const) {
    if (!existsSync(path)) continue;
    try {
      result[key] = redacted(JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>);
    } catch (error) {
      result[`${key}Error`] = String(error);
    }
  }
  return result;
}

/** The API's token-free view of the active HyperBot connection and tool catalog. */
export async function readHyperbotConnection(client: PackagedClientHandle): Promise<Record<string, unknown>> {
  return apiJson<Record<string, unknown>>(client, "/api/hyperbot/connection");
}

/** The bundled HyperBot build identity shipped beside the packaged executable. */
export function readHyperbotBuild(environment: PackagedEnvironment): Record<string, unknown> {
  const root = join(dirname(environment.executable), "resources", "backend", "hyperbot");
  try {
    const revision = readFileSync(join(root, "revision"), "utf8").trim();
    const dependencies = JSON.parse(readFileSync(join(root, "dependencies.json"), "utf8")) as {
      node?: { version?: string; workspaceLockSha256?: string; deployLockSha256?: string };
    };
    const server = JSON.parse(readFileSync(join(root, "server", "package.json"), "utf8")) as { name?: string; version?: string };
    return {
      root,
      revision,
      nodeVersion: dependencies.node?.version ?? null,
      workspaceLockSha256: dependencies.node?.workspaceLockSha256 ?? null,
      deployLockSha256: dependencies.node?.deployLockSha256 ?? null,
      serverPackage: server.name ?? null,
      serverVersion: server.version ?? null,
    };
  } catch (error) {
    return { root, error: String(error) };
  }
}

export async function recordEnvironment(
  info: TestInfo,
  client: PackagedClientHandle,
  environment: PackagedEnvironment,
  extra: Record<string, unknown> = {},
): Promise<Record<string, unknown>> {
  const health = await readHealth(client);
  const binding = readHyperbotBinding(client);
  const hyperbotConnection = await readHyperbotConnection(client);
  const evidence = {
    recordedAt: new Date().toISOString(),
    platform: process.platform,
    arch: process.arch,
    executable: environment.executable,
    executableSha256: environment.executableSha256,
    packageVersion: environment.version,
    health,
    hyperbotBinding: binding,
    hyperbotConnection,
    hyperbotBuild: readHyperbotBuild(environment),
    ...extra,
  };
  writeEvidence(info, "environment.json", evidence);
  expect(health.runner, "health must report the Runner").toBeTruthy();
  return evidence;
}

export function writeEvidence(info: TestInfo, relativePath: string, data: unknown): string {
  const directory = info.outputPath("evidence");
  mkdirSync(directory, { recursive: true });
  const target = join(directory, relativePath);
  mkdirSync(dirname(target), { recursive: true });
  if (Buffer.isBuffer(data)) writeFileSync(target, data);
  else if (typeof data === "string") writeFileSync(target, data, "utf8");
  else writeFileSync(target, `${JSON.stringify(data, null, 2)}\n`, "utf8");
  return target;
}

export async function attachEvidence(info: TestInfo, name: string, relativePath: string, contentType: string): Promise<void> {
  await info.attach(name, { path: info.outputPath("evidence", relativePath), contentType });
}

export async function screenshot(info: TestInfo, win: Page, name: string): Promise<string> {
  const target = info.outputPath("evidence", name);
  mkdirSync(dirname(target), { recursive: true });
  await win.screenshot({ path: target });
  return target;
}

export async function registerModel(
  client: PackagedClientHandle,
  model: { apiToken: string; baseUrl: string; model: string; name?: string },
): Promise<{ id: string; [key: string]: unknown }> {
  return apiJson(client, "/api/models", {
    method: "POST",
    body: { apiToken: model.apiToken, baseUrl: model.baseUrl, model: model.model, name: model.name ?? model.model, vision: false },
  });
}

export async function createProjectAndSession(
  client: PackagedClientHandle,
  input: { projectName: string; sessionTitle: string; modelId: string },
): Promise<{ project: ProjectRecord; session: SessionRecord }> {
  const created = await apiJson<{ id: string; name: string; firstSession: { id: string }; project?: { id: string; name: string } }>(
    client,
    "/api/projects",
    { method: "POST", body: { name: input.projectName } },
  );
  const project = created.project ?? created;
  const session = await apiJson<SessionRecord>(client, `/api/sessions/${encodeURIComponent(created.firstSession.id)}`, {
    method: "PATCH",
    body: { modelId: input.modelId, title: input.sessionTitle },
  });
  return { project: { id: project.id, name: project.name, firstSession: created.firstSession }, session };
}

export async function createProject(client: PackagedClientHandle, name: string): Promise<ProjectRecord> {
  const created = await apiJson<{ id: string; name: string; firstSession: { id: string }; project?: { id: string; name: string } }>(
    client,
    "/api/projects",
    { method: "POST", body: { name } },
  );
  const project = created.project ?? created;
  return { id: project.id, name: project.name, firstSession: created.firstSession };
}

export async function disableAutomaticReview(client: PackagedClientHandle, sessionId: string): Promise<Record<string, unknown>> {
  const path = `/api/sessions/${encodeURIComponent(sessionId)}/reviewer-specialist/settings`;
  await apiJson<Record<string, unknown>>(client, path, {
    method: "PUT",
    body: { level: "quick", automaticReviewEnabled: false },
  });
  const settings = await apiJson<Record<string, unknown>>(client, path);
  expect(settings.automaticReviewEnabled, "automatic reviewer audits must be disabled").toBe(false);
  expect(settings.level, "reviewer audit level must remain quick").toBe("quick");
  return settings;
}

export async function readSession(client: PackagedClientHandle, sessionId: string): Promise<SessionRecord> {
  return apiJson<SessionRecord>(client, `/api/sessions/${encodeURIComponent(sessionId)}`);
}

export async function listProjectSessions(client: PackagedClientHandle, projectId: string): Promise<SessionRecord[]> {
  return apiJson<SessionRecord[]>(client, `/api/projects/${encodeURIComponent(projectId)}/sessions?state=all`);
}

export async function listRuns(client: PackagedClientHandle, sessionId: string): Promise<RunRecord[]> {
  return apiJson<RunRecord[]>(client, `/api/sessions/${encodeURIComponent(sessionId)}/runs`);
}

export async function waitForRunTerminal(
  client: PackagedClientHandle,
  sessionId: string,
  runId: string,
  timeout = 600_000,
): Promise<RunRecord> {
  const terminal = new Set(["completed", "failed", "cancelled", "interrupted", "blocked"]);
  let latest: RunRecord | undefined;
  await expect.poll(async () => {
    latest = (await listRuns(client, sessionId)).find(item => item.id === runId);
    return terminal.has(latest?.status ?? "");
  }, { timeout, intervals: [500, 1_000, 2_000], message: `run ${runId} should reach a terminal status` }).toBe(true);
  if (!latest) throw new Error(`run ${runId} disappeared`);
  if (latest.status === "failed") throw new Error(`run ${runId} failed: ${latest.error ?? JSON.stringify(latest)}`);
  return latest;
}

export async function sendPromptAndWaitRun(
  client: PackagedClientHandle,
  win: Page,
  sessionId: string,
  prompt: string,
  timeout = 600_000,
): Promise<RunRecord> {
  const before = new Set((await listRuns(client, sessionId)).map(run => run.id));
  const composer = win.locator("#composer-textarea");
  await expect(composer).toBeEditable({ timeout: 20_000 });
  await composer.fill(prompt);
  const responsePromise = win.waitForResponse(response =>
    response.request().method() === "POST"
    && new URL(response.url()).pathname === `/api/sessions/${sessionId}/messages`,
  { timeout: 30_000 });
  await win.locator(".composer").getByRole("button", { name: /^(Send|Add to queue|发送|加入队列)$/u }).click();
  const response = await responsePromise;
  expect(response.ok(), `POST messages returned HTTP ${response.status()}`).toBe(true);
  let created: RunRecord | undefined;
  await expect.poll(async () => {
    const runs = await listRuns(client, sessionId);
    created = runs.find(run => !before.has(run.id) && run.prompt === prompt && !run.automaticWake);
    return created?.id;
  }, { timeout: 30_000, message: "the UI submission should create a persisted Run" }).toBeTruthy();
  return waitForRunTerminal(client, sessionId, created!.id, timeout);
}

export async function openSessionThroughSidebar(
  win: Page,
  projectName: string,
  sessionTitle: string,
  sessionId: string,
  { expectComposer = true }: { expectComposer?: boolean } = {},
): Promise<void> {
  await expect(win.locator(".side-toggle").first()).toBeVisible({ timeout: 20_000 });
  if (!(await win.locator("aside.sidebar").isVisible().catch(() => false))) {
    const expand = win.getByRole("button", { name: /^(显示侧栏|Show sidebar)$/u });
    if (await expand.count()) await expand.first().click();
  }
  await expect(win.locator("aside.sidebar")).toBeVisible({ timeout: 20_000 });
  const projectToggle = win.locator(".side-project-toggle").filter({
    has: win.getByText(projectName, { exact: true }),
  });
  await expect(projectToggle).toBeVisible({ timeout: 20_000 });
  if (await projectToggle.getAttribute("aria-expanded") === "false") await projectToggle.click();
  const group = projectToggle.locator("xpath=../..");
  const row = group.locator(".side-row.side-sub").filter({
    has: win.locator(".side-session-name").and(win.getByText(sessionTitle, { exact: true })),
  });
  await expect(row).toBeVisible({ timeout: 20_000 });
  await row.locator(".side-session").click();
  await expect(row).toHaveClass(/\bis-active\b/, { timeout: 20_000 });
  await expect(win.locator("main[data-session-id]")).toHaveAttribute("data-session-id", sessionId, { timeout: 20_000 });
  if (expectComposer) await expect(win.locator("#composer-textarea")).toBeEditable({ timeout: 20_000 });
}

export async function ensureModelSelectedInWindow(win: Page, modelProfileId: string): Promise<void> {
  const modelPicker = win.getByRole("button", { name: "选择模型", exact: true });
  await modelPicker.waitFor({ state: "visible", timeout: 20_000 });
  const alreadySelected = await expect.poll(
    async () => await modelPicker.getAttribute("data-model-id"),
    { timeout: 10_000, intervals: [200, 500, 1_000] },
  ).toBe(modelProfileId).then(() => true).catch(() => false);
  if (alreadySelected) return;
  await ensureModelSelectedInWindowShared(win, modelProfileId);
}

export async function reloadAndOpenSession(
  win: Page,
  projectName: string,
  sessionTitle: string,
  sessionId: string,
  options: { expectComposer?: boolean } = {},
): Promise<void> {
  await win.reload({ waitUntil: "domcontentloaded" });
  await expect(win.locator("main[data-session-id]")).toBeVisible({ timeout: 30_000 });
  await openSessionThroughSidebar(win, projectName, sessionTitle, sessionId, options);
}

export async function waitForConversationSettled(win: Page): Promise<void> {
  const geometry = () => win.evaluate(() => {
    const node = document.querySelector(".conversation");
    return node ? `${node.scrollTop}:${node.scrollHeight}:${node.clientHeight}` : "";
  });
  await expect.poll(async () => {
    const before = await geometry();
    await new Promise(resolve => setTimeout(resolve, 600));
    const after = await geometry();
    return before !== "" && before === after;
  }, {
    timeout: 15_000,
    intervals: [200, 400, 800],
    message: "the conversation layout should settle before opening a menu",
  }).toBe(true);
}

export async function openExportDialog(win: Page): Promise<void> {
  const active = win.locator(".side-row.side-sub.is-active").first();
  await expect(active).toBeVisible({ timeout: 20_000 });
  await active.locator(".side-session-name").hover();
  await active.getByRole("button", { name: /^(会话菜单|Session menu)$/u }).click();
  const exportMenu = win.getByRole("menuitem", { name: /^(导出|Export)$/u }).first();
  await exportMenu.waitFor({ state: "visible", timeout: 10_000 });
  await exportMenu.press("ArrowRight");
  await win.getByRole("menuitem", { name: /^(导出会话|Export conversation)$/u }).click();
  await expect(win.getByRole("dialog", { name: /^(导出会话|Export conversation)$/u })).toBeVisible({ timeout: 20_000 });
}

export async function selectExportLevel(win: Page, level: "necessary" | "complete"): Promise<void> {
  const dialog = win.getByRole("dialog", { name: /^(导出会话|Export conversation)$/u });
  const option = dialog.locator(".research-package-profiles button").filter({
    hasText: level === "necessary" ? /必要导出|Necessary/u : /完整导出|Complete/u,
  }).first();
  await expect(option).toBeVisible({ timeout: 30_000 });
  if (await option.getAttribute("aria-pressed") !== "true") await option.click();
  await expect(option).toHaveAttribute("aria-pressed", "true", { timeout: 20_000 });
  await expect(dialog.getByRole("button", { name: /^(开始导出|Start export)$/u })).toBeEnabled({ timeout: 120_000 });
}

export async function exportPackageThroughUi(
  info: TestInfo,
  win: Page,
  client: PackagedClientHandle,
  level: "necessary" | "complete",
  targetPath: string,
): Promise<void> {
  await openExportDialog(win);
  await selectExportLevel(win, level);
  mkdirSync(dirname(targetPath), { recursive: true });
  await stubSaveDialog(client.app, targetPath);
  const dialog = win.getByRole("dialog", { name: /^(导出会话|Export conversation)$/u });
  await dialog.getByRole("button", { name: /^(开始导出|Start export)$/u }).click();
  await expect.poll(() => existsSync(targetPath) && statSync(targetPath).size > 0, {
    timeout: 180_000,
    intervals: [500, 1_000, 2_000],
    message: `exported package ${targetPath} should land on disk`,
  }).toBe(true);
  await expect(win.locator(".research-toast.is-success .research-toast-text").first())
    .toHaveText(/证据包已保存|Package saved/u, { timeout: 180_000 });
  const close = dialog.locator("button.modal-close");
  if (await close.isVisible().catch(() => false) && await close.isEnabled().catch(() => false)) await close.click();
  await expect(dialog).toBeHidden({ timeout: 20_000 });
  writeEvidence(info, `packages/${level}.sdresearch`, readFileSync(targetPath));
  writeEvidence(info, `packages/${level}.json`, {
    sourcePath: targetPath,
    sizeBytes: statSync(targetPath).size,
    sha256: sha256File(targetPath),
    exportedAt: new Date().toISOString(),
  });
}

export async function openImportDialog(win: Page): Promise<void> {
  const importButton = win.locator("button.side-import-button");
  if (!(await importButton.isVisible().catch(() => false))) {
    const toggle = win.locator("button.side-toggle");
    if (await toggle.isVisible().catch(() => false)) await toggle.click();
  }
  await win.locator("button.side-import-button").click();
  await expect(win.getByRole("dialog", { name: /^(导入会话|Import conversation)$/u })).toBeVisible({ timeout: 20_000 });
}

export async function closeImportDialog(win: Page): Promise<void> {
  const dialog = win.getByRole("dialog", { name: /^(导入会话|Import conversation)$/u });
  const close = dialog.locator("button.modal-close");
  if (await close.isVisible().catch(() => false) && await close.isEnabled().catch(() => false)) await close.click();
  else await dialog.getByRole("button", { name: /^(取消|Cancel)$/u }).click();
  await expect(dialog).toBeHidden({ timeout: 20_000 });
}

export interface PackageRefusalResult {
  status: number;
  body: Record<string, any>;
  text: string;
}

async function packagePostResult(response: Response): Promise<PackageRefusalResult> {
  const text = await response.text();
  let body: Record<string, any> = {};
  try { body = text ? JSON.parse(text) as Record<string, any> : {}; } catch { body = { raw: text }; }
  return { status: response.status, body, text };
}

export async function inspectPackageBytes(
  client: PackagedClientHandle,
  projectId: string,
  bytes: Buffer,
): Promise<PackageRefusalResult> {
  const response = await apiFetch(client, `/api/projects/${encodeURIComponent(projectId)}/research-package/inspect`, {
    method: "POST",
    headers: { "content-type": "application/octet-stream" },
    body: bytes,
  });
  return packagePostResult(response);
}

export async function importPackageBytes(
  client: PackagedClientHandle,
  projectId: string,
  targetSessionId: string,
  bytes: Buffer,
): Promise<PackageRefusalResult> {
  const query = new URLSearchParams({ sessionId: targetSessionId });
  const response = await apiFetch(
    client,
    `/api/projects/${encodeURIComponent(projectId)}/research-package/import?${query.toString()}`,
    {
      method: "POST",
      headers: { "content-type": "application/octet-stream" },
      body: bytes,
    },
  );
  return packagePostResult(response);
}

export interface ValidImportResult {
  inspectStatus: number;
  status: number;
  receipt: Record<string, any>;
  receiptPath?: string;
  responseBodyCaptured: boolean;
  importedSessionId: string;
}

function latestImportReceipt(dataDir: string, projectId: string): { receipt: Record<string, any>; path: string } | undefined {
  const root = join(dataDir, "projects", projectId, "research-packages");
  if (!existsSync(root)) return undefined;
  let best: { receipt: Record<string, any>; path: string; mtimeMs: number } | undefined;
  const walk = (directory: string): void => {
    for (const name of readdirSync(directory)) {
      const full = join(directory, name);
      let stat;
      try { stat = statSync(full); } catch { continue; }
      if (stat.isDirectory()) { walk(full); continue; }
      if (name !== "receipt.json") continue;
      try {
        const receipt = JSON.parse(readFileSync(full, "utf8")) as Record<string, any>;
        if (!best || stat.mtimeMs > best.mtimeMs) best = { receipt, path: full, mtimeMs: stat.mtimeMs };
      } catch { /* ignore unreadable receipt files */ }
    }
  };
  walk(root);
  return best ? { receipt: best.receipt, path: best.path } : undefined;
}

/** Import a package through the real UI and read the persisted receipt it produced. */
export async function importValidPackageThroughUi(
  client: PackagedClientHandle,
  win: Page,
  projectId: string,
  baselineSessionId: string,
  pkgPath: string,
): Promise<ValidImportResult> {
  await openImportDialog(win);
  const dialog = win.getByRole("dialog", { name: /^(导入会话|Import conversation)$/u });
  await dialog.locator(".research-import-select").selectOption(projectId);
  const inspectPromise = win.waitForResponse(response =>
    response.request().method() === "POST"
    && new URL(response.url()).pathname.endsWith("/research-package/inspect"),
  { timeout: 180_000 });
  const importPromise = win.waitForResponse(response =>
    response.request().method() === "POST"
    && new URL(response.url()).pathname.endsWith("/research-package/import"),
  { timeout: 180_000 });
  await dialog.locator(".research-package-upload-input").setInputFiles(pkgPath);
  const inspectResponse = await inspectPromise;
  const inspectStatus = inspectResponse.status();
  expect(inspectStatus, "valid package inspect must return HTTP 200").toBe(200);
  await expect(dialog.locator(".research-import-meta"), "valid package inspection metadata must render").toBeVisible({ timeout: 120_000 });
  await expect(dialog.getByRole("button", { name: /^(导入|Import)$/u })).toBeEnabled({ timeout: 120_000 });
  await dialog.getByRole("button", { name: /^(导入|Import)$/u }).click();
  const response = await importPromise;
  const status = response.status();
  let responseBody: Record<string, any> = {};
  let responseBodyCaptured = false;
  try {
    const text = await response.text();
    if (text) { responseBody = JSON.parse(text) as Record<string, any>; responseBodyCaptured = true; }
  } catch { /* Electron may evict the body; the persisted receipt below is authoritative. */ }
  await expect(dialog).toBeHidden({ timeout: 60_000 });
  const persisted = latestImportReceipt(client.dataDir, projectId);
  expect(persisted, "UI import must persist a receipt under the target project").toBeTruthy();
  const receipt = responseBodyCaptured && Array.isArray(responseBody.importedSessionIds)
    ? responseBody
    : persisted!.receipt;
  const importedSessionId = String(receipt.importedSessionIds?.[0] ?? "");
  expect(importedSessionId, "import receipt must name the imported session").not.toBe("");
  expect(importedSessionId, "import receipt must name a new session, not the baseline").not.toBe(baselineSessionId);
  return {
    inspectStatus,
    status,
    receipt,
    receiptPath: persisted!.path,
    responseBodyCaptured,
    importedSessionId,
  };
}

export async function waitForSnapshotReadOnly(win: Page): Promise<void> {
  await expect(win.locator(".research-package-resume")).toBeVisible({ timeout: 30_000 });
  await expect(win.locator("#composer-textarea")).toBeHidden({ timeout: 20_000 });
}

export function cleanupProjectAndModel(
  client: PackagedClientHandle,
  projectId: string | undefined,
  modelId: string | undefined,
): Promise<void> {
  const work: Promise<unknown>[] = [];
  if (projectId) {
    work.push(apiFetch(client, `/api/projects/${encodeURIComponent(projectId)}`, {
      method: "DELETE",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ confirmationId: projectId }),
    }).catch(() => undefined));
  }
  if (modelId) {
    work.push(apiFetch(client, `/api/models/${encodeURIComponent(modelId)}`, { method: "DELETE" }).catch(() => undefined));
  }
  return Promise.all(work).then(() => undefined);
}

export interface TreeEntry {
  path: string;
  kind: "file" | "directory" | "other";
  sizeBytes?: number;
}

export function snapshotTree(root: string, maxEntries = 5_000): { entries: TreeEntry[]; truncated: boolean } {
  const entries: TreeEntry[] = [];
  if (!existsSync(root)) return { entries, truncated: false };
  const walk = (directory: string, prefix: string): void => {
    if (entries.length >= maxEntries) return;
    for (const name of readdirSync(directory).sort()) {
      if (entries.length >= maxEntries) return;
      const full = join(directory, name);
      const relative = prefix ? `${prefix}/${name}` : name;
      let stat;
      try { stat = lstatSync(full); } catch { continue; }
      if (stat.isDirectory()) {
        entries.push({ path: relative, kind: "directory" });
        walk(full, relative);
      } else if (stat.isFile()) {
        entries.push({ path: relative, kind: "file", sizeBytes: stat.size });
      } else {
        entries.push({ path: relative, kind: "other" });
      }
    }
  };
  walk(root, "");
  return { entries, truncated: entries.length >= maxEntries };
}

export function listUploadDirectories(dataDir: string): string[] {
  const root = join(dataDir, "research-package-uploads");
  if (!existsSync(root)) return [];
  return readdirSync(root, { withFileTypes: true }).map(entry => entry.name).sort();
}

/** Find paths whose basename matches `predicate`, optionally skipping whole directory names. */
export function findNamedEntries(
  root: string,
  predicate: (name: string) => boolean,
  skippedDirectories: ReadonlySet<string> = new Set(),
  maxEntries = 20_000,
): string[] {
  const matches: string[] = [];
  if (!existsSync(root)) return matches;
  const walk = (directory: string, prefix: string): void => {
    if (matches.length >= maxEntries) return;
    for (const name of readdirSync(directory).sort()) {
      if (matches.length >= maxEntries) return;
      const full = join(directory, name);
      const relative = prefix ? `${prefix}/${name}` : name;
      let stat;
      try { stat = lstatSync(full); } catch { continue; }
      if (stat.isDirectory()) {
        if (skippedDirectories.has(name)) continue;
        if (predicate(name)) matches.push(`${relative}/`);
        walk(full, relative);
      } else if (predicate(name)) {
        matches.push(relative);
      }
    }
  };
  walk(root, "");
  return matches;
}

export interface TarMutation {
  path: string;
  type: "0" | "1" | "2";
  content?: Buffer;
  linkName?: string;
}

function readTarOctal(header: Buffer, offset: number, length: number): number {
  const text = header.subarray(offset, offset + length).toString("ascii").replace(/\0.*$/u, "").trim();
  if (!text) return 0;
  const value = Number.parseInt(text, 8);
  if (!Number.isSafeInteger(value) || value < 0) throw new Error(`Unparseable tar octal field: ${text}`);
  return value;
}

function writeTarOctal(header: Buffer, offset: number, length: number, value: number): void {
  const text = value.toString(8).padStart(length - 1, "0");
  if (text.length > length - 1) throw new Error(`tar field overflows at ${offset}: ${value}`);
  header.write(text, offset, length - 1, "ascii");
  header[offset + length - 1] = 0;
}

function buildTarHeader(entry: TarMutation, size: number): Buffer {
  if (Buffer.byteLength(entry.path, "utf8") > 100) throw new Error(`tar path exceeds 100 bytes: ${entry.path}`);
  if (entry.linkName && Buffer.byteLength(entry.linkName, "utf8") > 100) {
    throw new Error(`tar linkName exceeds 100 bytes: ${entry.linkName}`);
  }
  const header = Buffer.alloc(512);
  header.write(entry.path, 0, 100, "utf8");
  writeTarOctal(header, 100, 8, 0o644);
  writeTarOctal(header, 108, 8, 0);
  writeTarOctal(header, 116, 8, 0);
  writeTarOctal(header, 124, 12, size);
  writeTarOctal(header, 136, 12, Math.floor(Date.now() / 1000));
  header.fill(0x20, 148, 156);
  header[156] = entry.type === "0" ? 0 : entry.type.charCodeAt(0);
  if (entry.linkName) header.write(entry.linkName, 157, 100, "utf8");
  header.write("ustar\0", 257, 6, "ascii");
  header.write("00", 263, 2, "ascii");
  const checksum = header.reduce((sum, byte) => sum + byte, 0);
  header.write(checksum.toString(8).padStart(6, "0"), 148, 6, "ascii");
  header[154] = 0;
  header[155] = 0x20;
  return header;
}

/** Append one tar entry to a gzip(.sdresearch) archive without repacking its existing members. */
export function appendTarGzipEntry(validPackage: Buffer, entry: TarMutation): Buffer {
  const raw = gunzipSync(validPackage);
  let offset = 0;
  let foundEnd = false;
  while (offset + 512 <= raw.length) {
    const header = raw.subarray(offset, offset + 512);
    if (header.every(byte => byte === 0)) { foundEnd = true; break; }
    const size = readTarOctal(header, 124, 12);
    offset += 512 + Math.ceil(size / 512) * 512;
  }
  if (!foundEnd) throw new Error("Valid package tar has no end-of-archive marker");
  const content = entry.content ?? Buffer.alloc(0);
  const padding = Buffer.alloc((512 - (content.length % 512)) % 512);
  return gzipSync(Buffer.concat([
    raw.subarray(0, offset),
    buildTarHeader(entry, content.length),
    content,
    padding,
    Buffer.alloc(1024),
  ]));
}
