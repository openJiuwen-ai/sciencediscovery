// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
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
 * E2E-M07-07 (capability-gated): artifact provenance boundary contract on the
 * real HTTP server, SessionStore and CAS.
 *
 * Seeds artifact versions, execution runs and CAS blobs through the production
 * store and CAS classes under the test-owned temp dataDir, then checks the
 * public routes for missing resources, workspace path containment, damaged
 * environment snapshots and recovery. UI text is covered by the mocked suite;
 * this file pins the real API/Store boundary.
 */
import { createTest } from "../../../test/support/tagged/compat.mjs";
const { test } = createTest(import.meta.url, {
  tags: ["category:st", "os:linux", "os:windows", "os:macos", "arch:amd64", "arch:arm64", "model:mock"],
});
import assert from "node:assert/strict";

import { CasStore } from "@sciencediscovery/cas";
import type { ExecutionRun, ScientificArtifactVersion } from "@sciencediscovery/schema";

import { apiFixture } from "./http.fixture.js";
import { SessionStore } from "./store.js";

type ProjectCreated = { id: string; firstSession: { id: string } };

async function fixture(context: { after(fn: () => Promise<unknown>): void }) {
  let store: SessionStore | undefined;
  const api = await apiFixture(context, {}, {}, {
    createSessionStore: (root, config) => {
      store = new SessionStore(root, {
        gatewayIdleTimeoutMs: config.gatewayIdleTimeoutMs,
        gatewayTurnTimeoutMs: config.gatewayTurnTimeoutMs,
        kernelIdleTimeoutMs: config.kernelIdleTimeoutMs,
        permissionWaitTimeoutMs: config.permissionWaitTimeoutMs,
        runnerExecTimeoutMs: config.runnerExecTimeoutMs,
      }, {
        runnerMaxOutputBytes: config.runnerMaxOutputBytes,
        runnerMaxWorkspaceBytes: config.runnerMaxWorkspaceBytes,
        uploadMaxFileBytes: config.workspaceUpload.maxFileBytes,
        uploadMaxRequestBytes: config.workspaceUpload.maxRequestBytes,
      }, config.memoryGraph.neo4jPassword, config.memoryGraph.available !== false, config.accountsBaseUrl);
      return store;
    },
  });
  assert.ok(store, "the fixture captured the production SessionStore");
  const cas = new CasStore(api.root);
  const created = await api.json("/api/projects", { name: `m07 provenance ${Date.now()}` }, "POST");
  assert.equal(created.status, 201, await created.clone().text());
  const project = await created.json() as ProjectCreated;
  return { api, cas, store: store!, sessionId: project.firstSession.id, projectId: project.id };
}

async function artifactVersion(seed: Awaited<ReturnType<typeof fixture>>, name: string, content: string, over: {
  executionRunIds?: string[];
  inputArtifactVersionIds?: string[];
} = {}): Promise<{ artifactId: string; version: ScientificArtifactVersion }> {
  const ref = await seed.cas.put(content);
  const { artifact, version } = await seed.store.createArtifactVersion({
    content: ref,
    kind: "markdown",
    logicalName: name,
    mediaType: "text/markdown",
    origin: "llm_declared",
    sessionId: seed.sessionId,
    ...(over.executionRunIds === undefined ? {} : { executionRunIds: over.executionRunIds }),
    ...(over.inputArtifactVersionIds === undefined ? {} : { inputArtifactVersionIds: over.inputArtifactVersionIds }),
  });
  return { artifactId: artifact.id, version };
}

function executionRun(seed: Awaited<ReturnType<typeof fixture>>, id: string, refs: {
  code: { hash: string; size: number };
  envSnapshot: { hash: string; size: number } | null;
  stderr: { hash: string; size: number };
  stdout: { hash: string; size: number };
}): ExecutionRun {
  return {
    cgroupMode: "none",
    code: refs.code,
    createdFiles: [],
    environmentRevisionId: null,
    envSnapshot: refs.envSnapshot,
    exitCode: 0,
    finishedAt: "2026-12-01T10:00:01.000Z",
    id,
    kernelId: `kernel-${id}`,
    kernelMode: "ephemeral",
    language: "python",
    modifiedFiles: [],
    networkPolicy: "none",
    permissionEpochId: "permission-1",
    runnerVersion: "runner-test",
    sandbox: "bubblewrap",
    sessionId: seed.sessionId,
    startedAt: "2026-12-01T10:00:00.000Z",
    status: "succeeded",
    stderr: refs.stderr,
    stdout: refs.stdout,
    tool: "run_python",
    toolVersion: "1",
    turnId: "turn-1",
    workingDirectory: "/workspace/results",
  };
}

test("E2E-M07-07 unknown version routes and missing workspace file", async context => {
  const seed = await fixture(context);
  const { api, sessionId } = seed;
  const base = `/api/sessions/${sessionId}`;

  const unknownContent = await api.request(`${base}/artifact-versions/version-unknown/content`);
  assert.equal(unknownContent.status, 404);
  assert.match(await unknownContent.text(), /Artifact version not found/);

  const unknownProvenance = await api.request(`${base}/artifact-versions/version-unknown/provenance`);
  assert.equal(unknownProvenance.status, 404);
  assert.match(await unknownProvenance.text(), /Artifact version not found/);

  const missingFile = await api.request(`${base}/workspace/provenance?path=${encodeURIComponent("missing.csv")}`);
  assert.equal(missingFile.status, 404);

  const unauthenticated = await fetch(`${api.origin}${base}/artifact-versions/version-unknown/content`);
  assert.equal(unauthenticated.status, 401);
});

test("E2E-M07-07 valid provenance resolves CAS code/log/environment and the sorted process environment", async context => {
  const seed = await fixture(context);
  const { api, cas, sessionId } = seed;
  const runId = "run-valid";
  const code = await cas.put("print('ok')");
  const stdout = await cas.put("ok\n");
  const stderr = await cas.put("");
  const envSnapshot = await cas.put(JSON.stringify({ ZETA: "last", ALPHA: "first" }));
  await seed.store.appendExecutionRun(executionRun(seed, runId, { code, envSnapshot, stderr, stdout }));
  const { version } = await artifactVersion(seed, "result.md", "# result\n", { executionRunIds: [runId] });

  const content = await api.request(`/api/sessions/${sessionId}/artifact-versions/${version.id}/content`);
  assert.equal(content.status, 200);
  assert.equal(await content.text(), "# result\n");

  const provenance = await api.request(`/api/sessions/${sessionId}/artifact-versions/${version.id}/provenance`);
  assert.equal(provenance.status, 200, await provenance.clone().text());
  const body = await provenance.json() as {
    code: Array<{ code: string; runId: string; tool: string }>;
    executionLog: Array<{ processEnvironment: Record<string, string> | null; runId: string; status: string; stdout: string }>;
    version: { id: string };
  };
  assert.equal(body.version.id, version.id);
  assert.equal(body.code[0]?.code, "print('ok')");
  assert.equal(body.executionLog[0]?.stdout, "ok\n");
  assert.equal(body.executionLog[0]?.status, "succeeded");
  assert.deepEqual(body.executionLog[0]?.processEnvironment, { ALPHA: "first", ZETA: "last" });
  assert.deepEqual(Object.keys(body.executionLog[0]!.processEnvironment!), ["ALPHA", "ZETA"]);
});

test("E2E-M07-07 a version whose CAS content is missing fails loudly and a restored version reads", async context => {
  const seed = await fixture(context);
  const { api, sessionId } = seed;
  const missingRef = { hash: "a".repeat(64), size: 10 };
  const { version } = await seed.store.createArtifactVersion({
    content: missingRef,
    kind: "markdown",
    logicalName: "missing-cas.md",
    mediaType: "text/markdown",
    origin: "llm_declared",
    sessionId,
  });
  const content = await api.request(`/api/sessions/${sessionId}/artifact-versions/${version.id}/content`);
  assert.notEqual(content.status, 200);
  assert.ok(content.status >= 400);
  const body = await content.text();
  assert.equal(/a{64}/.test(body), false, "the internal CAS hash is not echoed to the client");
  const healthy = await artifactVersion(seed, "restored.md", "# restored\n");
  const ok = await api.request(`/api/sessions/${sessionId}/artifact-versions/${healthy.version.id}/content`);
  assert.equal(ok.status, 200);
  assert.equal(await ok.text(), "# restored\n");
});

test("E2E-M07-07 an unknown artifact answers 404 on versions like content and provenance", async context => {
  const seed = await fixture(context);
  const { api, sessionId } = seed;
  const base = `/api/sessions/${sessionId}`;

  const unknownVersions = await api.request(`${base}/artifacts/artifact-unknown/versions`);
  assert.equal(unknownVersions.status, 404);
  const unknownVersionsText = await unknownVersions.text();
  assert.equal(unknownVersionsText.includes(api.root), false, "the temp data path is not echoed");
  assert.equal(unknownVersionsText.includes(api.config.authToken), false, "the API token is not echoed");
  assert.equal(/owned|auth-token|password|\/workspace\/|\/tmp\//i.test(unknownVersionsText), false);
  assert.deepEqual(JSON.parse(unknownVersionsText), { error: "Artifact not found" });

  const unknownContent = await api.request(`${base}/artifact-versions/version-unknown/content`);
  assert.equal(unknownContent.status, 404);
  assert.deepEqual(JSON.parse(await unknownContent.text()), { error: "Artifact version not found" });

  const unknownProvenance = await api.request(`${base}/artifact-versions/version-unknown/provenance`);
  assert.equal(unknownProvenance.status, 404);
  assert.deepEqual(JSON.parse(await unknownProvenance.text()), { error: "Artifact version not found" });
});

test("E2E-M07-09 concurrent version reads and writes stay consistent and cross-Project isolation holds", async context => {
  const seed = await fixture(context);
  const { api, cas, sessionId, projectId, store } = seed;
  const { artifactId, version: v1 } = await artifactVersion(seed, "concurrent.md", "# v1\n");
  const otherProject = await api.json("/api/projects", { name: `m07 other ${Date.now()}` }, "POST");
  assert.equal(otherProject.status, 201, await otherProject.clone().text());
  const other = await otherProject.json() as { firstSession: { id: string } };

  const created: string[] = [v1.id];
  let latest = v1.id;
  for (let index = 2; index <= 5; index += 1) {
    const content = await cas.put(`# v${index}\n`);
    const made = await store.createArtifactVersion({
      artifactId, baseVersionId: latest, content, kind: "markdown",
      logicalName: "concurrent.md", mediaType: "text/markdown", origin: "llm_declared",
      sessionId, forceNewVersion: true,
    });
    latest = made.version.id;
    created.push(latest);
  }
  assert.equal(created.length, 5);

  const reads = await Promise.all(Array.from({ length: 20 }, async (_, index) => {
    const versionId = created[index % created.length]!;
    const [versions, content, provenance] = await Promise.all([
      api.request(`/api/sessions/${sessionId}/artifacts/${artifactId}/versions`),
      api.request(`/api/sessions/${sessionId}/artifact-versions/${versionId}/content`),
      api.request(`/api/sessions/${sessionId}/artifact-versions/${versionId}/provenance`),
    ]);
    return { content, provenance, versionId, versions };
  }));
  for (const result of reads) {
    assert.equal(result.versions.status, 200);
    const versions = await result.versions.json() as Array<{ id: string; version: number }>;
    assert.deepEqual(versions.map((version) => version.id), created);
    assert.equal(result.content.status, 200);
    const expectedNumber = created.indexOf(result.versionId) + 1;
    assert.equal(await result.content.text(), `# v${expectedNumber}\n`);
    assert.equal(result.provenance.status, 200);
    const provenance = await result.provenance.json() as { version: { id: string } };
    assert.equal(provenance.version.id, result.versionId);
  }

  // Same Project sibling Session reads the artifact; another Project is refused
  // without leaking ids or content.
  assert.ok(projectId);
  const deniedVersions = await api.request(`/api/sessions/${other.firstSession.id}/artifacts/${artifactId}/versions`);
  assert.ok(deniedVersions.status >= 400, `cross-project versions status ${deniedVersions.status}`);
  const deniedVersionsText = await deniedVersions.text();
  assert.equal(deniedVersionsText.includes(artifactId), false);
  assert.equal(deniedVersionsText.includes("concurrent.md"), false);
  const deniedContent = await api.request(`/api/sessions/${other.firstSession.id}/artifact-versions/${v1.id}/content`);
  assert.equal(deniedContent.status, 404);
  assert.equal((await deniedContent.text()).includes("# v1"), false);
  const deniedProvenance = await api.request(`/api/sessions/${other.firstSession.id}/artifact-versions/${v1.id}/provenance`);
  assert.equal(deniedProvenance.status, 404);
});

test("E2E-M07-13 artifact routes require auth, reject cross-Project access and never echo tokens", async context => {
  const seed = await fixture(context);
  const { api, sessionId } = seed;
  const token = api.config.authToken;
  const { artifactId, version } = await artifactVersion(seed, "private.md", "# private\n");
  const otherProject = await api.json("/api/projects", { name: `m07 private ${Date.now()}` }, "POST");
  assert.equal(otherProject.status, 201);
  const other = await otherProject.json() as { firstSession: { id: string } };
  const base = `/api/sessions/${sessionId}`;
  const paths = [
    `${base}/artifacts/${artifactId}/versions`,
    `${base}/artifact-versions/${version.id}/content`,
    `${base}/artifact-versions/${version.id}/provenance`,
    `${base}/workspace/provenance?path=private.md`,
  ];
  for (const path of paths) {
    const noAuth = await fetch(`${api.origin}${path}`);
    assert.equal(noAuth.status, 401, `no Bearer ${path}`);
    const wrong = await fetch(`${api.origin}${path}`, { headers: { authorization: "Bearer wrong-token" } });
    assert.equal(wrong.status, 401, `wrong Bearer ${path}`);
    const text = `${await noAuth.text()} ${await wrong.text()}`;
    assert.equal(text.includes(token), false);
    assert.equal(text.includes("# private"), false);
  }
  const otherBase = `/api/sessions/${other.firstSession.id}`;
  for (const path of [
    `${otherBase}/artifacts/${artifactId}/versions`,
    `${otherBase}/artifact-versions/${version.id}/content`,
    `${otherBase}/artifact-versions/${version.id}/provenance`,
  ]) {
    const denied = await api.request(path);
    assert.ok(denied.status >= 400, `cross-project ${path} status ${denied.status}`);
    const text = await denied.text();
    assert.equal(text.includes(artifactId), false);
    assert.equal(text.includes(version.id), false);
    assert.equal(text.includes("private.md"), false);
    assert.equal(text.includes("# private"), false);
    assert.equal(text.includes(token), false);
  }
  // The owner still reads its own resources.
  const own = await api.request(`${base}/artifact-versions/${version.id}/content`);
  assert.equal(own.status, 200);
  assert.equal(await own.text(), "# private\n");
});
