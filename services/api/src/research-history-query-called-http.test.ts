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
 * P07: preview query reports per-channel called from actual adapter dispatch.
 *
 * A missing adapter stays called false and closed. A configured adapter that
 * returns no hits is called true and empty. A configured adapter that throws
 * the same "channel closed" text is called true and unavailable. Native
 * MMseqs2 and Foldseek stay unverified.
 */

import { createTest } from "../../../test/support/tagged/compat.mjs";
const { test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64"] });
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import type { TestContext } from "node:test";

import { closeApiServer, createApiServer } from "./http/index.js";
import { offlineMcpTransport } from "./mcp/offline-transport.fixture.js";
import type { ServerConfig } from "./bootstrap/config.js";
import { researchHistoryFixture } from "../../../test/support/research-package.fixture.js";
import type { ResearchContinuationOperation } from "@sciencediscovery/schema";
import { waitUntil } from "../../../test/helpers/wait-until.js";

function assertCurrentDispatch(
  response: {
    channels: ReadonlyArray<{ channel: string; called?: boolean; callCount?: number }>;
    elapsedMs?: number;
  } | undefined,
  delta: Partial<Record<"sequence" | "structure", number>>,
  expectedElapsedMs?: number,
): void {
  assert.ok(response);
  const expected = Object.entries(delta);
  assert.deepEqual(
    response.channels.map(row => row.channel).sort(),
    expected.map(([name]) => name).sort(),
    "exactly the requested channels, without duplicates",
  );
  for (const [name, count] of expected) {
    const row: { channel: string; called?: boolean; callCount?: number } | undefined =
      response.channels.find(item => item.channel === name);
    assert.ok(row);
    assert.ok(Number.isSafeInteger(count) && count >= 0);
    assert.equal(row.callCount, count, name + " dispatches in this request only");
    assert.equal(row.called, count > 0, name + " called must match dispatches");
  }
  assert.ok(typeof response.elapsedMs === "number" && Number.isFinite(response.elapsedMs)
    && response.elapsedMs >= 0, "current response must expose a valid elapsedMs, including zero");
  if (expectedElapsedMs !== undefined) assert.equal(response.elapsedMs, expectedElapsedMs);
}

test("HTTP preview query reports called from dispatch facts", async (context: TestContext) => {
  const root = await mkdtemp(resolve(tmpdir(), "history-query-called-"));
  const calls = { sequence: 0, structure: 0 };
  const snapshots: Array<{ nodes: Array<{ id: string; properties: { session_id: string } }>; edges: Array<{ source: string; target: string }> }> = [];
  const graph = createServer(async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : {};
    response.setHeader("content-type", "application/json");
    if (request.url === "/internal/research-package/import") snapshots.push(body);
    if (request.url === "/internal/research-package/export") {
      const selected = snapshots.map((snapshot) => {
        const nodes = snapshot.nodes.filter((node) => body.session_ids.includes(node.properties.session_id));
        const keys = new Set(nodes.map((node) => node.id));
        return { nodes, edges: snapshot.edges.filter((edge) => keys.has(edge.source) && keys.has(edge.target)) };
      });
      response.end(JSON.stringify({ nodes: selected.flatMap((snapshot) => snapshot.nodes), edges: selected.flatMap((snapshot) => snapshot.edges) }));
    } else response.end(JSON.stringify({ ok: true, status: "healthy", reason: "not_available" }));
  });
  await new Promise<void>((done) => graph.listen(0, "127.0.0.1", done));
  const config: ServerConfig = {
    authToken: "test-token", dataDir: root, host: "127.0.0.1", port: 0,
    gatewayIdleTimeoutMs: 240_000, gatewayTurnTimeoutMs: 0, kernelIdleTimeoutMs: 0,
    modelCatalogPath: resolve(root, "absent.json"), paperPythonPath: resolve(root, "no-python"), paperWorkerPath: resolve(root, "no-worker"),
    permissionWaitTimeoutMs: 0, runnerExecTimeoutMs: 0, runnerMaxOutputBytes: 1_000_000, runnerMaxWorkspaceBytes: 10_737_418_240,
    runnerToken: "runner-test-token", runnerUrl: "http://127.0.0.1:1", sshConfigPath: resolve(root, "ssh-config"), staticDir: resolve(root, "no-web"),
    workspaceUpload: { maxFileBytes: 1_000_000, maxRequestBytes: 10_000_000, maxWorkspaceBytes: 10_737_418_240 },
    memoryGraph: { url: `http://127.0.0.1:${(graph.address() as AddressInfo).port}`, internalToken: "test" }, evolve: { url: "http://127.0.0.1:1", internalToken: "test" },
  };
  const server = createApiServer(config, {
    mcpTransport: offlineMcpTransport,
    historyAdapters: {
      sequence: {
        async search() {
          calls.sequence += 1;
          return [];
        },
      },
      structure: {
        async search() {
          calls.structure += 1;
          throw new Error("channel closed");
        },
      },
    },
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  context.after(async () => {
    await closeApiServer(server);
    await new Promise<void>((done) => graph.close(() => done()));
    await rm(root, { force: true, recursive: true });
  });
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const request = async (path: string, init: RequestInit = {}) => {
    const response = await fetch(`${origin}${path}`, {
      ...init,
      headers: { authorization: "Bearer test-token", ...(init.headers ?? {}) },
    });
    const text = await response.text();
    assert.equal(response.ok, true, `${path}: ${response.status} ${text}`);
    return text ? JSON.parse(text) : undefined;
  };

  const project = await request("/api/projects", {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ name: "history-query-called" }),
  }) as { id: string; firstSession: { id: string } };
  await request(`/api/projects/${project.id}/research-package/import?sessionId=${project.firstSession.id}`, {
    method: "POST", body: Buffer.from(researchHistoryFixture().bytes),
  });
  const started = await request(`/api/sessions/${project.firstSession.id}/research-continuations`, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ requestId: "history-query-called-copy" }),
  }) as ResearchContinuationOperation;
  const copied = await waitUntil(async () =>
    await request(`/api/sessions/${project.firstSession.id}/research-continuations/${started.id}`) as ResearchContinuationOperation,
  (operation) => operation.state !== "copying", { intervalMs: 50, description: "called preview copy" });
  assert.equal(copied.state, "ready", copied.error ?? "");
  const sessionId = copied.entrySessionId!;
  const artifacts = await request(`/api/sessions/${sessionId}/artifacts`) as { id: string }[];
  const versions = await request(`/api/sessions/${sessionId}/artifacts/${artifacts[0]!.id}/versions`) as { id: string }[];

  const query = await request(`/api/sessions/${sessionId}/research-history/query`, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ object: { versionId: versions[0]!.id }, channels: ["sequence", "structure"] }),
  }) as {
    nativeVerified: boolean;
    elapsedMs?: number;
    hits: unknown[];
    channels: Array<{ channel: string; called?: boolean; callCount?: number; status: string; reason?: string; hits: unknown[] }>;
  };
  assert.equal(calls.sequence, 1);
  assert.equal(calls.structure, 1);
  assertCurrentDispatch(query, calls);
  assert.equal(query.nativeVerified, false);
  assert.equal(query.hits.length, 0);
  assert.equal(query.channels.find((item) => item.channel === "sequence")?.called, true);
  assert.equal(query.channels.find((item) => item.channel === "sequence")?.status, "empty");
  assert.equal(query.channels.find((item) => item.channel === "structure")?.called, true);
  assert.equal(query.channels.find((item) => item.channel === "structure")?.status, "unavailable");
  assert.equal(query.channels.find((item) => item.channel === "structure")?.reason, "channel closed");
});
