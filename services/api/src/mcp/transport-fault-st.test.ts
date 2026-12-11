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
 * MCP transport faults through the started API (#2091 M01, M02, M03).
 *
 * The API is booted for real, a custom MCP server is registered through the
 * public configuration route, and every call goes through the Inspector route
 * that the desktop uses. The MCP server itself is a local HTTP fault server this
 * file owns, so the classes below are produced on purpose and counted on the
 * server side — no public provider is involved.
 *
 * The assertion surface is the invocation ledger the route persists and the
 * model-visible projection of the same record: what a user or the Agent sees,
 * not that an exception was thrown.
 */
import { createTest } from "../../../../test/support/tagged/compat.mjs";
const { test } = createTest(import.meta.url, { tags: ["category:st", "os:linux", "arch:amd64", "arch:arm64", "model:mock", "isolation:fresh"] });
import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { createApiServer, closeApiServer } from "../http/index.js";
import type { ServerConfig } from "../bootstrap/config.js";
import { watchDataDirQuiet } from "../testing/data-dir-quiet.js";
import { cleanupTempDir } from "../testing/temp-dir.js";

type Mode = "ok" | "delay" | "close" | "typed" | "text";

/** A local MCP server over HTTP: initialize and tools/list always answer, and
 *  `tools/call` behaves as the current case asked. Every arrival is counted, so
 *  the retry and reconnection claims are checked on the server side. */
function faultServer() {
  const state = { calls: 0, initializations: 0, lists: 0, releases: [] as Array<() => void> };
  let mode: Mode = "ok";
  let script: Mode[] = [];
  const server = createServer(async (request, response) => {
    if (request.method === "DELETE") { response.writeHead(200); response.end(); return; }
    if (request.method !== "POST") { response.writeHead(405); response.end(); return; }
    let raw = ""; for await (const part of request) raw += String(part);
    const rpc = raw ? JSON.parse(raw) as { id?: unknown; method?: string; params?: any } : {};
    if (rpc.id === undefined) { response.writeHead(202); response.end(); return; }
    if (rpc.method === "initialize") {
      state.initializations += 1;
      response.writeHead(200, { "content-type": "application/json", "mcp-session-id": "fault-session" });
      response.end(JSON.stringify({ jsonrpc: "2.0", id: rpc.id, result: {
        protocolVersion: rpc.params?.protocolVersion, capabilities: { tools: {} },
        serverInfo: { name: "Fault server", version: "1" } } }));
      return;
    }
    if (rpc.method === "tools/list") {
      state.lists += 1;
      response.writeHead(200, { "content-type": "application/json", "mcp-session-id": "fault-session" });
      response.end(JSON.stringify({ jsonrpc: "2.0", id: rpc.id, result: { tools: [
        { name: "fault_tool", inputSchema: { type: "object" } } ] } }));
      return;
    }
    if (rpc.method !== "tools/call") { response.writeHead(400); response.end(); return; }
    state.calls += 1;
    const step = script.length ? script.shift()! : mode;
    if (step === "close") { request.socket.destroy(); return; }
    if (step === "delay") {
      // Hold the answer past the client's deadline, then answer anyway: the
      // client must have already decided by class, not by the late arrival.
      await new Promise<void>((release) => { state.releases.push(release); });
      if (!response.destroyed) { response.writeHead(200, { "content-type": "application/json" }); response.end("{}"); }
      return;
    }
    if (step === "typed") {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ jsonrpc: "2.0", id: rpc.id, result: {
        isError: true,
        content: [{ type: "text", text: "request timed out after 30 s" }],
        structuredContent: { ok: false, version: 1, kind: "transport", failureKind: "refused",
          exception: "ECONNREFUSED", duration: 7, records: [], untrusted: true },
      } }));
      return;
    }
    if (step === "text") {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ jsonrpc: "2.0", id: rpc.id, result: {
        isError: true, content: [{ type: "text", text: "provider rejected the request: bad input" }],
      } }));
      return;
    }
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify({ jsonrpc: "2.0", id: rpc.id, result: {
      content: [{ type: "text", text: "done" }], structuredContent: { records: [{ id: 1 }] } } }));
  });
  return { state, server, setMode: (next: Mode) => { mode = next; },
    script: (steps: Mode[]) => { script = [...steps]; },
    release: () => { for (const release of state.releases.splice(0)) release(); } };
}

async function fixture(context: { after: (fn: () => Promise<void>) => void }) {
  const root = await mkdtemp(resolve(tmpdir(), "mcp-transport-st-"));
  const fault = faultServer();
  await new Promise<void>((done) => fault.server.listen(0, "127.0.0.1", done));
  const faultOrigin = `http://127.0.0.1:${(fault.server.address() as AddressInfo).port}`;
  const config: ServerConfig = {
    sampleSession: false, authToken: "test-token", dataDir: root, host: "127.0.0.1", port: 0,
    gatewayIdleTimeoutMs: 240_000, gatewayTurnTimeoutMs: 0, kernelIdleTimeoutMs: 0,
    modelCatalogPath: resolve(root, "absent.json"), paperPythonPath: resolve(root, "no-python"),
    paperWorkerPath: resolve(root, "no-worker"), permissionWaitTimeoutMs: 0,
    runnerExecTimeoutMs: 0, runnerMaxOutputBytes: 1_000_000, runnerMaxWorkspaceBytes: 10_737_418_240,
    runnerToken: "runner-test-token", runnerUrl: "http://127.0.0.1:1",
    sshConfigPath: resolve(root, "ssh-config"), staticDir: resolve(root, "no-web"),
    workspaceUpload: { maxFileBytes: 1_000_000, maxRequestBytes: 10_000_000, maxWorkspaceBytes: 10_737_418_240 },
    memoryGraph: { url: "http://127.0.0.1:1", internalToken: "test" },
    evolve: { url: "http://127.0.0.1:1", internalToken: "test" },
  };
  // The real MCP transport: this file is the one place that must reach a
  // server, so the offline fixture used by the other API tests is not passed here.
  const server = createApiServer(config);
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  context.after(async () => {
    fault.release();
    // The close must leave the data directory quiet: the cleanup below removes
    // it immediately, and a write landing between the two is what produced the
    // `ENOTEMPTY` this suite used to report (#2365). The watcher is started
    // before the close so nothing it needs is missed.
    const quiet = watchDataDirQuiet(root);
    try {
      await closeApiServer(server);
      quiet.markQuiet();
      await quiet.assertQuiet();
    } finally {
      // Everything is released even when the quiet assertion fails, so a
      // violation names its writer instead of leaking the fault server or the
      // directory into the next case.
      quiet.stop();
      fault.server.closeAllConnections();
      await new Promise<void>((done) => fault.server.close(() => done()));
      // Best-effort: a leftover is a warning that names the directory, never a
      // failed case and never a red ST job for an unrelated pull request.
      await cleanupTempDir(root, { label: "transport-fault-st dataDir" });
    }
  });
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const call = async (path: string, init: RequestInit = {}) => {
    const response = await fetch(`${origin}${path}`, {
      ...init, headers: { authorization: "Bearer test-token", ...(init.headers ?? {}) },
    });
    const text = await response.text();
    return { status: response.status, body: text ? JSON.parse(text) as any : {} };
  };
  const ok = async (path: string, init: RequestInit = {}) => {
    const result = await call(path, init);
    assert.ok(result.status < 400, `${path}: ${result.status} ${JSON.stringify(result.body)}`);
    return result.body;
  };
  const json = { "content-type": "application/json" };
  const project = await ok("/api/projects", { method: "POST", headers: json, body: JSON.stringify({ name: "MCP 故障" }) }) as { id: string; firstSession: { id: string } };
  const save = async (body: Record<string, unknown>) => await ok("/api/mcp/servers", { method: "POST", headers: json, body: JSON.stringify(body) }) as { id: string };
  const inspect = async (serverId: string, sessionId: string) =>
    await call(`/api/mcp/servers/${serverId}/inspect`, { method: "POST", headers: json, body: JSON.stringify({ sessionId, toolName: "fault_tool", input: {} }) });
  const ledger = async (sessionId: string, invocationId: string) =>
    await ok(`/api/sessions/${sessionId}/mcp/invocations/${invocationId}`) as any;
  return { call, ok, save, inspect, ledger, project, fault, faultOrigin };
}


/** Register the fault server and let the API discover its tool. */
async function registered(f: Awaited<ReturnType<typeof fixture>>, url = f.faultOrigin) {
  const saved = await f.save({ name: "Fault server", transport: "http", url: `${url}/mcp`, enabled: true });
  await f.ok(`/api/mcp/servers/${saved.id}/test`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
  await ready(f, saved.id);
  return saved.id;
}

/** Wait for the **catalog** status the call path reads, not the configuration
 *  store's last test answer: the broker gates on `catalog.getStatus`. */
async function ready(f: Awaited<ReturnType<typeof fixture>>, serverId: string) {
  await f.ok("/api/mcp/sources/reload", { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    const sources = await f.ok("/api/mcp/sources") as Array<{ manifest: { id: string; transport?: { mcpServerId?: string } }; status: { status: string; error?: string } }>;
    const entry = sources.find((source) => source.manifest.transport?.mcpServerId === serverId);
    if (entry?.status.status === "ready") return;
    await new Promise((done) => setTimeout(done, 25));
  }
  throw new Error(`the catalog never reported ${serverId} ready`);
}

test("M01 (#2114): a refused transport is recorded as a transport error", async (context) => {
  const f = await fixture(context);
  const serverId = await registered(f);
  await new Promise<void>((done) => { f.fault.server.close(() => done()); f.fault.server.closeAllConnections(); });
  const result = await f.inspect(serverId, f.project.firstSession.id);
  assert.equal(result.status, 200, "the Inspector answers a failed call rather than throwing");
  assert.equal(result.body.ok, false, "the call is a failure the reader can see");
  const record = await f.ledger(f.project.firstSession.id, result.body.invocationId);
  assert.equal(record.status, "failed");
  assert.equal(record.error.code, "UPSTREAM_UNAVAILABLE");
  assert.equal(record.error.upstreamCode, "TRANSPORT_ERROR",
    "the invocation error distinguishes an unreachable server from a semantic rejection");
  assert.equal(record.attempts.length, 1, "one attempt is recorded, so the call was made");
  const attempt = record.attempts[0];
  assert.equal(attempt.status, "transport-error");
  assert.equal(attempt.errorCode, "TRANSPORT_ERROR");
  assert.equal(attempt.errorMessage, "fetch failed");
  assert.equal(attempt.upstream, undefined, "a transport fault carries no provider status");
  assert.equal(attempt.failure?.kind, "transport");
  assert.equal(attempt.failure?.failureKind, "refused");
  assert.equal(attempt.failure?.exception, "ECONNREFUSED");
  assert.equal(attempt.failure?.endpoint, f.faultOrigin, "the envelope keeps only the origin");
  assert.equal(attempt.failure?.method, "POST");
  assert.equal(attempt.failure?.failureScope, "unknown");
  assert.equal(attempt.failure?.budgetS, undefined, "only a timeout carries a budget");
  assert.doesNotMatch(JSON.stringify(attempt), /\/mcp/, "the configured path never reaches the record");
  assert.equal(record.resultCount, 0);
});

test("M01 (#2114): a peer that drops mid-call is recorded as a transport error", async (context) => {
  const f = await fixture(context);
  const serverId = await registered(f);
  f.fault.script(["close"]);
  const result = await f.inspect(serverId, f.project.firstSession.id);
  const record = await f.ledger(f.project.firstSession.id, result.body.invocationId);
  assert.equal(record.attempts.length, 1);
  const attempt = record.attempts[0];
  assert.equal(attempt.status, "transport-error",
    "a dropped socket is an outage, exactly like a refused port");
  assert.equal(attempt.errorCode, "TRANSPORT_ERROR");
  assert.equal(record.error.upstreamCode, "TRANSPORT_ERROR");
  assert.equal(attempt.failure?.kind, "transport");
  assert.equal(attempt.failure?.failureKind, "connection");
  assert.equal(attempt.failure?.endpoint, f.faultOrigin);
  assert.equal(attempt.failure?.method, "POST");
  assert.equal(attempt.failure?.budgetS, undefined);
});

test("M01: an unresolvable host is reported by the connection test without a call", async (context) => {
  const f = await fixture(context);
  const serverId = await registered(f);
  await f.ok(`/api/mcp/servers/${serverId}`, { method: "PUT", headers: { "content-type": "application/json" },
    body: JSON.stringify({ name: "Fault server", transport: "http", url: "http://mcp-fault.invalid/mcp", enabled: true }) });
  const tested = await f.ok(`/api/mcp/servers/${serverId}/test`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
  assert.equal(tested.status, "error", "the connection test reports the host as unreachable");
  assert.ok(String(tested.error ?? "").length > 0, "and names a cause");
  assert.deepEqual(tested.tools, [], "the server offers no tools while the host does not resolve");
});

test("M01 (#2114): a read timeout keeps its budget in the typed envelope", async (context) => {
  const f = await fixture(context);
  const saved = await f.save({ name: "Slow server", transport: "http", url: `${f.faultOrigin}/mcp`, enabled: true, timeoutSeconds: 1 }) as { id: string; timeoutSeconds: number };
  assert.equal(saved.timeoutSeconds, 1, "the API saved the one-second deadline");
  await f.ok(`/api/mcp/servers/${saved.id}/test`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
  await ready(f, saved.id);
  f.fault.script(["delay"]);
  const result = await f.inspect(saved.id, f.project.firstSession.id);
  f.fault.release();
  const record = await f.ledger(f.project.firstSession.id, result.body.invocationId);
  const timeout = record.attempts.find((attempt: any) => attempt.status === "timeout");
  assert.ok(timeout, "the attempt is classified as a timeout");
  assert.equal(timeout.errorCode, "TIMEOUT");
  assert.equal(timeout.failure?.kind, "transport");
  assert.equal(timeout.failure?.failureKind, "timeout");
  assert.equal(f.fault.state.calls, 1, "the delayed tool call reached the server");
  // The attempt inherits the invocation deadline, which can have already spent time.
  const budget = timeout.failure?.budgetS;
  assert.ok(typeof budget === "number" && budget > 0 && budget <= saved.timeoutSeconds,
    `the timeout records a positive attempt budget within the saved deadline: ${budget}`);
  assert.equal(timeout.failure?.endpoint, f.faultOrigin);
  assert.equal(timeout.failure?.method, "POST");
  assert.doesNotMatch(JSON.stringify(timeout), /\/mcp/);
});

test("M02: a typed transport fault carrying a duration is not read as a timeout", async (context) => {
  const f = await fixture(context);
  const serverId = await registered(f);
  f.fault.script(["typed"]);
  const result = await f.inspect(serverId, f.project.firstSession.id);
  const record = await f.ledger(f.project.firstSession.id, result.body.invocationId);
  assert.equal(record.status, "failed");
  assert.notEqual(record.error.code, "TIMEOUT",
    "the typed kind decides, even though the prose says it timed out and the metadata carries a duration");
  assert.equal(record.attempts.some((attempt: any) => attempt.status === "timeout"), false,
    "no attempt is invented as a timeout");
  assert.equal(f.fault.state.calls, 1, "the call reached the server once");
});

test("M03: a typed failure keeps its kind and blocks for the reader", async (context) => {
  const f = await fixture(context);
  const serverId = await registered(f);
  f.fault.script(["typed"]);
  const result = await f.inspect(serverId, f.project.firstSession.id);
  assert.equal(result.body.ok, false);
  const raw = result.body.raw as { structuredContent?: { kind?: string; records?: unknown[] } } | undefined;
  assert.equal(raw?.structuredContent?.kind, "transport", "the typed envelope reaches the Inspector with its kind");
  assert.ok(Array.isArray(raw?.structuredContent?.records), "and with its record list");
  const record = await f.ledger(f.project.firstSession.id, result.body.invocationId);
  assert.equal(record.resultCount, 0, "a typed failure records no result count");
  // The typed facts survive in the raw payload, while the ledger message still
  // quotes the prose: the typed envelope does not yet drive the classification.
  assert.match(String(record.error?.message ?? ""), /timed out after 30 s/u,
    "pinned: the recorded sentence currently comes from the prose, not the typed kind");
});

test("M03: a text-only failure keeps the provider sentence as the fallback", async (context) => {
  const f = await fixture(context);
  const serverId = await registered(f);
  f.fault.script(["text"]);
  const result = await f.inspect(serverId, f.project.firstSession.id);
  assert.equal(result.body.ok, false);
  const record = await f.ledger(f.project.firstSession.id, result.body.invocationId);
  assert.equal(record.status, "failed");
  const sentence = String(record.error?.message ?? result.body.error ?? "");
  assert.match(sentence, /provider rejected the request/u, "the provider's own sentence is what the reader gets");
  assert.equal(record.resultCount, 0);
});
