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
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { gunzipSync } from "node:zlib";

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

export interface ArtifactRecord {
  id: string;
  name: string;
  currentVersion?: number;
  [key: string]: unknown;
}

export interface ArtifactVersionRecord {
  id: string;
  version: number;
  [key: string]: unknown;
}

export interface RunRecord {
  id: string;
  prompt: string;
  status: string;
  error?: string;
  automaticWake?: boolean;
  createdAt?: string;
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

export function writeEvidenceFile(info: TestInfo, relativePath: string, sourcePath: string): string {
  const directory = info.outputPath("evidence");
  mkdirSync(directory, { recursive: true });
  const target = join(directory, relativePath);
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, readFileSync(sourcePath));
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
): Promise<{ project: { id: string; name: string; firstSession: { id: string } }; session: SessionRecord }> {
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

export async function createProject(
  client: PackagedClientHandle,
  name: string,
): Promise<{ id: string; name: string; firstSession: { id: string } }> {
  const created = await apiJson<{ id: string; name: string; firstSession: { id: string }; project?: { id: string; name: string } }>(
    client,
    "/api/projects",
    { method: "POST", body: { name } },
  );
  const project = created.project ?? created;
  return { id: project.id, name: project.name, firstSession: created.firstSession };
}

export async function patchSession(
  client: PackagedClientHandle,
  sessionId: string,
  body: Record<string, unknown>,
): Promise<SessionRecord> {
  return apiJson<SessionRecord>(client, `/api/sessions/${encodeURIComponent(sessionId)}`, {
    method: "PATCH",
    body,
  });
}

/**
 * Disable automatic Reviewer Specialist audits for one session and verify the
 * persisted settings, so deterministic transcript assertions cannot race the
 * quiet-window checkpoint publication.
 */
export async function disableAutomaticReview(
  client: PackagedClientHandle,
  sessionId: string,
): Promise<Record<string, unknown>> {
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

export async function uploadWorkspaceFile(
  client: PackagedClientHandle,
  sessionId: string,
  name: string,
  content: string,
): Promise<Record<string, unknown>> {
  const form = new FormData();
  form.append("files", new Blob([content], { type: "text/markdown" }), name);
  const response = await apiFetch(client, `/api/sessions/${encodeURIComponent(sessionId)}/workspace/upload`, {
    method: "POST",
    body: form,
  });
  const text = await response.text();
  expect(response.status, `workspace upload returned ${response.status}: ${text}`).toBe(201);
  return JSON.parse(text) as Record<string, unknown>;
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

/**
 * Make sure the composer points at the model profile used by the session.
 *
 * A session created with its model already set (or one restored on reload)
 * opens with that model selected; opening the menu only to click the row that
 * is already current can race with the transcript's post-open scroll, which
 * dismisses an open menu. Read the selected profile from the picker first and
 * fall back to the menu only when a different profile is selected.
 */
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

/**
 * Wait until the conversation transcript stops resizing and moving. The
 * transcript auto-pins to its bottom whenever its content grows; a menu opened
 * while that pin is still pending is dismissed by the scroll that follows, so
 * tests that open a message menu must wait for the layout to settle first.
 */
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
    message: "the conversation layout should settle before opening a message menu",
  }).toBe(true);
}

export async function readPackagePreview(
  client: PackagedClientHandle,
  projectId: string,
  sessionId: string,
  level: "necessary" | "complete",
): Promise<Record<string, any>> {
  const query = new URLSearchParams({
    sessionId,
    level,
    includeFullTrajectory: "0",
    includeFullMemoryGraph: "0",
  });
  return apiJson<Record<string, any>>(
    client,
    `/api/projects/${encodeURIComponent(projectId)}/research-package/preview?${query.toString()}`,
  );
}

export async function readTrajectory(client: PackagedClientHandle, sessionId: string): Promise<Record<string, any>> {
  return apiJson<Record<string, any>>(client, `/api/sessions/${encodeURIComponent(sessionId)}/trajectory`);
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
  // The native save dialog is stubbed in the main process before the export click.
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

export interface ParsedPackage {
  path: string;
  bytes: Buffer;
  checksum: string;
  files: Map<string, Buffer>;
  manifest: Record<string, any>;
  records: Record<string, any>;
  inventory: Array<Record<string, any>>;
}

function readNullTerminated(bytes: Buffer): string {
  const end = bytes.indexOf(0);
  return bytes.subarray(0, end < 0 ? bytes.length : end).toString("utf8");
}

/** Extract a gzip(tar) .sdresearch package without depending on a tar library. */
export function extractPackage(path: string): ParsedPackage {
  const bytes = readFileSync(path);
  const tar = gunzipSync(bytes);
  const files = new Map<string, Buffer>();
  let offset = 0;
  let pendingName: string | undefined;
  while (offset + 512 <= tar.length) {
    const header = tar.subarray(offset, offset + 512);
    if (header.every(byte => byte === 0)) break;
    const prefix = readNullTerminated(header.subarray(345, 500));
    let name = readNullTerminated(header.subarray(0, 100));
    if (prefix) name = `${prefix}/${name}`;
    const size = Number.parseInt(readNullTerminated(header.subarray(124, 136)).trim() || "0", 8);
    const type = String.fromCharCode(header[156] ?? 48);
    const data = tar.subarray(offset + 512, offset + 512 + size);
    if (type === "L") {
      pendingName = readNullTerminated(data);
    } else if (type === "0" || type === "\0") {
      const finalName = pendingName ?? name;
      pendingName = undefined;
      files.set(finalName, Buffer.from(data));
    }
    offset += 512 + Math.ceil(size / 512) * 512;
  }
  const manifestBytes = files.get("manifest.json");
  const recordsBytes = files.get("records.json");
  if (!manifestBytes) throw new Error(`package ${path} has no manifest.json`);
  if (!recordsBytes) throw new Error(`package ${path} has no records.json`);
  const manifest = JSON.parse(manifestBytes.toString("utf8")) as Record<string, any>;
  const records = JSON.parse(recordsBytes.toString("utf8")) as Record<string, any>;
  const inventory = Array.isArray(manifest.inventory) ? manifest.inventory as Array<Record<string, any>> : [];
  for (const entry of inventory) {
    const file = files.get(String(entry.path));
    if (!file) throw new Error(`package ${path} inventory entry missing: ${String(entry.path)}`);
    if (file.byteLength !== entry.sizeBytes) throw new Error(`package ${path} size mismatch: ${String(entry.path)}`);
    if (sha256Bytes(file) !== entry.checksum) throw new Error(`package ${path} checksum mismatch: ${String(entry.path)}`);
  }
  if (!files.has("README.md")) throw new Error(`package ${path} has no README.md`);
  return { path, bytes, checksum: sha256Bytes(bytes), files, manifest, records, inventory };
}

export async function inspectPackage(
  client: PackagedClientHandle,
  projectId: string,
  pkg: ParsedPackage,
): Promise<Record<string, any>> {
  const response = await apiFetch(client, `/api/projects/${encodeURIComponent(projectId)}/research-package/inspect`, {
    method: "POST",
    headers: { "content-type": "application/octet-stream" },
    body: pkg.bytes,
  });
  const text = await response.text();
  if (!response.ok) throw new Error(`inspect -> HTTP ${response.status}: ${text}`);
  const inspection = JSON.parse(text) as Record<string, any>;
  expect(inspection.valid, "package inspection must be valid").toBe(true);
  expect(inspection.packageChecksum, "inspection checksum must be the package bytes checksum").toBe(pkg.checksum);
  expect(inspection.manifest.inventory, "inspection inventory must equal the parsed manifest inventory").toEqual(pkg.inventory);
  return inspection;
}

export async function importPackage(
  client: PackagedClientHandle,
  projectId: string,
  targetSessionId: string | undefined,
  pkg: ParsedPackage,
  inspectionChecksum?: string,
): Promise<Record<string, any>> {
  const query = new URLSearchParams();
  if (targetSessionId) query.set("sessionId", targetSessionId);
  if (inspectionChecksum) query.set("inspectionChecksum", inspectionChecksum);
  const response = await apiFetch(
    client,
    `/api/projects/${encodeURIComponent(projectId)}/research-package/import?${query.toString()}`,
    {
      method: "POST",
      headers: { "content-type": "application/octet-stream" },
      body: inspectionChecksum ? Buffer.alloc(0) : pkg.bytes,
    },
  );
  const text = await response.text();
  if (!response.ok) throw new Error(`import -> HTTP ${response.status}: ${text}`);
  const receipt = JSON.parse(text) as Record<string, any>;
  expect(receipt.importedSessionIds?.length, "import must return the imported session ids").toBeGreaterThan(0);
  return receipt;
}

export async function importPackageThroughUi(
  client: PackagedClientHandle,
  win: Page,
  projectId: string,
  pkgPath: string,
): Promise<{ status: number; receipt: Record<string, any> }> {
  const importButton = win.locator("button.side-import-button");
  if (!(await importButton.isVisible().catch(() => false))) {
    const toggle = win.locator("button.side-toggle");
    if (await toggle.isVisible().catch(() => false)) await toggle.click();
  }
  await win.locator("button.side-import-button").click();
  const dialog = win.getByRole("dialog", { name: /^(导入会话|Import conversation)$/u });
  await expect(dialog).toBeVisible({ timeout: 20_000 });
  await dialog.locator(".research-import-select").selectOption(projectId);
  const responsePromise = win.waitForResponse(response =>
    response.request().method() === "POST"
    && new URL(response.url()).pathname.endsWith("/research-package/import"),
  { timeout: 180_000 });
  await dialog.locator(".research-package-upload-input").setInputFiles(pkgPath);
  await expect(dialog.getByRole("button", { name: /^(导入|Import)$/u })).toBeEnabled({ timeout: 120_000 });
  await dialog.getByRole("button", { name: /^(导入|Import)$/u }).click();
  const response = await responsePromise;
  const status = response.status();
  const receipt = status >= 200 && status < 300 ? await response.json() as Record<string, any> : { error: await response.text() };
  await expect(dialog).toBeHidden({ timeout: 60_000 });
  return { status, receipt };
}

export async function readArtifacts(client: PackagedClientHandle, sessionId: string): Promise<ArtifactRecord[]> {
  return apiJson<ArtifactRecord[]>(client, `/api/sessions/${encodeURIComponent(sessionId)}/artifacts`);
}

export async function readArtifactVersions(
  client: PackagedClientHandle,
  sessionId: string,
  artifactId: string,
): Promise<ArtifactVersionRecord[]> {
  return apiJson<ArtifactVersionRecord[]>(
    client,
    `/api/sessions/${encodeURIComponent(sessionId)}/artifacts/${encodeURIComponent(artifactId)}/versions`,
  );
}

export async function readArtifactContent(
  client: PackagedClientHandle,
  sessionId: string,
  versionId: string,
): Promise<string> {
  const response = await apiFetch(
    client,
    `/api/sessions/${encodeURIComponent(sessionId)}/artifact-versions/${encodeURIComponent(versionId)}/content`,
  );
  const text = await response.text();
  if (!response.ok) throw new Error(`artifact content -> HTTP ${response.status}: ${text}`);
  return text;
}

export interface ResearchContinuationOperation {
  id: string;
  state: string;
  entrySessionId?: string;
  sourceSessionId?: string;
  error?: string;
  [key: string]: unknown;
}

export async function waitContinuationReady(
  client: PackagedClientHandle,
  sourceSessionId: string,
  operationId: string,
  timeout = 180_000,
): Promise<ResearchContinuationOperation> {
  let latest: ResearchContinuationOperation | undefined;
  await expect.poll(async () => {
    const operation = await apiJson<ResearchContinuationOperation>(
      client,
      `/api/sessions/${encodeURIComponent(sourceSessionId)}/research-continuations/${encodeURIComponent(operationId)}`,
    );
    latest = operation;
    return operation.state;
  }, { timeout, intervals: [500, 1_000, 2_000], message: `operation ${operationId} should become ready` }).toBe("ready");
  if (!latest?.entrySessionId) throw new Error(`operation ${operationId} is ready without entrySessionId`);
  return latest;
}

export async function startContinuation(
  client: PackagedClientHandle,
  sourceSessionId: string,
): Promise<ResearchContinuationOperation> {
  const started = await apiJson<ResearchContinuationOperation>(
    client,
    `/api/sessions/${encodeURIComponent(sourceSessionId)}/research-continuations`,
    { method: "POST", body: { requestId: randomUUID() } },
  );
  return waitContinuationReady(client, sourceSessionId, started.id);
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


export interface SessionSettingsRecord {
  overrides: Record<string, unknown>;
  effective: Record<string, any>;
  sources?: Record<string, string>;
  [key: string]: unknown;
}

export async function readSessionSettings(
  client: PackagedClientHandle,
  sessionId: string,
): Promise<SessionSettingsRecord> {
  return apiJson<SessionSettingsRecord>(client, `/api/sessions/${encodeURIComponent(sessionId)}/settings`);
}

export async function replaceSessionSettings(
  client: PackagedClientHandle,
  sessionId: string,
  overrides: Record<string, unknown>,
): Promise<SessionSettingsRecord> {
  return apiJson<SessionSettingsRecord>(client, `/api/sessions/${encodeURIComponent(sessionId)}/settings`, {
    method: "PUT",
    body: overrides,
  });
}

export async function listWorkspaceFiles(
  client: PackagedClientHandle,
  sessionId: string,
): Promise<Array<{ path: string; size: number; modifiedAt?: string; [key: string]: unknown }>> {
  return apiJson(client, `/api/sessions/${encodeURIComponent(sessionId)}/files`);
}

export async function readRunEvents(
  client: PackagedClientHandle,
  sessionId: string,
  runId: string,
): Promise<Array<Record<string, any>>> {
  return apiJson(client, `/api/sessions/${encodeURIComponent(sessionId)}/runs/${encodeURIComponent(runId)}/events`);
}

export async function readRunStreamEvents(
  client: PackagedClientHandle,
  sessionId: string,
  runId: string,
  streamId: string,
): Promise<Array<Record<string, any>>> {
  return apiJson(
    client,
    `/api/sessions/${encodeURIComponent(sessionId)}/runs/${encodeURIComponent(runId)}/streams/${encodeURIComponent(streamId)}/events`,
  );
}

function runEventPayload(row: Record<string, any>): Record<string, any> {
  return row.event && typeof row.event === "object" ? row.event as Record<string, any> : row;
}

function runEventType(row: Record<string, any>): string {
  const payload = runEventPayload(row);
  return String(payload.type ?? row.type ?? "unknown");
}

function runEventStreamId(row: Record<string, any>): string | undefined {
  const payload = runEventPayload(row);
  if (payload.type === "subagent.updated" && typeof payload.subagent?.id === "string") {
    return `subagent-${payload.subagent.id}`;
  }
  if (payload.type === "tool.completed" && typeof payload.trace?.outputStream === "string") {
    return payload.trace.outputStream;
  }
  return undefined;
}

export async function readIdeaTreeGraph(
  client: PackagedClientHandle,
  sessionId: string,
): Promise<Record<string, any>> {
  const path = `/api/sessions/${encodeURIComponent(sessionId)}/idea-tree/graph`;
  const deadline = Date.now() + 30_000;
  for (;;) {
    try {
      return await apiJson(client, path);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      // A packaged launch can answer its UI before the Evolve sidecar is
      // healthy (observed ~3.6s after the API is ready); the graph guard
      // refreshes Evolve availability and returns 503 during that window.
      if (!message.includes("HTTP 503") || !message.includes("Evolve") || Date.now() >= deadline) throw error;
      await new Promise((resolveWait) => setTimeout(resolveWait, 500));
    }
  }
}

export async function createConversationBranch(
  client: PackagedClientHandle,
  sourceSessionId: string,
  messageId: string,
): Promise<ResearchContinuationOperation> {
  const started = await apiJson<ResearchContinuationOperation>(
    client,
    `/api/sessions/${encodeURIComponent(sourceSessionId)}/conversation-branches`,
    { method: "POST", body: { messageId, requestId: randomUUID() } },
  );
  return waitContinuationReady(client, sourceSessionId, started.id);
}

export function workspaceDiskRoot(
  client: PackagedClientHandle,
  projectId: string,
  sessionId: string,
): string {
  return join(client.dataDir, "projects", projectId, "sessions", sessionId, "workspace");
}

export function readWorkspaceDiskHash(
  client: PackagedClientHandle,
  projectId: string,
  sessionId: string,
  relativePath: string,
): string {
  return sha256File(join(workspaceDiskRoot(client, projectId, sessionId), relativePath));
}

function stableValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stableValue);
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(Object.entries(value as Record<string, unknown>)
    .filter(([, entry]) => entry !== undefined)
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([key, entry]) => [key, stableValue(entry)]));
}

export function stableJson(value: unknown): string {
  return JSON.stringify(stableValue(value));
}

export function canonicalHash(value: unknown): string {
  return sha256Bytes(Buffer.from(stableJson(value), "utf8"));
}

export interface SessionStateCapture {
  projectId: string;
  sessionId: string;
  session: {
    title: string;
    researchSnapshot: unknown;
    conversationBranch: unknown;
    messages: Array<Record<string, unknown>>;
  };
  artifacts: Array<Record<string, unknown>>;
  artifactVersions: Array<Record<string, any>>;
  workspace: Array<Record<string, unknown>>;
  runs: Array<Record<string, unknown>>;
  trajectory: { entries: number; untimed: number; historical: number; agents: number; runIds: string[]; warnings: number };
  ideaTree: { hasIdeaTreeRun: boolean; treeIds: string[]; nodes: number; edges: number };
  settings: { effective: Record<string, unknown>; overrides: Record<string, unknown> };
  snapshotFile: { storagePath?: string; size: number; sha256: string } | null;
  stateHash: string;
}

function trajectorySummary(index: Record<string, any> | undefined): SessionStateCapture["trajectory"] {
  const entries = Array.isArray(index?.entries) ? index.entries : [];
  const untimed = Array.isArray(index?.untimedEntries) ? index.untimedEntries
    : Array.isArray(index?.historicalEntries) ? index.historicalEntries : [];
  const historical = Array.isArray(index?.historicalEntries) ? index.historicalEntries : [];
  const agents = Array.isArray(index?.agents) ? index.agents : [];
  const runIds = Array.isArray(index?.runIds) ? index.runIds.map(String).sort() : [];
  const warnings = Array.isArray(index?.warnings) ? index.warnings : [];
  return {
    entries: entries.length,
    untimed: untimed.length,
    historical: historical.length,
    agents: agents.length,
    runIds,
    warnings: warnings.length,
  };
}

function ideaTreeSummary(graph: Record<string, any>): SessionStateCapture["ideaTree"] {
  const tree = graph.graph ?? graph.tree ?? null;
  const nodes = Array.isArray(tree?.nodes) ? tree.nodes.length : 0;
  const edges = Array.isArray(tree?.edges) ? tree.edges.length : 0;
  return {
    hasIdeaTreeRun: graph.hasIdeaTreeRun === true,
    treeIds: Array.isArray(graph.treeIds) ? graph.treeIds.map(String).sort() : [],
    nodes,
    edges,
  };
}

/** Read a complete, comparable snapshot of one Session's persisted state. */
export async function captureSessionState(
  client: PackagedClientHandle,
  projectId: string,
  sessionId: string,
): Promise<SessionStateCapture> {
  const session = await readSession(client, sessionId);
  const messages = (Array.isArray(session.messages) ? session.messages : []).map(message => ({
    id: message.id,
    role: message.role,
    kind: message.kind,
    content: message.content,
    createdAt: message.createdAt,
    references: message.references,
    annotations: message.annotations,
  }));
  const artifacts = await readArtifacts(client, sessionId);
  const artifactVersions: Array<Record<string, any>> = [];
  for (const artifact of [...artifacts].sort((left, right) => String(left.name).localeCompare(String(right.name)))) {
    const versions = await readArtifactVersions(client, sessionId, artifact.id);
    for (const version of [...versions].sort((left, right) => Number(left.version) - Number(right.version))) {
      artifactVersions.push({
        artifactId: artifact.id,
        artifactName: artifact.name,
        ...version,
        contentSha256: sha256Bytes(Buffer.from(await readArtifactContent(client, sessionId, String(version.id)))),
      });
    }
  }
  const workspace: Array<Record<string, unknown>> = [];
  for (const file of [...await listWorkspaceFiles(client, sessionId)].sort((left, right) => left.path.localeCompare(right.path))) {
    workspace.push({ ...file, diskSha256: readWorkspaceDiskHash(client, projectId, sessionId, file.path) });
  }
  const runs: Array<Record<string, unknown>> = [];
  for (const run of [...await listRuns(client, sessionId)].sort((left, right) => String(left.id).localeCompare(String(right.id)))) {
    const pending = ["main"];
    const seenStreams = new Set<string>();
    const streams: Array<Record<string, unknown>> = [];
    while (pending.length) {
      const streamId = pending.shift()!;
      if (seenStreams.has(streamId)) continue;
      seenStreams.add(streamId);
      const events = streamId === "main"
        ? await readRunEvents(client, sessionId, run.id)
        : await readRunStreamEvents(client, sessionId, run.id, streamId);
      const eventTypes: Record<string, number> = {};
      for (const event of events) {
        const type = runEventType(event);
        eventTypes[type] = (eventTypes[type] ?? 0) + 1;
        const childStream = runEventStreamId(event);
        if (childStream && !seenStreams.has(childStream)) pending.push(childStream);
      }
      streams.push({
        streamId,
        kind: streamId === "main" ? "main" : streamId.startsWith("subagent-") ? "subagent" : streamId.startsWith("tool-") ? "tool" : "other",
        eventsCount: events.length,
        eventsHash: canonicalHash(events),
        eventTypes,
      });
    }
    streams.sort((left, right) => String(left.kind).localeCompare(String(right.kind))
      || String(left.streamId).localeCompare(String(right.streamId)));
    const mainStream = streams.find(stream => stream.streamId === "main")!;
    runs.push({
      id: run.id,
      prompt: run.prompt,
      status: run.status,
      assistantMessageId: run.assistantMessageId,
      createdAt: run.createdAt,
      finishedAt: run.finishedAt,
      eventsCount: Number(mainStream.eventsCount),
      eventsHash: mainStream.eventsHash,
      eventTypes: mainStream.eventTypes,
      totalEventsCount: streams.reduce((total, stream) => total + Number(stream.eventsCount), 0),
      streams,
    });
  }
  const trajectory = trajectorySummary(await readTrajectory(client, sessionId));
  const ideaTree = ideaTreeSummary(await readIdeaTreeGraph(client, sessionId));
  const settings = await readSessionSettings(client, sessionId);
  let snapshotFile: SessionStateCapture["snapshotFile"] = null;
  const storagePath = typeof session.researchSnapshot?.storagePath === "string" ? session.researchSnapshot.storagePath : undefined;
  if (storagePath) {
    const resolved = join(client.dataDir, storagePath);
    snapshotFile = { storagePath, size: statSync(resolved).size, sha256: sha256File(resolved) };
  }
  const state: Omit<SessionStateCapture, "stateHash"> = {
    projectId,
    sessionId,
    session: {
      title: session.title,
      researchSnapshot: session.researchSnapshot,
      conversationBranch: session.conversationBranch,
      messages,
    },
    artifacts: artifacts as unknown as Array<Record<string, unknown>>,
    artifactVersions,
    workspace,
    runs,
    trajectory,
    ideaTree,
    settings: { effective: settings.effective, overrides: settings.overrides },
    snapshotFile,
  };
  return { ...state, stateHash: canonicalHash(state) };
}
