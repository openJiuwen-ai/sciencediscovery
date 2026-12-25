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
 * P06: import, source deletion and query share one persistent mapping store
 * through the real HTTP entry. Synthetic adapters only; native MMseqs2 and
 * Foldseek remain unverified.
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

async function fixture(context: TestContext, generation: { value: number; objectId: string }) {
  const root = await mkdtemp(resolve(tmpdir(), "history-http-"));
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
          return [{
            channel: "sequence", externalId: "mmseqs-1", objectId: generation.objectId, generation: generation.value,
            basis: { metric: "bits", value: 42, unit: "bit" },
          }];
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
  return { request, root, origin };
}

test("HTTP import, source deletion and query share the persistent mapping store", async (context) => {
  const generation = { value: 1, objectId: "" };
  const { request, origin } = await fixture(context, generation);
  const project = await request("/api/projects", {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ name: "history-http" }),
  }) as { id: string; firstSession: { id: string } };
  await request(`/api/projects/${project.id}/research-package/import?sessionId=${project.firstSession.id}`, {
    method: "POST", body: Buffer.from(researchHistoryFixture().bytes),
  });
  const started = await request(`/api/sessions/${project.firstSession.id}/research-continuations`, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ requestId: "history-http-copy" }),
  }) as ResearchContinuationOperation;
  const copied = await waitUntil(async () =>
    await request(`/api/sessions/${project.firstSession.id}/research-continuations/${started.id}`) as ResearchContinuationOperation,
  (operation) => operation.state !== "copying", { intervalMs: 50, description: "history copy" });
  assert.equal(copied.state, "ready", copied.error ?? "");
  const sessionId = copied.entrySessionId!;
  const artifacts = await request(`/api/sessions/${sessionId}/artifacts`) as { id: string }[];
  const versions = await request(`/api/sessions/${sessionId}/artifacts/${artifacts[0]!.id}/versions`) as { id: string; content: { hash: string } }[];
  generation.objectId = versions[0]!.id;
  const saved = await request(`/api/sessions/${sessionId}/research-cases`, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({
      goal: "align", action: "search", outcome: "hit", conditions: "batch A",
      limitations: "one sequence", evidenceVersionIds: [versions[0]!.id],
    }),
  }) as { caseId: string };
  const mapping = {
    channel: "sequence",
    externalId: "mmseqs-1",
    versionId: versions[0]!.id,
    sourceId: "source-a",
    caseId: saved.caseId,
    evidenceVersionId: versions[0]!.id,
    sha256: versions[0]!.content.hash,
  };
  const imported = await request(`/api/sessions/${sessionId}/research-history/import`, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ mappings: [mapping] }),
  }) as { imported: number };
  assert.equal(imported.imported, 1);
  const channelStatus = await request(`/api/sessions/${sessionId}/research-history`) as {
    nativeVerified: boolean;
    channels: Array<{ channel: string; status: string; reason?: string }>;
  };
  assert.equal(channelStatus.nativeVerified, false);
  assert.equal(channelStatus.channels.find((item) => item.channel === "sequence")?.status, "unavailable");
  assert.equal(channelStatus.channels.find((item) => item.channel === "structure")?.status, "unavailable");
  const first = await request(`/api/sessions/${sessionId}/research-history/query`, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ object: { versionId: versions[0]!.id }, channels: ["sequence", "structure"] }),
  }) as {
    nativeVerified: boolean;
    hits: Array<{ caseId: string; channels: Array<{ channel: string; basis: { value: number } }> }>;
    channels: Array<{ channel: string; status: string; hits: unknown[] }>;
  };
  assert.equal(first.nativeVerified, false);
  assert.equal(first.hits[0]?.caseId, saved.caseId);
  assert.equal(first.hits[0]?.channels.length, 1);
  assert.equal(first.channels.find((item) => item.channel === "sequence")?.status, "hits");
  assert.equal(first.channels.find((item) => item.channel === "structure")?.status, "closed");
  assert.equal("score" in (first.hits[0] ?? {}), false);

  await request(`/api/sessions/${sessionId}/research-history/sources/source-a`, { method: "DELETE" });
  const afterDelete = await request(`/api/sessions/${sessionId}/research-history/query`, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ object: { versionId: versions[0]!.id }, channels: ["sequence"] }),
  }) as { hits: unknown[] };
  assert.equal(afterDelete.hits.length, 0);

  const lateResponse = await fetch(`${origin}/api/sessions/${sessionId}/research-history/mappings`, {
    method: "POST",
    headers: { authorization: "Bearer test-token", "content-type": "application/json" },
    body: JSON.stringify({ ...mapping, generation: 1, sourceEpoch: 1 }),
  });
  assert.equal(lateResponse.status, 409);
  const afterLate = await request(`/api/sessions/${sessionId}/research-history/query`, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ object: { versionId: versions[0]!.id }, channels: ["sequence"] }),
  }) as { hits: unknown[] };
  assert.equal(afterLate.hits.length, 0);

  const renewed = await request(`/api/sessions/${sessionId}/research-history/mappings`, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify(mapping),
  }) as { accepted: boolean };
  assert.equal(renewed.accepted, true);
  const afterSave = await request(`/api/sessions/${sessionId}/research-history/query`, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ object: { versionId: versions[0]!.id }, channels: ["sequence"] }),
  }) as { hits: { caseId: string }[] };
  assert.equal(afterSave.hits[0]?.caseId, saved.caseId);
});
