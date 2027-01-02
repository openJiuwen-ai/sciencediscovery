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
 * Wait bounds and timeout diagnostics for the packaged Windows L5 real-model suite.
 *
 * Deliberately dependency-free so the bounds, event turn parsing and diagnostic
 * formatting can be tested under node:test without Playwright or Electron.
 */

import { STARTER_BOOTSTRAP_WORST_CASE_WINDOW_MS } from "../../packages/schema/src/starter-bootstrap-timing.ts";

/** Client startup allowance used by prepareElectronRealSession before the J5 readiness gate. */
export const PACKAGED_L5_CLIENT_STARTUP_TIMEOUT_MS = 240_000;
/** Live-model J5 run wait bound, matching the sibling idea-tree L5 case. */
export const PACKAGED_L5_J5_RUN_WAIT_MS = 600_000;
/** Margin covering J5 timeout diagnostics and setup/artifact overhead. */
export const PACKAGED_L5_J5_TIMEOUT_MARGIN_MS = 60_000;
/** J5 waits past the full 3-attempt Runner bootstrap window and its backoff, with margin, matching Linux J5. */
export const PACKAGED_L5_J5_READINESS_TIMEOUT_MS = Math.max(
  600_000,
  STARTER_BOOTSTRAP_WORST_CASE_WINDOW_MS + 30_000,
);
/** J5's Playwright timeout covers client startup, readiness, the run wait and diagnostics. */
export const PACKAGED_L5_J5_TEST_TIMEOUT_MS =
  PACKAGED_L5_CLIENT_STARTUP_TIMEOUT_MS
  + PACKAGED_L5_J5_READINESS_TIMEOUT_MS
  + PACKAGED_L5_J5_RUN_WAIT_MS
  + PACKAGED_L5_J5_TIMEOUT_MARGIN_MS;
/** Screenshot captured in the test output directory when the run wait expires. */
export const PACKAGED_L5_TIMEOUT_SCREENSHOT = "packaged-l5-run-timeout.png";
/** Bound for the best-effort timeout diagnostics run-events request and body read. */
export const PACKAGED_L5_EVENT_DIAGNOSTICS_TIMEOUT_MS = 5_000;
/** Poll interval for the J5 Runner/Shell readiness gate, matching the Linux 5 s cadence. */
export const PACKAGED_L5_READINESS_POLL_INTERVAL_MS = 5_000;
/** Bound for one Runner/Shell readiness request and body read. */
export const PACKAGED_L5_READINESS_REQUEST_TIMEOUT_MS = 10_000;
/** Bound for polling and cancelling pending execution blocks in the J5 wait loop. */
export const PACKAGED_L5_PENDING_BLOCK_REQUEST_TIMEOUT_MS = 5_000;
/** Overall readiness budget for the authenticated model catalog poll. */
export const PACKAGED_L5_MODEL_CATALOG_READY_TIMEOUT_MS = 15_000;
/** Bound for one authenticated model catalog readiness request before it is retried. */
export const PACKAGED_L5_MODEL_CATALOG_REQUEST_TIMEOUT_MS = 3_000;
/** Delay between model catalog readiness attempts after a timeout or non-200 status. */
export const PACKAGED_L5_MODEL_CATALOG_POLL_INTERVAL_MS = 250;
/** Readiness failure message shared by the Windows L5 model catalog checks. */
export const PACKAGED_L5_MODEL_CATALOG_READY_MESSAGE = "The authenticated model catalog must be ready";
/** Maximum diagnostic text carried into readiness and timeout failures. */
export const PACKAGED_L5_DIAGNOSTIC_LIMIT = 500;

export interface RunTimeoutOutput {
  outputPath(name: string): string;
}

export interface PendingExecutionBlock {
  id: string;
  sessionId?: string;
  executionId?: string;
  runnerId?: string;
  reason?: string;
  operationId?: string;
  agentId?: string;
  toolCallId?: string;
  summary?: string;
}

export interface PendingExecutionBlockCancelResult {
  blockId: string;
  ok: boolean;
  status?: number;
  error?: string;
}

export interface PendingExecutionBlocksReport {
  blocks: PendingExecutionBlock[];
  cancellations: PendingExecutionBlockCancelResult[];
}

export interface RunnerShellReadinessResult {
  runnerId: string;
  connected: boolean;
  shellReady: boolean;
  capabilityReason?: string;
  capabilityDetail?: string;
  shellReason?: string;
  setupState: string;
  setupMessage?: string;
  setupError?: string;
  setupRetry?: string;
}

export interface RunTimeoutDiagnostics {
  lastState: string;
  lastRunId?: string;
  turnCount: number | null;
  pendingBlock?: PendingExecutionBlock;
  screenshotPath?: string;
  screenshotError?: string;
}

interface TurnCarrier {
  evidence?: unknown;
  turn?: unknown;
}

function considerTurn(current: number | null, value: unknown): number | null {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) return current;
  const turn = Math.trunc(value);
  return current === null || turn > current ? turn : current;
}

/** Maximum numeric turn found on run events or their evidence records. */
export function maxRunEventTurn(events: unknown): number | null {
  if (!Array.isArray(events)) return null;
  let max: number | null = null;
  for (const item of events) {
    if (!item || typeof item !== "object") continue;
    const record = item as TurnCarrier & { event?: unknown };
    max = considerTurn(max, record.turn);
    if (record.evidence && typeof record.evidence === "object") {
      max = considerTurn(max, (record.evidence as TurnCarrier).turn);
    }
    if (!record.event || typeof record.event !== "object") continue;
    const event = record.event as TurnCarrier;
    max = considerTurn(max, event.turn);
    if (event.evidence && typeof event.evidence === "object") {
      max = considerTurn(max, (event.evidence as TurnCarrier).turn);
    }
  }
  return max;
}

function abortable<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) {
    void promise.catch(() => undefined);
    return Promise.reject(signal.reason ?? new Error("diagnostics request aborted"));
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason ?? new Error("diagnostics request aborted"));
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (error) => {
        signal.removeEventListener("abort", onAbort);
        reject(error);
      },
    );
  });
}

async function withAbortTimeout<T>(
  timeoutMs: number,
  timeoutMessage: string,
  operation: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  const controller = new AbortController();
  const timeoutError = new Error(timeoutMessage);
  const timer = setTimeout(() => controller.abort(timeoutError), timeoutMs);
  try {
    return await abortable(operation(controller.signal), controller.signal);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Best-effort turn count for a submitted run. Returns null when no run is
 * known yet, the events request/body read exceeds its bound, or the response
 * cannot be read/parsed.
 */
export async function fetchRunEventTurnCount(
  sessionUrl: string,
  headers: Record<string, string>,
  runId: string | undefined,
  fetchImpl: typeof fetch = globalThis.fetch,
  timeoutMs: number = PACKAGED_L5_EVENT_DIAGNOSTICS_TIMEOUT_MS,
): Promise<number | null> {
  if (!runId || typeof fetchImpl !== "function") return null;
  try {
    const eventsUrl = `${sessionUrl.replace(/\/+$/u, "")}/runs/${encodeURIComponent(runId)}/events`;
    const events = await withAbortTimeout(
      timeoutMs,
      `Timed out after ${timeoutMs}ms reading run events for timeout diagnostics`,
      async (signal) => {
        const response = await fetchImpl(eventsUrl, { headers, signal });
        if (!response.ok) return null;
        return await response.json() as unknown;
      },
    );
    return events === null ? null : maxRunEventTurn(events);
  } catch {
    return null;
  }
}

function boundedText(value: string): string {
  const normalized = value.replace(/\s+/gu, " ").trim();
  return normalized.length <= PACKAGED_L5_DIAGNOSTIC_LIMIT
    ? normalized
    : `${normalized.slice(0, PACKAGED_L5_DIAGNOSTIC_LIMIT - 1)}…`;
}

function readString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value : undefined;
}

function readSetupSnapshot(setup: unknown): {
  setupState: string;
  setupMessage?: string;
  setupError?: string;
  setupRetry?: string;
} {
  if (!setup || typeof setup !== "object") return { setupState: "unknown" };
  const record = setup as Record<string, unknown>;
  const setupState = readString(record.state) ?? "unknown";
  const setupMessage = readString(record.message);
  const setupError = readString(record.error) ?? readString(record.lastError);
  let setupRetry: string | undefined;
  const components = record.components;
  if (components && typeof components === "object") {
    for (const name of ["conda", "micromamba"] as const) {
      const component = (components as Record<string, unknown>)[name];
      if (!component || typeof component !== "object") continue;
      const retry = (component as Record<string, unknown>).retry;
      if (!retry || typeof retry !== "object") continue;
      const retryRecord = retry as Record<string, unknown>;
      const attempt = typeof retryRecord.attempt === "number" ? retryRecord.attempt : undefined;
      const maxAttempts = typeof retryRecord.maxAttempts === "number" ? retryRecord.maxAttempts : undefined;
      if (attempt === undefined && maxAttempts === undefined) continue;
      const lastError = readString(retryRecord.lastError);
      setupRetry = `attempt ${attempt ?? "?"}/${maxAttempts ?? "?"} failed${lastError ? `: ${boundedText(lastError)}` : ""}`;
      break;
    }
  }
  return {
    setupState,
    ...(setupMessage ? { setupMessage } : {}),
    ...(setupError ? { setupError } : {}),
    ...(setupRetry ? { setupRetry } : {}),
  };
}

/**
 * Evaluate whether the Runner reports its managed Shell route ready, preserving
 * capability and environment-setup diagnostics for failure messages.
 */
export function readRunnerShellReadiness(
  probe: unknown,
  setup: unknown,
  runnerId = "local",
): RunnerShellReadinessResult {
  const setupSnapshot = readSetupSnapshot(setup);
  if (!probe || typeof probe !== "object") {
    return {
      runnerId,
      connected: false,
      shellReady: false,
      capabilityReason: "Runner capability probe returned no response",
      ...setupSnapshot,
    };
  }
  const record = probe as Record<string, unknown>;
  const connected = record.connected === true;
  const capability = record.capability && typeof record.capability === "object"
    ? record.capability as Record<string, unknown>
    : undefined;
  const topReason = readString(record.reason);
  const capabilityReason = (capability && readString(capability.reason)) ?? topReason;
  const capabilityDetail = capability ? readString(capability.detail) : undefined;
  const shell = capability?.shell && typeof capability.shell === "object"
    ? capability.shell as Record<string, unknown>
    : undefined;
  const shellAvailable = shell?.available === true;
  const readyFor = capability?.readyFor && typeof capability.readyFor === "object"
    ? capability.readyFor as Record<string, unknown>
    : undefined;
  const shellRouteReady = typeof readyFor?.shell === "boolean" ? readyFor.shell : shellAvailable;
  const shellReason = readString(shell?.unavailableReason) ?? capabilityDetail;
  return {
    runnerId,
    connected,
    shellReady: connected && Boolean(capability) && shellAvailable && shellRouteReady,
    ...(capabilityReason ? { capabilityReason } : {}),
    ...(capabilityDetail ? { capabilityDetail } : {}),
    ...(shellReason ? { shellReason } : {}),
    ...setupSnapshot,
  };
}

export function formatRunnerShellReadinessDiagnostics(result: RunnerShellReadinessResult): string {
  const details = [
    `runner: ${result.runnerId}`,
    `connected: ${result.connected}`,
    `shell ready: ${result.shellReady}`,
    `setup state: ${result.setupState}`,
  ];
  if (result.capabilityReason) details.push(`capability reason: ${boundedText(result.capabilityReason)}`);
  if (result.capabilityDetail) details.push(`capability detail: ${boundedText(result.capabilityDetail)}`);
  if (result.shellReason) details.push(`shell reason: ${boundedText(result.shellReason)}`);
  if (result.setupMessage) details.push(`setup message: ${boundedText(result.setupMessage)}`);
  if (result.setupError) details.push(`setup error: ${boundedText(result.setupError)}`);
  if (result.setupRetry) details.push(`setup retry: ${result.setupRetry}`);
  return details.join(", ");
}

export interface WaitForRunnerShellReadinessOptions {
  apiOrigin: string;
  headers: Record<string, string>;
  runnerId?: string;
  timeoutMs?: number;
  pollIntervalMs?: number;
  requestTimeoutMs?: number;
  fetchImpl?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
}

async function requestJsonWithin(
  fetchImpl: typeof fetch,
  url: string,
  init: RequestInit,
  timeoutMs: number,
  label: string,
): Promise<{ ok: true; value: unknown } | { ok: false; error: string }> {
  try {
    const value = await withAbortTimeout(
      timeoutMs,
      `Timed out after ${timeoutMs}ms ${label}`,
      async (signal) => {
        const response = await fetchImpl(url, { ...init, signal });
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        return await response.json() as unknown;
      },
    );
    return { ok: true, value };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
}

/**
 * Wait in a bounded way for the managed Runner/Shell to report ready before a
 * live L5 run is submitted. Mirrors the Linux J5 readiness gate cadence and
 * fails with capability/setup diagnostics instead of dispatching while the
 * managed Shell is unavailable.
 */
export async function waitForRunnerShellReadiness(
  options: WaitForRunnerShellReadinessOptions,
): Promise<RunnerShellReadinessResult> {
  const runnerId = options.runnerId ?? "local";
  const timeoutMs = options.timeoutMs ?? PACKAGED_L5_J5_READINESS_TIMEOUT_MS;
  const pollIntervalMs = options.pollIntervalMs ?? PACKAGED_L5_READINESS_POLL_INTERVAL_MS;
  const requestTimeoutMs = options.requestTimeoutMs ?? PACKAGED_L5_READINESS_REQUEST_TIMEOUT_MS;
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms)));
  const now = options.now ?? Date.now;
  const base = options.apiOrigin.replace(/\/+$/u, "");
  const deadline = now() + timeoutMs;
  let attempts = 0;
  let last: RunnerShellReadinessResult | undefined;
  while (true) {
    attempts += 1;
    const [setupOutcome, probeOutcome] = await Promise.all([
      requestJsonWithin(
        fetchImpl,
        `${base}/api/environment-setup`,
        { headers: options.headers },
        requestTimeoutMs,
        "reading managed environment setup status",
      ),
      requestJsonWithin(
        fetchImpl,
        `${base}/api/runners/${encodeURIComponent(runnerId)}/execution-capability`,
        { method: "POST", headers: options.headers },
        requestTimeoutMs,
        "reading Runner execution capability",
      ),
    ]);
    const probe = probeOutcome.ok
      ? probeOutcome.value
      : { connected: false, reason: probeOutcome.error };
    const setup = setupOutcome.ok
      ? setupOutcome.value
      : { state: "unknown", message: setupOutcome.error };
    last = readRunnerShellReadiness(probe, setup, runnerId);
    if (last.shellReady) return last;
    if (["failed", "disabled"].includes(last.setupState)) {
      throw new Error(
        `Runner ${runnerId} managed Shell readiness failed after ${attempts} attempt(s) `
        + `(${formatRunnerShellReadinessDiagnostics(last)})`,
      );
    }
    const remainingMs = deadline - now();
    if (remainingMs <= 0) {
      throw new Error(
        `Timed out after ${timeoutMs}ms waiting for Runner ${runnerId} managed Shell readiness after `
        + `${attempts} attempt(s) (${formatRunnerShellReadinessDiagnostics(last)})`,
      );
    }
    await sleep(Math.min(pollIntervalMs, remainingMs));
  }
}

export interface ModelCatalogResponse {
  ok(): boolean;
  status(): number;
  json(): Promise<unknown>;
  dispose(): Promise<void> | void;
}

export interface ModelCatalogRequestInit {
  headers: Record<string, string>;
  timeout: number;
}

export interface WaitForModelCatalogReadyOptions {
  apiOrigin: string;
  headers: Record<string, string>;
  request: (
    url: string,
    init: ModelCatalogRequestInit,
  ) => Promise<ModelCatalogResponse>;
  timeoutMs?: number;
  requestTimeoutMs?: number;
  pollIntervalMs?: number;
  message?: string;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

export interface ModelCatalogReadyResult {
  status: number;
  catalog: unknown;
  attempts: number;
}

function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (typeof error === "string") return error;
  if (error && typeof error === "object" && "message" in error) {
    const message = (error as { message?: unknown }).message;
    if (typeof message === "string") return message;
  }
  return String(error);
}

function errorName(error: unknown): string | undefined {
  if (error instanceof Error) return error.name;
  if (error && typeof error === "object" && "name" in error) {
    const name = (error as { name?: unknown }).name;
    return typeof name === "string" ? name : undefined;
  }
  return undefined;
}

/** Whether a model catalog request failure is a retryable timeout. */
export function isModelCatalogRequestTimeout(error: unknown): boolean {
  if (errorName(error) === "TimeoutError") return true;
  const message = errorMessage(error);
  return /\btime\s*out\b/iu.test(message) || /\btimed\s*out\b/iu.test(message);
}

/**
 * Poll the authenticated model catalog until it returns HTTP 200, retrying
 * transient request timeouts and non-200 responses inside the readiness
 * deadline. Every response is disposed, unexpected errors surface immediately,
 * and persistent failures keep the final timeout/status diagnostic.
 */
export async function waitForModelCatalogReady(
  options: WaitForModelCatalogReadyOptions,
): Promise<ModelCatalogReadyResult> {
  const timeoutMs = options.timeoutMs ?? PACKAGED_L5_MODEL_CATALOG_READY_TIMEOUT_MS;
  const requestTimeoutMs = options.requestTimeoutMs ?? PACKAGED_L5_MODEL_CATALOG_REQUEST_TIMEOUT_MS;
  const pollIntervalMs = options.pollIntervalMs ?? PACKAGED_L5_MODEL_CATALOG_POLL_INTERVAL_MS;
  const message = options.message ?? PACKAGED_L5_MODEL_CATALOG_READY_MESSAGE;
  const now = options.now ?? Date.now;
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms)));
  const url = `${options.apiOrigin.replace(/\/+$/u, "")}/api/models`;
  const label = `GET ${url}`;
  const deadline = now() + timeoutMs;
  let attempts = 0;
  let lastDiagnostic = "no readiness attempt completed";
  while (true) {
    const remainingBeforeAttempt = deadline - now();
    if (attempts > 0 && remainingBeforeAttempt <= 0) break;
    attempts += 1;
    const requestBudgetMs = Math.max(
      1,
      Math.floor(Math.min(
        requestTimeoutMs,
        remainingBeforeAttempt > 0 ? remainingBeforeAttempt : requestTimeoutMs,
      )),
    );
    try {
      const response = await options.request(url, {
        headers: options.headers,
        timeout: requestBudgetMs,
      });
      try {
        const status = response.status();
        if (response.ok() && status === 200) {
          const catalog = await response.json();
          return { status, catalog, attempts };
        }
        lastDiagnostic = `${label} returned HTTP ${status}`;
      } finally {
        await response.dispose();
      }
    } catch (error) {
      if (!isModelCatalogRequestTimeout(error)) throw error;
      lastDiagnostic = `${label} timed out after ${requestBudgetMs}ms: ${errorMessage(error)}`;
    }
    const remainingAfterAttempt = deadline - now();
    if (remainingAfterAttempt <= 0) break;
    await sleep(Math.min(pollIntervalMs, remainingAfterAttempt));
  }
  throw new Error(
    `${message}: timed out after ${timeoutMs}ms after ${attempts} attempt(s) (${lastDiagnostic})`,
  );
}

/** Every well-formed pending execution block in a GET execution-blocks body. */
export function pendingExecutionBlocks(body: unknown): PendingExecutionBlock[] {
  if (!Array.isArray(body)) return [];
  const blocks: PendingExecutionBlock[] = [];
  for (const item of body) {
    if (!item || typeof item !== "object") continue;
    const record = item as Record<string, unknown>;
    const id = readString(record.id);
    if (!id) continue;
    blocks.push({
      id,
      ...(readString(record.sessionId) ? { sessionId: readString(record.sessionId)! } : {}),
      ...(readString(record.executionId) ? { executionId: readString(record.executionId)! } : {}),
      ...(readString(record.runnerId) ? { runnerId: readString(record.runnerId)! } : {}),
      ...(readString(record.reason) ? { reason: readString(record.reason)! } : {}),
      ...(readString(record.operationId) ? { operationId: readString(record.operationId)! } : {}),
      ...(readString(record.agentId) ? { agentId: readString(record.agentId)! } : {}),
      ...(readString(record.toolCallId) ? { toolCallId: readString(record.toolCallId)! } : {}),
      ...(readString(record.summary) ? { summary: readString(record.summary)! } : {}),
    });
  }
  return blocks;
}

export function firstPendingExecutionBlock(body: unknown): PendingExecutionBlock | undefined {
  return pendingExecutionBlocks(body)[0];
}

export function formatPendingExecutionBlock(block: PendingExecutionBlock): string {
  const details = [
    `id: ${block.id}`,
    `operationId: ${block.operationId ?? "unknown"}`,
    `runner: ${block.runnerId ?? "unknown"}`,
    `reason: ${boundedText(block.reason ?? "unknown")}`,
  ];
  if (block.summary) details.push(`summary: ${boundedText(block.summary)}`);
  return details.join(", ");
}

export interface CancelPendingExecutionBlocksOptions {
  sessionUrl: string;
  headers: Record<string, string>;
  fetchImpl?: typeof fetch;
  requestTimeoutMs?: number;
}

/**
 * Poll GET execution-blocks and cancel every pending Runner decision. Returns
 * undefined when no block is pending or the poll itself cannot be read, so the
 * caller can keep waiting until the run completes or times out.
 */
export async function cancelPendingExecutionBlocks(
  options: CancelPendingExecutionBlocksOptions,
): Promise<PendingExecutionBlocksReport | undefined> {
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  const timeoutMs = options.requestTimeoutMs ?? PACKAGED_L5_PENDING_BLOCK_REQUEST_TIMEOUT_MS;
  const base = options.sessionUrl.replace(/\/+$/u, "");
  let blocks: PendingExecutionBlock[];
  try {
    blocks = await withAbortTimeout(
      timeoutMs,
      `Timed out after ${timeoutMs}ms reading pending execution blocks`,
      async (signal) => {
        const response = await fetchImpl(`${base}/execution-blocks`, { headers: options.headers, signal });
        if (!response.ok) throw new Error(`GET execution-blocks failed with HTTP ${response.status}`);
        return pendingExecutionBlocks(await response.json() as unknown);
      },
    );
  } catch {
    return undefined;
  }
  if (blocks.length === 0) return undefined;
  const cancellations: PendingExecutionBlockCancelResult[] = [];
  for (const block of blocks) {
    try {
      const status = await withAbortTimeout(
        timeoutMs,
        `Timed out after ${timeoutMs}ms cancelling pending execution block ${block.id}`,
        async (signal) => {
          const response = await fetchImpl(`${base}/execution-blocks/${encodeURIComponent(block.id)}`, {
            method: "POST",
            headers: { ...options.headers, "content-type": "application/json" },
            body: JSON.stringify({ action: "cancel" }),
            signal,
          });
          await response.text().catch(() => undefined);
          if (!response.ok) throw new Error(`HTTP ${response.status}`);
          return response.status;
        },
      );
      cancellations.push({ blockId: block.id, ok: true, status });
    } catch (error) {
      cancellations.push({
        blockId: block.id,
        ok: false,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
  return { blocks, cancellations };
}

export function formatPendingExecutionBlockFailure(report: PendingExecutionBlocksReport): string {
  const primary = report.blocks[0]!;
  const cancellation = report.cancellations.map((item) => item.ok
    ? `${item.blockId}: cancelled${item.status ? ` (HTTP ${item.status})` : ""}`
    : `${item.blockId}: cancel failed (${item.error ?? "unknown error"})`).join("; ");
  const extra = report.blocks.length > 1 ? `; pending blocks: ${report.blocks.length}` : "";
  return `Run failed fast on a pending Runner execution (${formatPendingExecutionBlock(primary)}; `
    + `cancellation: ${cancellation}${extra})`;
}

export function formatRunTimeoutMessage(timeoutMs: number, diagnostics: RunTimeoutDiagnostics): string {
  const details = [
    `last state: ${diagnostics.lastState}`,
    `run: ${diagnostics.lastRunId ?? "unknown"}`,
    `turn count: ${diagnostics.turnCount ?? "unknown"}`,
  ];
  if (diagnostics.pendingBlock) {
    details.push(`pending block: ${formatPendingExecutionBlock(diagnostics.pendingBlock)}`);
  }
  if (diagnostics.screenshotPath) {
    const failure = diagnostics.screenshotError ? ` (capture failed: ${diagnostics.screenshotError})` : "";
    details.push(`screenshot: ${diagnostics.screenshotPath}${failure}`);
  } else if (diagnostics.screenshotError) {
    details.push(`screenshot failed: ${diagnostics.screenshotError}`);
  }
  return `Timed out after ${timeoutMs}ms waiting for real run completion (${details.join(", ")})`;
}

export interface CollectRunTimeoutDiagnosticsOptions {
  eventTimeoutMs?: number;
  fetchImpl?: typeof fetch;
  headers: Record<string, string>;
  lastRunId?: string;
  lastState: string;
  output: RunTimeoutOutput;
  pendingBlock?: PendingExecutionBlock;
  screenshot: (path: string) => Promise<unknown>;
  screenshotName?: string;
  sessionUrl: string;
  timeoutMs: number;
}

/**
 * Collect timeout diagnostics without ever throwing: a failed events request
 * or screenshot is described in the message so the original timeout wins.
 */
export async function collectRunTimeoutDiagnosticsMessage({
  eventTimeoutMs = PACKAGED_L5_EVENT_DIAGNOSTICS_TIMEOUT_MS,
  fetchImpl = globalThis.fetch,
  headers,
  lastRunId,
  lastState,
  output,
  pendingBlock,
  screenshot,
  screenshotName = PACKAGED_L5_TIMEOUT_SCREENSHOT,
  sessionUrl,
  timeoutMs,
}: CollectRunTimeoutDiagnosticsOptions): Promise<string> {
  const turnCount = await fetchRunEventTurnCount(sessionUrl, headers, lastRunId, fetchImpl, eventTimeoutMs);
  let screenshotPath: string | undefined;
  let screenshotError: string | undefined;
  try {
    screenshotPath = output.outputPath(screenshotName);
    await screenshot(screenshotPath);
  } catch (error) {
    screenshotError = error instanceof Error ? error.message : String(error);
  }
  return formatRunTimeoutMessage(timeoutMs, {
    lastState,
    lastRunId,
    turnCount,
    ...(pendingBlock ? { pendingBlock } : {}),
    screenshotPath,
    screenshotError,
  });
}
