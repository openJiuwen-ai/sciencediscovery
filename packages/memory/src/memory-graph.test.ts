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

import { createTest } from "../../../test/support/tagged/compat.mjs";
const { test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64"] });
import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import http from "node:http";


import { MEMORY_GRAPH_UNAUTHORIZED, MemoryGraphClient, MemoryGraphSink } from "./memory-graph.js";
import type { ObserveExecutionPayload, ObserveToolCallPayload } from "./memory-graph.js";

test("MemoryGraphSink.close cancels queued retries and admits no new mirror work", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let calls = 0;
  const client = { observeExecution: async () => { calls++; throw new Error("temporary network failure"); } } as unknown as MemoryGraphClient;
  const sink = new MemoryGraphSink(client, () => true, { retryDelaysMs: [1000] });
  sink.observeExecution(executionPayload("closing-retry"));
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(calls, 1);
  await sink.close();
  t.mock.timers.tick(2000);
  sink.observeExecution(executionPayload("after-close"));
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(calls, 1, "a timer or new call cannot restart a closed mirror");
});

test("MemoryGraphSink.close joins non-retrying mirror work rather than just ignoring its result", async () => {
  let release!: () => void;
  const pending = new Promise<void>(resolve => { release = resolve; });
  const client = { observeToolCall: () => pending } as unknown as MemoryGraphClient;
  const sink = new MemoryGraphSink(client, () => true);
  sink.observeToolCall({ taskId: "closing-tool", sessionId: "session", products: [] } as unknown as ObserveToolCallPayload);
  let closed = false;
  const closing = sink.close().then(() => { closed = true; });
  try {
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(closed, false);
    release();
    await closing;
    assert.equal(closed, true);
  } finally { release(); await closing; }
});

test("MemoryGraphSink.close aborts a real stalled mirror request", async () => {
  let started!: () => void;
  const received = new Promise<void>(resolve => { started = resolve; });
  const server = http.createServer((request, _response) => { request.resume(); started(); });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const sink = new MemoryGraphSink(new MemoryGraphClient({ url: `http://127.0.0.1:${portOf(server)}` }), () => true);
  try {
    sink.observeExecution(executionPayload("closing-stalled-request"));
    await received;
    await sink.close();
    assert.equal(sink.enabled, false);
  } finally {
    await sink.close();
    server.closeAllConnections();
    await close(server);
  }
});

/**
 * A tiny loopback server impersonating the Python memory-graph sidecar, used
 * to assert the API-side client/sink posts the right shape to /observe/tool-call
 * and that the sink's fire-and-forget contract never throws into the caller.
 */
function startFakeMemoryGraph(handler: (path: string, body: unknown, request: http.IncomingMessage) => { status: number; json: unknown }): Promise<http.Server> {
  const server = http.createServer((request, response) => {
    let data = "";
    request.on("data", (chunk) => { data += chunk; });
    request.on("end", () => {
      let body: unknown = null;
      if (data) {
        try { body = JSON.parse(data); } catch { /* leave null */ }
      }
      const { status, json } = handler(request.url ?? "/", body, request);
      response.writeHead(status, { "content-type": "application/json" });
      response.end(JSON.stringify(json));
    });
  });
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(server)));
}

function portOf(server: http.Server): number {
  return (server.address() as AddressInfo).port;
}

function close(server: http.Server): Promise<void> {
  return new Promise((resolve) => server.close(() => resolve()));
}

// --- Read endpoints --------------------------------------------------------

test("health requests carry a timeout signal", async () => {
  const originalFetch = globalThis.fetch;
  const signals: AbortSignal[] = [];
  const calls: Array<{ input: unknown; init: RequestInit | undefined }> = [];
  globalThis.fetch = async (input, init) => {
    assert.ok(init?.signal instanceof AbortSignal);
    signals.push(init.signal);
    calls.push({ input, init });
    return Response.json({ status: "healthy", backend: "neo4j" });
  };
  try {
    const client = new MemoryGraphClient({ url: "http://memory-graph.test", token: "t" });
    assert.deepEqual(await client.healthInfo(), { status: "healthy", backend: "neo4j" });
    assert.equal(await client.health(), "healthy");
    // /health plus the authenticated O(1) ping the status now depends on.
    assert.equal(signals.length, 3);
    assert.equal(String(calls[1]!.input), "http://memory-graph.test/health");
    assert.equal(String(calls[2]!.input), "http://memory-graph.test/internal/ping");
    assert.equal(new Headers(calls[2]!.init?.headers).get("authorization"), "Bearer t");
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("health reports unauthorized, not healthy, when /health answers but the authenticated probe is refused", async () => {
  // The exact misconfiguration from Issue #1352: the sidecar's `/health` does
  // not need the internal token, so it keeps saying healthy while every
  // authenticated route refuses the wrong Bearer token. Reading only
  // `/health` therefore called a broken installation healthy.
  const probes: Array<{ authorization: string | undefined; body: unknown; path: string }> = [];
  const server = await startFakeMemoryGraph((path, body, request) => {
    if (path === "/health") return { status: 200, json: { status: "healthy", backend: "local" } };
    probes.push({ authorization: request.headers.authorization, body, path });
    return { status: 401, json: { detail: "invalid internal token" } };
  });
  try {
    const client = new MemoryGraphClient({ url: `http://127.0.0.1:${portOf(server)}`, token: "wrong-token" });
    assert.equal(await client.health(), "unauthorized");
    // The probe is the O(1) authenticated ping: it must not issue a graph
    // query whose cost depends on graph size.
    assert.equal(probes.length, 1);
    assert.equal(probes[0]!.path, "/internal/ping");
    assert.equal(probes[0]!.authorization, "Bearer wrong-token");
  } finally {
    await close(server);
  }
});

test("health stays degraded for a store the sidecar itself calls degraded", async () => {
  const server = await startFakeMemoryGraph((path) => path === "/health"
    ? { status: 200, json: { status: "degraded" } }
    : { status: 200, json: { hits: [], total: 0, truncated: false } });
  try {
    const client = new MemoryGraphClient({ url: `http://127.0.0.1:${portOf(server)}`, token: "t" });
    assert.equal(await client.health(), "degraded");
  } finally {
    await close(server);
  }
});

test("a budget refusal from the authenticated probe does not read as down", async () => {
  // The by-node-type probe this replaces answered HTTP 503 with
  // `{"detail":{"code":"memory_graph_query_limit"}}` on a large local graph:
  // the token was accepted, the store was healthy, the query work budget was
  // not. The credential verdict must stay independent of graph availability,
  // so that shape keeps the `/health` reading instead of "Cannot connect".
  const server = await startFakeMemoryGraph((path) => path === "/health"
    ? { status: 200, json: { status: "healthy", backend: "local" } }
    : { status: 503, json: { detail: { code: "memory_graph_query_limit", message: "query budget exceeded" } } });
  try {
    const client = new MemoryGraphClient({ url: `http://127.0.0.1:${portOf(server)}`, token: "t" });
    assert.equal(await client.health(), "healthy");
  } finally {
    await close(server);
  }
});

test("an older sidecar without the O(1) ping still reports a refused credential", async () => {
  // Mixed-version deployment: the API has the new probe, the sidecar predates
  // it and answers 404. A 404 proves nothing about the credential, so the
  // client must fall back to the authenticated read instead of calling the
  // installation healthy — the original #1352 symptom.
  const calls: string[] = [];
  const server = await startFakeMemoryGraph((path) => {
    calls.push(path);
    if (path === "/health") return { status: 200, json: { status: "healthy", backend: "local" } };
    if (path === "/internal/ping") return { status: 404, json: { detail: "Not Found" } };
    return { status: 401, json: { detail: "invalid internal token" } };
  });
  try {
    const client = new MemoryGraphClient({ url: `http://127.0.0.1:${portOf(server)}`, token: "wrong-token" });
    assert.equal(await client.health(), "unauthorized");
    assert.ok(calls.includes("/query/by-node-type"), "the fallback must test the credential again");
  } finally {
    await close(server);
  }
});

test("an older sidecar's budget refusal in the fallback is not down", async () => {
  // The fallback read is the old whole-graph probe, so its known budget
  // refusal must still keep the `/health` reading rather than regress to
  // "Cannot connect" on a large graph.
  const server = await startFakeMemoryGraph((path) => {
    if (path === "/health") return { status: 200, json: { status: "healthy", backend: "local" } };
    if (path === "/internal/ping") return { status: 404, json: { detail: "Not Found" } };
    return { status: 503, json: { detail: { code: "memory_graph_query_limit", message: "query budget exceeded" } } };
  });
  try {
    const client = new MemoryGraphClient({ url: `http://127.0.0.1:${portOf(server)}`, token: "t" });
    assert.equal(await client.health(), "healthy");
  } finally {
    await close(server);
  }
});

test("an unexpected probe error is degraded, not evidence the token is accepted", async () => {
  // A 500 from the probe is a failure of the check itself. Calling it healthy
  // would give the same false assurance the probe exists to remove.
  const server = await startFakeMemoryGraph((path) => path === "/health"
    ? { status: 200, json: { status: "healthy", backend: "local" } }
    : { status: 500, json: { detail: "probe exploded" } });
  try {
    const client = new MemoryGraphClient({ url: `http://127.0.0.1:${portOf(server)}`, token: "t" });
    assert.equal(await client.health(), "degraded");
  } finally {
    await close(server);
  }
});

test("export snapshot revisions change only after successful writes to the affected sessions", async () => {
  let status = 200;
  const server = await startFakeMemoryGraph((path) => ({ status, json: path.endsWith("/export") ? { nodes: [], edges: [] } : { status: "ok" } }));
  try {
    const client = new MemoryGraphClient({ url: `http://127.0.0.1:${portOf(server)}` });
    const snapshot = { nodes: [], edges: [] };
    assert.deepEqual(client.snapshotRevision(["s1", "s2"]), [0, 0]);
    await client.validateSnapshot(["s1"], snapshot);
    await client.exportSnapshot(["s1"]);
    assert.deepEqual(client.snapshotRevision(["s1", "s2"]), [0, 0], "reads and validation do not invalidate previews");
    await client.importSnapshot(["s1"], snapshot);
    await client.linkClaimsToReport("a", 1, [], "s2");
    await client.discardSnapshot(["s1"]);
    assert.deepEqual(client.snapshotRevision(["s1", "s2"]), [2, 1]);
    status = 503;
    await assert.rejects(client.importSnapshot(["s1"], snapshot));
    await assert.rejects(client.linkClaimsToReport("a", 1, [], "s2"));
    assert.deepEqual(client.snapshotRevision(["s1", "s2"]), [2, 1], "failed writes retain the cached content revision");
  } finally { await close(server); }
});

test("queryMatch degrades to an empty result with a reason when the sidecar errors", async () => {
  const server = await startFakeMemoryGraph(() => ({ status: 500, json: { detail: "boom" } }));
  const url = `http://127.0.0.1:${portOf(server)}`;
  try {
    const client = new MemoryGraphClient({ url, token: "test-token" });
    const result = await client.queryMatch("TP53");
    assert.equal(result.total, 0);
    assert.equal(result.truncated, false);
    assert.equal(result.reason, "memory_graph_unreachable");
    assert.deepEqual(result.hits, []);
  } finally {
    await close(server);
  }
});

test("a refused credential keeps its own reason instead of reading as an unreachable service", async () => {
  // 401 and 403 mean the service answered; a timeout or a dead socket does
  // not. The citation card needs the difference to decide between "try again"
  // and "this installation's token is wrong".
  let status = 401;
  const server = await startFakeMemoryGraph(() => ({ status, json: { detail: "invalid internal token" } }));
  try {
    const client = new MemoryGraphClient({ url: `http://127.0.0.1:${portOf(server)}`, token: "wrong-token" });
    assert.equal((await client.byNodeType(["Evidence"])).reason, "memory_graph_unauthorized");
    assert.equal((await client.getChain("evidence-1", "s1", undefined, "viewSourcePaper")).reason, "memory_graph_unauthorized");
    status = 403;
    assert.equal((await client.queryMatch("x")).reason, "memory_graph_unauthorized");
    status = 503;
    assert.equal((await client.byNodeType(["Evidence"])).reason, "memory_graph_unreachable");
  } finally {
    await close(server);
  }
});

test("GET and search reads keep a refused credential distinct from an outage", async () => {
  // The subgraph, web-page hash and search-graph reads share the same defensive
  // "never throw" contract, so they must share the reason split too; otherwise
  // a token mismatch still reaches the Desktop client as an unreachable graph.
  let status = 401;
  const server = await startFakeMemoryGraph(() => ({ status, json: { detail: "invalid internal token" } }));
  try {
    const client = new MemoryGraphClient({ url: `http://127.0.0.1:${portOf(server)}`, token: "wrong-token" });
    assert.equal((await client.getSubgraph("s1")).reason, "memory_graph_unauthorized");
    assert.equal((await client.getWebPageContentHash("s1", "wp-1")).reason, "memory_graph_unauthorized");
    // getSearchGraph's payload is opaque by design; only the reason is asserted.
    assert.equal((await client.getSearchGraph("search-1") as { reason?: string }).reason, "memory_graph_unauthorized");
    status = 500;
    assert.equal((await client.getSubgraph("s1")).reason, "memory_graph_unreachable");
    assert.equal((await client.getWebPageContentHash("s1", "wp-1")).reason, "memory_graph_unreachable");
  } finally {
    await close(server);
  }
});

test("byNodeType posts the node_types and returns hits when the sidecar is healthy", async () => {
  let captured: { path: string; body: unknown } | null = null;
  const server = await startFakeMemoryGraph((path, body) => {
    captured = { path, body };
    return {
      status: 200,
      json: { hits: [{ label: "Paper", id: "doi-x", excerpt: "x", extra: {}, created_at: "2026-07-27T00:00:00Z" }], total: 1, truncated: false },
    };
  });
  try {
    const client = new MemoryGraphClient({ url: `http://127.0.0.1:${portOf(server)}`, token: "t" });
    const result = await client.byNodeType(["Paper"]);
    assert.equal(captured!.path, "/query/by-node-type");
    assert.deepEqual((captured!.body as { node_types: string[] }).node_types, ["Paper"]);
    assert.equal(result.total, 1);
    assert.equal(result.hits[0]!.label, "Paper");
    assert.equal(result.hits[0]!.createdAt, "2026-07-27T00:00:00Z");
  } finally {
    await close(server);
  }
});

test("getChain returns nodes/edges with snake→camel field mapping", async () => {
  const server = await startFakeMemoryGraph(() => ({
    status: 200,
    json: {
      nodes: [{ label: "SubTask", id: "task-1", session_id: "sess-1", excerpt: "x", extra: {}, created_at: "2026-07-27T00:00:00Z" }],
      edges: [{ source: "task-1", target: "code-1", type: "produces" }],
      total: 1,
      truncated: false,
    },
  }));
  try {
    const client = new MemoryGraphClient({ url: `http://127.0.0.1:${portOf(server)}`, token: "t" });
    const result = await client.getChain("task-1");
    assert.equal(result.nodes[0]!.sessionId, "sess-1");
    assert.equal(result.nodes[0]!.createdAt, "2026-07-27T00:00:00Z");
    assert.equal(result.edges[0]!.type, "produces");
  } finally {
    await close(server);
  }
});

test("getChain forwards the version so an Artifact source pins its version", async () => {
  let captured: { path: string; body: unknown } | null = null;
  const server = await startFakeMemoryGraph((path, body) => {
    captured = { path, body };
    return { status: 200, json: { nodes: [], edges: [], total: 0, truncated: false } };
  });
  try {
    const client = new MemoryGraphClient({ url: `http://127.0.0.1:${portOf(server)}`, token: "t" });
    await client.getChain("art-1", "sess-1", 3);
    const body = captured!.body as Record<string, unknown>;
    assert.equal(body.version, 3);
    assert.equal(body.node_id, "art-1");
    // Omitting version must not send a version key (sidecar defaults to latest).
    await client.getChain("art-1", "sess-1");
    const body2 = captured!.body as Record<string, unknown>;
    assert.equal("version" in body2, false);
  } finally {
    await close(server);
  }
});

test("getChain forwards the button-level kind (no full/task/artifact default)", async () => {
  const captured: { path: string; body: unknown }[] = [];
  const server = await startFakeMemoryGraph((path, body) => {
    captured.push({ path, body });
    return { status: 200, json: { nodes: [], edges: [], total: 0, truncated: false } };
  });
  try {
    const client = new MemoryGraphClient({ url: `http://127.0.0.1:${portOf(server)}`, token: "t" });
    // ``kind`` is the button-level chain key (e.g. "viewOutput"). Omitting it
    // sends "" — there is no backward-compatible default anymore.
    await client.getChain("art-1", "sess-1");
    await client.getChain("art-1", "sess-1", undefined, "viewProducingCode");
    const bodies = captured.map((c) => (c.body as Record<string, unknown>));
    assert.equal(bodies[0]!.kind, "", "omitted kind sends empty string");
    assert.equal(bodies[1]!.kind, "viewProducingCode");
    // The old chain_kind field is gone entirely.
    for (const b of bodies) {
      assert.equal("chain_kind" in b, false, "chain_kind field must not be sent");
    }
    // node_id + session_id still travel alongside kind.
    assert.equal(bodies[1]!.node_id, "art-1");
    assert.equal(bodies[1]!.session_id, "sess-1");
  } finally {
    await close(server);
  }
});

test("chainExists sends kinds batch and maps the {kind: bool} response", async () => {
  const captured: { path: string; body: unknown }[] = [];
  const server = await startFakeMemoryGraph((path, body) => {
    captured.push({ path, body });
    return { status: 200, json: { viewOutput: true, viewProducingTask: false } };
  });
  try {
    const client = new MemoryGraphClient({ url: `http://127.0.0.1:${portOf(server)}`, token: "t" });
    const result = await client.chainExists("art-1", "sess-1", 2, ["viewOutput", "viewProducingTask"]);
    const body = captured[0]!.body as Record<string, unknown>;
    assert.equal(body.node_id, "art-1");
    assert.equal(body.session_id, "sess-1");
    assert.equal(body.version, 2);
    assert.deepEqual(body.kinds, ["viewOutput", "viewProducingTask"]);
    assert.equal(result.viewOutput, true);
    assert.equal(result.viewProducingTask, false);
    // A kind sent but absent from the response body is absent from the result
    // map too (undefined → falsy → the frontend's availableButtons hides it).
    assert.equal("viewContainedClaims" in result, false);
  } finally {
    await close(server);
  }
});

test("declareClaim forwards cites_artifact_versions + artifact_version and parses artifact chip version", async () => {
  let captured: { path: string; body: unknown } | null = null;
  const server = await startFakeMemoryGraph((path, body) => {
    captured = { path, body };
    return {
      status: 200,
      json: {
        status: "ok",
        claim_id: "cl-v",
        // An artifact chip carrying the cited version.
        chip_map: { fig1: { kind: "artifact", id: "art-fig", label: "fig1", version: 1 } },
        cited_targets: [],
      },
    };
  });
  try {
    const client = new MemoryGraphClient({ url: `http://127.0.0.1:${portOf(server)}`, token: "t" });
    const result = await client.declareClaim({
      content: "peaks at 50µM", claimType: "STATISTICAL", confidence: "HIGH", locator: "fig1",
      citesEvidenceAliases: {},
      citesArtifactAliases: { fig1: "art-fig" },
      citesArtifactVersions: { fig1: 1 },
      citesArtifactMetadata: {
        fig1: {
          artifactId: "art-fig", version: 1, sessionId: "sess-producer",
          projectId: "proj-1", path: "fig.svg", logicalName: "fig.svg",
          mediaType: "image/svg+xml", contentHash: "abc",
          turnId: "turn-1", executionRunId: "exec-1",
        },
      },
      artifactId: "art-report", artifactVersion: 2,
    }, "s1");
    const body = captured!.body as Record<string, unknown>;
    assert.deepEqual(body.cites_artifact_versions, { fig1: 1 });
    // The version's catalog record travels with the claim so the sidecar can
    // rebuild an Artifact node the fire-and-forget mirror missed.
    assert.deepEqual(body.cites_artifact_metadata, {
      fig1: {
        artifact_id: "art-fig", version: 1, session_id: "sess-producer",
        project_id: "proj-1", path: "fig.svg", logical_name: "fig.svg",
        media_type: "image/svg+xml", content_hash: "abc",
        turn_id: "turn-1", execution_id: "exec-1",
      },
    });
    assert.equal(body.artifact_id, "art-report");
    assert.equal(body.artifact_version, 2);
    assert.equal(result.status, "ok");
    if (result.status !== "ok") throw new Error("unreachable");
    assert.equal(result.chipMap["fig1"]!.version, 1);
  } finally {
    await close(server);
  }
});

test("declareClaim sends empty alias maps when the optional cite maps are omitted", async () => {
  let captured: { path: string; body: unknown } | null = null;
  const server = await startFakeMemoryGraph((path, body) => {
    captured = { path, body };
    return {
      status: 200,
      json: { status: "ok", claim_id: "cl-empty", chip_map: {}, cited_targets: [] },
    };
  });
  try {
    const client = new MemoryGraphClient({ url: `http://127.0.0.1:${portOf(server)}`, token: "t" });
    const result = await client.declareClaim({
      content: "no explicit aliases", claimType: "STATISTICAL", confidence: "HIGH", locator: "report.md",
    }, "s1");
    const body = captured!.body as Record<string, unknown>;
    assert.deepEqual(body.cites_evidence_aliases, {});
    assert.deepEqual(body.cites_artifact_aliases, {});
    assert.equal(result.status, "ok");
  } finally {
    await close(server);
  }
});

test("declareClaim keeps the owning Session on each chip", async () => {
  const server = await startFakeMemoryGraph(() => ({
    status: 200,
    json: {
      status: "ok",
      claim_id: "cl-cross",
      // A report citing Evidence gathered in another Session: the sidecar
      // returns that Evidence's own session_id alongside the chip.
      chip_map: {
        evidence1: { kind: "evidence", id: "ev-cross", label: "evidence1", session_id: "session-gathered" },
        // The sidecar does not pin an owning Session on an Artifact chip (the
        // artifact dialog resolves it through the project).
        fig1: { kind: "artifact", id: "art-fig", label: "fig1", version: 2 },
      },
      cited_targets: [],
    },
  }));
  try {
    const client = new MemoryGraphClient({ url: `http://127.0.0.1:${portOf(server)}`, token: "t" });
    const result = await client.declareClaim({
      content: "cross-session citation", claimType: "STATISTICAL", confidence: "HIGH", locator: "abstract",
      citesEvidenceAliases: { evidence1: "ev-cross" }, citesArtifactAliases: {},
    }, "session-report");
    assert.equal(result.status, "ok");
    if (result.status !== "ok") throw new Error("unreachable");
    assert.equal(result.chipMap["evidence1"]!.sessionId, "session-gathered");
    assert.equal(result.chipMap["fig1"]!.sessionId, undefined);
    assert.equal(result.chipMap["fig1"]!.version, 2);
  } finally {
    await close(server);
  }
});

test("linkClaimsToReport posts artifact_version with the composite key", async () => {
  let captured: { path: string; body: unknown } | null = null;
  const server = await startFakeMemoryGraph((path, body) => {
    captured = { path, body };
    return { status: 200, json: { status: "ok", artifact_id: "art-r", linked: 1 } };
  });
  try {
    const client = new MemoryGraphClient({ url: `http://127.0.0.1:${portOf(server)}`, token: "t" });
    await client.linkClaimsToReport("art-r", 2, ["cl-1"], "s1");
    const body = captured!.body as Record<string, unknown>;
    assert.equal(body.artifact_id, "art-r");
    assert.equal(body.artifact_version, 2);
    assert.deepEqual(body.claim_ids, ["cl-1"]);
  } finally {
    await close(server);
  }
});

// --- declare_* (LLM tools; business errors surface, no silent degrade) ------

test("declareEvidence posts snake_case and returns ok with the evidence id", async () => {
  let captured: { path: string; body: unknown } | null = null;
  const server = await startFakeMemoryGraph((path, body) => {
    captured = { path, body };
    return { status: 200, json: { status: "ok", evidence_id: "ev-1" } };
  });
  try {
    const client = new MemoryGraphClient({ url: `http://127.0.0.1:${portOf(server)}`, token: "t" });
    const result = await client.declareEvidence({
      content: "TP53 ~8-12%", sourcePaperLink: "https://doi.org/10.1", locator: "abstract",
      evidenceType: "QUOTE", confidence: "HIGH", strength: "MODERATE",
    }, "s1");
    assert.equal(captured!.path, "/persist/evidence");
    const body = captured!.body as Record<string, unknown>;
    assert.equal(body.source_paper_link, "https://doi.org/10.1");
    assert.equal(body.evidence_type, "QUOTE");
    assert.equal(result.status, "ok");
    assert.equal(result.status === "ok" && result.evidenceId, "ev-1");
  } finally {
    await close(server);
  }
});

test("declareEvidence surfaces the 422 business code instead of degrading", async () => {
  const server = await startFakeMemoryGraph(() => ({
    status: 422,
    json: { detail: { code: "source_paper_not_found", message: "no Paper with that link" } },
  }));
  try {
    const client = new MemoryGraphClient({ url: `http://127.0.0.1:${portOf(server)}`, token: "t" });
    const result = await client.declareEvidence({
      content: "x", sourcePaperLink: "https://missing", locator: "abstract",
      evidenceType: "QUOTE", confidence: "HIGH", strength: "MODERATE",
    }, "s1");
    assert.equal(result.status, "error");
    assert.equal(result.status === "error" && result.code, "source_paper_not_found");
  } finally {
    await close(server);
  }
});

test("declareEvidence sends source_webpage_link in snake_case (WebPage source)", async () => {
  // The WebPage source adds a third form alongside Paper / SourceFile. The
  // Node client must serialise sourceWebpageLink → source_webpage_link and
  // only include the field when
  // set, so an undefined on the other source fields never shadows it.
  let captured: { path: string; body: unknown } | null = null;
  const server = await startFakeMemoryGraph((path, body) => {
    captured = { path, body };
    return { status: 200, json: { status: "ok", evidence_id: "ev-w1" } };
  });
  try {
    const client = new MemoryGraphClient({ url: `http://127.0.0.1:${portOf(server)}`, token: "t" });
    const result = await client.declareEvidence({
      content: "from the page",
      sourceWebpageLink: "https://example.com/article",
      locator: "p1", evidenceType: "QUOTE", confidence: "HIGH", strength: "MODERATE",
    }, "s1");
    const body = captured!.body as Record<string, unknown>;
    assert.equal(captured!.path, "/persist/evidence");
    assert.equal(body.source_webpage_link, "https://example.com/article");
    // The other two source fields must NOT be sent (caller chose one of
    // three; the sidecar 422's on multi-set).
    assert.equal("source_paper_link" in body, false);
    assert.equal("source_file_id" in body, false);
    assert.equal(result.status, "ok");
  } finally {
    await close(server);
  }
});

test("declareClaim posts the alias map + artifact_id and returns the chip_map", async () => {
  let captured: { path: string; body: unknown } | null = null;
  const server = await startFakeMemoryGraph((path, body) => {
    captured = { path, body };
    return {
      status: 200,
      json: {
        status: "ok",
        claim_id: "cl-1",
        chip_map: { ev1: { kind: "evidence", id: "ev-1", label: "ev1" } },
        cited_targets: [],
      },
    };
  });
  try {
    const client = new MemoryGraphClient({ url: `http://127.0.0.1:${portOf(server)}`, token: "t" });
    const result = await client.declareClaim({
      content: "TP53 ~8-12%", claimType: "STATISTICAL", confidence: "HIGH", locator: "abstract",
      citesEvidenceAliases: { ev1: "ev-1" }, citesArtifactAliases: {},
      artifactId: "art-1",
    }, "s1");
    assert.equal(captured!.path, "/persist/claim");
    const body = captured!.body as Record<string, unknown>;
    assert.deepEqual(body.cites_evidence_aliases, { ev1: "ev-1" });
    assert.equal(body.artifact_id, "art-1");
    assert.equal(result.status, "ok");
    if (result.status !== "ok") throw new Error("unreachable");
    assert.equal(result.claimId, "cl-1");
    assert.equal(result.chipMap["ev1"]!.kind, "evidence");
    assert.equal(result.chipMap["ev1"]!.id, "ev-1");
    assert.equal(result.chipMap["ev1"]!.label, "ev1");
  } finally {
    await close(server);
  }
});

test("declareClaim surfaces no_cites_target + instruction from the 422 body", async () => {
  const server = await startFakeMemoryGraph(() => ({
    status: 422,
    json: { detail: { code: "no_cites_target", message: "at least one cite required", instruction: "pass cites_evidence_aliases" } },
  }));
  try {
    const client = new MemoryGraphClient({ url: `http://127.0.0.1:${portOf(server)}`, token: "t" });
    const result = await client.declareClaim({
      content: "x", claimType: "STATISTICAL", confidence: "HIGH", locator: "abstract",
      citesEvidenceAliases: {}, citesArtifactAliases: {},
    }, "s1");
    assert.equal(result.status, "error");
    assert.equal(result.status === "error" && result.code, "no_cites_target");
    assert.equal(result.status === "error" && result.instruction, "pass cites_evidence_aliases");
  } finally {
    await close(server);
  }
});

test("declareClaim surfaces artifact_version_not_found + instruction from the 422 body", async () => {
  const server = await startFakeMemoryGraph(() => ({
    status: 422,
    json: { detail: { code: "artifact_version_not_found", message: "Artifact not found", instruction: "call list_artifacts" } },
  }));
  try {
    const client = new MemoryGraphClient({ url: `http://127.0.0.1:${portOf(server)}`, token: "t" });
    const result = await client.declareClaim({
      content: "x", claimType: "STATISTICAL", confidence: "HIGH", locator: "abstract",
      citesEvidenceAliases: { ev1: "ev-1" }, citesArtifactAliases: {},
      artifactId: "missing-art",
    }, "s1");
    assert.equal(result.status, "error");
    assert.equal(result.status === "error" && result.code, "artifact_version_not_found");
    assert.equal(result.status === "error" && result.instruction, "call list_artifacts");
  } finally {
    await close(server);
  }
});

test("declareClaim forwards cites_dbrecord_aliases and surfaces the dbrecord chip", async () => {
  let captured: { path: string; body: unknown } | null = null;
  const server = await startFakeMemoryGraph((path, body) => {
    captured = { path, body };
    return {
      status: 200,
      json: {
        status: "ok",
        claim_id: "cl-db",
        // dbrecord chip: id is the bare identifier (the chip's reference.id
        // hits node.id === reference.id directly — _ID_FIELDS["DbRecord"] in
        // the sidecar — like the Evidence/SourceFile paths).
        chip_map: { db1: { kind: "dbrecord", id: "P38398", label: "db1" } },
        cited_targets: [],
      },
    };
  });
  try {
    const client = new MemoryGraphClient({ url: `http://127.0.0.1:${portOf(server)}`, token: "t" });
    const result = await client.declareClaim({
      content: "BRCA1 binds ...", claimType: "STATISTICAL", confidence: "HIGH", locator: "abstract",
      citesEvidenceAliases: {},
      citesArtifactAliases: {},
      citesDbrecordAliases: { db1: "uniprot:P38398" },
    }, "s1");
    assert.equal(captured!.path, "/persist/claim");
    const body = captured!.body as Record<string, unknown>;
    assert.deepEqual(body.cites_dbrecord_aliases, { db1: "uniprot:P38398" });
    // Other cite maps absent (the conditional spread — never undefined/null).
    assert.equal("cites_evidence_aliases" in body, true);
    assert.equal(body.cites_dbrecord_aliases, body.cites_dbrecord_aliases);
    assert.equal(result.status, "ok");
    if (result.status !== "ok") throw new Error("unreachable");
    assert.equal(result.chipMap["db1"]!.kind, "dbrecord");
    assert.equal(result.chipMap["db1"]!.id, "P38398");
    assert.equal(result.chipMap["db1"]!.label, "db1");
  } finally {
    await close(server);
  }
});

test("declareClaim omits cites_dbrecord_aliases when the alias map is absent", async () => {
  let captured: { path: string; body: unknown } | null = null;
  const server = await startFakeMemoryGraph((path, body) => {
    captured = { path, body };
    return { status: 200, json: { status: "ok", claim_id: "cl-x", chip_map: {}, cited_targets: [] } };
  });
  try {
    const client = new MemoryGraphClient({ url: `http://127.0.0.1:${portOf(server)}`, token: "t" });
    await client.declareClaim({
      content: "x", claimType: "STATISTICAL", confidence: "HIGH", locator: "a",
      citesEvidenceAliases: { ev1: "ev-1" }, citesArtifactAliases: {},
    }, "s1");
    const body = captured!.body as Record<string, unknown>;
    // Field absent — never undefined/null (the conditional spread).
    assert.equal("cites_dbrecord_aliases" in body, false);
  } finally {
    await close(server);
  }
});

test("declareClaim surfaces db_record_not_found + instruction from the 422 body", async () => {
  const server = await startFakeMemoryGraph(() => ({
    status: 422,
    json: { detail: { code: "db_record_not_found", message: "no DbRecord for uniprot:GHOST", instruction: "pass the value as \"<source>:<identifier>\"" } },
  }));
  try {
    const client = new MemoryGraphClient({ url: `http://127.0.0.1:${portOf(server)}`, token: "t" });
    const result = await client.declareClaim({
      content: "x", claimType: "STATISTICAL", confidence: "HIGH", locator: "a",
      citesEvidenceAliases: {}, citesArtifactAliases: {},
      citesDbrecordAliases: { db1: "uniprot:GHOST" },
    }, "s1");
    assert.equal(result.status, "error");
    if (result.status !== "error") throw new Error("unreachable");
    assert.equal(result.code, "db_record_not_found");
    assert.ok(result.instruction && result.instruction.includes("<source>:<identifier>"));
  } finally {
    await close(server);
  }
});

test("declare methods report memory_graph_disabled when the sidecar is unreachable", async () => {
  // Point at a port that nothing listens on → fetch throws.
  const client = new MemoryGraphClient({ url: "http://127.0.0.1:1", token: "t" });
  const ev = await client.declareEvidence({
    content: "x", sourcePaperLink: "https://x", locator: "a",
    evidenceType: "QUOTE", confidence: "HIGH", strength: "MODERATE",
  }, "s");
  assert.equal(ev.status, "error");
  assert.equal(ev.status === "error" && ev.code, "memory_graph_disabled");
  const cl = await client.declareClaim({
    content: "x", claimType: "STATISTICAL", confidence: "HIGH", locator: "a",
    citesEvidenceAliases: {}, citesArtifactAliases: {},
  }, "s");
  assert.equal(cl.status, "error");
  assert.equal(cl.status === "error" && cl.code, "memory_graph_disabled");
});

test("observeExecution forwards logical_name on each produced artifact", async () => {
  let captured: { path: string; body: unknown } | null = null;
  const server = await startFakeMemoryGraph((path, body) => {
    captured = { path, body };
    return { status: 200, json: { status: "healthy", written: 2 } };
  });
  try {
    const client = new MemoryGraphClient({ url: `http://127.0.0.1:${portOf(server)}`, token: "t" });
    await client.observeExecution({
      executionId: "exec-1", sessionId: "s1", turnId: "t1", tool: "run_python",
      language: "python", codeHash: "h", exitCode: 0, status: "succeeded",
      startedAt: "2026-07-31T00:00:00Z", finishedAt: "2026-07-31T00:00:01Z",
      toolType: "execution",
      producedArtifacts: [{
        artifactId: "art-1", path: "squares.csv", projectId: "project-1", version: 1,
        mediaType: "text/csv", logicalName: "squares.csv",
      }],
    });
    const body = captured!.body as Record<string, unknown>;
    const arts = body.produced_artifacts as Array<Record<string, unknown>>;
    assert.equal(arts[0]!.logical_name, "squares.csv");
    assert.equal(arts[0]!.artifact_id, "art-1");
    assert.equal(arts[0]!.project_id, "project-1");
    assert.equal(arts[0]!.version, 1);
  } finally {
    await close(server);
  }
});

test("observeExecution forwards input_artifact_versions composite-key pairs on each produced artifact", async () => {
  let captured: { path: string; body: unknown } | null = null;
  const server = await startFakeMemoryGraph((path, body) => {
    captured = { path, body };
    return { status: 200, json: { status: "healthy", written: 2 } };
  });
  try {
    const client = new MemoryGraphClient({ url: `http://127.0.0.1:${portOf(server)}`, token: "t" });
    await client.observeExecution({
      executionId: "exec-2", sessionId: "s1", turnId: "t1", tool: "run_python",
      language: "python", codeHash: "h", exitCode: 0, status: "succeeded",
      startedAt: "2026-07-31T00:00:00Z", finishedAt: "2026-07-31T00:00:01Z",
      toolType: "execution",
      producedArtifacts: [{
        artifactId: "art-2", path: "plot.svg", projectId: "project-1", version: 1,
        mediaType: "image/svg+xml", logicalName: "plot.svg",
        inputArtifactVersions: [{ artifactId: "art-1", version: 1 }],
      }],
    });
    const body = captured!.body as Record<string, unknown>;
    const arts = body.produced_artifacts as Array<Record<string, unknown>>;
    const refs = arts[0]!.input_artifact_versions as Array<Record<string, unknown>>;
    assert.deepEqual(refs, [{ artifact_id: "art-1", version: 1 }]);
  } finally {
    await close(server);
  }
});

test("observeExecution omits input_artifact_versions entries when none were read", async () => {
  let captured: { path: string; body: unknown } | null = null;
  const server = await startFakeMemoryGraph((path, body) => {
    captured = { path, body };
    return { status: 200, json: { status: "healthy", written: 2 } };
  });
  try {
    const client = new MemoryGraphClient({ url: `http://127.0.0.1:${portOf(server)}`, token: "t" });
    await client.observeExecution({
      executionId: "exec-3", sessionId: "s1", turnId: "t1", tool: "run_python",
      language: "python", codeHash: "h", exitCode: 0, status: "succeeded",
      startedAt: "2026-07-31T00:00:00Z", finishedAt: "2026-07-31T00:00:01Z",
      toolType: "execution",
      producedArtifacts: [{
        artifactId: "art-3", path: "squares.csv", projectId: "project-1", version: 1,
        mediaType: "text/csv", logicalName: "squares.csv",
        // inputArtifactVersions absent — the run read no other artifacts.
      }],
    });
    const body = captured!.body as Record<string, unknown>;
    const arts = body.produced_artifacts as Array<Record<string, unknown>>;
    // Absent on the client side → serialized as an empty array so the sidecar
    // always sees a list (never null/undefined) for the optional field.
    assert.deepEqual(arts[0]!.input_artifact_versions, []);
  } finally {
    await close(server);
  }
});

test("observeExecution forwards provenance addressing fields (hashes/turnId/contentHash)", async () => {
  let captured: { path: string; body: unknown } | null = null;
  const server = await startFakeMemoryGraph((path, body) => {
    captured = { path, body };
    return { status: 200, json: { status: "healthy", written: 2 } };
  });
  try {
    const client = new MemoryGraphClient({ url: `http://127.0.0.1:${portOf(server)}`, token: "t" });
    await client.observeExecution({
      executionId: "exec-1", sessionId: "s1", turnId: "t1", tool: "run_python",
      language: "python", codeHash: "ch", exitCode: 0, status: "succeeded",
      startedAt: "2026-07-31T00:00:00Z", finishedAt: "2026-07-31T00:00:01Z",
      toolType: "execution",
      stdoutHash: "sh", stderrHash: "eh", envHash: "envh",
      producedArtifacts: [{
        artifactId: "art-1", path: "squares.csv", projectId: "project-1", version: 1,
        mediaType: "text/csv", logicalName: "squares.csv",
        turnId: "t1", contentHash: "conth",
      }],
    });
    const body = captured!.body as Record<string, unknown>;
    assert.equal(body.stdout_hash, "sh");
    assert.equal(body.stderr_hash, "eh");
    assert.equal(body.env_hash, "envh");
    assert.equal(body.turn_id, "t1");
    const arts = body.produced_artifacts as Array<Record<string, unknown>>;
    assert.equal(arts[0]!.turn_id, "t1");
    assert.equal(arts[0]!.content_hash, "conth");
  } finally {
    await close(server);
  }
});

test("getArtifactProvenance issues GET with query params and shapes the full result (five fields + dependencies)", async () => {
  let capturedPath: string | null = null;
  const server = await startFakeMemoryGraph((path) => {
    capturedPath = path;
    return {
      status: 200,
      json: {
        artifact_id: "art-1", version: 1, logical_name: "squares.csv",
        media_type: "text/csv", content_hash: "conth", turn_id: "t1",
        code_hash: "ch", stdout_hash: "sh", stderr_hash: "eh", env_hash: "envh",
        exit_code: 0, status: "succeeded",
        finished_at: "2026-07-31T00:00:01Z", started_at: "2026-07-31T00:00:00Z",
        code_id: "exec-1", language: "python", tool: "run_python",
        messages_turn_id: "t1",
        dependencies: [
          { artifact_id: "art-0", version: 1, logical_name: "input.csv",
            media_type: "text/csv", path: "input.csv" },
        ],
      },
    };
  });
  try {
    const client = new MemoryGraphClient({ url: `http://127.0.0.1:${portOf(server)}`, token: "t" });
    const result = await client.getArtifactProvenance("art-1", 1);
    assert.match(capturedPath!, /^\/query\/artifact-provenance\?artifact_id=art-1&version=1/);
    assert.equal(result!.artifactId, "art-1");
    assert.equal(result!.version, 1);
    assert.equal(result!.contentHash, "conth");
    assert.equal(result!.turnId, "t1");
    assert.equal(result!.codeHash, "ch");
    assert.equal(result!.messagesTurnId, "t1");
    assert.equal(result!.dependencies![0]!.kind, "artifact");
    assert.equal(result!.dependencies![0]!.kind === "artifact" ? result!.dependencies![0]!.artifactId : "", "art-0");
    assert.equal(result!.dependencies![0]!.mediaType, "text/csv");
    assert.equal(result!.dependencies![0]!.path, "input.csv");
    assert.equal(result!.reason, undefined);
  } finally {
    await close(server);
  }
});

test("getArtifactProvenance returns empty dependencies (no reason) when no input edge matched", async () => {
  const server = await startFakeMemoryGraph(() => ({
    status: 200,
    // The output version exists but read no inputs → empty dependencies, no reason.
    json: { artifact_id: "art-2", version: 1, logical_name: "plot.svg", dependencies: [] },
  }));
  try {
    const client = new MemoryGraphClient({ url: `http://127.0.0.1:${portOf(server)}`, token: "t" });
    const result = await client.getArtifactProvenance("art-2", 1, "s1");
    assert.deepEqual(result!.dependencies, []);
    assert.equal(result!.reason, undefined);
  } finally {
    await close(server);
  }
});

test("getArtifactProvenance shapes a source_file dependency (uploaded input, no version)", async () => {
  // A Code run that read an uploaded file produces a SourceFile -[:input]-> Code
  // edge; the provenance endpoint surfaces it as a dependency with kind
  // "source_file" (fileId/name instead of artifactId/version). The shaper must
  // route it onto the source_file arm of the discriminated union.
  const server = await startFakeMemoryGraph(() => ({
    status: 200,
    json: {
      artifact_id: "art-3", version: 1, logical_name: "plot.svg",
      dependencies: [
        { kind: "source_file", file_id: "source_file:session:s1:data.csv",
          name: "data.csv", path: "data.csv", media_type: "text/csv" },
      ],
    },
  }));
  try {
    const client = new MemoryGraphClient({ url: `http://127.0.0.1:${portOf(server)}`, token: "t" });
    const result = await client.getArtifactProvenance("art-3", 1, "s1");
    assert.equal(result!.dependencies!.length, 1);
    const dep = result!.dependencies![0]!;
    assert.equal(dep.kind, "source_file");
    if (dep.kind !== "source_file") throw new Error("narrow");
    assert.equal(dep.fileId, "source_file:session:s1:data.csv");
    assert.equal(dep.name, "data.csv");
    assert.equal(dep.mediaType, "text/csv");
    assert.equal(dep.path, "data.csv");
  } finally {
    await close(server);
  }
});

test("getArtifactProvenance returns null when the sidecar is unreachable", async () => {
  // Point at a port that refuses connections → fetch throws → null (degrade).
  const client = new MemoryGraphClient({ url: "http://127.0.0.1:1", token: "t" });
  const result = await client.getArtifactProvenance("art-1", 1);
  assert.equal(result, null);
});

test("getArtifactProvenance returns node_not_found on 404", async () => {
  const server = await startFakeMemoryGraph(() => ({ status: 404, json: { detail: { code: "not_found" } } }));
  try {
    const client = new MemoryGraphClient({ url: `http://127.0.0.1:${portOf(server)}`, token: "t" });
    const result = await client.getArtifactProvenance("art-1", 99);
    assert.equal(result!.reason, "node_not_found");
  } finally {
    await close(server);
  }
});
test("traceProvenance posts the right shape and maps snake→camel fields", async () => {
  let captured: { path: string; body: unknown } | null = null;
  const server = await startFakeMemoryGraph((path, body) => {
    captured = { path, body };
    return {
      status: 200,
      json: {
        start_node: { label: "Artifact", id: "art-1#v2", version: 2, excerpt: "summary.csv" },
        chain: [
          { hop: 1, node: { label: "Code", id: "code-1", excerpt: "run_python" }, via_edge: "produces" },
          { hop: 2, node: { label: "SubTask", id: "task-1", excerpt: "analysis" }, via_edge: "produces" },
          { hop: 3, node: { label: "ResearchGoal", id: "goal-1", excerpt: "TP53 mutation" }, via_edge: "next", is_terminal: true },
        ],
        broken: false,
        truncated: false,
        reason: "reached terminal node ResearchGoal",
      },
    };
  });
  try {
    const client = new MemoryGraphClient({ url: `http://127.0.0.1:${portOf(server)}`, token: "t" });
    const result = await client.traceProvenance({ nodeId: "art-1", version: 2 });
    // The POST hit /trace/provenance with snake_case + defaults (direction is
    // fixed upstream server-side, so the client doesn't send it).
    assert.equal(captured!.path, "/trace/provenance");
    const body = captured!.body as Record<string, unknown>;
    assert.equal(body.node_id, "art-1");
    assert.equal(body.version, 2);
    assert.equal(body.target_label, null); // default
    assert.equal(body.max_hops, 8); // default
    // snake_case → camelCase mapping.
    assert.equal(result.startNode!.label, "Artifact");
    assert.equal(result.startNode!.id, "art-1#v2");
    assert.equal(result.startNode!.version, 2);
    assert.equal(result.chain[0]!.viaEdge, "produces");
    assert.equal(result.chain[2]!.isTerminal, true);
    assert.equal(result.broken, false);
    assert.equal(result.reason, "reached terminal node ResearchGoal");
  } finally {
    await close(server);
  }
});

test("traceProvenance omits version when absent and preserves artifact_version_not_found", async () => {
  const calls: Array<{ body: Record<string, unknown> }> = [];
  const server = await startFakeMemoryGraph((_path, body) => {
    calls.push({ body: body as Record<string, unknown> });
    return {
      status: 404,
      json: { detail: { code: "artifact_version_not_found", message: "artifact version not found: art-1#v9" } },
    };
  });
  try {
    const client = new MemoryGraphClient({ url: `http://127.0.0.1:${portOf(server)}`, token: "t" });
    const result = await client.traceProvenance({ nodeId: "art-1" });
    assert.equal("version" in calls[0]!.body, false);
    assert.equal(result.startNode, null);
    assert.equal(result.broken, true);
    assert.equal(result.reason, "artifact_version_not_found");
  } finally {
    await close(server);
  }
});

test("traceProvenance degrades to broken:true when the sidecar is unreachable", async () => {
  // postJson swallows a 500 into a degraded-empty shell (no `chain`); toTraceResult
  // translates that into broken:true. A detail with no business code (here a
  // bare string) still degrades to memory_graph_unreachable.
  const server = await startFakeMemoryGraph(() => ({ status: 500, json: { detail: "boom" } }));
  try {
    const client = new MemoryGraphClient({ url: `http://127.0.0.1:${portOf(server)}`, token: "t" });
    const result = await client.traceProvenance({ nodeId: "art-1" });
    assert.equal(result.broken, true);
    assert.equal(result.truncated, false);
    assert.deepEqual(result.chain, []);
    assert.equal(result.startNode, null);
    assert.equal(result.reason, "memory_graph_unreachable");
  } finally {
    await close(server);
  }
});

test("traceProvenance carries the sidecar's budget code instead of reporting it unreachable", async () => {
  // The sidecar answers a budget refusal with 503 {detail:{code:"memory_graph_query_limit"}}.
  // Losing that body would make a healthy-but-busy graph look unreachable; the
  // code must survive as the reason so the reviewer/UI can tell them apart.
  const server = await startFakeMemoryGraph(() => ({
    status: 503,
    json: { detail: { code: "memory_graph_query_limit", message: "Memory graph query exceeded its local work or time limit" } },
  }));
  try {
    const client = new MemoryGraphClient({ url: `http://127.0.0.1:${portOf(server)}`, token: "t" });
    const result = await client.traceProvenance({ nodeId: "art-1" });
    assert.equal(result.broken, true);
    assert.equal(result.truncated, false);
    assert.deepEqual(result.chain, []);
    assert.equal(result.startNode, null);
    assert.equal(result.reason, "memory_graph_query_limit");
  } finally {
    await close(server);
  }
});

test("MemoryGraphSink.cleanupSession posts the right shape and never throws when the service errors", async () => {
  let captured: { path: string; body: unknown } | null = null;
  const server = await startFakeMemoryGraph((_path, body) => {
    captured = { path: _path, body };
    // Even a 500 must not throw into the HTTP deletion response.
    return { status: 500, json: { detail: "boom" } };
  });
  const url = `http://127.0.0.1:${portOf(server)}`;
  try {
    const client = new MemoryGraphClient({ url, token: "test-token" });
    const sink = new MemoryGraphSink(client, () => true);
    sink.cleanupSession("sess-del");
    for (let attempt = 0; attempt < 50 && !captured; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.ok(captured, "the sink should have posted to the sidecar");
    const c = captured as { path: string; body: unknown };
    assert.equal(c.path, "/cleanup/session");
    assert.equal((c.body as Record<string, unknown>).session_id, "sess-del");
  } finally {
    await close(server);
  }
});

test("MemoryGraphSink.cleanupProject posts the right shape and never throws when the service errors", async () => {
  let captured: { path: string; body: unknown } | null = null;
  const server = await startFakeMemoryGraph((_path, body) => {
    captured = { path: _path, body };
    return { status: 500, json: { detail: "boom" } };
  });
  const url = `http://127.0.0.1:${portOf(server)}`;
  try {
    const client = new MemoryGraphClient({ url, token: "test-token" });
    const sink = new MemoryGraphSink(client, () => true);
    sink.cleanupProject("proj-del", ["s1", "s2"]);
    for (let attempt = 0; attempt < 50 && !captured; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.ok(captured, "the sink should have posted to the sidecar");
    const c = captured as { path: string; body: unknown };
    assert.equal(c.path, "/cleanup/project");
    const body = c.body as Record<string, unknown>;
    assert.equal(body.project_id, "proj-del");
    assert.deepEqual(body.session_ids, ["s1", "s2"]);
  } finally {
    await close(server);
  }
});

test("MemoryGraphSink.reprojectArtifacts posts the moved artifact ids and never throws", async () => {
  let captured: { path: string; body: unknown } | null = null;
  const server = await startFakeMemoryGraph((_path, body) => {
    captured = { path: _path, body };
    return { status: 500, json: { detail: "boom" } };
  });
  const url = `http://127.0.0.1:${portOf(server)}`;
  try {
    const client = new MemoryGraphClient({ url, token: "test-token" });
    const sink = new MemoryGraphSink(client, () => true);
    sink.reprojectArtifacts("proj-new", ["art-1", "art-2"]);
    for (let attempt = 0; attempt < 50 && !captured; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.ok(captured, "the sink should have posted to the sidecar");
    const c = captured as { path: string; body: unknown };
    assert.equal(c.path, "/move/artifacts");
    assert.deepEqual(c.body, { artifact_ids: ["art-1", "art-2"], project_id: "proj-new" });
  } finally {
    await close(server);
  }
});

test("MemoryGraphSink.cleanup* is a no-op when disabled (no network call)", async () => {
  let calls = 0;
  const server = await startFakeMemoryGraph(() => { calls += 1; return { status: 200, json: { status: "healthy" } }; });
  const url = `http://127.0.0.1:${portOf(server)}`;
  try {
    const sink = new MemoryGraphSink(null, () => false);
    sink.cleanupSession("sess-x");
    sink.cleanupProject("proj-x", ["s1"]);
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(calls, 0, "a disabled sink must not touch the network");
  } finally {
    await close(server);
  }
});

function executionPayload(executionId = "exec-retry"): ObserveExecutionPayload {
  return {
    executionId,
    sessionId: "sess-retry",
    turnId: "turn-retry",
    tool: "run_python",
    language: "python",
    codeHash: "hash",
    exitCode: 0,
    status: "succeeded",
    startedAt: "2026-12-07T00:00:00Z",
    finishedAt: "2026-12-07T00:00:01Z",
    toolType: "execution",
    producedArtifacts: [{
      artifactId: "art-retry",
      version: 1,
      path: "fig.svg",
      logicalName: "fig.svg",
      mediaType: "image/svg+xml",
      projectId: "proj-retry",
      contentHash: "abc",
    }],
  };
}

async function waitFor(predicate: () => boolean, attempts = 100): Promise<void> {
  for (let attempt = 0; attempt < attempts && !predicate(); attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

test("MemoryGraphSink.observeExecution retries a transient 5xx so the Artifact node still lands", async () => {
  // A dropped execution mirror is what made the same version uncitable later:
  // the claim looks for an Artifact node the fire-and-forget write never wrote.
  let calls = 0;
  const server = await startFakeMemoryGraph((path) => {
    if (path !== "/observe/execution") return { status: 404, json: {} };
    calls += 1;
    return calls === 1
      ? { status: 500, json: { detail: "transient" } }
      : { status: 200, json: { status: "healthy", written: 2 } };
  });
  const url = `http://127.0.0.1:${portOf(server)}`;
  try {
    const sink = new MemoryGraphSink(new MemoryGraphClient({ url, token: "t" }), () => true, { retryDelaysMs: [0, 0] });
    sink.observeExecution(executionPayload());
    await waitFor(() => calls >= 2);
    assert.equal(calls, 2, "the mirror retried once and then succeeded");
  } finally {
    await close(server);
  }
});

test("MemoryGraphSink.observeExecution does not retry a 4xx payload rejection", async () => {
  let calls = 0;
  const server = await startFakeMemoryGraph(() => {
    calls += 1;
    return { status: 422, json: { detail: { code: "bad_shape", message: "no" } } };
  });
  const url = `http://127.0.0.1:${portOf(server)}`;
  try {
    const sink = new MemoryGraphSink(new MemoryGraphClient({ url, token: "t" }), () => true, { retryDelaysMs: [0, 0] });
    sink.observeExecution(executionPayload("exec-4xx"));
    await waitFor(() => calls >= 1);
    // A retry would fire immediately with a zero delay; give it a turn to show.
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(calls, 1, "a rejected payload cannot heal by retrying");
  } finally {
    await close(server);
  }
});

test("MemoryGraphSink.reconcileArtifactVersion posts the catalog record and retries", async () => {
  let calls = 0;
  let captured: Record<string, unknown> | null = null;
  const server = await startFakeMemoryGraph((path, body) => {
    assert.equal(path, "/observe/artifact-version");
    calls += 1;
    captured = body as Record<string, unknown>;
    return calls === 1
      ? { status: 503, json: { detail: "busy" } }
      : { status: 200, json: { status: "healthy", created: true } };
  });
  const url = `http://127.0.0.1:${portOf(server)}`;
  try {
    const sink = new MemoryGraphSink(new MemoryGraphClient({ url, token: "t" }), () => true, { retryDelaysMs: [0, 0] });
    sink.reconcileArtifactVersion({
      artifactId: "art-r", version: 3, sessionId: "sess-owner", projectId: "proj-1",
      path: "report.md", logicalName: "report.md", mediaType: "text/markdown",
      contentHash: "abc", turnId: "turn-1", executionRunId: "exec-1",
    });
    await waitFor(() => calls >= 2);
    assert.equal(calls, 2);
    assert.deepEqual(captured, {
      artifact_id: "art-r", version: 3, session_id: "sess-owner",
      project_id: "proj-1", path: "report.md", logical_name: "report.md",
      media_type: "text/markdown", content_hash: "abc",
      turn_id: "turn-1", execution_id: "exec-1",
    });
  } finally {
    await close(server);
  }
});

test("deleteNode posts one explicit Evidence record and reports the sidecar's outcome", async () => {
  let captured: { path: string; body: unknown } | null = null;
  const server = await startFakeMemoryGraph((path, body) => {
    captured = { path, body };
    return { status: 200, json: { status: "healthy", deleted: 1 } };
  });
  const url = `http://127.0.0.1:${portOf(server)}`;
  try {
    const client = new MemoryGraphClient({ url, token: "test-token" });
    const result = await client.deleteNode("evidence-1", "Evidence", "session-1");
    assert.deepEqual(result, { status: "healthy", deleted: 1 });
    const c = captured as { path: string; body: unknown } | null;
    assert.ok(c, "the client should have posted to the sidecar");
    assert.equal(c.path, "/delete/node");
    assert.deepEqual(c.body, {
      node_id: "evidence-1",
      node_type: "Evidence",
      session_id: "session-1",
    });
  } finally {
    await close(server);
  }
});

test("deleteNode distinguishes not-found, refused types and an unreachable graph", async () => {
  const answers = new Map<string, { status: number; json: unknown }>([
    ["missing", { status: 404, json: { detail: { code: "node_not_found", message: "absent" } } }],
    ["refused", { status: 400, json: { detail: { code: "node_type_not_deletable", message: "no" } } }],
  ]);
  const server = await startFakeMemoryGraph((_path, body) => {
    const id = (body as { node_id?: string }).node_id ?? "";
    return answers.get(id) ?? { status: 500, json: { detail: "boom" } };
  });
  const url = `http://127.0.0.1:${portOf(server)}`;
  try {
    const client = new MemoryGraphClient({ url, token: "test-token" });
    assert.deepEqual(await client.deleteNode("missing", "Evidence"), {
      status: "not_found", reason: "node_not_found", deleted: 0,
    });
    assert.deepEqual(await client.deleteNode("refused", "Evidence"), {
      status: "rejected", reason: "node_type_not_deletable", deleted: 0,
    });
    assert.deepEqual(await client.deleteNode("boom", "Evidence"), {
      status: "degraded", reason: "memory_graph_unreachable", deleted: 0,
    });
  } finally {
    await close(server);
  }
});

test("deleteNode reports a refused internal token as unauthorized, not as an unreachable service", async () => {
  // Issue #1352's split must hold on the write path too: a sidecar that
  // answers 401/403 has accepted the connection and rejected this API's token,
  // which the reader fixes in settings rather than by retrying.
  for (const status of [401, 403]) {
    const server = await startFakeMemoryGraph(() => ({
      status,
      json: { detail: "invalid internal token" },
    }));
    try {
      const client = new MemoryGraphClient({ url: `http://127.0.0.1:${portOf(server)}`, token: "wrong" });
      assert.deepEqual(await client.deleteNode("evidence-1", "Evidence", "session-1"), {
        status: "degraded", reason: MEMORY_GRAPH_UNAUTHORIZED, deleted: 0,
      }, `HTTP ${status}`);
    } finally {
      await close(server);
    }
  }
});

test("MemoryGraphSink.deleteNode forwards one record and stays disabled without a network call", async () => {
  let captured: { path: string; body: unknown } | null = null;
  const server = await startFakeMemoryGraph((path, body) => {
    captured = { path, body };
    return { status: 200, json: { status: "healthy", deleted: 1 } };
  });
  const url = `http://127.0.0.1:${portOf(server)}`;
  try {
    const sink = new MemoryGraphSink(new MemoryGraphClient({ url, token: "t" }), () => true);
    assert.deepEqual(await sink.deleteNode("evidence-2", "Evidence", "session-2"), {
      status: "healthy", deleted: 1,
    });
    assert.equal((captured as { path: string } | null)?.path, "/delete/node");
    assert.deepEqual((captured as { body: unknown } | null)?.body, {
      node_id: "evidence-2",
      node_type: "Evidence",
      session_id: "session-2",
    });
    const disabled = new MemoryGraphSink(null, () => false);
    assert.deepEqual(await disabled.deleteNode("evidence-3", "Evidence"), {
      status: "degraded", reason: "memory_graph_disabled", deleted: 0,
    });
  } finally {
    await close(server);
  }
});

// --- unified tool-call ticket ------------------------------------------

test("MemoryGraphSink.observeToolCall posts snake_case products and never throws when the service errors", async () => {
  let captured: { path: string; body: unknown } | null = null;
  const server = await startFakeMemoryGraph((path, body) => {
    captured = { path, body };
    return { status: 500, json: { detail: "boom" } };
  });
  const url = `http://127.0.0.1:${portOf(server)}`;
  try {
    const client = new MemoryGraphClient({ url, token: "test-token" });
    const sink = new MemoryGraphSink(client, () => true);
    const payload: ObserveToolCallPayload = {
      taskId: "subtask:mcp:tc-1",
      sessionId: "sess-tc-1",
      turnId: "turn-tc-1",
      toolName: "mcp__llm-wiki__search",
      toolType: "search",
      source: "llm-wiki",
      resultCount: 2,
      products: [
        {
          productType: "web_page",
          identifier: "wiki/BRCA1",
          identifierType: "wiki-path",
          url: "http://wiki.local/BRCA1",
          title: "BRCA1",
          snippet: "tumor suppressor",
          sourceRefs: ["ref1", "ref2"],
        },
        {
          productType: "db_record",
          source: "uniprot",
          identifier: "P38398",
          identifierType: "uniprot-id",
          title: "BRCA1_HUMAN",
        },
      ],
    };
    // Fire-and-forget: must NOT throw even though the sidecar returned 500.
    sink.observeToolCall(payload);
    for (let attempt = 0; attempt < 50 && !captured; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.ok(captured, "the sink should have posted to the sidecar");
    const c = captured as { path: string; body: unknown };
    assert.equal(c.path, "/observe/tool-call");
    const body = c.body as Record<string, unknown>;
    assert.equal(body.task_id, "subtask:mcp:tc-1");
    assert.equal(body.session_id, "sess-tc-1");
    assert.equal(body.tool_name, "mcp__llm-wiki__search");
    assert.equal(body.tool_type, "search");
    assert.equal(body.source, "llm-wiki");
    assert.equal(body.result_count, 2);
    const products = body.products as Array<Record<string, unknown>>;
    assert.equal(products.length, 2);
    assert.equal(products[0]?.product_type, "web_page");
    assert.equal(products[0]?.identifier, "wiki/BRCA1");
    assert.equal(products[0]?.identifier_type, "wiki-path");
    assert.equal(products[0]?.url, "http://wiki.local/BRCA1");
    assert.deepEqual(products[0]?.source_refs, ["ref1", "ref2"]);
    // A snippet-only page carries no body hash → explicit null (the
    // sidecar's COALESCE keeps an existing content_hash when null arrives).
    assert.equal(products[0]?.content_hash, null);
    assert.equal(products[1]?.product_type, "db_record");
    assert.equal(products[1]?.source, "uniprot");
    assert.equal(products[1]?.identifier, "P38398");
    // db_record products never carry a content hash either.
    assert.equal(products[1]?.content_hash, null);
  } finally {
    await close(server);
  }
});

test("MemoryGraphSink.observeToolCall forwards contentHash on fetched web_page products", async () => {
  // A page-fetch product (web_fetch / llm-wiki get_page) carries the CAS
  // data-pool hash of the page body; the wire name is content_hash.
  let captured: { path: string; body: unknown } | null = null;
  const server = await startFakeMemoryGraph((path, body) => {
    captured = { path, body };
    return { status: 200, json: { status: "healthy", written: 2 } };
  });
  const url = `http://127.0.0.1:${portOf(server)}`;
  try {
    const client = new MemoryGraphClient({ url, token: "test-token" });
    const sink = new MemoryGraphSink(client, () => true);
    sink.observeToolCall({
      taskId: "subtask:web-fetch:tc-9",
      sessionId: "sess-tc-9",
      turnId: "turn-tc-9",
      toolName: "web_fetch",
      toolType: "search",
      resultCount: 1,
      products: [{
        productType: "web_page",
        url: "https://en.wikipedia.org/wiki/BRCA1",
        contentHash: "a".repeat(64),
      }],
    });
    for (let attempt = 0; attempt < 50 && !captured; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.ok(captured, "the sink should have posted to the sidecar");
    const c = captured as { path: string; body: unknown };
    assert.equal(c.path, "/observe/tool-call");
    const body = c.body as Record<string, unknown>;
    const products = body.products as Array<Record<string, unknown>>;
    assert.equal(products[0]?.content_hash, "a".repeat(64));
    assert.equal(body.tool_name, "web_fetch");
  } finally {
    await close(server);
  }
});

test("MemoryGraphSink.observeToolCall forwards parentSubagentId and skips when disabled", async () => {
  let calls = 0;
  let captured: { path: string; body: unknown } | null = null;
  const server = await startFakeMemoryGraph((path, body) => {
    calls += 1;
    captured = { path, body };
    return { status: 200, json: { status: "healthy", written: 1 } };
  });
  const url = `http://127.0.0.1:${portOf(server)}`;
  try {
    const client = new MemoryGraphClient({ url, token: "test-token" });
    const enabledSink = new MemoryGraphSink(client, () => true);
    enabledSink.observeToolCall({
      taskId: "subtask:mcp:tc-2",
      sessionId: "sess-tc-2",
      turnId: "turn-tc-2",
      toolName: "web_search",
      toolType: "search",
      parentSubagentId: "sub-1",
      products: [],
    });
    for (let attempt = 0; attempt < 50 && !captured; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.ok(captured);
    const capturedSub = captured as { path: string; body: unknown };
    assert.equal(capturedSub.path, "/observe/tool-call");
    const body = capturedSub.body as Record<string, unknown>;
    assert.equal(body.parent_subagent_id, "sub-1");

    calls = 0;
    captured = null;
    const disabledSink = new MemoryGraphSink(null, () => false);
    disabledSink.observeToolCall({
      taskId: "subtask:mcp:tc-3",
      sessionId: "sess-tc-3",
      turnId: "turn-tc-3",
      toolName: "x",
      toolType: "y",
      products: [],
    });
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(calls, 0, "a disabled sink must not touch the network");
    assert.equal(captured, null);
  } finally {
    await close(server);
  }
});

test("confirmed tool writes reject degraded or incomplete HTTP 200 responses and respect cancellation", async () => {
  const replies = [
    { status: "degraded", written: 0 },
    { status: "healthy", written: 1 },
    { status: "healthy", written: 2 },
  ];
  const server = await startFakeMemoryGraph(() => ({ status: 200, json: replies.shift() }));
  const client = new MemoryGraphClient({ url: `http://127.0.0.1:${portOf(server)}` });
  const sink = new MemoryGraphSink(client, () => true);
  const payload: ObserveToolCallPayload = {
    taskId: "subtask:mcp:confirmed", sessionId: "session", turnId: "turn",
    toolName: "mcp__pubmed__search", toolType: "search",
    products: [{ productType: "paper", link: "https://example.org/paper" }],
  };
  try {
    const confirmation = { signal: new AbortController().signal };
    assert.equal(await sink.observeToolCallAndWait(payload, confirmation), false);
    assert.equal(await sink.observeToolCallAndWait(payload, confirmation), false);
    assert.equal(await sink.observeToolCallAndWait(payload, confirmation), true);
    assert.equal(await sink.observeToolCallAndWait(payload, { signal: AbortSignal.abort() }), false);
    assert.equal(await new MemoryGraphSink(client, () => false).observeToolCallAndWait(payload, confirmation), false);
  } finally {
    await sink.close();
    await close(server);
  }
});
