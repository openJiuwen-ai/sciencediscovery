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

import { createTest } from "../../../../test/support/tagged/compat.mjs";
const { test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64"] });
import assert from "node:assert/strict";


import { CasStore } from "@sciencediscovery/cas";
import type {
  ArtifactVersionProvenance,
  CreateProjectResponse,
  ExecutionRun,
  ScientificArtifact,
  ScientificArtifactVersion,
} from "@sciencediscovery/schema";

import { apiFixture } from "../http.fixture.js";
import { isKnownClientInputError } from "../http/error-classification.js";
import { apiLog } from "../logging.js";
import { SessionStore } from "../store.js";
import { artifactVersionProvenance } from "./index.js";

const version: ScientificArtifactVersion = {
  artifactId: "artifact-1",
  content: { hash: "f".repeat(64), size: 1 },
  createdAt: "2026-08-07T00:00:00.000Z",
  executionRunIds: ["run-current", "run-historical"],
  id: "version-1",
  inputArtifactVersionIds: [],
  mediaType: "text/markdown",
  projectId: "project-1",
  sessionId: "session-1",
  version: 1,
};

function executionRun(id: string, envSnapshot: ExecutionRun["envSnapshot"]): ExecutionRun {
  return {
    cgroupMode: "none",
    code: { hash: `${id}-code`, size: 4 },
    createdFiles: [],
    environmentRevisionId: null,
    envSnapshot,
    exitCode: 0,
    finishedAt: "2026-08-07T00:00:01.000Z",
    id,
    kernelId: `${id}-kernel`,
    kernelMode: "ephemeral",
    language: "python",
    modifiedFiles: [],
    networkPolicy: "none",
    permissionEpochId: "permission-1",
    runnerVersion: "runner-test",
    sandbox: "bubblewrap",
    sessionId: "session-1",
    startedAt: "2026-08-07T00:00:00.000Z",
    status: "succeeded",
    stderr: { hash: `${id}-stderr`, size: 0 },
    stdout: { hash: `${id}-stdout`, size: 4 },
    tool: "run_python",
    toolVersion: "1",
    turnId: "turn-1",
    workingDirectory: id === "run-current" ? "/workspace/results" : "workspace",
  };
}

test("artifact provenance resolves process environment for store and graph paths", async () => {
  const envSnapshot = { hash: "env-current", size: 31 };
  const currentRun = executionRun("run-current", envSnapshot);
  const historicalRun = executionRun("run-historical", undefined);
  const blobs = new Map<string, string>([
    ["env-current", JSON.stringify({ ZETA: "last", ALPHA: "first" })],
    ["run-current-code", "code"],
    ["run-current-stderr", ""],
    ["run-current-stdout", "done"],
    ["run-historical-code", "code"],
    ["run-historical-stderr", ""],
    ["run-historical-stdout", "done"],
  ]);
  // `artifactVersionProvenance` resolves the version's own Session before it
  // reads any execution run: a deleted source Session drops the log entirely
  // and reports `sourceSessionDeleted`. The stub must answer `getSession` for
  // the store and graph paths to reach their execution logs at all.
  const storeWithSession = (getSession: (id: string) => unknown) => ({
    getArtifactVersion: () => version,
    getSession,
    listEnvironmentRevisions: () => [],
    listExecutionRuns: async () => [currentRun, historicalRun],
    listPromptManifests: async () => [],
    listReviews: async () => [],
    readMessages: async () => [],
  } as unknown as Parameters<typeof artifactVersionProvenance>[0]);
  const store = storeWithSession((id) => id === version.sessionId ? { id } : undefined);
  const recorder = {
    cas: {
      read: async (hash: string) => Buffer.from(blobs.get(hash) ?? ""),
    },
  } as unknown as Parameters<typeof artifactVersionProvenance>[1];

  const fromStore = await artifactVersionProvenance(store, recorder, null, "session-1", version.id);
  assert.deepEqual(fromStore.executionLog[0], {
    envSnapshot,
    exitCode: 0,
    finishedAt: currentRun.finishedAt,
    processEnvironment: { ALPHA: "first", ZETA: "last" },
    runId: currentRun.id,
    status: "succeeded",
    stderr: "",
    stdout: "done",
    workingDirectory: "/workspace/results",
  });
  assert.deepEqual(Object.keys(fromStore.executionLog[0]!.processEnvironment!), ["ALPHA", "ZETA"]);
  assert.equal(fromStore.executionLog[1]?.envSnapshot, null);
  assert.equal(fromStore.executionLog[1]?.processEnvironment, null);

  const graph = {
    getArtifactProvenance: async () => ({
      artifactId: version.artifactId,
      version: version.version,
      contentHash: version.content.hash,
      codeHash: currentRun.code.hash,
      codeId: currentRun.id,
      exitCode: currentRun.exitCode,
      finishedAt: currentRun.finishedAt,
      status: currentRun.status,
      stderrHash: currentRun.stderr.hash,
      stdoutHash: currentRun.stdout.hash,
    }),
  } as unknown as NonNullable<Parameters<typeof artifactVersionProvenance>[2]>;
  const fromGraph = await artifactVersionProvenance(store, recorder, graph, "session-1", version.id);
  assert.deepEqual(fromGraph.executionLog[0]?.envSnapshot, envSnapshot);
  assert.deepEqual(fromGraph.executionLog[0]?.processEnvironment, { ALPHA: "first", ZETA: "last" });
  assert.equal(fromGraph.executionLog[0]?.workingDirectory, "/workspace/results");
  assert.equal("sourceSessionDeleted" in fromStore, false);
  assert.equal("sourceSessionDeleted" in fromGraph, false);

  assert.equal(fromGraph.executionLog.length, 1);
  for (const mismatch of [{ artifactId: "other" }, { version: version.version + 1 }, { contentHash: "stale-hash" }]) {
    const staleGraph = {
      getArtifactProvenance: async () => ({ ...await graph.getArtifactProvenance(version.artifactId, version.version, version.sessionId), ...mismatch }),
    } as unknown as typeof graph;
    const fallback = await artifactVersionProvenance(store, recorder, staleGraph, "session-1", version.id);
    assert.deepEqual(fallback, fromStore, `stale graph metadata: ${JSON.stringify(mismatch)}`);
  }

  // The source-Session gate itself: once the version's Session is gone the
  // runs are unreachable, so both paths return an empty log and flag it.
  const orphanedStore = storeWithSession(() => undefined);
  const orphanedFromStore = await artifactVersionProvenance(orphanedStore, recorder, null, "session-1", version.id);
  assert.deepEqual(orphanedFromStore.executionLog, []);
  assert.equal(orphanedFromStore.sourceSessionDeleted, true);
  const orphanedFromGraph = await artifactVersionProvenance(orphanedStore, recorder, graph, "session-1", version.id);
  assert.deepEqual(orphanedFromGraph.executionLog, []);
  assert.equal(orphanedFromGraph.sourceSessionDeleted, true);
});
test("artifact provenance preserves graph source_file dependencies and marks unresolved files unavailable", async () => {
  const sourceArtifact: ScientificArtifact = {
    createdAt: "2026-08-07T00:00:00.000Z",
    createdInSessionId: "session-source",
    createdInSessionTitle: "Source uploads",
    currentVersion: 2,
    id: "upload-source",
    kind: "dataset",
    logicalName: "raw.csv",
    name: "raw.csv",
    origin: "user_upload",
    projectId: "project-1",
    sessionId: "session-source",
    updatedAt: "2026-08-07T00:01:00.000Z",
  };
  const sourceVersion1: ScientificArtifactVersion = {
    ...version,
    artifactId: sourceArtifact.id,
    id: "source-v1",
    mediaType: "text/csv",
    sessionId: "session-source",
    sourcePath: "raw.csv",
    version: 1,
  };
  const sourceVersion2: ScientificArtifactVersion = {
    ...sourceVersion1,
    id: "source-v2",
    version: 2,
  };
  const store = {
    getArtifactVersion: (_sessionId: string, versionId: string) => versionId === version.id ? version : undefined,
    getSession: (id: string) => id === version.sessionId || id === sourceArtifact.sessionId ? { id } : undefined,
    listArtifactVersions: (_sessionId: string, artifactId: string) =>
      artifactId === sourceArtifact.id ? [sourceVersion1, sourceVersion2] : [],
    listArtifacts: (sessionId: string) => sessionId === sourceArtifact.sessionId ? [sourceArtifact] : [],
    listEnvironmentRevisions: () => [],
    listExecutionRuns: async () => [],
    listPromptManifests: async () => [],
    listReviews: async () => [],
    readMessages: async () => [],
  } as unknown as Parameters<typeof artifactVersionProvenance>[0];
  const recorder = { cas: { read: async () => Buffer.from("") } } as unknown as Parameters<typeof artifactVersionProvenance>[1];
  const graph = {
    getArtifactProvenance: async () => ({
      artifactId: version.artifactId,
      contentHash: version.content.hash,
      dependencies: [
        {
          fileId: "source_file:session:session-source:raw.csv",
          kind: "source_file",
          mediaType: "text/csv",
          name: "raw.csv",
          path: "raw.csv",
        },
        {
          fileId: "source_file:session:session-source:missing.csv",
          kind: "source_file",
          mediaType: "text/csv",
          name: "missing.csv",
          path: "data/missing.csv",
        },
      ],
      version: version.version,
    }),
  } as unknown as NonNullable<Parameters<typeof artifactVersionProvenance>[2]>;

  const result = await artifactVersionProvenance(store, recorder, graph, version.sessionId, version.id);
  assert.equal(result.dependencies.length, 2, "source_file dependencies are preserved, not dropped");
  const resolved = result.dependencies[0]!;
  assert.equal(resolved.kind, "source_file");
  if (resolved.kind !== "source_file") throw new Error("expected a source_file dependency");
  assert.equal(resolved.artifact?.id, sourceArtifact.id);
  assert.equal(resolved.version?.id, sourceVersion2.id, "the newest matching upload version is resolved");
  assert.equal(resolved.unavailableReason, undefined);

  const missing = result.dependencies[1]!;
  assert.equal(missing.kind, "source_file");
  if (missing.kind !== "source_file") throw new Error("expected a source_file dependency");
  assert.equal(missing.artifact, undefined);
  assert.equal(missing.version, undefined);
  assert.equal(missing.fileId, "source_file:session:session-source:missing.csv");
  assert.equal(missing.name, "missing.csv");
  assert.equal(missing.path, "data/missing.csv");
  assert.equal(missing.mediaType, "text/csv");
  assert.equal(missing.unavailableReason, "source_file_not_in_catalog");
});

test("damaged stored envSnapshot is a coded server fault on store and graph paths", async () => {
  const damagedEnvironment = { hash: "env-damaged", size: 32 };
  const damagedRun = executionRun("run-current", damagedEnvironment);
  const healthyEnvironment = { hash: "env-healthy", size: 31 };
  const healthyRun = executionRun("run-healthy", healthyEnvironment);
  const damagedVersion: ScientificArtifactVersion = {
    ...version,
    executionRunIds: [damagedRun.id],
    id: "version-damaged",
  };
  const healthyVersion: ScientificArtifactVersion = {
    ...version,
    executionRunIds: [healthyRun.id],
    id: "version-healthy",
  };
  const store = {
    getArtifactVersion: (_sessionId: string, versionId: string) =>
      versionId === damagedVersion.id ? damagedVersion
        : versionId === healthyVersion.id ? healthyVersion
          : undefined,
    getSession: (id: string) => id === version.sessionId ? { id } : undefined,
    listEnvironmentRevisions: () => [],
    listExecutionRuns: async () => [damagedRun, healthyRun],
    listPromptManifests: async () => [],
    listReviews: async () => [],
    readMessages: async () => [],
  } as unknown as Parameters<typeof artifactVersionProvenance>[0];
  const blobs = new Map<string, string>([
    ["env-healthy", JSON.stringify({ ZETA: "last", ALPHA: "first" })],
    ["run-current-code", "code"],
    ["run-current-stderr", ""],
    ["run-current-stdout", "done"],
    ["run-healthy-code", "code"],
    ["run-healthy-stderr", ""],
    ["run-healthy-stdout", "done"],
  ]);
  const recorder = {
    cas: {
      read: async (hash: string) => Buffer.from(blobs.get(hash) ?? ""),
    },
  } as unknown as Parameters<typeof artifactVersionProvenance>[1];
  const graph = {
    getArtifactProvenance: async () => ({
      artifactId: version.artifactId,
      version: version.version,
      contentHash: version.content.hash,
      codeHash: damagedRun.code.hash,
      codeId: damagedRun.id,
      exitCode: damagedRun.exitCode,
      finishedAt: damagedRun.finishedAt,
      status: damagedRun.status,
      stderrHash: damagedRun.stderr.hash,
      stdoutHash: damagedRun.stdout.hash,
    }),
  } as unknown as NonNullable<Parameters<typeof artifactVersionProvenance>[2]>;
  const damagedSnapshots = [
    { bytes: JSON.stringify({ COUNT: 4, NESTED: { A: "B" } }), name: "shape-invalid" },
    { bytes: "{not-json", name: "invalid-json" },
  ];

  for (const { bytes, name } of damagedSnapshots) {
    blobs.set(damagedEnvironment.hash, bytes);
    for (const [pathName, memoryGraphClient] of [["store", null], ["graph", graph]] as const) {
      await assert.rejects(
        artifactVersionProvenance(store, recorder, memoryGraphClient, "session-1", damagedVersion.id),
        (error: unknown) => {
          assert.ok(error instanceof Error, `${name}/${pathName}: error is an Error`);
          assert.equal(error instanceof SyntaxError, false, `${name}/${pathName}: parse failure is wrapped`);
          assert.equal(isKnownClientInputError(error), false,
            `${name}/${pathName}: catch-all classifies it as a server fault, not client input`);
          assert.equal(typeof (error as { code?: unknown }).code, "string",
            `${name}/${pathName}: carries an explicit error code`);
          return true;
        },
      );
    }
  }

  const healthyFromStore = await artifactVersionProvenance(store, recorder, null, "session-1", healthyVersion.id);
  assert.deepEqual(healthyFromStore.executionLog[0]?.processEnvironment, { ALPHA: "first", ZETA: "last" });
  const healthyFromGraph = await artifactVersionProvenance(store, recorder, graph, "session-1", healthyVersion.id);
  assert.deepEqual(healthyFromGraph.executionLog[0]?.processEnvironment, { ALPHA: "first", ZETA: "last" });
});

test("provenance HTTP route answers generic 500 for damaged snapshots and 200 for a healthy sibling", async (context) => {
  const api = await apiFixture(context);
  const created = await api.json("/api/projects", { name: "Damaged envSnapshot provenance" }, "POST");
  assert.equal(created.status, 201, await created.clone().text());
  const project = await created.json() as CreateProjectResponse;
  const sessionId = project.firstSession.id;
  await api.stop();

  const seeded = await (async () => {
    const store = new SessionStore(api.root);
    await store.load();
    try {
      const session = store.getSession(sessionId);
      assert.ok(session, "seeded Session is available");
      const cas = new CasStore(api.root);
      const codeRef = await cas.put("print('ok')\n");
      const stdoutRef = await cas.put("ok\n");
      const stderrRef = await cas.put("");
      const run = (id: string, envSnapshot: ExecutionRun["envSnapshot"]): ExecutionRun => ({
        cgroupMode: "none",
        code: codeRef,
        createdFiles: [],
        environmentRevisionId: null,
        envSnapshot,
        exitCode: 0,
        finishedAt: "2026-08-07T00:00:01.000Z",
        id,
        kernelId: `${id}-kernel`,
        kernelMode: "ephemeral",
        language: "python",
        modifiedFiles: [],
        networkPolicy: "none",
        permissionEpochId: session.permissionEpochId,
        runnerVersion: "runner-test",
        sandbox: "bubblewrap",
        sessionId,
        startedAt: "2026-08-07T00:00:00.000Z",
        status: "succeeded",
        stderr: stderrRef,
        stdout: stdoutRef,
        tool: "run_python",
        toolVersion: "1",
        turnId: "turn-1",
        workingDirectory: "/workspace/results",
      });
      const shapeRun = run("exec-shape-invalid", await cas.put(JSON.stringify({ COUNT: 4, NESTED: { A: "B" } })));
      const invalidJsonRun = run("exec-invalid-json", await cas.put("{not-json"));
      const healthyRun = run("exec-healthy", await cas.put(JSON.stringify({ ZETA: "last", ALPHA: "first" })));
      const contentRef = await cas.put("recorded provenance output\n");
      await store.appendExecutionRun(shapeRun);
      await store.appendExecutionRun(invalidJsonRun);
      await store.appendExecutionRun(healthyRun);
      const versionFor = async (logicalName: string, executionRunId: string) => (await store.createArtifactVersion({
        content: contentRef,
        executionRunIds: [executionRunId],
        kind: "dataset",
        logicalName,
        mediaType: "text/plain",
        origin: "llm_declared",
        sessionId,
      })).version.id;
      return {
        healthyRunId: healthyRun.id,
        healthyVersionId: await versionFor("healthy-sibling.txt", healthyRun.id),
        invalidJsonVersionId: await versionFor("invalid-json.txt", invalidJsonRun.id),
        shapeVersionId: await versionFor("shape-invalid.txt", shapeRun.id),
      };
    } finally {
      store.close();
    }
  })();

  await api.start();
  const events: string[] = [];
  context.mock.method(apiLog, "error", (event: string) => { events.push(event); });
  const beforeEvents = events.length;
  const provenancePath = (versionId: string) =>
    `/api/sessions/${sessionId}/artifact-versions/${versionId}/provenance`;
  const refused = async (versionId: string, label: string) => {
    const response = await api.request(provenancePath(versionId));
    assert.equal(response.status, 500, label);
    const text = await response.text();
    assert.deepEqual(JSON.parse(text), { error: "Internal server error" }, label);
    assert.equal(text.includes("Execution environment snapshot must be a JSON object with string values"), false, label);
    assert.equal(text.includes("processEnvironment"), false, label);
    assert.equal(text.includes("NESTED"), false, label);
  };
  await refused(seeded.shapeVersionId, "shape-invalid envSnapshot");
  await refused(seeded.invalidJsonVersionId, "invalid-JSON envSnapshot");
  assert.ok(events.slice(beforeEvents).includes("unclassified_request_error"),
    `damaged snapshots must be logged as unclassified server faults, saw ${JSON.stringify(events.slice(beforeEvents))}`);

  const healthyResponse = await api.request(provenancePath(seeded.healthyVersionId));
  assert.equal(healthyResponse.status, 200, await healthyResponse.clone().text());
  const provenance = await healthyResponse.json() as ArtifactVersionProvenance;
  const healthyLog = provenance.executionLog.find((entry) => entry.runId === seeded.healthyRunId);
  assert.ok(healthyLog, "healthy sibling execution log is present");
  assert.deepEqual(healthyLog.processEnvironment, { ALPHA: "first", ZETA: "last" });
  assert.deepEqual(Object.keys(healthyLog.processEnvironment ?? {}), ["ALPHA", "ZETA"]);
});

test("artifact provenance normalizes the memory-graph completed status to schema succeeded", async () => {
  const currentRun = executionRun("run-current", null);
  const store = {
    getArtifactVersion: () => version,
    getSession: (id: string) => id === version.sessionId ? { id } : undefined,
    listEnvironmentRevisions: () => [],
    listExecutionRuns: async () => [currentRun],
    listPromptManifests: async () => [],
    listReviews: async () => [],
    readMessages: async () => [],
  } as unknown as Parameters<typeof artifactVersionProvenance>[0];
  const recorder = {
    cas: {
      read: async (hash: string) => Buffer.from(hash.endsWith("code") ? "graph-code" : hash.endsWith("stdout") ? "graph-output" : ""),
    },
  } as unknown as Parameters<typeof artifactVersionProvenance>[1];
  const graphWithStatus = (status: string) => ({
    getArtifactProvenance: async () => ({
      artifactId: version.artifactId,
      version: version.version,
      contentHash: version.content.hash,
      codeHash: currentRun.code.hash,
      codeId: currentRun.id,
      exitCode: currentRun.exitCode,
      finishedAt: currentRun.finishedAt,
      // Real memory-graph sidecar value for a succeeded run
      // (services/memory-graph _normalise_subtask_status).
      status,
      stderrHash: currentRun.stderr.hash,
      stdoutHash: currentRun.stdout.hash,
    }),
  }) as unknown as NonNullable<Parameters<typeof artifactVersionProvenance>[2]>;

  const fromCompletedGraph = await artifactVersionProvenance(
    store,
    recorder,
    graphWithStatus("completed"),
    "session-1",
    version.id,
  );
  assert.equal(fromCompletedGraph.executionLog.length, 1);
  assert.equal(fromCompletedGraph.executionLog[0]?.status, "succeeded");

  // An unknown graph status falls back to the canonical stored run status.
  const fromUnknownGraph = await artifactVersionProvenance(
    store,
    recorder,
    graphWithStatus("running"),
    "session-1",
    version.id,
  );
  assert.equal(fromUnknownGraph.executionLog[0]?.status, "succeeded");
});

test("artifact provenance falls back to the legacy store when the graph is disabled or unavailable", async () => {
  const currentRun = executionRun("run-current", null);
  const store = {
    getArtifactVersion: () => version,
    getSession: (id: string) => id === version.sessionId ? { id } : undefined,
    listEnvironmentRevisions: () => [],
    listExecutionRuns: async () => [currentRun],
    listPromptManifests: async () => [],
    listReviews: async () => [],
    readMessages: async () => [],
  } as unknown as Parameters<typeof artifactVersionProvenance>[0];
  const recorder = {
    cas: {
      read: async (hash: string) => Buffer.from(hash.endsWith("code") ? "legacy-code" : hash.endsWith("stdout") ? "legacy-output" : ""),
    },
  } as unknown as Parameters<typeof artifactVersionProvenance>[1];
  const graph = {
    getArtifactProvenance: async () => ({
      codeHash: null,
      codeId: null,
      exitCode: null,
      finishedAt: null,
      status: null,
      reason: "memory_graph_unreachable",
    }),
  } as unknown as NonNullable<Parameters<typeof artifactVersionProvenance>[2]>;

  const result = await artifactVersionProvenance(store, recorder, graph, "session-1", version.id);
  assert.equal(result.code[0]?.code, "legacy-code");
  assert.equal(result.executionLog[0]?.stdout, "legacy-output");
  assert.equal(result.executionLog[0]?.status, "succeeded");
});
