// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0 (the "License");
import { createTest } from "../../../test/support/tagged/compat.mjs";
const { test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64"] });
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { gunzipSync, gzipSync } from "node:zlib";
import { EventEmitter, once } from "node:events";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import type { AddressInfo } from "node:net";
import type { TestContext } from "node:test";
import { RESEARCH_PACKAGE_MAX_BYTES, RESEARCH_PACKAGE_MAX_MAX_BYTES, RESEARCH_PACKAGE_MAX_METADATA_BYTES, createResearchPackage, importResearchPackage, estimateResearchPackageBytes, researchPackageArchiveBytes, sha256, type ResearchPackageExportProfile, jsonByteLength } from "@sciencediscovery/research-package";
import { createApiServer, closeApiServer } from "./http/index.js";
import { IDEA_RESEARCH_EXPORT_OMISSION } from "./research-snapshots.js";
import { rejoinTrajectoryMembers } from "./research-package-members.js";
import type { ApiServerDependencies } from "./http/index.js";
import { ApiStatusError } from "./http/api-status-error.js";
import { ResearchExportPreviews } from "./research-export-previews.js";
import { offlineMcpTransport } from "./mcp/offline-transport.fixture.js";
import { SAMPLE_SESSION_MARKER } from "./sample-session/index.js";
import { createServer } from "node:http";
import { researchHistoryFixture, researchTrajectoryFixture } from "../../../test/support/research-package.fixture.js";
import type { TrajectoryIndex, TrajectoryDetail } from "@sciencediscovery/trajectory";
import type { ServerConfig } from "./bootstrap/config.js";
import type { ArtifactVersionProvenance, WorkspaceFileProvenance, SessionRun, AgentShellExecution, SessionRunEvent, ArtifactReviewRun, Claim, EvidenceItem, EvidenceLink } from "@sciencediscovery/schema";
import type { SessionDetail, ResearchContinuationOperation } from "@sciencediscovery/schema";
import { waitUntil } from "../../../test/helpers/wait-until.js";
import { CaseIndexService, FileCaseIndex } from "./research-case-index.js";

/**
 * Follow a Research continuation from the answer that started it until it leaves `copying`.
 *
 * The copy runs in the background after that answer. A wall-clock deadline bounds the wait, not a
 * count of polls: on a loaded host the copy can finish correctly after 100 polls' worth of time.
 */
async function settledContinuation<T extends { state: string }>(started: T, read: () => Promise<T>): Promise<T> {
  let pending: T | undefined = started;
  return await waitUntil(async () => {
    const current = pending ?? await read();
    pending = undefined;
    return current;
  }, (operation) => operation.state !== "copying", {
    intervalMs: 50,
    description: "Research continuation leaving `copying`",
    describe: (operation) => `state ${operation.state}`,
  });
}

async function fixture(context: TestContext, graphAvailable = false, sampleSession = false, dependencies: Partial<ApiServerDependencies> = {}) {
  const root = await mkdtemp(resolve(tmpdir(), "research-package-http-"));
  const snapshots: ReturnType<typeof researchHistoryFixture>["records"]["memoryGraph"][] = [];
  let graphExports = 0;
  const graphEvents = new EventEmitter();
  // Toggleable so one test can import while the service is healthy, break it and
  // import again, then repair it — the sequence that produces a newer incomplete
  // copy beside an older complete one (#1626 review F3).
  const graphState = { available: graphAvailable };
  const graph = createServer(async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : {};
    response.setHeader("content-type", "application/json");
    if (!graphState.available) { response.writeHead(503); response.end('{}'); return; }
    if (request.url === "/internal/research-package/import") snapshots.push(body);
    if (request.url === "/internal/research-package/export") {
      graphExports++;
      graphEvents.emit("export");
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
    sampleSession, authToken: "test-token", dataDir: root, host: "127.0.0.1", port: 0,
    gatewayIdleTimeoutMs: 240_000, gatewayTurnTimeoutMs: 0, kernelIdleTimeoutMs: 0,
    modelCatalogPath: resolve(root, "absent.json"), paperPythonPath: resolve(root, "no-python"), paperWorkerPath: resolve(root, "no-worker"),
    permissionWaitTimeoutMs: 0, runnerExecTimeoutMs: 0, runnerMaxOutputBytes: 1_000_000, runnerMaxWorkspaceBytes: 10_737_418_240,
    runnerToken: "runner-test-token", runnerUrl: "http://127.0.0.1:1", sshConfigPath: resolve(root, "ssh-config"), staticDir: resolve(root, "no-web"),
    workspaceUpload: { maxFileBytes: 1_000_000, maxRequestBytes: 10_000_000, maxWorkspaceBytes: 10_737_418_240 },
    memoryGraph: { url: `http://127.0.0.1:${(graph.address() as AddressInfo).port}`, internalToken: "test" }, evolve: { url: "http://127.0.0.1:1", internalToken: "test" },
  };
  let server = createApiServer(config, {
    mcpTransport: offlineMcpTransport,
    // These tests exercise HTTP/package semantics. Use an ample synthetic capacity
    // so a small CI runner cannot turn the over-cap acknowledgement case into a
    // 507 before the request reaches the behavior under test; a case that cares
    // about the charge overrides it through `dependencies`.
    measureResearchPackageCapacity: async () => ({
      freeDiskBytes: Number.POSITIVE_INFINITY,
      freeMemoryBytes: Number.POSITIVE_INFINITY,
    }),
    ...dependencies,
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  context.after(async () => {
    await closeApiServer(server);
    await new Promise<void>((done) => graph.close(() => done()));
    // Preview and versioning writes can finish one tick after close. Retry the
    // directory removal instead of treating a leftover index.json as a leak.
    let last: unknown;
    for (let attempt = 0; attempt < 20; attempt += 1) {
      try {
        await rm(root, { force: true, recursive: true });
        return;
      } catch (error) {
        last = error;
        if ((error as NodeJS.ErrnoException).code !== "ENOTEMPTY" && (error as NodeJS.ErrnoException).code !== "EBUSY") throw error;
        await new Promise((done) => setTimeout(done, 50));
      }
    }
    throw last;
  });
  let origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const restart = async () => {
    await closeApiServer(server);
    server = createApiServer(config, {
      mcpTransport: offlineMcpTransport,
      measureResearchPackageCapacity: async () => ({
        freeDiskBytes: Number.POSITIVE_INFINITY,
        freeMemoryBytes: Number.POSITIVE_INFINITY,
      }),
      ...dependencies,
    });
    await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
    origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  };
  const rawRequest = async (path: string, init: RequestInit = {}) => {
    return await fetch(`${origin}${path}`, { ...init, headers: { authorization: "Bearer test-token", ...(init.headers ?? {}) } });
  };
  const request = async (path: string, init: RequestInit = {}) => {
    const response = await rawRequest(path, init);
    assert.ok(response.ok, `${path}: ${response.status} ${response.ok ? "" : await response.text()}`);
    return response;
  };
  let projectSequence = 0;
  const project = async () => await (await request("/api/projects", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ name: `科研恢复验证 ${++projectSequence}` }) })).json() as { id: string; firstSession: { id: string } };
  const waitForGraphExports = async (count: number) => {
    const signal = AbortSignal.timeout(30_000);
    while (graphExports < count) await once(graphEvents, "export", { signal });
  };
  return { rawRequest, request, project, snapshots, restart, root, graphExports: () => graphExports, waitForGraphExports,
    setGraphAvailable: (available: boolean) => { graphState.available = available; } };
}

const date = "2026-10-20T10:00:00.000Z";

test("incremental previews match exported evidence and profile sizes", async (context) => {
  const { request, project } = await fixture(context, true);
  const target = await project();
  const historical = researchTrajectoryFixture();
  await request(`/api/projects/${target.id}/research-package/import?sessionId=${target.firstSession.id}`, { method: "POST", body: Buffer.from(historical.bytes) });
  // Session bootstrap reads this alongside the imported transcript. It must
  // remain readable without attempting a write transaction on locked evidence.
  const configuration = await request(`/api/sessions/${target.firstSession.id}/configuration-requests`);
  assert.equal(configuration.status, 200);
  assert.ok(Array.isArray((await configuration.json() as { items: unknown[] }).items));
  for (const level of ["necessary", "complete"]) for (const trajectory of [false, true]) for (const memory of [false, true]) {
    const query = `sessionId=${target.firstSession.id}&level=${level}&includeFullTrajectory=${Number(trajectory)}&includeFullMemoryGraph=${Number(memory)}`;
    const base = `/api/projects/${target.id}/research-package`;
    const preview = await (await request(`${base}/preview?${query}`)).json() as {
      estimatedBytes: number; maxBytes?: number; archiveBytes?: number; downloadBytes?: number; recordsBytes?: number };
    const download = await (await request(`${base}?${query}`)).arrayBuffer();
    const exported = importResearchPackage(new Uint8Array(download));
    const exportedInput = {
      source: exported.manifest.source, records: exported.records, readme: Buffer.from(exported.readme).toString(),
      omissions: exported.manifest.omissions, exportProfile: exported.manifest.exportProfile,
      objects: [...exported.objects].map(([path, bytes]) => ({ path, bytes })),
      // A schema-2 export carries the trajectory as members, so the package the
      // endpoint produced has them too: measuring the pointers alone would leave
      // their entries and payload out of every number the dialog shows.
      trajectoryMembers: [...exported.trajectoryMembers.values()],
    };
    assert.equal(preview.estimatedBytes, estimateResearchPackageBytes(exportedInput), query);
    // The dialog gates on these two fields: the shared cap, and the exact tar size
    // the exporter refuses on (which is not the same number as the estimate above).
    assert.equal(preview.maxBytes, RESEARCH_PACKAGE_MAX_BYTES, query);
    assert.equal(preview.archiveBytes, researchPackageArchiveBytes(exportedInput), query);
    // The dialog presents `downloadBytes` as the download, because the saved file is
    // the gzip archive (#1347). It is derived from the tar above plus a bounded 256 KiB
    // gzip of the records sample — no archive build — and must stay in the same order
    // as the bytes this very endpoint just produced, rather than echoing the tar.
    assert.equal(typeof preview.downloadBytes, "number", query);
    assert.ok(preview.downloadBytes! < preview.archiveBytes!, query);
    // ...and it must predict the download far better than the uncompressed tar did:
    // the old headline was the tar, which is what #1347 is about. The ratio is an
    // estimate (JSON compresses further than images), so the bound is on the error,
    // not on an exact byte count.
    const downloadError = Math.abs(preview.downloadBytes! - download.byteLength);
    const tarError = Math.abs(preview.archiveBytes! - download.byteLength);
    assert.ok(downloadError < tarError / 2,
      `${query}: download estimate ${preview.downloadBytes} vs actual ${download.byteLength} (tar was ${preview.archiveBytes})`);
    assert.ok(preview.downloadBytes! > download.byteLength * 0.5
      && preview.downloadBytes! < download.byteLength * 2,
      `${query}: estimate ${preview.downloadBytes} actual ${download.byteLength} tar ${preview.archiveBytes}`);
    // #1539 review: `records.json` is what the importer reads whole, and the preview
    // has to report the bytes the writer actually serialises - skeleton plus the
    // trajectory detail it inlines. Comparing against the exported package's own
    // records is the assertion that fails when `additionalRecordBytes` is dropped.
    assert.equal(preview.recordsBytes, jsonByteLength(exported.records), query);
    // A package this fixture just exported cannot be over its own cap: a mismatch
    // here would mean the dialog refuses work the server would happily do.
    assert.ok(preview.archiveBytes! <= preview.maxBytes!, query);
  }
});

/** The fields the dialog's two scope cards consume from one preview answer. */
type ProfilePreview = { revision: string; estimatedBytes: number; archiveBytes?: number; downloadBytes?: number;
  maxBytes?: number; exportProfile?: ResearchPackageExportProfile; files?: Array<{ path: string; selected?: boolean }> };
type DefaultPreviews = { revision: string; necessary: ProfilePreview; complete: ProfilePreview };

/** The parts of an exported package these assertions read. */
type ExportedEvidence = {
  sessions: Array<{ trajectory?: { index: { entries: Array<{ id: string }> } } }>;
  memoryGraph?: { nodes: Array<{ id: string }> };
};

test("the default complete profile is a superset of necessary, and both estimates predict the download (#1629)", async (context) => {
  // Issue #1629: the dialog showed 完整导出 smaller than 必要导出 because the default
  // complete profile emptied the trajectory index and kept only memory counts. The
  // cards must compare one measure on one scope, complete must contain everything
  // necessary contains, and the measurement must stay near the produced file — not
  // the ~5x tar the reporter saw before #1347.
  const { request, project } = await fixture(context, true);
  const source = await project();
  const historical = researchTrajectoryFixture();
  await request(`/api/projects/${source.id}/research-package/import?sessionId=${source.firstSession.id}`,
    { method: "POST", body: Buffer.from(historical.bytes) });
  const defaults = async (projectId: string, sessionId: string) => {
    return await (await request(`/api/projects/${projectId}/research-package/preview?sessionId=${sessionId}&defaults=1`)).json() as DefaultPreviews;
  };
  const download = async (projectId: string, sessionId: string, level: "necessary" | "complete") => {
    const query = `sessionId=${sessionId}&level=${level}&includeFullTrajectory=0&includeFullMemoryGraph=0`;
    return Buffer.from(await (await request(`/api/projects/${projectId}/research-package?${query}`)).arrayBuffer());
  };
  const packageOf = (bytes: Buffer) => importResearchPackage(new Uint8Array(bytes)).records as ExportedEvidence;
  const entryIds = (records: ExportedEvidence) => new Set((records.sessions[0]?.trajectory?.index.entries ?? []).map((entry) => entry.id));
  const nodeIds = (records: ExportedEvidence) => new Set((records.memoryGraph?.nodes ?? []).map((node) => node.id));
  /** The invariants that must hold for the pair the dialog shows. */
  const assertSuperset = (label: string, previews: DefaultPreviews) => {
    assert.equal(previews.necessary.revision, previews.revision, label);
    assert.equal(previews.complete.revision, previews.revision, label);
    context.diagnostic(`${label}: necessary download ${previews.necessary.downloadBytes} B (tar ${previews.necessary.archiveBytes} B), complete download ${previews.complete.downloadBytes} B (tar ${previews.complete.archiveBytes} B)`);
    // Same measure (the gzip download), same scope, so the ordering is meaningful.
    assert.ok(previews.complete.downloadBytes! >= previews.necessary.downloadBytes!, `${label}: download ${previews.complete.downloadBytes} < ${previews.necessary.downloadBytes} (tars ${previews.complete.archiveBytes} >= ${previews.necessary.archiveBytes})`);
    assert.ok(previews.complete.archiveBytes! >= previews.necessary.archiveBytes!, `${label}: tar ${previews.complete.archiveBytes} < ${previews.necessary.archiveBytes}`);
    const complete = previews.complete.exportProfile!.included;
    const necessary = previews.necessary.exportProfile!.included;
    assert.ok(complete.trajectoryEvents >= necessary.trajectoryEvents, `${label}: trajectory ${complete.trajectoryEvents} < ${necessary.trajectoryEvents}`);
    assert.ok(complete.memoryNodes >= necessary.memoryNodes, `${label}: memory ${complete.memoryNodes} < ${necessary.memoryNodes}`);
    // The fixture carries both kinds of evidence, so an ordering of 0 >= 0 must not pass.
    assert.ok(necessary.trajectoryEvents > 0 && necessary.memoryNodes > 0, label);
    // The cap still measures the uncompressed archive, not the download.
    assert.equal(previews.necessary.maxBytes, RESEARCH_PACKAGE_MAX_BYTES, label);
    assert.equal(previews.complete.maxBytes, RESEARCH_PACKAGE_MAX_BYTES, label);
  };
  /** One level's estimate against the archive endpoint actually produced. */
  const assertEstimate = (label: string, previews: DefaultPreviews, level: "necessary" | "complete", actual: Buffer) => {
    const preview = previews[level];
    assert.ok(preview.downloadBytes! > actual.byteLength * 0.5 && preview.downloadBytes! < actual.byteLength * 2,
      `${label} ${level}: estimate ${preview.downloadBytes} vs actual ${actual.byteLength}`);
    assert.ok(preview.downloadBytes! < preview.archiveBytes!, `${label} ${level}: the download is the compressed archive`);
    assert.ok(preview.archiveBytes! <= preview.maxBytes!, `${label} ${level}: the tar stays under its cap`);
    context.diagnostic(`${label} ${level}: estimate ${preview.downloadBytes} B vs actual ${actual.byteLength} B (tar ${preview.archiveBytes} B)`);
  };

  const first = await defaults(source.id, source.firstSession.id);
  assertSuperset("first export", first);
  const firstNecessary = await download(source.id, source.firstSession.id, "necessary");
  const firstComplete = await download(source.id, source.firstSession.id, "complete");
  assertEstimate("first export", first, "necessary", firstNecessary);
  assertEstimate("first export", first, "complete", firstComplete);
  // The packages themselves: every trajectory entry and memory node necessary
  // carries is in complete as well (#1629's "complete loses necessary evidence").
  const firstNecessaryRecords = packageOf(firstNecessary);
  const firstCompleteRecords = packageOf(firstComplete);
  assert.ok(entryIds(firstNecessaryRecords).size > 0, "the fixture's necessary package carries trajectory summaries");
  for (const id of entryIds(firstNecessaryRecords)) assert.ok(entryIds(firstCompleteRecords).has(id), `complete dropped trajectory entry ${id}`);
  assert.ok(nodeIds(firstNecessaryRecords).size > 0, "the fixture's necessary package carries the traceable graph");
  for (const id of nodeIds(firstNecessaryRecords)) assert.ok(nodeIds(firstCompleteRecords).has(id), `complete dropped memory node ${id}`);

  // A custom selection preview must measure its own record bytes, not reuse the
  // sample a raw-trajectory profile appended to the shared per-revision one. That
  // sharing reported 1.8-2.1 KiB for a real 4.9-5.1 KiB custom download (#1629
  // review 2), so this runs after defaults=1 has built all five profiles.
  const allPaths = (first.complete.files ?? []).filter((file) => file.selected !== false).map((file) => file.path);
  assert.ok(allPaths.length > 0, "the fixture's default selection has a workspace file to customise");
  for (const level of ["necessary", "complete"] as const) {
    const query = new URLSearchParams({ sessionId: source.firstSession.id, level, includeFullTrajectory: "0", includeFullMemoryGraph: "0", customFiles: "1" });
    for (const path of allPaths) query.append("filePath", path);
    const preview = await (await request(`/api/projects/${source.id}/research-package/preview?${query}`)).json() as ProfilePreview;
    const actual = Buffer.from(await (await request(`/api/projects/${source.id}/research-package?${query}`)).arrayBuffer());
    assert.ok(preview.downloadBytes! > actual.byteLength * 0.5 && preview.downloadBytes! < actual.byteLength * 2,
      `customAll after defaults ${level}: estimate ${preview.downloadBytes} vs actual ${actual.byteLength}`);
    context.diagnostic(`customAll after defaults ${level}: estimate ${preview.downloadBytes} B vs actual ${actual.byteLength} B`);
  }

  // Re-export of an imported necessary package: the reporter's flow. The imported
  // session has trajectory summaries and no run streams, so only the complete
  // default's summarized walk can keep them — the same measure and ordering apply.
  const next = await project();
  await request(`/api/projects/${next.id}/research-package/import?sessionId=${next.firstSession.id}`,
    { method: "POST", body: firstNecessary });
  const imported = await defaults(next.id, next.firstSession.id);
  assertSuperset("imported re-export", imported);
  const importedNecessary = await download(next.id, next.firstSession.id, "necessary");
  const importedComplete = await download(next.id, next.firstSession.id, "complete");
  assertEstimate("imported re-export", imported, "necessary", importedNecessary);
  assertEstimate("imported re-export", imported, "complete", importedComplete);
  const importedCompleteRecords = packageOf(importedComplete);
  assert.ok(entryIds(packageOf(importedNecessary)).size > 0, "the re-exported necessary package keeps its summaries");
  for (const id of entryIds(packageOf(importedNecessary))) assert.ok(entryIds(importedCompleteRecords).has(id), `re-exported complete dropped trajectory entry ${id}`);
});

test("complete keeps a cross-session artifact dependency that necessary pulls into scope (#1629)", async (context) => {
  // A session export's necessary closure follows artifact inputs into other sessions
  // and carries those source sessions. Complete used to keep only the target
  // session's versions, so a dependency that necessary carried could be missing from
  // complete and make it the smaller card. Complete must contain that closure too.
  const { request, project } = await fixture(context);
  const target = await project();
  const base = researchHistoryFixture();
  const importedBase = importResearchPackage(base.bytes);
  const records = structuredClone(base.records) as typeof base.records & { sessions: unknown[]; artifacts: unknown[] };
  const content = base.records.artifacts[0]!.versions[0]!.content;
  const dependency = {
    id: "artifact-dependency", projectId: "fixture-project", createdInSessionId: "fixture-dependency",
    createdInSessionTitle: "Dependency", sessionId: "fixture-dependency", name: "inputs/raw.csv",
    logicalName: "inputs/raw.csv", kind: "dataset", origin: "user_upload", currentVersion: 1,
    createdAt: base.date, updatedAt: base.date,
    versions: [{ id: "version-dependency", artifactId: "artifact-dependency", sessionId: "fixture-dependency",
      projectId: "fixture-project", version: 1, createdAt: base.date, content,
      objectPath: content.hash, executionRunIds: [], inputArtifactVersionIds: [], turnId: "run-dependency" }],
  };
  records.sessions.push({ session: { id: "fixture-dependency", title: "Dependency" }, messages: [] });
  records.artifacts.push(dependency);
  // The target session's artifact now depends on a version owned by the other session.
  (records.artifacts[0] as { versions: { inputArtifactVersionIds: string[] }[] }).versions[0]!.inputArtifactVersionIds = ["version-dependency"];
  const bytes = createResearchPackage({ source: importedBase.manifest.source, records,
    objects: [...importedBase.objects].map(([path, bytes]) => ({ path, bytes })) }).bytes;
  const restored = await (await request(`/api/projects/${target.id}/research-package/import`, { method: "POST", body: Buffer.from(bytes) })).json() as { importedSessionIds: string[] };
  assert.equal(restored.importedSessionIds.length, 2, "both package sessions are restored");
  const [dependent, dependencySession] = restored.importedSessionIds as [string, string];
  const packagePath = `/api/projects/${target.id}/research-package`;
  const read = async (level: "necessary" | "complete") => importResearchPackage(new Uint8Array(await (await request(`${packagePath}?sessionId=${dependent}&level=${level}&includeFullTrajectory=0&includeFullMemoryGraph=0`)).arrayBuffer()));
  const previews = await (await request(`${packagePath}/preview?sessionId=${dependent}&defaults=1`)).json() as DefaultPreviews;
  assert.ok(previews.complete.archiveBytes! >= previews.necessary.archiveBytes!, "complete's tar is not smaller");
  assert.ok(previews.complete.downloadBytes! >= previews.necessary.downloadBytes!, "complete's download is not smaller");
  const names = (pkg: ReturnType<typeof importResearchPackage>) => new Set(((pkg.records as { artifacts?: Array<{ logicalName: string }> }).artifacts ?? []).map((artifact) => artifact.logicalName));
  const sessionIds = (pkg: ReturnType<typeof importResearchPackage>) => new Set(((pkg.records as { sessions?: Array<{ session: { id: string } }> }).sessions ?? []).map((record) => record.session.id));
  const necessary = await read("necessary");
  const complete = await read("complete");
  assert.ok(names(necessary).has("inputs/raw.csv"), "necessary carries the dependency artifact");
  for (const name of names(necessary)) assert.ok(names(complete).has(name), `complete dropped artifact ${name}`);
  assert.ok(sessionIds(necessary).has(dependencySession), "necessary carries the dependency's source session");
  for (const id of sessionIds(necessary)) assert.ok(sessionIds(complete).has(id), `complete dropped source session ${id}`);
});

test("the download estimate keeps an already-compressed payload at its own size (#1347 F3.3)", async (context) => {
  // Review F3.3: a fixed ratio understates exactly the export that needs the warning
  // most. The preview classifies object bytes from names and media types it already
  // has — never by reading them — so a PNG is counted at its own size and text at the
  // text ratio. This pins the classification to the real downloaded bytes.
  const { request, project } = await fixture(context);
  const target = await project();
  const sized = async (sessionId: string, query: string) => {
    const base = `/api/projects/${target.id}/research-package`;
    const preview = await (await request(`${base}/preview?${query}`)).json() as {
      estimatedBytes: number; archiveBytes?: number; downloadBytes?: number };
    const download = await (await request(`${base}?${query}`)).arrayBuffer();
    return { preview, downloaded: download.byteLength };
  };
  const importInto = async (sessionId: string, extra: Array<{ path: string; bytes: Buffer }>) => {
    const pkg = researchTrajectoryFixture(extra);
    const response = await request(`/api/projects/${target.id}/research-package/import?sessionId=${sessionId}`, { method: "POST", body: Buffer.from(pkg.bytes) });
    assert.ok(response.ok);
  };
  const session = async (title: string) => (await (await request(`/api/projects/${target.id}/sessions`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ title }) })).json() as { id: string }).id;

  const opaqueSession = await session("Opaque payload session");
  const figure = randomBytes(300_000);
  await importInto(opaqueSession, [{ path: "figures/figure.png", bytes: figure }]);
  const opaque = await sized(opaqueSession, `sessionId=${opaqueSession}&level=complete&includeFullTrajectory=1`);
  // gzip cannot shrink the image, so the estimate keeps it near its full size...
  assert.ok(opaque.preview.downloadBytes! >= figure.byteLength,
    `opaque estimate ${opaque.preview.downloadBytes} vs image ${figure.byteLength}`);
  assert.ok(opaque.preview.downloadBytes! < opaque.downloaded * 1.5,
    `opaque estimate ${opaque.preview.downloadBytes} vs download ${opaque.downloaded}`);
  // ...while the same file as text is scaled down, which is what a single ratio would
  // wrongly do to the image too.
  const textSession = await session("Text payload session");
  const notes = Buffer.from("# Notes\n\n" + "the same measured sentence. ".repeat(12_000));
  await importInto(textSession, [{ path: "notes/notes.md", bytes: notes }]);
  const text = await sized(textSession, `sessionId=${textSession}&level=complete&includeFullTrajectory=1`);
  assert.ok(text.preview.downloadBytes! < text.preview.archiveBytes! * 0.5,
    `text estimate ${text.preview.downloadBytes} vs tar ${text.preview.archiveBytes}`);
});

test("an absent object is an omission while a corrupt one fails the export", async (context) => {
  // #1216 review 4 pins both halves of the probe's contract: presence is decided
  // without reading the payload, so an object that is gone is reported as an omission
  // and the package is still produced, while a copy that is present and does not hash
  // to its address fails the export instead of being dropped as if it were missing.
  const { rawRequest, request, project, root } = await fixture(context, true);
  const target = await project();
  await request(`/api/projects/${target.id}/research-package/import?sessionId=${target.firstSession.id}`, {
    method: "POST", body: Buffer.from(researchTrajectoryFixture().bytes),
  });
  const base = `/api/projects/${target.id}/research-package?sessionId=${target.firstSession.id}&level=complete`;
  const baseline = importResearchPackage(new Uint8Array(await (await request(base)).arrayBuffer()));
  // Every file whose name carries the address: the store keeps the object under more
  // than one layout (blob pool, legacy sha256 tree, version objects) and `read()`
  // falls through to the next copy, so removing one would leave it readable.
  const stored = async (hash: string) => {
    const listed = await readdir(root, { recursive: true });
    return listed.filter((entry): entry is string => typeof entry === "string" && entry.includes(hash)).map((entry) => resolve(root, entry));
  };
  // An artifact payload lives only in the CAS (a workspace payload is re-read from the
  // workspace file and re-added with the same address, so deleting its blob proves
  // nothing). Take the address the records name for an artifact version.
  const artifactRecords = (baseline.records as { artifacts?: Array<{ versions?: Array<{ objectPath?: string }> }> }).artifacts ?? [];
  const candidates = artifactRecords.flatMap((artifact) => (artifact.versions ?? []).map((version) => version.objectPath)).filter((path): path is string => Boolean(path));
  assert.ok(candidates.length, "the fixture exports at least one artifact payload from the CAS");
  let victim: { hash: string; layouts: string[] } | undefined;
  for (const hash of candidates) {
    const layouts = await stored(hash);
    if (layouts.length) { victim = { hash, layouts }; break; }
  }
  assert.ok(victim, "at least one carried artifact object lives in the CAS");

  // Every copy has to go: `read()` falls through to the next layout, so removing one
  // would leave the object readable and the omission would be a false pass.
  for (const layout of victim.layouts) await rm(layout, { force: true });
  const missing = importResearchPackage(new Uint8Array(await (await request(base)).arrayBuffer()));
  assert.ok(missing.manifest.omissions.some((item) => item.includes("CAS object not found") || item.includes(`cas:${victim.hash}:unavailable source object`)),
    `the absent object is named, not silently dropped: ${JSON.stringify(missing.manifest.omissions)}`);

  await writeFile(victim.layouts[0]!, "bytes that do not hash to this address");
  // The archive is written into the response as it packs, so a corrupt object aborts
  // the download instead of delivering a package with the object quietly dropped. The
  // store-level half of this contract — present for the probe, refused by `stream()`
  // with the integrity error — is pinned in packages/cas/src/index.test.ts.
  await assert.rejects(rawRequest(base), TypeError, "a corrupt-only object must not produce a package");
});

test("pending export previews return HTTP 409 for single and default profiles", async (context) => {
  const { rawRequest, project } = await fixture(context);
  const target = await project();
  context.mock.method(ResearchExportPreviews.prototype, "get", async () => {
    throw new ApiStatusError(409, "Export preview is pending", "EXPORT_PREVIEW_PENDING");
  });
  const endpoint = `/api/projects/${target.id}/research-package/preview?sessionId=${target.firstSession.id}`;
  for (const query of ["&level=complete", "&defaults=1"]) {
    const response = await rawRequest(`${endpoint}${query}`);
    assert.equal(response.status, 409);
    assert.equal((await response.json() as { code: string }).code, "EXPORT_PREVIEW_PENDING");
  }
});

test("a preview poll of a deleted project ends as gone instead of a 404", async (context) => {
  const { rawRequest, request, project } = await fixture(context);
  const target = await project();
  const endpoint = `/api/projects/${target.id}/research-package/preview?sessionId=${target.firstSession.id}`;
  assert.equal((await rawRequest(`${endpoint}&defaults=1`)).status, 200);
  await request(`/api/projects/${target.id}`, {
    method: "DELETE", headers: { "content-type": "application/json" }, body: JSON.stringify({ confirmationId: target.id }),
  });
  // The panel still has the Session on screen; its poll must end quietly, not
  // raise a browser resource error the mocked journey records (#1072).
  const gone = await rawRequest(`${endpoint}&defaults=1`);
  assert.equal(gone.status, 200);
  assert.deepEqual(await gone.json(), { state: "deleted" });
  // A one-shot preview read keeps reporting that its scope is gone.
  const single = await rawRequest(`${endpoint}&level=complete`);
  assert.equal(single.status, 404);
  // A download of a package that is gone is still a mistake worth reporting.
  const missingPackage = await rawRequest(`/api/projects/${target.id}/research-package?sessionId=${target.firstSession.id}`);
  assert.equal(missingPackage.status, 404);
});

test("async preview clients receive accepted pending state and recover for single and default profiles", async (context) => {
  const { rawRequest, project } = await fixture(context);
  const target = await project();
  let pending = true;
  let unavailable = false;
  context.mock.method(ResearchExportPreviews.prototype, "get", async () => {
    if (unavailable) throw new ApiStatusError(503, "Export storage unavailable", "EXPORT_STORAGE_UNAVAILABLE");
    if (pending) throw new ApiStatusError(409, "Export preview is pending", "EXPORT_PREVIEW_PENDING");
    return { revision: "settled", estimatedBytes: 42, files: [], omissions: [] };
  });
  const endpoint = `/api/projects/${target.id}/research-package/preview?sessionId=${target.firstSession.id}`;
  for (const query of ["&level=complete", "&defaults=1"]) {
    pending = true;
    const response = await rawRequest(`${endpoint}${query}`, { headers: { Prefer: "respond-async" } });
    assert.equal(response.status, 202);
    assert.equal(response.headers.get("preference-applied"), "respond-async");
    assert.equal(response.headers.get("cache-control"), "no-store");
    assert.equal((await response.json() as { code: string }).code, "EXPORT_PREVIEW_PENDING");
    pending = false;
    const ready = await rawRequest(`${endpoint}${query}`, { headers: { Prefer: "respond-async" } });
    assert.equal(ready.status, 200);
    assert.equal((await ready.json() as { revision: string }).revision, "settled");
  }
  unavailable = true;
  const failed = await rawRequest(`${endpoint}&level=complete`, { headers: { Prefer: "respond-async" } });
  assert.equal(failed.status, 503);
  assert.equal((await failed.json() as { code: string }).code, "EXPORT_STORAGE_UNAVAILABLE");
});

test("preview deletion ends the poll quietly while shutdown and the one-shot read keep their status", async (context) => {
  const { rawRequest, project } = await fixture(context);
  const target = await project();
  let failure: ApiStatusError;
  context.mock.method(ResearchExportPreviews.prototype, "get", async () => { throw failure; });
  const endpoint = `/api/projects/${target.id}/research-package/preview?sessionId=${target.firstSession.id}`;
  for (const [status, code] of [[404, "EXPORT_PREVIEW_RESOURCE_DELETED"], [503, "EXPORT_PREVIEW_SERVICE_CLOSED"]] as const) {
    failure = new ApiStatusError(status, "Preview intentionally stopped", code);
    // The one-shot read keeps its status; the polling shape ends as `gone`
    // because that is what a mounted panel asks and repeats (#1072).
    const single = await rawRequest(`${endpoint}&level=complete`, { headers: { Prefer: "respond-async" } });
    assert.equal(single.status, status);
    assert.equal((await single.json() as { code: string }).code, code);
    const polled = await rawRequest(`${endpoint}&defaults=1`, { headers: { Prefer: "respond-async" } });
    if (code === "EXPORT_PREVIEW_RESOURCE_DELETED") {
      assert.equal(polled.status, 200);
      assert.deepEqual(await polled.json(), { state: "deleted" });
    } else {
      assert.equal(polled.status, status);
      assert.equal((await polled.json() as { code: string }).code, code);
    }
  }
});

test("the first-install sample supports all five preview profiles without unshipped state objects", async (context) => {
  const f = await fixture(context, false, true);
  // [W37-②] The sample seed runs from the ready.then hook after listen, so
  // the projects listing is briefly empty. Wait for the seed's completion
  // marker before reading it: the seed's write order is project → session →
  // artifact blobs → files → marker LAST (its all-or-nothing signal), and
  // this test's fixture tears the data dir down while the artifact blobs are
  // still in flight — anything shallower than the marker races the seed's
  // tail (run 47013378955: the after hook hit ENOTEMPTY on
  // versioning/data/blobs/sha256). f.root is the data dir the marker lands in.
  const marker = resolve(f.root, SAMPLE_SESSION_MARKER);
  const seedDeadline = Date.now() + 30_000;
  for (;;) {
    if (existsSync(marker)) break;
    if (Date.now() >= seedDeadline) assert.fail("sample session did not finish seeding within 30s");
    await new Promise((done) => setTimeout(done, 100));
  }
  const projects = await (await f.request("/api/projects")).json() as { id: string }[];
  const projectId = projects[0]!.id;
  const sessions = await (await f.request(`/api/projects/${projectId}/sessions`)).json() as { id: string }[];
  const response = await f.rawRequest(`/api/projects/${projectId}/research-package/preview?sessionId=${sessions[0]!.id}&defaults=1`, { headers: { Prefer: "respond-async" } });
  assert.equal(response.status, 200);
  const previews = await response.json() as { revision: string; complete: { estimatedBytes: number }; completeWithTrajectory: { estimatedBytes: number } };
  assert.ok(previews.revision);
  assert.ok(previews.complete.estimatedBytes > 0);
  assert.ok(previews.completeWithTrajectory.estimatedBytes > previews.complete.estimatedBytes, "the recorded trajectory remains in the complete preview");
});

test("viewing a conversation does not warm previews; the export dialog computes the five profiles on demand", async (context) => {
  const f = await fixture(context, true);
  const target = await f.project();
  const sessionId = target.firstSession.id;
  await f.request(`/api/sessions/${sessionId}`);
  assert.equal(f.graphExports(), 0, "viewing a session must not start any export build");
  const endpoint = `/api/projects/${target.id}/research-package/preview?sessionId=${sessionId}`;
  const defaults = async () => await (await f.request(`${endpoint}&defaults=1`)).json() as { revision: string; complete: { estimatedBytes: number; files: { path: string; selected: boolean }[] } };
  const warmed = await defaults();
  const exports = f.graphExports();
  assert.ok(exports >= 5, "the export dialog computes the profiles it shows");
  await f.request(`${endpoint}&level=necessary&includeFullTrajectory=0`);
  await f.request(`${endpoint}&level=complete&includeFullTrajectory=0`);
  await f.request(`${endpoint}&level=complete&includeFullTrajectory=1`);
  assert.deepEqual(await defaults(), warmed);
  assert.equal(f.graphExports(), exports, "switching profiles and polling unchanged evidence reuse the background calculations");
  const workspace = resolve(f.root, "projects", target.id, "sessions", sessionId, "workspace");
  await mkdir(workspace, { recursive: true });
  await writeFile(resolve(workspace, "scratch.json"), JSON.stringify({ values: Array(100).fill(42) }));
  const changed = await defaults();
  assert.notEqual(changed.revision, warmed.revision);
  assert.ok(changed.complete.estimatedBytes > warmed.complete.estimatedBytes);
  assert.ok(changed.complete.files.some((file) => file.path === "scratch.json" && file.selected));
  const settled = f.graphExports();
  assert.deepEqual(await defaults(), changed);
  assert.equal(f.graphExports(), settled);
});

test("complete preview and download avoid aggregate record strings and retain imported trajectory details", async (context) => {
  const { request, project } = await fixture(context, true);
  const target = await project();
  const historical = researchTrajectoryFixture();
  await request(`/api/projects/${target.id}/research-package/import?sessionId=${target.firstSession.id}`, { method: "POST", body: Buffer.from(historical.bytes) });
  const stringify = JSON.stringify;
  JSON.stringify = ((value: unknown, replacer: never, space: never) => {
    if (value && typeof value === "object" && "sessions" in value && "artifacts" in value) throw new RangeError("Invalid string length");
    return stringify(value, replacer, space);
  }) as typeof JSON.stringify;
  let downloaded: Buffer;
  try {
    const preview = await (await request(`/api/projects/${target.id}/research-package/preview?sessionId=${target.firstSession.id}&level=complete`)).json() as { estimatedBytes: number; estimateKind: string };
    assert.equal(preview.estimateKind, "uncompressed");
    assert.ok(preview.estimatedBytes > 0);
    downloaded = Buffer.from(await (await request(`/api/projects/${target.id}/research-package?sessionId=${target.firstSession.id}&level=complete`)).arrayBuffer());
  } finally { JSON.stringify = stringify; }
  const exported = importResearchPackage(downloaded!);
  // The download is schema 2: its details travel as members, so the comparison is
  // made against the package a reader gets after the members are put back.
  const records = rejoinTrajectoryMembers(exported.records, exported.trajectoryMembers) as { sessions: Array<{ trajectory: { details: TrajectoryDetail[] } }> };
  assert.deepEqual(records.sessions[0]!.trajectory.details.map((detail) => detail.context?.input), historical.records.sessions[0]!.trajectory.details.map((detail) => detail.context?.input));
  const destination = await project();
  await request(`/api/projects/${destination.id}/research-package/import?sessionId=${destination.firstSession.id}`, { method: "POST", body: downloaded! });
  const trajectory = await (await request(`/api/sessions/${destination.firstSession.id}/trajectory`)).json() as TrajectoryIndex;
  for (const entry of trajectory.entries) {
    const detail = await (await request(`/api/sessions/${destination.firstSession.id}/trajectory/detail?id=${encodeURIComponent(entry.id)}`)).json() as TrajectoryDetail;
    assert.deepEqual(detail.context?.input, historical.records.sessions[0]!.trajectory.details[0]!.context?.input);
  }
});

test("importing a blocked run finishes it as cancelled and drops its blocked reason", async (context) => {
  const { request, project } = await fixture(context);
  const source = await project();
  const targetId = source.firstSession.id;
  await request(`/api/projects/${source.id}/research-package/import?sessionId=${targetId}`, {
    method: "POST", body: Buffer.from(evidencePackage(false, false, false, false, false, true)),
  });
  const runs = await (await request(`/api/sessions/${targetId}/runs`)).json() as SessionRun[];
  assert.equal(runs[0]?.status, "cancelled", "an unfinished imported run is terminal, not blocked");
  assert.equal(runs[0]?.blockedReason, undefined, "a cancelled copy must not keep the source run's wait name");
});

test("a package with a repeated or unusable Artifact version number is rejected before anything is created", async (context) => {
  const { rawRequest, project } = await fixture(context, true);
  const packageWith = (adjust: (versions: Array<{ version: number }>) => void) => {
    const source = evidencePackage();
    const parsed = importResearchPackage(source);
    const records = structuredClone(parsed.records) as { artifacts: Array<{ versions: Array<{ version: number }> }> };
    adjust(records.artifacts[0]!.versions);
    return createResearchPackage({
      objects: [...parsed.objects].map(([path, value]) => ({ path, bytes: value })),
      records,
      source: parsed.manifest.source,
    }).bytes;
  };
  const cases: Array<{ adjust: (versions: Array<{ version: number }>) => void; expected: RegExp; name: string }> = [
    // #1300: the numbers are restored verbatim, so a repeated one is refused up
    // front instead of leaving a duplicated version behind a failed import.
    { adjust: (versions) => { versions[1]!.version = 1; }, expected: /ARTIFACT_VERSION_DUPLICATE/u, name: "repeated" },
    // An unusable number is skipped by the restore, so that version would keep its
    // provisional number and collide with the package's number just as badly.
    { adjust: (versions) => { versions[0]!.version = 0; }, expected: /ARTIFACT_VERSION_INVALID/u, name: "unusable" },
  ];
  for (const { adjust, expected, name } of cases) {
    const target = await project();
    const response = await rawRequest(`/api/projects/${target.id}/research-package/import?sessionId=${target.firstSession.id}`, {
      body: Buffer.from(packageWith(adjust)),
      method: "POST",
    });
    assert.equal(response.status, 400, `${name} numbers must be refused`);
    const body = await response.json() as { error: string };
    assert.match(body.error, expected);
    const artifacts = await (await rawRequest(`/api/projects/${target.id}/artifacts`)).json() as unknown[];
    assert.deepEqual(artifacts, [], `a refused ${name} package must not leave an Artifact behind`);
  }
});

test("a package with two Artifact names that differ only by case is rejected before anything is created", async (context) => {
  const { rawRequest, project } = await fixture(context, true);
  const parsed = importResearchPackage(evidencePackage());
  const records = structuredClone(parsed.records) as {
    artifacts: Array<{
      id: string;
      name: string;
      logicalName: string;
      versions?: Array<{ id: string; artifactId: string } & Record<string, unknown>>;
    } & Record<string, unknown>>;
  };
  const original = records.artifacts[0]!;
  const variant = structuredClone(original);
  variant.id = "artifact-case-variant";
  variant.name = "results/RESULT.csv";
  variant.logicalName = "results/RESULT.csv";
  variant.versions = (original.versions ?? []).map((version, index) => ({
    ...version,
    id: `version-case-variant-${index}`,
    artifactId: variant.id,
  }));
  records.artifacts.push(variant);
  const pkg = createResearchPackage({
    objects: [...parsed.objects].map(([path, value]) => ({ path, bytes: value })),
    records,
    source: parsed.manifest.source,
  }).bytes;
  const target = await project();
  const response = await rawRequest(`/api/projects/${target.id}/research-package/import?sessionId=${target.firstSession.id}`, {
    body: Buffer.from(pkg),
    method: "POST",
  });
  assert.equal(response.status, 409);
  const body = await response.json() as { error: string };
  assert.match(body.error, /ARTIFACT_NAME_COLLISION/u);
  const artifacts = await (await rawRequest(`/api/projects/${target.id}/artifacts`)).json() as unknown[];
  assert.deepEqual(artifacts, [], "a refused case-variant package must not leave an Artifact behind");
  const sessions = await (await rawRequest(`/api/projects/${target.id}/sessions`)).json() as Array<{ id: string }>;
  assert.deepEqual(sessions.map((session) => session.id), [target.firstSession.id],
    "a refused package must not leave a restored Session behind");
});

function evidencePackage(legacy = false, withEvolve = false, withEvolveRuns = false, withEvolveCandidateSource = false, completedRun = false, blockedRun = false) {
  const first = Buffer.from("value\n1\n");
  const latest = Buffer.from("value\n2\n");
  const notebook = Buffer.from('{"cells":[],"metadata":{},"nbformat":4,"nbformat_minor":5}');
  const evolveSource = Buffer.from("print(1)\n");
  const evolveCandidateSource = Buffer.from("print('candidate source')\n");
  const version = (id: string, index: number, object: Buffer) => ({
    id, artifactId: "artifact-source", sessionId: "source-one", projectId: "source-project", version: index,
    createdAt: date, content: { hash: sha256(object), size: object.length }, mediaType: "text/csv", sourcePath: "results/result.csv",
    inputArtifactVersionIds: index === 2 ? ["version-one"] : [], executionRunIds: [], turnId: "run-source", ...(legacy ? {} : { objectPath: sha256(object) }),
  });
  return createResearchPackage({ source: { projectId: "source-project", title: "科研项目", sessionIds: ["source-one", "source-two"] }, records: {
    sessions: [{ session: { id: "source-one", title: "原始研究", specialistId: "unavailable-specialist" },
      messages: [{ id: "prompt-one", role: "user", content: "第一轮科研问题", createdAt: date }, { id: "answer-one", role: "assistant", content: "第一轮结论", createdAt: date }, { id: "prompt-two", role: "user", content: "第二轮科研问题", createdAt: date }, { id: "answer-two", role: "assistant", content: "第二轮结论", createdAt: date }],
      runs: [{ id: "run-source", sessionId: "source-one", prompt: "第一轮科研问题", createdAt: date, status: completedRun ? "completed" : blockedRun ? "blocked" : "running", queueOrder: 1, annotationIds: [], references: [], settingsSnapshot: {}, userMessageId: "prompt-one", assistantMessageId: "answer-one",
        ...(blockedRun ? { blockedReason: { kind: "permission", requestId: "permission-source" } } : {}) }],
      workspace: [{ path: "results/result.csv", objectPath: sha256(latest), size: latest.length, modifiedAt: date }, { path: "analysis.ipynb", objectPath: sha256(notebook), size: notebook.length, modifiedAt: date }],
      validations: { reviews: [{ id: "review-source", sessionId: "source-one", kind: "integrity", status: "passed", turnId: "run-source", createdAt: date, finishedAt: date, findings: [] }], artifactReviews: [{ id: "artifact-review-source", sessionId: "source-one", artifactId: "artifact-source", artifactVersionId: "version-two", artifactContentHash: sha256(latest), artifactLogicalName: "results/result.csv", checkpointId: "checkpoint-source", decision: "ACCEPT_AND_PROCEED", createdAt: date, finishedAt: date, findings: [], reviewerSpecialistVersion: "1", status: "completed" }] },
    }, { session: { id: "source-two", title: "分支会话", specialistId: "unavailable-specialist" }, messages: [{ id: "branch-prompt", role: "user", content: "分支研究", createdAt: date }], workspace: [] }],
    // A package that really ran a search carries both the `evolve/<run>/` artifact
    // and the run records with their event log; only then is the "searches were not
    // carried" loss absent from the receipt.
    ...(withEvolveRuns ? { evolve: { runs: [{
      run: {
        id: "evolve-run-source", sessionId: "source-one", algorithm: "puct",
        goal: {
          algorithm: "puct",
          baselineProgramCas: "sha256:baseline",
          budget: { candidateTimeoutSeconds: 60, expansions: 6, maxCostCents: 500, maxSeconds: 1_800, maxTokens: 200_000, maxTokensPerCall: 16_000, workers: 1 },
          frozen: ["score.py"],
          modelId: "model-1",
          scorecard: { aggregate: "weighted_sum", confirmedAt: date, confirmedBy: "tester", constraints: [], criteria: [], derivedFrom: { draftRunId: "draft-1", statement: "Search for candidate genes" }, hash: "sha256:card", schemaVersion: 1, solvedThreshold: 0.999 },
          schemaVersion: 2,
          statement: "Search for candidate genes",
          target: { entrypoint: "classify.py", kind: "program", programId: "p1" },
        },
        status: "succeeded", startedAt: date, finishedAt: date, candidates: 2, costCents: 0, tokens: 0, createdAt: date,
      },
      events: [{ sequence: 1, createdAt: date, event: { type: "log", level: "info", message: "started" } }],
    }], ...(withEvolveCandidateSource ? { candidates: [{ runId: "evolve-run-source", hash: sha256(evolveCandidateSource), objectPath: sha256(evolveCandidateSource) }] } : {}) } } : {}),
    artifacts: [
      { id: "artifact-source", projectId: "source-project", createdInSessionId: "source-one", createdInSessionTitle: "原始研究", sessionId: "source-one", name: "results/result.csv", logicalName: "results/result.csv", kind: "dataset", origin: "user_upload", currentVersion: 2, createdAt: date, updatedAt: date, versions: [version("version-one", 1, first), version("version-two", 2, latest)] },
      // A run's result is published as `evolve/<run>/<entrypoint>` with
      // `kind: "other"` and `origin: "llm_declared"` (see `evolveArtifactName`
      // and the publisher in `bootstrap/platform.ts`); mirror that exactly or the
      // import rejects the kind as unsupported.
      ...(withEvolve ? [{
        id: "artifact-evolve", projectId: "source-project", createdInSessionId: "source-one",
        createdInSessionTitle: "原始研究", sessionId: "source-one", name: "evolve/evolve-r/main.py",
        logicalName: "evolve/evolve-r/main.py", kind: "other", origin: "llm_declared", currentVersion: 1,
        originMeta: { evolveRunId: "evolve-run-source" },
        createdAt: date, updatedAt: date,
        versions: [{
          id: "version-evolve", artifactId: "artifact-evolve", sessionId: "source-one",
          projectId: "source-project", version: 1, createdAt: date,
          content: { hash: sha256(evolveSource), size: evolveSource.length },
          mediaType: "text/plain; charset=utf-8",
          sourcePath: "evolve/evolve-r/main.py", inputArtifactVersionIds: [], executionRunIds: [],
          turnId: "run-source", ...(legacy ? {} : { objectPath: sha256(evolveSource) }),
        }],
      }] : []),
    ],
  }, objects: [first, latest, notebook, ...(withEvolve ? [evolveSource] : []), ...(withEvolveCandidateSource ? [evolveCandidateSource] : [])].map((bytes) => ({ path: sha256(bytes), bytes })) }).bytes;
}

test("complete package restores conversations, files, versions and reviews across projects without leaking into sibling sessions", async (context) => {
  const { rawRequest, request, project } = await fixture(context);
  const source = await project();
  const targetId = source.firstSession.id;
  assert.deepEqual(await (await request(`/api/sessions/${targetId}/research-package-import-eligibility`)).json(), { canImport: true });
  const receipt = await (await request(`/api/projects/${source.id}/research-package/import?sessionId=${targetId}`, { method: "POST", body: Buffer.from(evidencePackage()) })).json() as { importedSessionIds: string[]; artifactCount: number; omissions: string[] };
  assert.equal(receipt.artifactCount, 1);
  assert.equal(receipt.importedSessionIds.length, 2);
  assert.ok(receipt.omissions.some((item) => item.includes("no scientific memory snapshot")));
  const detail = await (await request(`/api/sessions/${targetId}`)).json() as { title: string; messages: { id: string; content: string }[] };
  assert.equal(detail.title, "原始研究");
  assert.deepEqual(detail.messages.map((item) => item.content), ["第一轮科研问题", "第一轮结论", "第二轮科研问题", "第二轮结论"]);
  assert.equal(await (await request(`/api/sessions/${targetId}/file?path=results%2Fresult.csv`)).text(), "value\n2\n");
  const runs = await (await request(`/api/sessions/${targetId}/runs`)).json() as { id: string; status: string; createdAt: string }[];
  assert.equal(runs[0]?.status, "cancelled"); assert.equal(runs[0]?.createdAt, date);
  const artifacts = await (await request(`/api/sessions/${targetId}/artifacts`)).json() as { id: string }[];
  const versions = await (await request(`/api/sessions/${targetId}/artifacts/${artifacts[0]!.id}/versions`)).json() as { id: string; inputArtifactVersionIds: string[] }[];
  assert.equal(versions.length, 2);
  assert.ok(versions.some((item) => item.inputArtifactVersionIds.length === 1));
  // The imported second session and a subsequently created empty session stay isolated.
  const sibling = receipt.importedSessionIds[1]!;
  assert.deepEqual(await (await request(`/api/sessions/${sibling}/artifacts`)).json(), []);
  assert.deepEqual(await (await request(`/api/sessions/${sibling}/files`)).json(), []);
  const empty = await (await request(`/api/projects/${source.id}/sessions`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ title: "新建空会话" }) })).json() as { id: string };
  assert.deepEqual(await (await request(`/api/sessions/${empty.id}/artifacts`)).json(), []);
  assert.deepEqual(await (await request(`/api/sessions/${empty.id}/files`)).json(), []);
  const sameName = await (await request(`/api/projects/${source.id}/research-package/import?sessionId=${empty.id}`, { method: "POST", body: Buffer.from(evidencePackage()) })).json() as { artifactCount: number };
  assert.equal(sameName.artifactCount, 1);
  const renamedEmpty = await (await request(`/api/sessions/${empty.id}`)).json() as { title: string };
  assert.equal(renamedEmpty.title, "原始研究");
  const separateArtifacts = await (await request(`/api/sessions/${empty.id}/artifacts`)).json() as { id: string }[];
  assert.equal(separateArtifacts.length, 1);
  assert.notEqual(separateArtifacts[0]!.id, artifacts[0]!.id);
  // Export the live data, then import it into an entirely new project.
  const exported = Buffer.from(await (await request(`/api/projects/${source.id}/research-package?sessionId=${targetId}&level=complete`)).arrayBuffer());
  const exportedRecords = importResearchPackage(exported).records as { sessions: { validations: { artifactReviews: { artifactVersionId: string }[] } }[] };
  assert.ok(versions.some((item) => item.id === exportedRecords.sessions[0]?.validations.artifactReviews[0]?.artifactVersionId));
  const other = await project();
  const roundtrip = await (await request(`/api/projects/${other.id}/research-package/import?sessionId=${other.firstSession.id}`, { method: "POST", body: exported })).json() as { artifactCount: number };
  assert.equal(roundtrip.artifactCount, 1);
  const restored = await (await request(`/api/sessions/${other.firstSession.id}`)).json() as { messages: unknown[] };
  assert.equal(restored.messages.length, 4);
  assert.equal(await (await request(`/api/sessions/${other.firstSession.id}/file?path=results%2Fresult.csv`)).text(), "value\n2\n");
  const files = await (await request(`/api/sessions/${other.firstSession.id}/files`)).json() as { path: string }[];
  assert.ok(files.some((item) => item.path === "analysis.ipynb"));
  assert.deepEqual(await (await request(`/api/sessions/${targetId}/research-package-import-eligibility`)).json(), { canImport: false });
  const rejected = await rawRequest(`/api/projects/${source.id}/research-package/import?sessionId=${targetId}`, { method: "POST", body: Buffer.from(evidencePackage()) });
  assert.equal(rejected.status, 409);
  const custom = importResearchPackage(Buffer.from(await (await request(`/api/projects/${source.id}/research-package?sessionId=${targetId}&level=complete&customFiles=1&filePath=analysis.ipynb`)).arrayBuffer()));
  const customRecords = custom.records as { sessions: { workspace: { path: string }[] }[] };
  assert.deepEqual(customRecords.sessions[0]?.workspace.map((item) => item.path), ["analysis.ipynb"]);
  const preview = await (await request(`/api/projects/${source.id}/research-package/preview?sessionId=${targetId}&level=complete`)).json() as { estimatedBytes: number; files: unknown[] };
  assert.ok(preview.estimatedBytes > 0); assert.equal(preview.files.length, 2);
  const secondPrompt = detail.messages.find((message) => message.content === "第二轮科研问题")!;
  const markdown = await (await request(`/api/sessions/${targetId}/conversation-export?format=markdown&scope=custom&messageId=${encodeURIComponent(secondPrompt.id)}`)).text();
  assert.ok(markdown.includes("第二轮结论")); assert.ok(!markdown.includes("第一轮结论"));
});

test("re-importing the same package into a project opens the existing import instead of adding a copy", async (context) => {
  // #1626: the desktop import dialog posts without a sessionId, so the same
  // .sdresearch chosen twice used to produce a second silent copy. The package
  // checksum is the fingerprint, and it lives on every restored imported
  // snapshot; a project-level import must compare it before writing anything.
  const { request, project } = await fixture(context);
  const target = await project();
  const bytes = Buffer.from(evidencePackage());
  const receipt = async (path: string) => {
    const response = await request(path, { method: "POST", body: Buffer.from(bytes) });
    return await response.json() as { importedSessionIds: string[]; alreadyImported?: boolean; duplicateInProject?: boolean };
  };
  const snapshotOf = async (sessionId: string) => {
    const response = await request(`/api/sessions/${sessionId}`);
    const detail = await response.json() as { researchSnapshot?: { operationId: string; packageChecksum: string; state: string } };
    return detail.researchSnapshot;
  };
  const first = await receipt(`/api/projects/${target.id}/research-package/import`);
  assert.equal(first.alreadyImported, undefined, "a first import is not a duplicate");
  assert.equal(first.duplicateInProject, undefined);
  assert.equal(first.importedSessionIds.length, 2);
  const sessionsBefore = await (await request(`/api/projects/${target.id}/sessions`)).json() as { id: string }[];
  const snapshotBefore = await snapshotOf(first.importedSessionIds[0]!);
  assert.equal(snapshotBefore?.packageChecksum, importResearchPackage(bytes).receipt.packageChecksum);

  const second = await receipt(`/api/projects/${target.id}/research-package/import`);
  assert.equal(second.alreadyImported, true, "the same package is reported as already imported");
  assert.equal(second.duplicateInProject, undefined);
  assert.deepEqual(second.importedSessionIds, first.importedSessionIds, "the original sessions are returned");
  const sessionsAfter = await (await request(`/api/projects/${target.id}/sessions`)).json() as { id: string }[];
  assert.deepEqual(sessionsAfter.map((session) => session.id), sessionsBefore.map((session) => session.id),
    "a deduplicated import writes no session");
  assert.deepEqual(await snapshotOf(first.importedSessionIds[0]!), snapshotBefore,
    "a deduplicated import leaves the original snapshot untouched");

  // The same bytes in another project are a first import there.
  const other = await project();
  const elsewhere = await receipt(`/api/projects/${other.id}/research-package/import`);
  assert.equal(elsewhere.alreadyImported, undefined);
  assert.equal(elsewhere.importedSessionIds.length, 2);
});

test("an incomplete import is restored again instead of being reported as already imported", async (context) => {
  // #1626 review F1: a memory-graph failure publishes a ready snapshot with
  // continuationAvailable:false, whose documented recovery is to fix the
  // missing service and import the same package again. Dedupe must not refuse
  // that recovery as "already imported".
  const { request, project } = await fixture(context);
  const target = await project();
  const bytes = Buffer.from(researchHistoryFixture().bytes);
  const importPackage = async () => {
    const response = await request(`/api/projects/${target.id}/research-package/import`, { method: "POST", body: Buffer.from(bytes) });
    return await response.json() as { importedSessionIds: string[]; alreadyImported?: boolean; continuationAvailable?: boolean };
  };
  const sessions = async () => await (await request(`/api/projects/${target.id}/sessions`)).json() as { id: string }[];
  const first = await importPackage();
  assert.equal(first.continuationAvailable, false, "the memory graph is down, so the first restore is incomplete");
  assert.equal(first.alreadyImported, undefined);
  const sessionsBefore = await sessions();

  const second = await importPackage();
  assert.equal(second.alreadyImported, undefined, "an incomplete import must be restorable again");
  assert.equal(second.continuationAvailable, false);
  assert.notDeepEqual(second.importedSessionIds, first.importedSessionIds, "the retry restores a new copy");
  const restored = second.importedSessionIds[0]!;
  assert.ok(!first.importedSessionIds.includes(restored));
  const sessionsAfter = await sessions();
  assert.equal(sessionsAfter.length, sessionsBefore.length + 1, "the retry writes a new session");
  const detail = await (await request(`/api/sessions/${restored}`)).json() as { messages: { content: string }[]; researchSnapshot?: { state: string; continuationAvailable?: boolean } };
  assert.equal(detail.messages.length, 2, "the new copy carries the restored records");
  assert.equal(detail.researchSnapshot?.continuationAvailable, false);
});

test("dedupe keeps the complete import when a newer incomplete copy exists", async (context) => {
  // #1626 review F3: completeness used to be checked after find(), so the newest
  // matching snapshot decided the answer. A copy made while the memory graph was
  // down is newer but incomplete; a project-level re-import must still dedupe
  // onto the older complete copy instead of writing a third one.
  const f = await fixture(context);
  const target = await f.project();
  const bytes = Buffer.from(researchHistoryFixture().bytes);
  const importPackage = async (query = "") => {
    const response = await f.request(`/api/projects/${target.id}/research-package/import${query}`, { method: "POST", body: Buffer.from(bytes) });
    return await response.json() as { importedSessionIds: string[]; alreadyImported?: boolean; duplicateInProject?: boolean; continuationAvailable?: boolean };
  };
  f.setGraphAvailable(true);
  const complete = await importPackage();
  assert.equal(complete.continuationAvailable, true);
  assert.equal(complete.alreadyImported, undefined);
  assert.equal(complete.importedSessionIds.length, 1);

  f.setGraphAvailable(false);
  const empty = await (await f.request(`/api/projects/${target.id}/sessions`, { method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ title: "新副本目标" }) })).json() as { id: string };
  const incomplete = await importPackage(`?sessionId=${empty.id}`);
  assert.equal(incomplete.importedSessionIds[0], empty.id);
  assert.equal(incomplete.duplicateInProject, true, "the explicit copy is still reported as a duplicate");
  assert.equal(incomplete.continuationAvailable, false, "the newer copy is ready but incomplete");
  const sessionsBefore = await (await f.request(`/api/projects/${target.id}/sessions`)).json() as { id: string }[];

  f.setGraphAvailable(true);
  const again = await importPackage();
  assert.equal(again.alreadyImported, true, "the older complete copy is the dedupe target, not the newer incomplete one");
  assert.deepEqual(again.importedSessionIds, complete.importedSessionIds);
  assert.equal(again.continuationAvailable, true);
  const sessionsAfter = await (await f.request(`/api/projects/${target.id}/sessions`)).json() as { id: string }[];
  assert.equal(sessionsAfter.length, sessionsBefore.length, "no third copy was written");
});

test("an explicit session import still restores a copy and says the package is already in the project", async (context) => {
  // The explicit target contract is older than the fix: it always restores into
  // that empty session. #1626 only asks it to report the duplicate so the client
  // can say that another copy was created on purpose.
  const { request, project } = await fixture(context);
  const target = await project();
  const bytes = Buffer.from(evidencePackage());
  const first = await (await request(`/api/projects/${target.id}/research-package/import`, { method: "POST", body: bytes })).json() as { importedSessionIds: string[] };
  const empty = await (await request(`/api/projects/${target.id}/sessions`, { method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ title: "第二个导入目标" }) })).json() as { id: string };
  const copy = await (await request(`/api/projects/${target.id}/research-package/import?sessionId=${empty.id}`, { method: "POST", body: bytes })).json() as { importedSessionIds: string[]; alreadyImported?: boolean; duplicateInProject?: boolean };
  assert.equal(copy.alreadyImported, undefined, "an explicit session target is never deduplicated");
  assert.equal(copy.duplicateInProject, true, "the client is told the package was already in the project");
  assert.equal(copy.importedSessionIds[0], empty.id, "the copy is restored into the requested session");
  assert.equal(copy.importedSessionIds.length, 2);
  assert.notDeepEqual(copy.importedSessionIds, first.importedSessionIds);
  const restored = await (await request(`/api/sessions/${empty.id}`)).json() as { title: string; messages: unknown[] };
  assert.equal(restored.title, "原始研究");
  assert.equal(restored.messages.length, 4, "the targeted copy really carries the restored records");
});

test("a package carrying an evolve result reports that the searches themselves were not carried", async (context) => {
  // #1019: the gate is evidence-based, so this is the only shape that may report
  // the loss — and the receipt must actually receive the line, not just the
  // predicate returning true.
  const { request, project } = await fixture(context);
  const target = await project();
  const receipt = await (await request(`/api/projects/${target.id}/research-package/import?sessionId=${target.firstSession.id}`, {
    method: "POST", body: Buffer.from(evidencePackage(false, true)),
  })).json() as { artifactCount: number; omissions: string[] };
  assert.equal(receipt.artifactCount, 2);
  assert.ok(receipt.omissions.some((item) => item.includes("does not carry evolution (evolve) search runs")),
    "the receipt names the searches it could not carry");
});

test("a package carrying the evolve runs and their artifact reports no search loss", async (context) => {
  // The import layer must agree with the predicate: a package that ran a search
  // AND carries the run records is restored, so the "searches were not carried"
  // omission is absent — this is the path #1019 review F1 found was never tested
  // at the import boundary.
  const { request, project } = await fixture(context);
  const target = await project();
  const receipt = await (await request(`/api/projects/${target.id}/research-package/import?sessionId=${target.firstSession.id}`, {
    method: "POST", body: Buffer.from(evidencePackage(false, true, true)),
  })).json() as { artifactCount: number; omissions: string[] };
  assert.equal(receipt.artifactCount, 2);
  assert.equal(receipt.omissions.some((item) => item.includes("does not carry evolution (evolve) search runs")), false,
    "the carried run records make the search loss untrue");
  // The runs travel, but their candidate *sources* (`evolve-candidates/<run>/
  // <sha256>.py`) never enter the package, so a run that has candidates must
  // still be told it came back without their code.
  assert.ok(receipt.omissions.some((item) => item.includes("candidate source")),
    "the receipt names the candidate sources it could not carry");
  // The /api/evolve/runs route answers while the evolve service is not
  // initialized, so the restoration is read back through the same endpoint the
  // session view uses rather than off disk.
  const restored = await (await request(`/api/evolve/runs?sessionId=${target.firstSession.id}`)).json() as Array<{ id: string; sessionId: string }>;
  const restoredRun = restored.find((run) => run.id === "evolve-run-source");
  assert.ok(restoredRun, "the carried run is restored under the imported session");
  assert.equal(restoredRun.sessionId, target.firstSession.id, "the carried run is restored under the imported session");
});

test("a package carrying evolve candidate source restores it beside the imported run", async (context) => {
  const { request, project, root } = await fixture(context);
  const target = await project();
  const receipt = await (await request(`/api/projects/${target.id}/research-package/import?sessionId=${target.firstSession.id}`, {
    method: "POST", body: Buffer.from(evidencePackage(false, true, true, true, true)),
  })).json() as { omissions: string[] };
  assert.equal(receipt.omissions.some((item) => item.includes("candidate source files are not carried")), false);
  const digest = sha256(Buffer.from("print('candidate source')\n")).replace(/^sha256:/, "");
  assert.equal(await readFile(resolve(root, "evolve-candidates", "evolve-run-source", `${digest}.py`), "utf8"), "print('candidate source')\n");
  const exported = importResearchPackage(new Uint8Array(await (await request(`/api/projects/${target.id}/research-package?sessionId=${target.firstSession.id}&level=complete`)).arrayBuffer()));
  const evolve = (exported.records as { evolve?: { candidates?: Array<{ hash: string; objectPath: string; runId: string }> } }).evolve;
  assert.deepEqual(evolve?.candidates, [{ hash: `sha256:${digest}`, objectPath: digest, runId: "evolve-run-source" }]);
  assert.equal(Buffer.from(exported.objects.get(digest)!).toString("utf8"), "print('candidate source')\n");

  // Import into the same data directory again: both sessions must own a run
  // and the remapped run must still serve its candidate source.
  const second = await project();
  const secondReceipt = await (await request(`/api/projects/${second.id}/research-package/import?sessionId=${second.firstSession.id}`, {
    method: "POST", body: Buffer.from(evidencePackage(false, true, true, true, true)),
  })).json() as { omissions: string[] };
  assert.equal(secondReceipt.omissions.some((item) => item.includes("run id already exists")), false);
  const secondRuns = await (await request(`/api/evolve/runs?sessionId=${second.firstSession.id}`)).json() as Array<{ id: string }>;
  assert.equal(secondRuns.length, 1);
  assert.notEqual(secondRuns[0]!.id, "evolve-run-source");
  assert.equal(await readFile(resolve(root, "evolve-candidates", secondRuns[0]!.id, `${digest}.py`), "utf8"), "print('candidate source')\n");
  // A remapped run's result artifact must carry the restored id, in its name and
  // in its origin: `get_evolve_run` recomputes that name from the restored run,
  // so a prefix left on the source id would point at a file this session has no
  // artifact for (#1176 review F3).
  const secondOutputs = await (await request(`/api/sessions/${second.firstSession.id}/artifact-outputs`)).json() as Array<{
    artifact: { logicalName?: string; name: string; originMeta?: Record<string, unknown> };
  }>;
  const remappedArtifact = secondOutputs.find((entry) => String(entry.artifact.logicalName ?? entry.artifact.name).startsWith("evolve/"));
  assert.ok(remappedArtifact, "the restored session carries the run's result artifact");
  assert.equal(remappedArtifact.artifact.logicalName, `evolve/${secondRuns[0]!.id.slice(0, 8)}/main.py`);
  assert.equal(remappedArtifact.artifact.originMeta?.evolveRunId, secondRuns[0]!.id);

  const operation = await (await request(`/api/sessions/${second.firstSession.id}/research-continuations`, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ requestId: "evolve-copy-regression" }),
  })).json() as { id: string; state: string; entrySessionId?: string; error?: string };
  const completed = await settledContinuation(operation, async () =>
    await (await request(`/api/sessions/${second.firstSession.id}/research-continuations/${operation.id}`)).json() as typeof operation);
  assert.equal(completed.state, "ready", completed.error ?? "Research continuation did not finish");
  const copyRuns = await (await request(`/api/evolve/runs?sessionId=${completed.entrySessionId}`)).json() as Array<{ id: string }>;
  assert.equal(copyRuns.length, 1);
  assert.notEqual(copyRuns[0]!.id, secondRuns[0]!.id);
  assert.equal(await readFile(resolve(root, "evolve-candidates", copyRuns[0]!.id, `${digest}.py`), "utf8"), "print('candidate source')\n");
  const copiedOutputs = await (await request(`/api/sessions/${completed.entrySessionId}/artifact-outputs`)).json() as Array<{
    artifact: { logicalName?: string; name: string; originMeta?: Record<string, unknown> };
  }>;
  const copiedArtifact = copiedOutputs.find((entry) => String(entry.artifact.logicalName ?? entry.artifact.name).startsWith("evolve/"));
  assert.ok(copiedArtifact, "the writable copy carries the run's result artifact");
  assert.equal(copiedArtifact.artifact.logicalName, `evolve/${copyRuns[0]!.id.slice(0, 8)}/main.py`);
  assert.equal(copiedArtifact.artifact.originMeta?.evolveRunId, copyRuns[0]!.id);
  const events = await (await request(`/api/evolve/runs/${copyRuns[0]!.id}/events`)).json() as Array<{ event: { type: string } }>;
  assert.equal(events[0]?.event.type, "log");
  const candidate = await (await request(`/api/evolve/runs/${copyRuns[0]!.id}/candidates/sha256:${digest}`)).json() as { source: string };
  assert.equal(candidate.source, "print('candidate source')\n");
});

test("a package without an evolve artifact reports no such loss", async (context) => {
  const { request, project } = await fixture(context);
  const target = await project();
  const receipt = await (await request(`/api/projects/${target.id}/research-package/import?sessionId=${target.firstSession.id}`, {
    method: "POST", body: Buffer.from(evidencePackage()),
  })).json() as { omissions: string[] };
  assert.equal(receipt.omissions.some((item) => item.includes("does not carry evolution (evolve) search runs")), false,
    "a session that never ran a search must not report a loss that never happened");
});

test("legacy v1 packages restore CAS-backed artifact content without explicit objectPath", async (context) => {
  const { request, project } = await fixture(context);
  const target = await project();
  const result = await (await request(`/api/projects/${target.id}/research-package/import?sessionId=${target.firstSession.id}`, { method: "POST", body: Buffer.from(evidencePackage(true)) })).json() as { artifactCount: number; omissions: string[] };
  assert.equal(result.artifactCount, 1); assert.ok(result.omissions.some((item) => item.includes("no scientific memory snapshot")));
});

test("invalid workspace destinations are rejected before a target session is changed", async (context) => {
  const { request, project } = await fixture(context);
  const target = await project();
  const malicious = createResearchPackage({ source: { projectId: "bad", title: "Invalid paths" }, records: {
    sessions: [{ session: { id: "source" }, messages: [{ id: "bad-message", role: "user", content: "must not import", createdAt: date }], workspace: [{ path: "../../outside.txt", objectPath: sha256(Buffer.from("bad")), size: 3 }] }],
  }, objects: [{ path: sha256(Buffer.from("bad")), bytes: Buffer.from("bad") }] }).bytes;
  await assert.rejects(request(`/api/projects/${target.id}/research-package/import?sessionId=${target.firstSession.id}`, {
    method: "POST", body: Buffer.from(malicious),
  }), /400/);
  const detail = await (await request(`/api/sessions/${target.firstSession.id}`)).json() as { messages: unknown[] };
  assert.deepEqual(detail.messages, []);
});

// A case keeps the record it was saved with through export and import, so its
// version names change while its caseId — the identity of that record — does
// not. Assert identity, then provenance, then the locally resolved evidence.
function caseIdentity(saved: { evidence: Array<{ version: number; sha256: string }> }) {
  return JSON.stringify(saved.evidence.map(({ version, sha256 }) => ({ version, sha256 })));
}

test("research cases retain pinned evidence across package import, restart and writable continuation", async (context) => {
  const { request, rawRequest, project, restart } = await fixture(context, true);
  const post = (body: unknown) => ({ method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  const cases = (id: string) => "/api/sessions/" + id + "/research-cases";
  const recall = async (id: string, query = "") => (await request(cases(id) + query)).json() as Promise<{
    hits: Array<{ caseId: string; evidence: Array<{ versionId: string; version: number; sha256: string }> }>;
    total: number; unavailable: number;
  }>;
  const copy = async (id: string) => {
    const path = "/api/sessions/" + id + "/research-continuations";
    const task = await (await request(path, post({ requestId: "copy-cases-" + id }))).json() as ResearchContinuationOperation;
    const completed = await settledContinuation(task, async () =>
      await (await request(path + "/" + task.id)).json() as ResearchContinuationOperation);
    assert.equal(completed.state, "ready", completed.error);
    return completed.entrySessionId!;
  };
  const source = await project();
  const original = source.firstSession.id;
  await request("/api/projects/" + source.id + "/research-package/import?sessionId=" + original,
    { method: "POST", body: Buffer.from(researchHistoryFixture().bytes) });
  const writable = await copy(original);
  const artifacts = await (await request("/api/sessions/" + writable + "/artifacts")).json() as { id: string }[];
  const versions = await (await request("/api/sessions/" + writable + "/artifacts/" + artifacts[0]!.id + "/versions")).json() as { id: string }[];
  const input = { goal: "复查清洗结果", action: "compare", conditions: "Batch A", outcome: "unchanged",
    limitations: "one batch", evidenceVersionIds: [versions[0]!.id] };
  assert.equal((await rawRequest(cases(original), post(input))).status, 409);
  assert.equal((await rawRequest(cases(writable), post({ ...input, evidenceVersionIds: ["missing"] }))).status, 400);
  await request(cases(writable), post(input));
  await request(cases(writable), post(input));
  const saved = await recall(writable, "?query=清洗%20COMPARE&conditions=batch%20a");
  assert.equal(saved.total, 1);
  assert.equal((await recall(writable, "?conditions=batch%20b")).total, 0);
  assert.equal((await recall(original)).total, 0);
  const expected = saved.hits[0]!;
  assert.equal(expected.evidence[0]!.versionId, versions[0]!.id);
  for (const level of ["necessary", "complete"]) {
    const bytes = await (await request("/api/projects/" + source.id + "/research-package?sessionId=" + writable + "&level=" + level)).arrayBuffer();
    const target = await project();
    const snapshot = target.firstSession.id;
    await request("/api/projects/" + target.id + "/research-package/import?sessionId=" + snapshot,
      { method: "POST", body: Buffer.from(bytes) });
    await restart();
    const ids = new Set([versions[0]!.id]);
    for (const sessionId of [snapshot, await copy(snapshot)]) {
      const result = await recall(sessionId);
      assert.equal(result.total, 1);
      assert.equal(result.unavailable, 0);
      assert.equal(result.hits[0]!.caseId, expected.caseId);
      assert.equal(caseIdentity(result.hits[0]!), caseIdentity(expected), "the imported case names the version it was saved with");
      const reference = result.hits[0]!.evidence[0]!;
      assert.equal(reference.version, 4);
      assert.equal(reference.sha256, expected.evidence[0]!.sha256);
      assert.ok(!ids.has(reference.versionId));
      ids.add(reference.versionId);
      const provenance = await (await request("/api/sessions/" + sessionId + "/artifact-versions/" + reference.versionId + "/provenance")).json() as ArtifactVersionProvenance;
      assert.equal(provenance.version.content.hash, reference.sha256);
    }
  }
});

test("import restores provenance, task logs and graph routing through repeat export and API restart", async (context) => {
  const { request, project, snapshots, restart } = await fixture(context, true);
  const source = researchHistoryFixture();
  const target = await project();
  const importInto = async (projectId: string, sessionId: string, bytes: Uint8Array) => {
    const receipt = await (await request(`/api/projects/${projectId}/research-package/import?sessionId=${sessionId}`, { method: "POST", body: Buffer.from(bytes) })).json() as { omissions: string[] };
    assert.deepEqual(receipt.omissions, []);
  };
  const inspect = async (sessionId: string) => {
    // Listing reconciles physical mtime; it must not erase restored attribution.
    await request(`/api/sessions/${sessionId}/files`);
    const provenance = await (await request(`/api/sessions/${sessionId}/workspace/provenance?path=results%2Fverified.csv`)).json() as WorkspaceFileProvenance;
    assert.equal(provenance.revisions.length, 2);
    assert.equal(provenance.currentRevision.origin, "tool");
    assert.ok(provenance.currentRevision.executionRunId);
    assert.ok(provenance.revisions.some((row) => row.id === provenance.currentRevision.parentRevisionId));
    const versionId = provenance.currentRevision.artifactVersionIds[0]!;
    const artifacts = await (await request(`/api/sessions/${sessionId}/artifacts`)).json() as { id: string }[];
    const artifactId = artifacts[0]!.id;
    const artifact = await (await request(`/api/sessions/${sessionId}/artifact-versions/${versionId}/provenance`)).json() as ArtifactVersionProvenance;
    assert.equal(artifact.version.version, 4);
    assert.equal(artifact.code[0]?.code, "printf 'research-output-42\\n' > results/verified.csv");
    assert.equal(artifact.executionLog[0]?.stdout, "research-output-42\n");
    assert.equal(artifact.executionLog[0]?.stderr, "historical-warning\n");
    assert.deepEqual(artifact.executionLog[0]?.processEnvironment, { LANG: "C.UTF-8" });
    assert.equal(artifact.messages[0]?.content, "Imported evidence prompt visible in history");
    const activity = await (await request(`/api/sessions/${sessionId}/agent-activity`)).json() as { executions: AgentShellExecution[] };
    assert.equal(activity.executions.length, 1);
    assert.equal(activity.executions[0]?.state, "completed");
    const executionId = activity.executions[0]!.id;
    const logs = await (await request(`/api/sessions/${sessionId}/agent-activity/executions/${executionId}/logs`)).json() as { chunks: { text: string }[] };
    assert.equal(logs.chunks.map((chunk) => chunk.text).join(""), "research-output-42\nhistorical-warning\n");
    const runs = await (await request(`/api/sessions/${sessionId}/runs`)).json() as SessionRun[];
    const events = await (await request(`/api/sessions/${sessionId}/runs/${runs[0]!.id}/events`)).json() as SessionRunEvent[];
    assert.equal(events[0]?.createdAt, source.date); assert.equal(events[0]?.sequence, 3);
    const completed = events.find((row) => row.event.type === "tool.completed")!;
    assert.equal(completed.event.type, "tool.completed");
    if (completed.event.type !== "tool.completed") throw new Error("Missing completed tool trace");
    assert.equal(completed.event.trace.outputStream, `tool-${completed.event.trace.id}`);
    const output = await (await request(`/api/sessions/${sessionId}/runs/${runs[0]!.id}/streams/${completed.event.trace.outputStream}/events`)).json() as SessionRunEvent[];
    assert.equal(output[0]?.event.type, "tool.output");
    if (output[0]?.event.type !== "tool.output") throw new Error("Missing tool output");
    assert.equal(output[0].event.toolCallId, completed.event.trace.id);
    assert.equal(output[0].event.chunk, "research-output-42\n");
    const graph = snapshots.find((snapshot) => snapshot.nodes.some((node) => node.properties.session_id === sessionId))!;
    const code = graph.nodes.find((node) => node.labels.includes("Code"))!;
    assert.equal(code.properties.code_id, provenance.currentRevision.executionRunId);
    const node = graph.nodes.find((node) => node.labels.includes("Artifact"))!;
    assert.equal(node.properties.artifact_id, artifactId); assert.equal(node.properties.version, 4);
    const goal = graph.nodes.find((node) => node.labels.includes("ResearchGoal"))!;
    assert.equal(goal.properties.goal_id, `goal:session:${sessionId}`);
    return { artifactId, executionId, runId: runs[0]!.id };
  };
  await importInto(target.id, target.firstSession.id, source.bytes);
  const initial = await inspect(target.firstSession.id);
  await restart();
  assert.deepEqual(await inspect(target.firstSession.id), initial);
  for (const level of ["complete"]) {
    const exported = Buffer.from(await (await request(`/api/projects/${target.id}/research-package?sessionId=${target.firstSession.id}&level=${level}`)).arrayBuffer());
    const records = importResearchPackage(exported).records as { sessions: { runEvents: { streams: { streamId: string; events: unknown[] }[] }[] }[] };
    assert.equal(records.sessions[0]?.runEvents[0]?.streams.length, 2);
    const next = await project();
    const receipt = await (await request(`/api/projects/${next.id}/research-package/import?sessionId=${next.firstSession.id}`, { method: "POST", body: exported })).json() as { omissions: string[] };
    assert.ok(receipt.omissions.every((item) => item.includes("revision payloads") || item.includes("Notebook execution")
      || item === IDEA_RESEARCH_EXPORT_OMISSION), receipt.omissions.join("\n"));
    const restored = await inspect(next.firstSession.id);
    assert.notEqual(restored.artifactId, initial.artifactId);
    assert.notEqual(restored.executionId, initial.executionId);
    assert.notEqual(restored.runId, initial.runId);
  }
});

test("public chat branching preserves the selected prefix, evidence and immediate source across retries and restart", async (context) => {
  const { rawRequest, request, project, restart } = await fixture(context, true);
  const target = await project();
  const historical = researchTrajectoryFixture();
  const records = structuredClone(historical.records);
  const sourceRecord = records.sessions[0]!;
  const later = "2026-10-20T11:00:00.000Z";
  sourceRecord.messages.push({ id: "later-user", role: "user", content: "Later question", createdAt: later },
    { id: "later-assistant", role: "assistant", content: "Later response", createdAt: later });
  sourceRecord.runs.push({ ...sourceRecord.runs[0]!, id: "later-run", createdAt: later, finishedAt: later,
    userMessageId: "later-user", assistantMessageId: "later-assistant", queueOrder: 2 });
  sourceRecord.trajectory.runIds.push("later-run");
  const original = importResearchPackage(historical.bytes);
  const bytes = createResearchPackage({ source: original.manifest.source, records,
    objects: [...original.objects].map(([path, bytes]) => ({ path, bytes })) }).bytes;
  await request(`/api/projects/${target.id}/research-package/import?sessionId=${target.firstSession.id}`, { method: "POST", body: Buffer.from(bytes) });
  const snapshotId = target.firstSession.id;
  const continuation = await (await request(`/api/sessions/${snapshotId}/research-continuations`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ requestId: "branch-from-writable-research-copy" }) })).json() as ResearchContinuationOperation;
  const writable = await settledContinuation(continuation, async () =>
    await (await request(`/api/sessions/${snapshotId}/research-continuations/${continuation.id}`)).json() as ResearchContinuationOperation);
  assert.equal(writable.state, "ready", writable.error ?? "Research continuation did not finish");
  const sourceId = writable.entrySessionId!;
  const detail = async (id: string) => await (await request(`/api/sessions/${id}`)).json() as SessionDetail;
  const source = await detail(sourceId);
  const messageId = source.messages[1]!.id;
  const start = async (sessionId: string, selected: string, requestId: string) => await (await request(`/api/sessions/${sessionId}/conversation-branches`, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ messageId: selected, requestId }),
  })).json() as ResearchContinuationOperation;
  const wait = async (sourceId: string, started: ResearchContinuationOperation) => {
    const operation = await settledContinuation(started, async () =>
      await (await request(`/api/sessions/${sourceId}/research-continuations/${started.id}`)).json() as ResearchContinuationOperation);
    assert.equal(operation.state, "ready", operation.error ?? "Chat branch did not finish");
    assert.ok(operation.entrySessionId);
    return operation;
  };
  const rejected = await rawRequest(`/api/sessions/${sourceId}/conversation-branches`, { method: "POST",
    headers: { "content-type": "application/json" }, body: JSON.stringify({ messageId: source.messages[0]!.id, requestId: "invalid-user-branch-request" }) });
  assert.equal(rejected.status, 409);
  const locked = await rawRequest(`/api/sessions/${snapshotId}/conversation-branches`, { method: "POST",
    headers: { "content-type": "application/json" }, body: JSON.stringify({ messageId, requestId: "imported-snapshot-branch-rejected" }) });
  assert.equal(locked.status, 409);
  const [first, retry] = await Promise.all([start(sourceId, messageId, "chat-branch-retry-request"), start(sourceId, messageId, "chat-branch-retry-request")]);
  assert.equal(first.id, retry.id);
  const ready = await wait(sourceId, first);
  const branchId = ready.entrySessionId!;
  const branch = await detail(branchId);
  assert.deepEqual(branch.messages.map((row) => row.content), source.messages.slice(0, 2).map((row) => row.content));
  assert.notEqual(branch.messages[1]!.id, messageId);
  assert.equal(branch.conversationBranch?.sourceSessionId, sourceId);
  assert.equal(branch.conversationBranch?.sourceMessageId, messageId);
  assert.equal(branch.conversationBranch?.inheritedMessageId, branch.messages[1]!.id);
  assert.equal(branch.researchSnapshot?.role, "research_copy");
  assert.equal(branch.researchSnapshot?.state, "ready");
  assert.equal((await detail(sourceId)).messages.length, 4);
  assert.equal(await (await request(`/api/sessions/${branchId}/file?path=results%2Fverified.csv`)).text(), "value\n42\n");
  const artifacts = await (await request(`/api/sessions/${branchId}/artifacts`)).json() as { id: string }[];
  assert.equal(artifacts.length, 1);
  const trajectory = await (await request(`/api/sessions/${branchId}/trajectory`)).json() as TrajectoryIndex;
  assert.ok(trajectory.entries.some((entry) => entry.eventType === "context.captured"));
  await request(`/api/sessions/${branchId}`, { method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify({ title: "Writable branch" }) });
  const next = await wait(branchId, await start(branchId, branch.messages[1]!.id, "chat-branch-of-branch-request"));
  assert.equal((await detail(next.entrySessionId!)).conversationBranch?.sourceSessionId, branchId);
  await restart();
  assert.deepEqual((await detail(branchId)).conversationBranch, branch.conversationBranch);
  const recovered = await start(sourceId, messageId, "chat-branch-retry-request");
  assert.equal(recovered.entrySessionId, branchId);
});

test("memory service failure retains a locked imported snapshot and disables continuation", async (context) => {
  const { request, rawRequest, project } = await fixture(context);
  const target = await project();
  const response = await rawRequest(`/api/projects/${target.id}/research-package/import?sessionId=${target.firstSession.id}`, { method: "POST", body: Buffer.from(researchHistoryFixture().bytes) });
  assert.equal(response.status, 201);
  const receipt = await response.json() as { continuationAvailable: boolean; omissions: string[] };
  assert.equal(receipt.continuationAvailable, false);
  assert.ok(receipt.omissions.some((item) => item.startsWith("Scientific memory restore failed")));
  const detail = await (await request(`/api/sessions/${target.firstSession.id}`)).json() as { messages: unknown[] };
  assert.equal(detail.messages.length, 2);
  const blocked = await rawRequest(`/api/sessions/${target.firstSession.id}/research-continuations`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ requestId: "unrestored-memory-copy-denied" }) });
  assert.equal(blocked.status, 409);
});

test("necessary export keeps current evidence dependencies, reports omissions and preserves scope through continuation", async (context) => {
  const { request, project, restart } = await fixture(context, true);
  const source = researchTrajectoryFixture([{ path: "scratch.json", bytes: Buffer.from('{"obsolete":true}') }]);
  const records = structuredClone({ ...source.records, sessions: source.records.sessions.map((session) => ({ ...session,
    claims: [] as Claim[], evidenceItems: [] as EvidenceItem[], evidenceLinks: [] as EvidenceLink[],
    validations: { artifactReviews: [] as ArtifactReviewRun[] },
  })) });
  const session = records.sessions[0]!;
  const artifact = records.artifacts[0]!;
  const originalVersion = artifact.versions[0]!;
  const obsolete = Buffer.from("obsolete version\n");
  const input = Buffer.from("required input\n");
  const reviewEvidence = Buffer.from("validation evidence\n");
  const oldDate = "2026-10-01T00:00:00.000Z";
  artifact.versions = [
    { ...originalVersion, id: "obsolete-version", version: 1, executionRunIds: ["obsolete-exec"], inputArtifactVersionIds: [], turnId: "obsolete-turn", content: { hash: sha256(obsolete), size: obsolete.length }, objectPath: sha256(obsolete) },
    { ...originalVersion, id: "input-version", version: 2, inputArtifactVersionIds: [], content: { hash: sha256(input), size: input.length }, objectPath: sha256(input) },
    { ...originalVersion, id: "review-evidence-version", version: 3, inputArtifactVersionIds: [], content: { hash: sha256(reviewEvidence), size: reviewEvidence.length }, objectPath: sha256(reviewEvidence) },
    { ...originalVersion, inputArtifactVersionIds: ["input-version"] },
  ];
  session.validations.artifactReviews.push({ id: "latest-review", sessionId: "fixture-session", artifactId: artifact.id,
    artifactVersionId: originalVersion.id, artifactContentHash: originalVersion.content.hash, artifactLogicalName: artifact.logicalName,
    checkpointId: "review-checkpoint", decision: "ACCEPT_AND_PROCEED", createdAt: originalVersion.createdAt,
    finishedAt: originalVersion.createdAt, findings: [], reviewerSpecialistVersion: "1", status: "completed" });
  session.claims.push({ id: "review-claim", reviewRunId: "latest-review", sessionId: "fixture-session", turnId: "run-source", text: "The current result is supported by an earlier validation artifact." });
  session.evidenceLinks.push({ id: "review-evidence-link", claimId: "review-claim", evidenceItemId: "review-evidence", relation: "supports" });
  session.evidenceItems.push({ id: "review-evidence", sessionId: "fixture-session", turnId: "run-source", createdAt: originalVersion.createdAt,
    title: "Version referenced only by validation", origin: { kind: "artifact", artifactId: artifact.id, artifactVersion: 3 } });
  session.runs.unshift({ ...session.runs[0]!, id: "obsolete-turn", createdAt: oldDate, finishedAt: oldDate, queueOrder: 0 });
  session.trajectory.runIds.unshift("obsolete-turn");
  session.executionRuns.unshift({ ...session.executionRuns[0]!, id: "obsolete-exec", turnId: "obsolete-turn", startedAt: oldDate, finishedAt: oldDate });
  const importedSource = importResearchPackage(source.bytes);
  const bytes = createResearchPackage({ source: importedSource.manifest.source, records,
    objects: [...importedSource.objects].map(([path, bytes]) => ({ path, bytes })).concat([obsolete, input, reviewEvidence].map((bytes) => ({ path: sha256(bytes), bytes }))) }).bytes;
  const target = await project();
  const id = target.firstSession.id;
  await request(`/api/projects/${target.id}/research-package/import?sessionId=${id}`, { method: "POST", body: Buffer.from(bytes) });
  const exportPath = `/api/projects/${target.id}/research-package`;
  const readPackage = async (level: string, selection = "") => importResearchPackage(Buffer.from(await (await request(`${exportPath}?sessionId=${id}&level=${level}${selection}`)).arrayBuffer()));
  const complete = await readPackage("complete");
  const necessary = await readPackage("necessary");
  // Both exports are schema 2: the trajectory details are package members, so they
  // are put back before a case asks the records about them.
  const completeRecords = rejoinTrajectoryMembers(complete.records, complete.trajectoryMembers) as typeof records;
  const selected = rejoinTrajectoryMembers(necessary.records, necessary.trajectoryMembers) as typeof records;
  assert.equal(completeRecords.artifacts[0]!.versions.length, 4);
  assert.deepEqual(selected.artifacts[0]!.versions.map((version) => version.version), [2, 3, 4]);
  assert.equal(selected.sessions[0]!.validations.artifactReviews.length, 1);
  assert.equal(selected.sessions[0]!.evidenceItems[0]!.origin.kind, "artifact");
  assert.deepEqual(necessary.objects.get(sha256(reviewEvidence)), new Uint8Array(reviewEvidence));
  assert.equal(necessary.objects.has(sha256(obsolete)), false, "unused artifact bytes must not leak into necessary exports");
  assert.deepEqual(selected.sessions[0]!.messages, completeRecords.sessions[0]!.messages);
  assert.equal(selected.sessions[0]!.executionRuns.length, 1);
  assert.equal(selected.sessions[0]!.workspaceProvenance[0]!.revisions.length, 1);
  assert.deepEqual(selected.sessions[0]!.runEvents, []);
  assert.deepEqual(selected.sessions[0]!.workspace.map((file) => file.path), ["results/verified.csv"]);
  assert.deepEqual(selected.sessions[0]!.trajectory.details[0]!.context?.input, source.input);
  assert.ok(selected.sessions[0]!.trajectory.details.every((detail) => detail.entry.kind !== "thinking"));
  assert.ok(completeRecords.sessions[0]!.trajectory.details.some((detail) => detail.entry.kind === "thinking"));
  const execution = selected.sessions[0]!.executionRuns[0]!;
  assert.deepEqual(necessary.objects.get(execution.code.hash), complete.objects.get(execution.code.hash));
  assert.deepEqual(necessary.objects.get(execution.stdout.hash), complete.objects.get(execution.stdout.hash));
  assert.equal(selected.memoryGraph.nodes.length, 4);
  assert.equal(necessary.manifest.exportProfile?.omitted.artifactVersions, 1);
  assert.equal(necessary.manifest.exportProfile?.omitted.workspaceFiles, 1);
  const preview = await (await request(`${exportPath}/preview?sessionId=${id}&level=necessary`)).json() as { files: Array<{ path: string; selected: boolean }>; exportProfile: ResearchPackageExportProfile };
  assert.deepEqual(preview.files.filter((file) => file.selected).map((file) => file.path), ["results/verified.csv"]);
  assert.deepEqual(preview.exportProfile, necessary.manifest.exportProfile);
  const emptySelection = (await readPackage("necessary", "&customFiles=1")).records as typeof records;
  assert.deepEqual(emptySelection.sessions[0]!.workspace, []);
  const custom = (await readPackage("necessary", "&customFiles=1&filePath=scratch.json")).records as typeof records;
  assert.deepEqual(custom.sessions[0]!.workspace.map((file) => file.path), ["scratch.json"]);
  const next = await project();
  const necessaryBytes = Buffer.from(await (await request(`${exportPath}?sessionId=${id}&level=necessary`)).arrayBuffer());
  const receipt = await (await request(`/api/projects/${next.id}/research-package/import?sessionId=${next.firstSession.id}`, { method: "POST", body: necessaryBytes })).json() as { continuationAvailable: boolean; exportProfile: ResearchPackageExportProfile };
  assert.equal(receipt.continuationAvailable, true);
  assert.equal(receipt.exportProfile.level, "necessary");
  await restart();
  const operation = await (await request(`/api/sessions/${next.firstSession.id}/research-continuations`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ requestId: "necessary-scope-copy" }) })).json() as { id: string; state: string; entrySessionId?: string; error?: string };
  const completed = await settledContinuation(operation, async () =>
    await (await request(`/api/sessions/${next.firstSession.id}/research-continuations/${operation.id}`)).json() as typeof operation);
  assert.equal(completed.state, "ready", completed.error ?? "Research continuation did not finish");
  const copied = await (await request(`/api/sessions/${completed.entrySessionId}`)).json() as { researchSnapshot: { exportLevel: string; historyLimited: boolean }; messages: unknown[] };
  assert.equal(copied.researchSnapshot.exportLevel, "necessary");
  assert.equal(copied.researchSnapshot.historyLimited, true);
  assert.equal(copied.messages.length, session.messages.length);
});

test("imported trajectory retains exact input and complete reasoning after restart, export and continuation", async (context) => {
  const { request, project, restart } = await fixture(context, true);
  const source = researchTrajectoryFixture();
  const target = await project();
  const sessionId = target.firstSession.id;
  await request(`/api/projects/${target.id}/research-package/import?sessionId=${sessionId}`, { method: "POST", body: Buffer.from(source.bytes) });
  const inspect = async (id: string) => {
    const index = await (await request(`/api/sessions/${id}/trajectory`)).json() as TrajectoryIndex;
    assert.equal(index.entries.length, 2, "restored run streams must not duplicate the archived evidence");
    assert.deepEqual(index.warnings, []);
    for (const entry of index.entries) {
      assert.equal(entry.agentId, `main:${id}`);
      const detail = await (await request(`/api/sessions/${id}/trajectory/detail?id=${encodeURIComponent(entry.id)}`)).json() as TrajectoryDetail;
      assert.deepEqual(detail.context?.input, source.input);
      if (entry.kind === "thinking") {
        const value = detail.value as { packets: { event: { delta: string } }[] };
        assert.equal(value.packets.map((packet) => packet.event.delta).join(""), source.thinking);
      }
    }
    const exported = await (await request(`/api/sessions/${id}/trajectory/export`)).text();
    assert.ok(exported.includes("END_OF_IMPORTED_THINKING"));
    assert.equal(JSON.parse(exported.trim().split("\n").at(-1)!).type, "complete");
  };
  await inspect(sessionId);
  await restart();
  await inspect(sessionId);
  const exported = await (await request(`/api/projects/${target.id}/research-package?sessionId=${sessionId}&level=complete`)).arrayBuffer();
  const next = await project();
  await request(`/api/projects/${next.id}/research-package/import?sessionId=${next.firstSession.id}`, { method: "POST", body: Buffer.from(exported) });
  await inspect(next.firstSession.id);
  const operation = await (await request(`/api/sessions/${sessionId}/research-continuations`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ requestId: "trajectory-copy-regression" }) })).json() as { entrySessionId?: string; state: string; id: string };
  const completed = await settledContinuation(operation, async () =>
    await (await request(`/api/sessions/${sessionId}/research-continuations/${operation.id}`)).json() as typeof operation);
  assert.equal(completed.state, "ready");
  await inspect(completed.entrySessionId!);
});

test("a finished continuation stays readable after its source session is deleted, and a mismatched source is 404", async (context) => {
  const { rawRequest, request, project } = await fixture(context, true);
  const target = await project();
  const source = researchTrajectoryFixture();
  const sourceId = target.firstSession.id;
  await request(`/api/projects/${target.id}/research-package/import?sessionId=${sourceId}`, { method: "POST", body: Buffer.from(source.bytes) });
  const operation = await (await request(`/api/sessions/${sourceId}/research-continuations`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ requestId: "delete-source-after-copy" }) })).json() as ResearchContinuationOperation;
  const last = await settledContinuation(operation, async () =>
    await (await request(`/api/sessions/${sourceId}/research-continuations/${operation.id}`)).json() as ResearchContinuationOperation);
  assert.equal(last.state, "ready", last.error ?? "Research continuation did not finish");
  assert.ok(last.entrySessionId);
  // A mismatched source id is a 404: the status route checks the operation's own source id.
  const mismatched = await rawRequest(`/api/sessions/not-the-source/research-continuations/${operation.id}`);
  assert.equal(mismatched.status, 404);
  // The source session may be gone; the durable operation must stay readable.
  await request(`/api/sessions/${sourceId}`, { method: "DELETE", headers: { "content-type": "application/json" }, body: JSON.stringify({ confirmationId: sourceId }) });
  const afterDelete = await (await request(`/api/sessions/${sourceId}/research-continuations/${operation.id}`)).json() as ResearchContinuationOperation;
  assert.equal(afterDelete.state, "ready");
  assert.equal(afterDelete.id, operation.id);
  assert.equal(afterDelete.entrySessionId, last.entrySessionId);
});

test("the preview reports the cap and the tar size the exporter refuses on", async (context) => {
  const { request, project } = await fixture(context);
  const target = await project();
  const query = `sessionId=${target.firstSession.id}&level=complete`;
  const base = `/api/projects/${target.id}/research-package`;
  const preview = await (await request(`${base}/preview?${query}`)).json() as {
    estimatedBytes: number; maxBytes?: number; archiveBytes?: number; downloadBytes?: number };
  assert.equal(preview.maxBytes, RESEARCH_PACKAGE_MAX_BYTES);
  assert.equal(typeof preview.archiveBytes, "number");
  assert.ok((preview.archiveBytes ?? 0) > 0);
  // The download estimate rides along with the tar it is derived from; the cap above
  // still describes the uncompressed archive, so the two never gate each other.
  assert.equal(typeof preview.downloadBytes, "number");
  assert.ok((preview.downloadBytes ?? 0) > 0 && preview.downloadBytes! < preview.archiveBytes!);
  // The dialog refuses work on this number, so it must be the tar the exporter builds.
  const exported = importResearchPackage(new Uint8Array(await (await request(`${base}?${query}`)).arrayBuffer()));
  const rebuilt = {
    source: exported.manifest.source, records: exported.records, readme: Buffer.from(exported.readme).toString(),
    omissions: exported.manifest.omissions, exportProfile: exported.manifest.exportProfile,
    objects: [...exported.objects].map(([path, bytes]) => ({ path, bytes })),
  };
  assert.equal(preview.archiveBytes, researchPackageArchiveBytes(rebuilt));
});

test("an over-cap export is refused before it starts, and accepted once acknowledged", async (context) => {
  const { rawRequest, project } = await fixture(context);
  const target = await project();
  const sessionId = target.firstSession.id;
  const base = `/api/projects/${target.id}/research-package`;
  const sized = (archiveBytes: number) => ({
    revision: "sized", estimatedBytes: archiveBytes, estimateKind: "uncompressed" as const,
    files: [], omissions: [], maxBytes: RESEARCH_PACKAGE_MAX_BYTES, archiveBytes,
  });
  // One mock for the whole case: mocking the same method twice made restoration put
  // the first mock back, which then leaked an over-cap preview into every later test.
  let sizedArchiveBytes = RESEARCH_PACKAGE_MAX_BYTES + 1;
  context.mock.method(ResearchExportPreviews.prototype, "get", async () => sized(sizedArchiveBytes));

  const body = { level: "complete", sessionId, revision: "sized" };
  const refusedTask = await rawRequest(`${base}/exports`, { method: "POST", body: JSON.stringify(body) });
  assert.equal(refusedTask.status, 413);
  assert.equal((await refusedTask.json() as { code: string }).code, "RESEARCH_PACKAGE_TOO_LARGE");

  const refusedStream = await rawRequest(`${base}?level=complete&sessionId=${sessionId}`);
  assert.equal(refusedStream.status, 413);
  assert.equal((await refusedStream.json() as { code: string }).code, "RESEARCH_PACKAGE_TOO_LARGE");

  // The same request with the acknowledgement: the task is accepted, the stream packs.
  const acceptedTask = await rawRequest(`${base}/exports`, { method: "POST", body: JSON.stringify({ ...body, allowOverCap: true }) });
  assert.equal(acceptedTask.status, 202);
  const acknowledged = await rawRequest(`${base}?level=complete&sessionId=${sessionId}&allowOverCap=1`);
  assert.equal(acknowledged.status, 200);

  // Nothing may cross the hard ceiling, acknowledgement or not.
  sizedArchiveBytes = RESEARCH_PACKAGE_MAX_MAX_BYTES + 1;
  const beyond = await rawRequest(`${base}/exports`, { method: "POST", body: JSON.stringify({ ...body, allowOverCap: true }) });
  assert.equal(beyond.status, 413);
  assert.equal((await beyond.json() as { code: string }).code, "RESEARCH_PACKAGE_TOO_LARGE");
});

test("an export whose records.json would exceed the importer's metadata bound is refused before it starts", async (context) => {
  // #1539: the archive cap is not the only bound a package has to satisfy. A tiny
  // archive can still carry a records.json the importer refuses to read whole, so the
  // preflight has to refuse on the metadata size — with a message naming both ways
  // under it, not a bare 413.
  const { rawRequest, project } = await fixture(context);
  const target = await project();
  const sessionId = target.firstSession.id;
  const base = `/api/projects/${target.id}/research-package`;
  const sized = (recordsBytes: number) => ({
    revision: "sized", estimatedBytes: 1024, estimateKind: "uncompressed" as const,
    files: [], omissions: [], maxBytes: RESEARCH_PACKAGE_MAX_BYTES, archiveBytes: 1024, recordsBytes,
  });
  // One mock for the whole case: mocking the same method twice made restoration put
  // the first mock back, which then leaked a 65 MiB preview into every later test.
  let sizedRecordsBytes = RESEARCH_PACKAGE_MAX_METADATA_BYTES + 1;
  context.mock.method(ResearchExportPreviews.prototype, "get", async () => sized(sizedRecordsBytes));

  const body = { level: "complete", sessionId, revision: "sized", includeFullTrajectory: true };
  const responses = [
    await rawRequest(`${base}/exports`, { method: "POST", body: JSON.stringify(body) }),
    await rawRequest(`${base}?level=complete&sessionId=${sessionId}&includeFullTrajectory=1`),
  ];
  for (const response of responses) {
    assert.equal(response.status, 413);
    const refused = await response.json() as { code: string; error: string };
    assert.equal(refused.code, "RESEARCH_PACKAGE_METADATA_TOO_LARGE");
    assert.match(refused.error, /64 MiB/u);
    assert.match(refused.error, /full trajectory turned off/u);
    assert.match(refused.error, /necessary export level/u);
  }

  // Control: exactly at the bound is allowed, so the refusal is the bound and not a
  // blanket refusal of complete exports.
  sizedRecordsBytes = RESEARCH_PACKAGE_MAX_METADATA_BYTES;
  const accepted = await rawRequest(`${base}/exports`, { method: "POST", body: JSON.stringify(body) });
  assert.equal(accepted.status, 202);
});

test("a session over the metadata bound can still be branched, while its export still refuses", async (context) => {
  // #1539, the half that is not the user's to see: the frozen snapshot a branch
  // captures is internal, so the bound must not take branching away from a session
  // that already exceeds it. The user-facing export of the same session keeps the
  // refusal - both halves are asserted here, because "both still work" and "the
  // export still refuses" are different claims.
  const { request, rawRequest, project, restart, root } = await fixture(context);
  const target = await project();
  const sessionId = target.firstSession.id;
  // One message past the bound, written where the store reads messages from, so the
  // session really is over it instead of a number being mocked.
  const over = RESEARCH_PACKAGE_MAX_METADATA_BYTES + 1024;
  await writeFile(resolve(root, "messages", `${sessionId}.json`), JSON.stringify([
    { id: "over-prompt", role: "user", content: "超界会话的问题", createdAt: date },
    { id: "over-answer", role: "assistant", content: "a".repeat(over), createdAt: date },
  ]));
  await restart();

  const detail = await (await request(`/api/sessions/${sessionId}`)).json() as { messages: Array<{ id: string; role: string; content: string }> };
  assert.ok(detail.messages.some((message) => message.content.length > RESEARCH_PACKAGE_MAX_METADATA_BYTES));

  const started = await (await request(`/api/sessions/${sessionId}/conversation-branches`, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ messageId: "over-answer", requestId: "over-bound-branch" }),
  })).json() as ResearchContinuationOperation;
  const completed = await settledContinuation(started, async () =>
    await (await request(`/api/sessions/${sessionId}/research-continuations/${started.id}`)).json() as ResearchContinuationOperation);
  assert.equal(completed.state, "ready", completed.error ?? "a branch of an over-bound session must be created");
  assert.ok(completed.entrySessionId, "the branch session exists");
  const branch = await (await request(`/api/sessions/${completed.entrySessionId}`)).json() as { researchSnapshot?: { state: string; continuationAvailable?: boolean }; messages: unknown[] };
  assert.equal(branch.researchSnapshot?.state, "ready");
  assert.equal(branch.researchSnapshot?.continuationAvailable, true, "the branch copy can itself be continued");

  // The same session, exported by the user: still refused, still with the stable code.
  for (const call of [
    () => rawRequest(`/api/projects/${target.id}/research-package?sessionId=${sessionId}&level=complete&includeFullTrajectory=1`),
    () => rawRequest(`/api/projects/${target.id}/research-package/exports`, { method: "POST",
      body: JSON.stringify({ level: "complete", sessionId, revision: "sized", includeFullTrajectory: true }) }),
  ]) {
    const response = await call();
    assert.equal(response.status, 413);
    const refused = await response.json() as { code: string; error: string };
    assert.equal(refused.code, "RESEARCH_PACKAGE_METADATA_TOO_LARGE");
    assert.match(refused.error, /64 MiB/u);
  }
});

test("a necessary export is never told to turn off a trajectory it never had", async (context) => {
  // F8: the remedy follows the level, not a generic 413. `includeFullTrajectory` is
  // only honoured for `complete`, so naming that control for a `necessary` export
  // tells the user to undo a checkbox they never set.
  const { rawRequest, project } = await fixture(context);
  const target = await project();
  const sessionId = target.firstSession.id;
  const base = `/api/projects/${target.id}/research-package`;
  context.mock.method(ResearchExportPreviews.prototype, "get", async () => ({
    revision: "sized", estimatedBytes: 1024, estimateKind: "uncompressed" as const,
    files: [], omissions: [], maxBytes: RESEARCH_PACKAGE_MAX_BYTES, archiveBytes: 1024,
    recordsBytes: RESEARCH_PACKAGE_MAX_METADATA_BYTES + 1,
  }));

  const responses = [
    await rawRequest(`${base}/exports`, { method: "POST", body: JSON.stringify({
      level: "necessary", sessionId, revision: "sized", includeFullTrajectory: true,
    }) }),
    await rawRequest(`${base}?level=necessary&sessionId=${sessionId}&includeFullTrajectory=1`),
  ];
  for (const response of responses) {
    assert.equal(response.status, 413);
    const refused = await response.json() as { code: string; error: string };
    assert.equal(refused.code, "RESEARCH_PACKAGE_METADATA_TOO_LARGE");
    assert.doesNotMatch(refused.error, /full trajectory turned off/u, refused.error);
    assert.match(refused.error, /narrower selection/u);
  }
});

test("the streamed export is not refused when only the data volume is short", async (context) => {
  // The GET route writes the HTTP response, not a file under dataDir, so a full data
  // volume must not turn a download the client has room for into a 507 (#1216 review 1).
  const { request, project } = await fixture(context, false, false, {
    measureResearchPackageCapacity: async () => ({ freeDiskBytes: 0, freeMemoryBytes: 8 * 1024 * 1024 * 1024 }),
  });
  // Size the package explicitly: the point is the capacity charge, not the preview.
  context.mock.method(ResearchExportPreviews.prototype, "get", async () => ({
    revision: "small", estimatedBytes: 1024, estimateKind: "uncompressed" as const,
    files: [], omissions: [], maxBytes: RESEARCH_PACKAGE_MAX_BYTES, archiveBytes: 1024,
  }));
  const target = await project();
  const exported = await request(`/api/projects/${target.id}/research-package?sessionId=${target.firstSession.id}`);
  assert.equal(exported.status, 200);
  assert.equal(exported.headers.get("content-type"), "application/octet-stream");
  const bytes = Buffer.from(await exported.arrayBuffer());
  assert.equal(bytes[0], 0x1f, "the body is the gzip archive, not an error document");
  assert.equal(bytes[1], 0x8b);
  const parsed = importResearchPackage(new Uint8Array(bytes));
  assert.equal(parsed.manifest.source.projectId, target.id);
});

test("the inspected package is admitted where the same volume refuses a restore", async (context) => {
  const payload = Buffer.alloc(2 * 1024 * 1024, 7);
  const digest = sha256(payload);
  const pkg = createResearchPackage({
    source: { projectId: "p", title: "inspect budget" },
    records: { sessions: [{ session: { id: "s" }, messages: [], workspace: [{ path: "results/a.bin", objectPath: digest, size: payload.length }] }] },
    objects: [{ path: digest, bytes: payload }],
  }).bytes;
  const parsed = importResearchPackage(new Uint8Array(pkg));
  // The parser counts every unpacked entry (objects, records, readme).
  const unpacked = parsed.manifest.inventory.reduce((sum, entry) => sum + entry.sizeBytes, 0);
  // Inspect packs one copy (`free / 2`), while a restore adds three more
  // (`3 × objects + records`), so this volume admits the inspect and refuses the
  // restore (#1216 review 3).
  const capacity = { freeDiskBytes: unpacked * 2 + 4096, freeMemoryBytes: 8 * 1024 * 1024 * 1024 };
  const { rawRequest, project } = await fixture(context, false, false, { measureResearchPackageCapacity: async () => capacity });
  const target = await project();
  const inspected = await rawRequest(`/api/projects/${target.id}/research-package/inspect`, { method: "POST", body: Buffer.from(pkg) });
  assert.equal(inspected.status, 200, `inspect must be admitted at one copy: ${await inspected.text()}`);
  const imported = await rawRequest(`/api/projects/${target.id}/research-package/import?sessionId=${target.firstSession.id}`, { method: "POST", body: Buffer.from(pkg) });
  assert.equal(imported.status, 507, "the same volume cannot hold the restore's three copies");
  assert.equal((await imported.json() as { code: string }).code, "RESEARCH_PACKAGE_INSUFFICIENT_DISK");
});

test("the background export still charges the archive it writes", async (context) => {
  const { rawRequest, project } = await fixture(context, false, false, {
    measureResearchPackageCapacity: async () => ({ freeDiskBytes: 0, freeMemoryBytes: 8 * 1024 * 1024 * 1024 }),
  });
  context.mock.method(ResearchExportPreviews.prototype, "get", async () => ({
    revision: "small", estimatedBytes: 1024, estimateKind: "uncompressed" as const,
    files: [], omissions: [], maxBytes: RESEARCH_PACKAGE_MAX_BYTES, archiveBytes: 1024,
  }));
  const target = await project();
  const sessionId = target.firstSession.id;
  const base = `/api/projects/${target.id}/research-package`;
  const task = await rawRequest(`${base}/exports`, { method: "POST", body: JSON.stringify({ level: "necessary", sessionId, revision: "small" }) });
  assert.equal(task.status, 507, "this route writes the archive under dataDir, so the disk is charged");
  assert.equal((await task.json() as { code: string }).code, "RESEARCH_PACKAGE_INSUFFICIENT_DISK");
});

test("a package whose workspace objects are all absent reports the loss instead of importing empty", async (context) => {
  // Legacy-shaped package: the manifest still names the workspace object, the records
  // row has no `objectPath`, and the archive carries neither — so the earlier
  // "missing workspace object" pre-flight does not see it. That used to import an empty
  // workspace with no omission at all (#1216 review 2).
  const { rawRequest, request, project } = await fixture(context);
  const target = await project();
  const absent = sha256(Buffer.from("payload the archive does not carry"));
  const pkg = createResearchPackage({
    source: { projectId: "p", title: "absent workspace", workspace: [{ path: "results/absent.csv", objectPath: absent, size: 31 }] } as never,
    records: { sessions: [{ session: { id: "s" }, messages: [], workspace: [{ path: "results/absent.csv", size: 31 }] }] },
    objects: [],
  }).bytes;
  const response = await rawRequest(`/api/projects/${target.id}/research-package/import?sessionId=${target.firstSession.id}`, {
    method: "POST", body: Buffer.from(pkg),
  });
  const text = await response.text();
  assert.equal(response.status, 201, text);
  const receipt = JSON.parse(text) as { omissions: string[]; continuationAvailable: boolean };
  assert.ok(receipt.omissions.some((item) => /^workspace:.*:results\/absent\.csv:missing object$/.test(item)),
    `the empty workspace must be reported: ${JSON.stringify(receipt.omissions)}`);
  assert.equal(receipt.continuationAvailable, false, "a copy with a missing object cannot be continued");
  const detail = await (await request(`/api/sessions/${target.firstSession.id}`)).json() as { messages: unknown[] };
  assert.deepEqual(detail.messages, []);
});

test("a package whose records name a version object it does not carry still imports, and says so (#1520)", async (context) => {
  const { request, project } = await fixture(context);
  const target = await project();
  // One real export carried 271 of these: `manifest.omissions` declared the versions
  // unreadable, `records.versionObjects` still named every one of them, and none of
  // their objects was in the archive. The import must skip them and keep the receipt
  // honest, not answer 404 File not found on the first one.
  const absentDigest = `sha256:${"8a".repeat(32)}`;
  const bytes = createResearchPackage({
    source: { projectId: "source-project", title: "missing version object" },
    records: {
      sessions: [{ session: { id: "source-one", title: "缺失版本对象" }, messages: [] }],
      versionObjects: [{ pool: "agent-state", digest: absentDigest, size: 42, mediaType: "application/json" }],
    },
  }).bytes;
  const receipt = await (await request(`/api/projects/${target.id}/research-package/import?sessionId=${target.firstSession.id}`, {
    method: "POST", body: Buffer.from(bytes),
  })).json() as { omissions: string[] };
  assert.ok(receipt.omissions.includes(`version:agent-state:${absentDigest}:missing object`),
    `the missing version object is named in the receipt: ${JSON.stringify(receipt.omissions)}`);
  // The importer's own spelling — a package silent about the object — is the same
  // kind of loss, so it must degrade the copy too, not only be listed (#1532 review).
  const degraded = receipt as unknown as { continuationDowngraded?: boolean; missingImmutableEvidence?: string[] };
  assert.equal(degraded.continuationDowngraded, true, "a silent missing version object degrades the copy");
  assert.deepEqual(degraded.missingImmutableEvidence, [`version:agent-state:${absentDigest}:missing object`]);
});

test("a version object the package already declared unreadable is not reported twice (#1520)", async (context) => {
  const { request, project } = await fixture(context);
  const target = await project();
  const absentDigest = `sha256:${"8b".repeat(32)}`;
  const declared = `version:agent-state:${absentDigest}:unavailable source object`;
  const bytes = createResearchPackage({
    source: { projectId: "source-project", title: "declared missing version object" },
    records: {
      sessions: [{ session: { id: "source-one", title: "已声明的缺失版本" }, messages: [] }],
      versionObjects: [{ pool: "agent-state", digest: absentDigest, size: 7, mediaType: "application/json" }],
    },
    omissions: [declared],
  }).bytes;
  const receipt = await (await request(`/api/projects/${target.id}/research-package/import?sessionId=${target.firstSession.id}`, {
    method: "POST", body: Buffer.from(bytes),
  })).json() as { omissions: string[] };
  assert.equal(receipt.omissions.filter((item) => item.includes(absentDigest)).length, 1,
    `one line per version, not two: ${JSON.stringify(receipt.omissions)}`);
});

test("a package that declared a lost immutable payload imports continuable but degraded (#1532)", async (context) => {
  // The exporter writes `version:<pool>:<digest>:unavailable source object` when it
  // cannot read a version object, and the importer seeds its omissions from the
  // package. The fatal predicate then matched that string, but the filter dropped
  // everything the receipt already carried, so the copy read as whole and the
  // continuation was offered on it (#1532). The loss is declared, so it still must
  // not block the copy — it has to be stated instead.
  const { request, project } = await fixture(context);
  const target = await project();
  const absentDigest = `sha256:${"8d".repeat(32)}`;
  const declared = `version:agent-state:${absentDigest}:unavailable source object`;
  const bytes = createResearchPackage({
    source: { projectId: "source-project", title: "declared degraded copy" },
    records: {
      sessions: [{ session: { id: "source-one", title: "声明了缺失版本" }, messages: [] }],
      versionObjects: [{ pool: "agent-state", digest: absentDigest, size: 9, mediaType: "application/json" }],
    },
    omissions: [declared],
  }).bytes;
  const response = await request(`/api/projects/${target.id}/research-package/import?sessionId=${target.firstSession.id}`, {
    method: "POST", body: Buffer.from(bytes),
  });
  const text = await response.text();
  assert.equal(response.status, 201, text);
  const receipt = JSON.parse(text) as { continuationAvailable: boolean; continuationDowngraded: boolean;
    missingImmutableEvidence: string[]; omissions: string[] };
  assert.equal(receipt.continuationAvailable, true, "a declared loss still leaves a continuable copy");
  assert.equal(receipt.continuationDowngraded, true, "the copy must not read as whole");
  assert.deepEqual(receipt.missingImmutableEvidence, [declared], "the declared loss is named verbatim");
  assert.ok(receipt.omissions.includes(declared), "the omission itself is still listed");
  const detail = await (await request(`/api/sessions/${target.firstSession.id}`)).json() as {
    researchSnapshot?: { continuationAvailable?: boolean; continuationDowngraded?: boolean; missingImmutableEvidence?: string[] } };
  assert.equal(detail.researchSnapshot?.continuationAvailable, true);
  assert.equal(detail.researchSnapshot?.continuationDowngraded, true, "the Session carries the same degradation");
  assert.deepEqual(detail.researchSnapshot?.missingImmutableEvidence, [declared]);
  // Degraded, not blocked: 继续研究 is still allowed on it.
  const started = await request(`/api/sessions/${target.firstSession.id}/research-continuations`, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ requestId: "degraded-copy-continued" }),
  });
  const startedText = await started.text();
  assert.equal(started.status, 202, `${started.status} ${startedText}`);
  const operation = JSON.parse(startedText) as { id: string; state: string };
  const settled = await (async () => {
    for (let attempt = 0; attempt < 60; attempt += 1) {
      const current = await (await request(`/api/sessions/${target.firstSession.id}/research-continuations/${operation.id}`))
        .json() as { state: string; entrySessionId?: string };
      if (current.state !== "copying") return current;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    return { state: "copying" };
  })();
  assert.equal(settled.state, "ready", "the degraded copy is still a valid base for a continuation");
});
test("a custom selection estimates only the payload it keeps (#1347 review)", async (context) => {
  // The preview used to classify payload while it walked, before the selection dropped
  // the objects it excluded: deselecting the 300,000 B image still added ~300,000 B to
  // `downloadBytes`, which could exceed the archive the dialog gates on. The estimate
  // must describe the archive that is downloaded.
  const { request, project } = await fixture(context);
  const target = await project();
  const figure = randomBytes(300_000);
  const words = ["analysis", "sample", "measurement", "baseline", "result", "control", "variance", "signal"];
  const notes = Buffer.from(Array.from({ length: 2000 }, (_, index) =>
    `# ${words[index % words.length]} ${(index * 2654435761) % 1000003}\n${words[(index * 7) % words.length]} ${index % 1009} ${words[(index * 3) % words.length]} ${index}\n`).join(""));
  const pkg = researchTrajectoryFixture([{ path: "figures/figure.png", bytes: figure }, { path: "notes/notes.md", bytes: notes }]);
  await request(`/api/projects/${target.id}/research-package/import?sessionId=${target.firstSession.id}`, { method: "POST", body: Buffer.from(pkg.bytes) });
  const base = `/api/projects/${target.id}/research-package`;
  const sessionId = target.firstSession.id;
  const read = async (extra: string) => {
    const query = `sessionId=${sessionId}&level=complete&includeFullTrajectory=1${extra}`;
    const preview = await (await request(`${base}/preview?${query}`)).json() as { downloadBytes?: number; archiveBytes?: number };
    const download = await (await request(`${base}?${query}`)).arrayBuffer();
    return { preview, downloaded: download.byteLength };
  };
  const textOnly = await read("&customFiles=1&filePath=notes%2Fnotes.md");
  assert.ok(textOnly.preview.downloadBytes! <= textOnly.preview.archiveBytes!,
    `download ${textOnly.preview.downloadBytes} must fit the ${textOnly.preview.archiveBytes} B archive`);
  assert.ok(textOnly.preview.downloadBytes! > textOnly.downloaded * 0.5 && textOnly.preview.downloadBytes! < textOnly.downloaded * 2,
    `excluded image: estimate ${textOnly.preview.downloadBytes} vs download ${textOnly.downloaded}`);
  // The same image, selected, is still counted — at its own size rather than a third.
  const imageOnly = await read("&customFiles=1&filePath=figures%2Ffigure.png");
  assert.ok(imageOnly.preview.downloadBytes! >= figure.byteLength,
    `selected image: estimate ${imageOnly.preview.downloadBytes} vs image ${figure.byteLength}`);
  assert.ok(imageOnly.preview.downloadBytes! < imageOnly.downloaded * 1.5,
    `selected image: estimate ${imageOnly.preview.downloadBytes} vs download ${imageOnly.downloaded}`);
});

test("the same content referenced twice is counted once in the download estimate (#1347 review)", async (context) => {
  // A workspace file and an artifact version can address the same bytes. Payload was
  // counted per call, so the shared bytes were added twice while the archive carried
  // one object; the estimate must count the address once.
  const { request, project } = await fixture(context);
  const target = await project();
  const base = researchHistoryFixture();
  const small = Buffer.from("value\n42\n");
  const words = ["analysis", "sample", "measurement", "baseline", "result", "control", "variance", "signal"];
  const shared = Buffer.from(Array.from({ length: 2000 }, (_, index) =>
    `${index % 97} ${words[index % words.length]} ${(index * 2654435761) % 1000003} ${words[(index * 7) % words.length]} ${index % 1009}\n`).join(""));
  const smallHash = sha256(small), sharedHash = sha256(shared);
  // The fixture references its one workspace/artifact payload from the workspace, the
  // artifact version and the derivation; replacing that payload keeps every reference.
  const records = JSON.parse(JSON.stringify(base.records).split(smallHash).join(sharedHash)
    .split(`"size":${small.length}`).join(`"size":${shared.length}`)) as typeof base.records;
  const imported = importResearchPackage(base.bytes);
  const objects = [...imported.objects].filter(([path]) => path !== smallHash).map(([path, bytes]) => ({ path, bytes }));
  objects.push({ path: sharedHash, bytes: shared });
  const bytes = createResearchPackage({ source: imported.manifest.source, records, objects }).bytes;
  await request(`/api/projects/${target.id}/research-package/import?sessionId=${target.firstSession.id}`, { method: "POST", body: Buffer.from(bytes) });
  const baseUrl = `/api/projects/${target.id}/research-package`;
  const query = `sessionId=${target.firstSession.id}&level=complete&includeFullTrajectory=1`;
  const preview = await (await request(`${baseUrl}/preview?${query}`)).json() as { downloadBytes?: number; archiveBytes?: number };
  const download = await (await request(`${baseUrl}?${query}`)).arrayBuffer();
  assert.ok(preview.downloadBytes! <= preview.archiveBytes!,
    `download ${preview.downloadBytes} must fit the ${preview.archiveBytes} B archive`);
  assert.ok(preview.downloadBytes! < download.byteLength * 1.5,
    `shared content: estimate ${preview.downloadBytes} vs download ${download.byteLength}`);
});

test("a tampered archive is refused, leaves the project untouched, and a corrected package still imports (P06)", async (context) => {
  const { rawRequest, project } = await fixture(context, true);
  const target = await project();
  const path = `/api/projects/${target.id}/research-package/import?sessionId=${target.firstSession.id}`;
  const sessionsBefore = (await (await rawRequest(`/api/projects/${target.id}/sessions`)).json() as unknown[]).length;

  const good = evidencePackage();
  const tampered = Buffer.from(good);
  tampered[tampered.length - 20] = (tampered[tampered.length - 20] ?? 0) ^ 0xff;
  const refused = await rawRequest(path, { method: "POST", body: tampered });
  assert.ok(refused.status >= 400 && refused.status < 500, `a tampered archive is refused, got ${refused.status}`);
  assert.equal((await (await rawRequest(`/api/projects/${target.id}/sessions`)).json() as unknown[]).length, sessionsBefore,
    "the refusal leaves the project's Sessions untouched");
  assert.deepEqual(await (await rawRequest(`/api/projects/${target.id}/artifacts`)).json(), [],
    "and leaves no Artifact behind");

  const accepted = await rawRequest(path, { method: "POST", body: good });
  assert.equal(accepted.status, 201, "the corrected package imports once the destination is valid again");
});

test("a selection that references one payload twice imports it once and invents no trajectory (P02)", async (context) => {
  // The "no trajectory" row: this session carries messages and files but no
  // trajectory, and one payload is referenced by two workspace rows. The receipt
  // has to count the payload once, declare nothing lost, and the restored session
  // must not grow a trajectory it never had.
  const { request, project } = await fixture(context);
  const target = await project();
  const payload = Buffer.from("value\n1\n");
  const digest = sha256(payload);
  const bytes = createResearchPackage({
    source: { projectId: "source-project", title: "duplicate content" },
    records: { sessions: [{ session: { id: "source-one", title: "重复内容" },
      messages: [{ id: "m1", role: "user", content: "你好" }],
      workspace: [{ path: "a.csv", objectPath: digest, size: payload.length },
        { path: "b.csv", objectPath: digest, size: payload.length }] }] },
    objects: [{ path: `objects/${digest}`, bytes: payload }],
  }).bytes;
  const response = await request(`/api/projects/${target.id}/research-package/import?sessionId=${target.firstSession.id}`, {
    method: "POST", body: Buffer.from(bytes),
  });
  assert.equal(response.status, 201);
  const receipt = await response.json() as { importedObjectCount: number; omissions: string[] };
  assert.equal(receipt.importedObjectCount, 1, "one payload is one content object");
  // The one documented omission this package legitimately carries is the absent
  // scientific-memory snapshot; none of the rows own evidence may be reported lost.
  assert.deepEqual(receipt.omissions.filter((item) => !/scientific memory/u.test(item)), [],
    `nothing was lost, so nothing may be reported lost: ${JSON.stringify(receipt.omissions)}`);
  const detail = await (await request(`/api/sessions/${target.firstSession.id}`)).json() as { messages: unknown[]; trajectory?: unknown };
  assert.equal(detail.messages.length, 1, "the message came across");
  assert.equal(detail.trajectory, undefined, "no trajectory was invented");
  // Both rows have to survive the import. Counting the single object alone would still
  // pass if the importer kept only `a.csv` or dropped the second reference to the same
  // hash, so read the restored workspace and name both paths.
  const files = await (await request(`/api/sessions/${target.firstSession.id}/files`)).json() as Array<{ path: string }>;
  assert.deepEqual(files.map((file) => file.path).sort(), ["a.csv", "b.csv"],
    `both references to the one payload are restored: ${JSON.stringify(files.map((file) => file.path))}`);
});

test("a declared omission imports as documented, while an undeclared corrupt object is refused and imports after a fix (P05)", async (context) => {
  // P05: the two halves of the object contract on the import side.
  //  - A package that says an object is not carried imports, and the receipt repeats
  //    the declaration instead of inventing the file. The declaration is the exact
  //    string the exporter writes when the CAS object is gone
  //    (`cas:<address>:unavailable source object`, research-snapshots.ts), not a
  //    free-form sentence only this test produces.
  //  - A row that still names the absent object is refused by name: the declaration
  //    does not launder a missing payload.
  //  - A package that carries bytes which do not hash to their address is refused
  //    without touching the destination, and the corrected package then imports.
  // Each step imports into its own target: a successful import locks the receiving
  // session as an evidence snapshot, so reusing it would answer SESSION_EVIDENCE_LOCKED.
  const { rawRequest, request, project } = await fixture(context);
  const fresh = async () => {
    const target = await project();
    return { id: target.id, sessionId: target.firstSession.id,
      path: `/api/projects/${target.id}/research-package/import?sessionId=${target.firstSession.id}` };
  };
  const payload = Buffer.from("value\n1\n");
  const digest = sha256(payload);
  const declared = `cas:${digest}:unavailable source object`;
  const session = (workspace: unknown[], suffix: string) => ({
    sessions: [{
      messages: [{ content: "你好", id: "m1", role: "user" }],
      session: { id: `source-p05-${suffix}`, title: "对象缺失" },
      ...(workspace.length ? { workspace } : {}),
    }],
  });
  const build = (records: unknown, objects: Array<{ bytes: Buffer; path: string }>, omissions: string[]) => createResearchPackage({
    source: { projectId: "source-project", title: "P05" }, records, objects, omissions,
  }).bytes;
  const row = [{ objectPath: digest, path: "a.csv", size: payload.length }];

  // 1) The documented degraded state: the row is gone from the records and the
  // package declares why, so the import completes and the receipt says so.
  const first = await fresh();
  const degraded = await rawRequest(first.path, { method: "POST", body: Buffer.from(build(session([], "omitted"), [], [declared])) });
  const degradedText = await degraded.clone().text();
  assert.equal(degraded.status, 201, `a declared omission still imports: ${degradedText}`);
  const receipt = JSON.parse(degradedText) as { importedSessionIds: string[]; omissions: string[];
    continuationDowngraded: boolean; missingImmutableEvidence: string[] };
  assert.ok(receipt.omissions.includes(declared), `the receipt repeats the declaration: ${JSON.stringify(receipt.omissions)}`);
  // The exporter's own spelling also has to be read as a lost immutable payload: the
  // copy stays continuable, but it must not read as whole.
  assert.deepEqual(receipt.missingImmutableEvidence, [declared], "the exported declaration is named as immutable evidence lost");
  assert.equal(receipt.continuationDowngraded, true, "and the copy is downgraded, not silently whole");
  const detail = await (await request(`/api/sessions/${receipt.importedSessionIds[0]}`)).json() as { messages: unknown[] };
  assert.equal(detail.messages.length, 1, "the rest of the session came across");

  // 2) A row that still names the object is refused by name, even with the
  // declaration present.
  const second = await fresh();
  const before = (await (await rawRequest(`/api/projects/${second.id}/sessions`)).json() as unknown[]).length;
  const named = await rawRequest(second.path, { method: "POST", body: Buffer.from(build(session(row, "named"), [], [declared])) });
  const namedText = await named.clone().text();
  assert.equal(named.status, 400, `a row naming an absent object is refused: ${namedText}`);
  assert.match(namedText, /Missing workspace object: a\.csv/u);
  assert.equal((await (await rawRequest(`/api/projects/${second.id}/sessions`)).json() as unknown[]).length, before,
    "and the refusal creates no Session in the destination");

  // 3) Undeclared corruption: the object is carried but does not hash to its address.
  const third = await fresh();
  // The exporter refuses to name an object with the wrong address, so the corrupt
  // package is made by flipping a byte inside the object it already carries: the
  // tar entry keeps its name and the archive stays valid, only the payload changes.
  const good = build(session(row, "corrupt"), [{ bytes: payload, path: `objects/${digest}` }], []);
  const unpacked = gunzipSync(Buffer.from(good));
  const at = unpacked.indexOf(payload);
  assert.ok(at > 0, "the object payload is in the archive");
  unpacked[at] = (unpacked[at] ?? 0) ^ 0x01;
  const corrupt = gzipSync(unpacked);
  const refused = await rawRequest(third.path, { method: "POST", body: Buffer.from(corrupt) });
  const refusedText = await refused.clone().text();
  assert.equal(refused.status, 400, `a corrupt object is refused: ${refusedText}`);
  assert.equal((JSON.parse(refusedText) as { code: string }).code, "RESEARCH_PACKAGE_INVALID");
  assert.deepEqual(await (await rawRequest(`/api/projects/${third.id}/artifacts`)).json(), [],
    "the refusal leaves no Artifact behind");

  // 4) The corrected package imports into the same destination, so the refusal was
  // about the bytes and not the target.
  const fixed = await rawRequest(third.path, { method: "POST", body: Buffer.from(build(session(row, "fixed"),
    [{ bytes: payload, path: `objects/${digest}` }], [])) });
  assert.equal(fixed.status, 201, await fixed.clone().text());
});

/**
 * T10: one case through every route, across an export, an import and a restart.
 *
 * Each earlier work item was tested at its own seam. This walks the whole path in
 * one Session, because the failures worth catching now live between the seams: a
 * status surface reporting work the retry does not do, an imported copy whose
 * citations still point at the environment it came from, or a verification that
 * disagrees with the recall that produced the candidate.
 */
test("a case keeps its conclusion, its citations and its index across export, import and restart", async (context) => {
  const indexRoot = await mkdtemp(resolve(tmpdir(), "case-index-e2e-"));
  context.after(() => rm(indexRoot, { recursive: true, force: true }));
  const index = new CaseIndexService(new FileCaseIndex(indexRoot));
  const withIndex = (): Partial<ApiServerDependencies> => ({ caseIndex: index });
  const { request, project, restart } = await fixture(context, true, false, withIndex());
  const post = (body: unknown) => ({ method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  const cases = (id: string) => "/api/sessions/" + id + "/research-cases";

  const source = await project();
  const sourceSession = source.firstSession.id;
  await request(`/api/projects/${source.id}/research-package/import?sessionId=${sourceSession}`,
    { method: "POST", body: Buffer.from(researchHistoryFixture().bytes) });
  // An import is a read-only snapshot, so the work happens in a writable copy —
  // which is also the order a researcher follows.
  const copyPath = `/api/sessions/${sourceSession}/research-continuations`;
  const copied = await (await request(copyPath, post({ requestId: "case-e2e-writable-copy" }))).json() as { id: string; entrySessionId?: string };
  let session = copied.entrySessionId;
  for (let attempt = 0; attempt < 200 && !session; attempt++) {
    const current = await (await request(`${copyPath}/${copied.id}`)).json() as { state: string; entrySessionId?: string };
    if (current.state === "ready") session = current.entrySessionId;
    else if (current.state === "failed") break;
    else await new Promise((resolve) => setTimeout(resolve, 50));
  }
  assert.ok(session, "the import must yield a writable Session");

  const artifacts = await (await request(`/api/sessions/${session}/artifacts`)).json() as Array<{ id: string }>;
  const versions = await (await request(`/api/sessions/${session}/artifacts/${artifacts[0]!.id}/versions`)).json() as Array<{ id: string }>;
  const versionId = versions[0]!.id;

  // 1. Save. The case is durable before the index runs, which the status shows.
  const input = { goal: "清洗对均值的影响", action: "比较去重前后", outcome: "均值未变",
    conditions: "Batch A", limitations: "只检查一个批次", evidenceVersionIds: [versionId] };
  const saved = await (await request(cases(session), post(input))).json() as { caseId: string };
  const queued = await (await request(`${cases(session)}/index`)).json() as { counts: Record<string, number> };
  assert.equal(queued.counts.pending! + queued.counts.building! + queued.counts.ready!, 1,
    "the save must have queued exactly one index entry");

  // 2. Retry finishes it, and the recall agrees with the index.
  const retried = await (await request(`${cases(session)}/index/retry`, { method: "POST" })).json() as
    { ready: number; failed: number };
  assert.equal(retried.failed, 0);
  assert.equal(retried.ready, 1);
  const recalled = await (await request(`${cases(session)}?query=清洗`)).json() as
    { hits: Array<{ caseId: string; indexed?: boolean; evidence: Array<{ versionId: string; sha256: string }> }>;
      total: number; degraded?: string };
  assert.equal(recalled.total, 1);
  assert.equal(recalled.hits[0]!.caseId, saved.caseId);
  assert.equal(recalled.hits[0]!.indexed, true, "a recall must say when the index contributed");
  const cited = recalled.hits[0]!.evidence[0]!;

  // 3. Verification agrees with what recall returned, and names what to cite.
  const verified = await (await request(`${cases(session)}/${saved.caseId}/verify`)).json() as
    { status: string; limitations?: string; citations?: Array<{ versionId: string; sha256: string; name: string }> };
  assert.equal(verified.status, "usable", `verify: ${JSON.stringify(verified)}`);
  assert.equal(verified.citations![0]!.versionId, cited.versionId);
  assert.equal(verified.citations![0]!.sha256, cited.sha256);
  assert.equal(verified.limitations, "只检查一个批次");
  assert.ok(verified.citations![0]!.name, "a citation must name the artifact a reader can open");

  // 4. Export and import into a fresh Project.
  const exported = await (await request(`/api/projects/${source.id}/research-package?sessionId=${session}&level=complete`)).arrayBuffer();
  const target = await project();
  const snapshot = target.firstSession.id;
  const imported = await (await request(`/api/projects/${target.id}/research-package/import?sessionId=${snapshot}`,
    { method: "POST", body: Buffer.from(exported) })).json() as { importedSessionIds: string[] };
  assert.equal(imported.importedSessionIds.length, 1);

  // 5. Restart the API over the same data, with a fresh index over the same root:
  //    the case must still be verifiable and its citations must be local.
  await restart();
  const reopened = await (await request(`${cases(snapshot)}/${saved.caseId}/verify`)).json() as
    { status: string; citations?: Array<{ versionId: string; sha256: string }> };
  assert.equal(reopened.status, "usable");
  assert.equal(reopened.citations![0]!.sha256, cited.sha256, "the import must preserve the cited bytes");
  assert.notEqual(reopened.citations![0]!.versionId, cited.versionId,
    "the import must remap the citation to its own local version");

  // 6. The imported snapshot and the working copy are different scopes, and each
  //    resolves the same case to its own local version.
  const copyStatus = await (await request(`/api/sessions/${session}/research-cases/index`)).json() as { scopeId: string };
  const snapshotStatus = await (await request(`/api/sessions/${snapshot}/research-cases/index`)).json() as { scopeId: string };
  assert.notEqual(copyStatus.scopeId, snapshotStatus.scopeId, "a copy must partition its own index");
  assert.notEqual(copyStatus.scopeId, "project:" + source.id);
  // The snapshot carries the case it was exported with, resolved to a version of
  // its own rather than the one the working copy cites.
  const snapshotVerified = await (await request(`${cases(snapshot)}/${saved.caseId}/verify`)).json() as
    { status: string; citations?: Array<{ versionId: string }> };
  assert.equal(snapshotVerified.status, "usable");
  assert.notEqual(snapshotVerified.citations![0]!.versionId, verified.citations![0]!.versionId,
    "the imported snapshot must not cite the source copy's local version");
});
