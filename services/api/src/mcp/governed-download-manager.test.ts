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
import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, rm, symlink } from "node:fs/promises";
import { resolve } from "node:path";


import type { ArtifactJob, ArtifactPlan, McpInvocation, McpToolResult } from "@sciencediscovery/schema";
import { createBuiltinMcpSourceRegistry } from "@sciencediscovery/mcp-sources";

import { SessionStore } from "../store.js";
import { GovernedDownloadManager, assertSafeArtifactPath } from "@sciencediscovery/artifact-manager";
import { McpGovernanceBroker } from "@sciencediscovery/data-source";
import type { McpTransportClient } from "@sciencediscovery/data-source";
import { McpSourceCatalog } from "@sciencediscovery/data-source";

/** These flows never reach MCP; any call is a test-setup mistake, not a stub gap. */
function unusedTransport(): McpTransportClient {
  const fail = (): never => { throw new Error("MCP transport must not be used in this flow"); };
  return { catalog: fail, invoke: fail, reload: fail };
}


async function waitForCompleted(store: SessionStore, sessionId: string, jobId: string) {
  // Durable job commits can be delayed by concurrent package validation. Return
  // as soon as a terminal state is persisted; the ceiling is not a fixed sleep.
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    const job = (await store.listArtifactJobs(sessionId)).find((item) => item.id === jobId);
    if (job && ["completed", "failed"].includes(job.state)) return job;
    await new Promise((resolveWait) => setTimeout(resolveWait, 10));
  }
  throw new Error("Artifact job did not finish");
}

for (const fixture of ["pdf", "html", "empty", "non-pdf"] as const) {
test(`governed download validates ${fixture} content before publishing a completed artifact`, async (context) => {
  const dataDir = resolve(process.cwd(), ".tmp", `artifact-manager-${Date.now()}-${process.pid}`);
  await mkdir(dataDir, { recursive: true });
  context.after(() => rm(dataDir, { force: true, recursive: true }));
  const store = new SessionStore(dataDir);
  await store.load();
  const model = await store.createModel({
    apiToken: "token",
    baseUrl: "https://models.example.test/v1",
    model: "model",
    name: "Model",
    vision: false,
  });
  const project = await store.createProject("Artifacts");
  const session = await store.createSession(project.id, "Download", model.id);
  const registry = createBuiltinMcpSourceRegistry();
  const gateway = unusedTransport();
  const broker = new McpGovernanceBroker(
    dataDir,
    store,
    registry,
    new McpSourceCatalog(registry, gateway),
    gateway,
  );
  const bytes = Buffer.from(fixture === "html" ? "<html>Login required</html>" : fixture === "empty" ? ""
    : fixture === "non-pdf" ? "id,value\n1,2\n" : "%PDF-1.4\nverified artifact\n");
  const result: McpToolResult = {
    artifacts: [{
      attribution: "NCBI",
      checksum: { algorithm: "sha256", value: createHash("sha256").update(bytes).digest("hex") },
      expectedBytes: bytes.length,
      format: fixture === "non-pdf" ? "csv" : "pdf",
      id: "candidate-1",
      kind: "paper",
      license: "public-domain",
      logicalName: "record.pdf",
      mimeType: fixture === "non-pdf" ? "text/csv" : "application/pdf",
      sourceId: "pubmed",
      sourceRecordId: "12524540",
      sourceUrl: "https://eutils.ncbi.nlm.nih.gov/artifacts/record.pdf",
    }],
    attribution: "NCBI",
    license: "public-domain",
    records: [],
    retrievedAt: new Date().toISOString(),
    sourceId: "pubmed",
    toolId: "search",
    untrusted: true,
    warnings: [],
  };
  const normalizedResult = await broker.cas.put(JSON.stringify(result));
  const requestRef = await broker.cas.put("{}");
  const timestamp = new Date().toISOString();
  const invocation: McpInvocation = {
    adapterVersion: "1",
    attempts: [],
    attribution: "NCBI",
    cache: { hit: false, key: "test", scope: "session" },
    finishedAt: timestamp,
    id: "mcp-invocation-1",
    license: "public-domain",
    normalizedResult,
    projectId: project.id,
    request: requestRef,
    resultCount: 0,
    sessionId: session.id,
    sourceId: "pubmed",
    startedAt: timestamp,
    status: "succeeded",
    toolCallId: "call-1",
    toolId: "search",
    transport: "mcp",
    turnId: "turn-1",
  };
  await store.appendMcpInvocation(invocation);
  const manager = new GovernedDownloadManager(
    store,
    registry,
    broker,
    async () => new Response(bytes, {
      // A lying PDF Content-Type must not make an HTML page valid.
      headers: { "content-length": String(bytes.length), "content-type": "application/pdf" },
      status: 200,
    }),
    1024,
  );

  const creation = await manager.prepare(session.id, {
    candidateId: "candidate-1",
    destination: { path: "downloads/record.pdf", type: "workspace" },
    mcpInvocationId: invocation.id,
  });
  assert.equal(creation.plan.state, "awaiting_approval");
  assert.equal(creation.plan.candidates[0]?.sourceUrl, result.artifacts?.[0]?.sourceUrl);
  assert.ok(creation.permissionRequest);
  const terminalPromise = manager.waitForPlanTerminal(session.id, creation.plan.id);
  await store.decidePermissionRequest(creation.permissionRequest.id, "allow_once");
  const [approved] = await manager.approveByPermissionRequest(creation.permissionRequest.id);
  assert.ok(approved);
  const terminal = await terminalPromise;
  const completed = terminal.job ?? await waitForCompleted(store, session.id, approved.job.id);

  if (fixture === "html" || fixture === "empty") {
    assert.equal(terminal.status, "failed");
    assert.equal(completed.state, "failed");
    assert.equal(completed.error?.retryable, false);
    assert.match(completed.error?.message ?? "", /no PDF header/);
    await assert.rejects(readFile(resolve(store.workspacePath(session.id), "downloads/record.pdf")), { code: "ENOENT" });
    return;
  }

  assert.equal(terminal.status, "completed");
  assert.equal(completed.state, "completed");
  assert.equal(completed.progress.percent, 100);
  assert.equal(
    await readFile(resolve(store.workspacePath(session.id), "downloads/record.pdf"), "utf8"),
    bytes.toString("utf8"),
  );

  const child = await store.createSubagent(session.id, "parent-request", { description: "Child download", prompt: "Download a paper" });
  const identity = store.workspaceIdentity(session.id, `subagent:${child.id}`);
  await store.updateSubagent({ ...child, handoff: { workspaceId: identity.id, inputPaths: [],
    privateWorkspacePath: `subagents/${child.id}`, manifestPath: `subagents/${child.id}/handoff.json` } });
  const childRoot = store.agentWorkspacePath(session.id, child.id);
  await mkdir(childRoot, { recursive: true });
  const childCreation = await manager.prepare(session.id, {
    candidateId: "candidate-1", destination: { path: `subagents/${child.id}/downloads/record.pdf`, type: "workspace" },
    mcpInvocationId: invocation.id,
  });
  assert.ok(childCreation.permissionRequest);
  const childTerminal = manager.waitForPlanTerminal(session.id, childCreation.plan.id);
  await store.decidePermissionRequest(childCreation.permissionRequest.id, "allow_once");
  await manager.approveByPermissionRequest(childCreation.permissionRequest.id);
  assert.equal((await childTerminal).status, "completed");
  assert.equal(await readFile(resolve(childRoot, "downloads/record.pdf"), "utf8"), bytes.toString("utf8"));
  await assert.rejects(readFile(resolve(store.workspacePath(session.id), `subagents/${child.id}/downloads/record.pdf`)), { code: "ENOENT" });
});
}

test("governed download manager resumes concurrent downloads without corrupting shared job state", async (context) => {
  const dataDir = resolve(process.cwd(), ".tmp", `artifact-resume-concurrent-${Date.now()}-${process.pid}`);
  await mkdir(dataDir, { recursive: true });
  context.after(() => rm(dataDir, { force: true, recursive: true }));
  const store = new SessionStore(dataDir);
  await store.load();
  const model = await store.createModel({
    apiToken: "token",
    baseUrl: "https://models.example.test/v1",
    model: "model",
    name: "Model",
    vision: false,
  });
  const project = await store.createProject("Concurrent downloads");
  const session = await store.createSession(project.id, "Resume", model.id);
  const registry = createBuiltinMcpSourceRegistry();
  const gateway = unusedTransport();
  const broker = new McpGovernanceBroker(
    dataDir,
    store,
    registry,
    new McpSourceCatalog(registry, gateway),
    gateway,
  );
  const timestamp = new Date().toISOString();
  const plans: ArtifactPlan[] = [0, 1].map((index) => ({
    candidates: [{
      attribution: "NCBI",
      format: "pdf",
      id: `candidate-${index}`,
      kind: "paper",
      license: "public-domain",
      logicalName: `paper-${index}.pdf`,
      mimeType: "application/pdf",
      sourceId: "pubmed",
      sourceRecordId: `record-${index}`,
      sourceUrl: `https://eutils.ncbi.nlm.nih.gov/artifacts/paper-${index}.pdf`,
    }],
    createdAt: timestamp,
    destination: { path: `downloads/paper-${index}.pdf`, type: "workspace" },
    id: `plan-${index}`,
    mcpInvocationId: `invocation-${index}`,
    permissionAuthorizationId: `authorization-${index}`,
    permissionRequestId: `request-${index}`,
    selectedCandidateId: `candidate-${index}`,
    sessionId: session.id,
    sourceId: "pubmed",
    sourceRecordId: `record-${index}`,
    state: "approved",
    toolId: "search",
  }));
  const jobs: ArtifactJob[] = plans.map((plan, index) => ({
    attempts: 0,
    createdAt: timestamp,
    id: `job-${index}`,
    maxAttempts: 3,
    permissionAuthorizationId: `authorization-${index}`,
    planId: plan.id,
    progress: { bytesDownloaded: 0, filesCompleted: 0, filesTotal: 1 },
    projectId: project.id,
    sessionId: session.id,
    sourceId: "pubmed",
    sourceRecordId: `record-${index}`,
    state: "queued",
    updatedAt: timestamp,
  }));
  for (const plan of plans) await store.appendArtifactPlan(plan);
  for (const job of jobs) await store.appendArtifactJob(job);
  const manager = new GovernedDownloadManager(
    store,
    registry,
    broker,
    async (input) => {
      await new Promise((resolveWait) => setTimeout(resolveWait, 10));
      const bytes = Buffer.from(`%PDF-1.4\n${String(input)}\n`);
      return new Response(bytes, {
        headers: { "content-length": String(bytes.length) },
        status: 200,
      });
    },
    1024,
  );

  await manager.resumeInterrupted();
  const completed = await Promise.all(jobs.map((job) => waitForCompleted(store, session.id, job.id)));

  assert.deepEqual(completed.map((job) => job.state), ["completed", "completed"]);
  assert.deepEqual(
    (await store.listArtifactJobs(session.id)).map((job) => [job.id, job.state]),
    [["job-0", "completed"], ["job-1", "completed"]],
  );
});

test("governed download manager waits for a pending permission and returns denial as a terminal result", async (context) => {
  const dataDir = resolve(process.cwd(), ".tmp", `artifact-denied-${Date.now()}-${process.pid}`);
  await mkdir(dataDir, { recursive: true });
  context.after(() => rm(dataDir, { force: true, recursive: true }));
  const store = new SessionStore(dataDir);
  await store.load();
  const model = await store.createModel({
    apiToken: "token", baseUrl: "https://model.test/v1", model: "model", name: "Model", vision: false,
  });
  const project = await store.createProject("Denied");
  const session = await store.createSession(project.id, "Denied", model.id);
  const registry = createBuiltinMcpSourceRegistry();
  const gateway = unusedTransport();
  const broker = new McpGovernanceBroker(
    dataDir,
    store,
    registry,
    new McpSourceCatalog(registry, gateway),
    gateway,
  );
  const result: McpToolResult = {
    artifacts: [{
      attribution: "NCBI", format: "pdf", id: "candidate-denied", kind: "paper",
      license: "public-domain", logicalName: "denied.pdf", mimeType: "application/pdf",
      sourceId: "pubmed", sourceRecordId: "1",
      sourceUrl: "https://eutils.ncbi.nlm.nih.gov/artifacts/denied.pdf",
    }],
    attribution: "NCBI", license: "public-domain", records: [], retrievedAt: new Date().toISOString(),
    sourceId: "pubmed", toolId: "search", untrusted: true, warnings: [],
  };
  const timestamp = new Date().toISOString();
  await store.appendMcpInvocation({
    adapterVersion: "1", attempts: [], attribution: "NCBI",
    cache: { hit: false, key: "denied", scope: "session" }, finishedAt: timestamp,
    id: "mcp-invocation-denied", license: "public-domain",
    normalizedResult: await broker.cas.put(JSON.stringify(result)),
    projectId: project.id, request: await broker.cas.put("{}"), resultCount: 0,
    sessionId: session.id, sourceId: "pubmed", startedAt: timestamp, status: "succeeded",
    toolCallId: "call-denied", toolId: "search", transport: "mcp", turnId: "turn-denied",
  });
  const manager = new GovernedDownloadManager(store, registry, broker);
  const creation = await manager.prepare(session.id, {
    candidateId: "candidate-denied",
    destination: { path: "downloads/denied.pdf", type: "workspace" },
    mcpInvocationId: "mcp-invocation-denied",
  });
  assert.ok(creation.permissionRequest);
  const terminalPromise = manager.waitForPlanTerminal(session.id, creation.plan.id);
  await store.decidePermissionRequest(creation.permissionRequest.id, "deny");
  const terminal = await terminalPromise;
  assert.equal(terminal.status, "denied");
  assert.equal(terminal.job, undefined);
});

test("governed download manager rejects a candidate whose host is outside the source manifest", async (context) => {
  const dataDir = resolve(process.cwd(), ".tmp", `artifact-host-${Date.now()}-${process.pid}`);
  await mkdir(dataDir, { recursive: true });
  context.after(() => rm(dataDir, { force: true, recursive: true }));
  const store = new SessionStore(dataDir);
  await store.load();
  const model = await store.createModel({
    apiToken: "token", baseUrl: "https://model.test/v1", model: "model", name: "Model", vision: false,
  });
  const project = await store.createProject("Host");
  const session = await store.createSession(project.id, "Host", model.id);
  const registry = createBuiltinMcpSourceRegistry();
  const gateway = unusedTransport();
  const broker = new McpGovernanceBroker(
    dataDir,
    store,
    registry,
    new McpSourceCatalog(registry, gateway),
    gateway,
  );
  const result: McpToolResult = {
    artifacts: [{
      attribution: "NCBI", format: "txt", id: "candidate-1", kind: "dataset",
      license: "public-domain", logicalName: "record.txt", sourceId: "pubmed",
      sourceRecordId: "1", sourceUrl: "https://attacker.example/record.txt",
    }],
    attribution: "NCBI", license: "public-domain", records: [], retrievedAt: new Date().toISOString(),
    sourceId: "pubmed", toolId: "search", untrusted: true, warnings: [],
  };
  const timestamp = new Date().toISOString();
  await store.appendMcpInvocation({
    adapterVersion: "1", attempts: [], attribution: "NCBI",
    cache: { hit: false, key: "test", scope: "session" }, finishedAt: timestamp,
    id: "mcp-invocation-1", license: "public-domain",
    normalizedResult: await broker.cas.put(JSON.stringify(result)),
    projectId: project.id, request: await broker.cas.put("{}"), resultCount: 0,
    sessionId: session.id, sourceId: "pubmed", startedAt: timestamp, status: "succeeded",
    toolCallId: "call-1", toolId: "search", transport: "mcp", turnId: "turn-1",
  });
  const manager = new GovernedDownloadManager(store, registry, broker);
  await assert.rejects(
    manager.prepare(session.id, {
      candidateId: "candidate-1",
      destination: { path: "record.txt", type: "workspace" },
      mcpInvocationId: "mcp-invocation-1",
    }),
    /not allowlisted/,
  );
});

test("artifact paths reject traversal and an existing symlink parent", async (context) => {
  const root = resolve(process.cwd(), ".tmp", `artifact-path-${Date.now()}-${process.pid}`);
  const outside = resolve(process.cwd(), ".tmp", `artifact-outside-${Date.now()}-${process.pid}`);
  await mkdir(root, { recursive: true });
  await mkdir(outside, { recursive: true });
  await symlink(outside, resolve(root, "linked"));
  context.after(() => Promise.all([
    rm(root, { force: true, recursive: true }),
    rm(outside, { force: true, recursive: true }),
  ]));

  await assert.rejects(assertSafeArtifactPath(root, resolve(root, "linked", "file.txt")), /symbolic link/);
  await assert.rejects(assertSafeArtifactPath(root, resolve(root, "..", "outside.txt")), /escapes/);
});

test("governed download of a chunked response reports no total and never claims 100% early", async (context) => {
  const dataDir = resolve(process.cwd(), ".tmp", `artifact-chunked-${Date.now()}-${process.pid}`);
  await mkdir(dataDir, { recursive: true });
  context.after(() => rm(dataDir, { force: true, recursive: true }));
  const store = new SessionStore(dataDir);
  await store.load();
  const model = await store.createModel({
    apiToken: "token",
    baseUrl: "https://models.example.test/v1",
    model: "model",
    name: "Model",
    vision: false,
  });
  const project = await store.createProject("Chunked download");
  const session = await store.createSession(project.id, "Chunked", model.id);
  const registry = createBuiltinMcpSourceRegistry();
  const gateway = unusedTransport();
  const broker = new McpGovernanceBroker(
    dataDir,
    store,
    registry,
    new McpSourceCatalog(registry, gateway),
    gateway,
  );
  const timestamp = new Date().toISOString();
  const plan: ArtifactPlan = {
    candidates: [{
      attribution: "NCBI",
      format: "csv",
      id: "candidate-chunked",
      kind: "dataset",
      license: "public-domain",
      logicalName: "records.csv",
      mimeType: "text/csv",
      sourceId: "pubmed",
      sourceRecordId: "record-chunked",
      sourceUrl: "https://eutils.ncbi.nlm.nih.gov/artifacts/records.csv",
    }],
    createdAt: timestamp,
    destination: { path: "downloads/records.csv", type: "workspace" },
    id: "plan-chunked",
    mcpInvocationId: "invocation-chunked",
    permissionAuthorizationId: "authorization-chunked",
    permissionRequestId: "request-chunked",
    selectedCandidateId: "candidate-chunked",
    sessionId: session.id,
    sourceId: "pubmed",
    sourceRecordId: "record-chunked",
    state: "approved",
    toolId: "search",
  };
  const job: ArtifactJob = {
    attempts: 0,
    createdAt: timestamp,
    id: "job-chunked",
    maxAttempts: 3,
    permissionAuthorizationId: "authorization-chunked",
    planId: plan.id,
    progress: { bytesDownloaded: 0, filesCompleted: 0, filesTotal: 1 },
    projectId: project.id,
    sessionId: session.id,
    sourceId: "pubmed",
    sourceRecordId: "record-chunked",
    state: "queued",
    updatedAt: timestamp,
  };
  await store.appendArtifactPlan(plan);
  await store.appendArtifactJob(job);

  const chunk = Buffer.alloc(1024 * 1024, 0x61);
  const manager = new GovernedDownloadManager(
    store,
    registry,
    broker,
    async () => new Response(new ReadableStream<Uint8Array>({
      async start(controller) {
        controller.enqueue(new Uint8Array(chunk));
        await new Promise((wait) => setTimeout(wait, 600));
        controller.enqueue(new Uint8Array(chunk));
        controller.close();
      },
    }), { headers: { "content-type": "text/csv" }, status: 200 }),
    10 * 1024 * 1024,
  );
  await manager.resumeInterrupted();

  // The body is chunked: no content-length, no expectedBytes, no checksum. While
  // the second chunk is still in flight there is no total, so no percentage.
  let running: ArtifactJob | undefined;
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    running = (await store.listArtifactJobs(session.id)).find((item) => item.id === job.id);
    if (running && running.state === "running" && running.progress.bytesDownloaded >= chunk.length) break;
    await new Promise((wait) => setTimeout(wait, 10));
  }
  assert.ok(running);
  assert.equal(running.state, "running");
  assert.equal(running.progress.totalBytes, undefined);
  assert.equal("percent" in running.progress, false);

  const completed = await waitForCompleted(store, session.id, job.id);
  assert.equal(completed.state, "completed");
  assert.equal(completed.progress.bytesDownloaded, 2 * chunk.length);
  assert.equal(completed.progress.totalBytes, undefined);
});

test("governed download refuses a card-requiring download for a run that may not wait, and still downloads one the session authorizes (#3168)", async (context) => {
  // denyHumanInput changes exactly one outcome: a download that would have
  // raised a permission card is refused up front, leaving no plan and no
  // pending request. A download the session authorizes without a person —
  // always_allow, or a matching grant the user already made — is untouched.
  const dataDir = resolve(process.cwd(), ".tmp", `artifact-deny-human-${Date.now()}-${process.pid}`);
  await mkdir(dataDir, { recursive: true });
  context.after(() => rm(dataDir, { force: true, recursive: true }));
  const store = new SessionStore(dataDir);
  await store.load();
  const model = await store.createModel({
    apiToken: "token", baseUrl: "https://models.example.test/v1", model: "model", name: "Model", vision: false,
  });
  const project = await store.createProject("Artifacts");
  const registry = createBuiltinMcpSourceRegistry();
  const gateway = unusedTransport();
  const broker = new McpGovernanceBroker(dataDir, store, registry, new McpSourceCatalog(registry, gateway), gateway);
  const bytes = Buffer.from("%PDF-1.4\nverified artifact\n");
  const result: McpToolResult = {
    artifacts: [{
      attribution: "NCBI",
      checksum: { algorithm: "sha256", value: createHash("sha256").update(bytes).digest("hex") },
      expectedBytes: bytes.length, format: "pdf", id: "candidate-1", kind: "paper", license: "public-domain",
      logicalName: "record.pdf", mimeType: "application/pdf", sourceId: "pubmed", sourceRecordId: "12524540",
      sourceUrl: "https://eutils.ncbi.nlm.nih.gov/artifacts/record.pdf",
    }],
    attribution: "NCBI", license: "public-domain", records: [], retrievedAt: new Date().toISOString(),
    sourceId: "pubmed", toolId: "search", untrusted: true, warnings: [],
  };
  const normalizedResult = await broker.cas.put(JSON.stringify(result));
  const requestRef = await broker.cas.put("{}");
  const timestamp = new Date().toISOString();
  const managerFor = async (approvalMode: "ask_for_dangerous" | "always_allow") => {
    const session = await store.createSession(project.id, `Download ${approvalMode}`, model.id, { approvalMode });    const invocation: McpInvocation = {
      adapterVersion: "1", attempts: [], attribution: "NCBI", cache: { hit: false, key: "test", scope: "session" },
      finishedAt: timestamp, id: `mcp-invocation-${approvalMode}`, license: "public-domain", normalizedResult,
      projectId: project.id, request: requestRef, resultCount: 0, sessionId: session.id, sourceId: "pubmed",
      startedAt: timestamp, status: "succeeded", toolCallId: "call-1", toolId: "search", transport: "mcp", turnId: "turn-1",
    };
    await store.appendMcpInvocation(invocation);
    const manager = new GovernedDownloadManager(store, registry, broker,
      async () => new Response(bytes, { headers: { "content-length": String(bytes.length), "content-type": "application/pdf" }, status: 200 }),
      1024);
    return { invocation, manager, session };
  };

  // 1. ask_for_dangerous: the download would raise a card, so a run that may
  //    not wait on a person is refused with nothing persisted.
  const asking = await managerFor("ask_for_dangerous");
  const refused = await asking.manager.prepare(asking.session.id, {
    candidateId: "candidate-1", destination: { path: "downloads/record.pdf", type: "workspace" },
    mcpInvocationId: asking.invocation.id,
  }, { denyHumanInput: true });
  assert.equal(refused.refusedByHumanInput, true);
  assert.equal(refused.permissionRequest, undefined, "no card request is produced");
  assert.equal(refused.job, undefined, "no download job is created");
  assert.deepEqual(await store.listArtifactPlans(asking.session.id), [], "no plan is appended for a refused download");
  assert.deepEqual(store.listPermissionRequests(asking.session.id), [], "no pending permission request is left behind");

  // The same session without the limit still asks, which is what makes the
  // refusal above the limit's doing and not a broken permission path.
  const asked = await asking.manager.prepare(asking.session.id, {
    candidateId: "candidate-1", destination: { path: "downloads/record.pdf", type: "workspace" },
    mcpInvocationId: asking.invocation.id,
  });
  assert.ok(asked.permissionRequest, "without denyHumanInput the card-requiring download asks");

  // 2. always_allow: nothing would need a person, so the limit changes nothing
  //    and the download is approved and started as usual.
  const blanket = await managerFor("always_allow");
  const approved = await blanket.manager.prepare(blanket.session.id, {
    candidateId: "candidate-1", destination: { path: "downloads/record.pdf", type: "workspace" },
    mcpInvocationId: blanket.invocation.id,
  }, { denyHumanInput: true });
  assert.equal(approved.refusedByHumanInput, undefined, "an always_allow download is not refused");
  assert.equal(approved.plan.state, "approved");
  assert.equal(approved.permissionRequest, undefined);
  assert.ok(approved.job, "the authorized download starts");

  // 3. A matching grant the user already made answers without a card too:
  //    the earlier question, allowed for matching requests, covers a later
  //    download from the same source, limit or no limit.
  await store.decidePermissionRequest(asked.permissionRequest.id, "allow_matching");
  const granted = await asking.manager.prepare(asking.session.id, {
    candidateId: "candidate-1", destination: { path: "downloads/record-granted.pdf", type: "workspace" },
    mcpInvocationId: asking.invocation.id,
  }, { denyHumanInput: true });
  assert.equal(granted.refusedByHumanInput, undefined, "a standing grant answers the download without a card");
  assert.equal(granted.plan.state, "approved");
  assert.ok(granted.job, "the granted download starts");

  // 4. The decision is asked once. Under always_allow the authorization is
  //    recorded by that single answer; a second question would duplicate it.
  const authorizations = (await store.listPermissionAuthorizations(blanket.session.id));
  assert.equal(authorizations.length, 1, "always_allow records exactly one authorization for the download");
  assert.equal(authorizations[0]?.id, approved.plan.permissionAuthorizationId, "the plan is approved by that record");

  // 5. A plan an earlier run left waiting on a card must not be handed back as
  //    a pending question to a run that may not wait: it is refused, and the
  //    stored plan and its request stay untouched for a run that may wait.
  const askingAgain = await managerFor("ask_for_dangerous");
  const left = await askingAgain.manager.prepare(askingAgain.session.id, {
    candidateId: "candidate-1", destination: { path: "downloads/left.pdf", type: "workspace" },
    mcpInvocationId: askingAgain.invocation.id,
  });
  assert.ok(left.permissionRequest);
  const reused = await askingAgain.manager.prepare(askingAgain.session.id, {
    candidateId: "candidate-1", destination: { path: "downloads/left.pdf", type: "workspace" },
    mcpInvocationId: askingAgain.invocation.id,
  }, { denyHumanInput: true });
  assert.equal(reused.refusedByHumanInput, true, "a plan still waiting on a person is refused");
  assert.equal(reused.permissionRequest, undefined, "the pending card is not handed to the run");
  assert.equal(reused.plan.id, left.plan.id, "the stored plan is returned untouched");
  assert.equal(store.getPermissionRequest(left.permissionRequest.id)?.state, "pending", "the earlier question is still open for a run that may wait");

  // The downloads approved above run in the background. Let them reach a terminal
  // state before the test ends, so the cleanup hook does not race a writer.
  await waitForCompleted(store, blanket.session.id, approved.job!.id);
  await waitForCompleted(store, asking.session.id, granted.job!.id);
});

test("governed download consumes a one-use grant exactly once for a run that may not wait (#3168)", async (context) => {
  // A one-use grant is spent by the answer that uses it. With denyHumanInput
  // the permission is asked once, so the grant pays for the download and no
  // second question finds it gone and raises the card the run may not wait for.
  const dataDir = resolve(process.cwd(), ".tmp", `artifact-one-use-${Date.now()}-${process.pid}`);
  await mkdir(dataDir, { recursive: true });
  context.after(() => rm(dataDir, { force: true, recursive: true }));
  const store = new SessionStore(dataDir);
  await store.load();
  const model = await store.createModel({
    apiToken: "token", baseUrl: "https://models.example.test/v1", model: "model", name: "Model", vision: false,
  });
  const project = await store.createProject("Artifacts");
  const session = await store.createSession(project.id, "One use", model.id, { approvalMode: "ask_for_dangerous" });
  const registry = createBuiltinMcpSourceRegistry();
  const gateway = unusedTransport();
  const broker = new McpGovernanceBroker(dataDir, store, registry, new McpSourceCatalog(registry, gateway), gateway);
  const bytes = Buffer.from("%PDF-1.4\nverified artifact\n");
  const result: McpToolResult = {
    artifacts: [{
      attribution: "NCBI",
      checksum: { algorithm: "sha256", value: createHash("sha256").update(bytes).digest("hex") },
      expectedBytes: bytes.length, format: "pdf", id: "candidate-1", kind: "paper", license: "public-domain",
      logicalName: "record.pdf", mimeType: "application/pdf", sourceId: "pubmed", sourceRecordId: "12524540",
      sourceUrl: "https://eutils.ncbi.nlm.nih.gov/artifacts/record.pdf",
    }],
    attribution: "NCBI", license: "public-domain", records: [], retrievedAt: new Date().toISOString(),
    sourceId: "pubmed", toolId: "search", untrusted: true, warnings: [],
  };
  const timestamp = new Date().toISOString();
  await store.appendMcpInvocation({
    adapterVersion: "1", attempts: [], attribution: "NCBI", cache: { hit: false, key: "one-use", scope: "session" },
    finishedAt: timestamp, id: "mcp-invocation-one-use", license: "public-domain",
    normalizedResult: await broker.cas.put(JSON.stringify(result)),
    projectId: project.id, request: await broker.cas.put("{}"), resultCount: 0, sessionId: session.id,
    sourceId: "pubmed", startedAt: timestamp, status: "succeeded", toolCallId: "call-1", toolId: "search",
    transport: "mcp", turnId: "turn-1",
  });
  const manager = new GovernedDownloadManager(store, registry, broker,
    async () => new Response(bytes, { headers: { "content-length": String(bytes.length), "content-type": "application/pdf" }, status: 200 }),
    1024);

  // A one-use grant for this source's downloads, planted directly because the
  // store has no API that mints one today; the request path still honours a
  // grant an older catalog carries, which is the path under test.
  const grantId = randomUUID();
  (store as unknown as { catalog: { permissionGrants: Array<Record<string, unknown>> } })
    .catalog.permissionGrants.push({
      action: "artifact_download",
      createdAt: new Date().toISOString(),
      id: grantId,
      resource: "artifact:pubmed",
      scope: "once",
      sessionId: session.id,
      state: "active",
      usesRemaining: 1,
    });
  assert.equal(store.listPermissionGrants().some((grant) => grant.id === grantId), true);

  const spent = await manager.prepare(session.id, {
    candidateId: "candidate-1", destination: { path: "downloads/once.pdf", type: "workspace" },
    mcpInvocationId: "mcp-invocation-one-use",
  }, { denyHumanInput: true });
  assert.equal(spent.refusedByHumanInput, undefined, "the one-use grant answers without a card");
  assert.equal(spent.plan.state, "approved");
  assert.ok(spent.job, "the granted download starts");
  assert.equal(spent.permissionRequest, undefined, "no card was raised");
  assert.equal(store.listPermissionGrants().some((grant) => grant.id === grantId), false,
    "the grant is consumed by the one answer");
  const authorizations = await store.listPermissionAuthorizations(session.id);
  assert.equal(authorizations.length, 1, "exactly one authorization is recorded, not one per question");
  assert.equal(authorizations[0]?.permissionGrantId, grantId, "the record names the grant that paid");
  assert.deepEqual(store.listPermissionRequests(session.id), [], "no pending request is left behind");

  // With the grant spent, the same session now needs a card, so the limit
  // refuses the next download instead of raising it.
  const next = await manager.prepare(session.id, {
    candidateId: "candidate-1", destination: { path: "downloads/twice.pdf", type: "workspace" },
    mcpInvocationId: "mcp-invocation-one-use",
  }, { denyHumanInput: true });
  assert.equal(next.refusedByHumanInput, true, "with the grant spent a card would be needed, so it is refused");
  assert.deepEqual(store.listPermissionRequests(session.id), [], "still no pending request");

  // The one download this test started runs in the background; wait for it so the
  // cleanup hook does not race the writer (ENOTEMPTY on a slow host).
  await waitForCompleted(store, session.id, spent.job!.id);
});
