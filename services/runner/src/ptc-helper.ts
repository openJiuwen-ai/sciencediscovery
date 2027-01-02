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

import { mkdir, rename, rm, writeFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { resolve } from "node:path";

import { DEFAULT_PTC_LIMITS, type SandboxKind, type SandboxPtcBridge } from "@sciencediscovery/schema";

/** Read-only mount prefix for the versioned `sd_tools` helper inside Linux bubblewrap. */
export const PTC_HELPER_MOUNT_PREFIX = "/opt/sciencediscovery-ptc";
/** Bind-mounted Unix domain socket path inside Linux bubblewrap. */
export const PTC_SOCKET_MOUNT_PATH = "/run/sciencediscovery/ptc.sock";

export const PTC_HELPER_VERSION = "3";

// The bridge replies once all workers finish. Allow time for the final
// response (including a structured timeout) to reach the Python client.
const { maxBatchSize, maxConcurrency, perCallTimeoutMs } = DEFAULT_PTC_LIMITS;
const responseGraceSeconds = 5;
const batchRounds = Math.ceil(maxBatchSize / maxConcurrency);
const callTimeoutSeconds = Math.ceil(perCallTimeoutMs / 1000) + responseGraceSeconds;
const batchTimeoutSeconds = Math.ceil(batchRounds * perCallTimeoutMs / 1000) + responseGraceSeconds;

const SD_TOOLS_INIT_PY = String.raw`"""Governed Programmatic Tool Calling (PTC) client for ScienceDiscovery.

Pure stdlib Python client injected read-only via PYTHONPATH when a run_shell
execution has an authorized PTC bridge. Supports both Unix domain sockets
(Linux/Docker bubblewrap) and loopback HTTP (Windows direct / macOS Seatbelt).
"""

import http.client
import json
import os
import socket
import urllib.parse

__all__ = [
    "PtcToolError",
    "batch_call",
    "call_tool",
    "is_available",
    "list_tools",
]


class PtcToolError(RuntimeError):
    """Structured error returned by the governed PTC bridge."""

    def __init__(self, code, message, retryable=False, retry_after_ms=None, invocation_id=None):
        super().__init__("%s: %s" % (code, message))
        self.partial_results = []
        self.code = code
        self.message = message
        self.retryable = bool(retryable)
        self.retry_after_ms = retry_after_ms
        self.invocation_id = invocation_id


class _UnixHTTPConnection(http.client.HTTPConnection):
    def __init__(self, socket_path, timeout=60):
        super().__init__("localhost", timeout=timeout)
        self._socket_path = socket_path

    def connect(self):
        sock = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        sock.settimeout(self.timeout)
        sock.connect(self._socket_path)
        self.sock = sock


def is_available():
    """Return True when a governed PTC bridge is configured for this shell."""
    token = os.environ.get("SD_PTC_TOKEN", "")
    sock = os.environ.get("SD_PTC_SOCKET", "")
    url = os.environ.get("SD_PTC_URL", "")
    return bool(token and (sock or url))


def _require_config():
    token = os.environ.get("SD_PTC_TOKEN", "")
    socket_path = os.environ.get("SD_PTC_SOCKET", "")
    url = os.environ.get("SD_PTC_URL", "")
    if not token or not (socket_path or url):
        raise PtcToolError("PTC_UNAVAILABLE", "No governed PTC bridge is configured for this execution")
    return token, socket_path, url


def _request(method, path, payload=None, timeout=60):
    token, socket_path, url = _require_config()
    headers = {"Authorization": "Bearer " + token}
    body = None
    if payload is not None:
        body = json.dumps(payload).encode("utf-8")
        headers["Content-Type"] = "application/json"
        headers["Content-Length"] = str(len(body))
    if socket_path:
        conn = _UnixHTTPConnection(socket_path, timeout=timeout)
    else:
        parsed = urllib.parse.urlsplit(url)
        if parsed.scheme != "http" or parsed.hostname not in ("127.0.0.1", "localhost"):
            raise PtcToolError("PTC_INVALID_ENDPOINT", "Refusing non-loopback PTC endpoint")
        conn = http.client.HTTPConnection(parsed.hostname, parsed.port or 80, timeout=timeout)
    try:
        conn.request(method, path, body=body, headers=headers)
        response = conn.getresponse()
        raw = response.read().decode("utf-8", errors="replace")
    except (OSError, http.client.HTTPException) as error:
        raise PtcToolError("PTC_TRANSPORT_ERROR", str(error), retryable=True) from error
    finally:
        conn.close()
    try:
        data = json.loads(raw)
    except ValueError as error:
        raise PtcToolError("PTC_INVALID_RESPONSE", "Bridge returned non-JSON response") from error
    if not isinstance(data, dict):
        raise PtcToolError("PTC_INVALID_RESPONSE", "Expected a JSON object from the bridge")
    return response.status, data


def _raise_error(error):
    if not isinstance(error, dict):
        raise PtcToolError("INTERNAL_ERROR", "PTC call failed")
    raise PtcToolError(
        error.get("code", "INTERNAL_ERROR"),
        error.get("message", "PTC call failed"),
        retryable=error.get("retryable", False),
        retry_after_ms=error.get("retryAfterMs"),
        invocation_id=error.get("invocationId"),
    )


_batch_size = ${maxBatchSize}


def list_tools(timeout=30):
    """Return the read-only MCP tools authorized for this PTC execution."""
    status, data = _request("GET", "/v1/tools", timeout=timeout)
    if status != 200 or not data.get("ok"):
        _raise_error(data.get("error"))
    global _batch_size
    size = data.get("budgets", {}).get("maxBatchSize")
    if type(size) is int and size > 0:
        _batch_size = size
    return data.get("tools", [])


def call_tool(source_id, tool_id, arguments=None, timeout=${callTimeoutSeconds}):
    """Invoke one authorized read-only MCP tool through the PTC bridge."""
    payload = {
        "sourceId": source_id,
        "toolId": tool_id,
        "arguments": {} if arguments is None else arguments,
    }
    status, data = _request("POST", "/v1/call", payload=payload, timeout=timeout)
    if status != 200 or not data.get("ok"):
        _raise_error(data.get("error"))
    return data.get("result")


def _normalize_batch_item(item):
    if not isinstance(item, dict):
        raise PtcToolError("INVALID_INPUT", "Each batch call item must be a dict")
    return {
        "sourceId": item.get("sourceId", item.get("source_id", "")),
        "toolId": item.get("toolId", item.get("tool_id", "")),
        "arguments": {} if item.get("arguments") is None else item.get("arguments"),
    }


def batch_call(calls, timeout=${batchTimeoutSeconds}):
    """Return one outcome per input in order, splitting large batches automatically.

    Each request uses the given timeout and shares the shell's execution budget.
    Individual failures stay in the list. A request failure stops dispatch and
    raises PtcToolError with earlier outcomes in partial_results.
    """
    items = [_normalize_batch_item(item) for item in calls]
    if not items:
        raise PtcToolError("INVALID_INPUT", "At least one batch call is required")
    size = _batch_size
    if len(items) > size:
        # Check all arguments before a later serialization failure can strand earlier calls.
        json.dumps(items)
    results = []
    for start in range(0, len(items), size):
        chunk = items[start:start + size]
        try:
            status, data = _request("POST", "/v1/batch", payload={"calls": chunk}, timeout=timeout)
            if status != 200 or not data.get("ok"):
                _raise_error(data.get("error"))
            outcomes = data.get("results")
            if not isinstance(outcomes, list) or len(outcomes) != len(chunk):
                raise PtcToolError("PTC_INVALID_RESPONSE", "Expected one result per batch item")
        except PtcToolError as error:
            error.partial_results = results
            raise
        results.extend(outcomes)
    return results
`;

const stagedHelpers = new Map<string, Promise<string>>();

/**
 * Materialize the read-only `sd_tools` helper package once per runner data
 * directory without ever touching managed `/opt/science-env` revisions.
 */
export function ensurePtcHelperDir(dataDir: string): Promise<string> {
  const cached = stagedHelpers.get(dataDir);
  if (cached) return cached;
  const pending = (async () => {
    const helperDir = resolve(dataDir, "runner-runtime", `ptc-helper-v${PTC_HELPER_VERSION}`);
    const packageDir = resolve(helperDir, "sd_tools");
    const target = resolve(packageDir, "__init__.py");
    await mkdir(packageDir, { mode: 0o755, recursive: true });
    const staging = `${target}.${randomUUID()}`;
    await writeFile(staging, SD_TOOLS_INIT_PY, { mode: 0o644 });
    try {
      await rename(staging, target);
    } catch (error) {
      await rm(staging, { force: true });
      throw error;
    }
    return helperDir;
  })();
  stagedHelpers.set(dataDir, pending);
  void pending.catch(() => stagedHelpers.delete(dataDir));
  return pending;
}

export interface SandboxPtcLaunch {
  /** bwrap bind args exposing `sd_tools` read-only and the UDS socket. */
  bindArgs: string[];
  /** Runner-owned environment variables (`SD_PTC_*`), applied after envProfile. */
  env: Record<string, string>;
  /** Host directory to expose read-only on Seatbelt profiles. */
  helperDir: string;
  /** Optional loopback port allowed on Seatbelt profiles. */
  port?: number;
  /** Directory to append to PYTHONPATH inside the execution environment. */
  pythonPath: string;
}

/**
 * Prepare platform-specific PTC bridge plumbing for one `run_shell` execution.
 *
 * - Linux/Docker bubblewrap requires `kind: "unix"` and bind-mounts the socket.
 * - macOS Seatbelt requires `kind: "tcp"` and grants only `localhost:<port>`.
 * - Windows direct execution requires `kind: "tcp"`.
 * - POSIX direct execution accepts either `"unix"` or `"tcp"`.
 */
export async function prepareSandboxPtc(
  dataDir: string,
  bridge: SandboxPtcBridge | undefined,
  sandbox: SandboxKind,
): Promise<SandboxPtcLaunch | undefined> {
  if (!bridge) return undefined;
  if (sandbox === "bubblewrap") {
    if (bridge.kind !== "unix") {
      throw new Error("PTC on Linux bubblewrap requires a Unix domain socket bridge");
    }
    const helperDir = await ensurePtcHelperDir(dataDir);
    return {
      bindArgs: [
        "--ro-bind", helperDir, PTC_HELPER_MOUNT_PREFIX,
        "--bind", bridge.socketPath, PTC_SOCKET_MOUNT_PATH,
      ],
      env: {
        SD_PTC_SOCKET: PTC_SOCKET_MOUNT_PATH,
        SD_PTC_TOKEN: bridge.token,
      },
      helperDir,
      pythonPath: PTC_HELPER_MOUNT_PREFIX,
    };
  }
  if (sandbox === "seatbelt") {
    if (bridge.kind !== "tcp") {
      throw new Error("PTC on macOS Seatbelt requires a loopback TCP bridge");
    }
    const helperDir = await ensurePtcHelperDir(dataDir);
    return {
      bindArgs: [],
      env: {
        SD_PTC_TOKEN: bridge.token,
        SD_PTC_URL: `http://127.0.0.1:${bridge.port}`,
      },
      helperDir,
      port: bridge.port,
      pythonPath: helperDir,
    };
  }
  // Direct execution (`sandbox === "none"`, Windows or POSIX).
  if (bridge.kind === "unix" && process.platform === "win32") {
    throw new Error("PTC on Windows direct execution requires a loopback TCP bridge");
  }
  const helperDir = await ensurePtcHelperDir(dataDir);
  return {
    bindArgs: [],
    env: bridge.kind === "unix"
      ? {
          SD_PTC_SOCKET: bridge.socketPath,
          SD_PTC_TOKEN: bridge.token,
        }
      : {
          SD_PTC_TOKEN: bridge.token,
          SD_PTC_URL: `http://127.0.0.1:${bridge.port}`,
        },
    helperDir,
    ...(bridge.kind === "tcp" ? { port: bridge.port } : {}),
    pythonPath: helperDir,
  };
}
