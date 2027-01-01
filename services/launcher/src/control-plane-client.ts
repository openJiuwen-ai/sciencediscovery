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
 * Control-plane HTTP client for `ScienceDiscovery run`. A thin wrapper over the
 * Desktop client's existing REST routes + Bearer auth, so the CLI and the browser
 * share one backend contract (zero backend customization).
 *
 * Duplicated from the desktop API client on purpose: the launcher is built as a
 * Single Executable Application whose esbuild bundle cannot pull workspace
 * packages without breaking packaging, so this client stays self-contained.
 *
 * The shapes redeclared below are the subset of `@sciencediscovery/schema` the
 * CLI actually reads; the authoritative definitions live there.
 */
import { TextDecoder } from "node:util";

export class ApiRequestError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code?: string,
  ) {
    super(message);
    this.name = "ApiRequestError";
  }
}

/** A run record. Only the fields the CLI reads are typed. */
export interface SessionRun {
  id: string;
  status: string;
  sessionId: string;
  error?: string;
  finishedAt?: string;
  [key: string]: unknown;
}

/** A single event on the run stream. `type` discriminates the rest. */
export interface RunStreamEvent {
  type: string;
  [key: string]: unknown;
}

export interface Session {
  id: string;
  projectId?: string;
  [key: string]: unknown;
}

export interface CreateProjectResponse {
  id?: string;
  projectId?: string;
  /** The untitled session the backend creates alongside the project. */
  firstSession?: { id?: string; [key: string]: unknown };
  project?: { id?: string; [key: string]: unknown };
  [key: string]: unknown;
}

/** The thinking choices the session's effective model accepts. */
export interface SessionThinkingControls {
  efforts: string[];
  modelId?: string;
  modelName?: string;
  modes: string[];
  supported: boolean;
}

export interface ControlPlaneClientOptions {
  baseUrl: string;
  token: string;
  /** Notified on 401 so the caller can surface a clear "wrong token" message. */
  onAuthFailure?: () => void;
}

export class ControlPlaneClient {
  private readonly baseUrl: string;
  private readonly token: string;
  private readonly onAuthFailure?: () => void;

  constructor(opts: ControlPlaneClientOptions) {
    this.baseUrl = opts.baseUrl.replace(/\/$/, "");
    this.token = opts.token;
    this.onAuthFailure = opts.onAuthFailure;
  }

  protected async request<T>(path: string, init: RequestInit = {}): Promise<T> {
    const response = await fetch(`${this.baseUrl}${path}`, {
      ...init,
      headers: {
        authorization: `Bearer ${this.token}`,
        ...(init.body ? { "content-type": "application/json" } : {}),
        ...init.headers,
      },
    });
    if (!response.ok) {
      if (response.status === 401) this.onAuthFailure?.();
      const body = (await response.json().catch(() => ({ error: response.statusText }))) as { error?: string; code?: string };
      throw new ApiRequestError(body.error || `Request failed (${response.status})`, response.status, body.code);
    }
    return (await response.json()) as T;
  }

  /**
   * Health probe; does not require auth. Returns false on any failure.
   *
   * The probe is bounded so it can never be the reason `run --serve` hangs:
   * `signal` aborts it (Ctrl-C during startup is observed even while the
   * probe waits), and `timeoutMs` (default 5s) ends a wait on a server that
   * accepts the connection but never answers `/api/health`. A non-ok status
   * is still `false`, as before.
   */
  async health({ signal, timeoutMs = 5_000 }: { signal?: AbortSignal; timeoutMs?: number } = {}): Promise<boolean> {
    const deadline = timeoutMs > 0 ? AbortSignal.timeout(timeoutMs) : undefined;
    const combined = signal && deadline ? AbortSignal.any([signal, deadline]) : (signal ?? deadline);
    try {
      const response = await fetch(`${this.baseUrl}/api/health`, combined ? { signal: combined } : {});
      return response.ok;
    } catch {
      return false;
    }
  }

  /** Only what is needed to recognise a Project by name; the CLI has no use
   *  for the rest of the row. */
  listProjects(signal?: AbortSignal): Promise<Array<{ id: string; name: string }>> {
    return this.request("/api/projects", { signal });
  }

  /** POST /api/projects creates a project and its first untitled session. */
  createProject(body: Record<string, unknown> = {}, signal?: AbortSignal): Promise<CreateProjectResponse> {
    return this.request("/api/projects", { body: JSON.stringify(body), method: "POST", signal });
  }

  createSession(projectId: string, body: Record<string, unknown>, signal?: AbortSignal): Promise<Session> {
    return this.request(`/api/projects/${encodeURIComponent(projectId)}/sessions`, {
      body: JSON.stringify(body),
      method: "POST",
      signal,
    });
  }

  /** PUT /api/sessions/:id/settings — model/skills/connectors (runtime settings). */
  replaceSessionSettings(sessionId: string, body: Record<string, unknown>, signal?: AbortSignal): Promise<unknown> {
    return this.request(`/api/sessions/${encodeURIComponent(sessionId)}/settings`, {
      body: JSON.stringify(body),
      method: "PUT",
      signal,
    });
  }

  /** GET /api/sessions/:id/thinking-controls — what the next run's model accepts. */
  getSessionThinkingControls(sessionId: string, signal?: AbortSignal): Promise<SessionThinkingControls> {
    return this.request(`/api/sessions/${encodeURIComponent(sessionId)}/thinking-controls`, { signal });
  }

  /** PATCH /api/sessions/:id — approvalMode/reviewMode (must be sent alone). */
  updateSession(sessionId: string, body: Record<string, unknown>, signal?: AbortSignal): Promise<Session> {
    return this.request(`/api/sessions/${encodeURIComponent(sessionId)}`, {
      body: JSON.stringify(body),
      method: "PATCH",
      signal,
    });
  }

  createRun(sessionId: string, body: Record<string, unknown>, signal?: AbortSignal): Promise<SessionRun> {
    return this.request(`/api/sessions/${encodeURIComponent(sessionId)}/runs`, {
      body: JSON.stringify(body),
      method: "POST",
      ...(signal ? { signal } : {}),
    });
  }

  getRun(sessionId: string, runId: string, signal?: AbortSignal): Promise<SessionRun> {
    return this.request(`/api/sessions/${encodeURIComponent(sessionId)}/runs/${encodeURIComponent(runId)}`, { signal });
  }

  /** GET /api/sessions/:id/usage — the same route the Desktop client uses for usage. */
  getSessionUsage(sessionId: string): Promise<unknown> {
    return this.request(`/api/sessions/${encodeURIComponent(sessionId)}/usage`);
  }

  /** `POST /cancel` is only a request, so the caller cannot wait on it forever:
   *  the request itself is bounded by `requestTimeoutMs` (default 5s), after
   *  which the CLI reports the cancel as unconfirmed rather than hanging with
   *  the `--serve` child API still running. */
  cancelRun(sessionId: string, runId: string, { signal, requestTimeoutMs = 5_000 }: { signal?: AbortSignal; requestTimeoutMs?: number } = {}): Promise<SessionRun> {
    const deadline = requestTimeoutMs > 0 ? AbortSignal.timeout(requestTimeoutMs) : undefined;
    const combined = signal && deadline ? AbortSignal.any([signal, deadline]) : (signal ?? deadline);
    return this.request(`/api/sessions/${encodeURIComponent(sessionId)}/runs/${encodeURIComponent(runId)}/cancel`, {
      method: "POST",
      ...(combined ? { signal: combined } : {}),
    });
  }

  /**
   * Poll `GET /runs/:id` until the Run reaches a terminal status, which is the
   * only backend signal that no further model request can be made for it.
   *
   * `POST /cancel` answers 202 when it only *started* stopping a running Run
   * (the API waits at most 3s for executions to stop before replying), so the
   * caller cannot take that response as proof. Resolves with the terminal Run;
   * rejects with `Error` when `timeoutMs` elapses first or `signal` aborts.
   *
   * `timeoutMs` bounds the whole wait including a request that never answers:
   * each poll is cut off after `requestTimeoutMs` (or the time left, whichever
   * is shorter) so a hung connection cannot hold the CLI open past its deadline.
   */
  async waitForTerminalRun(
    sessionId: string,
    runId: string,
    { signal, timeoutMs, intervalMs = 250, requestTimeoutMs = 5_000 }: { signal?: AbortSignal; timeoutMs: number; intervalMs?: number; requestTimeoutMs?: number },
  ): Promise<SessionRun> {
    const deadline = Date.now() + timeoutMs;
    let lastStatus: string | undefined;
    for (;;) {
      if (signal?.aborted) throw new Error("terminal-state wait aborted");
      const remaining = deadline - Date.now();
      if (remaining <= 0) throw new Error(`Run ${runId} did not reach a terminal state within ${timeoutMs}ms${lastStatus ? ` (last status: ${lastStatus})` : ""}.`);
      const pollSignal = AbortSignal.any([
        ...(signal ? [signal] : []),
        AbortSignal.timeout(Math.min(requestTimeoutMs, remaining)),
      ]);
      let run: SessionRun;
      try {
        run = await this.getRun(sessionId, runId, pollSignal);
      } catch (error) {
        if (signal?.aborted) throw new Error("terminal-state wait aborted");
        // A poll cut off because the *overall* deadline has passed is the
        // deadline, not a hung request: report it the way callers already
        // match (`did not reach a terminal state`), so a short `timeoutMs`
        // and a long `requestTimeoutMs` cannot race to a different message.
        if (Date.now() >= deadline) {
          throw new Error(`Run ${runId} did not reach a terminal state within ${timeoutMs}ms${lastStatus ? ` (last status: ${lastStatus})` : ""}.`);
        }
        throw new Error(`Run ${runId} status poll failed: ${error instanceof Error ? error.message : String(error)}`);
      }
      lastStatus = run.status;
      if (isTerminalRunStatus(run.status)) return run;
      const left = deadline - Date.now();
      if (left <= 0) {
        throw new Error(`Run ${runId} did not reach a terminal state within ${timeoutMs}ms (last status: ${run.status}).`);
      }
      await abortableDelay(Math.min(intervalMs, left), signal);
    }
  }

  decidePermissionRequest(requestId: string, decision: "allow_once" | "allow_matching" | "deny"): Promise<unknown> {
    return this.request(`/api/permission-requests/${encodeURIComponent(requestId)}/decision`, {
      body: JSON.stringify({ decision }),
      method: "POST",
    });
  }

  listPermissionAuthorizations(sessionId: string): Promise<unknown[]> {
    return this.request(`/api/sessions/${encodeURIComponent(sessionId)}/permission-authorizations`);
  }

  /**
   * Subscribe to the SSE event stream for a run. Mirrors the Desktop client's
   * `subscribeRunEvents`: fetch with `accept: text/event-stream`, split frames
   * on `\n\n`, parse `id:` / `data:` lines, JSON.parse each payload.
   */
  async subscribeRunEvents(
    sessionId: string,
    runId: string,
    after: number,
    onEvent: (event: RunStreamEvent, sequence?: number) => void,
    signal?: AbortSignal,
  ): Promise<void> {
    const response = await fetch(
      `${this.baseUrl}/api/sessions/${encodeURIComponent(sessionId)}/runs/${encodeURIComponent(runId)}/events?after=${after}`,
      {
        headers: { accept: "text/event-stream", authorization: `Bearer ${this.token}` },
        ...(signal ? { signal } : {}),
      },
    );
    if (!response.ok) {
      if (response.status === 401) this.onAuthFailure?.();
      const error = (await response.json().catch(() => ({ error: response.statusText }))) as { error?: string };
      throw new ApiRequestError(error.error || `Event stream failed (${response.status})`, response.status);
    }
    if (!response.body) throw new Error("Event stream has no body");
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    try {
      while (true) {
        const { done, value } = await reader.read();
        buffer += decoder.decode(value, { stream: !done });
        const frames = buffer.split("\n\n");
        buffer = frames.pop() ?? "";
        for (const frame of frames) {
          const eventId = frame.split("\n").find((line) => line.startsWith("id: "))?.slice(4).trim();
          const payload = frame.split("\n").filter((line) => line.startsWith("data: ")).map((line) => line.slice(6)).join("\n");
          if (payload) {
            const parsedSequence = eventId ? Number(eventId) : Number.NaN;
            // Live payloads without an id do not advance the durable replay cursor.
            onEvent(JSON.parse(payload) as RunStreamEvent, Number.isSafeInteger(parsedSequence) ? parsedSequence : undefined);
          }
        }
        if (done) break;
      }
    } finally {
      await reader.cancel().catch(() => undefined);
    }
  }
}

/** The statuses after which the backend makes no further model request for a Run. Mirrors `isTerminalRunStatus` in `services/api`. */
export function isTerminalRunStatus(status: string): boolean {
  return status === "cancelled" || status === "completed" || status === "failed" || status === "interrupted";
}

function abortableDelay(milliseconds: number, signal?: AbortSignal): Promise<void> {
  return new Promise<void>((resolveDelay, reject) => {
    if (signal?.aborted) {
      reject(new Error("terminal-state wait aborted"));
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolveDelay();
    }, milliseconds);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new Error("terminal-state wait aborted"));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}
