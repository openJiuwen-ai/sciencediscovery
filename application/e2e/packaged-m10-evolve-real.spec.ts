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
 * M10 Program evolution real-LLM journeys on the installed Windows client plus
 * the HyperBot stack and the frozen Evolve sidecar.
 *
 * The two cases are tagged `@tier:m10-evolve` instead of `@tier:l4`/`@tier:l5`
 * so the official packaged smoke runner does not collect them. Run them with
 * the installed executable in the environment:
 *
 *   SD_E2E_ELECTRON_EXE=<installed ScienceDiscovery.exe> \
 *     node .e2e/node_modules/playwright/cli.js test \
 *     --config application/e2e/playwright.config.ts \
 *     application/e2e/packaged-m10-evolve-real.spec.ts
 *
 * The model endpoint is read from the repository `.env` (or the process
 * environment when already present) without ever logging its values. A missing
 * credential or approval gate records BLOCKED and skips the case; it never
 * falls back to a scripted loopback model.
 */
import { createHash, randomUUID } from "node:crypto";
import { existsSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { expect, test, type Page, type TestInfo } from "@playwright/test";

import {
  createPackagedTestDirectory,
  ensureFullAccessPermission,
  ensureModelSelectedInWindow,
  launchPackagedClient,
  openNewSessionThroughUi,
  resolvePackagedExecutable,
  skipBlocked,
  type PackagedClientHandle,
} from "./support.ts";

const realTags = [
  "@real",
  "@category:e2e",
  "@tier:m10-evolve",
  "@os:windows",
  "@arch:amd64",
  "@model:real",
  "@sandbox:none",
] as const;

const MODEL_API_VARIANTS = [
  "anthropic-adaptive",
  "anthropic-legacy",
  "deepseek",
  "gemini",
  "kimi-k3",
  "minimax",
  "ollama",
  "openai",
  "qwen",
  "responses",
] as const;
type RealModelApiVariant = (typeof MODEL_API_VARIANTS)[number];

const ENV_KEYS = [
  "CI_ALLOW_REAL",
  "E2E_REAL",
  "E2E_LLM_BASE_URL",
  "E2E_LLM_MODEL",
  "E2E_LLM_TOKEN",
  "E2E_LLM_API_VARIANT",
  "E2E_LLM_VARIANT",
] as const;

const SESSION_RUN_TERMINAL = new Set(["completed", "failed", "cancelled", "interrupted"]);
const EVOLVE_RUN_TERMINAL = new Set(["succeeded", "budget_exhausted", "failed", "stopped"]);
const EVOLVE_RUN_ACTIVE = new Set(["pending", "running"]);

interface RealLlmConfig {
  apiVariant: RealModelApiVariant;
  baseUrl: string;
  endpointHost: string;
  model: string;
  token: string;
}

interface SessionRunRecord {
  error?: string;
  id: string;
  status: string;
  [key: string]: unknown;
}

interface EvolveRunRecord {
  algorithm?: string;
  createdAt: string;
  goal: {
    algorithm?: string;
    baselineProgramCas?: string;
    budget?: { expansions?: number; workers?: number };
    checkpointMode?: string;
    modelId?: string;
    scorecard?: Record<string, unknown>;
    statement?: string;
  };
  id: string;
  status: string;
  [key: string]: unknown;
}

interface EvolveEventRecord {
  createdAt?: string;
  event: Record<string, any>;
  sequence: number;
}

interface PromptManifestRecord {
  endpointHost: string;
  id: string;
  inputs: Array<{ hash: string; messageId?: string; role?: string; size?: number }>;
  model: string;
  modelProfileId: string;
  status: string;
  totalTokens: number | null;
  turnId: string;
  usageStatus: string;
}

function requireInstalled(info: TestInfo): void {
  if (process.platform !== "win32") {
    skipBlocked(info, `requires Windows installed client (current: ${process.platform})`);
  }
  if (!resolvePackagedExecutable()) {
    skipBlocked(info, "packaged Electron executable not found; set SD_E2E_ELECTRON_EXE");
  }
}

function parseEnvFileLine(line: string): [string, string] | undefined {
  const match = /^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/u.exec(line);
  if (!match) return undefined;
  const key = match[1]!;
  let value = match[2]!.trim();
  if (value.length >= 2 && ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'")))) {
    const quote = value[0];
    value = value.slice(1, -1);
    if (quote === '"') {
      value = value
        .replace(/\\n/gu, "\n")
        .replace(/\\r/gu, "\r")
        .replace(/\\t/gu, "\t")
        .replace(/\\"/gu, '"')
        .replace(/\\\\/gu, "\\");
    }
  }
  return [key, value];
}

/** Read only the real-model keys from `.env`-style files. Never logs values. */
function readDotEnvValues(): Record<string, string> {
  const here = dirname(fileURLToPath(import.meta.url));
  const repoRoot = resolve(here, "../..");
  const candidates: string[] = [];
  if (process.env.E2E_ENV_FILE?.trim()) candidates.push(resolve(process.env.E2E_ENV_FILE.trim()));
  candidates.push(resolve(process.cwd(), ".env"), resolve(repoRoot, ".env"));
  let directory = repoRoot;
  for (let depth = 0; depth < 4; depth += 1) {
    directory = dirname(directory);
    candidates.push(resolve(directory, ".env"));
  }
  const values: Record<string, string> = {};
  const allowed = new Set<string>(ENV_KEYS);
  for (const file of new Set(candidates)) {
    if (!existsSync(file)) continue;
    let text: string;
    try {
      text = readFileSync(file, "utf8");
    } catch {
      continue;
    }
    for (const raw of text.replace(/^\uFEFF/u, "").split(/\r?\n/u)) {
      const line = raw.trim();
      if (!line || line.startsWith("#")) continue;
      const parsed = parseEnvFileLine(line);
      if (!parsed) continue;
      const [key, value] = parsed;
      if (!allowed.has(key) || !value || key in values) continue;
      values[key] = value;
    }
  }
  return values;
}

/** Resolve the real model endpoint from the environment or `.env`, and gate on
 *  the explicit real-execution approval. Missing configuration is BLOCKED. */
function requireRealConfig(info: TestInfo): RealLlmConfig {
  const fileValues = readDotEnvValues();
  const read = (name: string): string => process.env[name]?.trim() || fileValues[name]?.trim() || "";
  const missing: string[] = [];
  if (read("CI_ALLOW_REAL") !== "1" && read("E2E_REAL") !== "1") missing.push("CI_ALLOW_REAL=1");
  const baseUrl = read("E2E_LLM_BASE_URL");
  const model = read("E2E_LLM_MODEL");
  const token = read("E2E_LLM_TOKEN");
  if (!baseUrl) missing.push("E2E_LLM_BASE_URL");
  if (!model) missing.push("E2E_LLM_MODEL");
  if (!token) missing.push("E2E_LLM_TOKEN");
  if (missing.length) skipBlocked(info, `requires ${missing.join(", ")}`);
  let parsed: URL;
  try {
    parsed = new URL(baseUrl);
  } catch {
    skipBlocked(info, "E2E_LLM_BASE_URL is not a valid URL");
  }
  const variantText = read("E2E_LLM_API_VARIANT") || read("E2E_LLM_VARIANT") || "deepseek";
  if (!(MODEL_API_VARIANTS as readonly string[]).includes(variantText)) {
    skipBlocked(info, `unsupported E2E_LLM_API_VARIANT (expected one of: ${MODEL_API_VARIANTS.join(", ")})`);
  }
  return {
    apiVariant: variantText as RealModelApiVariant,
    baseUrl,
    endpointHost: parsed.host,
    model,
    token,
  };
}

function positiveTimeout(name: string, fallback: number): number {
  const raw = process.env[name]?.trim();
  if (!raw) return fallback;
  const value = Number(raw);
  return Number.isFinite(value) && value > 0 ? value : fallback;
}

function redact(text: string, secret: string): string {
  return secret ? text.split(secret).join("[redacted]") : text;
}

async function api(
  client: PackagedClientHandle,
  path: string,
  init: { body?: unknown; method?: string } = {},
) {
  const method = init.method ?? (init.body === undefined ? "GET" : "POST");
  const response = await fetch(client.apiOrigin + path, {
    ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
    headers: {
      authorization: `Bearer ${client.apiToken}`,
      ...(init.body === undefined ? {} : { "content-type": "application/json" }),
    },
    method,
    signal: AbortSignal.timeout(30_000),
  });
  const text = await response.text();
  let parsed: any;
  try {
    parsed = JSON.parse(text);
  } catch {
    parsed = undefined;
  }
  return { body: parsed, status: response.status, text };
}

async function apiOk(
  client: PackagedClientHandle,
  path: string,
  init: { body?: unknown; method?: string } = {},
) {
  const result = await api(client, path, init);
  expect(
    result.status,
    `${init.method ?? (init.body === undefined ? "GET" : "POST")} ${path}: ${result.text.slice(0, 500)}`,
  ).toBeLessThan(300);
  return result.body;
}

/** Register the configured real model profile and bring the shell to zh-CN.
 *  A loopback or scripted provider is never started for these cases. */
async function ensureRealModelShell(client: PackagedClientHandle, config: RealLlmConfig): Promise<string> {
  const win = client.window;
  await win.waitForURL((url) => url.origin === client.apiOrigin, { timeout: 120_000 });
  const profiles = await apiOk(client, "/api/models") as Array<{ baseUrl?: string; id: string; model?: string }>;
  let profile = profiles.find((entry) => entry.model === config.model && (entry.baseUrl ?? "").replace(/\/+$/u, "") === config.baseUrl.replace(/\/+$/u, ""));
  if (!profile) {
    const created = await api(client, "/api/models", {
      body: {
        apiProtocol: "openai-chat-completions",
        apiToken: config.token,
        apiVariant: config.apiVariant,
        baseUrl: config.baseUrl,
        model: config.model,
        name: `M10 real ${config.model}`,
      },
      method: "POST",
    });
    if (created.status >= 300) {
      throw new Error(`POST /api/models -> ${created.status}: ${redact(created.text.slice(0, 500), config.token)}`);
    }
    profile = created.body as { id: string };
  }
  const settings = await apiOk(client, "/api/settings") as { overrides?: Record<string, unknown> };
  await apiOk(client, "/api/settings", {
    body: { ...(settings.overrides ?? {}), modelId: profile!.id },
    method: "PUT",
  });
  await win.evaluate(() => {
    localStorage.setItem("sciencediscovery-desktop:locale", "zh-CN");
    localStorage.setItem("sciencediscovery-desktop:guide", "1");
  });
  await win.reload({ waitUntil: "domcontentloaded" });
  await win.locator(".app-shell").waitFor({ state: "visible", timeout: 90_000 });
  await win.getByText("科研会话", { exact: true }).waitFor({ state: "visible", timeout: 30_000 });
  const stored = await apiOk(client, "/api/models") as Array<{ baseUrl?: string; id: string; model?: string }>;
  const persisted = stored.find((entry) => entry.id === profile!.id);
  expect(persisted?.model).toBe(config.model);
  expect((persisted?.baseUrl ?? "").replace(/\/+$/u, "")).toBe(config.baseUrl.replace(/\/+$/u, ""));
  return profile!.id;
}

async function openEvolveDialog(win: Page) {
  const settingsButton = win.locator("main .composer .composer-settings").first();
  await expect(settingsButton).toBeVisible({ timeout: 30_000 });
  await settingsButton.click();
  await expect(settingsButton).toHaveAttribute("aria-expanded", "true");
  await win.locator("main .composer .session-menu-row").filter({ hasText: "程序演进实验" }).click();
  return win.getByRole("dialog", { name: "新建程序演进实验" });
}

async function createRealSession(
  win: Page,
  client: PackagedClientHandle,
  profileId: string,
  title: string,
): Promise<string> {
  await openNewSessionThroughUi(win);
  await ensureModelSelectedInWindow(win, profileId);
  await ensureFullAccessPermission(win);
  const sessionId = await win.locator("main[data-session-id]").getAttribute("data-session-id");
  expect(sessionId, "a new Desktop session must have an id").toBeTruthy();
  await apiOk(client, `/api/sessions/${encodeURIComponent(sessionId!)}`, {
    body: { title },
    method: "PATCH",
  });
  await expect.poll(async () => {
    const detail = await apiOk(client, `/api/sessions/${encodeURIComponent(sessionId!)}`) as { modelId?: string };
    return detail.modelId;
  }, { timeout: 30_000, message: "the selected model is bound to the new session" }).toBe(profileId);
  return sessionId!;
}

function collectMessagePosts(win: Page, sessionId: string): string[] {
  const posts: string[] = [];
  win.on("request", (request) => {
    if (request.method() !== "POST") return;
    if (new URL(request.url()).pathname === `/api/sessions/${encodeURIComponent(sessionId)}/messages`) {
      posts.push(request.postData() ?? "");
    }
  });
  return posts;
}

async function listSessionRuns(client: PackagedClientHandle, sessionId: string): Promise<SessionRunRecord[]> {
  return await apiOk(client, `/api/sessions/${encodeURIComponent(sessionId)}/runs`) as SessionRunRecord[];
}

async function listEvolveRuns(client: PackagedClientHandle, sessionId: string): Promise<EvolveRunRecord[]> {
  return await apiOk(client, `/api/evolve/runs?sessionId=${encodeURIComponent(sessionId)}`) as EvolveRunRecord[];
}

async function waitForSingleNewRun(
  win: Page,
  client: PackagedClientHandle,
  sessionId: string,
  beforeIds: ReadonlySet<string>,
  timeoutMs = 60_000,
): Promise<SessionRunRecord> {
  const deadline = Date.now() + timeoutMs;
  let fresh: SessionRunRecord[] = [];
  while (Date.now() < deadline) {
    const runs = await listSessionRuns(client, sessionId);
    fresh = runs.filter((run) => !beforeIds.has(run.id));
    if (fresh.length > 0) break;
    await win.waitForTimeout(750);
  }
  if (fresh.length !== 1) {
    throw new Error(`Expected exactly one new session run, saw ${fresh.length}`);
  }
  return fresh[0]!;
}

async function waitForSessionRunTerminal(
  win: Page,
  client: PackagedClientHandle,
  sessionId: string,
  runId: string,
  deadline: number,
): Promise<SessionRunRecord> {
  while (Date.now() < deadline) {
    const runs = await listSessionRuns(client, sessionId);
    const run = runs.find((entry) => entry.id === runId);
    if (!run) throw new Error(`Session run ${runId} disappeared`);
    if (SESSION_RUN_TERMINAL.has(run.status)) return run;
    await win.waitForTimeout(2_500);
  }
  throw new Error(`Session run ${runId} did not reach a terminal status within the M10 real-LLM budget`);
}

async function visibleConfirmCard(win: Page): Promise<{
  card: ReturnType<Page["locator"]>;
  pace: string | null;
  step: number;
} | undefined> {
  const cards = win.locator(".evolve-checkpoint:not(.is-folded):not(.is-answered)");
  const count = await cards.count();
  for (let index = count - 1; index >= 0; index -= 1) {
    const card = cards.nth(index);
    const confirm = card.getByRole("button", { name: "确认，继续", exact: true });
    if (!(await confirm.isVisible().catch(() => false))) continue;
    if (!(await confirm.isEnabled().catch(() => false))) continue;
    const step = Number(await card.getAttribute("data-step"));
    return { card, pace: await card.getAttribute("data-pace"), step: Number.isFinite(step) && step > 0 ? step : 0 };
  }
  return undefined;
}

async function clickCheckpointConfirm(
  win: Page,
  client: PackagedClientHandle,
  sessionId: string,
  card: ReturnType<Page["locator"]>,
  messagePosts: string[],
): Promise<{ content: string; runId: string }> {
  const beforeRuns = new Set((await listSessionRuns(client, sessionId)).map((run) => run.id));
  const beforePosts = messagePosts.length;
  await card.getByRole("button", { name: "确认，继续", exact: true }).click();
  await expect.poll(() => messagePosts.length, { timeout: 30_000 }).toBe(beforePosts + 1);
  const content = String(JSON.parse(messagePosts[messagePosts.length - 1]!)?.content ?? "");
  expect(content, "a checkpoint confirm sends exactly the step's reply sentence").toMatch(/^确认检查点 \d+(?:\/\d+)?，继续。$/u);
  const next = await waitForSingleNewRun(win, client, sessionId, beforeRuns);
  return { content, runId: next.id };
}

async function sendComposerPrompt(
  win: Page,
  client: PackagedClientHandle,
  sessionId: string,
  text: string,
  messagePosts: string[],
  options: { fill?: boolean } = {},
): Promise<{ content: string; runId: string }> {
  const area = win.locator("#composer-textarea");
  await expect(area).toBeEditable({ timeout: 30_000 });
  const sendButton = win.locator(".composer").getByRole("button", { name: "发送", exact: true });
  if (options.fill !== false) {
    // The send button only enables once the composer has text; fill first so
    // an empty composer can be used for a scripted prompt.
    await area.fill(text);
    await expect(area).toHaveValue(text);
  }
  await expect(sendButton).toBeVisible({ timeout: 30_000 });
  await expect(sendButton).toBeEnabled({ timeout: 30_000 });
  const beforeRuns = new Set((await listSessionRuns(client, sessionId)).map((run) => run.id));
  const beforePosts = messagePosts.length;
  await sendButton.click();
  await expect.poll(() => messagePosts.length, { timeout: 30_000 }).toBe(beforePosts + 1);
  const content = String(JSON.parse(messagePosts[messagePosts.length - 1]!)?.content ?? "");
  const next = await waitForSingleNewRun(win, client, sessionId, beforeRuns);
  return { content, runId: next.id };
}

/** Submit the create dialog; `noConfirm` toggles the checkpoint switch off. */
async function submitCreateDialog(
  win: Page,
  client: PackagedClientHandle,
  dialog: ReturnType<Page["getByRole"]>,
  task: string,
  options: { expectCommand: string; expectNoConfirm: boolean },
): Promise<void> {
  await expect(dialog).toBeVisible();
  await expect(dialog.getByRole("radio", { name: /PUCT/ })).toHaveAttribute("aria-checked", "true");
  const switchControl = dialog.getByRole("switch", { name: "检查点需要人工确认" });
  if (options.expectNoConfirm) {
    await switchControl.uncheck();
    await expect(switchControl).not.toBeChecked();
  } else {
    await expect(switchControl).toBeChecked();
  }
  await dialog.getByLabel("任务描述").fill(task);
  const submit = dialog.getByRole("button", { name: "填入输入框" });
  await expect(submit).toBeEnabled({ timeout: 120_000 });
  await submit.click();
  const alert = win.getByRole("alertdialog", { name: "允许无隔离运行候选代码？" });
  await expect(alert).toBeVisible({ timeout: 15_000 });
  await alert.getByRole("button", { name: "仍然继续" }).click();
  await expect(dialog).toBeHidden({ timeout: 30_000 });
  await expect(win.locator(".composer-command")).toHaveText(options.expectCommand);
  await expect(win.locator("#composer-textarea")).toHaveValue(task);
}

async function waitForEvolveActivity(
  win: Page,
  client: PackagedClientHandle,
  sessionId: string,
  knownRunIds: ReadonlySet<string>,
  quietMs: number,
  deadline: number,
): Promise<"new-run" | "quiet" | "search"> {
  const started = Date.now();
  while (Date.now() < deadline) {
    const searches = await listEvolveRuns(client, sessionId);
    if (searches.length > 0) return "search";
    const runs = await listSessionRuns(client, sessionId);
    if (runs.some((run) => !knownRunIds.has(run.id))) return "new-run";
    if (Date.now() - started >= quietMs) return "quiet";
    await win.waitForTimeout(1_500);
  }
  return "quiet";
}

/** Drive a `/evolve-design` turn through real model checkpoints and
 *  continuations until `create_evolve_run` records the search. */
async function driveDesignToSearch(
  win: Page,
  client: PackagedClientHandle,
  sessionId: string,
  initialRunId: string,
  messagePosts: string[],
  deadline: number,
  metrics: Record<string, unknown>,
  options: { continuation: string; startNow: string; marker: string },
): Promise<{ searches: EvolveRunRecord[]; latestRunId: string | undefined; handledRuns: string[] }> {
  const handled = new Set<string>();
  const handledRuns: string[] = [];
  const knownRunIds = new Set<string>([initialRunId]);
  let resends = 0;
  let replies = 0;
  while (Date.now() < deadline) {
    const runs = await listSessionRuns(client, sessionId);
    const searches = await listEvolveRuns(client, sessionId);
    metrics.latestSessionRun = runs.at(-1) ?? null;
    metrics.searches = searches;
    if (searches.length > 0) return { searches, latestRunId: runs.at(-1)?.id ?? initialRunId, handledRuns };
    const latest = runs.at(-1);
    if (!latest) {
      await win.waitForTimeout(2_000);
      continue;
    }
    if (latest.status === "failed") {
      const error = String(latest.error ?? "");
      if (/empty terminal turn/iu.test(error) && resends < 4) {
        resends += 1;
        const sent = await sendComposerPrompt(win, client, sessionId, options.continuation, messagePosts);
        knownRunIds.add(sent.runId);
        handled.add(latest.id);
        continue;
      }
      throw new Error(`Design run failed before any search: ${error || "see session trajectory"}`);
    }
    if (latest.status === "cancelled") {
      throw new Error("Design run was cancelled before any search");
    }
    if (latest.status === "interrupted") {
      throw new Error("Design run was interrupted before any search");
    }
    if (!SESSION_RUN_TERMINAL.has(latest.status)) {
      await win.waitForTimeout(2_500);
      continue;
    }
    if (handled.has(latest.id)) {
      await win.waitForTimeout(2_000);
      continue;
    }
    handled.add(latest.id);
    handledRuns.push(latest.id);
    const card = await visibleConfirmCard(win);
    if (card) {
      if (replies >= 8) throw new Error("No search started after eight design replies");
      replies += 1;
      const confirmed = await clickCheckpointConfirm(win, client, sessionId, card.card, messagePosts);
      knownRunIds.add(confirmed.runId);
      metrics.checkpointReplies = [...(Array.isArray(metrics.checkpointReplies) ? metrics.checkpointReplies : []), confirmed.content];
      continue;
    }
    const activity = await waitForEvolveActivity(win, client, sessionId, knownRunIds, 12_000, deadline);
    if (activity === "search") continue;
    if (activity === "new-run") {
      const runsNow = await listSessionRuns(client, sessionId);
      for (const run of runsNow) knownRunIds.add(run.id);
      continue;
    }
    if (replies >= 8) throw new Error("No search started after eight design replies");
    const prompt = replies === 0 ? options.continuation : options.startNow;
    replies += 1;
    const sent = await sendComposerPrompt(win, client, sessionId, prompt, messagePosts);
    knownRunIds.add(sent.runId);
    metrics.continuations = [...(Array.isArray(metrics.continuations) ? metrics.continuations : []), prompt];
  }
  throw new Error(`No evolve search was created within the M10 real-LLM budget (marker ${options.marker})`);
}

function readCasText(dataDir: string, rawHash: string): string | undefined {
  const hash = rawHash.replace(/^sha256:/u, "");
  if (!/^[a-f0-9]{64}$/iu.test(hash)) return undefined;
  const candidates = [
    join(dataDir, "versioning", "agent-state", "blobs", "sha256", hash),
    join(dataDir, "versioning", "data", "blobs", "sha256", hash),
    join(dataDir, "cas", "sha256", hash.slice(0, 2), hash),
  ];
  for (const file of candidates) {
    if (!existsSync(file)) continue;
    const text = readFileSync(file, "utf8");
    if (createHash("sha256").update(text).digest("hex") === hash.toLowerCase()) return text;
  }
  return undefined;
}

function collectLogFiles(root: string, found: string[] = [], depth = 0): string[] {
  if (depth > 4 || !existsSync(root)) return found;
  let entries;
  try {
    entries = readdirSync(root, { withFileTypes: true });
  } catch {
    return found;
  }
  for (const entry of entries) {
    const path = join(root, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === "node_modules" || entry.name === "versioning" || entry.name === "evolve-candidates") continue;
      collectLogFiles(path, found, depth + 1);
    } else if (/\.log$/iu.test(entry.name)) {
      try {
        if (statSync(path).size <= 20 * 1024 * 1024) found.push(path);
      } catch {
        /* a log that vanished or cannot be stat'ed is skipped */
      }
    }
  }
  return found;
}

function assertNoConfiguredToken(
  client: PackagedClientHandle,
  token: string,
  surfaces: Array<{ label: string; text: string }>,
): void {
  for (const surface of surfaces) {
    expect(redact(surface.text, token), `${surface.label} must not contain the configured model token`).not.toContain(token);
  }
  for (const root of [join(client.userDataDir, "logs"), join(client.dataDir, "logs"), client.userDataDir]) {
    for (const file of collectLogFiles(root)) {
      let text: string;
      try {
        text = readFileSync(file, "utf8");
      } catch {
        continue;
      }
      expect(redact(text, token), `log file ${file} must not contain the configured model token`).not.toContain(token);
    }
  }
}

async function openSessionInWindow(win: Page, sessionId: string, title: string): Promise<void> {
  const main = win.locator("main[data-session-id]");
  if ((await main.getAttribute("data-session-id").catch(() => null)) === sessionId) return;
  const railTask = win.locator(".rail-item").filter({ hasText: "会话" }).first();
  if (await railTask.isVisible().catch(() => false)) await railTask.click();
  const row = win.locator(".side-session-name").filter({ hasText: title }).first();
  await expect(row).toBeVisible({ timeout: 30_000 });
  await row.click();
  await expect(main).toHaveAttribute("data-session-id", sessionId, { timeout: 30_000 });
}

async function launchIsolated(workRoot: string, portEpoch: number): Promise<PackagedClientHandle> {
  return await launchPackagedClient({
    skipWizard: true,
    portEpoch,
    userDataDir: join(workRoot, "userData"),
    dataDir: join(workRoot, "data"),
    startupTimeoutMs: 240_000,
  });
}

async function closeRealClient(client: PackagedClientHandle | undefined, workRoot: string) {
  const errors: unknown[] = [];
  try {
    await client?.close();
  } catch (error) {
    errors.push(error);
  }
  try {
    // Windows sidecar files can stay locked for a moment after Electron quits.
    rmSync(workRoot, { recursive: true, force: true, maxRetries: 8, retryDelay: 250 });
  } catch (error) {
    errors.push(error);
  }
  if (errors.length) throw new AggregateError(errors, "packaged M10 real-LLM cleanup failed");
}

test.describe("packaged-m10-evolve-real (windows-amd64)", { tag: [...realTags] }, () => {
  /**
   * E2E-META
   * Purpose: Verify a live configured model drives `/evolve-design` on the installed Windows client to create one small PUCT evolve run with consistent UI/API/disk state and recorded model usage (real-model execution/usage/config evidence; deterministic candidate scoring is E2E-M10-REQ-06/07).
   * Steps:
   *   1. Launch the installed client in isolated dirs, register the real model from .env without a loopback stub, and require the evolve sidecar ready.
   *   2. Send `/evolve-design --no-confirm` with a small safe task through the create dialog and acknowledge the direct-execution prompt.
   *   3. Wait for the live model turn to call create_evolve_run, then compare the API run, UI panel and disk run/events/candidates; require one run, no duplicate and the chosen goal/config persisted.
   *   4. Confirm a prompt manifest and session usage record report real-model tokens from the configured endpoint host, and scan DOM/API/logs for the configured token.
   * Environment: Installed Windows x64 client with HyperBot stack, frozen Evolve sidecar, isolated userData/dataDir and real model endpoint from .env.
   * Type: real
   * LLM: Live OpenAI-compatible model from E2E_LLM_BASE_URL/E2E_LLM_MODEL/E2E_LLM_TOKEN designs the evaluator and calls create_evolve_run.
   * WebSearch: none.
   * PaperSources: none.
   * MCP: platform tools only if the Agent selects them.
   * OtherExternal: Configured model endpoint and local frozen Evolve sidecar.
   * Credentials: CI_ALLOW_REAL=1 and E2E_LLM_BASE_URL/E2E_LLM_MODEL/E2E_LLM_TOKEN from environment or repository .env (values never printed).
   * CostSideEffects: Billable live model calls and small candidate evaluations; isolated temporary dirs and an active run are cleaned in finally.
   */
  test("[windows-amd64] E2E-M10-RL-01 a live model creates one small evolve run with consistent UI, API and disk state", async ({}, info) => {
    const budget = positiveTimeout("E2E_M10_RL_TIMEOUT_MS", 1_800_000);
    test.setTimeout(budget + 300_000);
    requireInstalled(info);
    const config = requireRealConfig(info);
    const deadline = Date.now() + budget;
    const marker = `M10RL01-${randomUUID().slice(0, 8)}`;
    const task = [
      `做一个小预算的程序演进实验（仅测试临时工作区，不联网、不安装依赖），任务标识 ${marker}。`,
      "任务：写一个纯 Python 标准库函数 solve(x)，在一个固定的小样例集（例如 x=1..8，目标值按固定公式定义）上误差越小越好；评测器用纯 Python 计算。",
      "请按最小规模执行：算法 puct，expansions=2，workers=1，评分模式 custom_script；先用 run_shell 运行评测器确认可执行，然后立即调用 create_evolve_run 启动搜索。",
      `在 create_evolve_run 的 statement 参数中原样包含任务标识 ${marker}。`,
      "按 --no-confirm 的 pace 完成检查点并启动搜索。",
    ].join("\n");
    const continuation = "你决定，按最小规模直接跑：使用 PUCT，expansions=2、workers=1，完成余下检查点并调用 create_evolve_run 启动搜索。";
    const startNow = `不要再反复核对评估器，直接用已有的评估器和起点立即调用 create_evolve_run 启动搜索；statement 中保留任务标识 ${marker}。`;
    const workRoot = createPackagedTestDirectory("m10-rl01-");
    const metrics: Record<string, unknown> = {
      case: "E2E-M10-RL-01",
      marker,
      modelConfigured: config.model,
      endpointHost: config.endpointHost,
      startedAt: new Date().toISOString(),
    };
    let client: PackagedClientHandle | undefined;
    let sessionId: string | undefined;
    let searchId: string | undefined;
    try {
      client = await launchIsolated(workRoot, 2);
      const profileId = await ensureRealModelShell(client, config);
      const win = client.window;
      await expect.poll(async () => (await api(client!, "/api/evolve/status")).body?.state, {
        message: "installed evolve sidecar becomes ready",
        timeout: 120_000,
      }).toBe("ready");
      const sessionTitle = `M10 RL-01 ${marker}`;
      sessionId = await createRealSession(win, client, profileId, sessionTitle);
      const messagePosts = collectMessagePosts(win, sessionId);

      const dialog = await openEvolveDialog(win);
      await submitCreateDialog(win, client, dialog, task, {
        expectCommand: "/evolve-design --algorithm puct --no-confirm --allow-direct",
        expectNoConfirm: true,
      });
      const first = await sendComposerPrompt(win, client, sessionId, task, messagePosts, { fill: false });
      expect(first.content).toContain("/evolve-design --algorithm puct --no-confirm --allow-direct");
      expect(first.content).toContain(marker);

      const { latestRunId } = await driveDesignToSearch(win, client, sessionId, first.runId, messagePosts, deadline, metrics, {
        continuation,
        marker,
        startNow,
      });
      const creatorRun = await waitForSessionRunTerminal(win, client, sessionId, latestRunId ?? first.runId, deadline);
      expect(creatorRun.status, "the live design turn that created the search completed").toBe("completed");
      const settledSearches = await listEvolveRuns(client, sessionId);
      expect(settledSearches, "the live model must create exactly one evolve run").toHaveLength(1);
      const run = settledSearches[0]!;
      searchId = run.id;
      expect(run.goal.algorithm ?? run.algorithm, "the run keeps the PUCT algorithm from the command").toBe("puct");
      expect(run.goal.statement ?? "", "the run goal carries the task marker from the live request").toContain(marker);
      expect(run.goal.modelId, "the run is bound to the session's real model profile").toBe(profileId);
      expect(run.goal.checkpointMode, "the no-confirm command records auto pace").toBe("auto");
      expect(run.goal.baselineProgramCas ?? "", "the run keeps a stored starting point").toMatch(/^sha256:/u);
      const frozenCriteria = (run.goal.scorecard as { criteria?: unknown[] } | undefined)?.criteria;
      expect(frozenCriteria?.length ?? 0, "the frozen scorecard keeps at least one criterion").toBeGreaterThan(0);
      if (run.goal.budget?.expansions !== undefined) {
        expect(run.goal.budget.expansions, "the small budget stays small").toBeGreaterThanOrEqual(1);
        expect(run.goal.budget.expansions, "the small budget stays small").toBeLessThanOrEqual(4);
      }
      if (run.goal.budget?.workers !== undefined) {
        expect(run.goal.budget.workers, "the small budget uses one worker").toBe(1);
      }

      // Let the run reach its first candidate or a terminal state, then stop it
      // if it is still active so the case stays small and deterministic.
      let events: EvolveEventRecord[] = [];
      let current = run;
      let openedPanel = false;
      const card = win.locator(".evolve-runs .evolve-run-open").first();
      await expect(win.locator(".evolve-runs")).toBeVisible({ timeout: 60_000 });
      await card.click();
      await expect(win.locator("#evolve-panel-title")).toBeVisible({ timeout: 60_000 });
      openedPanel = true;
      await expect.poll(async () => {
        const now = (await listEvolveRuns(client!, sessionId!)).find((entry) => entry.id === searchId);
        if (now) current = now;
        events = await apiOk(client!, `/api/evolve/runs/${encodeURIComponent(searchId!)}/events`) as EvolveEventRecord[];
        const expanded = events.filter((record) => record.event?.type === "expanded" && typeof record.event?.codeHash === "string");
        return expanded.length > 0 || EVOLVE_RUN_TERMINAL.has(current.status);
      }, {
        timeout: Math.max(60_000, Math.min(deadline - Date.now(), 600_000)),
        intervals: [5_000, 10_000, 15_000],
        message: "the live PUCT run records a candidate or reaches a terminal status",
      }).toBe(true);
      if (EVOLVE_RUN_ACTIVE.has(current.status)) {
        const stopButton = win.locator(".evolve-task-stop");
        await expect(stopButton).toBeVisible({ timeout: 30_000 });
        await stopButton.click();
        await expect.poll(async () => {
          const now = (await listEvolveRuns(client!, sessionId!)).find((entry) => entry.id === searchId);
          if (now) current = now;
          return EVOLVE_RUN_TERMINAL.has(current.status);
        }, { timeout: 120_000, message: "the stopped live run reaches a terminal status" }).toBe(true);
      }
      expect(current.status, "the live search must end in a recorded terminal state").toMatch(/^(succeeded|budget_exhausted|stopped)$/u);
      events = await apiOk(client, `/api/evolve/runs/${encodeURIComponent(searchId)}/events`) as EvolveEventRecord[];
      expect(events.some((record) => record.event?.type === "search_started"), "the event log records the search start").toBe(true);
      expect(events.some((record) => record.event?.type === "search_finished"), "the event log records the search finish").toBe(true);
      expect(events.some((record) => record.event?.type === "expanded"), "the event log records at least one candidate").toBe(true);
      const expanded = events.filter((record) => record.event?.type === "expanded" && typeof record.event?.codeHash === "string");
      const firstHash = String(expanded[0]!.event.codeHash);
      const candidateResponse = await api(client, `/api/evolve/runs/${encodeURIComponent(searchId)}/candidates/${encodeURIComponent(firstHash)}`);
      expect(candidateResponse.status, "the candidate source is readable through the API").toBe(200);
      const candidateSource = String(candidateResponse.body?.source ?? "");
      expect(candidateSource.trim().length, "the candidate source is not empty").toBeGreaterThan(0);
      const diskCandidate = join(client.dataDir, "evolve-candidates", searchId, `${firstHash.replace(/^sha256:/u, "")}.py`);
      expect(existsSync(diskCandidate), "the candidate source exists on disk").toBe(true);
      const diskBytes = readFileSync(diskCandidate);
      expect(createHash("sha256").update(diskBytes).digest("hex")).toBe(firstHash.replace(/^sha256:/u, ""));
      expect(diskBytes.toString("utf8")).toBe(candidateSource);

      // API run, disk run.json and the event log agree.
      const runJsonPath = join(client.dataDir, "evolution", "runs", searchId, "run.json");
      expect(existsSync(runJsonPath), "run.json exists on disk").toBe(true);
      const runJson = JSON.parse(readFileSync(runJsonPath, "utf8")) as EvolveRunRecord;
      expect(runJson.id).toBe(searchId);
      expect(runJson.status).toBe(current.status);
      expect(runJson.goal.algorithm ?? runJson.algorithm).toBe("puct");
      expect(runJson.goal.statement ?? "").toContain(marker);
      const diskEvents = readFileSync(join(client.dataDir, "evolution", "runs", searchId, "events.ndjson"), "utf8")
        .split(/\r?\n/u).filter((line) => line.trim() !== "");
      expect(diskEvents.length, "events.ndjson holds the records the API replays").toBeGreaterThanOrEqual(events.length);
      expect(JSON.parse(diskEvents.at(-1)!)?.sequence).toBe(events.at(-1)!.sequence);

      // The panel and the transcript agree with the API after the terminal state.
      const nodeIndexes = new Set<number>();
      for (const record of events) {
        const event = record.event;
        if ((event?.type === "seeded" || event?.type === "expanded") && typeof event.nodeIndex === "number") nodeIndexes.add(event.nodeIndex);
      }
      await expect(win.locator(".evolve-node-row")).toHaveCount(nodeIndexes.size, { timeout: 30_000 });
      await expect(win.locator(".evolve-overview-value").nth(3)).toHaveText("puct");
      await expect(win.locator(".evolve-task-stop")).toHaveCount(0);
      const statusLabel = current.status === "stopped" ? "已停止" : current.status === "budget_exhausted" ? "预算用尽" : "已完成";
      await expect(win.locator(".evolve-run-card .evolve-run-state").first()).toContainText(statusLabel);
      const checkpoints = await win.locator(".evolve-checkpoint").count();
      metrics.checkpointsVisible = checkpoints;
      metrics.run = { id: searchId, status: current.status, algorithm: "puct", statement: run.goal.statement };
      metrics.events = events.length;
      metrics.nodes = nodeIndexes.size;

      // Real model usage and the real endpoint host are recorded for the turn.
      const usage = await apiOk(client, `/api/sessions/${encodeURIComponent(sessionId)}/usage`) as {
        invocations: Array<{
          invocationKind?: string;
          model?: string;
          modelProfileId?: string;
          outcome?: string;
          promptManifestId?: string;
          runId?: string;
          totalTokens?: number | null;
          usageStatus?: string;
        }>;
      };
      const taskUsage = usage.invocations.find((entry) => entry.invocationKind === "task" && entry.modelProfileId === profileId && entry.outcome === "completed");
      expect(taskUsage, "a completed task invocation for the real model profile is recorded").toBeTruthy();
      expect(taskUsage!.model).toBe(config.model);
      expect(taskUsage!.usageStatus, "the real provider reports token usage").toBe("reported");
      expect(taskUsage!.totalTokens ?? 0, "recorded usage carries real tokens").toBeGreaterThan(0);
      const manifests = await apiOk(client, `/api/sessions/${encodeURIComponent(sessionId)}/prompt-manifests`) as PromptManifestRecord[];
      const taskManifests = manifests.filter((manifest) => manifest.modelProfileId === profileId);
      expect(taskManifests.length, "a prompt manifest records the real design request").toBeGreaterThan(0);
      expect(taskManifests.some((manifest) => manifest.endpointHost === config.endpointHost), "the manifest points at the configured endpoint host").toBe(true);
      expect(taskManifests.some((manifest) => manifest.model === config.model && manifest.status === "succeeded" && manifest.usageStatus === "reported" && (manifest.totalTokens ?? 0) > 0), "the manifest records a completed real-model request with tokens").toBe(true);
      metrics.usage = { taskInvocations: usage.invocations.filter((entry) => entry.invocationKind === "task").length };

      // No duplicate search and no duplicate run directory after settling.
      await win.waitForTimeout(2_000);
      const finalSearches = await listEvolveRuns(client, sessionId);
      expect(finalSearches, "the session keeps exactly one evolve run").toHaveLength(1);
      const runDirs = readdirSync(join(client.dataDir, "evolution", "runs"));
      expect(runDirs, "disk holds exactly one run directory for this session").toEqual([searchId]);

      const detailText = JSON.stringify(await apiOk(client, `/api/sessions/${encodeURIComponent(sessionId)}`));
      const bodyText = await win.locator("body").innerText();
      assertNoConfiguredToken(client, config.token, [
        { label: "evolve run API response", text: JSON.stringify(finalSearches) },
        { label: "event list", text: JSON.stringify(events) },
        { label: "usage response", text: JSON.stringify(usage) },
        { label: "prompt manifests", text: JSON.stringify(manifests) },
        { label: "session detail", text: detailText },
        { label: "desktop DOM", text: bodyText },
      ]);
      expect(openedPanel).toBe(true);
      metrics.finishedAt = new Date().toISOString();
      info.annotations.push({ type: "real-llm-evidence", description: JSON.stringify({ marker, runId: searchId, status: current.status }) });
    } finally {
      if (client && sessionId) {
        const runs = await listEvolveRuns(client, sessionId).catch(() => []);
        for (const run of runs) {
          if (EVOLVE_RUN_ACTIVE.has(run.status)) {
            await api(client, `/api/evolve/runs/${encodeURIComponent(run.id)}/stop`, { method: "POST" }).catch(() => undefined);
          }
        }
      }
      await closeRealClient(client, workRoot);
    }
  });

  /**
   * E2E-META
   * Purpose: Verify a live configured model's confirm checkpoint adjustment affects only the current step (the next checkpoint still waits), the next real request carries the feedback, and a stopped small search keeps inputs without duplicates or revival across reload and relaunch.
   * Steps:
   *   1. Launch the installed client in isolated dirs, register the real model from .env without a loopback stub, and require the evolve sidecar ready.
   *   2. Send `/evolve-design` with checkpoints enabled from the create dialog and wait for the live model's confirm checkpoint card.
   *   3. Click Adjust, send one unique feedback note, read the next run's prompt manifest CAS inputs to require the feedback, and assert the next checkpoint still waits with no cascade approval.
   *   4. Confirm checkpoints via the cards until the live model creates the small search, stop it after a candidate, and compare UI/API/disk candidates.
   *   5. Reload the window and relaunch the client on the same isolated dirs; require the same terminal run and candidates, no duplicate run/message/advance, and no revival.
   * Environment: Installed Windows x64 client with HyperBot stack, frozen Evolve sidecar, isolated userData/dataDir and real model endpoint from .env.
   * Type: real
   * LLM: Live OpenAI-compatible model from E2E_LLM_BASE_URL/E2E_LLM_MODEL/E2E_LLM_TOKEN emits checkpoints and calls create_evolve_run.
   * WebSearch: none.
   * PaperSources: none.
   * MCP: platform tools only if the Agent selects them.
   * OtherExternal: Configured model endpoint and local frozen Evolve sidecar.
   * Credentials: CI_ALLOW_REAL=1 and E2E_LLM_BASE_URL/E2E_LLM_MODEL/E2E_LLM_TOKEN from environment or repository .env (values never printed).
   * CostSideEffects: Billable live model calls and small candidate evaluations; isolated temporary dirs and an active run are cleaned in finally.
   */
  test("[windows-amd64] E2E-M10-RL-02 a live checkpoint adjustment reaches the next real request and a stopped search stays stable after refresh and relaunch", async ({}, info) => {
    const budget = positiveTimeout("E2E_M10_RL_TIMEOUT_MS", 2_400_000);
    test.setTimeout(budget + 420_000);
    requireInstalled(info);
    const config = requireRealConfig(info);
    const deadline = Date.now() + budget;
    const marker = `M10RL02-${randomUUID().slice(0, 8)}`;
    const feedbackId = `ADJ-${randomUUID().slice(0, 8)}`;
    const note = `请把评分标准限制为固定小样例集上误差越小越好，保留任务标识 ${marker}，反馈标识 ${feedbackId}`;
    const task = [
      `做一个小预算的程序演进实验（仅测试临时工作区，不联网、不安装依赖），任务标识 ${marker}。`,
      "任务：写一个纯 Python 标准库函数 solve(x)，在固定小样例集（例如 x=1..8，目标值按固定公式定义）上误差越小越好；评测器用纯 Python 计算。",
      "请严格按检查点流程推进：先给出检查点 1 的 evolve-checkpoint 卡片（pace: confirm）并停下等待我确认；后续检查点也用卡片逐个确认。",
      "算法使用 puct，expansions=2，workers=1，评分模式 custom_script；最后调用 create_evolve_run 启动搜索。",
      `在 create_evolve_run 的 statement 参数中原样包含任务标识 ${marker}。`,
    ].join("\n");
    const continuation = "你决定，按最小规模直接跑：使用 PUCT，expansions=2、workers=1，完成余下检查点并调用 create_evolve_run 启动搜索。";
    const startNow = `不要再反复核对评估器，直接用已有的评估器和起点立即调用 create_evolve_run 启动搜索；statement 中保留任务标识 ${marker}。`;
    const workRoot = createPackagedTestDirectory("m10-rl02-");
    const metrics: Record<string, unknown> = {
      case: "E2E-M10-RL-02",
      marker,
      feedbackId,
      modelConfigured: config.model,
      endpointHost: config.endpointHost,
      startedAt: new Date().toISOString(),
    };
    let client: PackagedClientHandle | undefined;
    let sessionId: string | undefined;
    let searchId: string | undefined;
    try {
      client = await launchIsolated(workRoot, 6);
      const profileId = await ensureRealModelShell(client, config);
      let win = client.window;
      await expect.poll(async () => (await api(client!, "/api/evolve/status")).body?.state, {
        message: "installed evolve sidecar becomes ready",
        timeout: 120_000,
      }).toBe("ready");
      const sessionTitle = `M10 RL-02 ${marker}`;
      sessionId = await createRealSession(win, client, profileId, sessionTitle);
      const messagePosts = collectMessagePosts(win, sessionId);

      const dialog = await openEvolveDialog(win);
      await submitCreateDialog(win, client, dialog, task, {
        expectCommand: "/evolve-design --algorithm puct --allow-direct",
        expectNoConfirm: false,
      });
      const first = await sendComposerPrompt(win, client, sessionId, task, messagePosts, { fill: false });
      expect(first.content).toContain("/evolve-design --algorithm puct --allow-direct");
      expect(first.content).toContain(marker);

      // Wait for the live model's first confirm checkpoint card. A turn that
      // ends before a card gets the documented card request, bounded.
      let firstCard: Awaited<ReturnType<typeof visibleConfirmCard>> = undefined;
      let cardRequests = 0;
      let currentRunId = first.runId;
      while (Date.now() < deadline) {
        const searches = await listEvolveRuns(client, sessionId);
        if (searches.length > 0 && firstCard === undefined) {
          throw new Error("The live model created a search before showing a confirm checkpoint card");
        }
        const card = await visibleConfirmCard(win);
        if (card) {
          firstCard = card;
          break;
        }
        const runs = await listSessionRuns(client, sessionId);
        const latest = runs.find((run) => run.id === currentRunId) ?? runs.at(-1);
        if (!latest) {
          await win.waitForTimeout(2_000);
          continue;
        }
        if (latest.status === "failed") {
          const error = String(latest.error ?? "");
          if (/empty terminal turn/iu.test(error) && cardRequests < 4) {
            cardRequests += 1;
            const sent = await sendComposerPrompt(win, client, sessionId, continuation, messagePosts);
            currentRunId = sent.runId;
            continue;
          }
          throw new Error(`Design run failed before a checkpoint card: ${error || "see session trajectory"}`);
        }
        if (latest.status === "cancelled" || latest.status === "interrupted") {
          throw new Error(`Design run ended before a checkpoint card: ${latest.status}`);
        }
        if (latest.status === "completed") {
          if (cardRequests >= 4) throw new Error("No confirm checkpoint card appeared after four design requests");
          cardRequests += 1;
          const request = "请先用 evolve-checkpoint 卡片写出检查点 1（pace: confirm, step: 1, total: 4）并停下等待我确认，不要直接开始搜索。";
          const sent = await sendComposerPrompt(win, client, sessionId, request, messagePosts);
          currentRunId = sent.runId;
          continue;
        }
        await win.waitForTimeout(2_500);
      }
      if (!firstCard) throw new Error("No confirm checkpoint card appeared within the M10 real-LLM budget");
      expect(firstCard.pace, "the first card waits for confirmation").toBe("confirm");
      expect(firstCard.step, "the first card is checkpoint step 1").toBe(1);
      await expect(firstCard.card).toContainText("检查点等待确认");

      // Adjust inside the card with one unique feedback note.
      const adjustButton = firstCard.card.getByRole("button", { name: "需要调整", exact: true });
      await expect(adjustButton).toBeEnabled({ timeout: 30_000 });
      await adjustButton.click();
      const noteInput = firstCard.card.locator(".evolve-checkpoint-note");
      await expect(noteInput).toBeVisible();
      await expect(win.locator("#composer-textarea")).toHaveValue("");
      await noteInput.fill(note);
      const beforeAdjustRuns = new Set((await listSessionRuns(client, sessionId)).map((run) => run.id));
      const beforeAdjustPosts = messagePosts.length;
      await firstCard.card.getByRole("button", { name: "确认，继续", exact: true }).click();
      await expect.poll(() => messagePosts.length, { timeout: 30_000 }).toBe(beforeAdjustPosts + 1);
      const adjustContent = String(JSON.parse(messagePosts[messagePosts.length - 1]!)?.content ?? "");
      expect(adjustContent, "the adjust action sends the exact prefixed note once").toBe(`我想调整这一步：${note}`);
      const feedbackRun = await waitForSingleNewRun(win, client, sessionId, beforeAdjustRuns);
      await expect.poll(async () => {
        const detail = await apiOk(client!, `/api/sessions/${encodeURIComponent(sessionId!)}`) as {
          messages: Array<{ content: string; role: string }>;
        };
        return detail.messages.filter((message) => message.role === "user" && message.content === `我想调整这一步：${note}`).length;
      }, { timeout: 30_000, message: "the unique feedback is persisted exactly once" }).toBe(1);
      const postsAfterAdjust = messagePosts.length;
      const feedbackTerminal = await waitForSessionRunTerminal(win, client, sessionId, feedbackRun.id, deadline);
      expect(feedbackTerminal.status, "the live model completes the adjusted design turn").toBe("completed");
      // Adjusting one step does not approve or advance the next one: any next
      // confirm checkpoint still waits for the reader and no cascade POST appears.
      const nextWaitingCard = await visibleConfirmCard(win);
      if (nextWaitingCard) {
        // A live model may answer an adjustment by re-issuing a revised
        // checkpoint 1 instead of moving to step 2; either way it must be a
        // numbered confirm card that still waits for the reader.
        expect(nextWaitingCard.step, "a waiting checkpoint is a numbered step").toBeGreaterThan(0);
        expect(nextWaitingCard.pace, "a waiting checkpoint asks for confirmation").toBe("confirm");
        await expect(nextWaitingCard.card).toContainText("检查点等待确认");
        await expect(nextWaitingCard.card.getByRole("button", { name: "确认，继续", exact: true })).toBeEnabled({ timeout: 30_000 });
      }
      expect(messagePosts.length, "one adjustment produces at most one advance until the next checkpoint is answered").toBe(postsAfterAdjust);

      // The next real model request carries that feedback: read the run's
      // prompt manifest and its CAS-backed input messages.
      const manifests = await apiOk(client, `/api/sessions/${encodeURIComponent(sessionId)}/prompt-manifests`) as PromptManifestRecord[];
      const feedbackManifest = manifests.find((manifest) => manifest.turnId === feedbackRun.id);
      expect(feedbackManifest, "the adjusted run has a prompt manifest").toBeTruthy();
      expect(feedbackManifest!.modelProfileId).toBe(profileId);
      expect(feedbackManifest!.model).toBe(config.model);
      expect(feedbackManifest!.endpointHost, "the adjusted request went to the configured endpoint host").toBe(config.endpointHost);
      expect(feedbackManifest!.status).toBe("succeeded");
      expect(feedbackManifest!.usageStatus, "the adjusted request reports provider usage").toBe("reported");
      expect(feedbackManifest!.totalTokens ?? 0).toBeGreaterThan(0);
      const inputTexts = feedbackManifest!.inputs.map((input) => readCasText(client!.dataDir, input.hash) ?? "");
      expect(inputTexts.length, "the prompt manifest lists its model inputs").toBeGreaterThan(0);
      expect(inputTexts.some((text) => text.includes(`我想调整这一步：${note}`)), "the next real model request inputs carry the unique feedback").toBe(true);
      expect(inputTexts.join("\n")).toContain(feedbackId);

      // Continue through the confirm checkpoints until the live model starts
      // the small search. Repeated steps are nudged instead of re-clicked.
      const handledRunIds = new Set<string>([first.runId, ...Array.from(beforeAdjustRuns)]);
      const answeredSteps = new Set<number>();
      let replies = 0;
      let searches: EvolveRunRecord[] = [];
      let latestRunId = feedbackRun.id;
      while (Date.now() < deadline) {
        const runs = await listSessionRuns(client, sessionId);
        latestRunId = runs.at(-1)?.id ?? latestRunId;
        searches = await listEvolveRuns(client, sessionId);
        if (searches.length > 0) break;
        const latest = runs.at(-1);
        if (!latest) {
          await win.waitForTimeout(2_000);
          continue;
        }
        if (latest.status === "failed") {
          const error = String(latest.error ?? "");
          if (/empty terminal turn/iu.test(error) && replies < 8) {
            replies += 1;
            const sent = await sendComposerPrompt(win, client, sessionId, continuation, messagePosts);
            handledRunIds.add(sent.runId);
            continue;
          }
          throw new Error(`Design run failed before any search: ${error || "see session trajectory"}`);
        }
        if (latest.status === "cancelled" || latest.status === "interrupted") {
          throw new Error(`Design run ended before any search: ${latest.status}`);
        }
        if (!SESSION_RUN_TERMINAL.has(latest.status)) {
          await win.waitForTimeout(2_500);
          continue;
        }
        if (handledRunIds.has(latest.id)) {
          await win.waitForTimeout(2_000);
          continue;
        }
        handledRunIds.add(latest.id);
        const card = await visibleConfirmCard(win);
        if (card && card.step > 0 && !answeredSteps.has(card.step)) {
          if (replies >= 8) throw new Error("No search started after eight design replies");
          replies += 1;
          const confirmed = await clickCheckpointConfirm(win, client, sessionId, card.card, messagePosts);
          answeredSteps.add(card.step);
          metrics.checkpointReplies = [...(Array.isArray(metrics.checkpointReplies) ? metrics.checkpointReplies : []), confirmed.content];
          continue;
        }
        if (replies >= 8) throw new Error("No search started after eight design replies");
        const prompt = replies === 0 ? continuation : startNow;
        replies += 1;
        const sent = await sendComposerPrompt(win, client, sessionId, prompt, messagePosts);
        handledRunIds.add(sent.runId);
        metrics.continuations = [...(Array.isArray(metrics.continuations) ? metrics.continuations : []), prompt];
      }
      const creatorRun = await waitForSessionRunTerminal(win, client, sessionId, latestRunId, deadline);
      expect(creatorRun.status, "the live design turn that created the search completed").toBe("completed");
      const settledSearches = await listEvolveRuns(client, sessionId);
      expect(settledSearches, "the live model must create exactly one evolve run").toHaveLength(1);
      const run = settledSearches[0]!;
      searchId = run.id;
      expect(run.goal.algorithm ?? run.algorithm, "the run keeps the PUCT algorithm from the command").toBe("puct");
      expect(run.goal.statement ?? "", "the run goal carries the task marker from the live request").toContain(marker);
      expect(run.goal.checkpointMode, "the confirm pace is recorded on the run").toBe("confirm");
      expect(run.goal.modelId).toBe(profileId);
      if (run.goal.budget?.expansions !== undefined) {
        expect(run.goal.budget.expansions).toBeGreaterThanOrEqual(1);
        expect(run.goal.budget.expansions).toBeLessThanOrEqual(4);
      }
      if (run.goal.budget?.workers !== undefined) {
        expect(run.goal.budget.workers).toBe(1);
      }

      // Open the panel, wait for one candidate, then stop the small search.
      await expect(win.locator(".evolve-runs")).toBeVisible({ timeout: 60_000 });
      await win.locator(".evolve-runs .evolve-run-open").first().click();
      await expect(win.locator("#evolve-panel-title")).toBeVisible({ timeout: 60_000 });
      let current = run;
      let events: EvolveEventRecord[] = [];
      await expect.poll(async () => {
        const now = (await listEvolveRuns(client!, sessionId!)).find((entry) => entry.id === searchId);
        if (now) current = now;
        events = await apiOk(client!, `/api/evolve/runs/${encodeURIComponent(searchId!)}/events`) as EvolveEventRecord[];
        const expanded = events.filter((record) => record.event?.type === "expanded" && typeof record.event?.codeHash === "string");
        return expanded.length > 0 || EVOLVE_RUN_TERMINAL.has(current.status);
      }, {
        timeout: Math.max(60_000, Math.min(deadline - Date.now(), 600_000)),
        intervals: [5_000, 10_000, 15_000],
        message: "the live search records a candidate or reaches a terminal status",
      }).toBe(true);
      if (EVOLVE_RUN_ACTIVE.has(current.status)) {
        const stopButton = win.locator(".evolve-task-stop");
        await expect(stopButton).toBeVisible({ timeout: 30_000 });
        await stopButton.click();
        await expect.poll(async () => {
          const now = (await listEvolveRuns(client!, sessionId!)).find((entry) => entry.id === searchId);
          if (now) current = now;
          return EVOLVE_RUN_TERMINAL.has(current.status);
        }, { timeout: 120_000, message: "the stopped live search reaches a terminal status" }).toBe(true);
      }
      expect(current.status, "the live search ends in a recorded terminal state").toMatch(/^(succeeded|budget_exhausted|stopped)$/u);
      events = await apiOk(client, `/api/evolve/runs/${encodeURIComponent(searchId)}/events`) as EvolveEventRecord[];
      const expanded = events.filter((record) => record.event?.type === "expanded" && typeof record.event?.codeHash === "string");
      expect(expanded.length, "the search keeps at least one candidate").toBeGreaterThan(0);
      const candidateHashes = [...new Set(expanded.map((record) => String(record.event.codeHash)))];
      const candidateSnapshots: Array<{ diskHash: string; hash: string; sourceLength: number }> = [];
      for (const hash of candidateHashes) {
        const response = await api(client, `/api/evolve/runs/${encodeURIComponent(searchId)}/candidates/${encodeURIComponent(hash)}`);
        expect(response.status, `candidate ${hash} is readable through the API`).toBe(200);
        const source = String(response.body?.source ?? "");
        expect(source.trim().length).toBeGreaterThan(0);
        const diskFile = join(client.dataDir, "evolve-candidates", searchId, `${hash.replace(/^sha256:/u, "")}.py`);
        expect(existsSync(diskFile), `candidate ${hash} exists on disk`).toBe(true);
        const diskBytes = readFileSync(diskFile);
        const diskHash = createHash("sha256").update(diskBytes).digest("hex");
        expect(diskHash).toBe(hash.replace(/^sha256:/u, ""));
        expect(diskBytes.toString("utf8")).toBe(source);
        candidateSnapshots.push({ diskHash, hash, sourceLength: source.length });
      }
      const nodeIndexes = new Set<number>();
      for (const record of events) {
        const event = record.event;
        if ((event?.type === "seeded" || event?.type === "expanded") && typeof event.nodeIndex === "number") nodeIndexes.add(event.nodeIndex);
      }
      await expect(win.locator(".evolve-node-row")).toHaveCount(nodeIndexes.size, { timeout: 30_000 });
      await expect(win.locator(".evolve-task-stop")).toHaveCount(0);
      await expect(win.locator(".evolve-overview-value").nth(3)).toHaveText("puct");
      const terminalLabel = current.status === "stopped" ? "已停止" : current.status === "budget_exhausted" ? "预算用尽" : "已完成";
      await expect(win.locator(".evolve-run-card .evolve-run-state").first()).toContainText(terminalLabel);
      const runJsonPath = join(client.dataDir, "evolution", "runs", searchId, "run.json");
      const runJsonBefore = JSON.parse(readFileSync(runJsonPath, "utf8")) as EvolveRunRecord;
      expect(runJsonBefore.status).toBe(current.status);
      const eventCount = events.length;
      const sessionMessages = (await apiOk(client, `/api/sessions/${encodeURIComponent(sessionId)}`) as {
        messages: Array<{ content: string; role: string }>;
      }).messages;
      const countUserMessage = (messages: Array<{ content: string; role: string }>, exact: string) =>
        messages.filter((message) => message.role === "user" && message.content === exact).length;
      expect(countUserMessage(sessionMessages, `我想调整这一步：${note}`), "the adjustment message is stored once").toBe(1);
      const confirmMessages = sessionMessages
        .filter((message) => message.role === "user" && /^确认检查点 \d+(?:\/\d+)?，继续。$/u.test(message.content))
        .map((message) => message.content);
      const confirmSnapshot = [...confirmMessages];
      expect(new Set(confirmSnapshot).size, "each checkpoint step is confirmed once").toBe(confirmSnapshot.length);
      metrics.run = { id: searchId, status: current.status, candidates: candidateHashes.length, events: eventCount, nodes: nodeIndexes.size };

      // Refresh the window: the same terminal run and candidates stay, no
      // duplicate run or revived active run appears.
      await win.reload({ waitUntil: "domcontentloaded" });
      await win.locator(".app-shell").waitFor({ state: "visible", timeout: 90_000 });
      await openSessionInWindow(win, sessionId, sessionTitle);
      const afterReloadRuns = await listEvolveRuns(client, sessionId);
      expect(afterReloadRuns, "refresh does not duplicate the evolve run").toHaveLength(1);
      expect(afterReloadRuns[0]!.id).toBe(searchId);
      expect(afterReloadRuns[0]!.status, "refresh does not revive the stopped search").toBe(current.status);
      await expect(win.locator(".evolve-run-card .evolve-run-state").first()).toContainText(terminalLabel, { timeout: 30_000 });
      await win.locator(".evolve-runs .evolve-run-open").first().click();
      await expect(win.locator("#evolve-panel-title")).toBeVisible({ timeout: 60_000 });
      await expect(win.locator(".evolve-node-row")).toHaveCount(nodeIndexes.size, { timeout: 30_000 });
      await expect(win.locator(".evolve-task-stop")).toHaveCount(0);
      const eventsAfterReload = await apiOk(client, `/api/evolve/runs/${encodeURIComponent(searchId)}/events`) as EvolveEventRecord[];
      expect(eventsAfterReload.length, "refresh does not append duplicate events").toBe(eventCount);
      const detailAfterReload = (await apiOk(client, `/api/sessions/${encodeURIComponent(sessionId)}`) as {
        messages: Array<{ content: string; role: string }>;
      }).messages;
      expect(countUserMessage(detailAfterReload, `我想调整这一步：${note}`), "refresh does not resend the adjustment").toBe(1);
      expect(detailAfterReload.filter((message) => message.role === "user" && /^确认检查点 \d+(?:\/\d+)?，继续。$/u.test(message.content)).map((message) => message.content), "refresh does not resend confirmations").toEqual(confirmSnapshot);

      // Close and relaunch the installed client on the same isolated dirs: the
      // terminal status, candidate bytes and non-duplication survive a restart.
      await client.close();
      client = undefined;
      client = await launchIsolated(workRoot, 6);
      win = client.window;
      const relaunchProfileId = await ensureRealModelShell(client, config);
      expect(relaunchProfileId).toBe(profileId);
      await openSessionInWindow(win, sessionId, sessionTitle);
      const afterRelaunchRuns = await listEvolveRuns(client, sessionId);
      expect(afterRelaunchRuns, "relaunch does not duplicate the evolve run").toHaveLength(1);
      expect(afterRelaunchRuns[0]!.id).toBe(searchId);
      expect(afterRelaunchRuns[0]!.status, "relaunch does not revive the terminal search").toBe(current.status);
      await expect(win.locator(".evolve-run-card .evolve-run-state").first()).toContainText(terminalLabel, { timeout: 30_000 });
      await win.locator(".evolve-runs .evolve-run-open").first().click();
      await expect(win.locator("#evolve-panel-title")).toBeVisible({ timeout: 60_000 });
      await expect(win.locator(".evolve-node-row")).toHaveCount(nodeIndexes.size, { timeout: 30_000 });
      await expect(win.locator(".evolve-task-stop")).toHaveCount(0);
      await expect(win.locator(".evolve-overview-value").nth(3)).toHaveText("puct");
      const eventsAfterRelaunch = await apiOk(client, `/api/evolve/runs/${encodeURIComponent(searchId)}/events`) as EvolveEventRecord[];
      expect(eventsAfterRelaunch.length, "relaunch does not replay duplicate events").toBe(eventCount);
      const runJsonAfter = JSON.parse(readFileSync(runJsonPath, "utf8")) as EvolveRunRecord;
      expect(runJsonAfter.status).toBe(current.status);
      for (const snapshot of candidateSnapshots) {
        const response = await api(client, `/api/evolve/runs/${encodeURIComponent(searchId)}/candidates/${encodeURIComponent(snapshot.hash)}`);
        expect(response.status).toBe(200);
        expect(String(response.body?.source ?? "").length).toBe(snapshot.sourceLength);
        const diskFile = join(client.dataDir, "evolve-candidates", searchId, `${snapshot.hash.replace(/^sha256:/u, "")}.py`);
        const diskBytes = readFileSync(diskFile);
        expect(createHash("sha256").update(diskBytes).digest("hex")).toBe(snapshot.diskHash);
      }
      const detailAfterRelaunch = (await apiOk(client, `/api/sessions/${encodeURIComponent(sessionId)}`) as {
        messages: Array<{ content: string; role: string }>;
      }).messages;
      expect(countUserMessage(detailAfterRelaunch, `我想调整这一步：${note}`), "relaunch does not resend the adjustment").toBe(1);
      expect(detailAfterRelaunch.filter((message) => message.role === "user" && /^确认检查点 \d+(?:\/\d+)?，继续。$/u.test(message.content)).map((message) => message.content), "relaunch does not resend confirmations").toEqual(confirmSnapshot);

      const finalManifests = await apiOk(client, `/api/sessions/${encodeURIComponent(sessionId)}/prompt-manifests`) as PromptManifestRecord[];
      const finalUsage = await apiOk(client, `/api/sessions/${encodeURIComponent(sessionId)}/usage`) as {
        invocations: Array<{ invocationKind?: string; modelProfileId?: string; outcome?: string; totalTokens?: number | null; usageStatus?: string }>;
      };
      const taskUsage = finalUsage.invocations.filter((entry) => entry.invocationKind === "task" && entry.modelProfileId === profileId && entry.outcome === "completed");
      expect(taskUsage.length, "completed real-model task usage is retained").toBeGreaterThan(0);
      expect(taskUsage.some((entry) => entry.usageStatus === "reported" && (entry.totalTokens ?? 0) > 0), "real provider tokens are recorded").toBe(true);
      const detailText = JSON.stringify(await apiOk(client, `/api/sessions/${encodeURIComponent(sessionId)}`));
      const bodyText = await win.locator("body").innerText();
      assertNoConfiguredToken(client, config.token, [
        { label: "evolve run API response", text: JSON.stringify(afterRelaunchRuns) },
        { label: "event list", text: JSON.stringify(eventsAfterRelaunch) },
        { label: "usage response", text: JSON.stringify(finalUsage) },
        { label: "prompt manifests", text: JSON.stringify(finalManifests) },
        { label: "session detail", text: detailText },
        { label: "desktop DOM", text: bodyText },
      ]);
      metrics.finishedAt = new Date().toISOString();
      info.annotations.push({ type: "real-llm-evidence", description: JSON.stringify({ marker, feedbackId, runId: searchId, status: current.status }) });
    } finally {
      if (client && sessionId) {
        const runs = await listEvolveRuns(client, sessionId).catch(() => []);
        for (const run of runs) {
          if (EVOLVE_RUN_ACTIVE.has(run.status)) {
            await api(client, `/api/evolve/runs/${encodeURIComponent(run.id)}/stop`, { method: "POST" }).catch(() => undefined);
          }
        }
      }
      await closeRealClient(client, workRoot);
    }
  });
});
