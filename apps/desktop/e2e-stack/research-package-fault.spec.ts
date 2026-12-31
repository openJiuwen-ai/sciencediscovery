// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// SPDX-License-Identifier: Apache-2.0

/**
 * M08 PKG-FAULT-03, R layer: fail an import during snapshot restoration and
 * prove the target Project stays usable before a retry creates exactly one
 * complete read-only snapshot.
 *
 * Only the model provider is deterministic. The API, Hyperbot executor,
 * persistence, package restore and filesystem are the real Linux stack.
 */
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

import { expect, type Page, type TestInfo } from "@playwright/test";

import { apiBaseUrl, authorizationHeader } from "../../../test/e2e-auth.ts";
import { cleanupJourney, createProjectAndSession, waitForRunTerminal } from "../../../test/helpers/journeys.ts";
import { scriptedModel } from "../../../test/helpers/scripted-model.ts";
import { skipReal } from "../e2e-real/support.js";
import { openProjectSession, sendUserMessage, test } from "./benchmark-support.ts";

test.use({ locale: "zh-CN" });

const ACKNOWLEDGED_FAULT = "M08-FAULT-03-BLOCKER";
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

function sha256Bytes(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function listDirectory(path: string): Array<{ name: string; directory: boolean }> {
  if (!existsSync(path) || !statSync(path).isDirectory()) return [];
  return readdirSync(path, { withFileTypes: true }).map(entry => ({
    name: entry.name,
    directory: entry.isDirectory(),
  }));
}

function projectIds(projects: any): string[] {
  const rows = Array.isArray(projects) ? projects : Array.isArray(projects?.projects) ? projects.projects : [];
  return rows.map((row: any) => String(row.id)).sort();
}

function uploadDirectories(dataDir: string): string[] {
  return listDirectory(join(dataDir, "research-package-uploads"))
    .filter(entry => entry.directory)
    .map(entry => entry.name);
}

function projectPackageDirectories(dataDir: string, projectId: string): string[] {
  return listDirectory(join(dataDir, "projects", projectId, "research-packages"))
    .filter(entry => entry.directory)
    .map(entry => entry.name);
}

function packageOperationDirectories(dataDir: string, projectId: string, checksum?: string): string[] {
  const base = join(dataDir, "projects", projectId, "research-packages");
  const checksums = checksum
    ? [checksum]
    : listDirectory(base).filter(entry => entry.directory).map(entry => entry.name);
  return checksums.flatMap(name => listDirectory(join(base, name))
    .filter(entry => entry.directory)
    .map(entry => `${name}/${entry.name}`)).sort();
}

function projectSessionDirectories(dataDir: string, projectId: string): string[] {
  return listDirectory(join(dataDir, "projects", projectId, "sessions"))
    .filter(entry => entry.directory)
    .map(entry => entry.name);
}

function sessionWorkspaceDirectory(dataDir: string, projectId: string, sessionId: string): string {
  return join(dataDir, "projects", projectId, "sessions", sessionId, "workspace");
}

interface FileListingEntry {
  path: string;
  size: number;
  sha256?: string;
}

function workspaceListing(workspaceDir: string): FileListingEntry[] {
  if (!existsSync(workspaceDir)) return [];
  const rows: FileListingEntry[] = [];
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else if (entry.isFile()) {
        const bytes = readFileSync(full);
        rows.push({
          path: full.slice(workspaceDir.length + 1).replaceAll("\\", "/"),
          size: bytes.byteLength,
          sha256: sha256Bytes(bytes),
        });
      }
    }
  };
  walk(workspaceDir);
  return rows.sort((left, right) => left.path.localeCompare(right.path));
}

function readJsonIfExists<T>(path: string): T | undefined {
  if (!existsSync(path)) return undefined;
  try {
    return JSON.parse(readFileSync(path, "utf8")) as T;
  } catch {
    return undefined;
  }
}

async function readJson<T>(page: Page, path: string): Promise<T> {
  const response = await page.request.get(`${apiBaseUrl()}${path}`, { headers: authorizationHeader() });
  if (!response.ok()) throw new Error(`GET ${path} -> ${response.status()}: ${(await response.text()).slice(0, 300)}`);
  return await response.json() as T;
}

interface StackEvidence {
  health: Record<string, any>;
  connection: Record<string, any>;
}

/** Read the live execution contract and refuse to count a non-Hyperbot stack as R. */
async function requireHyperbotStack(page: Page, info: TestInfo): Promise<StackEvidence> {
  const health = await readJson<Record<string, any>>(page, "/health");
  const connection = await readJson<Record<string, any>>(page, "/api/hyperbot/connection");
  const problems: string[] = [];
  if (health.agentExecutor !== "hyperbot") problems.push(`agentExecutor=${String(health.agentExecutor)}`);
  if (health.hyperbotConfigured !== true) problems.push(`hyperbotConfigured=${String(health.hyperbotConfigured)}`);
  if (health.status !== "ok") problems.push(`health.status=${String(health.status)}`);
  if (connection.enabled !== true) problems.push(`connection.enabled=${String(connection.enabled)}`);
  if (connection.configured !== true) problems.push(`connection.configured=${String(connection.configured)}`);
  if (connection.hasToken !== true) problems.push("connection.hasToken=false");
  if (typeof connection.botId !== "string" || connection.botId.length === 0) problems.push("missing botId");
  if (typeof connection.modelRoute !== "string" || connection.modelRoute.length === 0) problems.push("missing modelRoute");
  if (typeof connection.url !== "string" || connection.url.length === 0) problems.push("missing url");
  if (typeof connection.toolCatalog?.id !== "string" || typeof connection.toolCatalog?.version !== "string") problems.push("missing toolCatalog");
  if (problems.length > 0) {
    skipReal(info, "BLOCKED", `R layer requires a live Hyperbot executor with bot binding and tools: ${problems.join("; ")}`);
  }
  await info.attach("hyperbot-stack.json", {
    contentType: "application/json",
    body: JSON.stringify({ health, connection }, null, 2),
  });
  return { health, connection };
}

interface SessionSnapshot {
  session: {
    id: string;
    projectId: string;
    title: string;
    researchSnapshot: unknown;
    conversationBranch: unknown;
    messages: Array<{ id: string; role: string; kind: string; content: unknown }>;
  };
  artifacts: Array<{
    id: string;
    name: string;
    kind: string;
    origin: string;
    originMeta: unknown;
    currentVersion: number;
    versions: Array<{ id: string; version: number; mediaType: string; hash: string; size: number }>;
  }>;
  subagents: Array<{ id: string; status: string; stopReason: string | null; handoffManifestPath: string | null }>;
}

async function readSessionSnapshot(page: Page, sessionId: string): Promise<SessionSnapshot> {
  const encoded = encodeURIComponent(sessionId);
  const detail = await readJson<any>(page, `/api/sessions/${encoded}`);
  const artifacts = await readJson<any[]>(page, `/api/sessions/${encoded}/artifacts`);
  const artifactRows = [];
  for (const artifact of artifacts) {
    const versions = await readJson<any[]>(page, `/api/sessions/${encoded}/artifacts/${encodeURIComponent(artifact.id)}/versions`);
    artifactRows.push({
      id: String(artifact.id),
      name: String(artifact.name),
      kind: String(artifact.kind),
      origin: String(artifact.origin),
      originMeta: artifact.originMeta ?? null,
      currentVersion: Number(artifact.currentVersion),
      versions: versions.map(version => ({
        id: String(version.id),
        version: Number(version.version),
        mediaType: String(version.mediaType),
        hash: String(version.content?.hash ?? ""),
        size: Number(version.content?.size ?? 0),
      })).sort((left, right) => left.version - right.version),
    });
  }
  artifactRows.sort((left, right) => left.name.localeCompare(right.name));
  const subagents = await readJson<any[]>(page, `/api/sessions/${encoded}/subagents`);
  return {
    session: {
      id: String(detail.id),
      projectId: String(detail.projectId),
      title: String(detail.title),
      researchSnapshot: detail.researchSnapshot ?? null,
      conversationBranch: detail.conversationBranch ?? null,
      messages: (detail.messages ?? [])
        .filter((message: any) => message.kind !== "reviewer_checkpoint" && message.reviewerCheckpoint === undefined)
        .map((message: any) => ({
          id: String(message.id),
          role: String(message.role),
          kind: String(message.kind ?? "message"),
          content: message.content,
        })),
    },
    artifacts: artifactRows,
    subagents: subagents.map(subagent => ({
      id: String(subagent.id),
      status: String(subagent.status),
      stopReason: subagent.stopReason === undefined ? null : String(subagent.stopReason),
      handoffManifestPath: subagent.handoff?.manifestPath === undefined ? null : String(subagent.handoff.manifestPath),
    })).sort((left, right) => left.id.localeCompare(right.id)),
  };
}

function projectSessions(page: Page, projectId: string): Promise<Array<{
  id: string;
  title: string;
  role: string | null;
  state: string | null;
}>> {
  return readJson<any[]>(page, `/api/projects/${encodeURIComponent(projectId)}/sessions`).then(rows => rows.map(row => ({
    id: String(row.id),
    title: String(row.title ?? ""),
    role: row.researchSnapshot?.role ?? null,
    state: row.researchSnapshot?.state ?? null,
  })));
}

function normalizeMessages(snapshot: SessionSnapshot): Array<{ role: string; kind: string; content: unknown }> {
  return snapshot.session.messages.map(message => ({
    role: message.role,
    kind: message.kind,
    content: message.content,
  }));
}

function normalizeArtifacts(snapshot: SessionSnapshot): Array<{
  name: string;
  kind: string;
  origin: string;
  currentVersion: number;
  versions: Array<{ version: number; mediaType: string; hash: string; size: number }>;
}> {
  return snapshot.artifacts.map(artifact => ({
    name: artifact.name,
    kind: artifact.kind,
    origin: artifact.origin,
    currentVersion: artifact.currentVersion,
    versions: artifact.versions.map(version => ({
      version: version.version,
      mediaType: version.mediaType,
      hash: version.hash,
      size: version.size,
    })),
  }));
}

async function waitForStablePreview(page: Page, projectId: string, sessionId: string): Promise<any> {
  const params = new URLSearchParams({
    sessionId,
    level: "complete",
    includeFullTrajectory: "0",
    includeFullMemoryGraph: "0",
  });
  let previous = "";
  let same = 0;
  const deadline = Date.now() + 120_000;
  while (Date.now() < deadline) {
    const preview = await readJson<any>(page, `/api/projects/${encodeURIComponent(projectId)}/research-package/preview?${params}`);
    const revision = typeof preview?.revision === "string" ? preview.revision : "";
    if (revision && revision === previous) same += 1;
    else same = 0;
    previous = revision;
    if (revision && same >= 2) return preview;
    await sleep(500);
  }
  throw new Error("Research package preview did not stabilize");
}

async function exportViaApi(page: Page, projectId: string, sessionId: string, targetPath: string) {
  const preview = await waitForStablePreview(page, projectId, sessionId);
  const startedResponse = await page.request.post(
    `${apiBaseUrl()}/api/projects/${encodeURIComponent(projectId)}/research-package/exports`,
    {
      data: {
        sessionId,
        revision: preview.revision,
        level: "complete",
        includeFullTrajectory: false,
        includeFullMemoryGraph: false,
        allowOverCap: false,
      },
      headers: { ...authorizationHeader(), "content-type": "application/json" },
    },
  );
  if (!startedResponse.ok()) {
    throw new Error(`export POST -> ${startedResponse.status()}: ${(await startedResponse.text()).slice(0, 300)}`);
  }
  const started = await startedResponse.json() as any;
  const taskId = String(started.id ?? "");
  if (!taskId) throw new Error(`Export task did not return an id: ${JSON.stringify(started)}`);
  const deadline = Date.now() + 180_000;
  let task: any = started;
  while (Date.now() < deadline && !["completed", "failed", "canceled"].includes(task?.status)) {
    await sleep(250);
    task = await readJson<any>(page, `/api/projects/${encodeURIComponent(projectId)}/research-package/exports/${encodeURIComponent(taskId)}`);
  }
  if (task?.status !== "completed") {
    throw new Error(`API export ended ${task?.status ?? "unknown"}: ${JSON.stringify(task)}`);
  }
  const download = await page.request.get(
    `${apiBaseUrl()}/api/projects/${encodeURIComponent(projectId)}/research-package/exports/${encodeURIComponent(taskId)}/download`,
    { headers: authorizationHeader() },
  );
  if (!download.ok()) throw new Error(`export download -> ${download.status()}`);
  const bytes = await download.body();
  mkdirSync(dirname(targetPath), { recursive: true });
  writeFileSync(targetPath, bytes);
  return { taskId, preview, task, size: bytes.byteLength };
}

async function importPackage(page: Page, projectId: string, bytes: Buffer) {
  const response = await page.request.fetch(
    `${apiBaseUrl()}/api/projects/${encodeURIComponent(projectId)}/research-package/import`,
    {
      method: "POST",
      headers: { ...authorizationHeader(), "content-type": "application/octet-stream" },
      data: bytes,
      timeout: 180_000,
    },
  );
  const text = await response.text();
  let json: any;
  try { json = JSON.parse(text); } catch { json = undefined; }
  return { status: response.status(), text, json };
}

async function deleteProject(page: Page, projectId: string): Promise<void> {
  await page.request.fetch(`${apiBaseUrl()}/api/projects/${encodeURIComponent(projectId)}`, {
    method: "DELETE",
    headers: { ...authorizationHeader(), "content-type": "application/json" },
    data: { confirmationId: projectId },
  }).catch(() => undefined);
}

/**
 * E2E-META
 * Purpose: Verify a mid-copy package import failure leaves the target Project and source data untouched, and retry creates one complete read-only snapshot.
 * Steps:
 *   1. Create a source Project/session with a local scripted model and export a real complete research package.
 *   2. Create a fresh target Project with one blank session, block the checksum copy path with a file, and attempt the import.
 *   3. Verify the import fails without sessions, operation/package directories, uploads or source changes.
 *   4. Remove the blocker, retry the import, and verify exactly one complete imported_snapshot session with matching data.
 * Environment: Dedicated Linux/WSL Hyperbot R stack provided by .ci/run-desktop-research.sh with SCIENCE_DISCOVERY_DATA_DIR set.
 * Type: mocked
 * LLM: Local OpenAI-compatible scripted model fixture; deterministic source answer, no live model.
 * WebSearch: none
 * PaperSources: none; synthetic source content only.
 * MCP: none; real local API, Hyperbot stack, filesystem and bundled browser.
 * OtherExternal: none.
 * Credentials: E2E_API_TOKEN; fixture model token only.
 * CostSideEffects: Temporary target Project and source fixture are deleted in finally; no paid requests.
 */
test("PKG-FAULT-03 an interrupted import leaves no half session and retry creates one read-only snapshot", {
  tag: [
    "@mocked",
    "@category:e2e",
    "@os:linux",
    "@arch:amd64",
    "@arch:arm64",
    "@model:mock",
    "@sandbox:bubblewrap",
    "@fixture:research",
  ],
}, async ({ page }, testInfo) => {
  test.setTimeout(900_000);
  const dataDir = process.env.SCIENCE_DISCOVERY_DATA_DIR?.trim();
  if (!dataDir) skipReal(testInfo, "BLOCKED", "R layer needs SCIENCE_DISCOVERY_DATA_DIR from run-desktop-research.sh");
  const stack = await requireHyperbotStack(page, testInfo);
  const evidenceDir = process.env.M08_R_EVIDENCE_DIR?.trim() || testInfo.outputDir;
  mkdirSync(evidenceDir, { recursive: true });
  const evidencePath = join(evidenceDir, "m08-fault-03-evidence.json");
  const evidence: Record<string, any> = {
    startedAt: new Date().toISOString(),
    case: "PKG-FAULT-03",
    layer: "R",
    stack,
    dataDir,
    stages: [] as Array<Record<string, any>>,
  };
  const stage = (name: string, payload: Record<string, any> = {}) => {
    const entry = { at: new Date().toISOString(), name, ...payload };
    evidence.stages.push(entry);
    writeFileSync(evidencePath, `${JSON.stringify(evidence, null, 2)}\n`);
  };
  let fixture: Awaited<ReturnType<typeof createProjectAndSession>> | undefined;
  let stub: Awaited<ReturnType<typeof scriptedModel>> | undefined;
  let targetProjectId: string | undefined;
  try {
    const stamp = Date.now();
    const sourceTitle = `M08 Fault R Source ${stamp}`;
    stub = await scriptedModel([[{ text: "M08 source package ready." }]], undefined, { namingTitles: [sourceTitle] });
    fixture = await createProjectAndSession(page, {
      approvalMode: "always_allow",
      model: {
        apiToken: stub.apiToken,
        baseUrl: stub.baseUrl,
        model: stub.model,
        name: `M08 R Source Model ${stamp}`,
      },
      projectName: `M08 Fault R Source ${stamp}`,
      sessionTitle: sourceTitle,
    });
    await openProjectSession(page, fixture);
    const run = await sendUserMessage(page, fixture.session.id, "Prepare the M08 source package.");
    const finished = await waitForRunTerminal(page, fixture.session.id, run.id, 180_000);
    expect(finished.status, "source run status").toBe("completed");
    stage("source-complete", { projectId: fixture.project.id, sessionId: fixture.session.id, runId: run.id });

    // 1) Produce a real complete package through the API so the import has
    // immutable records, objects and a snapshot to restore.
    const pkgPath = join(evidenceDir, "m08-fault-source.sdresearch");
    const exported = await exportViaApi(page, fixture.project.id, fixture.session.id, pkgPath);
    const pkgBytes = readFileSync(pkgPath);
    expect(pkgBytes.subarray(0, 2).toString("hex"), "source package gzip magic").toBe("1f8b");
    const pkgSha = sha256Bytes(pkgBytes);
    const sourceBefore = {
      snapshot: await readSessionSnapshot(page, fixture.session.id),
      workspace: workspaceListing(sessionWorkspaceDirectory(dataDir, fixture.project.id, fixture.session.id)),
      projects: projectIds(await readJson<any>(page, "/api/projects")),
    };

    // 2) A fresh target Project with one blank session.
    const createdResponse = await page.request.post(`${apiBaseUrl()}/api/projects`, {
      data: { name: `M08 Fault R Target ${stamp}` },
      headers: { ...authorizationHeader(), "content-type": "application/json" },
    });
    if (createdResponse.status() !== 201) {
      throw new Error(`create target project -> ${createdResponse.status()}: ${(await createdResponse.text()).slice(0, 300)}`);
    }
    const created = await createdResponse.json() as any;
    targetProjectId = String(created.id ?? "");
    const blankSessionId = String(created.firstSession?.id ?? "");
    expect(targetProjectId, "target project id").not.toBe("");
    expect(blankSessionId, "target blank session id").not.toBe("");
    const targetSessionsBefore = await projectSessions(page, targetProjectId);
    expect(targetSessionsBefore.map(row => row.id)).toEqual([blankSessionId]);
    expect(targetSessionsBefore[0]?.role).toBeNull();
    expect(projectSessionDirectories(dataDir, targetProjectId), "target session dirs before import").toEqual([blankSessionId]);
    const projectsBefore = projectIds(await readJson<any>(page, "/api/projects"));
    expect(projectsBefore).toContain(targetProjectId);
    const uploadsBefore = uploadDirectories(dataDir);
    expect(uploadsBefore, "fresh root has no package upload temps").toEqual([]);

    // 3) Block the package checksum path with a file: restore's first mkdir
    // under the operation root fails mid-copy.
    const packagesDir = join(dataDir, "projects", targetProjectId, "research-packages");
    const createdParent = !existsSync(packagesDir);
    mkdirSync(packagesDir, { recursive: true });
    const blocker = join(packagesDir, pkgSha);
    writeFileSync(blocker, ACKNOWLEDGED_FAULT);
    expect(existsSync(blocker), "package blocker").toBe(true);

    const failed = await importPackage(page, targetProjectId, pkgBytes);
    expect(failed.status, "blocked import HTTP status").toBeGreaterThanOrEqual(400);
    expect(failed.status, "blocked import must fail rather than accept").not.toBe(201);
    stage("import-failed", { status: failed.status, body: failed.text.slice(0, 600) });

    // Failure leaves the Project untouched: same single blank session, no
    // operation directory, no upload temp, no session directory, no ghost row.
    expect(await projectSessions(page, targetProjectId), "target sessions after failed import").toEqual(targetSessionsBefore);
    expect(projectSessionDirectories(dataDir, targetProjectId), "target session dirs after failed import").toEqual([blankSessionId]);
    expect(packageOperationDirectories(dataDir, targetProjectId, pkgSha), "operations after failed import").toEqual([]);
    expect(projectPackageDirectories(dataDir, targetProjectId), "package directories after failed import").toEqual([]);
    expect(existsSync(blocker), "blocker remains after failed import").toBe(true);
    expect(projectIds(await readJson<any>(page, "/api/projects")), "projects after failed import").toEqual(projectsBefore);
    await expect.poll(async () => uploadDirectories(dataDir), { timeout: 30_000 }).toEqual(uploadsBefore);
    expect(await readSessionSnapshot(page, fixture.session.id), "source session after failed import").toEqual(sourceBefore.snapshot);
    expect(workspaceListing(sessionWorkspaceDirectory(dataDir, fixture.project.id, fixture.session.id)), "source workspace after failed import")
      .toEqual(sourceBefore.workspace);

    // 4) Remove the blocker and retry. The retry must create exactly one
    // complete read-only snapshot.
    rmSync(blocker, { force: true });
    if (createdParent && readdirSync(packagesDir).length === 0) {
      rmSync(packagesDir, { recursive: true, force: true });
    }
    expect(existsSync(blocker), "blocker removed before retry").toBe(false);
    const retry = await importPackage(page, targetProjectId, pkgBytes);
    expect(retry.status, "retry import HTTP status").toBe(201);
    stage("import-retried", { status: retry.status, importedSessionIds: retry.json?.importedSessionIds });
    const importedId = String(retry.json?.importedSessionIds?.[0] ?? "");
    expect(importedId, "imported session id").not.toBe("");
    expect(importedId, "imported session id must be new").not.toBe(blankSessionId);

    const targetSessions = await projectSessions(page, targetProjectId);
    expect(targetSessions, "target session count after import").toHaveLength(2);
    expect(targetSessions.map(row => row.id).sort(), "target session ids after import")
      .toEqual([blankSessionId, importedId].sort());
    const importedRow = targetSessions.find(row => row.id === importedId)!;
    expect(importedRow.title, "imported session title").toBe(sourceTitle);
    expect(importedRow.role, "imported session role").toBe("imported_snapshot");
    expect(importedRow.state, "imported session state").toBe("ready");
    const blankAfterImport = await readJson<any>(page, `/api/sessions/${encodeURIComponent(blankSessionId)}`);
    expect(blankAfterImport.researchSnapshot ?? null, "blank session after import").toBeNull();

    const importedDetail = await readJson<any>(page, `/api/sessions/${encodeURIComponent(importedId)}`);
    const snapshot = importedDetail.researchSnapshot;
    expect(snapshot, "imported researchSnapshot").toBeTruthy();
    expect(snapshot.role).toBe("imported_snapshot");
    expect(snapshot.state).toBe("ready");
    expect(snapshot.exportLevel).toBe("complete");
    expect(snapshot.continuationAvailable).toBe(true);
    expect(snapshot.packageChecksum).toBe(pkgSha);
    expect(snapshot.snapshotChecksum).toBe(pkgSha);
    expect(snapshot.sessionIds).toEqual([importedId]);
    expect(typeof snapshot.storagePath).toBe("string");
    expect(snapshot.storagePath.endsWith("/snapshot.sdresearch")).toBe(true);
    const frozenSnapshotPath = join(dataDir, snapshot.storagePath);
    expect(existsSync(frozenSnapshotPath), `frozen snapshot ${frozenSnapshotPath}`).toBe(true);
    const packageRoot = dirname(frozenSnapshotPath);
    for (const name of ["receipt.json", "manifest.json", "records.json", "objects", "snapshot.sdresearch"]) {
      expect(existsSync(join(packageRoot, name)), `imported package root entry ${name}`).toBe(true);
    }
    const receipt = readJsonIfExists<any>(join(packageRoot, "receipt.json"));
    expect(receipt, "imported package receipt").toBeTruthy();
    expect(receipt.packageChecksum).toBe(pkgSha);
    expect(receipt.importedSessionIds).toContain(importedId);
    expect(receipt.continuationAvailable).toBe(true);

    const finalOperations = packageOperationDirectories(dataDir, targetProjectId, pkgSha);
    expect(finalOperations, "exactly one complete import operation").toHaveLength(1);
    expect(projectPackageDirectories(dataDir, targetProjectId), "exactly one package directory").toEqual([pkgSha]);
    const operationDirectory = finalOperations[0];
    if (!operationDirectory) throw new Error("retry import produced no operation directory");
    const operationReceiptPath = join(dataDir, "projects", targetProjectId, "research-packages", operationDirectory, "receipt.json");
    const operationReceipt = readJsonIfExists<any>(operationReceiptPath);
    expect(operationReceipt, `operation receipt ${operationReceiptPath}`).toBeTruthy();
    expect(operationReceipt.packageChecksum).toBe(pkgSha);
    expect(operationReceipt.importedSessionIds).toContain(importedId);
    expect(operationReceipt.continuationAvailable).toBe(true);

    const importedSnapshot = await readSessionSnapshot(page, importedId);
    expect(normalizeMessages(importedSnapshot), "imported messages equal source").toEqual(normalizeMessages(sourceBefore.snapshot));
    expect(normalizeArtifacts(importedSnapshot), "imported artifacts equal source").toEqual(normalizeArtifacts(sourceBefore.snapshot));
    expect(importedSnapshot.subagents, "imported subagents equal source").toEqual(sourceBefore.snapshot.subagents);
    const sourceWorkspaceAfter = workspaceListing(sessionWorkspaceDirectory(dataDir, fixture.project.id, fixture.session.id));
    expect(sourceWorkspaceAfter, "source workspace after import").toEqual(sourceBefore.workspace);
    const importedWorkspace = workspaceListing(sessionWorkspaceDirectory(dataDir, targetProjectId, importedId));
    expect(importedWorkspace, "imported workspace equals source").toEqual(sourceBefore.workspace);
    expect(await readSessionSnapshot(page, fixture.session.id), "source session after import").toEqual(sourceBefore.snapshot);
    expect(projectIds(await readJson<any>(page, "/api/projects")), "projects after import").toEqual(projectsBefore);
    await expect.poll(async () => uploadDirectories(dataDir), { timeout: 30_000 }).toEqual(uploadsBefore);
    const targetSessionDirs = projectSessionDirectories(dataDir, targetProjectId);
    expect(targetSessionDirs.sort(), "target session directories after import").toEqual([blankSessionId, importedId].sort());

    evidence.exported = { taskId: exported.taskId, pkgSha, pkgSize: pkgBytes.byteLength, previewRevision: exported.preview?.revision };
    evidence.fault = { kind: "copy-stage blocker on package checksum path", status: failed.status, blockerPresentAfterFailure: true };
    evidence.imported = {
      id: importedId,
      row: importedRow,
      snapshot: {
        role: snapshot.role,
        state: snapshot.state,
        exportLevel: snapshot.exportLevel,
        continuationAvailable: snapshot.continuationAvailable,
        packageChecksum: snapshot.packageChecksum,
        snapshotChecksum: snapshot.snapshotChecksum,
        sessionIds: snapshot.sessionIds,
        storagePath: snapshot.storagePath,
      },
      packageRoot,
      finalOperations,
      messages: normalizeMessages(importedSnapshot),
      artifacts: normalizeArtifacts(importedSnapshot),
      subagents: importedSnapshot.subagents,
      workspace: importedWorkspace,
    };
    evidence.target = {
      projectId: targetProjectId,
      blankSessionId,
      sessions: targetSessions,
      sessionDirectories: targetSessionDirs.sort(),
      uploadsAfter: uploadDirectories(dataDir),
    };
    evidence.sourceUnchanged = true;
    evidence.projectsAfter = projectIds(await readJson<any>(page, "/api/projects"));
    evidence.retry = { status: retry.status, importedSessionIds: retry.json?.importedSessionIds, notBefore: Date.now() };
    stage("import-complete");
    testInfo.attach("m08-fault-03-evidence.json", {
      contentType: "application/json",
      body: JSON.stringify(evidence, null, 2),
    });
  } finally {
    if (targetProjectId) await deleteProject(page, targetProjectId).catch(() => undefined);
    if (fixture) await cleanupJourney(page, fixture).catch(error => {
      console.warn(`[m08-r-cleanup] ${error instanceof Error ? error.message : String(error)}`);
    });
    if (stub) await stub.stop().catch(() => undefined);
  }
});
