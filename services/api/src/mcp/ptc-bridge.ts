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

import { randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { chmod, mkdir, rm } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo, Socket } from "node:net";
import { join } from "node:path";

import { McpInputValidationError, McpInvocationError, type McpGovernanceBroker } from "@sciencediscovery/data-source";
import {
  isPtcToolAllowed,
  listPtcAllowedTools,
  ptcToolKey,
  type McpSourceRegistry,
  type PtcAllowedToolEntry,
} from "@sciencediscovery/mcp-sources";
import {
  DEFAULT_PTC_LIMITS,
  type JsonValue,
  type McpToolResult,
  type PermissionAction,
  type PermissionAuthorization,
  type PtcBridgeLimits,
} from "@sciencediscovery/schema";

/** Linux `sockaddr_un.sun_path` is 108 bytes including NUL; leave headroom. */
const MAX_UNIX_SOCKET_PATH_BYTES = 100;

export { DEFAULT_PTC_LIMITS, type PtcBridgeLimits };

export type PtcBridgeTransport =
  | { kind: "unix"; socketDir: string }
  | { kind: "tcp" };

export type PtcBridgeEndpoint =
  | { kind: "unix"; socketPath: string }
  | { kind: "tcp"; port: number; url: string };

export type PtcBridgeErrorCode =
  | "CALL_BUDGET_EXCEEDED"
  | "CANCELLED"
  | "CONCURRENCY_LIMIT_EXCEEDED"
  | "INTERNAL_ERROR"
  | "INVALID_INPUT"
  | "NOT_FOUND"
  | "PERMISSION_DENIED"
  | "REQUEST_TOO_LARGE"
  | "RESPONSE_BUDGET_EXCEEDED"
  | "TIMEOUT"
  | "TOKEN_EXPIRED"
  | "TOOL_NOT_ALLOWED"
  | "UNAUTHORIZED"
  | string;

export interface PtcBridgeErrorPayload {
  code: PtcBridgeErrorCode;
  invocationId?: string;
  message: string;
  retryAfterMs?: number;
  retryable: boolean;
}

export type PtcCallOutcome =
  | {
      cacheHit: boolean;
      invocationId: string;
      ok: true;
      result: McpToolResult;
    }
  | {
      error: PtcBridgeErrorPayload;
      ok: false;
    };

export interface PtcBridgeStats {
  callCount: number;
  usedCallUnits: number;
  closed: boolean;
  inFlight: number;
  maxCalls: number;
  maxTotalResponseBytes: number;
  responseBytes: number;
}

export interface PtcBridgeOptions {
  /** Pre-authorized connector grant covering the execution's read-only tools. */
  authorization?: PermissionAuthorization;
  /** Optional custom per-call authorization callback (overrides `authorization`). */
  authorize?: (
    action: PermissionAction,
    resource: string,
    summary: string,
    signal?: AbortSignal,
  ) => Promise<PermissionAuthorization | void>;
  broker: Pick<McpGovernanceBroker, "invoke">;
  /** Sources enabled for the session/run. */
  enabledSourceIds: readonly string[];
  /** Optional subset of `sourceId:toolId` keys approved on the consent card. */
  grantedToolKeys?: readonly string[];
  limits?: Partial<PtcBridgeLimits>;
  parentSubagentId?: string;
  /** Owning model-level `run_shell` toolCallId linked on every McpInvocation. */
  parentToolCallId: string;
  projectId: string;
  /** Optional explicit ID; defaults to a fresh random UUID. */
  ptcExecutionId?: string;
  registry: McpSourceRegistry;
  sessionId: string;
  /** Aborts all in-flight calls and tears down the bridge when the owning run stops. */
  signal?: AbortSignal;
  /** Explicit opt-out for silent reads. */
  suppressMemoryGraphMirror?: boolean;
  transport: PtcBridgeTransport;
  turnId: string;
}

export interface PtcBridgeHandle {
  allowedTools: PtcAllowedToolEntry[];
  close(): Promise<void>;
  endpoint: PtcBridgeEndpoint;
  ptcExecutionId: string;
  stats(): PtcBridgeStats;
  token: string;
}

class RequestBodyTooLargeError extends Error {
  constructor(maxBytes: number) {
    super(`PTC request body exceeds ${maxBytes} bytes`);
    this.name = "RequestBodyTooLargeError";
  }
}

class InvalidJsonError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "InvalidJsonError";
  }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function statusForErrorCode(code: PtcBridgeErrorCode): number {
  switch (code) {
    case "INVALID_INPUT":
      return 400;
    case "TOKEN_EXPIRED":
    case "UNAUTHORIZED":
      return 401;
    case "PERMISSION_DENIED":
    case "TOOL_NOT_ALLOWED":
      return 403;
    case "NOT_FOUND":
      return 404;
    case "REQUEST_TOO_LARGE":
    case "RESPONSE_BUDGET_EXCEEDED":
    case "RESPONSE_TOO_LARGE":
      return 413;
    case "CALL_BUDGET_EXCEEDED":
    case "CONCURRENCY_LIMIT_EXCEEDED":
    case "RATE_LIMITED":
    case "RATE_LIMIT_QUEUE_FULL":
    case "RATE_LIMIT_QUEUE_TIMEOUT":
    case "SOURCE_COOLDOWN":
      return 429;
    case "CANCELLED":
      return 499;
    case "TIMEOUT":
      return 504;
    default:
      return 502;
  }
}

function sendJson(response: ServerResponse, status: number, payload: unknown): void {
  if (response.writableEnded || response.destroyed) return;
  const body = JSON.stringify(payload);
  response.writeHead(status, {
    "cache-control": "no-store",
    "content-length": Buffer.byteLength(body),
    "content-type": "application/json; charset=utf-8",
  });
  response.end(body);
}

async function readJsonBody(request: IncomingMessage, maxBytes: number): Promise<unknown> {
  const chunks: Buffer[] = [];
  let totalBytes = 0;
  for await (const chunk of request) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    totalBytes += buffer.length;
    if (totalBytes > maxBytes) {
      throw new RequestBodyTooLargeError(maxBytes);
    }
    chunks.push(buffer);
  }
  const raw = Buffer.concat(chunks).toString("utf8").trim();
  if (!raw) throw new InvalidJsonError("Request body must be a JSON object");
  try {
    return JSON.parse(raw) as unknown;
  } catch {
    throw new InvalidJsonError("Request body is not valid JSON");
  }
}

function normalizeLimits(overrides: Partial<PtcBridgeLimits> | undefined): PtcBridgeLimits {
  const limits: PtcBridgeLimits = { ...DEFAULT_PTC_LIMITS, ...overrides };
  for (const [key, value] of Object.entries(limits)) {
    if (!Number.isInteger(value) || value <= 0) {
      throw new Error(`PTC limit ${key} must be a positive integer`);
    }
  }
  return limits;
}

function parseCallPayload(raw: unknown): { arguments: JsonValue; sourceId: string; toolId: string } | { error: string } {
  if (!isPlainObject(raw)) return { error: "Call payload must be a JSON object" };
  const sourceId = typeof raw.sourceId === "string" ? raw.sourceId.trim() : "";
  const toolId = typeof raw.toolId === "string" ? raw.toolId.trim() : "";
  if (!sourceId || !toolId) return { error: "sourceId and toolId must be non-empty strings" };
  const args = raw.arguments === undefined ? {} : raw.arguments;
  if (!isPlainObject(args)) return { error: "arguments must be a JSON object" };
  return { arguments: args as JsonValue, sourceId, toolId };
}

function nativeQueryOptions(schema: Record<string, unknown>) {
  const properties = schema.properties;
  if (!isPlainObject(properties) || !isPlainObject(properties.queries)
    || properties.queries.type !== "array") return undefined;
  const detail = properties.detail;
  const compactDetail = isPlainObject(detail) && Array.isArray(detail.enum) && detail.enum.includes("compact")
    ? detail : undefined;
  return { compactDetail };
}

// Reserve submitted queries before dispatch, including cache hits and partial failures.
function preparePtcInput(schema: Record<string, unknown>, input: JsonValue) {
  const options = nativeQueryOptions(schema);
  if (!options || !isPlainObject(input) || !Array.isArray(input.queries)) return { input, units: 1 };
  const units = Math.max(1, input.queries.length);
  if (units > 1 && input.detail === undefined && options.compactDetail) {
    return { input: { ...input, detail: "compact" }, units };
  }
  return { input, units };
}

function mapBrokerError(error: unknown, timedOut: boolean, executionAborted: boolean): PtcBridgeErrorPayload {
  const audit = error instanceof McpInvocationError ? { invocationId: error.invocation.id } : {};
  if (executionAborted) {
    return { ...audit, code: "CANCELLED", message: "PTC execution was cancelled", retryable: false };
  }
  if (timedOut) {
    return { ...audit, code: "TIMEOUT", message: "PTC tool invocation timed out", retryable: true };
  }
  if (error instanceof McpInputValidationError) {
    return { code: "INVALID_INPUT", message: error.message, retryable: false };
  }
  if (error instanceof McpInvocationError) {
    const invError = error.invocation.error;
    return {
      code: invError?.code ?? "INTERNAL_ERROR",
      invocationId: error.invocation.id,
      message: invError?.message ?? error.message,
      ...(invError?.retryAfterMs !== undefined ? { retryAfterMs: invError.retryAfterMs } : {}),
      retryable: invError?.retryable ?? false,
    };
  }
  if (error instanceof Error) {
    if (/permission|denied|unauthorized/i.test(error.message)) {
      return { code: "PERMISSION_DENIED", message: error.message, retryable: false };
    }
    if (/not enabled|not allowed/i.test(error.message)) {
      return { code: "TOOL_NOT_ALLOWED", message: error.message, retryable: false };
    }
    if (/invalid/i.test(error.message)) {
      return { code: "INVALID_INPUT", message: error.message, retryable: false };
    }
    return { code: "INTERNAL_ERROR", message: error.message, retryable: false };
  }
  return { code: "INTERNAL_ERROR", message: "PTC tool invocation failed", retryable: false };
}

function buildAuthorizeCallback(
  options: PtcBridgeOptions,
): (
  action: PermissionAction,
  resource: string,
  summary: string,
  signal?: AbortSignal,
) => Promise<PermissionAuthorization | void> {
  if (options.authorize) {
    return async (action, resource, summary, signal) => {
      if (action !== "connector") {
        throw new Error(`PTC bridge cannot authorize ${action} permission`);
      }
      return options.authorize!(action, resource, summary, signal);
    };
  }
  if (options.authorization) {
    const grant = options.authorization;
    return async (action) => {
      if (action !== "connector") {
        throw new Error(`PTC bridge cannot authorize ${action} permission`);
      }
      return grant;
    };
  }
  return async (action) => {
    throw new Error(`PTC execution has no pre-authorization for ${action}`);
  };
}

/**
 * Default short directory for per-execution PTC Unix domain sockets.
 * Keeps paths well under Linux's 108-byte `sun_path` limit.
 */
export function defaultPtcSocketDir(dataDir: string): string {
  return join(dataDir, "ptc");
}

/**
 * Start a governed per-execution HTTP/1.1 JSON bridge for Programmatic Tool
 * Calling (PTC).
 *
 * Uses a single protocol across platforms:
 * - Linux / Docker bubblewrap: Unix domain socket (`transport.kind === "unix"`)
 * - Windows direct / macOS Seatbelt loopback: `127.0.0.1:0` (`transport.kind === "tcp"`)
 *
 * Every request requires an exact CSPRNG Bearer token verified with
 * `timingSafeEqual`. Every invocation passes through `broker.invoke` with
 * `parentToolCallId`, `ptcExecutionId`, bounded budgets, and
 * bounded graph mirroring for registered tools by default.
 */
export async function startPtcBridge(options: PtcBridgeOptions): Promise<PtcBridgeHandle> {
  options.signal?.throwIfAborted();
  const limits = normalizeLimits(options.limits);
  const ptcExecutionId = options.ptcExecutionId ?? randomUUID();
  const token = randomBytes(32).toString("base64url");
  const expectedAuth = Buffer.from(`Bearer ${token}`);
  const deadlineMs = Date.now() + limits.executionTtlMs;

  const grantedSet = options.grantedToolKeys ? new Set(options.grantedToolKeys) : undefined;
  const allowedTools = listPtcAllowedTools(options.registry, options.enabledSourceIds)
    .filter((entry) => !grantedSet || grantedSet.has(ptcToolKey(entry.sourceId, entry.toolId)));
  // listPtcAllowedTools clones schemas. Only the PTC view has a conditional default.
  for (const tool of allowedTools) {
    const detail = nativeQueryOptions(tool.inputSchema)?.compactDetail;
    if (detail) {
      delete detail.default;
      detail.description = "Defaults to compact for multiple queries and full for a single query.";
    }
  }
  const allowedToolKeys = new Set(allowedTools.map((entry) => ptcToolKey(entry.sourceId, entry.toolId)));
  const allowedSourceIds = [...new Set(allowedTools.map((entry) => entry.sourceId))];
  const authorize = buildAuthorizeCallback(options);
  const suppressMemoryGraphMirror = options.suppressMemoryGraphMirror ?? false;
  let remainingRecords = limits.maxGraphRecords;
  let reservations = Promise.resolve();

  let socketPath: string | undefined;
  if (options.transport.kind === "unix") {
    await mkdir(options.transport.socketDir, { mode: 0o700, recursive: true });
    socketPath = join(options.transport.socketDir, `${ptcExecutionId.slice(0, 12)}.sock`);
    if (Buffer.byteLength(socketPath, "utf8") > MAX_UNIX_SOCKET_PATH_BYTES) {
      throw new Error(
        `PTC Unix socket path exceeds ${MAX_UNIX_SOCKET_PATH_BYTES} bytes (${Buffer.byteLength(socketPath, "utf8")})`,
      );
    }
    await rm(socketPath, { force: true });
  }

  let closed = false;
  let expired = false;
  let callCount = 0;
  let usedCallUnits = 0;
  let inFlight = 0;
  let responseBytes = 0;
  const executionAbort = new AbortController();
  const openSockets = new Set<Socket>();

  const checkAuth = (request: IncomingMessage, response: ServerResponse): boolean => {
    const provided = Buffer.from(request.headers.authorization ?? "");
    if (provided.length !== expectedAuth.length || !timingSafeEqual(provided, expectedAuth)) {
      sendJson(response, 401, {
        error: { code: "UNAUTHORIZED", message: "Missing or invalid PTC bearer token", retryable: false },
        ok: false,
      });
      return false;
    }
    if (closed || Date.now() >= deadlineMs) {
      expired = Date.now() >= deadlineMs;
      sendJson(response, 401, {
        error: {
          code: "TOKEN_EXPIRED",
          message: expired ? "PTC execution token has expired" : "PTC bridge is closed",
          retryable: false,
        },
        ok: false,
      });
      return false;
    }
    return true;
  };

  const executeOne = async (raw: unknown): Promise<PtcCallOutcome> => {
    if (closed || executionAbort.signal.aborted) {
      return {
        error: {
          code: expired ? "TOKEN_EXPIRED" : "CANCELLED",
          message: expired ? "PTC execution token has expired" : "PTC execution is closed",
          retryable: false,
        },
        ok: false,
      };
    }
    const parsed = parseCallPayload(raw);
    if ("error" in parsed) {
      return { error: { code: "INVALID_INPUT", message: parsed.error, retryable: false }, ok: false };
    }
    const key = ptcToolKey(parsed.sourceId, parsed.toolId);
    if (!allowedToolKeys.has(key)) {
      return {
        error: {
          code: "TOOL_NOT_ALLOWED",
          message: `Tool ${key} is not permitted in this PTC execution`,
          retryable: false,
        },
        ok: false,
      };
    }
    let schema: Record<string, unknown> | undefined;
    try {
      const tool = options.registry.getTool(parsed.sourceId, parsed.toolId);
      if (isPtcToolAllowed(parsed.sourceId, tool)) schema = tool.inputSchema;
    } catch {
      // A tool removed after authorization is no longer eligible.
    }
    if (!schema) {
      return {
        error: {
          code: "TOOL_NOT_ALLOWED",
          message: `Tool ${key} is not allowed by the PTC read-only policy`,
          retryable: false,
        },
        ok: false,
      };
    }
    const { input, units } = preparePtcInput(schema, parsed.arguments);
    const remaining = limits.maxCalls - usedCallUnits;
    if (units > remaining) {
      return {
        error: {
          code: "CALL_BUDGET_EXCEEDED",
          message: `PTC call requires ${units} units, ${remaining} of ${limits.maxCalls} remaining`,
          retryable: false,
        },
        ok: false,
      };
    }
    if (inFlight >= limits.maxConcurrency) {
      return {
        error: {
          code: "CONCURRENCY_LIMIT_EXCEEDED",
          message: `PTC execution exceeded maxConcurrency limit (${limits.maxConcurrency})`,
          retryable: true,
        },
        ok: false,
      };
    }
    callCount += 1;
    usedCallUnits += units;
    inFlight += 1;
    const childToolCallId = `${ptcExecutionId}:${callCount}`;

    const callAbort = new AbortController();
    // Order only the budget decisions, not the MCP calls or graph writes.
    // A rejected or unregistered call must also release its place in line.
    const previous = reservations;
    const slot = Promise.withResolvers<void>();
    reservations = slot.promise;
    const skipReservation = () => slot.resolve(previous);
    callAbort.signal.addEventListener("abort", skipReservation, { once: true });
    const reserveGraphRecords = async (count: number) => {
      await previous;
      callAbort.signal.throwIfAborted();
      const granted = Math.min(count, limits.maxGraphRecordsPerCall, remainingRecords);
      remainingRecords -= granted;
      slot.resolve();
      return granted;
    };

    let timedOut = false;
    const onParentAbort = () => callAbort.abort(executionAbort.signal.reason);
    executionAbort.signal.addEventListener("abort", onParentAbort, { once: true });
    if (executionAbort.signal.aborted) onParentAbort();
    const callTimer = setTimeout(() => {
      timedOut = true;
      callAbort.abort(new Error("PTC per-call timeout"));
    }, limits.perCallTimeoutMs);

    try {
      const invoked = await options.broker.invoke({
        allowedSourceIds,
        authorize,
        input,
        ...(options.parentSubagentId ? { parentSubagentId: options.parentSubagentId } : {}),
        parentToolCallId: options.parentToolCallId,
        projectId: options.projectId,
        ptcExecutionId,
        sessionId: options.sessionId,
        signal: callAbort.signal,
        sourceId: parsed.sourceId,
        suppressMemoryGraphMirror,
        reserveGraphRecords,
        toolCallId: childToolCallId,
        toolId: parsed.toolId,
        turnId: options.turnId,
      });
      const outcome: PtcCallOutcome = {
        cacheHit: invoked.invocation.cache.hit,
        invocationId: invoked.invocation.id,
        ok: true,
        result: invoked.result,
      };
      const serializedBytes = Buffer.byteLength(JSON.stringify(outcome), "utf8");
      if (responseBytes + serializedBytes > limits.maxTotalResponseBytes) {
        return {
          error: {
            code: "RESPONSE_BUDGET_EXCEEDED",
            invocationId: invoked.invocation.id,
            message: `PTC execution exceeded maxTotalResponseBytes limit (${limits.maxTotalResponseBytes})`,
            retryable: false,
          },
          ok: false,
        };
      }
      responseBytes += serializedBytes;
      return outcome;
    } catch (error) {
      return {
        error: mapBrokerError(error, timedOut, executionAbort.signal.aborted),
        ok: false,
      };
    } finally {
      callAbort.signal.removeEventListener("abort", skipReservation);
      skipReservation();
      clearTimeout(callTimer);
      executionAbort.signal.removeEventListener("abort", onParentAbort);
      inFlight -= 1;
    }
  };

  const server: Server = createServer(async (request, response) => {
    try {
      if (!checkAuth(request, response)) return;
      const pathname = (request.url ?? "/").split("?")[0] ?? "/";
      if (request.method === "GET" && pathname === "/v1/tools") {
        sendJson(response, 200, {
          budgets: {
            executionTtlMs: limits.executionTtlMs,
            maxBatchSize: limits.maxBatchSize,
            maxCalls: limits.maxCalls,
            maxConcurrency: limits.maxConcurrency,
            maxGraphRecords: limits.maxGraphRecords,
            maxGraphRecordsPerCall: limits.maxGraphRecordsPerCall,
            maxTotalResponseBytes: limits.maxTotalResponseBytes,
            perCallTimeoutMs: limits.perCallTimeoutMs,
          },
          ok: true,
          ptcExecutionId,
          tools: allowedTools,
        });
        return;
      }
      if (request.method === "POST" && pathname === "/v1/call") {
        const body = await readJsonBody(request, limits.maxRequestBodyBytes);
        const outcome = await executeOne(body);
        sendJson(response, outcome.ok ? 200 : statusForErrorCode(outcome.error.code), outcome);
        return;
      }
      if (request.method === "POST" && pathname === "/v1/batch") {
        const body = await readJsonBody(request, limits.maxRequestBodyBytes);
        if (!isPlainObject(body) || !Array.isArray(body.calls)) {
          sendJson(response, 400, {
            error: { code: "INVALID_INPUT", message: "calls must be an array", retryable: false },
            ok: false,
          });
          return;
        }
        const calls = body.calls;
        if (calls.length === 0 || calls.length > limits.maxBatchSize) {
          sendJson(response, 400, {
            error: {
              code: "INVALID_INPUT",
              message: `calls length must be between 1 and ${limits.maxBatchSize}`,
              retryable: false,
            },
            ok: false,
          });
          return;
        }
        const results = new Array<PtcCallOutcome>(calls.length);
        let nextIndex = 0;
        const workerCount = Math.min(limits.maxConcurrency, calls.length);
        const runWorker = async () => {
          while (nextIndex < calls.length) {
            const current = nextIndex;
            nextIndex += 1;
            results[current] = await executeOne(calls[current]);
          }
        };
        await Promise.all(Array.from({ length: workerCount }, () => runWorker()));
        sendJson(response, 200, { ok: true, results });
        return;
      }
      sendJson(response, 404, {
        error: { code: "NOT_FOUND", message: `Unknown PTC route: ${request.method ?? ""} ${pathname}`, retryable: false },
        ok: false,
      });
    } catch (error) {
      if (error instanceof RequestBodyTooLargeError) {
        sendJson(response, 413, {
          error: { code: "REQUEST_TOO_LARGE", message: error.message, retryable: false },
          ok: false,
        });
        return;
      }
      if (error instanceof InvalidJsonError) {
        sendJson(response, 400, {
          error: { code: "INVALID_INPUT", message: error.message, retryable: false },
          ok: false,
        });
        return;
      }
      sendJson(response, 500, {
        error: { code: "INTERNAL_ERROR", message: "Unexpected PTC bridge error", retryable: false },
        ok: false,
      });
    }
  });

  server.on("connection", (socket) => {
    openSockets.add(socket);
    socket.once("close", () => openSockets.delete(socket));
  });

  let closePromise: Promise<void> | undefined;
  const close = (): Promise<void> => {
    if (closePromise) return closePromise;
    closed = true;
    clearTimeout(ttlTimer);
    options.signal?.removeEventListener("abort", onSignalAbort);
    executionAbort.abort(new Error("PTC bridge closed"));
    for (const socket of openSockets) socket.destroy();
    closePromise = (async () => {
      if (server.listening) {
        await new Promise<void>((resolveClose) => {
          server.close(() => resolveClose());
        });
      }
      if (socketPath) {
        await rm(socketPath, { force: true }).catch(() => undefined);
      }
    })();
    return closePromise;
  };

  const onSignalAbort = () => { void close(); };
  options.signal?.addEventListener("abort", onSignalAbort, { once: true });
  const ttlTimer = setTimeout(() => {
    expired = true;
    void close();
  }, limits.executionTtlMs);
  ttlTimer.unref?.();

  try {
    await new Promise<void>((resolveListen, rejectListen) => {
      const onError = (error: Error) => {
        server.removeListener("listening", onListening);
        rejectListen(error);
      };
      const onListening = () => {
        server.removeListener("error", onError);
        resolveListen();
      };
      server.once("error", onError);
      server.once("listening", onListening);
      if (socketPath) server.listen(socketPath);
      else server.listen(0, "127.0.0.1");
    });
    if (socketPath) {
      await chmod(socketPath, 0o600);
    }
  } catch (error) {
    await close();
    throw error;
  }

  const endpoint: PtcBridgeEndpoint = socketPath
    ? { kind: "unix", socketPath }
    : (() => {
        const address = server.address() as AddressInfo;
        return { kind: "tcp", port: address.port, url: `http://127.0.0.1:${address.port}` };
      })();

  return {
    allowedTools,
    close,
    endpoint,
    ptcExecutionId,
    stats: () => ({
      callCount,
      usedCallUnits,
      closed,
      inFlight,
      maxCalls: limits.maxCalls,
      maxTotalResponseBytes: limits.maxTotalResponseBytes,
      responseBytes,
    }),
    token,
  };
}
