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
 * Client for the evolve search sidecar (`services/evolve`, explicitly configured or launcher-owned loopback).
 *
 * The sidecar streams NDJSON event records on the response to `POST /runs`, so
 * the connection *is* the run's liveness signal: while it is open the search is
 * alive, and when it closes the run is over one way or another. That is why
 * there is no polling here and no callback endpoint on the API side.
 *
 * Nothing in this module writes to disk or decides a run's fate — it turns bytes
 * into records and hands them to the orchestrator.
 */

import type { EvolveEventRecord } from "@sciencediscovery/schema";
import { Agent, fetch as undiciFetch, type Response as UndiciResponse } from "undici";

export interface EvolveRunSpec {
  algorithm: string;
  /** What the control plane's probe found; the sidecar never probes itself. */
  sandbox?: Record<string, unknown>;
  /** The program the search starts from. Empty means the engine's own seed. */
  baselineCode?: string;
  baselineScore?: number;
  candidateTimeoutSeconds?: number;
  /** Where this run's shards were staged. The split policy is decided here and
   *  read there; deciding it twice is how two answers start to disagree. */
  datasetDir?: string;
  engine?: string;
  expansions: number;
  /** `{url, token}` for the judge model, when the scorecard is graded by one.
   *  A second token because the proxy pins the model to the token. */
  judge?: { token: string; url: string };
  /** `{url, token}` — an **absolute** proxy URL. A sidecar that had to guess
   *  the API's origin would turn every expansion into a failed candidate. */
  llm?: { token: string; url: string };
  /** A snapshot of the project, for a test-gated search. */
  workspaceDir?: string;
  /** The rubric a judged scorecard grades against, inline. Small, frozen with
   *  the goal, and needed on every grading call. */
  /** Packages to put into the candidate runtime before anything runs. */
  packages?: string[];
  rubric?: string;
  /** The evaluator a scripted scorecard scores with, inline. Same reason as the
   *  rubric: the sidecar has no CAS access, and an evaluator is a page of
   *  Python — smaller than one candidate. */
  script?: string;
  maxTokensPerCall?: number;
  options?: Record<string, unknown>;
  /** Continue a previous run's numbering instead of restarting at 1. */
  resumeFromSequence?: number;
  /** The frozen scorecard body. The sidecar grades with it; the hash is the
   *  identity both sides agree on. */
  scorecard?: unknown;
  scorecardHash: string;
  searchId: string;
  statement?: string;
  /** `"auto"`, `"disabled"` or `"enabled"`; auto is omitted at the provider boundary. */
  thinking?: string;
  thinkingEffort?: string;
  workers?: number;
}

export class EvolveSidecarError extends Error {
  readonly status?: number;

  constructor(message: string, status?: number) {
    super(message);
    this.status = status;
  }
}

/** A record the sidecar sent that did not parse as an event. Skipped rather
 * than fatal: one malformed line must not discard the run around it. */
export type EvolveSidecarWarning = (message: string) => void;

/** Why the control plane is asking a search to stop.
 *
 *  `cause` is the part the sidecar branches on: only `budget` permits one bounded
 *  held-out evaluation of the candidates already generated. `reason` is the
 *  sentence the run record and the sidecar's terminal event carry, so the record
 *  says `token budget reached (600000)` instead of the framework's own
 *  `max_iters`. */
export interface EvolveStopReason {
  cause: "budget" | "wall_clock" | "user" | "disconnect";
  reason?: string;
}

export interface EvolveSidecarOptions {
  internalToken: string;
  url: string;
  connection?: () => Promise<{ url: string; internalToken: string }>;
  /** Optional injected transport for hermetic unit tests; when unset, `probe()`
   *  uses `undici`'s `fetch` with a per-call `Agent` carrying the probe deadlines. */
  fetch?: typeof globalThis.fetch;
  /** How long `probe()` waits for a started reply body to finish; `PROBE_BODY_TIMEOUT_MS` when unset. */
  probeBodyTimeoutMs?: number;
  /** How long `probe()` waits for the sidecar's answer; `PROBE_TIMEOUT_MS` when
   *  unset. A deployment whose judge is known to be slower can raise it, and a
   *  test can lower it to exercise the wait without sitting through it. */
  probeTimeoutMs?: number;
  /** How long `stop()` waits for the sidecar to answer `/stop`; `STOP_TIMEOUT_MS`
   *  when unset. A stalled stop request must not block the stream loop forever. */
  stopTimeoutMs?: number;
}

/** How long the API waits for the sidecar to acknowledge `/stop`.
 *
 *  Stopping is a small bookkeeping request — the real sidecar only records the
 *  stop flag and answers at once; any bounded evaluation happens afterwards on
 *  the already-open stream. Ten seconds is generous for a loopback/LAN call,
 *  while still ensuring a wedged sidecar cannot freeze the run at `running`
 *  forever. A deployment can raise it, and tests lower it. */
export const STOP_TIMEOUT_MS = 10_000;

/**
 * How long the API waits for `/probe` to answer.
 *
 * A probe is real work with nothing to say until it is done: a judged scorecard
 * grades the starting point and its damaged copy once per gate shard each, a
 * scripted one runs seven sandbox evaluations under the candidate timeout, and
 * the reply is one JSON document written at the end. That is minutes by design —
 * the create path pauses the agent's idle clock for it — but the request carried
 * no deadline, so Node's `fetch` applied its own: 300 seconds without response
 * headers. A probe that was still working was cut off as a bare `fetch failed`,
 * which reads as neither a verdict on the design nor an incident, and every
 * retry spent the same five minutes to arrive at the same sentence.
 *
 * Twenty minutes bounds the API wait. A probe with many slow grading batches
 * can outlast this backstop, which is reported as an incident (`probeIncident`).
 */
export const PROBE_TIMEOUT_MS = 20 * 60_000;

/** The reply follows its headers at once; this only bounds reading it. */
const PROBE_BODY_TIMEOUT_MS = 60_000;

/** What `/probe` answers when the starting point can be measured. */
export interface EvolveRunProbe {
  baseline: number;
  flat: boolean;
  label: string;
  worsened: number | null;
}

export class EvolveSidecarClient {
  constructor(private readonly options: EvolveSidecarOptions) {}

  private async connection(): Promise<{ url: string; internalToken: string }> {
    const connection = this.options.connection ? await this.options.connection() : this.options;
    if (!connection.url) throw new EvolveSidecarError("Evolve is not initialized. Select Init Evolve to download and install it.", 503);
    return { ...connection, url: connection.url.replace(/\/$/, "") };
  }

  /** The wire body, built once: `/runs` and `/probe` have to agree about every
   *  field, or the probe measures a different search than the one that runs. */
  private body(spec: EvolveRunSpec): Record<string, unknown> {
    return {
        algorithm: spec.algorithm,
        baseline_code: spec.baselineCode ?? "",
        baseline_score: spec.baselineScore,
        candidate_timeout_seconds: spec.candidateTimeoutSeconds ?? 60,
        dataset_dir: spec.datasetDir ?? "",
        engine: spec.engine ?? "stub",
        expansions: spec.expansions,
        judge: spec.judge ?? {},
        llm: spec.llm ?? {},
        max_tokens_per_call: spec.maxTokensPerCall ?? 16_000,
        options: spec.options ?? {},
        resume_from_sequence: spec.resumeFromSequence ?? 0,
        sandbox: spec.sandbox ?? {},
        scorecard: spec.scorecard ?? {},
        scorecard_hash: spec.scorecardHash,
        search_id: spec.searchId,
        packages: spec.packages ?? [],
        rubric: spec.rubric ?? "",
        script: spec.script ?? "",
        statement: spec.statement ?? "",
        thinking: spec.thinking ?? "",
        thinking_effort: spec.thinkingEffort ?? "",
        workspace_dir: spec.workspaceDir ?? "",
        workers: spec.workers ?? 1,
    };
  }

  /**
   * Score the starting point and a deliberately worse copy of it.
   *
   * Two evaluations before a run exists, which is what the answer costs. It
   * cannot be derived from the goal: "can this scoring tell a good candidate
   * from a bad one" is a fact about the data and the scorer, and its failure is
   * the silent one — a flat scorecard produces a search that emits every event
   * and finds nothing.
   */
  async probe(spec: EvolveRunSpec): Promise<EvolveRunProbe> {
    const { url, internalToken } = await this.connection();
    const timeoutMs = this.options.probeTimeoutMs ?? PROBE_TIMEOUT_MS;
    const bodyTimeoutMs = this.options.probeBodyTimeoutMs ?? PROBE_BODY_TIMEOUT_MS;
    const requestInit = {
      body: JSON.stringify(this.body(spec)),
      headers: { authorization: `Bearer ${internalToken}`, "content-type": "application/json" },
      method: "POST",
    } as const;
    // `fetch` gives up on response headers after 300 seconds, and none of its
    // standard options changes that; the dispatcher is what carries the wait.
    // `headersTimeout` is the whole budget, because the sidecar sends nothing
    // until the probe is over. One dispatcher per call, closed with it: probes
    // are rare, and a pool kept between them would hold a socket open for a
    // service that may be restarted in between.
    const dispatcher = this.options.fetch
      ? undefined
      : new Agent({ bodyTimeout: bodyTimeoutMs, headersTimeout: timeoutMs, allowH2: false });
    let response: Pick<Response, "json" | "ok" | "status" | "text"> | UndiciResponse;
    try {
      // Node's global fetch and the `undici` package can run different internal
      // dispatcher contracts (e.g. Node 22/24's built-in undici vs undici@8.x),
      // so `probe()` uses `undici`'s own `fetch` alongside its `Agent` unless a
      // test injected a custom transport.
      response = this.options.fetch
        ? await this.options.fetch(`${url}/probe`, requestInit)
        : await undiciFetch(`${url}/probe`, { ...requestInit, dispatcher });
    } catch (error) {
      // Nothing answered, so nothing was decided about this design. Said as an
      // incident with its cause: through `proposal.ts` it reaches the agent as
      // "the discrimination probe could not be taken: …", which is true, where
      // "fetch failed" had it re-checking a scorecard that was never the problem.
      void dispatcher?.close();
      throw new EvolveSidecarError(probeIncident(error, timeoutMs), 504);
    }
    try {
      if (!response.ok) {
        // The sidecar's own sentence, not its response body. A probe refusal is
        // the one sidecar error a user is expected to read and act on — it is
        // what stands between them and starting a run — and pasting
        // `{"detail":{"code":"probe_failed","message":"…"}}` onto the screen
        // hands them the wrapper and buries the sentence inside it.
        throw new EvolveSidecarError(
          response.status === 401 || response.status === 403
            ? "Evolve authentication failed. Check the configured service or retry Init Evolve."
            : await refusal(response, "the discrimination probe could not be taken"),
          response.status,
        );
      }
      try {
        return await response.json() as EvolveRunProbe;
      } catch (error) {
        throw new EvolveSidecarError(probeIncident(error, timeoutMs), 504);
      }
    } finally {
      void dispatcher?.close();
    }
  }

  async health(): Promise<{ engine?: string; status: string } | undefined> {
    try {
      const { url } = await this.connection();
      const response = await (this.options.fetch ?? fetch)(`${url}/health`);
      if (!response.ok) return undefined;
      return await response.json() as { engine?: string; status: string };
    } catch {
      return undefined;
    }
  }

  /**
   * Start a search and yield every event record it emits.
   *
   * `signal` aborts the HTTP request, which closes the sidecar's generator and
   * winds the engine down — the same path a crashed API takes, so it is
   * exercised by every cancelled run rather than only by a disaster.
   */
  async *stream(spec: EvolveRunSpec, signal?: AbortSignal, warn?: EvolveSidecarWarning): AsyncGenerator<EvolveEventRecord> {
    const { url, internalToken } = await this.connection();
    const response = await (this.options.fetch ?? fetch)(`${url}/runs`, {
      body: JSON.stringify(this.body(spec)),
      headers: { authorization: `Bearer ${internalToken}`, "content-type": "application/json" },
      method: "POST",
      signal,
    });
    if (!response.ok || !response.body) {
      // A refusal may be a proxy page or contain private upstream diagnostics.
      // Discard it without buffering it into the user-facing run error.
      await response.body?.cancel().catch(() => undefined);
      throw new EvolveSidecarError(
        response.status === 401 || response.status === 403
          ? "Evolve authentication failed. Check the configured service or retry Init Evolve."
          : `Evolve service ${response.ok ? "returned no run stream" : "refused the run"} (HTTP ${response.status}). Check the service configuration or retry Init Evolve.`,
        response.status,
      );
    }
    yield* parseNdjsonStream(response.body, warn);
  }

  /** Idempotent by contract: stopping an unknown or finished search is a
   * no-op, because the API races the stream's own completion.
   *
   * `why` travels with the request because the sidecar cannot work it out: it is
   * handed a stop flag and no budget, so a token gate and a person pressing stop
   * are the same request over there. The cause is what lets it run one bounded
   * held-out evaluation for a budget that ran out, while a user stop still
   * aborts immediately.
   *
   * The sidecar keeps the **first** cause it was given, so a second stop can be
   * answered up to one bounded evaluation late while a budget finalization is
   * already running; that evaluation is capped by the candidate timeout. */
  async stop(searchId: string, why?: EvolveStopReason): Promise<boolean> {
    try {
      const { url, internalToken } = await this.connection();
      const timeoutMs = this.options.stopTimeoutMs ?? STOP_TIMEOUT_MS;
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      try {
        const response = await (this.options.fetch ?? fetch)(`${url}/runs/${encodeURIComponent(searchId)}/stop`, {
          body: JSON.stringify(why ?? {}),
          headers: { authorization: `Bearer ${internalToken}`, "content-type": "application/json" },
          method: "POST",
          signal: controller.signal,
        });
        if (!response.ok) return false;
        const body = await response.json() as { stopped?: boolean };
        return body.stopped === true;
      } finally {
        clearTimeout(timer);
      }
    } catch {
      return false;
    }
  }
}

/**
 * Split an NDJSON byte stream into event records.
 *
 * The buffer matters: a chunk boundary lands mid-line often enough that parsing
 * per chunk would drop roughly one event per network buffer. A trailing partial
 * line at end-of-stream is dropped — it is a torn write from a killed sidecar,
 * and the same tolerance the on-disk log reader applies.
 */
export async function* parseNdjsonStream(
  body: ReadableStream<Uint8Array>,
  warn?: EvolveSidecarWarning,
): AsyncGenerator<EvolveEventRecord> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  for (;;) {
    const { done, value } = await reader.read();
    buffer += decoder.decode(value, { stream: !done });
    const lines = buffer.split("\n");
    buffer = lines.pop() ?? "";
    for (const line of lines) {
      const record = parseRecord(line, warn);
      if (record) yield record;
    }
    if (done) break;
  }
  if (buffer.trim()) warn?.(`dropped a torn trailing line (${buffer.length} bytes)`);
}

function parseRecord(line: string, warn?: EvolveSidecarWarning): EvolveEventRecord | undefined {
  if (!line.trim()) return undefined;
  let parsed: EvolveEventRecord;
  try {
    parsed = JSON.parse(line) as EvolveEventRecord;
  } catch {
    warn?.(`skipped a malformed NDJSON line (${line.slice(0, 120)})`);
    return undefined;
  }
  if (!parsed || typeof parsed !== "object" || typeof parsed.sequence !== "number" || typeof parsed.createdAt !== "string" || !parsed.event?.type) {
    warn?.("skipped a record that is not an event");
    return undefined;
  }
  return parsed;
}

/**
 * Why nothing answered `/probe`, as the one sentence a reader can act on.
 *
 * `fetch` reports every transport failure as a `TypeError` reading "fetch
 * failed" and names the real one — a timeout of its own (`UND_ERR_*`), or the
 * socket's (`ECONNREFUSED`, `ECONNRESET`, …) — only in that error's `cause`.
 * The code travels with the sentence because it is what a log search finds;
 * the wrapper's wording is what made this failure illegible.
 */
export function probeIncident(error: unknown, timeoutMs: number): string {
  const failure = error as { cause?: { code?: unknown } | null; code?: unknown } | null;
  const code = failure?.cause?.code ?? failure?.code;
  if (code === "UND_ERR_HEADERS_TIMEOUT") return `the Evolve service did not answer within ${describedWait(timeoutMs)}`;
  if (code === "UND_ERR_BODY_TIMEOUT") return "the Evolve service stopped answering mid-reply";
  const said = error instanceof Error ? error : undefined;
  const detail = said?.cause instanceof Error ? said.cause.message : said?.message ?? String(error);
  return `the Evolve service could not be reached (${typeof code === "string" ? code : detail})`;
}

/** A wait in the units a person reads: whole minutes, otherwise seconds. */
function describedWait(timeoutMs: number): string {
  if (timeoutMs % 60_000 !== 0) return `${timeoutMs / 1000} seconds`;
  const minutes = timeoutMs / 60_000;
  return `${minutes} minute${minutes === 1 ? "" : "s"}`;
}

/**
 * The message inside a sidecar error response, or a plain fallback.
 *
 * FastAPI wraps a refusal as `{"detail": {"code": …, "message": …}}` and a
 * validation failure as `{"detail": [...]}`; older handlers send a bare string.
 * All three read as noise on a screen, and the sentence a user needs is one
 * level in.
 */
export async function refusal(response: Pick<Response, "json" | "status" | "text">, prefix: string): Promise<string> {
  const text = await response.text().catch(() => "");
  try {
    const body = JSON.parse(text) as { detail?: unknown };
    const detail = body.detail;
    if (typeof detail === "string" && detail.trim()) return detail;
    if (detail && typeof detail === "object" && !Array.isArray(detail)) {
      const message = (detail as { message?: unknown }).message;
      if (typeof message === "string" && message.trim()) return message;
    }
  } catch {
    // Not JSON at all — a proxy page, an empty body. Falls through.
  }
  return `${prefix} (${response.status})${text ? `: ${text.slice(0, 300)}` : ""}`;
}
