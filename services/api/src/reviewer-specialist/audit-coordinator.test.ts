// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
//
// Licensed under the Apache License, Version 2.0 (the "License");
// you may not use this file except in compliance with the License.

import { createTest } from "../../../../test/support/tagged/compat.mjs";
const { test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64"] });
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir, rm } from "node:fs/promises";
import { resolve } from "node:path";


import type { ArtifactReviewRun, ReviewerAuditTask } from "@sciencediscovery/schema";

import { SessionStore } from "../store.js";
import { ReviewerAuditCoordinator } from "./audit-coordinator.js";

// Every call waits until a condition holds and returns as soon as it does, so
// the ceiling only bounds the failure case. One second was not enough for the
// multi-session drains on a loaded CI host, where a task can wait out a
// retry interval behind the process-wide automatic lane before it runs.
// Negative checks ("nothing ran") use an explicit sleep instead, so raising
// this does not weaken them.
async function waitFor(check: () => Promise<boolean>, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await check()) return;
    await new Promise((resolveWait) => setTimeout(resolveWait, 10));
  }
  throw new Error("Timed out waiting for reviewer task");
}

/**
 * Remove a test data directory that a coordinator may still be writing into.
 *
 * A test observes the drain through a persisted record, but the drain keeps
 * writing after the record it waits on: the failure path settles the task and
 * only then repairs the checkpoint. So teardown can start while a task file is
 * still landing, and a plain recursive remove then reads the directory, unlinks
 * what it saw, and fails the rmdir with ENOTEMPTY on the file that arrived in
 * between. `maxRetries` covers exactly that class of error (EBUSY/EMFILE/
 * ENFILE/ENOTEMPTY/EPERM), so the removal settles instead of failing the hook.
 */
async function removeDataDir(dataDir: string): Promise<void> {
  await rm(dataDir, { force: true, maxRetries: 10, recursive: true, retryDelay: 20 });
}

test("automatic audit is durable, non-blocking, and creates bounded feedback", async (context) => {
  const dataDir = resolve(process.cwd(), ".tmp", `reviewer-audit-${Date.now()}-${process.pid}`);
  await mkdir(dataDir, { recursive: true });
  context.after(() => removeDataDir(dataDir));
  const store = new SessionStore(dataDir);
  await store.load();
  const project = await store.createProject("Reviewer task");
  const session = await store.createSession(project.id, "Audit", {}, {}, { allowUnconfiguredModel: true });
  assert.equal(store.getReviewerSpecialistSettings().enabled, true);
  const registered = await store.createArtifactVersion({
    content: { hash: "a".repeat(64), size: 3 },
    kind: "markdown",
    logicalName: "result.md",
    mediaType: "text/markdown",
    origin: "llm_declared",
    sessionId: session.id,
    sourcePath: "result.md",
  });
  let executions = 0;
  const coordinator = new ReviewerAuditCoordinator(store, {
    run: async (task: ReviewerAuditTask): Promise<ArtifactReviewRun[]> => {
      executions += 1;
      return [{
        artifactContentHash: registered.version.content.hash,
        artifactId: registered.artifact.id,
        artifactLogicalName: registered.artifact.logicalName,
        artifactVersionId: registered.version.id,
        checkpointId: task.id,
        createdAt: new Date().toISOString(),
        decision: "ACCEPT_AND_PROCEED",
        finishedAt: new Date().toISOString(),
        findings: [],
        id: `review-${task.id}`,
        reviewerSpecialistVersion: "test",
        reviewLevel: "quick",
        sessionId: task.sessionId,
        status: "completed",
        toolCallId: task.toolCallId,
      }];
    },
  }, { quickBatchQuietMs: 0 });

  const task = await coordinator.enqueueArtifactVersion({
    artifactVersionId: registered.version.id,
    contentHash: registered.version.content.hash,
    mediaType: registered.version.mediaType,
    sessionId: session.id,
  });
  assert.ok(task, "registration returns once the task is persisted");
  assert.equal((await store.listReviewerAuditTasks(session.id))[0]?.id, task.id);
  await waitFor(async () => (await store.listReviewerAuditTasks(session.id))[0]?.status === "completed");
  assert.equal(executions, 1);
  const feedback = await store.listReviewFeedback(session.id);
  assert.deepEqual(feedback[0]?.summary, { critical: 0, inconclusive: 0, warning: 0 });
  assert.equal(feedback[0]?.policy, "record");
  assert.equal(feedback[0]?.status, "ready");
  assert.equal(feedback[0]?.delivery?.status, "deferred");
  assert.equal(feedback[0]?.delivery?.reason, "run_not_live");
  assert.equal(feedback[0]?.delivery?.runId, undefined);
});

test("feedback keeps every finding in critical-first order when the pool exceeds the render cap", async (context) => {
  const dataDir = resolve(process.cwd(), ".tmp", `reviewer-feedback-order-${Date.now()}-${process.pid}`);
  await mkdir(dataDir, { recursive: true });
  context.after(() => removeDataDir(dataDir));
  const store = new SessionStore(dataDir);
  await store.load();
  const project = await store.createProject("Reviewer feedback order");
  const session = await store.createSession(project.id, "Audit", {}, {}, { allowUnconfiguredModel: true });
  await store.updateReviewerSpecialistSettings({ enabled: true });
  const registered = await store.createArtifactVersion({
    content: { hash: "2".repeat(64), size: 3 },
    kind: "markdown",
    logicalName: "result.md",
    mediaType: "text/markdown",
    origin: "llm_declared",
    sessionId: session.id,
    sourcePath: "result.md",
  });
  const finding = (code: string, severity: "critical" | "warning"): ArtifactReviewRun["findings"][number] => ({
    code,
    evidenceRefs: ["artifact:version-1"],
    id: `finding-${code}`,
    message: `Finding ${code}`,
    severity,
    status: "open",
  });
  const review = (task: ReviewerAuditTask, id: string, findings: ArtifactReviewRun["findings"]): ArtifactReviewRun => ({
    artifactContentHash: registered.version.content.hash,
    artifactId: registered.artifact.id,
    artifactLogicalName: registered.artifact.logicalName,
    artifactVersionId: registered.version.id,
    checkpointId: task.id,
    createdAt: new Date().toISOString(),
    decision: "ACCEPT_AND_PROCEED",
    finishedAt: new Date().toISOString(),
    findings,
    id,
    reviewerSpecialistVersion: "test",
    reviewLevel: "quick",
    sessionId: task.sessionId,
    status: "completed",
    toolCallId: task.toolCallId,
  });
  const coordinator = new ReviewerAuditCoordinator(store, {
    run: async (task) => [
      // 12 warnings complete first; the only critical is late in the second
      // review's own order, so flatMap order would have dropped it at 12.
      review(task, `review-a-${task.id}`, Array.from({ length: 12 }, (_, index) => finding(`W-A-${index}`, "warning"))),
      review(task, `review-b-${task.id}`, [
        ...Array.from({ length: 8 }, (_, index) => finding(`W-B-${index}`, "warning")),
        finding("C-LAST", "critical"),
      ]),
    ],
  }, { quickBatchQuietMs: 0 });

  await coordinator.enqueueArtifactVersion({
    artifactVersionId: registered.version.id,
    contentHash: registered.version.content.hash,
    mediaType: registered.version.mediaType,
    sessionId: session.id,
  });
  await waitFor(async () => (await store.listReviewerAuditTasks(session.id))[0]?.status === "completed");
  const [feedback] = await store.listReviewFeedback(session.id);
  assert.ok(feedback, "completed audit persists feedback");
  assert.deepEqual(feedback.summary, { critical: 1, inconclusive: 0, warning: 20 });
  assert.equal(feedback.findings.length, 21, "persistence keeps findings beyond the display budget");
  assert.equal(feedback.findings[0]?.code, "C-LAST", "critical findings are ordered first");
  assert.equal(feedback.findings[0]?.severity, "critical");
  assert.equal(feedback.findings.filter((item) => item.severity === "critical").length, feedback.summary.critical);
  assert.equal(feedback.findings.filter((item) => item.severity === "warning").length, feedback.summary.warning);
  assert.equal(new Set(feedback.findings.map((item) => item.code)).size, 21, "no finding is dropped or duplicated");
});

test("feedback persistence failure leaves the audit task failed instead of completed", async (context) => {
  const dataDir = resolve(process.cwd(), ".tmp", `reviewer-feedback-failure-${Date.now()}-${process.pid}`);
  await mkdir(dataDir, { recursive: true });
  context.after(() => removeDataDir(dataDir));
  const store = new SessionStore(dataDir);
  await store.load();
  const project = await store.createProject("Reviewer feedback failure");
  const session = await store.createSession(project.id, "Audit", {}, {}, { allowUnconfiguredModel: true });
  await store.updateReviewerSpecialistSettings({ enabled: true });
  const registered = await store.createArtifactVersion({
    content: { hash: "1".repeat(64), size: 3 },
    kind: "markdown",
    logicalName: "result.md",
    mediaType: "text/markdown",
    origin: "llm_declared",
    sessionId: session.id,
    sourcePath: "result.md",
  });
  const originalAppend = store.appendReviewFeedback.bind(store);
  store.appendReviewFeedback = async (feedback) => {
    throw new Error("feedback write failed");
  };
  const coordinator = new ReviewerAuditCoordinator(store, {
    run: async (task): Promise<ArtifactReviewRun[]> => [{
      artifactContentHash: registered.version.content.hash,
      artifactId: registered.artifact.id,
      artifactLogicalName: registered.artifact.logicalName,
      artifactVersionId: registered.version.id,
      checkpointId: task.id,
      createdAt: new Date().toISOString(),
      decision: "ACCEPT_AND_PROCEED",
      finishedAt: new Date().toISOString(),
      findings: [],
      id: `review-${task.id}`,
      reviewerSpecialistVersion: "test",
      reviewLevel: "quick",
      sessionId: task.sessionId,
      status: "completed",
      toolCallId: task.toolCallId,
    }],
  }, { quickBatchQuietMs: 0 });

  const task = await coordinator.enqueueArtifactVersion({
    artifactVersionId: registered.version.id,
    contentHash: registered.version.content.hash,
    mediaType: registered.version.mediaType,
    sessionId: session.id,
  });
  assert.ok(task);
  await waitFor(async () => (await store.getSessionDetail(session.id))
    ?.messages.find((message) => message.id === task.checkpointMessageId)?.reviewerCheckpoint?.status === "failed");
  assert.equal((await store.listReviewerAuditTasks(session.id))[0]?.errorSummary, "feedback write failed");
  const checkpoint = (await store.getSessionDetail(session.id))?.messages.find((message) => message.id === task.checkpointMessageId);
  assert.equal(checkpoint?.reviewerCheckpoint?.status, "failed");
  assert.equal(checkpoint?.reviewerCheckpoint?.error, "feedback write failed");
  assert.deepEqual(await store.listReviewFeedback(session.id), []);
  store.appendReviewFeedback = originalAppend;
  const retry = await coordinator.enqueueArtifactVersion({
    artifactVersionId: registered.version.id,
    contentHash: registered.version.content.hash,
    mediaType: registered.version.mediaType,
    sessionId: session.id,
  });
  assert.ok(retry);
  assert.notEqual(retry.id, task.id, "a failed automatic audit must allow the same Artifact version to retry");
  await waitFor(async () => (await store.listReviewerAuditTasks(session.id)).some((item) => item.id === retry.id && item.status === "completed"));
});

test("automatic lane is released when checkpoint admission fails", async (context) => {
  const dataDir = resolve(process.cwd(), ".tmp", `reviewer-lane-failure-${Date.now()}-${process.pid}`);
  await mkdir(dataDir, { recursive: true });
  context.after(() => removeDataDir(dataDir));
  const store = new SessionStore(dataDir);
  await store.load();
  const project = await store.createProject("Reviewer lane failure");
  const session = await store.createSession(project.id, "Audit", {}, {}, { allowUnconfiguredModel: true });
  await store.updateReviewerSpecialistSettings({ enabled: true });
  const first = await store.createArtifactVersion({
    content: { hash: "2".repeat(64), size: 1 }, kind: "markdown", logicalName: "first.md", mediaType: "text/markdown",
    origin: "llm_declared", sessionId: session.id, sourcePath: "first.md",
  });
  const second = await store.createArtifactVersion({
    content: { hash: "3".repeat(64), size: 1 }, kind: "markdown", logicalName: "second.md", mediaType: "text/markdown",
    origin: "llm_declared", sessionId: session.id, sourcePath: "second.md",
  });
  const originalAppend = store.appendReviewerCheckpointMessage.bind(store);
  let failOnce = true;
  store.appendReviewerCheckpointMessage = async (...args) => {
    if (failOnce) {
      failOnce = false;
      throw new Error("checkpoint write failed");
    }
    return await originalAppend(...args);
  };
  let executions = 0;
  const coordinator = new ReviewerAuditCoordinator(store, {
    run: async () => {
      executions += 1;
      return [];
    },
  }, { quickBatchQuietMs: 0 });

  const firstTask = await coordinator.enqueueArtifactVersion({
    artifactVersionId: first.version.id,
    contentHash: first.version.content.hash,
    mediaType: first.version.mediaType,
    sessionId: session.id,
  });
  assert.ok(firstTask);
  // Admission itself failed here, so no checkpoint was ever published and the
  // drain has nothing to repair after it settles the task: the task status is
  // this path's last write, and waiting on a checkpoint would hang.
  await waitFor(async () => (await store.listReviewerAuditTasks(session.id))[0]?.status === "failed");
  const secondTask = await coordinator.enqueueArtifactVersion({
    artifactVersionId: second.version.id,
    contentHash: second.version.content.hash,
    mediaType: second.version.mediaType,
    sessionId: session.id,
  });
  assert.ok(secondTask);
  await waitFor(async () => (await store.listReviewerAuditTasks(session.id)).some((item) => item.id === secondTask.id && item.status === "completed"));
  assert.equal(executions, 1);
  store.appendReviewerCheckpointMessage = originalAppend;
});

test("automatic audit batches artifacts and retains only each Artifact's newest queued version", async (context) => {
  const dataDir = resolve(process.cwd(), ".tmp", `reviewer-batch-${Date.now()}-${process.pid}`);
  await mkdir(dataDir, { recursive: true });
  context.after(() => removeDataDir(dataDir));
  const store = new SessionStore(dataDir);
  await store.load();
  const project = await store.createProject("Reviewer batch");
  const session = await store.createSession(project.id, "Audit", {}, {}, { allowUnconfiguredModel: true });
  await store.updateReviewerSpecialistSettings({ enabled: true });
  const first = await store.createArtifactVersion({
    content: { hash: "b".repeat(64), size: 1 }, kind: "markdown", logicalName: "report.md", mediaType: "text/markdown",
    origin: "llm_declared", sessionId: session.id, sourcePath: "report.md",
  });
  const second = await store.createArtifactVersion({
    content: { hash: "c".repeat(64), size: 2 }, kind: "markdown", logicalName: "report.md", mediaType: "text/markdown",
    origin: "llm_declared", sessionId: session.id, sourcePath: "report.md",
  });
  const summary = await store.createArtifactVersion({
    content: { hash: "d".repeat(64), size: 2 }, kind: "other", logicalName: "summary.txt", mediaType: "text/plain",
    origin: "llm_declared", sessionId: session.id, sourcePath: "summary.txt",
  });
  let executed: ReviewerAuditTask | undefined;
  const coordinator = new ReviewerAuditCoordinator(store, {
    run: async (task) => { executed = task; return []; },
  }, { quickBatchQuietMs: 100 });
  const firstTask = await coordinator.enqueueArtifactVersion({ artifactVersionId: first.version.id, contentHash: first.version.content.hash, mediaType: first.version.mediaType, sessionId: session.id });
  const updatedTask = await coordinator.enqueueArtifactVersion({ artifactVersionId: second.version.id, contentHash: second.version.content.hash, mediaType: second.version.mediaType, sessionId: session.id });
  const ignoredText = await coordinator.enqueueArtifactVersion({ artifactVersionId: summary.version.id, contentHash: summary.version.content.hash, mediaType: summary.version.mediaType, sessionId: session.id });
  assert.ok(firstTask && updatedTask);
  assert.equal(ignoredText, undefined, "plain text is not automatically treated as a report deliverable");
  assert.equal(firstTask.id, updatedTask.id);
  assert.deepEqual(updatedTask.artifactVersionIds, [second.version.id]);
  await waitFor(async () => (await store.listReviewerAuditTasks(session.id))[0]?.status === "completed");
  assert.deepEqual(executed?.artifactVersionIds, [second.version.id]);
});

test("a generated Artifact registered during a running audit waits for the next batch", async (context) => {
  const dataDir = resolve(process.cwd(), ".tmp", `reviewer-next-batch-${Date.now()}-${process.pid}`);
  await mkdir(dataDir, { recursive: true });
  context.after(() => removeDataDir(dataDir));
  const store = new SessionStore(dataDir);
  await store.load();
  const project = await store.createProject("Reviewer next batch");
  const session = await store.createSession(project.id, "Audit", {}, {}, { allowUnconfiguredModel: true });
  await store.updateReviewerSpecialistSettings({ enabled: true });
  const first = await store.createArtifactVersion({
    content: { hash: "e".repeat(64), size: 1 }, kind: "markdown", logicalName: "first.md", mediaType: "text/markdown",
    origin: "llm_declared", sessionId: session.id, sourcePath: "first.md",
  });
  const second = await store.createArtifactVersion({
    content: { hash: "f".repeat(64), size: 1 }, kind: "markdown", logicalName: "second.md", mediaType: "text/markdown",
    origin: "llm_declared", sessionId: session.id, sourcePath: "second.md",
  });
  let release!: () => void;
  const gate = new Promise<void>((resolveGate) => { release = resolveGate; });
  const executions: string[][] = [];
  const coordinator = new ReviewerAuditCoordinator(store, {
    run: async (task) => {
      executions.push(task.artifactVersionIds);
      if (executions.length === 1) await gate;
      return [];
    },
  }, { quickBatchQuietMs: 0 });
  const active = await coordinator.enqueueArtifactVersion({ artifactVersionId: first.version.id, contentHash: first.version.content.hash, mediaType: first.version.mediaType, sessionId: session.id });
  assert.ok(active);
  await waitFor(async () => (await store.listReviewerAuditTasks(session.id)).some((task) => task.id === active.id && task.status === "running"));
  const following = await coordinator.enqueueArtifactVersion({ artifactVersionId: second.version.id, contentHash: second.version.content.hash, mediaType: second.version.mediaType, sessionId: session.id });
  assert.ok(following);
  assert.notEqual(following.id, active.id);
  assert.equal((await store.listReviewerAuditTasks(session.id)).find((task) => task.id === active.id)?.status, "running");
  release();
  await waitFor(async () => (await store.listReviewerAuditTasks(session.id)).every((task) => task.status === "completed"));
  assert.deepEqual(executions, [[first.version.id], [second.version.id]]);
});

test("a generated Artifact registered while drain is exiting schedules a new wakeup", async (context) => {
  const dataDir = resolve(process.cwd(), ".tmp", `reviewer-exit-wakeup-${Date.now()}-${process.pid}`);
  await mkdir(dataDir, { recursive: true });
  context.after(() => removeDataDir(dataDir));
  const store = new SessionStore(dataDir);
  await store.load();
  const project = await store.createProject("Reviewer exit wakeup");
  const session = await store.createSession(project.id, "Audit", {}, {}, { allowUnconfiguredModel: true });
  await store.updateReviewerSpecialistSettings({ enabled: true });
  const first = await store.createArtifactVersion({
    content: { hash: "1".repeat(64), size: 1 }, kind: "markdown", logicalName: "first.md", mediaType: "text/markdown",
    origin: "llm_declared", sessionId: session.id, sourcePath: "first.md",
  });
  const second = await store.createArtifactVersion({
    content: { hash: "2".repeat(64), size: 1 }, kind: "markdown", logicalName: "second.md", mediaType: "text/markdown",
    origin: "llm_declared", sessionId: session.id, sourcePath: "second.md",
  });
  let executions = 0;
  const coordinator = new ReviewerAuditCoordinator(store, { run: async () => { executions += 1; return []; } }, { quickBatchQuietMs: 0 });
  const originalList = store.listReviewerAuditTasks.bind(store);
  let registeredAtExit = false;
  store.listReviewerAuditTasks = async (sessionId) => {
    const tasks = await originalList(sessionId);
    if (!registeredAtExit && executions === 1 && tasks.every((task) => task.status !== "queued" && task.status !== "running")) {
      registeredAtExit = true;
      await coordinator.enqueueArtifactVersion({
        artifactVersionId: second.version.id,
        contentHash: second.version.content.hash,
        mediaType: second.version.mediaType,
        sessionId,
      });
    }
    return tasks;
  };
  context.after(() => { store.listReviewerAuditTasks = originalList; });

  await coordinator.enqueueArtifactVersion({
    artifactVersionId: first.version.id,
    contentHash: first.version.content.hash,
    mediaType: first.version.mediaType,
    sessionId: session.id,
  });
  // `executions` is bumped inside the executor stub, so it reaches 2 before the
  // drain has settled the second task. Waiting on the persisted terminal status
  // instead keeps teardown off the drain's remaining writes, and it also proves
  // the re-scheduled wakeup ran the task through to completion.
  await waitFor(async () => {
    const tasks = await store.listReviewerAuditTasks(session.id);
    return tasks.length === 2 && tasks.every((task) => task.status === "completed");
  });
  assert.equal(executions, 2);
  assert.equal(registeredAtExit, true);
});

test("uploads and Agent code/data outputs remain Artifacts but are not automatically audited", async (context) => {
  const dataDir = resolve(process.cwd(), ".tmp", `reviewer-upload-${Date.now()}-${process.pid}`);
  await mkdir(dataDir, { recursive: true });
  context.after(() => removeDataDir(dataDir));
  const store = new SessionStore(dataDir);
  await store.load();
  const project = await store.createProject("Reviewer uploads");
  const session = await store.createSession(project.id, "Audit", {}, {}, { allowUnconfiguredModel: true });
  await store.updateReviewerSpecialistSettings({ enabled: true });
  const upload = await store.createArtifactVersion({
    content: { hash: "9".repeat(64), size: 1 }, kind: "markdown", logicalName: "input.md", mediaType: "text/markdown",
    origin: "user_upload", sessionId: session.id, sourcePath: "input.md",
  });
  const coordinator = new ReviewerAuditCoordinator(store, { run: async () => [] }, { quickBatchQuietMs: 0 });
  const task = await coordinator.enqueueArtifactVersion({ artifactVersionId: upload.version.id, contentHash: upload.version.content.hash, mediaType: upload.version.mediaType, sessionId: session.id });
  assert.equal(task, undefined);
  for (const [hash, kind, logicalName, mediaType] of [
    ["4".repeat(64), "other", "g2m_enrichment_analysis.py", "text/x-python"],
    ["5".repeat(64), "other", "GSEA_gmt.gmt", "text/plain"],
    ["6".repeat(64), "dataset", "enrichment_results.csv", "text/csv"],
    ["7".repeat(64), "dataset", "TS7.xlsx", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"],
    ["b".repeat(64), "other", "execution.log", "text/plain"],
  ] as const) {
    const generated = await store.createArtifactVersion({
      content: { hash, size: 1 }, kind, logicalName, mediaType,
      origin: "llm_declared", sessionId: session.id, sourcePath: logicalName,
    });
    assert.equal(await coordinator.enqueueArtifactVersion({
      artifactVersionId: generated.version.id,
      contentHash: generated.version.content.hash,
      mediaType: generated.version.mediaType,
      sessionId: session.id,
    }), undefined, `${logicalName} is not a report candidate`);
  }
  assert.deepEqual(await store.listReviewerAuditTasks(session.id), []);
});

test("manual review selects report deliverables and ignores code/data Artifacts", async (context) => {
  const dataDir = resolve(process.cwd(), ".tmp", `reviewer-manual-reports-${Date.now()}-${process.pid}`);
  await mkdir(dataDir, { recursive: true });
  context.after(() => removeDataDir(dataDir));
  const store = new SessionStore(dataDir);
  await store.load();
  const project = await store.createProject("Reviewer manual reports");
  const session = await store.createSession(project.id, "Audit", {}, {}, { allowUnconfiguredModel: true });
  await store.updateReviewerSpecialistSettings({ enabled: true });
  const report = await store.createArtifactVersion({
    content: { hash: "8".repeat(64), size: 1 }, kind: "markdown", logicalName: "analysis_summary.md", mediaType: "text/markdown",
    origin: "llm_declared", sessionId: session.id, sourcePath: "analysis_summary.md",
  });
  const data = await store.createArtifactVersion({
    content: { hash: "a".repeat(64), size: 1 }, kind: "dataset", logicalName: "enrichment_results.csv", mediaType: "text/csv",
    origin: "llm_declared", sessionId: session.id, sourcePath: "enrichment_results.csv",
  });
  const coordinator = new ReviewerAuditCoordinator(store, { run: async () => [] }, { quickBatchQuietMs: 500 });
  const task = await coordinator.enqueueManual(session.id, "manual-report-only");
  assert.deepEqual(task.artifactVersionIds, [report.version.id]);
  assert.ok(!task.artifactVersionIds.includes(data.version.id));
  await coordinator.cancelSession(session.id);
});

test("declared JSON report queues Quick automatic review even when the Session level is Deep", async (context) => {
  const dataDir = resolve(process.cwd(), ".tmp", `reviewer-json-auto-${Date.now()}-${process.pid}`);
  await mkdir(dataDir, { recursive: true });
  context.after(() => removeDataDir(dataDir));
  const store = new SessionStore(dataDir);
  await store.load();
  const project = await store.createProject("Reviewer JSON automatic");
  const session = await store.createSession(project.id, "Audit", {}, {}, { allowUnconfiguredModel: true });
  await store.updateReviewerSpecialistSettings({ enabled: true });
  await store.updateSessionReviewerSpecialistSettings(session.id, { automaticReviewEnabled: true, level: "deep" });
  const report = await store.createArtifactVersion({
    content: { hash: "b".repeat(64), size: 2 }, kind: "json", logicalName: "report.json", mediaType: "application/json",
    origin: "llm_declared", sessionId: session.id, sourcePath: "report.json",
  });
  const coordinator = new ReviewerAuditCoordinator(store, { run: async () => [] }, { quickBatchQuietMs: 500 });
  const task = await coordinator.enqueueArtifactVersion({
    artifactVersionId: report.version.id,
    contentHash: report.version.content.hash,
    mediaType: report.version.mediaType,
    sessionId: session.id,
  });
  assert.ok(task);
  assert.equal(task.origin, "artifact_registered");
  assert.equal(task.reviewLevel, "quick", "declared JSON forces Quick despite the Deep Session level");
  await coordinator.cancelSession(session.id);
});

test("undeclared dataset and intermediate JSON stays outside automatic and manual review candidates", async (context) => {
  const dataDir = resolve(process.cwd(), ".tmp", `reviewer-json-undeclared-${Date.now()}-${process.pid}`);
  await mkdir(dataDir, { recursive: true });
  context.after(() => removeDataDir(dataDir));
  const store = new SessionStore(dataDir);
  await store.load();
  const project = await store.createProject("Reviewer undeclared JSON");
  const session = await store.createSession(project.id, "Audit", {}, {}, { allowUnconfiguredModel: true });
  await store.updateReviewerSpecialistSettings({ enabled: true });
  await store.updateSessionReviewerSpecialistSettings(session.id, { automaticReviewEnabled: true, level: "deep" });
  const report = await store.createArtifactVersion({
    content: { hash: "c".repeat(64), size: 1 }, kind: "markdown", logicalName: "report.md", mediaType: "text/markdown",
    origin: "llm_declared", sessionId: session.id, sourcePath: "report.md",
  });
  const coordinator = new ReviewerAuditCoordinator(store, { run: async () => [] }, { quickBatchQuietMs: 500 });
  for (const [hash, origin] of [
    ["d".repeat(64), "user_upload"],
    ["e".repeat(64), "mcp_download"],
    ["f".repeat(64), "server_generated"],
    ["1".repeat(64), "legacy_auto"],
  ] as const) {
    const json = await store.createArtifactVersion({
      content: { hash, size: 2 }, kind: "dataset", logicalName: `${origin}.json`, mediaType: "application/json",
      origin, sessionId: session.id, sourcePath: `${origin}.json`,
    });
    assert.equal(await coordinator.enqueueArtifactVersion({
      artifactVersionId: json.version.id,
      contentHash: json.version.content.hash,
      mediaType: json.version.mediaType,
      sessionId: session.id,
    }), undefined, `${origin} JSON is not an automatic candidate`);
  }
  const task = await coordinator.enqueueManual(session.id, "manual-undeclared-json");
  assert.deepEqual(task.artifactVersionIds, [report.version.id]);
  await coordinator.cancelSession(session.id);
});

test("manual JSON-only review at Deep Session level queues Quick without Deep credentials", async (context) => {
  const dataDir = resolve(process.cwd(), ".tmp", `reviewer-json-manual-${Date.now()}-${process.pid}`);
  await mkdir(dataDir, { recursive: true });
  context.after(() => removeDataDir(dataDir));
  const store = new SessionStore(dataDir);
  await store.load();
  const project = await store.createProject("Reviewer JSON manual");
  const session = await store.createSession(project.id, "Audit", {}, {}, { allowUnconfiguredModel: true });
  await store.updateReviewerSpecialistSettings({ enabled: true });
  await store.updateSessionReviewerSpecialistSettings(session.id, { automaticReviewEnabled: false, level: "deep" });
  const report = await store.createArtifactVersion({
    content: { hash: "2".repeat(64), size: 2 }, kind: "json", logicalName: "deliverable.json", mediaType: "application/json",
    origin: "llm_declared", sessionId: session.id, sourcePath: "deliverable.json",
  });
  const originalEnsure = store.ensureSecretKey.bind(store);
  let secretKeyReads = 0;
  store.ensureSecretKey = async () => {
    secretKeyReads += 1;
    return await originalEnsure();
  };
  const reviewed: ReviewerAuditTask[] = [];
  const coordinator = new ReviewerAuditCoordinator(store, {
    run: async (task) => {
      reviewed.push(task);
      return [];
    },
  }, { quickBatchQuietMs: 0 });
  const task = await coordinator.enqueueManual(session.id, "manual-json-only");
  assert.equal(task.reviewLevel, "quick");
  assert.deepEqual(task.artifactVersionIds, [report.version.id]);
  await waitFor(async () => (await store.listReviewerAuditTasks(session.id))[0]?.status === "completed");
  assert.equal(reviewed[0]?.reviewLevel, "quick");
  assert.equal(secretKeyReads, 0, "a Quick JSON-only manual review never resolves Deep credentials");
  coordinator.close();
});

test("manual mixed review keeps narrative Deep and includes declared JSON Quick candidate", async (context) => {
  const dataDir = resolve(process.cwd(), ".tmp", `reviewer-json-mixed-${Date.now()}-${process.pid}`);
  await mkdir(dataDir, { recursive: true });
  context.after(() => removeDataDir(dataDir));
  const store = new SessionStore(dataDir);
  await store.load();
  const project = await store.createProject("Reviewer JSON mixed");
  const session = await store.createSession(project.id, "Audit", {}, {}, { allowUnconfiguredModel: true });
  await store.updateReviewerSpecialistSettings({ enabled: true });
  await store.updateSessionReviewerSpecialistSettings(session.id, { automaticReviewEnabled: false, level: "deep" });
  const report = await store.createArtifactVersion({
    content: { hash: "3".repeat(64), size: 1 }, kind: "markdown", logicalName: "narrative.md", mediaType: "text/markdown",
    origin: "llm_declared", sessionId: session.id, sourcePath: "narrative.md",
  });
  const json = await store.createArtifactVersion({
    content: { hash: "4".repeat(64), size: 2 }, kind: "json", logicalName: "summary.json", mediaType: "application/json",
    origin: "llm_declared", sessionId: session.id, sourcePath: "summary.json",
  });
  const undeclared = await store.createArtifactVersion({
    content: { hash: "5".repeat(64), size: 2 }, kind: "json", logicalName: "intermediate.json", mediaType: "application/json",
    origin: "server_generated", sessionId: session.id, sourcePath: "intermediate.json",
  });
  const coordinator = new ReviewerAuditCoordinator(store, { run: async () => [] }, { quickBatchQuietMs: 500 });
  const task = await coordinator.enqueueManual(session.id, "manual-mixed");
  assert.equal(task.reviewLevel, "deep");
  assert.deepEqual(new Set(task.artifactVersionIds), new Set([report.version.id, json.version.id]));
  assert.ok(!task.artifactVersionIds.includes(undeclared.version.id));
  await coordinator.cancelSession(session.id);
});

test("Session automatic-review settings skip background work but set the manual review level", async (context) => {
  const dataDir = resolve(process.cwd(), ".tmp", `reviewer-session-settings-${Date.now()}-${process.pid}`);
  await mkdir(dataDir, { recursive: true });
  context.after(() => removeDataDir(dataDir));
  const store = new SessionStore(dataDir);
  await store.load();
  const project = await store.createProject("Reviewer Session settings");
  const session = await store.createSession(project.id, "Audit", {}, {}, { allowUnconfiguredModel: true });
  await store.updateReviewerSpecialistSettings({ enabled: true });
  await store.updateSessionReviewerSpecialistSettings(session.id, {
    automaticReviewEnabled: false,
    level: "deep",
  });
  const report = await store.createArtifactVersion({
    content: { hash: "e".repeat(64), size: 1 }, kind: "markdown", logicalName: "report.md", mediaType: "text/markdown",
    origin: "llm_declared", sessionId: session.id, sourcePath: "report.md",
  });
  const coordinator = new ReviewerAuditCoordinator(store, { run: async () => [] }, { quickBatchQuietMs: 0 });
  assert.equal(await coordinator.enqueueArtifactVersion({
    artifactVersionId: report.version.id,
    contentHash: report.version.content.hash,
    mediaType: report.version.mediaType,
    sessionId: session.id,
  }), undefined);
  const manual = await coordinator.enqueueManual(session.id, "manual-session-level");
  assert.equal(manual.reviewLevel, "deep");
  await coordinator.cancelSession(session.id);
});

test("cancelling a quiet-window batch before Session deletion prevents a later drain", async (context) => {
  const dataDir = resolve(process.cwd(), ".tmp", `reviewer-stop-batch-${Date.now()}-${process.pid}`);
  await mkdir(dataDir, { recursive: true });
  context.after(() => removeDataDir(dataDir));
  const store = new SessionStore(dataDir);
  await store.load();
  const project = await store.createProject("Reviewer stop batch");
  const session = await store.createSession(project.id, "Audit", {}, {}, { allowUnconfiguredModel: true });
  await store.updateReviewerSpecialistSettings({ enabled: true });
  const generated = await store.createArtifactVersion({
    content: { hash: "1".repeat(64), size: 1 }, kind: "markdown", logicalName: "result.md", mediaType: "text/markdown",
    origin: "llm_declared", sessionId: session.id, sourcePath: "result.md",
  });
  let executions = 0;
  const coordinator = new ReviewerAuditCoordinator(store, {
    run: async () => { executions += 1; return []; },
  }, { quickBatchQuietMs: 500 });
  const task = await coordinator.enqueueArtifactVersion({ artifactVersionId: generated.version.id, contentHash: generated.version.content.hash, mediaType: generated.version.mediaType, sessionId: session.id });
  assert.ok(task);
  assert.equal(await coordinator.cancelSession(session.id), true);
  assert.equal((await store.listReviewerAuditTasks(session.id))[0]?.status, "cancelled");
  await store.deleteSession(session.id, session.id);
  await store.whenDeletionsSettle();
  await new Promise((resolveWait) => setTimeout(resolveWait, 550));
  assert.equal(executions, 0);
});

test("Stop review settles a stale running checkpoint after its task has already failed", async (context) => {
  const dataDir = resolve(process.cwd(), ".tmp", `reviewer-stop-stale-${Date.now()}-${process.pid}`);
  await mkdir(dataDir, { recursive: true });
  context.after(() => removeDataDir(dataDir));
  const store = new SessionStore(dataDir);
  await store.load();
  const project = await store.createProject("Reviewer stale stop");
  const session = await store.createSession(project.id, "Audit", {}, {}, { allowUnconfiguredModel: true });
  await store.updateReviewerSpecialistSettings({ enabled: true });
  const report = await store.createArtifactVersion({
    content: { hash: "f".repeat(64), size: 1 }, kind: "markdown", logicalName: "report.md", mediaType: "text/markdown",
    origin: "llm_declared", sessionId: session.id, sourcePath: "report.md",
  });
  const coordinator = new ReviewerAuditCoordinator(store, { run: async () => { throw new Error("Reviewer model is unavailable"); } }, { quickBatchQuietMs: 0 });
  const task = await coordinator.enqueueArtifactVersion({
    artifactVersionId: report.version.id, contentHash: report.version.content.hash, mediaType: report.version.mediaType, sessionId: session.id,
  });
  assert.ok(task);
  // The failure path settles the task first and repairs the checkpoint after,
  // so waiting on the task status alone would leave that later write racing the
  // reads below. Wait for the checkpoint, which this path writes last.
  await waitFor(async () => (await store.getSessionDetail(session.id))
    ?.messages.find((message) => message.id === task.checkpointMessageId)?.reviewerCheckpoint?.status === "failed");
  assert.equal((await store.listReviewerAuditTasks(session.id))[0]?.status, "failed");

  // Simulate a checkpoint written by the old worker before this reconciliation
  // was deployed: Stop must repair the user-visible stale running card.
  await store.appendReviewerCheckpointMessage(session.id, "stale-running-checkpoint", "manual-review:stale-running-checkpoint");
  assert.equal(await coordinator.cancelSession(session.id), true);
  const repaired = (await store.getSessionDetail(session.id))?.messages.find((message) => message.id === "stale-running-checkpoint");
  assert.equal(repaired?.reviewerCheckpoint?.status, "failed");
  assert.equal(repaired?.reviewerCheckpoint?.error, "Review stopped because no active Reviewer task remained");
});

test("an automatic audit with no current report is silently superseded without checkpoint or feedback", async (context) => {
  const dataDir = resolve(process.cwd(), ".tmp", `reviewer-skip-stale-${Date.now()}-${process.pid}`);
  await mkdir(dataDir, { recursive: true });
  context.after(() => removeDataDir(dataDir));
  const store = new SessionStore(dataDir);
  await store.load();
  const project = await store.createProject("Reviewer stale automatic task");
  const session = await store.createSession(project.id, "Audit", {}, {}, { allowUnconfiguredModel: true });
  await store.updateReviewerSpecialistSettings({ enabled: true });
  const report = await store.createArtifactVersion({
    content: { hash: "c".repeat(64), size: 1 }, kind: "markdown", logicalName: "report.md", mediaType: "text/markdown",
    origin: "llm_declared", sessionId: session.id, sourcePath: "report.md",
  });
  const coordinator = new ReviewerAuditCoordinator(store, { run: async () => ({ skipped: true }) }, { quickBatchQuietMs: 0 });
  const task = await coordinator.enqueueArtifactVersion({
    artifactVersionId: report.version.id, contentHash: report.version.content.hash, mediaType: report.version.mediaType, sessionId: session.id,
  });
  assert.ok(task);
  // The skipped path settles the task and only then deletes the transient
  // checkpoint. Waiting on the task status alone would read the messages while
  // the card is still there; waiting on an empty message list alone passes
  // immediately, before the card is ever published. Require both, so the wait
  // ends only once the deletion this path writes last has landed.
  await waitFor(async () => (await store.listReviewerAuditTasks(session.id))[0]?.status === "superseded"
    && (await store.readMessages(session.id)).length === 0);
  assert.deepEqual(await store.listReviewFeedback(session.id), []);
});

test("automatic Deep audits wait for the lead Agent to be idle", async (context) => {
  const dataDir = resolve(process.cwd(), ".tmp", `reviewer-yield-main-${Date.now()}-${process.pid}`);
  await mkdir(dataDir, { recursive: true });
  context.after(() => removeDataDir(dataDir));
  const store = new SessionStore(dataDir);
  await store.load();
  const project = await store.createProject("Reviewer yields to lead");
  const session = await store.createSession(project.id, "Audit", {}, {}, { allowUnconfiguredModel: true });
  await store.updateReviewerSpecialistSettings({ enabled: true });
  await store.updateSessionReviewerSpecialistSettings(session.id, { automaticReviewEnabled: true, level: "deep" });
  const report = await store.createArtifactVersion({
    content: { hash: "d".repeat(64), size: 1 }, kind: "markdown", logicalName: "report.md", mediaType: "text/markdown",
    origin: "llm_declared", sessionId: session.id, sourcePath: "report.md",
  });
  let mainBusy = true;
  let executions = 0;
  const coordinator = new ReviewerAuditCoordinator(store, { run: async () => { executions += 1; return []; } }, {
    deepBatchQuietMs: 0,
    isMainAgentBusy: () => mainBusy,
    mainAgentBusyRetryMs: 10,
    quickBatchQuietMs: 0,
  });
  const task = await coordinator.enqueueArtifactVersion({
    artifactVersionId: report.version.id, contentHash: report.version.content.hash, mediaType: report.version.mediaType, sessionId: session.id,
  });
  assert.ok(task);
  await new Promise((resolveWait) => setTimeout(resolveWait, 30));
  assert.equal(executions, 0);
  assert.deepEqual(await store.readMessages(session.id), []);
  mainBusy = false;
  await waitFor(async () => (await store.listReviewerAuditTasks(session.id))[0]?.status === "completed");
  assert.equal(executions, 1);
});

test("automatic Quick audits run after the quiet window while the lead Agent is busy", async (context) => {
  const dataDir = resolve(process.cwd(), ".tmp", `reviewer-quick-parallel-${Date.now()}-${process.pid}`);
  await mkdir(dataDir, { recursive: true });
  context.after(() => rm(dataDir, { force: true, recursive: true }));
  const store = new SessionStore(dataDir);
  await store.load();
  const project = await store.createProject("Reviewer Quick parallel");
  const session = await store.createSession(project.id, "Audit", {}, {}, { allowUnconfiguredModel: true });
  await store.updateReviewerSpecialistSettings({ enabled: true });
  const report = await store.createArtifactVersion({
    content: { hash: "a".repeat(64), size: 1 }, kind: "markdown", logicalName: "report.md", mediaType: "text/markdown",
    origin: "llm_declared", sessionId: session.id, sourcePath: "report.md",
  });
  let executions = 0;
  const coordinator = new ReviewerAuditCoordinator(store, { run: async () => { executions += 1; return []; } }, {
    isMainAgentBusy: () => true,
    quickBatchQuietMs: 0,
  });
  const task = await coordinator.enqueueArtifactVersion({
    artifactVersionId: report.version.id, contentHash: report.version.content.hash, mediaType: report.version.mediaType, sessionId: session.id,
  });
  assert.equal(task?.reviewLevel, "quick");
  await waitFor(async () => (await store.listReviewerAuditTasks(session.id))[0]?.status === "completed");
  assert.equal(executions, 1);
});

test("automatic audits share one process-wide background lane", async (context) => {
  const dataDir = resolve(process.cwd(), ".tmp", `reviewer-global-lane-${Date.now()}-${process.pid}`);
  await mkdir(dataDir, { recursive: true });
  context.after(() => removeDataDir(dataDir));
  const store = new SessionStore(dataDir);
  await store.load();
  const project = await store.createProject("Reviewer global lane");
  const firstSession = await store.createSession(project.id, "First", {}, {}, { allowUnconfiguredModel: true });
  const secondSession = await store.createSession(project.id, "Second", {}, {}, { allowUnconfiguredModel: true });
  await store.updateReviewerSpecialistSettings({ enabled: true });
  await store.updateSessionReviewerSpecialistSettings(firstSession.id, { automaticReviewEnabled: true, level: "deep" });
  await store.updateSessionReviewerSpecialistSettings(secondSession.id, { automaticReviewEnabled: true, level: "deep" });
  const first = await store.createArtifactVersion({
    content: { hash: "e".repeat(64), size: 1 }, kind: "markdown", logicalName: "first.md", mediaType: "text/markdown",
    origin: "llm_declared", sessionId: firstSession.id, sourcePath: "first.md",
  });
  const second = await store.createArtifactVersion({
    content: { hash: "f".repeat(64), size: 1 }, kind: "markdown", logicalName: "second.md", mediaType: "text/markdown",
    origin: "llm_declared", sessionId: secondSession.id, sourcePath: "second.md",
  });
  let release!: () => void;
  const gate = new Promise<void>((resolveGate) => { release = resolveGate; });
  let executions = 0;
  const coordinator = new ReviewerAuditCoordinator(store, {
    run: async () => {
      executions += 1;
      if (executions === 1) await gate;
      return [];
    },
  }, { deepBatchQuietMs: 0, mainAgentBusyRetryMs: 10, quickBatchQuietMs: 0 });
  await coordinator.enqueueArtifactVersion({ artifactVersionId: first.version.id, contentHash: first.version.content.hash, mediaType: first.version.mediaType, sessionId: firstSession.id });
  await coordinator.enqueueArtifactVersion({ artifactVersionId: second.version.id, contentHash: second.version.content.hash, mediaType: second.version.mediaType, sessionId: secondSession.id });
  // Both enqueues schedule their own drain, so either Session can win the
  // process-wide lane. The guarantee under test is that only one automatic task
  // runs at a time, not which one goes first — keying the wait on firstSession
  // deadlocks whenever secondSession wins and parks on the gate.
  const runningStatuses = async (): Promise<string[]> => [
    ...await store.listReviewerAuditTasks(firstSession.id),
    ...await store.listReviewerAuditTasks(secondSession.id),
  ].filter((task) => task.status === "running").map((task) => task.status);
  await waitFor(async () => (await runningStatuses()).length > 0);
  await new Promise((resolveWait) => setTimeout(resolveWait, 30));
  assert.equal(executions, 1);
  assert.equal((await runningStatuses()).length, 1, "the shared lane admits one automatic task at a time");
  release();
  await waitFor(async () => (await store.listReviewerAuditTasks(firstSession.id))[0]?.status === "completed"
    && (await store.listReviewerAuditTasks(secondSession.id))[0]?.status === "completed");
  assert.equal(executions, 2);
});

test("the Deep cooldown is applied once to the next automatic batch", async (context) => {
  const dataDir = resolve(process.cwd(), ".tmp", `reviewer-deep-cooldown-${Date.now()}-${process.pid}`);
  await mkdir(dataDir, { recursive: true });
  context.after(() => removeDataDir(dataDir));
  const store = new SessionStore(dataDir);
  await store.load();
  const project = await store.createProject("Reviewer Deep cooldown");
  const session = await store.createSession(project.id, "Audit", {}, {}, { allowUnconfiguredModel: true });
  await store.updateReviewerSpecialistSettings({ enabled: true });
  await store.updateSessionReviewerSpecialistSettings(session.id, {
    automaticReviewEnabled: true,
    level: "deep",
  });
  const first = await store.createArtifactVersion({
    content: { hash: "2".repeat(64), size: 1 }, kind: "markdown", logicalName: "first.md", mediaType: "text/markdown",
    origin: "llm_declared", sessionId: session.id, sourcePath: "first.md",
  });
  const second = await store.createArtifactVersion({
    content: { hash: "3".repeat(64), size: 1 }, kind: "markdown", logicalName: "second.md", mediaType: "text/markdown",
    origin: "llm_declared", sessionId: session.id, sourcePath: "second.md",
  });
  const coordinator = new ReviewerAuditCoordinator(store, { run: async () => [] }, {
    deepAutomaticCooldownMs: 200,
    deepBatchQuietMs: 0,
  });
  const firstTask = await coordinator.enqueueArtifactVersion({ artifactVersionId: first.version.id, contentHash: first.version.content.hash, mediaType: first.version.mediaType, sessionId: session.id });
  assert.ok(firstTask);
  await waitFor(async () => (await store.listReviewerAuditTasks(session.id)).find((task) => task.id === firstTask.id)?.status === "completed");
  const completed = (await store.listReviewerAuditTasks(session.id)).find((task) => task.id === firstTask.id);
  assert.ok(completed?.finishedAt);
  const completedAt = new Date(completed.finishedAt).getTime();
  // The cooldown is anchored to persisted completion, not how quickly this
  // machine can enqueue/write the next task. Freeze only Date so slow I/O
  // cannot exhaust a 200 ms cooldown before its deadline is asserted.
  context.mock.timers.enable({ apis: ["Date"], now: completedAt + 1 });
  try {
    const nextTask = await coordinator.enqueueArtifactVersion({ artifactVersionId: second.version.id, contentHash: second.version.content.hash, mediaType: second.version.mediaType, sessionId: session.id });
    assert.ok(nextTask?.notBefore);
    assert.equal(new Date(nextTask.notBefore).getTime(), completedAt + 200,
      "cooldown is applied exactly once from the preceding Deep completion");
    assert.equal((await store.listReviewerAuditTasks(session.id)).find((task) => task.id === nextTask.id)?.status, "queued");
  } finally {
    try { await coordinator.cancelSession(session.id); }
    finally { context.mock.timers.reset(); }
  }
});


test("automatic review records a visible skipped checkpoint when globally disabled", async (context) => {
  const dataDir = resolve(process.cwd(), ".tmp", `reviewer-disabled-${Date.now()}-${process.pid}`);
  context.after(() => removeDataDir(dataDir));
  const store = new SessionStore(dataDir);
  await store.load();
  await store.updateReviewerSpecialistSettings({ enabled: false });
  const project = await store.createProject("Disabled Reviewer");
  const session = await store.createSession(project.id, "Report", {}, {}, { allowUnconfiguredModel: true });
  const report = await store.createArtifactVersion({
    content: { hash: "d".repeat(64), size: 1 }, kind: "markdown", logicalName: "report.md", mediaType: "text/markdown",
    origin: "llm_declared", sessionId: session.id, sourcePath: "report.md",
  });
  let executions = 0;
  const coordinator = new ReviewerAuditCoordinator(store, { run: async () => { executions++; return []; } }, { quickBatchQuietMs: 0 });
  const task = await coordinator.enqueueArtifactVersion({
    artifactVersionId: report.version.id, contentHash: report.version.content.hash, mediaType: report.version.mediaType, sessionId: session.id,
  });
  assert.ok(task);
  await waitFor(async () => {
    const [detail, tasks] = await Promise.all([
      store.getSessionDetail(session.id),
      store.listReviewerAuditTasks(session.id),
    ]);
    const checkpointSkipped = detail?.messages.some((message) =>
      message.id === task.checkpointMessageId && message.reviewerCheckpoint?.status === "skipped") ?? false;
    const taskSkipped = tasks.some((item) => item.id === task.id && item.status === "skipped");
    return checkpointSkipped && taskSkipped;
  });
  const checkpoint = (await store.getSessionDetail(session.id))!.messages.find((message) => message.id === task.checkpointMessageId)!;
  assert.equal(checkpoint.reviewerCheckpoint!.error, undefined);
  assert.match(checkpoint.content, /Automatic review skipped: Reviewer Specialist is off/);
  assert.equal(executions, 0);
  const settled = (await store.listReviewerAuditTasks(session.id))[0];
  assert.ok(settled);
  assert.equal(settled.status, "skipped");
  assert.equal(settled.skipReason, "specialist_disabled");
  assert.equal(checkpoint.reviewerCheckpoint!.skipReason, "specialist_disabled");
  assert.equal(settled.errorSummary, undefined);
  assert.deepEqual(await store.listArtifactReviews(session.id), []);
  assert.deepEqual(await store.listReviewFeedback(session.id), []);
  await store.updateSessionReviewerSpecialistSettings(session.id, { automaticReviewEnabled: false, level: "quick" });
  assert.equal(await coordinator.enqueueArtifactVersion({
    artifactVersionId: report.version.id, contentHash: report.version.content.hash, mediaType: report.version.mediaType, sessionId: session.id,
  }), undefined, "an explicit session opt-out does not schedule a review");
});

// [F5] Restart shape for the scheduled deep audit. The drain that `resume()`
// schedules runs OUTSIDE any HTTP request, so the dispatcher's secret-surface
// guard never covers it; the drain resolves the key itself, immediately
// before execution and only for deep audits (quick is a local CAS check).
// This test pins that on the exact restart shape: a data dir with ciphertext,
// a fresh store whose key is lazy again, and a queued deep audit waiting to
// drain.
test("a restart-scheduled deep drain resolves the key inside the drain and completes after a reload", async (context) => {
  const dataDir = resolve(process.cwd(), ".tmp", `reviewer-resume-secret-${Date.now()}-${process.pid}`);
  await mkdir(dataDir, { recursive: true });
  context.after(() => removeDataDir(dataDir));
  const store = new SessionStore(dataDir);
  await store.load();
  // A model with a token persists ciphertext — the returning-user data-dir
  // shape the lazy key design targets.
  const apiToken = `sk-resume-${randomUUID()}`;
  const model = await store.createModel({
    name: "Deep model", model: "deep-model", baseUrl: "https://deep.example/v1",
    apiToken,
  });
  const project = await store.createProject("Reviewer resume");
  const session = await store.createSession(project.id, "Audit", { modelId: model.id }, {}, { allowUnconfiguredModel: true });
  await store.updateReviewerSpecialistSettings({ enabled: true });
  await store.updateSessionReviewerSpecialistSettings(session.id, { automaticReviewEnabled: true, level: "deep" });
  const report = await store.createArtifactVersion({
    content: { hash: "f".repeat(64), size: 1 }, kind: "markdown", logicalName: "report.md", mediaType: "text/markdown",
    origin: "llm_declared", sessionId: session.id, sourcePath: "report.md",
  });
  // Enqueue but never let it drain: a busy main agent keeps the deep audit
  // queued, exactly the state a restart can find persisted on disk.
  const coordinator = new ReviewerAuditCoordinator(store, { run: async () => { throw new Error("must not run before resume"); } }, {
    deepBatchQuietMs: 0,
    isMainAgentBusy: () => true,
    mainAgentBusyRetryMs: 60_000,
    quickBatchQuietMs: 0,
  });
  const task = await coordinator.enqueueArtifactVersion({
    artifactVersionId: report.version.id, contentHash: report.version.content.hash, mediaType: report.version.mediaType, sessionId: session.id,
  });
  assert.ok(task);
  assert.equal(task.reviewLevel, "deep");
  await new Promise((resolveWait) => setTimeout(resolveWait, 30));
  assert.equal((await store.listReviewerAuditTasks(session.id)).find((item) => item.id === task.id)?.status, "queued");
  await store.whenWritesSettle();
  store.close();
  // Restart: a fresh store over the same data dir has NO resolved key (lazy).
  const reopened = new SessionStore(dataDir);
  await reopened.load();
  let executions = 0;
  let tokenAtRun: string | undefined;
  const restarted = new ReviewerAuditCoordinator(reopened, {
    run: async (running: ReviewerAuditTask): Promise<ArtifactReviewRun[]> => {
      executions += 1;
      tokenAtRun = reopened.getModelApiToken(model.id);
      return [{
        artifactContentHash: report.version.content.hash,
        artifactId: report.artifact.id,
        artifactLogicalName: report.artifact.logicalName,
        artifactVersionId: report.version.id,
        checkpointId: running.id,
        createdAt: new Date().toISOString(),
        decision: "ACCEPT_AND_PROCEED",
        finishedAt: new Date().toISOString(),
        findings: [],
        id: `review-${running.id}`,
        reviewerSpecialistVersion: "test",
        reviewLevel: "deep",
        sessionId: running.sessionId,
        status: "completed",
        toolCallId: running.toolCallId,
      }];
    },
  }, {
    deepBatchQuietMs: 0,
    quickBatchQuietMs: 0,
  });
  // Resume re-queues the persisted task and schedules the drain. Without the
  // ensureSecretKey() inside the drain's deep branch, the synchronous token
  // read throws "Model credential storage is not initialized" and the task
  // fails — with the resolution in the drain instead of resume(), the boot
  // path stays key-free and only this task pays the resolution.
  await restarted.resume();
  await waitFor(async () => (await reopened.listReviewerAuditTasks(session.id))
    .find((item) => item.id === task.id)?.status === "completed");
  assert.equal(executions, 1);
  assert.equal(tokenAtRun, apiToken, "token is readable at drain time — the key was resolved");
  reopened.close();
});


// [F5] The resolution must stay gated on the actual consumer. A restart with
// NOTHING pending (the common boot: no queued or running audit) must leave
// the key unresolved — no boot-time model_secret_key_resolved — so the
// DPAPI unwrap stays out of the boot window that W33/W34/W37 took it out of.
// The store exposes the resolved state through the synchronous token read:
// an unresolved key throws "not initialized" instead of answering.
test("resume with nothing pending leaves the model-secret key unresolved", async (context) => {
  const dataDir = resolve(process.cwd(), ".tmp", `reviewer-resume-idle-${Date.now()}-${process.pid}`);
  await mkdir(dataDir, { recursive: true });
  context.after(() => removeDataDir(dataDir));
  const store = new SessionStore(dataDir);
  await store.load();
  // Ciphertext exists (returning-user shape) but no session, no task.
  const model = await store.createModel({
    name: "Idle model", model: "idle-model", baseUrl: "https://idle.example/v1",
    apiToken: `sk-idle-${randomUUID()}`,
  });
  await store.whenWritesSettle();
  store.close();
  const reopened = new SessionStore(dataDir);
  await reopened.load();
  const coordinator = new ReviewerAuditCoordinator(reopened, {
    run: async () => { throw new Error("nothing may run when nothing is pending"); },
  }, { quickBatchQuietMs: 0 });
  await coordinator.resume();
  // The key is still lazy: a synchronous token read throws instead of
  // answering, proving resume() did not resolve it. (The laziness itself is
  // the W33/W34 contract; this pins that resume adds no eager resolution.)
  assert.throws(() => reopened.getModelApiToken(model.id), /not initialized/u,
    "resume with no pending work must not resolve the key");
  reopened.close();
});

// [F5] An unreadable key (copied from another account) must cost only the
// deep audit that needs it: the task fails with the diagnosis, the drain
// settles, and the coordinator — standing in for the API process — keeps
// serving instead of throwing out of resume(). Before the gated placement,
// an eager resume() resolution made the ready chain itself fail, answering
// 503 on every route over a background feature.
test("an unreadable key fails only the pending deep audit, not the resume", async (context) => {
  const dataDir = resolve(process.cwd(), ".tmp", `reviewer-resume-corrupt-${Date.now()}-${process.pid}`);
  await mkdir(dataDir, { recursive: true });
  context.after(() => removeDataDir(dataDir));
  const store = new SessionStore(dataDir);
  await store.load();
  const project = await store.createProject("Reviewer corrupt");
  const session = await store.createSession(project.id, "Audit", {}, {}, { allowUnconfiguredModel: true });
  await store.updateReviewerSpecialistSettings({ enabled: true });
  await store.updateSessionReviewerSpecialistSettings(session.id, { automaticReviewEnabled: true, level: "deep" });
  const report = await store.createArtifactVersion({
    content: { hash: "e".repeat(64), size: 1 }, kind: "markdown", logicalName: "report.md", mediaType: "text/markdown",
    origin: "llm_declared", sessionId: session.id, sourcePath: "report.md",
  });
  const coordinator = new ReviewerAuditCoordinator(store, { run: async () => [] }, {
    deepBatchQuietMs: 0,
    isMainAgentBusy: () => true,
    mainAgentBusyRetryMs: 60_000,
    quickBatchQuietMs: 0,
  });
  const task = await coordinator.enqueueArtifactVersion({
    artifactVersionId: report.version.id, contentHash: report.version.content.hash, mediaType: report.version.mediaType, sessionId: session.id,
  });
  assert.ok(task);
  assert.equal(task.reviewLevel, "deep");
  await new Promise((resolveWait) => setTimeout(resolveWait, 30));
  await store.whenWritesSettle();
  store.close();
  const reopened = new SessionStore(dataDir);
  await reopened.load();
  let executions = 0;
  // [F5] A key that cannot be unwrapped (copied from another Windows
  // account) is simulated by rejecting the resolution: an unreadable file
  // cannot be staged inside one process (the process-wide memo of a
  // successful earlier resolution would answer before the file is read),
  // and the DPAPI failure this stands for only exists on Windows. The
  // contract under test is the failure routing, not the failure origin.
  const diagnosis = "The stored model credential key cannot be decrypted; it may belong to a different Windows account or be corrupted";
  const realEnsure = reopened.ensureSecretKey.bind(reopened);
  let keyTouched = 0;
  reopened.ensureSecretKey = async () => {
    keyTouched += 1;
    throw new Error(diagnosis);
  };
  const restarted = new ReviewerAuditCoordinator(reopened, {
    run: async () => { executions += 1; return []; },
  }, { deepBatchQuietMs: 0, quickBatchQuietMs: 0 });
  // The contract: resume itself resolves (and rejects) nothing. It returns
  // cleanly; only the drain's deep branch touches the key, and only the
  // task fails — the API process keeps serving.
  await restarted.resume();
  assert.equal(keyTouched, 0, "resume must not touch the key");
  await waitFor(async () => (await reopened.listReviewerAuditTasks(session.id))
    .find((item) => item.id === task.id)?.status === "failed");
  assert.equal(executions, 0, "execution never ran: the credential read failed first");
  assert.ok(keyTouched >= 1, "the drain's deep branch attempted the resolution");
  const failed = (await reopened.listReviewerAuditTasks(session.id)).find((item) => item.id === task.id);
  assert.equal(failed?.errorSummary, diagnosis,
    "the task failure carries the key diagnosis verbatim");
  reopened.ensureSecretKey = realEnsure;
  reopened.close();
});

test("a manual review is taken before a waiting automatic batch", async (context) => {
  const dataDir = resolve(process.cwd(), ".tmp", `reviewer-priority-${Date.now()}-${process.pid}`);
  await mkdir(dataDir, { recursive: true });
  context.after(() => removeDataDir(dataDir));
  const store = new SessionStore(dataDir);
  await store.load();
  const project = await store.createProject("Reviewer priority");
  const session = await store.createSession(project.id, "Audit", {}, {}, { allowUnconfiguredModel: true });
  await store.updateReviewerSpecialistSettings({ enabled: true });
  const report = await store.createArtifactVersion({
    content: { hash: "7".repeat(64), size: 1 }, kind: "markdown", logicalName: "report.md", mediaType: "text/markdown",
    origin: "llm_declared", sessionId: session.id, sourcePath: "report.md",
  });
  const origins: string[] = [];
  const coordinator = new ReviewerAuditCoordinator(store, {
    run: async (task: ReviewerAuditTask) => { origins.push(task.origin); return []; },
  }, { quickBatchQuietMs: 1_000 });

  await coordinator.enqueueArtifactVersion({
    artifactVersionId: report.version.id,
    contentHash: report.version.content.hash,
    mediaType: report.version.mediaType,
    sessionId: session.id,
  });
  await coordinator.enqueueManual(session.id, "manual-priority");
  await waitFor(async () => origins.length > 0);
  assert.equal(origins[0], "manual", "the user's click is not queued behind a quiet-window batch");
  await coordinator.cancelSession(session.id);
});

function completedReview(task: ReviewerAuditTask, versionId: string, artifactId: string, logicalName: string): ArtifactReviewRun {
  return {
    artifactContentHash: "a".repeat(64),
    artifactId,
    artifactLogicalName: logicalName,
    artifactVersionId: versionId,
    checkpointId: task.id,
    createdAt: new Date().toISOString(),
    decision: "ACCEPT_AND_PROCEED",
    finishedAt: new Date().toISOString(),
    findings: [],
    id: `review-${task.id}`,
    reviewerSpecialistVersion: "test",
    reviewLevel: "quick",
    sessionId: task.sessionId,
    status: "completed",
    toolCallId: task.toolCallId,
  };
}

test("restart recovery re-queues an in-progress task and runs it", async (context) => {
  const dataDir = resolve(process.cwd(), ".tmp", `reviewer-restart-${Date.now()}-${process.pid}`);
  await mkdir(dataDir, { recursive: true });
  context.after(() => removeDataDir(dataDir));
  const store = new SessionStore(dataDir);
  await store.load();
  const project = await store.createProject("Reviewer restart");
  const session = await store.createSession(project.id, "Audit", {}, {}, { allowUnconfiguredModel: true });
  const report = await store.createArtifactVersion({
    content: { hash: "5".repeat(64), size: 1 }, kind: "markdown", logicalName: "report.md", mediaType: "text/markdown",
    origin: "llm_declared", sessionId: session.id, sourcePath: "report.md",
  });
  const checkpointMessageId = randomUUID();
  await store.createReviewerAuditTask({
    artifactVersionIds: [report.version.id],
    checkpointMessageId,
    createdAt: new Date().toISOString(),
    feedbackPolicy: "record",
    id: randomUUID(),
    inputFingerprint: "restart-fingerprint",
    origin: "manual",
    reviewLevel: "quick",
    sessionId: session.id,
    startedAt: new Date().toISOString(),
    status: "running",
    toolCallId: `manual-review:${checkpointMessageId}`,
  });

  let release!: () => void;
  const gate = new Promise<void>((resolveGate) => { release = resolveGate; });
  let started = false;
  let executions = 0;
  const coordinator = new ReviewerAuditCoordinator(store, {
    run: async (task: ReviewerAuditTask) => {
      started = true;
      executions += 1;
      await gate;
      return [completedReview(task, report.version.id, report.artifact.id, report.artifact.logicalName)];
    },
  });
  await coordinator.resume();
  await waitFor(async () => started);
  const requeued = (await store.listReviewerAuditTasks(session.id))[0]!;
  assert.equal(requeued.errorSummary, "Reviewer service restarted; audit re-queued safely.");
  release();
  await waitFor(async () => (await store.listReviewerAuditTasks(session.id))[0]?.status === "completed");
  assert.equal(executions, 1, "the recovered task runs exactly once");
  assert.equal((await store.listReviewerAuditTasks(session.id))[0]?.reviewIds?.length, 1);
});

test("restart recovery leaves a task queued until its saved notBefore time", async (context) => {
  const dataDir = resolve(process.cwd(), ".tmp", `reviewer-restart-notbefore-${Date.now()}-${process.pid}`);
  await mkdir(dataDir, { recursive: true });
  context.after(() => removeDataDir(dataDir));
  const store = new SessionStore(dataDir);
  await store.load();
  const project = await store.createProject("Reviewer restart notBefore");
  const session = await store.createSession(project.id, "Audit", {}, {}, { allowUnconfiguredModel: true });
  const report = await store.createArtifactVersion({
    content: { hash: "6".repeat(64), size: 1 }, kind: "markdown", logicalName: "report.md", mediaType: "text/markdown",
    origin: "llm_declared", sessionId: session.id, sourcePath: "report.md",
  });
  const checkpointMessageId = randomUUID();
  await store.createReviewerAuditTask({
    artifactVersionIds: [report.version.id],
    checkpointMessageId,
    createdAt: new Date().toISOString(),
    feedbackPolicy: "record",
    id: randomUUID(),
    inputFingerprint: "restart-notbefore-fingerprint",
    notBefore: new Date(Date.now() + 60_000).toISOString(),
    origin: "artifact_registered",
    reviewLevel: "quick",
    sessionId: session.id,
    status: "running",
    toolCallId: `automatic-review:${checkpointMessageId}`,
  });
  let executions = 0;
  const coordinator = new ReviewerAuditCoordinator(store, {
    run: async () => { executions += 1; return []; },
  });
  await coordinator.resume();
  await new Promise((resolveWait) => setTimeout(resolveWait, 80));
  const task = (await store.listReviewerAuditTasks(session.id))[0]!;
  assert.equal(executions, 0, "the persisted quiet window is not skipped by the restart");
  assert.equal(task.status, "queued");
  assert.equal(task.errorSummary, "Reviewer service restarted; audit re-queued safely.");
  await coordinator.cancelSession(session.id);
});

test("restart recovery settles a skipped task whose card was already published", async (context) => {
  const dataDir = resolve(process.cwd(), ".tmp", `reviewer-restart-skipped-${Date.now()}-${process.pid}`);
  await mkdir(dataDir, { recursive: true });
  context.after(() => removeDataDir(dataDir));
  const store = new SessionStore(dataDir);
  await store.load();
  const project = await store.createProject("Reviewer restart skipped");
  const session = await store.createSession(project.id, "Audit", {}, {}, { allowUnconfiguredModel: true });
  const report = await store.createArtifactVersion({
    content: { hash: "7".repeat(64), size: 1 }, kind: "markdown", logicalName: "report.md", mediaType: "text/markdown",
    origin: "llm_declared", sessionId: session.id, sourcePath: "report.md",
  });
  const checkpointMessageId = randomUUID();
  const toolCallId = `automatic-review:${checkpointMessageId}`;
  await store.appendReviewerCheckpointMessage(session.id, checkpointMessageId, toolCallId);
  await store.createReviewerAuditTask({
    artifactVersionIds: [report.version.id],
    checkpointMessageId,
    checkpointPublishedAt: new Date().toISOString(),
    createdAt: new Date().toISOString(),
    feedbackPolicy: "record",
    id: randomUUID(),
    inputFingerprint: "restart-skipped-fingerprint",
    origin: "artifact_registered",
    reviewLevel: "quick",
    sessionId: session.id,
    skipReason: "specialist_disabled",
    status: "skipped",
    toolCallId,
  });
  let executions = 0;
  const coordinator = new ReviewerAuditCoordinator(store, { run: async () => { executions += 1; return []; } });
  await coordinator.resume();
  assert.equal(executions, 0);
  const message = (await store.getSessionDetail(session.id))?.messages.find((item) => item.id === checkpointMessageId);
  assert.equal(message?.reviewerCheckpoint?.status, "skipped");
  assert.equal(message?.reviewerCheckpoint?.skipReason, "specialist_disabled");
  assert.match(message?.content ?? "", /Reviewer Specialist is off/u);
});

test("a read-only evidence Session never queues an automatic audit", async (context) => {
  const dataDir = resolve(process.cwd(), ".tmp", `reviewer-read-only-${Date.now()}-${process.pid}`);
  await mkdir(dataDir, { recursive: true });
  context.after(() => removeDataDir(dataDir));
  const store = new SessionStore(dataDir);
  await store.load();
  const project = await store.createProject("Reviewer read-only");
  const session = await store.createSession(project.id, "Imported snapshot", {}, {}, { allowUnconfiguredModel: true });
  const report = await store.createArtifactVersion({
    content: { hash: "8".repeat(64), size: 1 }, kind: "markdown", logicalName: "report.md", mediaType: "text/markdown",
    origin: "llm_declared", sessionId: session.id, sourcePath: "report.md",
  });
  await store.setResearchSnapshots([{
    sessionId: session.id,
    snapshot: {
      createdAt: new Date().toISOString(),
      operationId: randomUUID(),
      packageChecksum: "0".repeat(64),
      role: "imported_snapshot",
      sessionIds: [session.id],
      state: "importing",
    } as never,
  }]);
  let executions = 0;
  const coordinator = new ReviewerAuditCoordinator(store, { run: async () => { executions += 1; return []; } }, { quickBatchQuietMs: 0 });
  const task = await coordinator.enqueueArtifactVersion({
    artifactVersionId: report.version.id, contentHash: report.version.content.hash, mediaType: report.version.mediaType, sessionId: session.id,
  });
  assert.equal(task, undefined);
  await new Promise((resolveWait) => setTimeout(resolveWait, 40));
  assert.deepEqual(await store.listReviewerAuditTasks(session.id), []);
  assert.equal(executions, 0);
});

test("a drain that resumes after its Session is deleted exits silently", async (context) => {
  const dataDir = resolve(process.cwd(), ".tmp", `reviewer-deleted-${Date.now()}-${process.pid}`);
  await mkdir(dataDir, { recursive: true });
  context.after(() => removeDataDir(dataDir));
  const store = new SessionStore(dataDir);
  await store.load();
  const project = await store.createProject("Reviewer deleted");
  const session = await store.createSession(project.id, "Audit", {}, {}, { allowUnconfiguredModel: true });
  const report = await store.createArtifactVersion({
    content: { hash: "9".repeat(64), size: 1 }, kind: "markdown", logicalName: "report.md", mediaType: "text/markdown",
    origin: "llm_declared", sessionId: session.id, sourcePath: "report.md",
  });
  let release!: () => void;
  const gate = new Promise<void>((resolveGate) => { release = resolveGate; });
  let started = false;
  const coordinator = new ReviewerAuditCoordinator(store, {
    run: async () => {
      started = true;
      await gate;
      return [];
    },
  }, { quickBatchQuietMs: 0 });
  const task = await coordinator.enqueueArtifactVersion({
    artifactVersionId: report.version.id, contentHash: report.version.content.hash, mediaType: report.version.mediaType, sessionId: session.id,
  });
  assert.ok(task);
  await waitFor(async () => started);
  await store.deleteSession(session.id, session.id);
  release();
  // A rejection escaping here would fail this test as an unhandled rejection;
  // the coordinator is expected to treat the deleted Session as lifecycle churn.
  await new Promise((resolveWait) => setTimeout(resolveWait, 100));
  assert.equal(store.getSession(session.id), undefined);
});

test("enqueueManual reviews current-Session revisions of an Artifact created in another Session", async (context) => {
  const dataDir = resolve(process.cwd(), ".tmp", `reviewer-cross-session-${Date.now()}-${process.pid}`);
  await mkdir(dataDir, { recursive: true });
  context.after(() => removeDataDir(dataDir));
  const store = new SessionStore(dataDir);
  await store.load();
  const project = await store.createProject("Cross session");
  const prior = await store.createSession(project.id, "Prior", {}, {}, { allowUnconfiguredModel: true });
  const current = await store.createSession(project.id, "Current", {}, {}, { allowUnconfiguredModel: true });
  const v1 = await store.createArtifactVersion({
    content: { hash: "1".repeat(64), size: 10 }, kind: "markdown", logicalName: "report.md", mediaType: "text/markdown",
    origin: "llm_declared", sessionId: prior.id, sourcePath: "report.md",
  });
  const v2 = await store.createArtifactVersion({
    artifactId: v1.artifact.id, baseVersionId: v1.version.id,
    content: { hash: "2".repeat(64), size: 20 }, kind: "markdown", logicalName: "report.md", mediaType: "text/markdown",
    origin: "llm_declared", sessionId: current.id, sourcePath: "report.md",
  });
  const reviewed: string[][] = [];
  const coordinator = new ReviewerAuditCoordinator(store, {
    run: async (task) => {
      reviewed.push(task.artifactVersionIds);
      return [];
    },
  }, { quickBatchQuietMs: 0 });
  context.after(() => coordinator.close());
  await coordinator.enqueueManual(current.id, randomUUID());
  await waitFor(async () => reviewed.length === 1);
  assert.deepEqual(reviewed[0], [v2.version.id]);
});
