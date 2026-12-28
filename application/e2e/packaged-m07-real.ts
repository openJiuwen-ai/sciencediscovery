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
 * Helpers for the M07 real-model installed-client journeys
 * (`E2E-M07-RL-01`, `E2E-M07-RL-02`).
 *
 * These journeys run against the Windows installed client, its embedded
 * HyperBot backend and real Runner with the operator's configured model. A
 * missing credential, runner or bundled memory-graph capability skips with a
 * BLOCKED annotation before the first external action; none of these helpers
 * masks a real-model failure as a mock pass.
 */
import type { Page, Response, TestInfo } from "@playwright/test";
import { expect } from "@playwright/test";
import type { ModelProfile, SessionRun } from "../../packages/schema/src/index.ts";

import {
  cancelPendingExecutionBlocks,
  collectRunTimeoutDiagnosticsMessage,
  formatPendingExecutionBlockFailure,
  PACKAGED_L5_CLIENT_STARTUP_TIMEOUT_MS,
  PACKAGED_L5_J5_RUN_WAIT_MS,
  type RunTimeoutOutput,
} from "./packaged-l5-timeouts.ts";
import {
  launchPackagedClient,
  loadRealLlmEnvFromDotEnv,
  skipBlocked,
  type PackagedClientHandle,
} from "./support.ts";

export const M07_REAL_RUN_WAIT_MS = PACKAGED_L5_J5_RUN_WAIT_MS;
export const M07_REAL_TEST_TIMEOUT_MS = 1_800_000;
export const M07_REAL_WINDOW_SIZE = { width: 1_440, height: 960 } as const;

export interface M07RunTerminal {
  sessionId: string;
  runId: string;
  sessionUrl: URL;
  status: string;
}

export interface M07TrajectoryEntry {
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
  timestamp?: string | null;
  turn?: number;
  usage?: { input?: number; output?: number; reasoning?: number };
}

export interface M07TrajectoryIndex {
  agents: Array<{ id: string; label: string }>;
  entries: M07TrajectoryEntry[];
  historicalEntries?: M07TrajectoryEntry[];
  sessionId: string;
  untimedEntries?: M07TrajectoryEntry[];
  warnings?: string[];
}

export interface M07TrajectoryDetail {
  context?: { input?: unknown };
  entry: M07TrajectoryEntry;
  value: Record<string, unknown>;
}

export interface M07MemorySettings {
  backend?: string;
  enabled: boolean;
  memoryGraphStatus?: string;
}

export async function m07ApiJson<T>(
  client: PackagedClientHandle,
  headers: Record<string, string>,
  path: string,
  init: { body?: unknown; method?: string } = {},
): Promise<T> {
  const method = init.method ?? (init.body === undefined ? "GET" : "POST");
  const response = await fetch(`${client.apiOrigin}${path}`, {
    method,
    headers,
    ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
  });
  expect(response.ok, `${method} ${path}: HTTP ${response.status}`).toBe(true);
  return await response.json() as T;
}

export async function m07ApiText(
  client: PackagedClientHandle,
  headers: Record<string, string>,
  path: string,
): Promise<string> {
  const response = await fetch(`${client.apiOrigin}${path}`, { headers });
  expect(response.ok, `GET ${path}: HTTP ${response.status}`).toBe(true);
  return await response.text();
}

export function m07SessionJsonUrl(sessionUrl: URL, suffix: string): string {
  return `${sessionUrl.href}${suffix}`;
}

/** Re-read the profile the first-run UI created and prove it points at `.env`'s endpoint, not a stub. */
export async function assertM07RealModelProfile(
  client: PackagedClientHandle,
  headers: Record<string, string>,
  modelProfileId: string,
): Promise<ModelProfile> {
  loadRealLlmEnvFromDotEnv();
  const profiles = await m07ApiJson<ModelProfile[]>(client, headers, "/api/models");
  const profile = profiles.find((candidate) => candidate.id === modelProfileId);
  expect(profile, `Configured model profile ${modelProfileId} must exist`).toBeDefined();
  const expectedModel = (process.env.E2E_LLM_MODEL ?? "").trim();
  const expectedBaseUrl = (process.env.E2E_LLM_BASE_URL ?? "").trim().replace(/\/+$/u, "");
  expect(expectedModel, "E2E_LLM_MODEL is required for the real-model journey").not.toBe("");
  expect(expectedBaseUrl, "E2E_LLM_BASE_URL is required for the real-model journey").not.toBe("");
  expect(profile!.model).toBe(expectedModel);
  expect(profile!.baseUrl.replace(/\/+$/u, "")).toBe(expectedBaseUrl);
  return profile!;
}

/** Wait for the bundled memory-graph sidecar; enable the local backend when the settings allow it. */
export async function ensureM07MemoryGraphReady(
  client: PackagedClientHandle,
  headers: Record<string, string>,
  info: TestInfo,
): Promise<M07MemorySettings> {
  const read = async (): Promise<M07MemorySettings> => {
    const response = await fetch(`${client.apiOrigin}/api/memory/settings`, { headers });
    expect(response.ok, `GET /api/memory/settings: HTTP ${response.status}`).toBe(true);
    return await response.json() as M07MemorySettings;
  };
  const deadline = Date.now() + 150_000;
  let last = "no answer";
  let enabledHere = false;
  while (Date.now() < deadline) {
    try {
      let settings = await read();
      last = `status=${settings.memoryGraphStatus ?? "unknown"}, enabled=${String(settings.enabled)}, backend=${settings.backend ?? "unknown"}`;
      if (settings.memoryGraphStatus === "healthy") {
        if (settings.enabled && (settings.backend === undefined || settings.backend === "local")) return settings;
        if (!enabledHere) {
          enabledHere = true;
          const response = await fetch(`${client.apiOrigin}/api/memory/settings`, {
            method: "PUT",
            headers,
            body: JSON.stringify({ backend: "local", enabled: true }),
          });
          if (!response.ok) last += `, enable HTTP ${response.status}`;
        }
      }
    } catch (error) {
      last = error instanceof Error ? error.message : String(error);
    }
    await new Promise((resolveWait) => setTimeout(resolveWait, 2_000));
  }
  skipBlocked(info, `installed client's bundled memory-graph sidecar is not healthy/enabled (last=${last})`);
}

/** Wait on the persisted Run; a non-completed terminal state is reported with the server's error text. */
export async function waitForM07SubmittedRunCompleted(
  win: Page,
  messageResponse: Response,
  client: PackagedClientHandle,
  headers: Record<string, string>,
  modelProfileId: string,
  timeoutMs: number,
  info: RunTimeoutOutput,
  excludeRunIds: ReadonlySet<string> = new Set(),
): Promise<M07RunTerminal> {
  const sessionUrl = new URL(messageResponse.url().replace(/\/messages$/u, ""));
  const sessionId = decodeURIComponent(sessionUrl.pathname.split("/").at(-1)!);
  const deadline = Date.now() + timeoutMs;
  let lastState = "waiting for session/run";
  let lastRunId: string | undefined;
  while (Date.now() < deadline) {
    // Full access normally avoids permission cards; answer any governed card so
    // a real run cannot stall on an unrelated approval.
    const allowSimilar = win.getByRole("button", { name: /允许同类操作|仅允许一次/u }).first();
    if (await allowSimilar.isVisible({ timeout: 200 }).catch(() => false)) {
      await allowSimilar.click().catch(() => undefined);
    }

    const pendingBlocks = await cancelPendingExecutionBlocks({ sessionUrl: sessionUrl.href, headers });
    if (pendingBlocks) throw new Error(formatPendingExecutionBlockFailure(pendingBlocks));

    const runsRes = await fetch(`${sessionUrl.href}/runs`, { headers });
    if (runsRes.ok) {
      const runs = await runsRes.json() as SessionRun[];
      const run = runs.find((candidate) => !candidate.automaticWake && !candidate.notificationDelivery && !excludeRunIds.has(candidate.id));
      if (run) {
        expect(run.settingsSnapshot, "The real Run must use the configured model profile").toMatchObject({ modelId: modelProfileId });
        lastRunId = run.id;
        lastState = `${run.status}${run.error ? `: ${run.error}` : ""}`;
        if (["completed", "failed", "cancelled", "interrupted"].includes(run.status)) {
          return { sessionId, runId: run.id, sessionUrl, status: run.status };
        }
      }
    }
    await new Promise((resolveWait) => setTimeout(resolveWait, 2_000));
  }
  const pendingAtTimeout = await cancelPendingExecutionBlocks({ sessionUrl: sessionUrl.href, headers });
  const timeoutMessage = await collectRunTimeoutDiagnosticsMessage({
    headers,
    lastRunId,
    lastState,
    ...(pendingAtTimeout ? { pendingBlock: pendingAtTimeout.blocks[0] } : {}),
    output: info,
    screenshot: async (path) => { await win.screenshot({ path }); },
    sessionUrl: sessionUrl.href,
    timeoutMs,
  });
  if (pendingAtTimeout) {
    throw new Error(`${formatPendingExecutionBlockFailure(pendingAtTimeout)}; ${timeoutMessage}`);
  }
  throw new Error(timeoutMessage);
}

export async function m07Runs(
  client: PackagedClientHandle,
  headers: Record<string, string>,
  sessionId: string,
): Promise<SessionRun[]> {
  return await m07ApiJson<SessionRun[]>(client, headers, `/api/sessions/${encodeURIComponent(sessionId)}/runs`);
}

export async function m07TrajectoryIndex(
  client: PackagedClientHandle,
  headers: Record<string, string>,
  sessionId: string,
): Promise<M07TrajectoryIndex> {
  return await m07ApiJson<M07TrajectoryIndex>(
    client,
    headers,
    `/api/sessions/${encodeURIComponent(sessionId)}/trajectory`,
  );
}

export async function m07TrajectoryDetail(
  client: PackagedClientHandle,
  headers: Record<string, string>,
  sessionId: string,
  entryId: string,
): Promise<M07TrajectoryDetail> {
  return await m07ApiJson<M07TrajectoryDetail>(
    client,
    headers,
    `/api/sessions/${encodeURIComponent(sessionId)}/trajectory/detail?id=${encodeURIComponent(entryId)}`,
  );
}

/** Every indexed entry, including the untimed records the export carries after timed rows. */
export function m07AllTrajectoryEntries(index: M07TrajectoryIndex): M07TrajectoryEntry[] {
  return [...index.entries, ...(index.untimedEntries ?? index.historicalEntries ?? [])];
}

/** Close the installed client and relaunch it on the same owned userData/dataDir. */
export async function m07RelaunchClient(
  client: PackagedClientHandle,
  info: TestInfo,
): Promise<PackagedClientHandle> {
  const userDataDir = client.userDataDir;
  const dataDir = client.dataDir;
  await client.close();
  return await launchPackagedClient({
    skipWizard: true,
    windowsL5: info,
    userDataDir,
    dataDir,
    startupTimeoutMs: PACKAGED_L5_CLIENT_STARTUP_TIMEOUT_MS,
    windowSize: { ...M07_REAL_WINDOW_SIZE },
  });
}

/** Open the locale-adjusted window of a relaunched client and select the titled Session. */
export async function openM07SessionAfterRestart(
  client: PackagedClientHandle,
  title: string,
): Promise<Page> {
  const win = client.window;
  await win.waitForURL((url) => url.origin === client.apiOrigin, { timeout: 120_000 });
  await win.evaluate(() => {
    localStorage.setItem("sciencediscovery-desktop:locale", "zh-CN");
    localStorage.setItem("sciencediscovery-desktop:guide", "1");
  });
  await win.reload({ waitUntil: "domcontentloaded" });
  await expect(win.locator(".app-shell")).toBeVisible({ timeout: 60_000 });
  const row = win.locator(".side-session-name", { hasText: title }).first();
  await expect(row).toBeVisible({ timeout: 60_000 });
  await row.click();
  await expect(win.locator(".task-head-title")).toHaveText(title);
  return win;
}

/** Open the Session's trajectory view and wait for its ledger board. */
export async function openM07TrajectoryView(win: Page): Promise<void> {
  const toggle = win.locator(".view-toggle").getByRole("button", { name: "轨迹" });
  await expect(toggle).toBeVisible({ timeout: 30_000 });
  await toggle.click();
  await expect(win.locator(".trajectory")).toBeVisible({ timeout: 30_000 });
}

/** Export a Session's trajectory through the stubbed native save dialog. */
export async function exportM07TrajectoryFrom(win: Page, title: string): Promise<void> {
  const row = win.locator(".side-row.side-sub").filter({ hasText: title }).first();
  await expect(row).toBeVisible({ timeout: 30_000 });
  await row.hover();
  await row.getByRole("button", { name: "会话菜单", exact: true }).click();
  await win.getByRole("menuitem", { name: "导出", exact: true }).hover();
  await win.getByRole("menuitem", { name: "导出轨迹" }).click();
}

export function parseM07TrajectoryNdjson(body: Buffer | string): {
  entries: Record<string, unknown>[];
  footer: Record<string, unknown>;
  header: Record<string, unknown>;
} {
  const text = typeof body === "string" ? body : body.toString("utf8");
  const lines = text.trimEnd().split("\n").map((line) => JSON.parse(line) as Record<string, unknown>);
  return { entries: lines.slice(1, -1), footer: lines.at(-1)!, header: lines[0]! };
}

/** Assert a page/API/export text never carries one of the operator's credentials. */
export function assertNoCredentialLeak(texts: readonly string[], secrets: readonly string[]): void {
  for (const secret of secrets.map((value) => value.trim()).filter((value) => value.length > 0)) {
    for (const text of texts) {
      expect(text.includes(secret), "test output must not contain a configured credential").toBe(false);
    }
  }
}

export async function cancelM07RunIfActive(
  client: PackagedClientHandle,
  headers: Record<string, string>,
  sessionId: string,
  runId: string,
): Promise<void> {
  try {
    const runs = await m07Runs(client, headers, sessionId);
    const run = runs.find((candidate) => candidate.id === runId);
    if (!run || ["completed", "failed", "cancelled", "interrupted"].includes(run.status)) return;
    await fetch(`${client.apiOrigin}/api/sessions/${encodeURIComponent(sessionId)}/runs/${encodeURIComponent(runId)}/cancel`, {
      method: "POST",
      headers,
    }).catch(() => undefined);
  } catch {
    // Cleanup is best-effort; the primary test failure wins.
  }
}
