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
 * Shared harness for the M08 session-package lifecycle journeys.
 *
 * The fixture is a real packaged Windows Electron client running the real
 * HyperBot agent loop against a deterministic local OpenAI-compatible model.
 * Everything here only observes the product: it creates a fixture session,
 * reads API snapshots, drives the existing package dialogs, and records
 * evidence. No product code is imported or changed.
 */
import { createHash, randomBytes } from "node:crypto";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { createGunzip } from "node:zlib";
import { appendFileSync, closeSync, createReadStream, existsSync, mkdirSync, openSync, readFileSync, readdirSync, statSync, writeFileSync, writeSync } from "node:fs";
import { dirname, join, relative, sep } from "node:path";

import { expect, type Page } from "@playwright/test";

import {
  configureModelThroughFirstRunUi,
  ensureModelSelectedInWindow,
  launchPackagedClient,
  openNewSessionThroughUi,
  readConfiguredModelProfileId,
  type PackagedClientHandle,
} from "./support.ts";

export const M08_SESSION_TITLE = "M08 Package Session";

type ToolMsg = { role?: string; content?: unknown };

function lastToolJson(messages: ToolMsg[]): Record<string, unknown> | undefined {
  for (const message of [...messages].reverse()) {
    if (message.role !== "tool") continue;
    const content = typeof message.content === "string" ? message.content : JSON.stringify(message.content);
    try {
      const parsed = JSON.parse(content) as Record<string, unknown>;
      if (parsed.artifact_id) return parsed;
      if (typeof parsed.result === "string") {
        try {
          const nested = JSON.parse(parsed.result) as Record<string, unknown>;
          if (nested.artifact_id) return nested;
        } catch { /* ignore */ }
      }
    } catch { /* ignore */ }
  }
  return undefined;
}

export interface M08ModelServer {
  baseUrl: string;
  logFile: string;
  stop(): Promise<void>;
}

/** Deterministic model that executes the real tool loop: write v1, declare v1,
 *  write v2, declare v2, start a completed subagent, then finish. */
export async function startM08ModelServer(logFile: string): Promise<M08ModelServer> {
  let mainStep = 0;
  let subagentDone = 0;
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const raw = Buffer.concat(chunks).toString("utf8");
    let json: any = raw;
    try { json = JSON.parse(raw); } catch { /* not json */ }
    appendFileSync(logFile, JSON.stringify({
      at: new Date().toISOString(),
      url: req.url,
      method: req.method,
      stream: json?.stream,
      hasTools: Boolean(json?.tools?.length),
      toolNames: json?.tools?.map((tool: { function?: { name?: string } }) => tool.function?.name),
      messages: json?.messages?.map((message: any) => ({
        role: message.role,
        content: typeof message.content === "string" ? message.content.slice(0, 160) : message.content,
        tool_calls: message.tool_calls?.map((call: any) => call.function?.name),
      })),
    }) + "\n");
    if (req.url?.endsWith("/models")) {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ data: [{ id: "m08-model" }] }));
      return;
    }
    if (req.url?.includes("/chat/completions")) {
      const body = json as { stream?: boolean; model?: string; messages?: ToolMsg[] };
      const messages = body.messages ?? [];
      const system = String(messages.find(message => message.role === "system")?.content ?? "");
      if (body.stream === false || !json?.tools?.length) {
        const title = system.includes("concise title") || system.includes("Create a concise title");
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({
          id: "m08-chat",
          object: "chat.completion",
          created: 1,
          model: body.model ?? "m08-model",
          choices: [{ index: 0, message: { role: "assistant", content: title ? M08_SESSION_TITLE : "OK" }, finish_reason: "stop" }],
          usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
        }));
        return;
      }
      const isSubagent = system.includes("Applied subagent preset general-purpose");
      res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
      const chunk = (delta: Record<string, unknown>, finish: string | null, usage?: Record<string, number>) => {
        res.write(`data: ${JSON.stringify({ id: "m08-chat", object: "chat.completion.chunk", created: 1, model: "m08-model", choices: [{ index: 0, delta, finish_reason: finish }], ...(usage ? { usage } : {}) })}\n\n`);
      };
      if (isSubagent) {
        subagentDone += 1;
        chunk({ role: "assistant", content: "SUBTASK_OK" }, null);
        chunk({}, "stop", { prompt_tokens: 5, completion_tokens: 2, total_tokens: 7 });
        res.end("data: [DONE]\n\n");
        return;
      }
      let tool: { name: string; args: Record<string, unknown> } | undefined;
      let text: string | undefined;
      const found = lastToolJson(messages);
      if (mainStep === 0) tool = { name: "write_file", args: { path: "reports/finding.md", content: "# Finding v1\nM08 fixture v1\n" } };
      else if (mainStep === 1) tool = { name: "declare_artifact", args: { path: "reports/finding.md", name: "finding.md", description: "M08 fixture v1" } };
      else if (mainStep === 2) tool = { name: "write_file", args: { path: "reports/finding.md", content: "# Finding v2\nM08 fixture v2\n" } };
      else if (mainStep === 3) tool = { name: "declare_artifact", args: { artifact_id: String(found?.artifact_id ?? ""), base_version_id: String(found?.version_id ?? ""), path: "reports/finding.md", description: "M08 fixture v2" } };
      else if (mainStep === 4) tool = { name: "task", args: { description: "M08 subtask", prompt: "Reply with SUBTASK_OK and do not call any tools." } };
      else text = "M08_FIXTURE_READY";
      if (tool) {
        mainStep += 1;
        chunk({ role: "assistant", tool_calls: [{ index: 0, id: `call-m08-${mainStep}`, type: "function", function: { name: tool.name, arguments: JSON.stringify(tool.args) } }] }, null);
        chunk({}, "tool_calls", { prompt_tokens: 20, completion_tokens: 10, total_tokens: 30 });
      } else {
        chunk({ role: "assistant", content: text ?? "M08_FIXTURE_READY" }, null);
        chunk({}, "stop", { prompt_tokens: 20, completion_tokens: 10, total_tokens: 30 });
      }
      res.end("data: [DONE]\n\n");
      return;
    }
    res.writeHead(200, { "content-type": "application/json" });
    res.end("{}");
  });
  await new Promise<void>(resolveListen => server.listen(0, "127.0.0.1", () => resolveListen()));
  const port = (server.address() as AddressInfo).port;
  return {
    baseUrl: `http://127.0.0.1:${port}/v1`,
    logFile,
    stop: async () => {
      server.closeAllConnections?.();
      await new Promise<void>(resolveClose => server.close(() => resolveClose()));
    },
  };
}

export async function launchM08Client(root: string): Promise<PackagedClientHandle> {
  // Non-L5 epoch: Windows packaged L5 uses epochs 8/16 (runner 4319/4327),
  // which overlap epoch 6's evolve port 4319. Epoch 4 keeps this stack's
  // 4314/4315/4414/17678/4317 disjoint from L5's 4318/4319/4418/17682/4321.
  const client = await launchPackagedClient({
    skipWizard: true,
    portEpoch: 4,
    userDataDir: join(root, "userData"),
    dataDir: join(root, "data"),
  });
  try {
    const win = client.window;
    await win.waitForURL(url => url.origin === client.apiOrigin, { timeout: 90_000 });
    await win.evaluate(() => {
      localStorage.setItem("sciencediscovery-desktop:locale", "zh-CN");
      localStorage.setItem("sciencediscovery-desktop:guide", "1");
    });
    await win.reload({ waitUntil: "domcontentloaded" });
    await win.waitForTimeout(3500);
    return client;
  } catch (error) {
    await client.close().catch(() => undefined);
    throw error;
  }
}

export interface ApiResult<T = any> {
  status: number;
  body: string;
  json: T;
}

export interface M08Api {
  raw(path: string, init?: { method?: string; body?: unknown }): Promise<ApiResult>;
  get<T = any>(path: string): Promise<T>;
  post<T = any>(path: string, body?: unknown): Promise<{ status: number; json: T }>;
  download(path: string, target: string): Promise<{ size: number; sha256: string }>;
}

const sleep = (ms: number) => new Promise<void>(resolveSleep => setTimeout(resolveSleep, ms));

export function createM08Api(client: PackagedClientHandle): M08Api {
  const base = client.apiOrigin;
  const token = client.apiToken;
  const raw = async (path: string, init: { method?: string; body?: unknown } = {}): Promise<ApiResult> => {
    let lastError: unknown;
    for (let attempt = 0; attempt < 3; attempt += 1) {
      try {
        const response = await fetch(`${base}${path}`, {
          method: init.method ?? "GET",
          headers: {
            authorization: `Bearer ${token}`,
            ...(init.body !== undefined ? { "content-type": "application/json" } : {}),
          },
          ...(init.body !== undefined ? { body: typeof init.body === "string" ? init.body : JSON.stringify(init.body) } : {}),
        });
        const body = await response.text();
        let json: any = undefined;
        try { json = body ? JSON.parse(body) : undefined; } catch { /* not json */ }
        if (!response.ok && attempt < 2 && response.status >= 500) {
          await sleep(300);
          continue;
        }
        return { status: response.status, body, json };
      } catch (error) {
        lastError = error;
        if (attempt < 2) await sleep(500);
      }
    }
    throw lastError instanceof Error ? lastError : new Error(String(lastError));
  };
  const get = async <T = any>(path: string): Promise<T> => {
    const result = await raw(path);
    if (result.status < 200 || result.status >= 300) throw new Error(`GET ${path} returned HTTP ${result.status}: ${result.body.slice(0, 500)}`);
    return result.json as T;
  };
  const post = async <T = any>(path: string, body?: unknown) => {
    const result = await raw(path, { method: "POST", body: body ?? {} });
    if (result.status < 200 || result.status >= 300) throw new Error(`POST ${path} returned HTTP ${result.status}: ${result.body.slice(0, 500)}`);
    return { status: result.status, json: result.json as T };
  };
  const download = async (path: string, target: string) => {
    const response = await fetch(`${base}${path}`, { headers: { authorization: `Bearer ${token}` } });
    if (!response.ok) throw new Error(`GET ${path} returned HTTP ${response.status}: ${(await response.text()).slice(0, 500)}`);
    const bytes = Buffer.from(await response.arrayBuffer());
    writeFileSync(target, bytes);
    return { size: bytes.byteLength, sha256: sha256Bytes(bytes) };
  };
  return { raw, get, post, download };
}

export function sha256Bytes(bytes: Buffer): string {
  return createHash("sha256").update(bytes).digest("hex");
}

export function sha256File(filePath: string): { size: number; sha256: string } {
  const bytes = readFileSync(filePath);
  return { size: bytes.byteLength, sha256: sha256Bytes(bytes) };
}

export async function sha256FileStream(filePath: string): Promise<string> {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(filePath)) hash.update(chunk as Buffer);
  return hash.digest("hex");
}

/** Incompressible bytes keep archive sizes and durations honest. */
export function writeRandomFile(filePath: string, size: number): void {
  mkdirSync(dirname(filePath), { recursive: true });
  const fd = openSync(filePath, "w");
  try {
    let remaining = size;
    const block = 8 * 1024 * 1024;
    while (remaining > 0) {
      const count = Math.min(block, remaining);
      writeSync(fd, randomBytes(count));
      remaining -= count;
    }
  } finally {
    closeSync(fd);
  }
}

export async function waitUntil<T>(
  probe: () => Promise<T | undefined | false> | T | undefined | false,
  description: string,
  timeoutMs = 30_000,
  intervalMs = 100,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let lastError: unknown;
  while (Date.now() < deadline) {
    try {
      const value = await probe();
      if (value) return value;
    } catch (error) {
      lastError = error;
    }
    await sleep(intervalMs);
  }
  throw new Error(`Timed out waiting for ${description}${lastError ? `: ${String(lastError)}` : ""}`);
}

export async function setupM08Fixture(
  client: PackagedClientHandle,
  modelBaseUrl: string,
  attachmentPath: string,
  api: M08Api,
): Promise<{ sessionId: string; projectId: string; modelProfileId: string }> {
  const win = client.window;
  await configureModelThroughFirstRunUi(win, { baseUrl: modelBaseUrl, token: "m08-local-token", model: "m08-model" });
  await openNewSessionThroughUi(win);
  const modelProfileId = await readConfiguredModelProfileId(client, "m08-model");
  await ensureModelSelectedInWindow(win, modelProfileId);
  const sessionId = await win.locator("main[data-session-id]").getAttribute("data-session-id");
  if (!sessionId) throw new Error("New session did not expose a session id");
  await win.locator("input.composer-file-input").setInputFiles(attachmentPath);
  await expect(win.locator(".attach-tray")).toBeVisible({ timeout: 30_000 });
  const composer = win.locator("#composer-textarea");
  await composer.fill("Create the M08 packaged-research fixture.");
  await composer.press("Enter");
  await expect(win.locator(".message.assistant", { hasText: "M08_FIXTURE_READY" }).first()).toBeVisible({ timeout: 240_000 });
  const deadline = Date.now() + 90_000;
  let detail: any;
  while (Date.now() < deadline) {
    detail = await api.get(`/api/sessions/${encodeURIComponent(sessionId)}`);
    const subagents = await api.get<any[]>(`/api/sessions/${encodeURIComponent(sessionId)}/subagents`);
    const messages = Array.isArray(detail?.messages) ? detail.messages : [];
    const persisted = messages.some((message: any) => message.role === "user")
      && messages.some((message: any) => message.role === "assistant");
    if (detail?.title === M08_SESSION_TITLE && subagents.some(subagent => subagent.status === "completed") && persisted) break;
    await sleep(500);
  }
  expect(detail?.title, "fixture session title").toBe(M08_SESSION_TITLE);
  const subagents = await api.get<any[]>(`/api/sessions/${encodeURIComponent(sessionId)}/subagents`);
  expect(subagents.some(subagent => subagent.status === "completed"), "fixture subagent completion").toBe(true);
  return { sessionId, projectId: String(detail.projectId), modelProfileId };
}

export interface SessionSnapshot {
  session: {
    id: string;
    projectId: string;
    title: string;
    researchSnapshot: unknown;
    conversationBranch: unknown;
    messages: Array<{ id: string; role: string; kind: string; content: unknown }>;
  };
  artifacts: Array<{
    id: string;
    name: string;
    kind: string;
    origin: string;
    originMeta: unknown;
    currentVersion: number;
    versions: Array<{ id: string; version: number; mediaType: string; hash: string; size: number }>;
  }>;
  subagents: Array<{ id: string; status: string; stopReason: string | null; handoffManifestPath: string | null }>;
}

export async function readSessionSnapshot(api: M08Api, sessionId: string): Promise<SessionSnapshot> {
  const encoded = encodeURIComponent(sessionId);
  const detail = await api.get(`/api/sessions/${encoded}`);
  const artifacts = await api.get<any[]>(`/api/sessions/${encoded}/artifacts`);
  const artifactRows = [];
  for (const artifact of artifacts) {
    const versions = await api.get<any[]>(`/api/sessions/${encoded}/artifacts/${encodeURIComponent(artifact.id)}/versions`);
    artifactRows.push({
      id: String(artifact.id),
      name: String(artifact.name),
      kind: String(artifact.kind),
      origin: String(artifact.origin),
      originMeta: artifact.originMeta ?? null,
      currentVersion: Number(artifact.currentVersion),
      versions: versions.map(version => ({
        id: String(version.id),
        version: Number(version.version),
        mediaType: String(version.mediaType),
        hash: String(version.content?.hash ?? ""),
        size: Number(version.content?.size ?? 0),
      })).sort((left, right) => left.version - right.version),
    });
  }
  artifactRows.sort((left, right) => left.name.localeCompare(right.name));
  const subagents = await api.get<any[]>(`/api/sessions/${encoded}/subagents`);
  return {
    session: {
      id: String(detail.id),
      projectId: String(detail.projectId),
      title: String(detail.title),
      researchSnapshot: detail.researchSnapshot ?? null,
      conversationBranch: detail.conversationBranch ?? null,
      // Reviewer Specialist checkpoints are internal, non-rendered rows that
      // can be appended asynchronously after the fixture run completes. The
      // package exporter drops them (scripts/pack-sample-session.ts), so
      // lifecycle comparisons must ignore them while still checking every
      // user/assistant message and artifact/workspace byte.
      messages: (detail.messages ?? [])
        .filter((message: any) => message.kind !== "reviewer_checkpoint" && message.reviewerCheckpoint === undefined)
        .map((message: any) => ({
          id: String(message.id),
          role: String(message.role),
          kind: String(message.kind ?? "message"),
          content: message.content,
        })),
    },
    artifacts: artifactRows,
    subagents: subagents.map(subagent => ({
      id: String(subagent.id),
      status: String(subagent.status),
      stopReason: subagent.stopReason === undefined ? null : String(subagent.stopReason),
      handoffManifestPath: subagent.handoff?.manifestPath === undefined ? null : String(subagent.handoff.manifestPath),
    })).sort((left, right) => left.id.localeCompare(right.id)),
  };
}

export async function waitForStablePreview(api: M08Api, projectId: string, sessionId: string, level: "necessary" | "complete"): Promise<any> {
  const params = new URLSearchParams({
    sessionId,
    level,
    includeFullTrajectory: "0",
    includeFullMemoryGraph: "0",
  });
  let previous = "";
  let same = 0;
  const deadline = Date.now() + 120_000;
  while (Date.now() < deadline) {
    const preview = await api.get(`/api/projects/${encodeURIComponent(projectId)}/research-package/preview?${params}`);
    const revision = typeof preview?.revision === "string" ? preview.revision : "";
    if (revision && revision === previous) same += 1;
    else same = 0;
    previous = revision;
    if (revision && same >= 2) return preview;
    await sleep(500);
  }
  throw new Error("Research package preview did not stabilize");
}

export interface ApiExportResult {
  taskId: string;
  preview: any;
  task: any;
  file: { size: number; sha256: string };
}

export async function exportViaApi(
  api: M08Api,
  projectId: string,
  sessionId: string,
  targetPath: string,
): Promise<ApiExportResult> {
  const preview = await waitForStablePreview(api, projectId, sessionId, "complete");
  const started = await api.post(`/api/projects/${encodeURIComponent(projectId)}/research-package/exports`, {
    sessionId,
    revision: preview.revision,
    level: "complete",
    includeFullTrajectory: false,
    includeFullMemoryGraph: false,
    allowOverCap: false,
  });
  const taskId = String(started.json?.id ?? "");
  if (!taskId) throw new Error(`Export task did not return an id: ${JSON.stringify(started.json)}`);
  const deadline = Date.now() + 180_000;
  let task: any = started.json;
  while (Date.now() < deadline && !["completed", "failed", "canceled"].includes(task?.status)) {
    await sleep(250);
    task = await api.get(`/api/projects/${encodeURIComponent(projectId)}/research-package/exports/${encodeURIComponent(taskId)}`);
  }
  if (task?.status !== "completed") throw new Error(`API export ended ${task?.status ?? "unknown"}: ${JSON.stringify(task)}`);
  const file = await api.download(`/api/projects/${encodeURIComponent(projectId)}/research-package/exports/${encodeURIComponent(taskId)}/download`, targetPath);
  return { taskId, preview, task, file };
}

export async function sampleWorkspaceListing(workspaceDir: string): Promise<FileListingEntry[]> {
  return listFilesRecursive(workspaceDir, { hashMaxBytes: 4 * 1024 * 1024 });
}

export interface FileListingEntry {
  path: string;
  size: number;
  sha256?: string;
}

export function listFilesRecursive(root: string, options: { hashMaxBytes?: number } = {}): FileListingEntry[] {
  if (!existsSync(root)) return [];
  const rows: FileListingEntry[] = [];
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile()) {
        const size = statSync(full).size;
        const row: FileListingEntry = { path: relative(root, full).split(sep).join("/"), size };
        if (options.hashMaxBytes !== undefined && size <= options.hashMaxBytes) row.sha256 = sha256File(full).sha256;
        rows.push(row);
      }
    }
  };
  walk(root);
  return rows.sort((left, right) => left.path.localeCompare(right.path));
}

export function listDirectory(dir: string): Array<{ name: string; directory: boolean; size?: number }> {
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { withFileTypes: true }).map(entry => {
    const full = join(dir, entry.name);
    return {
      name: entry.name,
      directory: entry.isDirectory(),
      ...(entry.isFile() ? { size: statSync(full).size } : {}),
    };
  }).sort((left, right) => left.name.localeCompare(right.name));
}

export function uploadDirectories(root: string): string[] {
  return listDirectory(join(root, "data", "research-package-uploads"))
    .filter(entry => entry.directory)
    .map(entry => entry.name);
}

export function projectPackageDirectories(root: string, projectId: string): string[] {
  return listDirectory(join(root, "data", "projects", projectId, "research-packages"))
    .filter(entry => entry.directory)
    .map(entry => entry.name);
}

export function packageOperationDirectories(root: string, projectId: string, checksum?: string): string[] {
  const base = join(root, "data", "projects", projectId, "research-packages");
  const checksums = checksum ? [checksum] : listDirectory(base).filter(entry => entry.directory).map(entry => entry.name);
  return checksums.flatMap(name => listDirectory(join(base, name))
    .filter(entry => entry.directory)
    .map(entry => `${name}/${entry.name}`))
    .sort();
}

export function projectSessionDirectories(root: string, projectId: string): string[] {
  return listDirectory(join(root, "data", "projects", projectId, "sessions"))
    .filter(entry => entry.directory)
    .map(entry => entry.name);
}

export function sessionWorkspaceDirectory(root: string, projectId: string, sessionId: string): string {
  return join(root, "data", "projects", projectId, "sessions", sessionId, "workspace");
}

export async function openExportDialog(win: Page, title: string): Promise<ReturnType<Page["locator"]>> {
  const row = win.locator(".side-sub").filter({ has: win.locator(".side-session-name", { hasText: title }) }).first();
  await row.locator(".side-session-name").click();
  await expect(win.locator(".side-sub.is-active .side-session-name")).toHaveText(title, { timeout: 20_000 });
  await win.waitForTimeout(700);
  const active = win.locator(".side-sub.is-active");
  await active.locator(".side-session-name").hover();
  await active.getByRole("button", { name: "会话菜单", exact: true }).click();
  await win.getByRole("menuitem", { name: "导出", exact: true }).press("ArrowRight");
  await win.getByRole("menu", { name: "导出", exact: true }).getByRole("menuitem", { name: "导出会话", exact: true }).click();
  const dialog = win.locator(".modal-panel.research-package-dialog:not(.is-import)");
  await expect(dialog).toBeVisible({ timeout: 20_000 });
  return dialog;
}

export function exportStartButton(dialog: ReturnType<Page["locator"]>) {
  return dialog.getByRole("button", { name: "开始导出", exact: true });
}

export async function selectCompleteExport(
  dialog: ReturnType<Page["locator"]>,
): Promise<ReturnType<Page["locator"]>> {
  const complete = dialog.getByRole("button", { name: /完整导出/ }).first();
  await complete.click();
  await expect(complete).toHaveAttribute("aria-pressed", "true");
  const start = exportStartButton(dialog);
  await expect(start).toBeEnabled({ timeout: 120_000 });
  return start;
}

export async function openImportDialog(win: Page): Promise<ReturnType<Page["locator"]>> {
  await win.locator(".side-new.side-import-button").click();
  const dialog = win.locator(".modal-panel.research-package-dialog.is-import");
  await expect(dialog).toBeVisible({ timeout: 20_000 });
  return dialog;
}

export async function triggerImportInspection(
  dialog: ReturnType<Page["locator"]>,
  packagePath: string,
): Promise<void> {
  await dialog.locator("input.research-package-upload-input").first().setInputFiles(packagePath);
}

export interface TarGzSummary {
  entries: Array<{ name: string; size: number; typeflag: string }>;
  manifest: any;
  records: any;
  readmeBytes: number;
}

/** Streaming tar.gz reader for the archive contract: no full-file buffering. */
export async function scanTarGz(filePath: string): Promise<TarGzSummary> {
  const entries: TarGzSummary["entries"] = [];
  const captured = new Map<string, Buffer>();
  const gunzip = createGunzip();
  const source = (await import("node:fs")).createReadStream(filePath);
  source.pipe(gunzip);
  const iterator = gunzip[Symbol.asyncIterator]();
  let pending: Buffer = Buffer.alloc(0);
  const pull = async (): Promise<boolean> => {
    const next = await iterator.next();
    if (next.done) return false;
    const chunk = next.value as Buffer;
    pending = pending.length ? Buffer.concat([pending, chunk]) : chunk;
    return true;
  };
  const readExact = async (size: number, capture: boolean): Promise<Buffer | null> => {
    if (size === 0) return capture ? Buffer.alloc(0) : null;
    const parts: Buffer[] = [];
    let remaining = size;
    while (remaining > 0) {
      if (pending.length === 0 && !(await pull())) {
        if (remaining === size) return null;
        throw new Error(`tar.gz truncated inside an entry (${remaining} bytes missing)`);
      }
      const take = Math.min(remaining, pending.length);
      const slice = pending.subarray(0, take);
      if (capture) parts.push(Buffer.from(slice));
      pending = pending.subarray(take);
      remaining -= take;
    }
    return capture ? Buffer.concat(parts) : null;
  };
  const cString = (buffer: Buffer, start: number, length: number) => {
    const slice = buffer.subarray(start, start + length);
    const zero = slice.indexOf(0);
    return slice.subarray(0, zero >= 0 ? zero : slice.length).toString("utf8");
  };
  let nextLongName: string | undefined;
  while (true) {
    const header = await readExact(512, true);
    if (header === null) break;
    if (header.every(byte => byte === 0)) break;
    const sizeText = cString(header, 124, 12).trim();
    const size = parseInt(sizeText || "0", 8);
    if (!Number.isFinite(size) || size < 0) throw new Error(`Invalid tar entry size: ${JSON.stringify(sizeText)}`);
    const typeflag = String.fromCharCode(header[156] || 48);
    const prefix = cString(header, 345, 155);
    let name = cString(header, 0, 100);
    if (prefix) name = `${prefix}/${name}`;
    if (nextLongName !== undefined) {
      name = nextLongName;
      nextLongName = undefined;
    }
    if (typeflag === "L") {
      const data = await readExact(size, true);
      nextLongName = (data ?? Buffer.alloc(0)).toString("utf8").replace(/\0+$/u, "");
    } else if (typeflag === "x" || typeflag === "g") {
      await readExact(size, false);
    } else {
      const keep = size <= 8 * 1024 * 1024 && (name === "manifest.json" || name === "records.json" || name === "README.md");
      const content = await readExact(size, keep);
      if (keep && content) captured.set(name, content);
      entries.push({ name, size, typeflag: typeflag === "\0" ? "0" : typeflag });
    }
    const pad = (512 - (size % 512)) % 512;
    if (pad) await readExact(pad, false);
  }
  source.destroy();
  const manifestBuffer = captured.get("manifest.json");
  const recordsBuffer = captured.get("records.json");
  if (!manifestBuffer) throw new Error("Package has no manifest.json");
  return {
    entries,
    manifest: JSON.parse(manifestBuffer.toString("utf8")),
    records: recordsBuffer ? JSON.parse(recordsBuffer.toString("utf8")) : undefined,
    readmeBytes: captured.get("README.md")?.byteLength ?? 0,
  };
}

export interface M08Evidence {
  dir: string;
  data: Record<string, any>;
  stage(name: string, payload?: Record<string, unknown>): void;
  save(): void;
  screenshot(win: Page, name: string): Promise<void>;
}

export function createM08Evidence(dir: string): M08Evidence {
  mkdirSync(dir, { recursive: true });
  const evidence: M08Evidence = {
    dir,
    data: { startedAt: new Date().toISOString(), stages: [] as Array<Record<string, unknown>> },
    stage(name, payload = {}) {
      const stage = { at: new Date().toISOString(), name, ...payload };
      evidence.data.stages.push(stage);
      appendFileSync(join(dir, "stages.ndjson"), `${JSON.stringify(stage)}\n`);
      evidence.save();
    },
    save() {
      writeFileSync(join(dir, "evidence.json"), `${JSON.stringify(evidence.data, null, 2)}\n`);
    },
    async screenshot(win, name) {
      await win.screenshot({ path: join(dir, `${name}.png`) }).catch(() => undefined);
    },
  };
  return evidence;
}

export function readJsonIfExists<T = any>(filePath: string): T | undefined {
  try {
    return JSON.parse(readFileSync(filePath, "utf8")) as T;
  } catch {
    return undefined;
  }
}

let cachedInstallerSha: { path: string; size: number; sha256: string } | undefined;
let cachedExecutableSha: { path: string; size: number; sha256: string } | undefined;

export async function collectM08Environment(
  client: PackagedClientHandle,
  root: string,
  options: { executablePath?: string; installerPath?: string } = {},
): Promise<Record<string, any>> {
  const exePath = options.executablePath ?? process.env.SD_E2E_ELECTRON_EXE?.trim() ?? "";
  const resourcesDir = exePath ? join(dirname(exePath), "resources") : "";
  const version = resourcesDir ? readJsonIfExists(join(resourcesDir, "version.json")) : undefined;
  const backendRevisionPath = resourcesDir ? join(resourcesDir, "backend", "hyperbot", "revision") : "";
  const backendRevision = backendRevisionPath && existsSync(backendRevisionPath) ? readFileSync(backendRevisionPath, "utf8").trim() : undefined;
  const bindingRaw = readJsonIfExists<Record<string, unknown>>(join(root, "data", "hyperbot", "binding.json"));
  const binding = bindingRaw ? {
    appId: bindingRaw.appId ?? null,
    userId: bindingRaw.userId ?? null,
    botId: bindingRaw.botId ?? null,
  } : null;
  const apiOrigin = client.apiOrigin;
  const token = client.apiToken;
  const getOptional = async (path: string) => {
    try {
      const response = await fetch(`${apiOrigin}${path}`, { headers: { authorization: `Bearer ${token}` } });
      const text = await response.text();
      let json: any;
      try { json = JSON.parse(text); } catch { json = text; }
      return { status: response.status, body: json };
    } catch (error) {
      return { status: 0, error: error instanceof Error ? error.message : String(error) };
    }
  };
  const health = await getOptional("/api/health");
  const connection = await getOptional("/api/hyperbot/connection");
  const skills = await getOptional("/api/jiuwenswarm/skills");
  const mcp = await getOptional("/api/mcp/sources");
  const installerPath = options.installerPath ?? process.env.M08_INSTALLER_PATH?.trim() ?? "";
  let installer: { path: string; size: number; sha256: string } | undefined;
  if (installerPath && existsSync(installerPath)) {
    if (!cachedInstallerSha || cachedInstallerSha.path !== installerPath) {
      cachedInstallerSha = { path: installerPath, size: statSync(installerPath).size, sha256: await sha256FileStream(installerPath) };
    }
    installer = cachedInstallerSha;
  }
  let executable: { path: string; size: number; sha256: string } | undefined;
  if (exePath && existsSync(exePath)) {
    if (!cachedExecutableSha || cachedExecutableSha.path !== exePath) {
      cachedExecutableSha = { path: exePath, size: statSync(exePath).size, sha256: await sha256FileStream(exePath) };
    }
    executable = cachedExecutableSha;
  }
  return {
    platform: process.platform,
    executable: executable ?? (exePath || null),
    executableSha256: executable?.sha256 ?? null,
    installer: installer ?? null,
    packageVersion: version ?? null,
    backendRevision: backendRevision ?? null,
    hyperbot: {
      binding,
      connection: connection.body ?? null,
      connectionStatus: connection.status,
      skillsStatus: skills.status,
      skillsBackend: skills.body?.backend ?? null,
      skillCount: Array.isArray(skills.body?.skills) ? skills.body.skills.length : null,
      mcpSources: Array.isArray(mcp.body) ? mcp.body.map((item: any) => ({
        id: item?.manifest?.id ?? item?.manifest?.name ?? null,
        status: item?.status?.status ?? item?.status ?? null,
      })) : null,
      health: health.body ?? null,
      healthStatus: health.status,
    },
    sourceSha: process.env.M08_SOURCE_SHA?.trim() ?? null,
  };
}

export function safeHistoryRows(rows: any[]): any[] {
  return rows.map(row => {
    const copy = { ...row };
    delete copy.token;
    return copy;
  });
}
