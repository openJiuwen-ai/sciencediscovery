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
 * Shared harness for the M08 packaged fault journeys.
 *
 * The packaged Windows client runs the real HyperBot loop against a local
 * deterministic OpenAI-compatible model. The harness only drives existing UI
 * entry points, injects browser-side transport faults, observes API/file state
 * and records evidence. No product code is imported or changed.
 */
import { createHash } from "node:crypto";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { appendFileSync, createReadStream, existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";

import { expect, type Locator, type Page } from "@playwright/test";

import { MAX_PORT_EPOCH, portsForEpoch } from "../src/ports.ts";
import { portAvailability } from "../../scripts/lib/stack-platform.mjs";
import {
  configureModelThroughFirstRunUi,
  ensureModelSelectedInWindow,
  launchPackagedClient,
  openNewSessionThroughUi,
  readConfiguredModelProfileId,
  resolvePackagedExecutable,
  type PackagedClientHandle,
} from "./support.ts";

export const M08_SESSION_TITLE = "M08 Package Session";
export const M08_MODEL_ID = "m08-model";

function m08PortEpoch(): number {
  const raw = process.env.M08_PORT_EPOCH?.trim();
  if (!raw) return 4;
  const epoch = Number(raw);
  if (!Number.isInteger(epoch) || epoch < 0 || epoch > MAX_PORT_EPOCH) {
    throw new Error(`M08_PORT_EPOCH must be an integer in 0..${MAX_PORT_EPOCH}, got ${raw}`);
  }
  return epoch;
}

export const M08_PORT_EPOCH = m08PortEpoch();

export const sleep = (ms: number) => new Promise<void>(resolveSleep => setTimeout(resolveSleep, ms));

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

export function sha256Bytes(bytes: Buffer): string {
  return createHash("sha256").update(bytes).digest("hex");
}

export async function sha256FileStream(filePath: string): Promise<string> {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(filePath)) hash.update(chunk as Buffer);
  return hash.digest("hex");
}

export function readJsonIfExists<T = any>(filePath: string): T | undefined {
  try {
    return JSON.parse(readFileSync(filePath, "utf8")) as T;
  } catch {
    return undefined;
  }
}

export function listDirectory(dir: string): Array<{ name: string; directory: boolean; size?: number }> {
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { withFileTypes: true }).map(entry => {
    const full = join(dir, entry.name);
    return {
      name: entry.name,
      directory: entry.isDirectory(),
      size: entry.isFile() ? statSync(full).size : undefined,
    };
  }).sort((left, right) => left.name.localeCompare(right.name));
}

export function partFiles(out: string): Array<{ name: string; directory: boolean; size?: number }> {
  return listDirectory(out).filter(entry => !entry.directory && entry.name.endsWith(".part"));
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
  const checksums = checksum
    ? [checksum]
    : listDirectory(base).filter(entry => entry.directory).map(entry => entry.name);
  return checksums.flatMap(name => listDirectory(join(base, name))
    .filter(entry => entry.directory)
    .map(entry => `${name}/${entry.name}`)).sort();
}

export function projectSessionDirectories(root: string, projectId: string): string[] {
  return listDirectory(join(root, "data", "projects", projectId, "sessions"))
    .filter(entry => entry.directory)
    .map(entry => entry.name);
}

export function sessionWorkspaceDirectory(root: string, projectId: string, sessionId: string): string {
  return join(root, "data", "projects", projectId, "sessions", sessionId, "workspace");
}

export interface FileListingEntry {
  path: string;
  size: number;
  sha256?: string;
}

export async function sampleWorkspaceListing(workspaceDir: string): Promise<FileListingEntry[]> {
  if (!existsSync(workspaceDir)) return [];
  const rows: FileListingEntry[] = [];
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile()) {
        const size = statSync(full).size;
        const row: FileListingEntry = { path: relative(workspaceDir, full).split(sep).join("/"), size };
        if (size <= 4 * 1024 * 1024) row.sha256 = createHash("sha256").update(readFileSync(full)).digest("hex");
        rows.push(row);
      }
    }
  };
  walk(workspaceDir);
  return rows.sort((left, right) => left.path.localeCompare(right.path));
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

export function createM08Api(client: PackagedClientHandle): M08Api {
  const base = client.apiOrigin;
  const token = client.apiToken;
  const raw = async (path: string, init: { method?: string; body?: unknown } = {}): Promise<ApiResult> => {
    const response = await fetch(`${base}${path}`, {
      method: init.method ?? "GET",
      headers: {
        authorization: `Bearer ${token}`,
        ...(init.body !== undefined ? { "content-type": "application/json" } : {}),
      },
      ...(init.body !== undefined ? { body: typeof init.body === "string" ? init.body : JSON.stringify(init.body) } : {}),
    });
    const body = await response.text();
    let json: any;
    try { json = body ? JSON.parse(body) : undefined; } catch { /* not json */ }
    return { status: response.status, body, json };
  };
  const get = async <T = any>(path: string): Promise<T> => {
    const result = await raw(path);
    if (result.status < 200 || result.status >= 300) {
      throw new Error(`GET ${path} returned HTTP ${result.status}: ${result.body.slice(0, 500)}`);
    }
    return result.json as T;
  };
  const post = async <T = any>(path: string, body?: unknown) => {
    const result = await raw(path, { method: "POST", body: body ?? {} });
    if (result.status < 200 || result.status >= 300) {
      throw new Error(`POST ${path} returned HTTP ${result.status}: ${result.body.slice(0, 500)}`);
    }
    return { status: result.status, json: result.json as T };
  };
  const download = async (path: string, target: string) => {
    const response = await fetch(`${base}${path}`, { headers: { authorization: `Bearer ${token}` } });
    if (!response.ok) throw new Error(`GET ${path} returned HTTP ${response.status}: ${(await response.text()).slice(0, 500)}`);
    const bytes = Buffer.from(await response.arrayBuffer());
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, bytes);
    return { size: bytes.byteLength, sha256: sha256Bytes(bytes) };
  };
  return { raw, get, post, download };
}

export interface M08ModelServer {
  baseUrl: string;
  logFile: string;
  stop(): Promise<void>;
}

type ChatMessage = { role?: string; content?: unknown };

function lastToolJson(messages: ChatMessage[]): Record<string, unknown> | undefined {
  for (const message of [...messages].reverse()) {
    if (message.role !== "tool") continue;
    const content = typeof message.content === "string" ? message.content : JSON.stringify(message.content);
    try {
      const parsed = JSON.parse(content) as Record<string, unknown>;
      if (parsed.artifact_id) return parsed;
      if (typeof parsed.result === "string") {
        const nested = JSON.parse(parsed.result) as Record<string, unknown>;
        if (nested.artifact_id) return nested;
      }
    } catch { /* ignore */ }
  }
  return undefined;
}

export async function startM08ModelServer(logFile: string): Promise<M08ModelServer> {
  mkdirSync(dirname(logFile), { recursive: true });
  let mainStep = 0;
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const rawBody = Buffer.concat(chunks).toString("utf8");
    let json: any = rawBody;
    try { json = JSON.parse(rawBody); } catch { /* not json */ }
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
      res.end(JSON.stringify({ data: [{ id: M08_MODEL_ID }] }));
      return;
    }
    if (req.url?.includes("/chat/completions")) {
      const body = json as { stream?: boolean; model?: string; messages?: ChatMessage[] };
      const messages = body.messages ?? [];
      const system = String(messages.find(message => message.role === "system")?.content ?? "");
      if (body.stream === false || !json?.tools?.length) {
        const title = system.includes("concise title") || system.includes("Create a concise title");
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({
          id: "m08-chat",
          object: "chat.completion",
          created: 1,
          model: body.model ?? M08_MODEL_ID,
          choices: [{ index: 0, message: { role: "assistant", content: title ? M08_SESSION_TITLE : "OK" }, finish_reason: "stop" }],
          usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
        }));
        return;
      }
      const isSubagent = system.includes("Applied subagent preset general-purpose");
      res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
      const chunk = (delta: Record<string, unknown>, finish: string | null, usage?: Record<string, number>) => {
        res.write(`data: ${JSON.stringify({
          id: "m08-chat",
          object: "chat.completion.chunk",
          created: 1,
          model: M08_MODEL_ID,
          choices: [{ index: 0, delta, finish_reason: finish }],
          ...(usage ? { usage } : {}),
        })}\n\n`);
      };
      if (isSubagent) {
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

export async function waitForM08PortsFree(epoch = M08_PORT_EPOCH, timeoutMs = 30_000): Promise<void> {
  const ports = portsForEpoch(epoch);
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
      name,
      port,
      ...await portAvailability("127.0.0.1", port),
    })));
    const blocked = checks.filter(check => !check.ok);
    if (blocked.length === 0) return;
    if (Date.now() >= deadline || blocked.some(check => check.code !== "EADDRINUSE")) {
      throw new Error(`M08 epoch ${epoch} ports are not free: ${blocked.map(check => `${check.name}:${check.port}(${check.code})`).join(", ")}`);
    }
    await sleep(500);
  }
}

export async function launchM08FaultClient(root: string): Promise<PackagedClientHandle> {
  await waitForM08PortsFree(M08_PORT_EPOCH);
  const client = await launchPackagedClient({
    skipWizard: true,
    portEpoch: M08_PORT_EPOCH,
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
  const detail = await api.get<any>(`/api/sessions/${encoded}`);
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

export async function setupM08Fixture(
  client: PackagedClientHandle,
  modelBaseUrl: string,
  attachmentPath: string,
  api: M08Api,
): Promise<{ sessionId: string; projectId: string; modelProfileId: string }> {
  const win = client.window;
  await configureModelThroughFirstRunUi(win, { baseUrl: modelBaseUrl, token: "m08-local-token", model: M08_MODEL_ID });
  await openNewSessionThroughUi(win);
  const modelProfileId = await readConfiguredModelProfileId(client, M08_MODEL_ID);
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

export async function assertM08Fixture(api: M08Api, fixture: {
  sessionId: string;
  projectId: string;
  modelProfileId: string;
}, sourceWorkspace: FileListingEntry[], sourceSnapshot: SessionSnapshot): Promise<void> {
  const detail = await api.get<any>(`/api/sessions/${encodeURIComponent(fixture.sessionId)}`);
  expect(detail.title).toBe(M08_SESSION_TITLE);
  expect(detail.projectId).toBe(fixture.projectId);
  expect(fixture.modelProfileId).toBeTruthy();
  const visibleMessages = (detail.messages ?? []).filter((message: any) => message.kind !== "reviewer_checkpoint" && message.reviewerCheckpoint === undefined);
  expect(visibleMessages).toHaveLength(2);
  expect(sourceSnapshot.session.messages).toHaveLength(2);
  expect(sourceSnapshot.artifacts).toHaveLength(2);
  const finding = sourceSnapshot.artifacts.find(artifact => artifact.name === "finding.md");
  expect(finding).toMatchObject({ origin: "llm_declared", currentVersion: 2 });
  expect(finding?.versions).toHaveLength(2);
  const upload = sourceSnapshot.artifacts.find(artifact => artifact.name === "sample-data.csv");
  expect(upload).toMatchObject({ origin: "user_upload", currentVersion: 1 });
  expect(upload?.versions).toHaveLength(1);
  expect(sourceSnapshot.subagents).toHaveLength(1);
  expect(sourceSnapshot.subagents[0]?.status).toBe("completed");
  expect(sourceSnapshot.subagents[0]?.handoffManifestPath).toBeTruthy();
  expect(sourceWorkspace.map(entry => entry.path)).toEqual(["reports/finding.md", "sample-data.csv"]);
  expect(sourceWorkspace.find(entry => entry.path === "reports/finding.md")?.sha256).toBeTruthy();
  expect(sourceWorkspace.find(entry => entry.path === "sample-data.csv")?.sha256).toBeTruthy();
  expect(await readSessionSnapshot(api, fixture.sessionId)).toEqual(sourceSnapshot);
}

export async function waitForStablePreview(
  api: M08Api,
  projectId: string,
  sessionId: string,
  level: "necessary" | "complete",
): Promise<any> {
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
  mkdirSync(dirname(targetPath), { recursive: true });
  const file = await api.download(
    `/api/projects/${encodeURIComponent(projectId)}/research-package/exports/${encodeURIComponent(taskId)}/download`,
    targetPath,
  );
  return { taskId, preview, task, file };
}

export async function openExportDialog(win: Page, title: string): Promise<Locator> {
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

export function exportStartButton(dialog: Locator): Locator {
  return dialog.getByRole("button", { name: "开始导出", exact: true });
}

export async function selectCompleteExport(dialog: Locator): Promise<Locator> {
  const complete = dialog.getByRole("button", { name: /完整导出/ }).first();
  await complete.click();
  await expect(complete).toHaveAttribute("aria-pressed", "true");
  const start = exportStartButton(dialog);
  await expect(start).toBeEnabled({ timeout: 120_000 });
  return start;
}

export async function openImportDialog(win: Page): Promise<Locator> {
  await win.locator(".side-new.side-import-button").click();
  const dialog = win.locator(".modal-panel.research-package-dialog.is-import");
  await expect(dialog).toBeVisible({ timeout: 20_000 });
  return dialog;
}

export async function triggerImportInspection(dialog: Locator, packagePath: string): Promise<void> {
  await dialog.locator("input.research-package-upload-input").first().setInputFiles(packagePath);
}

export async function readExportHistory(win: Page): Promise<any[]> {
  const raw = await win.evaluate(async () => {
    const bridge = (window as any).sdShell?.exportHistory;
    if (!bridge || typeof bridge.list !== "function") throw new Error("exportHistory.list is not available");
    return await bridge.list();
  });
  const rows = Array.isArray(raw) ? raw : Array.isArray(raw?.rows) ? raw.rows : [];
  return rows.map((row: any) => {
    const copy = { ...row };
    delete copy.token;
    return copy;
  });
}

export async function projectSessions(api: M08Api, projectId: string): Promise<Array<{
  id: string;
  title: string;
  role: string | null;
  state: string | null;
}>> {
  const rows = await api.get<any[]>(`/api/projects/${encodeURIComponent(projectId)}/sessions`);
  return rows.map(row => ({
    id: String(row.id),
    title: String(row.title ?? ""),
    role: row.researchSnapshot?.role ?? null,
    state: row.researchSnapshot?.state ?? null,
  }));
}

export interface M08Evidence {
  dir: string;
  data: { startedAt: string; stages: Array<Record<string, unknown>>; [key: string]: unknown };
  stage(name: string, payload?: Record<string, unknown>): void;
  save(): void;
  screenshot(win: Page, name: string): Promise<void>;
}

export function createM08Evidence(dir: string): M08Evidence {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "stages.ndjson"), "");
  const evidence: M08Evidence = {
    dir,
    data: { startedAt: new Date().toISOString(), stages: [] },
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

let cachedInstallerSha: { path: string; size: number; sha256: string } | undefined;
let cachedExecutableSha: { path: string; size: number; sha256: string } | undefined;

export async function collectM08Environment(
  client: PackagedClientHandle,
  root: string,
  options: { executablePath?: string; installerPath?: string } = {},
): Promise<Record<string, any>> {
  const exePath = options.executablePath ?? process.env.SD_E2E_ELECTRON_EXE?.trim() ?? resolvePackagedExecutable() ?? "";
  const resourcesDir = exePath ? join(dirname(exePath), "resources") : "";
  const version = resourcesDir ? readJsonIfExists(join(resourcesDir, "version.json")) : undefined;
  const backendRevisionPath = resourcesDir ? join(resourcesDir, "backend", "hyperbot", "revision") : "";
  const backendRevision = backendRevisionPath && existsSync(backendRevisionPath)
    ? readFileSync(backendRevisionPath, "utf8").trim()
    : undefined;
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
  const installerPath = options.installerPath
    ?? process.env.M08_INSTALLER_PATH?.trim()
    ?? "";
  let installer: { path: string; size: number; sha256: string } | null = null;
  if (installerPath && existsSync(installerPath)) {
    if (!cachedInstallerSha || cachedInstallerSha.path !== installerPath) {
      cachedInstallerSha = { path: installerPath, size: statSync(installerPath).size, sha256: await sha256FileStream(installerPath) };
    }
    installer = cachedInstallerSha;
  }
  let executable: { path: string; size: number; sha256: string } | null = null;
  if (exePath && existsSync(exePath)) {
    if (!cachedExecutableSha || cachedExecutableSha.path !== exePath) {
      cachedExecutableSha = { path: exePath, size: statSync(exePath).size, sha256: await sha256FileStream(exePath) };
    }
    executable = cachedExecutableSha;
  }
  return {
    platform: process.platform,
    arch: process.arch,
    node: process.version,
    cwd: process.cwd(),
    executable: executable ?? (exePath || null),
    executableSha256: executable?.sha256 ?? null,
    installer,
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
    sourceSha: process.env.M08_SOURCE_SHA?.trim() ?? process.env.M08_SOURCE_COMMIT?.trim() ?? "unknown",
    command: process.env.M08_COMMAND?.trim() ?? null,
    bot: process.env.M08_BOT?.trim() ?? null,
    runner: process.env.M08_RUNNER?.trim() ?? null,
  };
}

export type M08FaultMode = "off" | "pack-fail" | "header-hang" | "stall";

export interface M08FaultState {
  mode: M08FaultMode;
  packRequests: Array<{ at: number; url: string; method: string }>;
  downloadRequests: Array<{ at: number; url: string; method: string }>;
}

export async function installM08FaultProxy(win: Page): Promise<void> {
  await win.evaluate(() => {
    const w = window as any;
    if (w.__m08Fault?.installed) return;
    const realFetch = w.fetch.bind(w);
    const realSetTimeout = w.setTimeout.bind(w);
    const state = {
      installed: true,
      mode: "off",
      packRequests: [] as Array<{ at: number; url: string; method: string }>,
      downloadRequests: [] as Array<{ at: number; url: string; method: string }>,
    };
    w.__m08Fault = state;
    w.__setM08FaultMode = (mode: string) => {
      state.mode = mode;
    };
    w.__readM08FaultState = () => ({
      mode: state.mode,
      packRequests: state.packRequests.slice(),
      downloadRequests: state.downloadRequests.slice(),
    });
    w.__restoreM08Fault = () => {
      w.fetch = realFetch;
      w.setTimeout = realSetTimeout;
      state.installed = false;
      state.mode = "off";
    };
    w.setTimeout = (handler: any, timeout?: any, ...args: any[]) => {
      const delay = Number(timeout);
      if (state.mode === "stall" && delay === 1_800_000) return realSetTimeout(handler, 4_000, ...args);
      return realSetTimeout(handler, timeout, ...args);
    };
    w.fetch = async (input: any, init?: any) => {
      const request = input instanceof Request ? input : undefined;
      const rawUrl = typeof input === "string" ? input : input instanceof URL ? input.href : request!.url;
      const url = new URL(rawUrl, location.href);
      const method = String(init?.method ?? request?.method ?? "GET").toUpperCase();
      const at = Date.now();
      if (method === "POST"
        && /^\/api\/projects\/[^/]+\/research-package\/exports$/.test(url.pathname)
        && state.mode === "pack-fail") {
        state.packRequests.push({ at, url: url.href, method });
        return new Response(JSON.stringify({
          id: "fault-pack-1",
          status: "failed",
          error: "PKG_FAULT_PACKAGING_SERVICE_UNAVAILABLE: packaging service unavailable",
          filename: "fault-package.sdresearch",
        }), { status: 200, headers: { "content-type": "application/json" } });
      }
      if (/^\/api\/projects\/[^/]+\/research-package\/exports\/[^/]+\/download$/.test(url.pathname)
        && (state.mode === "header-hang" || state.mode === "stall")) {
        state.downloadRequests.push({ at, url: url.href, method });
        if (state.mode === "header-hang") {
          const signal = init?.signal ?? request?.signal;
          return await new Promise((_resolve: any, reject: any) => {
            const abort = () => reject(signal?.reason ?? new DOMException("Aborted", "AbortError"));
            if (signal?.aborted) {
              abort();
              return;
            }
            signal?.addEventListener("abort", abort, { once: true });
          });
        }
        const body = new ReadableStream({
          start(controller) {
            controller.enqueue(new TextEncoder().encode("partial-package-bytes"));
          },
        });
        return new Response(body, { status: 200, headers: { "content-type": "application/octet-stream" } });
      }
      return realFetch(input, init);
    };
  });
}

export async function setM08FaultMode(win: Page, mode: M08FaultMode): Promise<void> {
  await win.evaluate(next => {
    const setter = (window as any).__setM08FaultMode;
    if (typeof setter !== "function") throw new Error("M08 fault proxy is not installed");
    setter(next);
  }, mode);
}

export async function readM08FaultState(win: Page): Promise<M08FaultState> {
  return await win.evaluate(() => {
    const reader = (window as any).__readM08FaultState;
    if (typeof reader !== "function") throw new Error("M08 fault proxy is not installed");
    return reader();
  }) as M08FaultState;
}

export function gzipMagic(path: string): { exists: boolean; bytes: string; size: number } {
  if (!existsSync(path)) return { exists: false, bytes: "", size: -1 };
  const bytes = readFileSync(path);
  return {
    exists: true,
    bytes: bytes.subarray(0, 2).toString("hex"),
    size: bytes.byteLength,
  };
}

export function safeName(value: string): string {
  return value.replace(/[^A-Za-z0-9._-]+/gu, "-").replace(/^-+|-+$/gu, "");
}

export function prepareEvidenceDir(base: string, caseId: string): string {
  const dir = resolve(base, safeName(caseId));
  mkdirSync(dir, { recursive: true });
  return dir;
}
