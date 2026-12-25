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
 * V01: history mappings follow the versions actually packed, and a
 * multi-session restore writes every mapping whose evidence came back.
 * Two writable copies of one imported snapshot keep the same source id
 * isolated. Synthetic adapters only. Native MMseqs2 and Foldseek remain
 * unverified.
 */

import { createTest } from "../../../test/support/tagged/compat.mjs";
const { test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64"] });
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import type { TestContext } from "node:test";
import type { ResearchContinuationOperation } from "@sciencediscovery/schema";
import { importResearchPackage } from "@sciencediscovery/research-package";

import { closeApiServer, createApiServer } from "./http/index.js";
import { offlineMcpTransport } from "./mcp/offline-transport.fixture.js";
import type { ServerConfig } from "./bootstrap/config.js";
import { waitUntil } from "../../../test/helpers/wait-until.js";
import { HISTORY_MAPPING_FORMAT } from "./research-history-mapping.js";
import type { HistoryMapping } from "./research-history-query.js";

type Version = { id: string; content: { hash: string } };
type Artifact = { id: string; logicalName?: string; name?: string };
type HistoryQueryBody = {
  hits: Array<{
    caseId: string;
    citations: Array<{ versionId: string; sha256: string; name: string }>;
    channels: Array<{ channel: string; sourceId: string; objectId: string }>;
  }>;
  nativeVerified: boolean;
  channels: Array<{ channel: string; called?: boolean; callCount?: number; status: string; hits: unknown[] }>;
};
type SessionView = { id: string; researchSnapshot?: { operationId: string; role?: string } };

async function fixture(context: TestContext) {
  const root = await mkdtemp(resolve(tmpdir(), "history-package-scope-"));
  const graph = createServer(async (request, response) => {
    for await (const _chunk of request) { /* drain */ }
    response.setHeader("content-type", "application/json");
    if (request.url === "/internal/research-package/export") {
      response.end(JSON.stringify({ nodes: [], edges: [] }));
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
  const sequenceCalls = { count: 0 };
  const dependencies = {
    mcpTransport: offlineMcpTransport,
    historyAdapters: {
      sequence: {
        async search(query: { versionId: string; generation: number }) {
          sequenceCalls.count += 1;
          return ["mmseqs-a", "mmseqs-b", "mmseqs-pin"].map((externalId) => ({
            channel: "sequence" as const, externalId,
            objectId: query.versionId, generation: query.generation,
            basis: { metric: "bits", value: 42, unit: "bit" },
          }));
        },
      },
    },
    measureResearchPackageCapacity: async () => ({
      freeDiskBytes: Number.POSITIVE_INFINITY,
      freeMemoryBytes: Number.POSITIVE_INFINITY,
    }),
  };
  let server = createApiServer(config, dependencies);
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  context.after(async () => {
    await closeApiServer(server);
    await new Promise<void>((done) => graph.close(() => done()));
    await rm(root, { force: true, recursive: true });
  });
  let origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const restart = async () => {
    await closeApiServer(server);
    server = createApiServer(config, dependencies);
    await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
    origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  };
  const raw = async (path: string, init: RequestInit = {}) =>
    await fetch(`${origin}${path}`, { ...init, headers: { authorization: "Bearer test-token", ...(init.headers ?? {}) } });
  const request = async (path: string, init: RequestInit = {}) => {
    const response = await raw(path, init);
    const text = await response.text();
    assert.equal(response.ok, true, `${path}: ${response.status} ${text}`);
    return text ? JSON.parse(text) : undefined;
  };
  return { request, raw, restart, root, sequenceCalls };
}

async function uploadCsv(raw: (path: string, init?: RequestInit) => Promise<Response>, sessionId: string, name: string, body: string) {
  const form = new FormData();
  form.append("files", new Blob([body], { type: "text/csv" }), name);
  const response = await raw(`/api/sessions/${sessionId}/workspace/upload?conflict=overwrite`, { method: "POST", body: form });
  assert.equal(response.status, 201, await response.text());
}

async function published(request: (path: string, init?: RequestInit) => Promise<unknown>, sessionId: string, name: string) {
  const artifacts = await request(`/api/sessions/${sessionId}/artifacts`) as Artifact[];
  const artifact = artifacts.find((item) => String(item.logicalName ?? item.name ?? "").includes(name));
  assert.ok(artifact, `missing artifact ${name} in ${sessionId}: ${JSON.stringify(artifacts)}`);
  const versions = await request(`/api/sessions/${sessionId}/artifacts/${artifact!.id}/versions`) as Version[];
  const version = versions.at(-1);
  assert.ok(version);
  return version!;
}

async function saveCase(request: (path: string, init?: RequestInit) => Promise<unknown>, sessionId: string, versionId: string) {
  return await request(`/api/sessions/${sessionId}/research-cases`, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({
      goal: "align", action: "search", outcome: "hit", conditions: "batch A",
      limitations: "one sequence", evidenceVersionIds: [versionId],
    }),
  }) as { caseId: string };
}

function mappingOf(scopeId: string, externalId: string, sourceId: string, caseId: string, version: Version, evidence = version): HistoryMapping {
  return {
    scopeId, channel: "sequence", generation: 1, externalId, sourceId,
    caseId, versionId: version.id, evidenceVersionId: evidence.id, sha256: evidence.content.hash,
  };
}

async function queryHits(request: (path: string, init?: RequestInit) => Promise<unknown>, sessionId: string, versionId: string) {
  return await request(`/api/sessions/${sessionId}/research-history/query`, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ object: { versionId }, channels: ["sequence"] }),
  }) as HistoryQueryBody;
}

async function copyFromSnapshot(
  request: (path: string, init?: RequestInit) => Promise<unknown>,
  snapshotSessionId: string,
  requestId: string,
) {
  const started = await request(`/api/sessions/${snapshotSessionId}/research-continuations`, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ requestId }),
  }) as ResearchContinuationOperation;
  const copied = await waitUntil(async () =>
    await request(`/api/sessions/${snapshotSessionId}/research-continuations/${started.id}`) as ResearchContinuationOperation,
  (operation) => operation.state !== "copying", { intervalMs: 50, description: requestId });
  assert.equal(copied.state, "ready", copied.error ?? "");
  assert.ok(copied.entrySessionId);
  return copied.entrySessionId!;
}

function assertCitedLocally(query: HistoryQueryBody, version: Version, sourceId: string) {
  assert.equal(query.nativeVerified, false);
  assert.equal(query.hits.length > 0, true, JSON.stringify(query));
  const sequence = query.channels.find((channel) => channel.channel === "sequence");
  assert.equal(sequence?.called, true);
  assert.equal(sequence?.callCount, 1);
  assert.equal(sequence?.status, "hits");
  for (const hit of query.hits) {
    assert.equal(hit.channels.some((channel) => channel.sourceId === sourceId && channel.objectId === version.id), true, JSON.stringify(hit));
    assert.equal(hit.citations.some((citation) => citation.versionId === version.id && citation.sha256 === version.content.hash), true, JSON.stringify(hit));
  }
}

function assertUnmapped(query: HistoryQueryBody) {
  assert.equal(query.nativeVerified, false);
  assert.equal(query.hits.length, 0, JSON.stringify(query));
  const sequence = query.channels.find((channel) => channel.channel === "sequence");
  assert.equal(sequence?.called, true);
  assert.equal(sequence?.callCount, 1);
  assert.equal(sequence?.status, "empty");
}

function packedMappings(bytes: Buffer) {
  const records = importResearchPackage(bytes).records as {
    historyMappings?: HistoryMapping[];
    artifacts?: Array<{ versions: Array<{ id: string }> }>;
  };
  return {
    mappings: records.historyMappings ?? [],
    versionIds: (records.artifacts ?? []).flatMap((artifact) => artifact.versions.map((version) => version.id)),
  };
}

test("single-session export keeps only packed mappings and multi-session restore writes every recovered mapping", async (context) => {
  const { request, raw, restart, root } = await fixture(context);
  const project = await request("/api/projects", {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ name: "history-scope" }),
  }) as { id: string; firstSession: { id: string } };
  const sessionA = project.firstSession.id;
  const sessionB = (await request(`/api/projects/${project.id}/sessions`, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ title: "session-b" }),
  }) as { id: string }).id;

  await uploadCsv(raw, sessionA, "session-a.csv", "id,seq\n1,AAAA\n");
  await uploadCsv(raw, sessionB, "session-b.csv", "id,seq\n1,CCCC\n");
  const versionA = await published(request, sessionA, "session-a.csv");
  const versionB = await published(request, sessionB, "session-b.csv");
  const caseA = await saveCase(request, sessionA, versionA.id);
  const caseB = await saveCase(request, sessionB, versionB.id);
  const scopeId = `project:${project.id}`;
  const mappingA = mappingOf(scopeId, "mmseqs-a", "source-a", caseA.caseId, versionA);
  const mappingB = mappingOf(scopeId, "mmseqs-b", "source-b", caseB.caseId, versionB);
  assert.equal((await request(`/api/sessions/${sessionA}/research-history/import`, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ mappings: [mappingA] }),
  }) as { imported: number }).imported, 1);
  assert.equal((await request(`/api/sessions/${sessionB}/research-history/import`, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ mappings: [mappingB] }),
  }) as { imported: number }).imported, 1);

  const pin = mappingOf(scopeId, "mmseqs-pin", "source-pin", caseA.caseId, versionA, versionB);
  const stored = JSON.parse(await readFile(resolve(root, "research-history", "mappings.json"), "utf8")) as {
    format: string; scopes: Record<string, { generation: number; retired: boolean; mappings: HistoryMapping[]; sourceEpochs: Record<string, number> }>;
  };
  stored.scopes[scopeId]!.mappings.push(pin);
  await mkdir(resolve(root, "research-history"), { recursive: true });
  await writeFile(resolve(root, "research-history", "mappings.json"), `${JSON.stringify({ format: HISTORY_MAPPING_FORMAT, scopes: stored.scopes }, null, 2)}\n`);
  await restart();

  for (const level of ["necessary", "complete"] as const) {
    const exportedResponse = await raw(`/api/projects/${project.id}/research-package?sessionId=${sessionA}&level=${level}`);
    assert.equal(exportedResponse.ok, true, await exportedResponse.clone().text());
    const exported = Buffer.from(await exportedResponse.arrayBuffer());
    const packed = packedMappings(exported);
    assert.equal(packed.versionIds.includes(versionA.id), true, `${level} missing session A version`);
    assert.equal(packed.versionIds.includes(versionB.id), false, `${level} leaked session B version`);
    assert.equal(packed.mappings.length, 1, `${level} mappings=${JSON.stringify(packed.mappings)}`);
    assert.equal(packed.mappings[0]?.caseId, caseA.caseId);
    assert.equal(packed.mappings[0]?.sourceId, "source-a");
    assert.equal(packed.mappings[0]?.versionId, versionA.id);
    assert.equal(packed.mappings[0]?.sha256, versionA.content.hash);
    const leaked = JSON.stringify(packed.mappings);
    assert.equal(leaked.includes(caseB.caseId), false);
    assert.equal(leaked.includes("source-b"), false);
    assert.equal(leaked.includes(versionB.id), false);
    assert.equal(leaked.includes(versionB.content.hash), false);
    assert.equal(leaked.includes("source-pin"), false);
  }

  const projectExportResponse = await raw(`/api/projects/${project.id}/research-package?level=complete`);
  assert.equal(projectExportResponse.ok, true, await projectExportResponse.clone().text());
  const projectExport = Buffer.from(await projectExportResponse.arrayBuffer());
  const projectPacked = packedMappings(projectExport);
  assert.equal(projectPacked.mappings.some((row) => row.sourceId === "source-a"), true);
  assert.equal(projectPacked.mappings.some((row) => row.sourceId === "source-b"), true);
  assert.equal(projectPacked.mappings.some((row) => row.sourceId === "source-pin" && row.evidenceVersionId === versionB.id), true);

  const target = await request("/api/projects", {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ name: "history-scope-target" }),
  }) as { id: string; firstSession: { id: string } };
  const imported = await raw(`/api/projects/${target.id}/research-package/import?sessionId=${target.firstSession.id}`, {
    method: "POST", body: projectExport,
  });
  assert.equal(imported.ok, true, await imported.text());
  const importedSessions = await request(`/api/projects/${target.id}/sessions?state=all`) as Array<{ id: string }>;
  const restoredA = importedSessions.find((session) => session.id === target.firstSession.id) ?? importedSessions[0]!;
  const artifactsA = await request(`/api/sessions/${restoredA.id}/artifacts`) as Artifact[];
  const restoredSessionA = artifactsA.some((item) => String(item.logicalName ?? item.name ?? "") === "session-a.csv")
    ? restoredA.id
    : importedSessions.find((session) => session.id !== restoredA.id)!.id;
  const restoredSessionB = importedSessions.map((session) => session.id).find((id) => id !== restoredSessionA)!;
  const restoredVersionA = await published(request, restoredSessionA, "session-a.csv");
  const restoredVersionB = await published(request, restoredSessionB, "session-b.csv");
  const afterImportA = await queryHits(request, restoredSessionA, restoredVersionA.id);
  const afterImportB = await queryHits(request, restoredSessionB, restoredVersionB.id);
  assert.equal(afterImportA.nativeVerified, false);
  assert.equal(afterImportA.hits.length > 0, true, JSON.stringify(afterImportA));
  assert.equal(afterImportB.hits.length > 0, true, JSON.stringify(afterImportB));

  await restart();
  const reopenedA = await queryHits(request, restoredSessionA, restoredVersionA.id);
  const reopenedB = await queryHits(request, restoredSessionB, restoredVersionB.id);
  assert.equal(reopenedA.hits.length > 0, true, JSON.stringify(reopenedA));
  assert.equal(reopenedB.hits.length > 0, true, `reopened second mapping missing: ${JSON.stringify(reopenedB)}`);

  const started = await request(`/api/sessions/${restoredSessionA}/research-continuations`, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ requestId: "history-scope-copy" }),
  }) as ResearchContinuationOperation;
  const copied = await waitUntil(async () =>
    await request(`/api/sessions/${restoredSessionA}/research-continuations/${started.id}`) as ResearchContinuationOperation,
  (operation) => operation.state !== "copying", { intervalMs: 50, description: "history scope copy" });
  assert.equal(copied.state, "ready", copied.error ?? "");
  const copyId = copied.entrySessionId!;
  const copyVersionA = await published(request, copyId, "session-a.csv");
  const copyHitsA = await queryHits(request, copyId, copyVersionA.id);
  assert.equal(copyHitsA.hits.length > 0, true, JSON.stringify(copyHitsA));

  const revoked = await request(`/api/sessions/${copyId}/research-history/sources/source-a`, { method: "DELETE" }) as { removed: number };
  assert.equal(revoked.removed > 0, true);
  const afterRevokeA = await queryHits(request, copyId, copyVersionA.id);
  assert.equal(afterRevokeA.hits.length, 0);
  const stillB = await queryHits(request, restoredSessionB, restoredVersionB.id);
  assert.equal(stillB.hits.length > 0, true, JSON.stringify(stillB));

  const beforeFail = JSON.parse(await readFile(resolve(root, "research-history", "mappings.json"), "utf8")) as {
    scopes: Record<string, unknown>;
  };
  const failTarget = await request("/api/projects", {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ name: "history-scope-fail" }),
  }) as { id: string; firstSession: { id: string } };
  const failed = await raw(`/api/projects/${failTarget.id}/research-package/import?sessionId=${failTarget.firstSession.id}`, {
    method: "POST", body: Buffer.from("not-a-research-package"),
  });
  assert.equal(failed.ok, false);
  const afterFail = JSON.parse(await readFile(resolve(root, "research-history", "mappings.json"), "utf8")) as {
    scopes: Record<string, { mappings?: unknown[] }>;
  };
  assert.deepEqual(Object.keys(afterFail.scopes).sort(), Object.keys(beforeFail.scopes).sort());
});

test("two writable copies of one snapshot keep source-a isolated after unmap and reopen", async (context) => {
  const { request, raw, restart, root, sequenceCalls } = await fixture(context);
  const project = await request("/api/projects", {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ name: "history-copy-scope" }),
  }) as { id: string; firstSession: { id: string } };
  const sessionA = project.firstSession.id;
  await uploadCsv(raw, sessionA, "session-a.csv", "id,seq\n1,AAAA\n");
  const versionA = await published(request, sessionA, "session-a.csv");
  const caseA = await saveCase(request, sessionA, versionA.id);
  assert.equal((await request(`/api/sessions/${sessionA}/research-history/import`, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ mappings: [mappingOf(`project:${project.id}`, "mmseqs-a", "source-a", caseA.caseId, versionA)] }),
  }) as { imported: number }).imported, 1);

  const exportedResponse = await raw(`/api/projects/${project.id}/research-package?sessionId=${sessionA}&level=complete`);
  assert.equal(exportedResponse.ok, true, await exportedResponse.clone().text());
  const exported = Buffer.from(await exportedResponse.arrayBuffer());
  const packed = packedMappings(exported);
  assert.equal(packed.mappings.some((row) => row.sourceId === "source-a" && row.versionId === versionA.id), true);

  const target = await request("/api/projects", {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ name: "history-copy-scope-target" }),
  }) as { id: string; firstSession: { id: string } };
  const imported = await raw(`/api/projects/${target.id}/research-package/import?sessionId=${target.firstSession.id}`, {
    method: "POST", body: exported,
  });
  assert.equal(imported.ok, true, await imported.text());
  const snapshotId = target.firstSession.id;
  const snapshotSession = await request(`/api/sessions/${snapshotId}`) as SessionView;
  const snapshotVersion = await published(request, snapshotId, "session-a.csv");
  assert.equal(snapshotVersion.content.hash, versionA.content.hash);
  assert.notEqual(snapshotVersion.id, versionA.id);

  const copy1 = await copyFromSnapshot(request, snapshotId, "history-copy-scope-1");
  const copy2 = await copyFromSnapshot(request, snapshotId, "history-copy-scope-2");
  const copy1Session = await request(`/api/sessions/${copy1}`) as SessionView;
  const copy2Session = await request(`/api/sessions/${copy2}`) as SessionView;
  const copy1Version = await published(request, copy1, "session-a.csv");
  const copy2Version = await published(request, copy2, "session-a.csv");
  assert.equal(copy1Version.content.hash, snapshotVersion.content.hash);
  assert.equal(copy2Version.content.hash, snapshotVersion.content.hash);
  assert.equal(new Set([snapshotVersion.id, copy1Version.id, copy2Version.id]).size, 3);
  assert.equal(new Set([
    snapshotSession.researchSnapshot?.operationId,
    copy1Session.researchSnapshot?.operationId,
    copy2Session.researchSnapshot?.operationId,
  ]).size, 3);

  const snapshotHits = await queryHits(request, snapshotId, snapshotVersion.id);
  const copy1Hits = await queryHits(request, copy1, copy1Version.id);
  const copy2Hits = await queryHits(request, copy2, copy2Version.id);
  assertCitedLocally(snapshotHits, snapshotVersion, "source-a");
  assertCitedLocally(copy1Hits, copy1Version, "source-a");
  assertCitedLocally(copy2Hits, copy2Version, "source-a");
  assert.equal(copy1Hits.hits.some((hit) => hit.citations.some((citation) => citation.versionId === copy2Version.id)), false);
  assert.equal(copy2Hits.hits.some((hit) => hit.citations.some((citation) => citation.versionId === copy1Version.id)), false);
  assert.equal(snapshotHits.hits.some((hit) => hit.citations.some((citation) => (
    citation.versionId === copy1Version.id || citation.versionId === copy2Version.id
  ))), false);

  const beforeForeign = sequenceCalls.count;
  const foreign = await raw(`/api/sessions/${copy1}/research-history/query`, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ object: { versionId: copy2Version.id }, channels: ["sequence"] }),
  });
  assert.equal(foreign.status, 404, await foreign.text());
  assert.equal(sequenceCalls.count, beforeForeign);

  const snapshotDelete = await raw(`/api/sessions/${snapshotId}/research-history/sources/source-a`, { method: "DELETE" });
  assert.equal(snapshotDelete.status, 409, await snapshotDelete.text());
  assertCitedLocally(await queryHits(request, snapshotId, snapshotVersion.id), snapshotVersion, "source-a");

  const removed = await request(`/api/sessions/${copy1}/research-history/sources/source-a`, { method: "DELETE" }) as { removed: number };
  assert.equal(removed.removed > 0, true);
  const beforeUnmapQuery = sequenceCalls.count;
  assertUnmapped(await queryHits(request, copy1, copy1Version.id));
  assert.equal(sequenceCalls.count, beforeUnmapQuery + 1);
  assertCitedLocally(await queryHits(request, snapshotId, snapshotVersion.id), snapshotVersion, "source-a");
  assertCitedLocally(await queryHits(request, copy2, copy2Version.id), copy2Version, "source-a");

  const stored = JSON.parse(await readFile(resolve(root, "research-history", "mappings.json"), "utf8")) as {
    scopes: Record<string, { mappings: HistoryMapping[] }>;
  };
  const snapshotScope = `snapshot:${snapshotSession.researchSnapshot!.operationId}`;
  const copy1Scope = `snapshot:${copy1Session.researchSnapshot!.operationId}`;
  const copy2Scope = `snapshot:${copy2Session.researchSnapshot!.operationId}`;
  assert.equal((stored.scopes[copy1Scope]?.mappings ?? []).some((row) => row.sourceId === "source-a"), false);
  assert.equal((stored.scopes[snapshotScope]?.mappings ?? []).some((row) => (
    row.sourceId === "source-a" && row.versionId === snapshotVersion.id
  )), true);
  assert.equal((stored.scopes[copy2Scope]?.mappings ?? []).some((row) => (
    row.sourceId === "source-a" && row.versionId === copy2Version.id
  )), true);

  await restart();
  const beforeReopenUnmap = sequenceCalls.count;
  assertUnmapped(await queryHits(request, copy1, copy1Version.id));
  assert.equal(sequenceCalls.count, beforeReopenUnmap + 1);
  assertCitedLocally(await queryHits(request, snapshotId, snapshotVersion.id), snapshotVersion, "source-a");
  assertCitedLocally(await queryHits(request, copy2, copy2Version.id), copy2Version, "source-a");
});
