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
 * MCP recovery, result counts and the retention window through the started API (#2091 M04-M07, M08-ST).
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
import { mkdtemp, rm } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { toolGraphSpec } from "@sciencediscovery/schema";

import { createApiServer, closeApiServer } from "../http/index.js";
import type { ServerConfig } from "../bootstrap/config.js";

type Mode = "ok" | "delay" | "close" | "typed" | "text" | "http429" | "http500" | "http404";

/** A local MCP server over HTTP: initialize and tools/list always answer, and
 *  `tools/call` behaves as the current case asked. Every arrival is counted, so
 *  the retry and reconnection claims are checked on the server side. */
function faultServer() {
  const state = { calls: 0, initializations: 0, lists: 0, releases: [] as Array<() => void> };
  let mode: Mode = "ok";
  let script: Mode[] = [];
  // Per fixture, like `mode` and `script`: a module-level counter would make
  // one case's payload depend on another case's order.
  let recordCount = 1;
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
    if (step === "http429" || step === "http500" || step === "http404") {
      const status = step === "http429" ? 429 : step === "http500" ? 500 : 404;
      response.writeHead(status, { "content-type": "application/json", ...(status === 429 ? { "retry-after": "1" } : {}) });
      response.end(JSON.stringify({ error: { message: `upstream said ${status}` } }));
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
      content: [{ type: "text", text: "done" }],
      structuredContent: { records: Array.from({ length: recordCount }, (_, index) => ({ id: index + 1 })) } } }));
  });
  return { state, server, setMode: (next: Mode) => { mode = next; },
    setRecordCount: (count: number) => { recordCount = count; },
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
    await closeApiServer(server);
    await new Promise<void>((done) => fault.server.close(() => done()));
    // Retry transient removal errors while pending log writes settle.
    await rm(root, { force: true, recursive: true, maxRetries: 5, retryDelay: 100 });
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

test("M04: a rate-limited upstream is a rate-limited attempt with a cooldown decision", async (context) => {
  const f = await fixture(context);
  const serverId = await registered(f);
  f.fault.script(["http429"]);
  const result = await f.inspect(serverId, f.project.firstSession.id);
  assert.equal(result.body.ok, false);
  const record = await f.ledger(f.project.firstSession.id, result.body.invocationId);
  assert.equal(record.attempts.length, 1, "the call reached the server once");
  assert.equal(record.attempts[0].status, "rate-limited");
  assert.equal(record.error.code, "RATE_LIMITED");
  assert.equal(record.error.sourceHealth?.decision, "cooldown", "a 429 puts the source into cooldown");
  assert.equal(record.error.sourceHealth?.statusCode, 429);
  assert.ok((record.error.retryAfterMs ?? 0) > 0, "and it names when the probe may run again");
  assert.equal(record.resultCount, 0);
});
test("M04: a 5xx upstream is a server-error attempt", async (context) => {
  const f = await fixture(context);
  const serverId = await registered(f);
  f.fault.script(["http500"]);
  const result = await f.inspect(serverId, f.project.firstSession.id);
  assert.equal(result.body.ok, false);
  const record = await f.ledger(f.project.firstSession.id, result.body.invocationId);
  assert.equal(record.attempts.length, 1, "a 5xx is an attempt, not a pre-check refusal");
  assert.equal(record.attempts[0].status, "server-error");
  assert.equal(record.attempts[0].errorCode, "SERVER_ERROR");
  assert.equal(record.error.code, "UPSTREAM_UNAVAILABLE", "the invocation error stays upstream-unavailable");
  assert.equal(record.error.upstreamCode, "SERVER_ERROR");
  assert.equal(record.error.retryable, true, "a 5xx is retryable, unlike a cooldown");
  assert.equal(record.cache.hit, false, "a 5xx answer is not cached");
  assert.equal(record.resultCount, 0, "a 5xx records no results");

  // Health decision for this class: the outage is recorded, the source is not
  // taken out of service (that is the 429 cooldown's job).
  const sources = await f.ok("/api/mcp/sources") as Array<{ manifest: { id: string }; status: { status: string; lastOutage?: { code?: string } } }>;
  const source = sources.find((entry) => entry.manifest.id === serverId);
  assert.equal(source?.status.status, "ready", "a 5xx does not mark the source unavailable");
  assert.equal(source?.status.lastOutage?.code, "UPSTREAM_UNAVAILABLE", "the outage is recorded on the source instead");
});

test("M04: a retired endpoint is a failure, not an empty success", async (context) => {
  const f = await fixture(context);
  const serverId = await registered(f);
  f.fault.script(["http404"]);
  const result = await f.inspect(serverId, f.project.firstSession.id);
  assert.equal(result.body.ok, false);
  const record = await f.ledger(f.project.firstSession.id, result.body.invocationId);
  assert.equal(record.status, "failed");
  assert.equal(record.resultCount, 0);
  assert.equal(record.cache.hit, false, "a failed call is not cached as an answer");
  // The class matters as much as the failure: a retired endpoint is a
  // non-retryable semantic error, not one of the retryable outage classes.
  assert.equal(record.attempts[0]?.status, "semantic-error");
  assert.equal(record.attempts[0]?.errorCode, "NOT_FOUND");
  assert.equal(record.error.code, "NOT_FOUND");
  assert.equal(record.error.retryable, false);
});
test("M05: a timed-out endpoint recovers once a probe answers again", async (context) => {
  const f = await fixture(context);
  const saved = await f.save({ name: "Slow then fine", transport: "http", url: `${f.faultOrigin}/mcp`, enabled: true, timeoutSeconds: 1 }) as { id: string };
  await f.ok(`/api/mcp/servers/${saved.id}/test`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
  await ready(f, saved.id);

  f.fault.script(["delay"]);
  const started = Date.now();
  const timedOut = await f.inspect(saved.id, f.project.firstSession.id);
  const elapsed = Date.now() - started;
  f.fault.release();
  // The save route defaults to 60 s, so a dropped `timeoutSeconds` would still
  // end as TIMEOUT with the same assertions — a minute later. The budget is the
  // thing this case is about, so it is measured, not assumed.
  assert.ok(elapsed < 15_000, `the stated 1 s budget bounded the call (${elapsed} ms)`);
  const first = await f.ledger(f.project.firstSession.id, timedOut.body.invocationId);
  assert.equal(first.status, "failed");
  assert.equal(first.error.code, "TIMEOUT", "a read timeout is its own class");
  assert.ok(first.attempts.some((attempt: any) => attempt.status === "timeout"), "and the attempt says timeout");
  assert.equal(first.cache.hit, false, "a timeout is not cached as an answer");

  // The recovery probe answers, which is what lets the next call through.
  // The 1 s budget is read from `timeoutSeconds` on the save route; the field the
  // route returns is named `toolCallTimeoutSeconds` and is not accepted on the way in.
  f.fault.script(["ok"]);
  await ready(f, saved.id);
  const recovered = await f.inspect(saved.id, f.project.firstSession.id);
  assert.equal(recovered.body.ok, true, "the endpoint answers again after the probe");
  const second = await f.ledger(f.project.firstSession.id, recovered.body.invocationId);
  assert.equal(second.status, "succeeded");
  assert.ok(f.fault.state.calls >= 2, "the server saw both calls, so the recovery was a real call");
});

test("M06: records are counted, and the empty case is zero", async (context) => {
  const f = await fixture(context);
  const serverId = await registered(f);
  for (const count of [0, 1, 3]) {
    f.fault.setRecordCount(count);
    const result = await f.inspect(serverId, f.project.firstSession.id);
    assert.equal(result.body.ok, true, `${count}: the call succeeds`);
    const record = await f.ledger(f.project.firstSession.id, result.body.invocationId);
    assert.equal(record.status, "succeeded");
    // #2116 is fixed on this base: the ledger counts the records the custom
    // server returned, so a non-empty answer is no longer indistinguishable
    // from an empty one.
    assert.equal(record.resultCount, count, `${count}: the ledger counts what came back`);
  }
});

test("M07: an unregistered custom tool keeps its records, and the mirror decides nothing", async (context) => {
  const f = await fixture(context);
  const serverId = await registered(f);
  f.fault.setRecordCount(3);
  const result = await f.inspect(serverId, f.project.firstSession.id);
  assert.equal(result.body.ok, true);

  // The graph registry is keyed `mcp__<source>__<tool>`. A custom server's id
  // is `custom-<12 hex>`, so this tool cannot be registered — absence is the
  // documented answer ("not in the table = does not enter the graph"), not an
  // error and not an empty result.
  const key = `mcp__${serverId}__fault_tool`;
  assert.equal(toolGraphSpec(key), undefined, "a custom tool is unregistered by construction");
  assert.equal(toolGraphSpec("mcp__pdb__search_structures")?.product, "db_record",
    "while a registered tool in the same table still names the product it mirrors");

  // What the reader gets does not depend on that answer: the raw answer keeps
  // the three records, the normalized payload carries them in `data`, the
  // normalized list holds them, and the ledger counts them — all while the
  // registry still says this tool does not enter the graph.
  const raw = result.body.raw as { structuredContent?: { records?: unknown[] } } | undefined;
  assert.equal(raw?.structuredContent?.records?.length, 3, "the raw answer keeps its three records");
  const normalized = result.body.result as {
    data?: { structuredContent?: { records?: unknown[] } };
    records?: unknown[];
  };
  assert.equal(normalized.data?.structuredContent?.records?.length, 3, "the payload passes through in `data`");
  assert.equal(normalized.records?.length, 3, "and the three records are normalized for the reader");

  const record = await f.ledger(f.project.firstSession.id, result.body.invocationId);
  assert.equal(record.status, "succeeded");
  // Cold counting is independent of mirror eligibility: the ledger counts the
  // three records even though the tool may not mirror them, and the payload is
  // retained on both sides.
  assert.equal(record.resultCount, 3, "the ledger counts the records it received");
  assert.ok(record.normalizedResult?.hash && record.normalizedResult.size > 0, "the normalized result is retained");
  assert.ok(record.rawResponse?.hash && record.rawResponse.size > 0, "and so is the raw answer");
});
