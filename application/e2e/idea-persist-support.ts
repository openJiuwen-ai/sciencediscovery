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
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { dirname, join } from "node:path";

import { expect, type Locator, type Page, type TestInfo } from "@playwright/test";

import {
  ensureFullAccessPermission,
  ensureModelSelectedInWindow,
  launchPackagedClient,
  resolvePackagedExecutable,
  skipBlocked,
  type PackagedClientHandle,
} from "./support.ts";

export type { PackagedClientHandle };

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

export interface IdeaResearchActivity {
  role: string;
  nodeId?: string | null;
  round?: number;
  status: string;
  startedAt?: string;
  finishedAt?: string | null;
  error?: string | null;
}

export interface IdeaResearchState {
  id: string;
  status: string;
  phase?: string;
  reason?: string | null;
  pendingStop?: "pause" | "end" | null;
  objective?: string;
  round?: number;
  batch?: string[];
  batchCompleted?: number;
  usageKnown?: boolean;
  tokens?: number;
  usage?: Record<string, unknown>;
  activities?: IdeaResearchActivity[];
  settings?: Record<string, unknown>;
  createdAt?: string;
  updatedAt?: string;
  [key: string]: unknown;
}

export interface IdeaNode {
  id: string;
  parentId?: string | null;
  hypothesis?: string;
  kind?: string;
  depth?: number;
  status?: string;
  score?: number | null;
  insight?: string | null;
  [key: string]: unknown;
}

export interface IdeaResearchView {
  research: IdeaResearchState;
  graph: {
    treeId?: string;
    nodes: IdeaNode[];
    edges?: Array<Record<string, unknown>>;
    revision?: number;
    [key: string]: unknown;
  };
  [key: string]: unknown;
}

export interface IdeaResearchSummary {
  research: IdeaResearchState;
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
  const agentBackend = typeof version.agentBackend === "string" ? version.agentBackend.trim() : "";
  if (agentBackend !== "hyperbot") {
    skipBlocked(info, `Packaged app is not a HyperBot build: agentBackend=${String(version.agentBackend)}`);
  }
  return { executable, version, executableSha256: sha256File(executable) };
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
  return fetch(client.apiOrigin + path, {
    method: init.method ?? "GET",
    headers: {
      authorization: `Bearer ${client.apiToken}`,
      ...(init.headers ?? {}),
    },
    ...(init.body === undefined ? {} : { body: init.body as BodyInit }),
  });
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

/**
 * The packaged API answers /api/health before its embedded evolve service has
 * spawned. Research endpoints stay 503 ("Evolve is not initialized or
 * unavailable") until that service is ready, so wait for its own status
 * endpoint before any idea-tree API call.
 */
export async function waitForEvolveReady(client: PackagedClientHandle, timeout = 180_000): Promise<Record<string, unknown>> {
  let latest: Record<string, unknown> | undefined;
  await expect.poll(async () => {
    latest = await apiJson<Record<string, unknown>>(client, "/api/evolve/status");
    return latest.state === "ready";
  }, {
    timeout,
    intervals: [500, 1_000, 2_000],
    message: "the embedded evolve service should become ready after launch",
  }).toBe(true);
  return latest!;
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

export interface LocalLaunchOptions {
  info: TestInfo;
  environment: PackagedEnvironment;
  userDataDir?: string;
  dataDir?: string;
  extraEnvironment?: Record<string, unknown>;
}

/** Launch the packaged Windows client for the W-d layer and record its executor evidence. */
export async function launchLocalApp(options: LocalLaunchOptions): Promise<PackagedClientHandle> {
  const client = await launchPackagedClient({
    windowsL5: options.info,
    // Keep this packaged journey on its own epoch so it can run beside a
    // standard Windows L5 client (which uses epochs 8 and 16).
    portEpoch: 12,
    windowSize: { width: 1440, height: 960 },
    skipWizard: true,
    ...(options.userDataDir ? { userDataDir: options.userDataDir } : {}),
    ...(options.dataDir ? { dataDir: options.dataDir } : {}),
  });
  const win = client.window;
  await win.waitForURL(url => url.origin === client.apiOrigin, { timeout: 90_000 });
  await win.evaluate(() => {
    localStorage.setItem("sciencediscovery-desktop:locale", "zh-CN");
    localStorage.setItem("sciencediscovery-desktop:guide", "1");
  });
  await win.reload({ waitUntil: "domcontentloaded" });
  const evolveStatus = await waitForEvolveReady(client);
  writeEvidence(options.info, "evolve-status.json", evolveStatus);
  await recordEnvironment(options.info, client, options.environment, {
    layer: "W-d",
    model: "local deterministic research stub through the real HyperBot tool loop",
    ...(options.extraEnvironment ?? {}),
  });
  return client;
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

export async function readSession(client: PackagedClientHandle, sessionId: string): Promise<SessionRecord> {
  return apiJson<SessionRecord>(client, `/api/sessions/${encodeURIComponent(sessionId)}`);
}

export async function listRuns(client: PackagedClientHandle, sessionId: string): Promise<RunRecord[]> {
  return apiJson<RunRecord[]>(client, `/api/sessions/${encodeURIComponent(sessionId)}/runs`);
}

export async function openSessionThroughSidebar(
  win: Page,
  projectName: string,
  sessionTitle: string,
  sessionId: string,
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
  await expect(win.locator("#composer-textarea")).toBeEditable({ timeout: 20_000 });
}

export async function reloadAndOpenSession(
  win: Page,
  projectName: string,
  sessionTitle: string,
  sessionId: string,
): Promise<void> {
  await win.reload({ waitUntil: "domcontentloaded" });
  await expect(win.locator("main[data-session-id]")).toBeVisible({ timeout: 30_000 });
  await openSessionThroughSidebar(win, projectName, sessionTitle, sessionId);
}

export async function prepareSessionWindow(
  client: PackagedClientHandle,
  input: { projectName: string; sessionTitle: string; modelId: string },
): Promise<{ project: { id: string; name: string; firstSession: { id: string } }; session: SessionRecord }> {
  const created = await createProjectAndSession(client, input);
  await reloadAndOpenSession(client.window, input.projectName, input.sessionTitle, created.session.id);
  await ensureModelSelectedInWindow(client.window, input.modelId);
  await ensureFullAccessPermission(client.window);
  return created;
}

export async function listResearches(client: PackagedClientHandle, sessionId: string): Promise<IdeaResearchSummary[]> {
  const response = await apiJson<{ items?: IdeaResearchSummary[] }>(
    client,
    `/api/sessions/${encodeURIComponent(sessionId)}/idea-tree/research`,
  );
  return response.items ?? [];
}

export async function getResearch(
  client: PackagedClientHandle,
  sessionId: string,
  researchId: string,
): Promise<IdeaResearchView> {
  return apiJson<IdeaResearchView>(client, `/api/sessions/${encodeURIComponent(sessionId)}/idea-tree/research`, {
    method: "POST",
    body: { operation: "get", researchId },
  });
}

export async function controlResearch(
  client: PackagedClientHandle,
  sessionId: string,
  researchId: string,
  operation: "pause" | "continue" | "end",
): Promise<IdeaResearchView> {
  return apiJson<IdeaResearchView>(client, `/api/sessions/${encodeURIComponent(sessionId)}/idea-tree/research`, {
    method: "POST",
    body: { operation, researchId },
  });
}

export async function waitForResearchStatus(
  client: PackagedClientHandle,
  sessionId: string,
  researchId: string,
  statuses: readonly string[],
  timeout = 120_000,
  message = `research ${researchId} should reach ${statuses.join("/")}`,
): Promise<IdeaResearchView> {
  let latest: IdeaResearchView | undefined;
  await expect.poll(async () => {
    latest = await getResearch(client, sessionId, researchId);
    return statuses.includes(String(latest.research.status));
  }, { timeout, intervals: [250, 500, 1_000], message }).toBe(true);
  if (!latest) throw new Error(`research ${researchId} was not read`);
  return latest;
}

export interface ResearchStartResult {
  researchId: string;
  messageResponseStatus: number;
  messageResponseBody: unknown;
  runId?: string;
  beforeRunIds: string[];
}

/**
 * Follow the product /idea-tree command path: the first Send seeds the command
 * and opens the parameters dialog, Confirm fills the objective, the second
 * Send submits the user message and starts the run/research.
 */
export async function startResearchThroughUi(
  client: PackagedClientHandle,
  objective: string,
): Promise<ResearchStartResult> {
  const win = client.window;
  const sessionId = await win.locator("main[data-session-id]").getAttribute("data-session-id");
  if (!sessionId) throw new Error("No session is open in the packaged window");
  const beforeRuns = await listRuns(client, sessionId);
  const beforeResearchIds = new Set((await listResearches(client, sessionId)).map(item => item.research.id));
  const composer = win.locator("#composer-textarea");
  await expect(composer).toBeEditable({ timeout: 30_000 });
  const send = win.locator(".composer").getByRole("button", { name: /^(发送|Send)$/u }).first();
  const parameters = win.getByRole("dialog", { name: /^(Idea Tree parameters|研究思路树参数)$/u });
  await composer.click();
  await composer.fill(`/idea-tree ${objective}`);
  await expect(send).toBeEnabled({ timeout: 20_000 });
  await send.click();
  await expect(parameters).toBeVisible({ timeout: 20_000 });
  await parameters.getByRole("button", { name: /^(Confirm|确定)$/u, exact: true }).click();
  await expect(parameters).toBeHidden({ timeout: 20_000 });
  await expect(win.locator(".composer-command-text")).toHaveText("/idea-tree", { timeout: 20_000 });
  await expect(composer).toHaveValue(objective, { timeout: 20_000 });

  const messageResponsePromise = win.waitForResponse(response =>
    response.request().method() === "POST"
    && new URL(response.url()).pathname === `/api/sessions/${sessionId}/messages`,
  { timeout: 60_000 });
  await send.click();
  const messageResponse = await messageResponsePromise;
  const messageContentType = messageResponse.headers()["content-type"] ?? "";
  let messageResponseBody: unknown = null;
  if (!messageContentType.includes("text/event-stream")) {
    const messageText = await messageResponse.text().catch(() => "");
    messageResponseBody = messageText;
    try { messageResponseBody = messageText ? JSON.parse(messageText) : null; } catch { /* keep raw text */ }
  }
  expect(messageResponse.status(), `POST messages returned ${messageResponse.status()} (${messageContentType})`).toBe(200);

  const beforeRunIds = beforeRuns.map(run => run.id);
  let researchId = "";
  let runId: string | undefined;
  let observedRuns: RunRecord[] = [];
  try {
    await expect.poll(async () => {
      const items = await listResearches(client, sessionId);
      const created = items.find(item => !beforeResearchIds.has(item.research.id));
      researchId = created?.research.id ?? "";
      if (researchId) return researchId;
      const runs = await listRuns(client, sessionId);
      observedRuns = runs.filter(run => !beforeRunIds.includes(run.id));
      for (const run of observedRuns) {
        if (["failed", "cancelled", "blocked", "interrupted"].includes(run.status)) {
          throw new Error(`run ${run.id} ended as "${run.status}" without creating a research: ${run.error ?? run.reason ?? "no error"}; prompt=${String(run.prompt).slice(0, 300)}`);
        }
      }
      return "";
    }, { timeout: 120_000, intervals: [250, 500, 1_000], message: "/idea-tree should create a research record" }).toBeTruthy();
  } catch (error) {
    const runs = await listRuns(client, sessionId).catch(() => []);
    throw new Error(`${error instanceof Error ? error.message : String(error)}; runs=${JSON.stringify(runs.map(run => ({ id: run.id, status: run.status, error: run.error, prompt: String(run.prompt).slice(0, 160) })))}; message=${JSON.stringify(messageResponseBody)}`, { cause: error });
  }

  runId = observedRuns[0]?.id;
  if (!runId) {
    const runs = await listRuns(client, sessionId);
    runId = runs.find(run => !beforeRunIds.includes(run.id))?.id;
  }
  expect(runId, `the /idea-tree submission should create a run (runs=${JSON.stringify(observedRuns.map(run => ({ id: run.id, status: run.status, error: run.error })) )})`).toBeTruthy();

  return { researchId, messageResponseStatus: messageResponse.status(), messageResponseBody, runId, beforeRunIds };
}

export function ideaPanel(win: Page): Locator {
  return win.getByRole("region", { name: /^(Idea Tree research|研究思路树)$/u });
}

export async function openIdeaPanel(win: Page): Promise<Locator> {
  const card = win.locator(".idea-run-card").first();
  await expect(card).toBeVisible({ timeout: 30_000 });
  if (!(await ideaPanel(win).isVisible().catch(() => false))) await card.click();
  await expect(ideaPanel(win)).toBeVisible({ timeout: 30_000 });
  return ideaPanel(win);
}

export interface ResearchControlCapture {
  clickedAt: string;
  requestBody?: Record<string, unknown>;
  responseStatus: number;
  responseBody: unknown;
}

/** Click one footer control and capture the real research command response it sends. */
export async function clickPanelControl(
  win: Page,
  label: RegExp,
  operation: "pause" | "continue" | "end",
): Promise<ResearchControlCapture> {
  const panel = await openIdeaPanel(win);
  const button = panel.getByRole("button", { name: label }).first();
  await expect(button).toBeVisible({ timeout: 20_000 });
  await expect(button).toBeEnabled({ timeout: 20_000 });
  const responsePromise = win.waitForResponse(response => {
    if (response.request().method() !== "POST") return false;
    if (!/\/api\/sessions\/[^/]+\/idea-tree\/research$/u.test(new URL(response.url()).pathname)) return false;
    try {
      return (response.request().postDataJSON() as { operation?: string })?.operation === operation;
    } catch {
      return false;
    }
  }, { timeout: 30_000 });
  const clickedAt = new Date().toISOString();
  await button.click();
  const response = await responsePromise;
  let requestBody: Record<string, unknown> | undefined;
  try { requestBody = response.request().postDataJSON() as Record<string, unknown>; } catch { /* optional */ }
  const text = await response.text().catch(() => "");
  let responseBody: unknown = text;
  try { responseBody = text ? JSON.parse(text) : null; } catch { /* keep raw text */ }
  return { clickedAt, ...(requestBody ? { requestBody } : {}), responseStatus: response.status(), responseBody };
}

export interface ResearchEventFrame {
  at: string;
  data: Record<string, any>;
}

export interface ResearchEventRecorder {
  frames: ResearchEventFrame[];
  errors: string[];
  /** True once the server ended the stream (or the recorder closed it). */
  closed: boolean;
  /** ISO time the server ended the stream, undefined while it is still open. */
  closedAt?: string;
  statuses(): string[];
  waitFor(predicate: (frame: ResearchEventFrame) => boolean, timeout?: number): Promise<ResearchEventFrame>;
  waitForClose(timeout?: number): Promise<void>;
  close(): void;
}

/**
 * Record the real SSE frames emitted for one research.
 *
 * The server closes this stream by design as soon as a frame reports a status
 * outside `running`/`pausing` (the `paused` frame ends one stream, and
 * `continue` opens the next). Callers therefore open a new recorder for the
 * resumed stream rather than expecting one connection to span a pause.
 *
 * Uses `node:http` rather than global `fetch`: Node's fetch is routed through
 * the proxy dispatcher on this host, which must not sit between the test and a
 * loopback SSE stream.
 */
export function recordResearchEvents(
  client: PackagedClientHandle,
  sessionId: string,
  researchId: string,
): ResearchEventRecorder {
  const frames: ResearchEventFrame[] = [];
  const errors: string[] = [];
  let closed = false;
  let serverEnded = false;
  let closedAt: string | undefined;
  const url = `${client.apiOrigin}/api/sessions/${encodeURIComponent(sessionId)}/idea-tree/research/${encodeURIComponent(researchId)}/events`;
  const markClosed = () => {
    if (serverEnded) return;
    serverEnded = true;
    closedAt = new Date().toISOString();
  };
  const request = httpRequest(url, {
    method: "GET",
    headers: { authorization: `Bearer ${client.apiToken}`, accept: "text/event-stream" },
  });
  request.on("response", response => {
    if (response.statusCode !== 200) {
      errors.push(`SSE HTTP ${String(response.statusCode)}`);
      response.resume();
      markClosed();
      return;
    }
    response.setEncoding("utf8");
    let buffer = "";
    response.on("data", (chunk: string) => {
      buffer += chunk;
      const blocks = buffer.split("\n\n");
      buffer = blocks.pop() ?? "";
      for (const block of blocks) {
        for (const line of block.split("\n")) {
          if (!line.startsWith("data: ")) continue;
          try {
            frames.push({ at: new Date().toISOString(), data: JSON.parse(line.slice(6)) as Record<string, any> });
          } catch (error) {
            errors.push(`unparsable SSE frame: ${String(error)}`);
          }
        }
      }
    });
    response.on("end", markClosed);
    response.on("close", markClosed);
    response.on("error", error => {
      if (!closed) errors.push(`SSE response error: ${String(error)}`);
      markClosed();
    });
  });
  request.on("error", error => {
    if (!closed) errors.push(`SSE request error: ${String(error)}`);
    markClosed();
  });
  request.end();
  return {
    frames,
    errors,
    get closed() { return serverEnded; },
    get closedAt() { return closedAt; },
    statuses() {
      return frames.map(frame => {
        const status = frame.data?.research?.status;
        return typeof status === "string" ? status : "<none>";
      });
    },
    async waitFor(predicate, timeout = 60_000) {
      const deadline = Date.now() + timeout;
      while (Date.now() < deadline) {
        const hit = frames.find(predicate);
        if (hit) return hit;
        await new Promise(resolve => setTimeout(resolve, 100));
      }
      throw new Error(`SSE frame not observed within ${timeout}ms; statuses=${JSON.stringify(this.statuses())}; closed=${String(serverEnded)} at ${String(closedAt)}; errors=${errors.join("; ")}`);
    },
    async waitForClose(timeout = 30_000) {
      const deadline = Date.now() + timeout;
      while (Date.now() < deadline) {
        if (serverEnded) return;
        await new Promise(resolve => setTimeout(resolve, 100));
      }
      throw new Error(`SSE stream did not close within ${timeout}ms; statuses=${JSON.stringify(this.statuses())}; errors=${errors.join("; ")}`);
    },
    close() {
      closed = true;
      request.destroy();
      markClosed();
    },
  };
}

function readTail(path: string, maxChars = 120_000): { path: string; sizeBytes: number; text: string } {
  const sizeBytes = statSync(path).size;
  const text = readFileSync(path, "utf8");
  return { path, sizeBytes, text: text.length > maxChars ? text.slice(-maxChars) : text };
}

function listLogFiles(root: string, depth = 0): string[] {
  if (depth > 3 || !existsSync(root)) return [];
  const files: string[] = [];
  let entries: Array<{ name: string; isDirectory(): boolean; isFile(): boolean }>;
  try { entries = readdirSync(root, { withFileTypes: true }); } catch { return []; }
  for (const entry of entries) {
    const full = join(root, entry.name);
    if (entry.isDirectory()) files.push(...listLogFiles(full, depth + 1));
    else if (entry.isFile() && /\.log$/iu.test(entry.name)) files.push(full);
  }
  return files;
}

/** Collect the shell and embedded service logs that prove the restart/reconnect handling. */
export function collectProcessLogs(client: Pick<PackagedClientHandle, "userDataDir" | "dataDir" | "apiOrigin">): Record<string, unknown> {
  const candidates = [
    join(client.userDataDir, "shell.log"),
    join(client.userDataDir, "logs", "shell.log"),
    join(client.dataDir, "logs"),
  ];
  const files: string[] = [];
  for (const candidate of candidates) {
    if (!existsSync(candidate)) continue;
    if (statSync(candidate).isDirectory()) files.push(...listLogFiles(candidate));
    else if (statSync(candidate).isFile()) files.push(candidate);
  }
  const unique = [...new Set(files)];
  const logs: Record<string, unknown> = {};
  for (const file of unique) {
    try {
      const tail = readTail(file);
      const relative = file.startsWith(client.dataDir) ? `data:${file.slice(client.dataDir.length)}`
        : file.startsWith(client.userDataDir) ? `userData:${file.slice(client.userDataDir.length)}`
          : file;
      logs[relative] = tail;
    } catch (error) {
      logs[file] = { error: String(error) };
    }
  }
  return {
    collectedAt: new Date().toISOString(),
    apiOrigin: client.apiOrigin,
    fileCount: Object.keys(logs).length,
    logs,
  };
}

export function removePackagedDirectories(directories: string[]): void {
  for (const directory of directories) {
    if (!directory) continue;
    rmSync(directory, { recursive: true, force: true, maxRetries: 8, retryDelay: 250 });
  }
}

export { ideaResearchStub, type IdeaResearchStub, type IdeaStubRequest } from "./idea-persist-model-stub.ts";
