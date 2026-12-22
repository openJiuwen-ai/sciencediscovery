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

/** Live-model J5 run wait bound, matching the sibling idea-tree L5 case. */
export const PACKAGED_L5_J5_RUN_WAIT_MS = 600_000;
/** Enclosing J5 Playwright test timeout, leaving margin above the run wait. */
export const PACKAGED_L5_J5_TEST_TIMEOUT_MS = 900_000;
/** Screenshot captured in the test output directory when the run wait expires. */
export const PACKAGED_L5_TIMEOUT_SCREENSHOT = "packaged-l5-run-timeout.png";
/** Bound for the best-effort timeout diagnostics run-events request and body read. */
export const PACKAGED_L5_EVENT_DIAGNOSTICS_TIMEOUT_MS = 5_000;

export interface RunTimeoutOutput {
  outputPath(name: string): string;
}

export interface RunTimeoutDiagnostics {
  lastState: string;
  lastRunId?: string;
  turnCount: number | null;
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
  operation: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  const controller = new AbortController();
  const timeoutError = new Error(`Timed out after ${timeoutMs}ms reading run events for timeout diagnostics`);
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
    const events = await withAbortTimeout(timeoutMs, async (signal) => {
      const response = await fetchImpl(eventsUrl, { headers, signal });
      if (!response.ok) return null;
      return await response.json() as unknown;
    });
    return events === null ? null : maxRunEventTurn(events);
  } catch {
    return null;
  }
}

export function formatRunTimeoutMessage(timeoutMs: number, diagnostics: RunTimeoutDiagnostics): string {
  const details = [
    `last state: ${diagnostics.lastState}`,
    `run: ${diagnostics.lastRunId ?? "unknown"}`,
    `turn count: ${diagnostics.turnCount ?? "unknown"}`,
  ];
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
    screenshotPath,
    screenshotError,
  });
}
