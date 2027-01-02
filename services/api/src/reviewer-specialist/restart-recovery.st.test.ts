// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0 (the "License");

import { createTest } from "../../../../test/support/tagged/compat.mjs";
const { test } = createTest(import.meta.url, {
  tags: ["category:st", "os:linux", "arch:amd64", "arch:arm64", "model:mock"],
});
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve, sep } from "node:path";

import { CasStore } from "@sciencediscovery/cas";
import type { ArtifactReviewRun, ReviewerAuditTask, SessionDetail } from "@sciencediscovery/schema";

import { SessionStore } from "../store.js";
import { closeApiServer, createApiServer } from "../http/index.js";
import type { ServerConfig } from "../bootstrap/config.js";
import { offlineMcpTransport } from "../mcp/offline-transport.fixture.js";

const API_TOKEN = "reviewer-restart-st-token";
const REPORT = [
  "# Restart recovery fixture",
  "",
  "The treatment reduced symptoms in the study [1].",
  "",
  "## References",
  "",
  "[1] Smith J, Doe A, et al. A precise scientific title. Journal of Results. 2024;12(3):34-56. doi:10.1234/restart.5678",
  "",
].join("\n");

type AuditTaskWire = ReviewerAuditTask;

async function listen(server: Server): Promise<string> {
  await new Promise<void>((done, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", done);
  });
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

async function api<T>(origin: string, path: string, token: string): Promise<T> {
  const response = await fetch(origin + path, {
    headers: { authorization: `Bearer ${token}` },
    signal: AbortSignal.timeout(20_000),
  });
  const text = await response.text();
  assert.equal(response.status, 200, `GET ${path}: ${text}`);
  return JSON.parse(text) as T;
}

async function until<T>(check: () => Promise<T | undefined>, timeoutMs: number, label: string): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await check();
    if (value !== undefined) return value;
    if (Date.now() >= deadline) throw new Error(`timed out waiting for ${label}`);
    await new Promise((done) => setTimeout(done, 50));
  }
}

test("an in-progress audit persisted before restart is recovered and reaches a terminal state", { timeout: 90_000 }, async (context) => {
  const tmp = resolve(process.cwd(), ".tmp");
  const root = await mkdtemp(resolve(tmp, "reviewer-restart-st-"));
  let server: Server | undefined;
  context.after(async () => {
    if (server) await closeApiServer(server);
    assert.ok(root.startsWith(tmp + sep));
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });

  // 1. A crash-like state on disk: a Running audit whose Artifact and bytes
  //    survive. No coordinator has touched it since the previous process died.
  const store = new SessionStore(root);
  await store.load();
  const project = await store.createProject("Reviewer restart ST");
  const session = await store.createSession(project.id, "Restart recovery", {}, {}, { allowUnconfiguredModel: true });
  const cas = new CasStore(root);
  const content = await cas.put(REPORT);
  const report = await store.createArtifactVersion({
    content,
    kind: "markdown",
    logicalName: "report.md",
    mediaType: "text/markdown",
    origin: "llm_declared",
    sessionId: session.id,
    sourcePath: "report.md",
  });
  const checkpointMessageId = randomUUID();
  const taskId = randomUUID();
  await store.createReviewerAuditTask({
    artifactVersionIds: [report.version.id],
    checkpointMessageId,
    createdAt: new Date().toISOString(),
    feedbackPolicy: "record",
    id: taskId,
    inputFingerprint: "restart-st-fingerprint",
    origin: "manual",
    reviewLevel: "quick",
    sessionId: session.id,
    startedAt: new Date().toISOString(),
    status: "running",
    toolCallId: `manual-review:${checkpointMessageId}`,
  });
  // The previous process had already published its card, exactly what a crash
  // mid-review leaves behind for the researcher.
  await store.appendReviewerCheckpointMessage(session.id, checkpointMessageId, `manual-review:${checkpointMessageId}`);

  // 2. A fresh API process over the same data directory. Its startup runs the
  //    coordinator's resume path; the test only reads what the product writes.
  const config: ServerConfig = {
    authToken: API_TOKEN,
    dataDir: root,
    gatewayIdleTimeoutMs: 60_000,
    gatewayTurnTimeoutMs: 0,
    host: "127.0.0.1",
    kernelIdleTimeoutMs: 0,
    modelCatalogPath: resolve(root, "absent-models.json"),
    paperPythonPath: resolve(root, "no-python"),
    paperWorkerPath: resolve(root, "no-worker"),
    permissionWaitTimeoutMs: 0,
    port: 0,
    runnerExecTimeoutMs: 0,
    runnerMaxOutputBytes: 1_000_000,
    runnerMaxWorkspaceBytes: 10_737_418_240,
    runnerToken: "runner-token",
    runnerUrl: "http://127.0.0.1:1",
    sshConfigPath: resolve(root, "ssh-config"),
    staticDir: resolve(root, "no-web"),
    workspaceUpload: { maxFileBytes: 1_000_000, maxRequestBytes: 10_000_000, maxWorkspaceBytes: 10_737_418_240 },
    memoryGraph: { url: "", internalToken: "" },
    evolve: { url: "", internalToken: "" },
  };
  server = createApiServer(config, { mcpTransport: offlineMcpTransport });
  const origin = await listen(server);
  const tasksPath = `/api/sessions/${session.id}/reviewer-audit-tasks`;

  // 3. Never `running` forever: the recovered task must settle, and the card
  //    the researcher still sees must stop Reading/Reviewing.
  const settled = await until(async () => {
    const tasks = await api<AuditTaskWire[]>(origin, tasksPath, API_TOKEN);
    const task = tasks.find((item) => item.id === taskId);
    return task && !["running", "queued"].includes(task.status) ? task : undefined;
  }, 60_000, "the restarted API to settle the recovered audit");

  assert.equal(settled.status, "completed",
    `the recovered quick review must complete, not fail: ${settled.errorSummary ?? ""}`);
  assert.equal(settled.reviewIds?.length, 1, "the recovered task records the review it produced");

  const reviews = await api<ArtifactReviewRun[]>(origin, `/api/sessions/${session.id}/artifact-reviews`, API_TOKEN);
  const review = reviews.find((item) => item.id === settled.reviewIds?.[0]);
  assert.ok(review, "the recovered task's review is persisted after restart");
  assert.equal(review.reviewLevel, "quick");
  assert.equal(review.status, "completed");

  const detail = await api<SessionDetail>(origin, `/api/sessions/${session.id}`, API_TOKEN);
  const card = detail.messages.find((message) =>
    message.kind === "reviewer_checkpoint" && message.reviewerCheckpoint?.toolCallId === `manual-review:${checkpointMessageId}`);
  assert.ok(card, "the published checkpoint card survives the restart");
  assert.notEqual(card.reviewerCheckpoint?.status, "running", "restart recovery must not leave the card reading as in progress");
  assert.equal(card.reviewerCheckpoint?.status, "completed");
});
