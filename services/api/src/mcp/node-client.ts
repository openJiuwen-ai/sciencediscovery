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
 * In-process MCP client for the Node control plane.
 *
 * Replaces the Python-gateway HTTP hop with the official MCP TypeScript SDK:
 * servers from `extensions_config.json` are connected directly (stdio
 * subprocesses; SSE / streamable-HTTP for remote servers), the catalog is
 * built from live `listTools`, and invocations run under the same retry /
 * timeout / response-size policy contract the governance broker already
 * speaks (`McpInvokeRequest` / `McpInvokeResponse`).
 *
 * Sessions are cached per server and rebuilt when the config file content or
 * the server's resolved proxy changes. The bundled biomed/uniprot servers are
 * Python modules from the gateway environment, so a bare `python` command is
 * resolved to that interpreter.
 */

import { createHash } from "node:crypto";
import { existsSync, statSync } from "node:fs";
import { delimiter, join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { repositoryRoot } from "../bootstrap/config.js";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { SSEClientTransport } from "@modelcontextprotocol/sdk/client/sse.js";
import { StdioClientTransport, getDefaultEnvironment } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { FetchLike } from "@modelcontextprotocol/sdk/shared/transport.js";
import { ErrorCode } from "@modelcontextprotocol/sdk/types.js";
import { resolveProxyForUrl } from "@sciencediscovery/data-source";

import { redactLogText, shortErrorMessage, type LogFields, type OperationalLogger } from "@sciencediscovery/operational-logging";
import type {
  JsonValue,
  McpAttempt,
  McpAttemptStatus,
  McpCatalog,
  McpCatalogServer,
  McpCatalogTool,
  McpFailureEnvelope,
  McpInvokeRequest,
  McpInvokeResponse,
  ResolvedProxy,
} from "@sciencediscovery/schema";

import { effectiveRouting, loadExtensionsConfig, type ExtensionsConfigFile, type McpServerEntry } from "./extensions-config.js";
import type { McpOAuthManager } from "./oauth.js";
import { apiLog } from "../logging.js";
import { MCP_PROXY_ENV_VARS as PROXY_ENV_VARS } from "./runtime-environment.js";
import { fetchMcpRequest } from "./fetch.js";

const URL_PROXY_ENV_VARS = ["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "http_proxy", "https_proxy", "all_proxy"] as const;
const STDERR_TAIL_LIMIT = 4_000;

/** Header credentials belong to the configured origin. Match the existing OAuth
 * transport policy: configure a final endpoint rather than forwarding on 3xx. */
function configuredMcpFetch(endpoint: string, proxy: ResolvedProxy = { mode: "environment" }): FetchLike {
  const origin = new URL(endpoint).origin;
  return (input, init) => {
    const request = new Request(input, init);
    const target = new URL(request.url);
    if (target.origin !== origin || target.username || target.password) {
      throw new Error("MCP request does not match the configured server origin");
    }
    return fetchMcpRequest(request, proxy);
  };
}

function endpointFields(raw: string | undefined, prefix = "endpoint"): LogFields {
  if (!raw) return {};
  try {
    const url = new URL(raw);
    return {
      [`${prefix}Host`]: url.host,
      [`${prefix}Protocol`]: url.protocol.replace(/:$/, ""),
    };
  } catch {
    return {};
  }
}

function proxyFields(proxy: ResolvedProxy | undefined): LogFields {
  if (!proxy) return { proxyMode: "unconfigured" };
  return {
    proxyMode: proxy.mode,
    ...(proxy.mode === "url" ? endpointFields(proxy.url, "proxy") : {}),
  };
}

function proxyApplied(server: McpServerEntry, proxy: ResolvedProxy | undefined): boolean {
  if (server.transport !== "stdio") {
    try { return Boolean(server.url && resolveProxyForUrl(proxy ?? { mode: "environment" }, server.url).mode === "url"); }
    catch { return false; }
  }
  if (!proxy || proxy.mode === "direct") return false;
  if (proxy.mode === "url") return true;
  return URL_PROXY_ENV_VARS.some((name) => Boolean(process.env[name]));
}

class StderrTail {
  private value = "";

  append(chunk: unknown): void {
    this.value = `${this.value}${String(chunk)}`.slice(-STDERR_TAIL_LIMIT);
  }

  read(): string | undefined {
    const lines = this.value.trim().split(/\r?\n/).filter(Boolean).slice(-4);
    return lines.length ? shortErrorMessage(lines.join(" | "), 1_000) : undefined;
  }
}

/** Environment variables that make a stdio subprocess honour a resolved proxy. */
export function proxyEnvOverlay(proxy: ResolvedProxy | undefined): Record<string, string> {
  if (!proxy || proxy.mode === "direct") return {};
  if (proxy.mode === "environment") {
    const overlay: Record<string, string> = {};
    for (const name of PROXY_ENV_VARS) {
      const value = process.env[name];
      if (value) overlay[name] = value;
    }
    return overlay;
  }
  if (!proxy.url) throw new Error("Proxy mode 'url' requires a proxy URL");
  const overlay: Record<string, string> = {};
  for (const name of URL_PROXY_ENV_VARS) overlay[name] = proxy.url;
  for (const name of ["NO_PROXY", "no_proxy"]) {
    const value = process.env[name];
    if (value) overlay[name] = value;
  }
  return overlay;
}

/** The host of an endpoint given as a URL or as a bare host, as NO_PROXY names it. */
function directHost(endpoint: string): string | undefined {
  const value = endpoint.trim();
  if (!value) return undefined;
  try {
    // NO_PROXY names an IPv6 address without the brackets a URL puts around it.
    const host = new URL(value.includes("://") ? value : `http://${value}`).hostname.replace(/^\[|\]$/g, "");
    return host || undefined;
  } catch { return undefined; }
}

/**
 * NO_PROXY for a stdio subprocess whose server declares direct endpoints: what
 * `env` already names, followed by each endpoint's host that it does not name yet.
 *
 * Both spellings get the same list, made from both. Python reads the lowercase
 * one first, so an entry the environment has under one spelling only would
 * otherwise stop counting once the other is set.
 *
 * It is set under every policy, `direct` included. A subprocess with no proxy
 * variable at all lets Python fall back on the Windows or macOS system proxy;
 * one that has NO_PROXY reads its routing from the environment alone.
 */
export function directHostsOverlay(env: Record<string, string | undefined>, endpoints: readonly string[]): Record<string, string> {
  const hosts = [...new Set(endpoints.map(directHost).filter((host): host is string => Boolean(host)))];
  if (!hosts.length) return {};
  const named = [env.NO_PROXY, env.no_proxy].flatMap((value) => (value ?? "").split(",")).map((entry) => entry.trim()).filter(Boolean);
  const known = new Set<string>();
  const merged = [...named, ...hosts].filter((entry) => {
    const key = entry.toLowerCase();
    if (known.has(key)) return false;
    known.add(key);
    return true;
  }).join(",");
  return { NO_PROXY: merged, no_proxy: merged };
}

/** Data dir `bootstrap/config.ts` defaults to when the API sets no override. */
const DEFAULT_DATA_DIR = ".sciencediscovery-data";

/** The two interpreter names a venv directory may expose. */
function venvInterpreters(envDir: string): string[] {
  const exe = process.platform === "win32" ? "python.exe" : "python";
  return [join(envDir, "bin", exe), join(envDir, "Scripts", exe)];
}

/** True when `file` is a regular file this process is allowed to execute. */
function runnableFile(file: string): boolean {
  try {
    const stat = statSync(file);
    if (!stat.isFile()) return false;
    return process.platform === "win32" || (stat.mode & 0o111) !== 0;
  } catch {
    return false;
  }
}

/** Absolute path of the `python` a bare spawn would pick up, if any. */
function interpreterOnPath(env: NodeJS.ProcessEnv): string | undefined {
  const raw = (env.PATH ?? env.Path ?? "").trim();
  if (!raw) return undefined;
  const names = process.platform === "win32" ? ["python.exe", "python"] : ["python"];
  for (const dir of raw.split(delimiter)) {
    if (!dir) continue;
    for (const name of names) {
      const candidate = join(dir, name);
      if (runnableFile(candidate)) return candidate;
    }
  }
  return undefined;
}

/**
 * Interpreter for the bundled Python MCP servers (biomed, UniProt, LLM Wiki).
 *
 * An explicit `SCIENCE_AGENT_GATEWAY_PYTHON_PATH` always wins. Otherwise the
 * venvs this repository provisions are probed under the API's real data dir
 * (`<data dir>/envs/gateway` from `scripts/start-stack.sh`, `<data dir>/envs/
 * sd-services` from `scripts/start-stack.mjs` and packaged installs,
 * `$SCIENCE_AGENT_ENVS_ROOT` for Docker), then the pre-rename `data/` and
 * `services/gateway/.venv` layouts, and last the `python` already on PATH that
 * this function used to return unchecked. When nothing is runnable the
 * resolver fails fast instead of returning a bare `python` that only surfaces
 * as `spawn python ENOENT` inside the model's tool error.
 */
export function resolveMcpPython(env: NodeJS.ProcessEnv = process.env, dataDir?: string): string {
  const configured = env.SCIENCE_AGENT_GATEWAY_PYTHON_PATH?.trim();
  if (configured) return configured;
  // [D3 P2-2] frozen rail: a sd-services onedir under the data dir (the
  // P2-5 assemble layout) or an explicit env override spawns the MCP
  // servers through the dispatcher exe; its -m channel carries
  // `python -m sciencediscovery_gateway.*` args unchanged, so the spawn
  // site needs no edit. SD_SD_SERVICES_FREEZE=0 forces the venv rail
  // (dev escape hatch only — the packaged payload ships no venv since the
  // P3-4 early retirement, and start-stack's resolver hard-fails there
  // before the API is up, so this branch cannot silently fall through in
  // a packaged install).
  if (env.SD_SD_SERVICES_FREEZE !== "0") {
    const frozen = env.SCIENCE_AGENT_SD_SERVICES_EXE?.trim();
    const roots = [
      ...(dataDir?.trim() ? [resolve(process.cwd(), dataDir.trim())] : []),
      ...(env.SCIENCE_AGENT_DATA_DIR?.trim() ? [resolve(process.cwd(), env.SCIENCE_AGENT_DATA_DIR.trim())] : []),
    ];
    // [PR #1806 review] the onedir launcher is platform-spelled: `.exe` on
    // win32, bare Mach-O name on darwin. Probe both spellings so a value
    // shaped for the other platform degrades through the candidates instead
    // of silently skipping the frozen rail (a darwin `.exe` never exists,
    // and runnableFile would just reject it). An explicit env value that is
    // not runnable falls through to the layout probe too — the same degrade
    // config.ts applies to its explicit override, so a stale shell env
    // cannot take the frozen rail down with it.
    const launcherSpellings = ["sd-services.exe", "sd-services"];
    for (const root of roots) {
      const candidates = frozen
        ? [resolve(process.cwd(), frozen), ...launcherSpellings.map((name) => join(root, "frozen", "sd-services", "sd-services", name))]
        : launcherSpellings.map((name) => join(root, "frozen", "sd-services", "sd-services", name));
      for (const cand of candidates) {
        if (runnableFile(cand)) return cand;
      }
    }
  }
  // Explicit roots first: the data dir the API resolved, then an env-var data
  // dir, then an operator-set envs root. The cwd-relative defaults come last so
  // an incidental checkout layout cannot outrank a configured environment.
  const envsRoots = [
    ...(dataDir?.trim() ? [resolve(process.cwd(), dataDir.trim(), "envs")] : []),
    ...(env.SCIENCE_AGENT_DATA_DIR?.trim() ? [resolve(process.cwd(), env.SCIENCE_AGENT_DATA_DIR.trim(), "envs")] : []),
    ...(env.SCIENCE_AGENT_ENVS_ROOT?.trim() ? [resolve(process.cwd(), env.SCIENCE_AGENT_ENVS_ROOT.trim())] : []),
    resolve(process.cwd(), DEFAULT_DATA_DIR, "envs"),
    resolve(process.cwd(), "data", "envs"),
  ];
  const candidates = [
    ...envsRoots.flatMap((root) => [
      ...venvInterpreters(join(root, "gateway")),
      ...venvInterpreters(join(root, "sd-services")),
    ]),
    ...venvInterpreters(resolve(process.cwd(), "services/gateway/.venv")),
  ];
  for (const candidate of candidates) {
    if (runnableFile(candidate)) return candidate;
  }
  const onPath = interpreterOnPath(env);
  if (onPath) return onPath;
  throw new Error(
    "No Python interpreter for the bundled MCP servers: the gateway environment that provides "
    + "'sciencediscovery_gateway' is missing and no 'python' is on PATH. Set "
    + "SCIENCE_AGENT_GATEWAY_PYTHON_PATH to that interpreter, or provision the environment with "
    + "scripts/start-stack.sh (or `uv sync` in services/gateway) and start the API through it. "
    + `Probed: ${[...new Set(candidates)].join(", ")}.`,
  );
}

/** Transport facts carried by the thrown error's `cause` chain. undici reports a
 * refused connection, a dropped socket or a DNS failure on a nested cause, so
 * the sentence alone (`fetch failed`) cannot classify it (#2114). */
const TRANSPORT_FAILURE_KINDS: Record<string, string> = {
  ECONNREFUSED: "refused",
  ENOTFOUND: "dns",
  EAI_AGAIN: "dns",
  ECONNRESET: "connection",
  EPIPE: "connection",
  ETIMEDOUT: "timeout",
  UND_ERR_BODY_TIMEOUT: "timeout",
  UND_ERR_CLOSED: "connection",
  UND_ERR_CONNECT_TIMEOUT: "timeout",
  UND_ERR_HEADERS_TIMEOUT: "timeout",
  UND_ERR_SOCKET: "connection",
};

interface ErrorClassification {
  retryAfterMs?: number;
  status: McpAttemptStatus;
  /** Set for transport/timeout classes so the catch can synthesize an envelope. */
  failureKind?: string;
  /** Matched transport code or the error name, for the typed envelope. */
  exception?: string;
}

/** Walk `cause` (undici nests one level) and `errors` (AggregateError). */
function errorChain(error: unknown, depth = 0): Array<Record<string, unknown>> {
  if (depth > 8 || error === null || typeof error !== "object") return [];
  const node = error as Record<string, unknown>;
  const nested = Array.isArray(node.errors) ? node.errors : [];
  return [node, ...nested.flatMap((item) => errorChain(item, depth + 1)), ...errorChain(node.cause, depth + 1)];
}

function classifyError(error: unknown): ErrorClassification {
  const message = error instanceof Error ? error.message : String(error);
  const lowered = message.toLowerCase();
  let retryAfterMs: number | undefined;
  const tokens = lowered.replaceAll("=", " ").replaceAll(":", " ").split(/\s+/);
  for (const [index, token] of tokens.entries()) {
    if (!token.includes("retry-after") && !token.includes("retry_after")) continue;
    for (const candidate of tokens.slice(index + 1, index + 3)) {
      const parsed = Number.parseFloat(candidate.replace(/[()[\]{},;'"]+/g, ""));
      if (Number.isFinite(parsed)) {
        retryAfterMs = Math.max(0, Math.round(parsed * 1_000));
        break;
      }
    }
    if (retryAfterMs !== undefined) break;
  }
  const withRetry = <T extends Omit<ErrorClassification, "retryAfterMs">>(classification: T): ErrorClassification =>
    ({ ...classification, ...(retryAfterMs !== undefined ? { retryAfterMs } : {}) });
  for (const node of errorChain(error)) {
    const code = typeof node.code === "string" ? node.code : undefined;
    const kind = code ? TRANSPORT_FAILURE_KINDS[code] : undefined;
    if (code && kind) {
      return withRetry({
        status: kind === "timeout" ? "timeout" : "transport-error",
        failureKind: kind,
        exception: code,
      });
    }
    // AbortError is a cancelled request/transport, never a provider answer.
    if (node.name === "AbortError") {
      return withRetry({ status: "transport-error", failureKind: "transport", exception: "AbortError" });
    }
  }
  const exception = error instanceof Error ? error.name : undefined;
  if (lowered.includes("timed out") || lowered.includes("timeout")) {
    return withRetry({ status: "timeout", failureKind: "timeout", ...(exception ? { exception } : {}) });
  }
  const loweredWithoutUrls = lowered.replace(/https?:\/\/[^\s"'<>]+/g, "");
  if (/(?<!\d)429(?!\d)/.test(loweredWithoutUrls) || lowered.includes("rate limit") || lowered.includes("too many requests")) {
    return withRetry({ status: "rate-limited" });
  }
  if (["connection", "transport", "network", "broken pipe", "reset by peer", "closed", "spawn"].some((marker) => lowered.includes(marker))) {
    return withRetry({ status: "transport-error", failureKind: "transport", ...(exception ? { exception } : {}) });
  }
  if ([" 500", " 502", " 503", " 504", "server error", "service unavailable"].some((marker) => lowered.includes(marker))) {
    return withRetry({ status: "server-error" });
  }
  return withRetry({ status: "semantic-error" });
}

/** The configured server's safe origin: scheme://host[:port] only, so neither
 * userinfo nor the path/query ever reaches an attempt (#2114 security note). */
function serverOrigin(server: McpServerEntry): string | undefined {
  if (!server.url) return undefined;
  try {
    const url = new URL(server.url);
    return ["http:", "https:"].includes(url.protocol) ? url.origin : undefined;
  } catch { return undefined; }
}

/** Replace any embedded URL of the configured server with its origin, so a
 * diagnostic that quotes the request URL cannot leak userinfo, path or query
 * into the attempt or the model-visible sentence (#2114 security review).
 * Other origins are diagnostic facts and stay untouched. */
function originOnlyText(text: string, origin: string | undefined): string {
  if (!origin) return text;
  return text.replace(/https?:\/\/[^\s"'<>)]+/g, (candidate) => {
    try { return new URL(candidate).origin === origin ? origin : candidate; }
    catch { return candidate; }
  });
}

/** Only the bundled provider envelope supplies endpoint attribution. Legacy text
 * remains classifiable as 429, but cannot trip endpoint-wide 406 suppression. */
export function sourceHttpFailure(message: string): (NonNullable<McpAttempt["upstream"]> & { retryAfterMs?: number }) | undefined {
  const raw = message.match(/SOURCE_HTTP_ERROR:(\{[^\n]*?\})/);
  if (!raw) return undefined;
  try {
    const value = JSON.parse(raw[1]!) as Record<string, unknown>;
    if (!Number.isInteger(value.statusCode) || Number(value.statusCode) < 400 || Number(value.statusCode) > 599
      || typeof value.endpoint !== "string" || !["endpoint", "request", "unknown"].includes(String(value.failureScope))) return undefined;
    const endpoint = new URL(value.endpoint);
    if (!["https:", "http:"].includes(endpoint.protocol)) return undefined;
    const retry = value.retryAfterMs;
    return { statusCode: Number(value.statusCode), endpoint: endpoint.origin,
      failureScope: value.failureScope as "endpoint" | "request" | "unknown",
      ...(typeof retry === "number" && Number.isFinite(retry) && retry >= 0 ? { retryAfterMs: retry } : {}) };
  } catch { return undefined; }
}

/** The raised-transport marker the bundled gateway emits (#1747). Only the
 * endpoint, the method and the timeout budget are trusted from it; classification
 * still comes from `failureKind`/`exception`, never from key-name substring luck. */
export function sourceTransportFailure(message: string): (NonNullable<McpFailureEnvelope> & { endpoint: string }) | undefined {
  const raw = message.match(/SOURCE_TRANSPORT_ERROR:(\{[^\n]*?\})/);
  if (!raw) return undefined;
  let value: Record<string, unknown>;
  try { value = JSON.parse(raw[1]!) as Record<string, unknown>; } catch { return undefined; }
  const exception = typeof value.exception === "string" ? value.exception : "<unknown>";
  if (typeof value.endpoint !== "string") return undefined;
  let endpoint: URL;
  try { endpoint = new URL(value.endpoint); } catch { return undefined; }
  if (!["https:", "http:"].includes(endpoint.protocol)) return undefined;
  const budget = typeof value.budgetS === "number" && Number.isFinite(value.budgetS) ? value.budgetS : undefined;
  const timedOut = /timeout/i.test(exception);
  const method = failureMethod(value.method);
  return {
    ...failureEnvelope("transport", {
      exception,
      failureKind: timedOut ? "timeout" : "unreachable",
      ...(timedOut && budget !== undefined ? { budgetS: budget } : {}),
      ...(method ? { method } : {}),
      ...(typeof value.phase === "string" ? { phase: value.phase } : {}),
    }),
    endpoint: endpoint.origin,
    failureScope: "unknown",
  };
}

/** Coerce an unvalidated `structuredContent` failure payload into an envelope.
 * A third-party server that sends nothing shaped like this gets `undefined` and
 * falls back to text classification. */
export function readFailureEnvelope(value: unknown): McpFailureEnvelope | undefined {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return undefined;
  const record = value as Record<string, unknown>;
  if (record.ok !== false || typeof record.kind !== "string") return undefined;
  const string = (key: string) => typeof record[key] === "string" ? record[key] as string : undefined;
  const integer = (key: string) => Number.isInteger(record[key]) ? record[key] as number : undefined;
  const scope = string("failureScope");
  const method = failureMethod(record.method);
  return {
    ok: false,
    ...(integer("version") !== undefined ? { version: integer("version") } : {}),
    kind: record.kind,
    ...(string("failureKind") !== undefined ? { failureKind: string("failureKind") } : {}),
    ...(integer("statusCode") !== undefined ? { statusCode: integer("statusCode") } : {}),
    ...(failureOrigin(record.endpoint) !== undefined ? { endpoint: failureOrigin(record.endpoint) } : {}),
    ...(scope === "endpoint" || scope === "request" || scope === "unknown" ? { failureScope: scope } : {}),
    ...(integer("retryAfterMs") !== undefined ? { retryAfterMs: integer("retryAfterMs") } : {}),
    ...(string("exception") !== undefined ? { exception: string("exception") } : {}),
    ...(method ? { method } : {}),
    ...(string("phase") !== undefined ? { phase: string("phase") } : {}),
    ...(typeof record.budgetS === "number" && Number.isFinite(record.budgetS) ? { budgetS: record.budgetS as number } : {}),
    ...(string("toolId") !== undefined ? { toolId: string("toolId") } : {}),
    ...(string("message") !== undefined ? { message: string("message") } : {}),
    records: Array.isArray(record.records) ? record.records as JsonValue[] : [],
    untrusted: true,
  };
}

function failureOrigin(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  try {
    const url = new URL(value);
    return ["http:", "https:"].includes(url.protocol) ? url.origin : undefined;
  } catch { return undefined; }
}

/** An HTTP method token only; an untrusted producer cannot store arbitrary text. */
function failureMethod(value: unknown): string | undefined {
  return typeof value === "string" && /^[A-Za-z]{1,16}$/.test(value) ? value.toUpperCase() : undefined;
}

/** Keep error blocks useful without reintroducing the credentials stripped
 * from legacy HTTP/transport diagnostics. Never mutate the server's payload. */
function safeFailureText(value: string): string {
  return redactLogText(value.replace(/SOURCE_(?:HTTP|TRANSPORT)_ERROR:(\{[^\n]*?\})/g, (marker, json: string) => {
    try {
      const facts = JSON.parse(json) as Record<string, JsonValue>;
      if (typeof facts.endpoint === "string") facts.endpoint = failureOrigin(facts.endpoint) ?? "[invalid endpoint]";
      return `${marker.slice(0, marker.indexOf(":"))}:${JSON.stringify(facts)}`;
    } catch { return marker; }
  }));
}

function safeFailureValue(value: JsonValue, depth = 0): JsonValue {
  if (typeof value === "string") return safeFailureText(value);
  if (value === null || typeof value !== "object") return value;
  if (depth >= 64) return "[max-depth]";
  if (Array.isArray(value)) return value.map(item => safeFailureValue(item, depth + 1));
  return Object.fromEntries(Object.entries(value).map(([key, item]) => [key,
    /^(?:authorization|cookie|api[-_]?key|(?:access|refresh)[-_]?token|token|password|secret)$/i.test(key)
      ? "[REDACTED]"
      : key === "endpoint"
        ? failureOrigin(item) ?? "[invalid endpoint]"
        : safeFailureValue(item, depth + 1),
  ]));
}

/** The per-attempt timeout budget and the budget a timeout envelope records (#2334).
 * `timeoutMs` is what the call is actually held to: the configured per-call
 * ceiling when one exists, otherwise the remaining invocation deadline. The
 * envelope's `budgetS` records the limit that actually bounded the call — the
 * ceiling unless the invocation deadline was tighter, a retry already narrowed
 * it, or no ceiling is configured — so pre-attempt bookkeeping drift can never
 * turn a 1 s ceiling into 0.999 s. */
export function mcpTimeoutBudgetMs(input: {
  remainingMs: number;
  executionTimeoutMs: number;
  toolCallTimeoutSeconds?: number;
  attemptNumber?: number;
}): { timeoutMs: number; budgetMs: number } {
  const ceiling = input.toolCallTimeoutSeconds !== undefined ? input.toolCallTimeoutSeconds * 1_000 : undefined;
  const timeoutMs = ceiling !== undefined ? Math.min(input.remainingMs, ceiling) : input.remainingMs;
  if (ceiling === undefined || (input.attemptNumber ?? 1) > 1 || input.executionTimeoutMs < ceiling) {
    return { timeoutMs, budgetMs: timeoutMs };
  }
  return { timeoutMs, budgetMs: ceiling };
}

/** The status an envelope stands for. Reads typed fields only, so a JSON key or
 * a class name cannot move a transport fault into the timeout bucket. */
export function statusForEnvelope(failure: McpFailureEnvelope): McpAttemptStatus {
  const statusCode = failure.statusCode;
  if (statusCode === 429) return "rate-limited";
  if (statusCode !== undefined && statusCode >= 500) return "server-error";
  // An endpoint-scoped HTTP 4xx is a provider answer, not a transport fault:
  // closing the shared stdio session or applying a transport retry policy to
  // a 404/406 would turn a semantic refusal into an outage (#1846 review F1).
  if (failure.kind === "http" && statusCode !== undefined && statusCode >= 400) return "semantic-error";
  const kind = (failure.failureKind ?? failure.kind).toLowerCase();
  if (kind.includes("timeout") || kind.includes("timed-out")) return "timeout";
  if (kind.includes("rate") || kind.includes("429")) return "rate-limited";
  if (kind.includes("transport") || kind.includes("unreachable") || kind.includes("refused")
    || kind.includes("connection") || kind.includes("dns")) return "transport-error";
  if (kind.includes("server") || kind.includes("upstream")) return "server-error";
  return "semantic-error";
}

function failureEnvelope(kind: string, facts: Omit<McpFailureEnvelope, "kind" | "ok" | "records" | "untrusted"> = {}): McpFailureEnvelope {
  return { ...facts, kind, ok: false, records: [], untrusted: true };
}

function errorCodeFor(status: McpAttemptStatus, message: string, failureScope?: "endpoint" | "request" | "unknown", failure?: McpFailureEnvelope): string {
  // Typed failures own their code too: a 404 mentioned in prose must not turn
  // a typed transport fault or 401 into a different recovery decision.
  const diagnostic = failure ? failure.kind === "http" && failure.statusCode !== undefined ? `HTTP ${failure.statusCode}` : "" : message;
  const lowered = diagnostic.toLowerCase();
  if (diagnostic.startsWith("RESPONSE_TOO_LARGE:")) return "RESPONSE_TOO_LARGE";
  if (lowered.includes("401") || lowered.includes("unauthorized")) return "UNAUTHORIZED";
  // A provider that classifies the failure as endpoint-wide is saying the
  // configured service is gone, not that the requested record is absent. Say so
  // instead of deriving NOT_FOUND from the status digits in the message (#1049).
  if (failureScope === "endpoint") return "ENDPOINT_UNAVAILABLE";
  if (lowered.includes("404") || lowered.includes("not found")) return "NOT_FOUND";
  return status.toUpperCase().replaceAll("-", "_");
}

function contentBlocks(result: Record<string, unknown>): { blocks: McpInvokeResponse["content"]; structured: JsonValue | undefined } {
  const blocks: McpInvokeResponse["content"] = [];
  const content = Array.isArray(result.content) ? result.content : [];
  for (const item of content) {
    if (typeof item !== "object" || item === null) continue;
    const record = item as Record<string, unknown>;
    if (record.type === "text" && typeof record.text === "string") {
      blocks.push({ text: record.text, type: "text" });
    } else if (record.type === "resource_link" && typeof record.uri === "string") {
      blocks.push({ type: "resource", uri: record.uri, ...(typeof record.mimeType === "string" ? { mimeType: record.mimeType } : {}) });
    } else {
      blocks.push({ type: "json", value: record as JsonValue });
    }
  }
  const structured = result.structuredContent !== undefined && result.structuredContent !== null
    ? (result.structuredContent as JsonValue)
    : undefined;
  return { blocks, structured };
}

/** A `tools/call` that completed with `isError: true`. It carries the result's
 * own content blocks and typed envelope so the error path can preserve them. */
export class ToolReportedError extends Error {
  readonly blocks: McpInvokeResponse["content"];
  readonly structured: JsonValue | undefined;
  readonly envelope: McpFailureEnvelope | undefined;
  /** The text a prose-only consumer reads: text blocks joined, else a default. */
  readonly text: string;

  constructor(blocks: McpInvokeResponse["content"], structured: JsonValue | undefined) {
    const text = blocks
      .map((block) => (block.type === "text" ? block.text : ""))
      .filter(Boolean)
      .map(safeFailureText)
      .join("\n");
    super(text || "MCP tool reported an error");
    this.name = "ToolReportedError";
    this.blocks = blocks.map(block => block.type === "text"
      ? { ...block, text: safeFailureText(block.text) }
      : block.type === "json"
        ? { ...block, value: safeFailureValue(block.value) }
        : { ...block, uri: redactLogText(block.uri) });
    this.structured = structured === undefined ? undefined : safeFailureValue(structured);
    this.envelope = readFailureEnvelope(this.structured);
    this.text = text;
  }
}

interface ServerSession {
  client: Client;
  proxySignature: string;
  configSignature: string;
  stderrTail?: StderrTail;
}

export interface McpNodeClientOptions {
  /** Data dir the API resolved; the provisioned gateway venv lives under `<dataDir>/envs`. */
  dataDir?: string;
  /** Interpreter lookup override (tests, or an embedder with its own layout). */
  resolvePython?: (env: NodeJS.ProcessEnv, dataDir?: string) => string;
}

export class McpNodeClient {
  private readonly sessions = new Map<string, ServerSession>();
  private readonly connecting = new Map<string, Promise<Client>>();
  private proxies: Record<string, ResolvedProxy> = {};

  constructor(
    private readonly loadConfig: () => ExtensionsConfigFile = loadExtensionsConfig,
    private readonly oauth?: McpOAuthManager,
    private readonly logger: OperationalLogger = apiLog,
    private readonly options: McpNodeClientOptions = {},
  ) {}

  private resolvePython(): string {
    return (this.options.resolvePython ?? resolveMcpPython)(process.env, this.options.dataDir);
  }

  sourceScope(serverId: string): string {
    const server = this.currentConfig().servers[serverId];
    const stableMap = (value: Record<string, string> = {}) => Object.entries(value).sort(([a], [b]) => a.localeCompare(b));
    return createHash("sha256").update(JSON.stringify({ serverId, url: server?.url, command: server?.command,
      args: server?.args, cwd: server?.cwd, env: stableMap(server?.env), headers: stableMap(server?.headers),
      oauth: this.oauth?.credentialScope(serverId),
    })).digest("hex");
  }

  private currentConfig(): ExtensionsConfigFile {
    return this.loadConfig();
  }

  private proxySignature(serverId: string): string {
    return JSON.stringify(this.proxies[serverId] ?? null);
  }

  private async closeAll(reason: string): Promise<void> {
    await Promise.allSettled([...this.connecting.values()]);
    await Promise.allSettled([...this.sessions.keys()].map((serverId) => this.closeSession(serverId, reason)));
  }

  private async closeSession(serverId: string, reason: string): Promise<void> {
    const session = this.sessions.get(serverId);
    if (!session) return;
    this.sessions.delete(serverId);
    try {
      await session.client.close();
      this.logger.info("mcp_connection_closed", { reason, serverId });
    } catch (error) {
      this.logger.warn("mcp_connection_close_failed", {
        errorMessage: shortErrorMessage(error),
        reason,
        serverId,
        ...(session.stderrTail?.read() ? { stderrTail: session.stderrTail.read() } : {}),
      });
    }
  }

  private async session(serverId: string, server: McpServerEntry): Promise<Client> {
    const pending = this.connecting.get(serverId);
    if (pending) {
      await pending;
      return this.session(serverId, server);
    }
    const existing = this.sessions.get(serverId);
    const proxySignature = this.proxySignature(serverId);
    // Display and per-call deadline edits do not alter a wire connection or
    // justify aborting requests already admitted with their own deadlines.
    // Retain every other field, including authentication extensions.
    const configSignature = JSON.stringify(Object.fromEntries(Object.entries(server).filter(([field]) => !["name", "description", "timeoutSeconds", "toolCallTimeoutSeconds"].includes(field))));
    if (existing && existing.proxySignature === proxySignature && existing.configSignature === configSignature) return existing.client;
    const connection = this.connectSession(serverId, server, proxySignature, configSignature);
    this.connecting.set(serverId, connection);
    try { return await connection; }
    finally { this.connecting.delete(serverId); }
  }

  private async connectSession(serverId: string, server: McpServerEntry, proxySignature: string, configSignature: string): Promise<Client> {
    const existing = this.sessions.get(serverId);
    if (existing && existing.proxySignature === proxySignature && existing.configSignature === configSignature) return existing.client;
    const reason = !existing
      ? "initial"
      : existing.proxySignature !== proxySignature
        ? "proxy_changed"
        : "configuration_changed";
    if (existing) await this.closeSession(serverId, reason);

    // A bundled Python server needs the provisioned gateway venv. Resolve the
    // interpreter before the "started" record so both records name the
    // interpreter that was actually chosen (issue #952).
    const bundledPython = server.transport === "stdio" && Boolean(server.command)
      && (server.command === "python" || server.command === "python3")
      && server.args.some((arg) => arg.startsWith("sciencediscovery_gateway."));
    let resolvedPython: string | undefined;
    let pythonFailure: Error | undefined;
    if (bundledPython) {
      try {
        resolvedPython = this.resolvePython();
      } catch (error) {
        pythonFailure = error instanceof Error ? error : new Error(String(error));
      }
    }
    const started = Date.now();
    const connectionFields = {
      reason,
      serverId,
      transport: server.transport,
      ...proxyFields(this.proxies[serverId]),
      proxyApplied: proxyApplied(server, this.proxies[serverId]),
      ...(server.transport === "stdio"
        ? {
          command: server.command ? resolve(server.command).split(/[\\/]/).at(-1) : "",
          ...(bundledPython ? { python: resolvedPython ?? "unresolved" } : {}),
        }
        : endpointFields(server.url)),
    };
    this.logger.info("mcp_connection_started", connectionFields);
    const client = new Client({ name: "sciencediscovery-api", version: "1.0.0" });
    // A remote streamable HTTP server may complete its first handshake just
    // after 10 seconds. Keep the bound tied to the server timeout, but leave
    // enough headroom so a successful slow initialize is not discarded.
    const options = { timeout: Math.min(20_000, (server.toolCallTimeoutSeconds ?? 60) * 1_000) };
    let stderrTail: StderrTail | undefined;
    const connect = async (transport: Parameters<Client["connect"]>[0]): Promise<void> => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([
          client.connect(transport, options),
          new Promise<never>((_, reject) => {
            timer = setTimeout(() => reject(new Error("MCP connection timeout")), options.timeout);
          }),
        ]);
      } finally { if (timer) clearTimeout(timer); }
    };
    try {
      await this.oauth?.prepare(serverId, undefined, this.proxies[serverId]);
      const authorizedFetch = this.oauth?.fetchFor(serverId, this.proxies[serverId]);
      if (server.transport === "stdio") {
        if (!server.command) throw new Error(`MCP server '${serverId}' with stdio transport requires 'command'`);
        if (pythonFailure) throw pythonFailure;
        const command = bundledPython ? (resolvedPython ?? server.command) : server.command;
        const overlay = proxyEnvOverlay(this.proxies[serverId]);
        const env: Record<string, string> = { ...getDefaultEnvironment() };
        for (const [key, value] of Object.entries(server.env)) {
          if (!PROXY_ENV_VARS.includes(key as (typeof PROXY_ENV_VARS)[number])) env[key] = value;
        }
        Object.assign(env, overlay);
        Object.assign(env, directHostsOverlay(env, server.directEndpoints ?? []));
        // [mac-desktop] W26: StdioClientTransport's getDefaultEnvironment()
        // builds a MINIMAL env (HOME/PATH/USER/...) that drops the shell's
        // PYTHONDONTWRITEBYTECODE — the sixth bundle-write surface (W22 fixed
        // five). Bundled-python MCP servers import gateway sources straight
        // from the sealed .app; every .pyc written there breaks the codesign
        // seal and the next launch dies at amfid. Forward the guard whenever
        // the parent carries it (set by packagedEnv on darwin; absent on
        // win32 dev — no-op there).
        if (process.env.PYTHONDONTWRITEBYTECODE) env.PYTHONDONTWRITEBYTECODE = process.env.PYTHONDONTWRITEBYTECODE;
        // [D3 P3-4, W12 third strike] The frozen dispatcher's __file__ lives
        // inside the onedir's _internal/, so external_urls.py's parent-walk
        // no longer reaches the repository root where config/external-urls.json
        // ships (the venv rail's editable link used to provide that hop). The
        // spawn cwd is not the repo root either. Hand the bundled servers the
        // absolute config path so the URL authority works from any layout.
        if (bundledPython && !env.SCIENCE_AGENT_EXTERNAL_URLS_PATH) {
          const configured = process.env.SCIENCE_AGENT_EXTERNAL_URLS_PATH?.trim();
          const candidate = configured ?? resolve(repositoryRoot, "config", "external-urls.json");
          if (existsSync(candidate)) env.SCIENCE_AGENT_EXTERNAL_URLS_PATH = resolve(candidate);
        }
        const transport = new StdioClientTransport({
          args: server.args,
          command,
          ...(server.cwd ? { cwd: server.cwd } : {}),
          env,
          stderr: "pipe",
        });
        stderrTail = new StderrTail();
        transport.stderr?.on("data", (chunk) => stderrTail?.append(chunk));
        await connect(transport);
      } else if (server.transport === "sse") {
        if (!server.url) throw new Error(`MCP server '${serverId}' with sse transport requires 'url'`);
        await connect(new SSEClientTransport(new URL(server.url), {
          requestInit: { headers: server.headers },
          fetch: authorizedFetch ?? configuredMcpFetch(server.url, this.proxies[serverId]),
        }));
      } else {
        if (!server.url) throw new Error(`MCP server '${serverId}' with http transport requires 'url'`);
        await connect(new StreamableHTTPClientTransport(new URL(server.url), {
          requestInit: { headers: server.headers },
          fetch: authorizedFetch ?? configuredMcpFetch(server.url, this.proxies[serverId]),
        }));
      }
    } catch (error) {
      await client.close().catch(() => undefined);
      this.logger.error("mcp_connection_failed", {
        ...connectionFields,
        durationMs: Date.now() - started,
        errorMessage: shortErrorMessage(error),
        ...(stderrTail?.read() ? { stderrTail: stderrTail.read() } : {}),
      });
      throw error;
    }
    this.sessions.set(serverId, { client, configSignature, proxySignature, ...(stderrTail ? { stderrTail } : {}) });
    this.logger.info("mcp_connection_succeeded", {
      ...connectionFields,
      durationMs: Date.now() - started,
    });
    return client;
  }

  private async serverTools(serverId: string, server: McpServerEntry): Promise<McpCatalogTool[]> {
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const client = await this.session(serverId, server);
      const tools: McpCatalogTool[] = [];
      let cursor: string | undefined;
      const seen = new Set<string>();
      try {
        do {
          const page = await client.listTools(cursor ? { cursor } : {}, { timeout: 10_000 });
          for (const tool of page.tools) {
            const inputSchema = (tool.inputSchema ?? { properties: {}, type: "object" }) as Record<string, unknown>;
            const routing = effectiveRouting(server, tool.name);
            tools.push({
              ...(routing ? { annotations: { routing } } : {}),
              description: tool.description ?? tool.name,
              inputSchema,
              name: tool.name,
              schemaHash: createHash("sha256").update(JSON.stringify(inputSchema)).digest("hex"),
            });
          }
          cursor = page.nextCursor ?? undefined;
          if (tools.length > 1_000 || (cursor && seen.has(cursor))) throw new Error("MCP tool catalog pagination limit exceeded");
          if (cursor) seen.add(cursor);
        } while (cursor);
        tools.sort((a, b) => a.name.localeCompare(b.name));
        return tools;
      } catch (error) {
        const retryable = server.transport === "http" && attempt === 0 && error instanceof Error
          && ((error as Error & { code?: number }).code === ErrorCode.RequestTimeout || /timed out|timeout/i.test(error.message));
        if (!retryable) throw error;
        // A stateless streamable HTTP endpoint can time out on its first
        // post-initialize request after a successful handshake. Rebuild the
        // transport once; the second request is idempotent tools/list.
        await this.closeSession(serverId, "tools_list_timeout_retry");
      }
    }
    throw new Error("MCP tool catalog retry failed");
  }

  async catalog(_signal?: AbortSignal, proxies?: Record<string, ResolvedProxy>): Promise<McpCatalog> {
    if (proxies) this.proxies = { ...proxies };
    const started = Date.now();
    const config = this.currentConfig();
    for (const id of this.sessions.keys()) {
      if (!config.servers[id]?.enabled) await this.closeSession(id, "disabled_or_removed");
    }
    // connect to every enabled server concurrently — stdio spawns take
    // 1-2s each, and a serial loop made startup pay their sum. Per-server
    // failure semantics are unchanged: warn, drop the session, keep the rest.
    const entries = Object.entries(config.servers).sort(([a], [b]) => a.localeCompare(b));
    const collected: Array<McpCatalogServer | undefined> = await Promise.all(
      entries.map(async ([serverId, server]): Promise<McpCatalogServer | undefined> => {
        if (!server.enabled) return undefined;
      let tools: McpCatalogTool[] = [];
      let error: string | undefined;
      try {
        tools = await this.serverTools(serverId, server);
      } catch (cause) {
        error = cause instanceof Error ? cause.message : "MCP connection failed";
        const stderrTail = this.sessions.get(serverId)?.stderrTail?.read();
        this.logger.warn("mcp_catalog_server_failed", {
          errorMessage: shortErrorMessage(cause),
          serverId,
          ...(stderrTail ? { stderrTail } : {}),
          transport: server.transport,
        });
        // One broken server must not prevent healthy servers from
        // contributing; drop its session so the next catalog reconnects.
        await this.closeSession(serverId, "catalog_failed");
      }
      return {
        ...(error ? { error } : {}),
        ...(server.description ? { description: server.description } : {}),
        enabled: true,
        id: serverId,
        tools,
        transport: server.transport,
      };
    }));
    const servers: McpCatalogServer[] = collected.filter(
      (server): server is McpCatalogServer => server !== undefined,
    );
    const revision = createHash("sha256").update(JSON.stringify(servers)).digest("hex");
    this.logger.info("mcp_catalog_loaded", {
      durationMs: Date.now() - started,
      failedServerCount: servers.filter((server) => Boolean(server.error)).length,
      serverCount: servers.length,
      toolCount: servers.reduce((count, server) => count + server.tools.length, 0),
    });
    return { loadedAt: new Date().toISOString(), revision, servers };
  }

  async reload(proxies?: Record<string, ResolvedProxy>): Promise<McpCatalog> {
    if (proxies) {
      this.proxies = { ...proxies };
      this.logger.info("mcp_proxy_configuration_loaded", {
        directCount: Object.values(proxies).filter((proxy) => proxy.mode === "direct").length,
        environmentCount: Object.values(proxies).filter((proxy) => proxy.mode === "environment").length,
        serverCount: Object.keys(proxies).length,
        urlCount: Object.values(proxies).filter((proxy) => proxy.mode === "url").length,
      });
    }
    await this.closeAll("catalog_reload");
    return this.catalog();
  }

  async invoke(request: McpInvokeRequest, signal?: AbortSignal, onProgress?: (chunk: string) => void): Promise<McpInvokeResponse> {
    const started = Date.now();
    if (request.proxy) {
      // Self-healing: a proxy change (or restart that lost the overlays)
      // reconnects the server under the requested environment.
      const next = JSON.stringify(request.proxy);
      if (JSON.stringify(this.proxies[request.serverId] ?? null) !== next) {
        this.proxies = { ...this.proxies, [request.serverId]: request.proxy };
        this.logger.info("mcp_proxy_changed", {
          requestId: request.requestId,
          serverId: request.serverId,
          ...proxyFields(request.proxy),
        });
        await this.closeSession(request.serverId, "proxy_changed");
      }
    }
    const config = this.currentConfig();
    const server = config.servers[request.serverId];
    if (!server || !server.enabled) {
      throw Object.assign(new Error(`Unknown MCP server: ${request.serverId}`), { statusCode: 404 });
    }

    const policy = request.execution.retryPolicy;
    const maxResponseBytes = request.execution.maxResponseBytes ?? 5_000_000;
    const deadline = started + request.execution.timeoutMs;
    const attempts: McpAttempt[] = [];
    let finalError = "MCP tool failed";
    let finalStatus: McpAttemptStatus = "semantic-error";
    // A failed result may carry its own content blocks and typed envelope; keep
    // both so the error response is the server's failure, not a re-rendering.
    let finalBlocks: McpInvokeResponse["content"] | undefined;
    let finalStructured: JsonValue | undefined;
    let failure: McpFailureEnvelope | undefined;

    for (let attemptNumber = 1; attemptNumber <= policy.maxAttempts; attemptNumber += 1) {
      signal?.throwIfAborted();
      const attemptStartedAt = new Date().toISOString();
      const attemptStarted = Date.now();
      const remaining = deadline - attemptStarted;
      let retryAfterMs: number | undefined;
      let upstream: McpAttempt["upstream"];
      // Kept in attempt scope: the catch needs the budget the call was held
      // to put `budgetS` on a timeout envelope (#2114, #2334).
      let attemptBudgetS: number | undefined;
      failure = undefined;
      finalBlocks = undefined;
      finalStructured = undefined;
      if (remaining <= 0) {
        finalStatus = "timeout";
        finalError = "MCP invocation deadline exceeded (timeout)";
      } else {
        try {
          const client = await this.session(request.serverId, server);
          const budget = mcpTimeoutBudgetMs({
            attemptNumber,
            executionTimeoutMs: request.execution.timeoutMs,
            remainingMs: remaining,
            ...(server.toolCallTimeoutSeconds !== undefined ? { toolCallTimeoutSeconds: server.toolCallTimeoutSeconds } : {}),
          });
          const timeout = budget.timeoutMs;
          attemptBudgetS = budget.budgetMs / 1_000;
          const result = await client.callTool(
            { arguments: request.arguments as Record<string, unknown>, name: request.toolName },
            undefined,
            { ...(signal ? { signal } : {}), timeout,
              ...(onProgress ? { onprogress: (progress: { message?: string; progress: number; total?: number }) => {
                onProgress(`${progress.message ?? `Progress: ${progress.progress}${progress.total === undefined ? "" : `/${progress.total}`}`}\n`);
              } } : {}),
            },
          ) as Record<string, unknown>;
          const { blocks, structured } = contentBlocks(result);
          const responseBytes = Buffer.byteLength(JSON.stringify({ content: blocks, structuredContent: structured ?? null }), "utf8");
          if (responseBytes > maxResponseBytes) {
            throw new Error(`RESPONSE_TOO_LARGE: MCP response used ${responseBytes} bytes; limit is ${maxResponseBytes}`);
          }
          if (result.isError) {
            // A failed call is a result too: keep every block and any typed
            // envelope so the failure survives the boundary instead of being
            // re-derived from a flattened sentence (#1774).
            throw new ToolReportedError(blocks, structured);
          }
          attempts.push({
            attempt: attemptNumber,
            durationMs: Date.now() - attemptStarted,
            finishedAt: new Date().toISOString(),
            startedAt: attemptStartedAt,
            status: "succeeded",
          });
          return {
            attempts,
            content: blocks,
            durationMs: Date.now() - started,
            isError: false,
            requestId: request.requestId,
            serverId: request.serverId,
            ...(structured !== undefined ? { structuredContent: structured } : {}),
            toolName: request.toolName,
          };
        } catch (error) {
          signal?.throwIfAborted();
          const message = error instanceof Error ? error.message : String(error);
          const targetOrigin = server.transport === "stdio" ? undefined : serverOrigin(server);
          const reported = error instanceof ToolReportedError ? error : undefined;
          const envelope = reported?.envelope;
          // Only consult legacy markers when no structured contract arrived.
          const http = envelope ? undefined : sourceHttpFailure(message);
          const transport = envelope || http ? undefined : sourceTransportFailure(message);
          // `upstream` keeps its exact meaning: sanitized *HTTP* failure
          // metadata. A transport fault never gets one — source health treats
          // an upstream statusCode as a provider statement, and a synthesized
          // 0 would corrupt it. A typed HTTP envelope can supply one when a
          // third-party server sends no SOURCE_HTTP_ERROR text.
          upstream = http
            ? { endpoint: http.endpoint, statusCode: http.statusCode, failureScope: http.failureScope }
            : envelope?.kind === "http" && envelope.statusCode !== undefined && envelope.statusCode >= 400 && envelope.statusCode <= 599 && envelope.endpoint !== undefined
              ? {
                endpoint: envelope.endpoint,
                statusCode: envelope.statusCode,
                failureScope: envelope.failureScope ?? "unknown",
              }
              : undefined;
          const envelopeFailure = envelope ?? transport;
          const classified = envelopeFailure || http ? undefined : classifyError(error);
          finalStatus = http
            ? http.statusCode === 429 ? "rate-limited" : http.statusCode >= 500 ? "server-error" : "semantic-error"
            : envelopeFailure
              ? statusForEnvelope(envelopeFailure)
              : classified?.status ?? "semantic-error";
          failure = envelopeFailure;
          // A raised transport fault has no producer envelope. Synthesize one
          // from the error chain so the ledger keeps the class, the safe origin
          // and the method instead of collapsing to `SEMANTIC_ERROR` (#2114).
          if (!failure && !http && (classified?.status === "transport-error" || classified?.status === "timeout")) {
            failure = failureEnvelope("transport", {
              failureKind: classified.failureKind ?? (classified.status === "timeout" ? "timeout" : "transport"),
              ...(classified.exception ? { exception: classified.exception } : {}),
              ...(targetOrigin ? { endpoint: targetOrigin, method: "POST" } : {}),
              failureScope: "unknown",
              ...(classified.status === "timeout" && attemptBudgetS !== undefined
                ? { budgetS: attemptBudgetS }
                : {}),
            });
          }
          retryAfterMs = envelopeFailure ? envelopeFailure.retryAfterMs : http ? http.retryAfterMs : classified?.retryAfterMs;
          finalError = http
            ? `HTTP ${http.statusCode} from ${http.endpoint}`
            : reported && reported.text
              ? shortErrorMessage(originOnlyText(reported.text, targetOrigin), 1_000)
              : shortErrorMessage(originOnlyText(message, targetOrigin), 1_000);
          finalBlocks = reported ? reported.blocks : undefined;
          finalStructured = reported?.structured;
          onProgress?.(`Error: ${finalError}\n`);
          const stderrTail = this.sessions.get(request.serverId)?.stderrTail?.read();
          const level = finalStatus === "semantic-error" ? "debug" : "warn";
          this.logger[level]("mcp_invocation_attempt_failed", {
            attempt: attemptNumber,
            errorCode: errorCodeFor(finalStatus, finalError, upstream?.failureScope, failure),
            errorMessage: finalError,
            ...(upstream ? { endpoint: upstream.endpoint, statusCode: upstream.statusCode, failureScope: upstream.failureScope } : {}),
            retryDecision: request.execution.retryPolicy.maxAttempts === 1 ? "return-to-broker" : "policy",
            sessionId: request.context.sessionId, turnId: request.context.turnId, toolCallId: request.context.toolCallId,
            requestId: request.requestId,
            serverId: request.serverId,
            status: finalStatus,
            ...(stderrTail ? { stderrTail } : {}),
            toolName: request.toolName,
          });
          if (finalStatus === "transport-error" && !reported) {
            // A dead stdio subprocess or dropped connection: reconnect on retry.
            // A transport envelope the server itself reported (its upstream is
            // unreachable) comes from a healthy session; closing it would respawn
            // the bridge on every poll of a waiting source.
            await this.closeSession(request.serverId, "transport_error");
          }
        }
      }

      attempts.push({
        attempt: attemptNumber,
        durationMs: Date.now() - attemptStarted,
        errorCode: errorCodeFor(finalStatus, finalError, upstream?.failureScope, failure),
        errorMessage: finalError.slice(0, 1_000),
        ...(failure ? { failure } : {}),
        ...(upstream ? { upstream } : {}),
        finishedAt: new Date().toISOString(),
        ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
        startedAt: attemptStartedAt,
        status: finalStatus,
      });
      const retryable = policy.retryOn.includes(finalStatus as (typeof policy.retryOn)[number]) && attemptNumber < policy.maxAttempts;
      if (!retryable) break;
      const exponential = Math.min(policy.maxDelayMs, policy.initialDelayMs * policy.multiplier ** (attemptNumber - 1));
      let delayMs = policy.respectRetryAfter && retryAfterMs !== undefined ? retryAfterMs : exponential;
      delayMs *= 1 + (Math.random() * 2 - 1) * policy.jitterRatio;
      const remainingMs = Math.max(0, deadline - Date.now());
      if (delayMs <= 0 || delayMs >= remainingMs) break;
      this.logger.info("mcp_invocation_retry_scheduled", {
        attempt: attemptNumber,
        delayMs: Math.round(delayMs),
        requestId: request.requestId,
        serverId: request.serverId,
        status: finalStatus,
        toolName: request.toolName,
      });
      try { await sleep(delayMs, undefined, { signal }); }
      catch (error) { signal?.throwIfAborted(); throw error; }
    }

    return {
      attempts,
      content: finalBlocks ?? [{ text: finalError.slice(0, 1_000), type: "text" }],
      durationMs: Date.now() - started,
      isError: true,
      requestId: request.requestId,
      serverId: request.serverId,
      ...(finalStructured !== undefined ? { structuredContent: finalStructured } : {}),
      toolName: request.toolName,
    };
  }

  /** Close every cached session (shutdown hook). */
  async close(): Promise<void> {
    await this.closeAll("shutdown");
  }
}
