// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
//
// Licensed under the Apache License, Version 2.0 (the "License");
// you may not use this file except in compliance with the License.

import { createHash, randomUUID } from "node:crypto";
import { isEvidenceSessionReadOnly } from "@sciencediscovery/schema";

import type {
  ArtifactReviewRun,
  ReviewerAuditTask,
  ReviewerFeedbackPolicy,
  ReviewerSkipReason,
  ReviewerSpecialistLevel,
  ReviewFeedback,
  ScientificArtifactVersion,
  SessionReviewerSpecialistSettings,
} from "@sciencediscovery/schema";
import {
  cancelReviewerCheckpoints,
  isReviewerReportCandidate,
  isStructuredJsonMediaType,
  reviewerCheckpointPromptContent,
} from "@sciencediscovery/provenance";

import { SessionStore } from "../store.js";

const DEEP_AUTOMATIC_COOLDOWN_MS = 5 * 60_000;
const DEEP_BATCH_QUIET_MS = 2 * 60_000;
const QUICK_BATCH_QUIET_MS = 60_000;
const AUTOMATIC_RETRY_WHILE_MAIN_BUSY_MS = 15_000;
const READ_ONLY_FEEDBACK_POLICY: ReviewerFeedbackPolicy = "record";
const TERMINAL = new Set<ReviewerAuditTask["status"]>(["cancelled", "completed", "failed", "skipped", "superseded"]);

export type ReviewerAuditExecutionResult = ArtifactReviewRun[] | { skipped: true; skipReason?: ReviewerSkipReason };

export interface ReviewerAuditExecution {
  run(task: ReviewerAuditTask, signal: AbortSignal): Promise<ReviewerAuditExecutionResult>;
}

export interface ReviewerAuditScheduling {
  deepAutomaticCooldownMs?: number;
  deepBatchQuietMs?: number;
  /** Automatic audits are background work and must yield to a live lead Agent. */
  isMainAgentBusy?: (sessionId: string) => boolean | Promise<boolean>;
  mainAgentBusyRetryMs?: number;
  quickBatchQuietMs?: number;
}

function fingerprint(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

function taskToolCallId(origin: ReviewerAuditTask["origin"], taskId: string, checkpointMessageId: string): string {
  // Keep the pre-existing manual UI's optimistic checkpoint identity stable.
  return `${origin === "manual" ? "manual-review" : "automatic-review"}:${origin === "manual" ? checkpointMessageId : taskId}`;
}

/**
 * Durable, per-session Reviewer task scheduler. The scheduler deliberately
 * owns no HTTP response: artifact registration and manual clicks persist a
 * task, return immediately, and this worker does the expensive work later.
 */
export class ReviewerAuditCoordinator {
  private readonly active = new Map<string, AbortController>();
  private readonly activeSessions = new Map<string, string>();
  /** One automatic audit for the whole API process; manual review is not throttled here. */
  private automaticTaskId: string | undefined;
  private readonly draining = new Set<string>();
  /** A task admitted while drain is exiting must wake the next drain, not be dropped. */
  private readonly pendingWakeAt = new Map<string, number>();
  private readonly timers = new Map<string, ReturnType<typeof setTimeout>>();
  private closed = false;

  constructor(
    private readonly store: SessionStore,
    private readonly execution: ReviewerAuditExecution,
    private readonly scheduling: ReviewerAuditScheduling = {},
  ) {}

  /** Stop this process's worker without turning durable work into user cancellation. */
  close(): void {
    this.closed = true;
    for (const timer of this.timers.values()) clearTimeout(timer);
    this.timers.clear(); this.pendingWakeAt.clear();
    for (const controller of this.active.values()) controller.abort();
  }

  async enqueueManual(sessionId: string, messageId: string): Promise<ReviewerAuditTask> {
    if (!this.store.getReviewerSpecialistSettings().enabled) throw new Error("Reviewer Specialist is off");
    const sessionSettings = this.store.getSessionReviewerSpecialistSettings(sessionId);
    const versions = this.latestReportArtifactVersions(sessionId);
    // JSON-only manual review is a Quick structure pass even when the Session
    // level is Deep, so it must not require Deep model credentials. A mixed
    // review stays Deep for its narrative Artifacts and reviews JSON at Quick.
    const reviewLevel: ReviewerSpecialistLevel = versions.length
      && versions.every((version) => isStructuredJsonMediaType(version.mediaType))
      ? "quick"
      : sessionSettings.level;
    return await this.createTask({
      artifactVersionIds: versions.map((version) => version.id),
      checkpointMessageId: messageId,
      feedbackPolicy: READ_ONLY_FEEDBACK_POLICY,
      origin: "manual",
      reviewLevel,
      sessionId,
    }, true);
  }

  async enqueueArtifactVersion(input: {
    artifactVersionId: string;
    contentHash: string;
    mediaType: string;
    sessionId: string;
  }): Promise<ReviewerAuditTask | undefined> {
    if (isEvidenceSessionReadOnly(this.store.getSession(input.sessionId))) return undefined;
    const version = this.store.getArtifactVersion(input.sessionId, input.artifactVersionId);
    const artifact = version ? this.store.getArtifact(input.sessionId, version.artifactId) : undefined;
    // An upload is valuable provenance and graph input, but it is not a
    // platform-produced scientific conclusion. Reviewer Specialist is scoped
    // to readable report deliverables, never code or data intermediates.
    if (!version || !artifact || artifact.origin !== "llm_declared" || !isReviewerReportCandidate(artifact, version)) return undefined;
    const sourceRun = await this.artifactSourceRun(input.sessionId, version.turnId);
    const sessionSettings = sourceRun?.settingsSnapshot.sessionReviewer ?? this.store.getSessionReviewerSpecialistSettings(input.sessionId);
    if (!sessionSettings.automaticReviewEnabled) return undefined;
    // Declared report/deliverable JSON is always checked deterministically at
    // Quick. It must not spend a Deep model call merely because this Session
    // selected Deep.
    const reviewLevel: ReviewerSpecialistLevel = isStructuredJsonMediaType(version.mediaType)
      ? "quick"
      : sessionSettings.level;
    const tasks = await this.store.listReviewerAuditTasks(input.sessionId);
    const pending = tasks.find((task) => task.origin === "artifact_registered"
      && task.status === "queued" && !task.checkpointPublishedAt && task.sourceRunId === sourceRun?.id && task.reviewLevel === reviewLevel);
    if (pending) {
      const artifactVersionIds = this.mergeLatestArtifactVersions(input.sessionId, [
        ...pending.artifactVersionIds,
        input.artifactVersionId,
      ]);
      const notBefore = this.automaticNotBefore(input.sessionId, pending.reviewLevel, tasks);
      const updated = await this.store.updateReviewerAuditTask(input.sessionId, pending.id, {
        artifactVersionIds,
        inputFingerprint: this.automaticFingerprint(artifactVersionIds, pending.feedbackPolicy, pending.reviewLevel),
        notBefore,
      });
      this.scheduleAt(input.sessionId, new Date(notBefore).getTime());
      return updated;
    }
    const checkpointMessageId = randomUUID();
    const artifactVersionIds = [input.artifactVersionId];
    const task = await this.createTask({
      artifactVersionIds,
      checkpointMessageId,
      feedbackPolicy: READ_ONLY_FEEDBACK_POLICY,
      origin: "artifact_registered",
      reviewLevel,
      sessionId: input.sessionId,
      ...(sourceRun ? { sourceRunId: sourceRun.id } : {}),
    }, false, this.automaticNotBefore(input.sessionId, reviewLevel, tasks));
    return task;
  }

  async resume(): Promise<void> {
    if (this.closed) return;
    // [F5] No key resolution here. This method is a ready step, so an
    // unconditional `await this.store.ensureSecretKey()` would put the DPAPI
    // unwrap (~5s on Windows) back into the boot window that W33/W34/W37 took
    // it out of — on every launch, whether or not any audit is queued — and an
    // unreadable key would fail the ready chain itself, turning every route's
    // answer into 503 over a background feature. The drain resolves the key
    // instead, immediately before execution, and only for the deep audits
    // that actually read credentials (see drain); a resolution failure there
    // fails that one task and leaves the API serving.
    for (const project of this.store.listProjects()) {
      for (const session of this.store.listSessions(project.id, "all")) {
        if (isEvidenceSessionReadOnly(session)) continue;
        const tasks = await this.store.listReviewerAuditTasks(session.id);
        for (const task of tasks.filter((item) => item.status === "skipped" && item.checkpointPublishedAt)) {
          await this.settleSkippedCheckpoint(task);
        }
        for (const task of tasks.filter((item) => item.status === "running")) {
          await this.store.updateReviewerAuditTask(session.id, task.id, {
            errorSummary: "Reviewer service restarted; audit re-queued safely.",
            status: "queued",
          });
        }
        if (tasks.some((item) => item.status === "queued" || item.status === "running")) {
          // `drain` will respect the persisted notBefore timestamp, so restart
          // recovery never accidentally skips an automatic batch's quiet window.
          this.scheduleAt(session.id, Date.now());
        }
      }
    }
  }

  /** Drop this process's scheduled/active Reviewer work for a Session without
   *  any durable write. Deletion calls this when durable cancellation failed
   *  and the Session's records are gone, so no timer or worker wakes for it. */
  discardSession(sessionId: string): void {
    const scheduled = this.timers.get(sessionId);
    if (scheduled) clearTimeout(scheduled);
    this.timers.delete(sessionId);
    this.pendingWakeAt.delete(sessionId);
    for (const [taskId, controller] of this.active) {
      if (this.activeSessions.get(taskId) === sessionId) controller.abort();
    }
  }

  async cancelSession(sessionId: string): Promise<boolean> {
    this.discardSession(sessionId);
    const tasks = await this.store.listReviewerAuditTasks(sessionId);
    const activeTaskIds = new Set(tasks
      .filter((item) => item.status === "queued" || item.status === "running")
      .map((item) => item.id));
    const now = new Date().toISOString();
    for (const task of tasks.filter((item) => activeTaskIds.has(item.id))) {
      this.active.get(task.id)?.abort();
      await this.store.updateReviewerAuditTask(sessionId, task.id, {
        errorSummary: "Review cancelled by user",
        finishedAt: now,
        status: "cancelled",
      });
    }
    // Retains compatibility with explicit checkpoint calls issued by the main
    // Agent while remaining fully independent from the main Agent Stop path.
    const cancelledCheckpoint = cancelReviewerCheckpoints(sessionId);
    // A process restart or a failure before the execution callback can leave a
    // persisted checkpoint marked running after its durable task is terminal.
    // Treat it as cancellable UI work and reconcile it here, so Stop always
    // settles the card the researcher can still see.
    const detail = await this.store.getSessionDetail(sessionId);
    const runningCheckpoints = detail?.messages.filter((message) =>
      message.kind === "reviewer_checkpoint" && message.reviewerCheckpoint?.status === "running") ?? [];
    for (const checkpoint of runningCheckpoints) {
      const task = tasks.find((item) => item.checkpointMessageId === checkpoint.id);
      if (task?.status === "skipped") {
        await this.settleSkippedCheckpoint(task);
        continue;
      }
      const error = task?.status === "failed" && task.errorSummary
        ? task.errorSummary
        : activeTaskIds.has(task?.id ?? "")
          ? "Review cancelled by user"
          : "Review stopped because no active Reviewer task remained";
      await this.store.updateReviewerCheckpointMessage(sessionId, checkpoint.id, {
        content: reviewerCheckpointPromptContent([], error), error, status: "failed",
      });
    }
    return activeTaskIds.size > 0 || cancelledCheckpoint || runningCheckpoints.length > 0;
  }

  private latestReportArtifactVersions(sessionId: string): ScientificArtifactVersion[] {
    return this.store.listArtifacts(sessionId)
      .flatMap((artifact) => {
        const version = this.store.listArtifactVersions(sessionId, artifact.id)
          .filter((candidate) => candidate.sessionId === sessionId)
          .at(-1);
        return version && isReviewerReportCandidate(artifact, version) ? [version] : [];
      })
      .toSorted((left, right) => left.createdAt.localeCompare(right.createdAt));
  }

  private async createTask(input: {
    sourceRunId?: string;
    artifactVersionIds: string[];
    checkpointMessageId: string;
    feedbackPolicy: ReviewerFeedbackPolicy;
    origin: ReviewerAuditTask["origin"];
    reviewLevel: ReviewerSpecialistLevel;
    sessionId: string;
  }, publishCheckpoint: boolean, notBefore?: string): Promise<ReviewerAuditTask> {
    if (!input.artifactVersionIds.length) throw new Error("No report artifacts to review");
    const now = new Date().toISOString();
    const taskId = randomUUID();
    const inputFingerprint = input.origin === "artifact_registered"
      ? this.automaticFingerprint(input.artifactVersionIds, input.feedbackPolicy, input.reviewLevel)
      : fingerprint({
        artifactVersionIds: input.artifactVersionIds,
        feedbackPolicy: input.feedbackPolicy,
        manualRequest: input.checkpointMessageId,
        origin: input.origin,
        reviewLevel: input.reviewLevel,
        version: 1,
      });
    const task: ReviewerAuditTask = {
      ...(input.sourceRunId ? { sourceRunId: input.sourceRunId } : {}),
      artifactVersionIds: [...input.artifactVersionIds],
      checkpointMessageId: input.checkpointMessageId,
      createdAt: now,
      feedbackPolicy: input.feedbackPolicy,
      id: taskId,
      inputFingerprint,
      ...(notBefore ? { notBefore } : {}),
      origin: input.origin,
      reviewLevel: input.reviewLevel,
      sessionId: input.sessionId,
      status: "queued",
      toolCallId: taskToolCallId(input.origin, taskId, input.checkpointMessageId),
    };
    const persisted = await this.store.createReviewerAuditTask(task);
    if (persisted.id !== task.id) return persisted;
    if (publishCheckpoint) await this.publishCheckpoint(task);
    this.scheduleAt(input.sessionId, notBefore ? new Date(notBefore).getTime() : Date.now());
    return task;
  }

  private automaticFingerprint(
    artifactVersionIds: string[],
    feedbackPolicy: ReviewerFeedbackPolicy,
    reviewLevel: ReviewerSpecialistLevel,
  ): string {
    return fingerprint({ artifactVersionIds, feedbackPolicy, origin: "artifact_registered", reviewLevel, version: 2 });
  }

  private automaticNotBefore(
    sessionId: string,
    reviewLevel: ReviewerSpecialistLevel,
    tasks: ReviewerAuditTask[],
  ): string {
    const quietMs = reviewLevel === "deep"
      ? this.scheduling.deepBatchQuietMs ?? DEEP_BATCH_QUIET_MS
      : this.scheduling.quickBatchQuietMs ?? QUICK_BATCH_QUIET_MS;
    let earliest = Date.now() + quietMs;
    if (reviewLevel === "deep") {
      const latestDeep = tasks.filter((task) => task.origin === "artifact_registered" && task.reviewLevel === "deep"
        && task.status === "completed" && task.finishedAt)
        .toSorted((left, right) => (right.finishedAt ?? "").localeCompare(left.finishedAt ?? ""))[0];
      if (latestDeep?.finishedAt) {
        earliest = Math.max(earliest, new Date(latestDeep.finishedAt).getTime()
          + (this.scheduling.deepAutomaticCooldownMs ?? DEEP_AUTOMATIC_COOLDOWN_MS));
      }
    }
    return new Date(earliest).toISOString();
  }

  private mergeLatestArtifactVersions(sessionId: string, versionIds: string[]): string[] {
    const latestByArtifactId = new Map<string, string>();
    for (const versionId of versionIds) {
      const version = this.store.getArtifactVersion(sessionId, versionId);
      const artifact = version ? this.store.getArtifact(sessionId, version.artifactId) : undefined;
      if (version && artifact && isReviewerReportCandidate(artifact, version)) latestByArtifactId.set(version.artifactId, version.id);
    }
    return [...latestByArtifactId.values()].toSorted((left, right) =>
      (this.store.getArtifactVersion(sessionId, left)?.createdAt ?? "")
        .localeCompare(this.store.getArtifactVersion(sessionId, right)?.createdAt ?? ""));
  }

  private async publishCheckpoint(task: ReviewerAuditTask): Promise<ReviewerAuditTask> {
    if (task.checkpointPublishedAt) return task;
    await this.store.appendReviewerCheckpointMessage(task.sessionId, task.checkpointMessageId, task.toolCallId);
    return await this.store.updateReviewerAuditTask(task.sessionId, task.id, {
      checkpointPublishedAt: new Date().toISOString(),
    });
  }

  private async settleSkippedCheckpoint(task: ReviewerAuditTask): Promise<void> {
    const content = task.skipReason === "specialist_disabled"
      ? "Automatic review skipped: Reviewer Specialist is off in System configuration → Specialists."
      : task.skipReason === "automatic_review_disabled"
        ? "Automatic review skipped: automatic review was turned off for this session."
        : "Automatic review skipped: no review was performed.";
    await this.store.updateReviewerCheckpointMessage(task.sessionId, task.checkpointMessageId, {
      content, skipReason: task.skipReason, status: "skipped",
    });
  }

  private async skipTask(task: ReviewerAuditTask, skipReason: ReviewerSkipReason): Promise<void> {
    await this.publishCheckpoint(task);
    // Publish the checkpoint before the observable terminal task state, just
    // like completion. Readers use that state as the durable handoff barrier;
    // exposing it first lets them observe a skipped task with a running card.
    await this.settleSkippedCheckpoint({ ...task, skipReason });
    await this.store.updateReviewerAuditTask(task.sessionId, task.id, {
      finishedAt: new Date().toISOString(), skipReason, status: "skipped",
    });
  }

  private scheduleAt(sessionId: string, dueAt: number): void {
    if (this.closed) return;
    if (this.draining.has(sessionId)) {
      const pending = this.pendingWakeAt.get(sessionId);
      if (pending === undefined || dueAt < pending) this.pendingWakeAt.set(sessionId, dueAt);
      return;
    }
    const existing = this.timers.get(sessionId);
    if (existing) clearTimeout(existing);
    const timer = setTimeout(() => {
      this.timers.delete(sessionId);
      void this.drain(sessionId);
    }, Math.max(0, dueAt - Date.now()));
    this.timers.set(sessionId, timer);
  }

  private async drain(sessionId: string): Promise<void> {
    if (this.closed || this.draining.has(sessionId)) return;
    this.draining.add(sessionId);
    let delayedUntil: number | undefined;
    try {
      while (!this.closed) {
        const queued = (await this.store.listReviewerAuditTasks(sessionId))
          .filter((item) => item.status === "queued")
          .toSorted((left, right) => left.createdAt.localeCompare(right.createdAt))[0];
        if (this.closed || !queued) return;
        const ready = (await this.store.listReviewerAuditTasks(sessionId))
          .filter((item) => item.status === "queued" && (!item.notBefore || new Date(item.notBefore).getTime() <= Date.now()))
          // A user-requested audit should never wait behind an automatic one
          // that is deliberately yielding to the main Agent.
          .toSorted((left, right) => (left.origin === right.origin
            ? left.createdAt.localeCompare(right.createdAt)
            : left.origin === "manual" ? -1 : 1))[0];
        if (!ready) {
          delayedUntil = new Date(queued.notBefore ?? Date.now()).getTime();
          return;
        }
        let task = ready;
        const reportVersionIds = this.mergeLatestArtifactVersions(sessionId, task.artifactVersionIds);
        if (!reportVersionIds.length) {
          await this.store.updateReviewerAuditTask(sessionId, task.id, {
            errorSummary: "No report artifacts were eligible for Reviewer Specialist",
            finishedAt: new Date().toISOString(),
            status: "superseded",
          });
          if (task.checkpointPublishedAt) {
            await this.store.updateReviewerCheckpointMessage(sessionId, task.checkpointMessageId, {
              content: "No report artifacts were eligible for review.", status: "completed",
            });
          }
          continue;
        }
        if (reportVersionIds.length !== task.artifactVersionIds.length
          || reportVersionIds.some((versionId, index) => versionId !== task.artifactVersionIds[index])) {
          task = await this.store.updateReviewerAuditTask(sessionId, task.id, {
            artifactVersionIds: reportVersionIds,
          });
        }
        if (task.origin === "artifact_registered" && !this.isCurrentVersion(sessionId, task.artifactVersionIds)) {
          await this.store.updateReviewerAuditTask(sessionId, task.id, {
            finishedAt: new Date().toISOString(), status: "superseded",
          });
          continue;
        }
        if (task.origin === "artifact_registered") {
          const sessionSettings = await this.automaticTaskSettings(task);
          if (!this.store.getReviewerSpecialistSettings().enabled || !sessionSettings?.automaticReviewEnabled) {
            if (task.sourceRunId && !sessionSettings) {
              const error = "The source Run is no longer available";
              await this.publishCheckpoint(task);
              await this.store.updateReviewerAuditTask(sessionId, task.id, {
                errorSummary: error, finishedAt: new Date().toISOString(), status: "failed",
              });
              await this.store.updateReviewerCheckpointMessage(sessionId, task.checkpointMessageId, {
                content: error, error, status: "failed",
              });
            } else {
              await this.skipTask(task, !this.store.getReviewerSpecialistSettings().enabled
                ? "specialist_disabled" : "automatic_review_disabled");
            }
            continue;
          }
          // Quick is a bounded local CAS check over an immutable Artifact, so
          // it may run alongside the lead Agent after its quiet window. Deep
          // remains low priority because it can consume the Session's review model.
          const deep = task.reviewLevel === "deep";
          if (deep && this.automaticTaskId) {
            delayedUntil = Date.now() + (this.scheduling.mainAgentBusyRetryMs ?? AUTOMATIC_RETRY_WHILE_MAIN_BUSY_MS);
            return;
          }
          if (deep && await this.scheduling.isMainAgentBusy?.(sessionId)) {
            delayedUntil = Date.now() + (this.scheduling.mainAgentBusyRetryMs ?? AUTOMATIC_RETRY_WHILE_MAIN_BUSY_MS);
            return;
          }
          // The await above lets another Session's drain run, so check the
          // shared lane again before admitting this background task.
          if (deep && this.automaticTaskId) {
            delayedUntil = Date.now() + (this.scheduling.mainAgentBusyRetryMs ?? AUTOMATIC_RETRY_WHILE_MAIN_BUSY_MS);
            return;
          }
          if (deep) this.automaticTaskId = task.id;
        }
        let controller: AbortController | undefined;
        try {
          // Keep admission inside the same guarded section as execution. A
          // storage failure while publishing the checkpoint or claiming the
          // task must still release the process-wide automatic lane.
          const published = await this.publishCheckpoint(task);
          const running = await this.store.updateReviewerAuditTask(sessionId, task.id, {
            startedAt: new Date().toISOString(), status: "running",
          });
          if (running.status !== "running") continue;
          // Admission above contains awaits (quiet/busy checks and durable checkpoint/claim).
          // Re-read a bound Run first, then the live global gate synchronously at the
          // last boundary before calling the potentially charging executor.
          const automaticSettings = running.origin === "artifact_registered" ? await this.automaticTaskSettings(running) : undefined;
          if (!this.store.getReviewerSpecialistSettings().enabled || running.origin === "artifact_registered" && !automaticSettings?.automaticReviewEnabled) {
            const missingSource = running.origin === "artifact_registered" && Boolean(running.sourceRunId) && !automaticSettings;
            if (missingSource) throw new Error("The source Run is no longer available");
            await this.skipTask(running, !this.store.getReviewerSpecialistSettings().enabled
              ? "specialist_disabled" : "automatic_review_disabled");
            continue;
          }
          controller = new AbortController();
          this.active.set(task.id, controller);
          this.activeSessions.set(task.id, task.sessionId);
          // [F5] The deep-audit execution reads getModelApiToken synchronously
          // (reviewer credentials come from the effective review model, falling
          // back to the session's main-Agent model), and
          // this drain can be reached with the key unresolved: the resume
          // entry point is a ready step that deliberately resolves nothing
          // (boot-window cost, see resume), and no HTTP request has run ahead
          // of a restart-scheduled drain. Resolve it here, gated on the actual
          // consumer — the same rule the Neo4j push follows in platform.ts —
          // so a quick audit (a local CAS check, no credential read) never
          // pays it. A resolution failure is caught by the task-level catch
          // below: the task fails with the diagnosis, the checkpoint records
          // it, and the rest of the API keeps serving.
          if (task.reviewLevel === "deep") await this.store.ensureSecretKey();
          if (this.closed) return;
          const outcome = await this.execution.run({ ...running, checkpointPublishedAt: published.checkpointPublishedAt }, controller.signal);
          if (this.closed) return;
          const settled = await this.store.listReviewerAuditTasks(sessionId);
          const current = settled.find((item) => item.id === task.id);
          if (!current || TERMINAL.has(current.status)) continue;
          if (!Array.isArray(outcome)) {
            if (outcome.skipReason) {
              await this.skipTask(running, outcome.skipReason);
              continue;
            }
            // A queued automatic Artifact can be replaced/deleted between
            // debounce and admission. This is normal lifecycle churn, not a
            // failed review, so remove the transient card and do not create
            // lead-Agent feedback.
            await this.store.updateReviewerAuditTask(sessionId, task.id, {
              finishedAt: new Date().toISOString(), status: "superseded",
            });
            await this.store.deleteReviewerCheckpointMessage(sessionId, task.checkpointMessageId);
            continue;
          }
          const reviews = outcome;
          const reviewIds = reviews.map((review) => review.id);
          // Persist the handoff before declaring the task complete. Otherwise
          // a transient feedback-file failure can leave a completed task with
          // no ready feedback and no retry path.
          await this.store.appendReviewFeedback(await this.feedbackFor(running, reviews));
          // The handoff is part of completion. Before it is durable the
          // checkpoint must remain eligible to settle as failed on an I/O error.
          await this.store.updateReviewerCheckpointMessage(sessionId, task.checkpointMessageId, {
            content: reviewerCheckpointPromptContent(reviews), status: "completed",
          });
          await this.store.updateReviewerAuditTask(sessionId, task.id, {
            finishedAt: new Date().toISOString(), reviewIds, status: "completed",
          });
        } catch (error) {
          if (this.closed) return;
          const cancelled = Boolean(controller?.signal.aborted) || (error instanceof DOMException && error.name === "AbortError");
          const current = (await this.store.listReviewerAuditTasks(sessionId)).find((item) => item.id === task.id);
          if (!current || TERMINAL.has(current.status)) continue;
          const detail = cancelled ? "Review cancelled by user" : (error instanceof Error ? error.message : "Reviewer Specialist failed");
          await this.store.updateReviewerAuditTask(sessionId, task.id, {
            errorSummary: detail,
            finishedAt: new Date().toISOString(),
            status: cancelled ? "cancelled" : "failed",
          });
          if (current.checkpointPublishedAt) {
            await this.store.updateReviewerCheckpointMessage(sessionId, current.checkpointMessageId, {
              content: reviewerCheckpointPromptContent([], detail), error: detail, status: "failed",
            });
          }
        } finally {
          if (controller) {
            this.active.delete(task.id);
            this.activeSessions.delete(task.id);
          }
          if (this.automaticTaskId === task.id) this.automaticTaskId = undefined;
        }
      }
    } catch (error) {
      if (this.closed) return;
      // Session deletion cancels its Reviewer work before removing durable
      // records, but a drain already yielded at an await boundary can resume
      // after that removal. A deleted Session is normal lifecycle churn, not
      // an unhandled background-worker failure.
      if (error instanceof Error && error.message === "Session not found" && !this.store.getSession(sessionId)) return;
      throw error;
    } finally {
      this.draining.delete(sessionId);
      const pendingWakeAt = this.pendingWakeAt.get(sessionId);
      this.pendingWakeAt.delete(sessionId);
      const nextWakeAt = [delayedUntil, pendingWakeAt]
        .filter((value): value is number => value !== undefined)
        .reduce<number | undefined>((earliest, value) => earliest === undefined ? value : Math.min(earliest, value), undefined);
      if (nextWakeAt !== undefined) this.scheduleAt(sessionId, nextWakeAt);
    }
  }

  private isCurrentVersion(sessionId: string, versionIds: string[]): boolean {
    return versionIds.every((versionId) => {
      const version = this.store.getArtifactVersion(sessionId, versionId);
      return Boolean(version && this.store.listArtifactVersions(sessionId, version.artifactId).at(-1)?.id === versionId);
    });
  }

  /** Same exact lineage used by the run Artifact UI; unknown/cyclic ancestry is never guessed from time. */
  private async artifactSourceRun(sessionId: string, turnId: string | undefined) {
    const runs = new Map((await this.store.listSessionRuns(sessionId)).map(run => [run.id, run]));
    const parents = new Map(this.store.listSubagents(sessionId).map(child => [child.id, child.parentTurnId]));
    const visited = new Set<string>();
    let current = turnId;
    while (current && !visited.has(current)) {
      if (runs.has(current)) return runs.get(current);
      visited.add(current); current = parents.get(current);
    }
    return undefined;
  }

  private async automaticTaskSettings(task: ReviewerAuditTask): Promise<SessionReviewerSpecialistSettings | undefined> {
    const run = task.sourceRunId ? await this.store.getSessionRun(task.sessionId, task.sourceRunId) : undefined;
    // A known binding disappearing is not an old, unbound Artifact. Never
    // borrow another task's current preferences after losing that identity.
    if (task.sourceRunId && !run) return undefined;
    // Existing legacy Runs without a frozen preference retain the old live
    // Session behavior; all newly queued Runs carry a snapshot.
    return run?.settingsSnapshot.sessionReviewer ?? this.store.getSessionReviewerSpecialistSettings(task.sessionId);
  }

  private async feedbackFor(task: ReviewerAuditTask, reviews: ArtifactReviewRun[]): Promise<ReviewFeedback> {
    const findings = reviews.flatMap((review) => review.findings);
    const critical = findings.filter((finding) => finding.severity === "critical").length;
    const warning = findings.filter((finding) => finding.severity === "warning").length;
    const inconclusive = reviews.filter((review) => review.smartStatus === "inconclusive").length;
    // Keep every finding on the record, critical first so a later consumer
    // cannot lose the actionable ones to review completion order. The 12-item
    // budget is applied only when the lead Agent's context is rendered.
    const orderedFindings = [...findings].sort((left, right) =>
      (left.severity === "critical" ? 0 : 1) - (right.severity === "critical" ? 0 : 1));
    const feedbackFingerprint = fingerprint({
      artifactVersionIds: task.artifactVersionIds,
      policy: READ_ONLY_FEEDBACK_POLICY,
      reviewIds: reviews.map((review) => review.id),
    });
    // The source Run may still be live while the review completes. The Run's
    // model loop polls ready feedback and takes it at the next turn boundary;
    // otherwise it waits for the next user request's initial snapshot.
    const sourceRun = task.sourceRunId ? await this.store.getSessionRun(task.sessionId, task.sourceRunId) : undefined;
    const live = sourceRun?.status === "running";
    const decidedAt = new Date().toISOString();
    return {
      artifactVersionIds: task.artifactVersionIds,
      createdAt: decidedAt,
      delivery: {
        decidedAt,
        reason: live ? "live_run_waiting_for_turn_boundary" : "run_not_live",
        ...(sourceRun ? { runId: sourceRun.id } : {}),
        status: "deferred",
      },
      feedbackFingerprint,
      id: randomUUID(),
      findings: orderedFindings.map((finding) => ({
        code: finding.code,
        evidenceRefs: finding.evidenceRefs.slice(0, 8),
        message: finding.message.slice(0, 500),
        severity: finding.severity,
      })),
      policy: READ_ONLY_FEEDBACK_POLICY,
      reviewIds: reviews.map((review) => review.id),
      sessionId: task.sessionId,
      // Every completed review is handed to the lead Agent as read-only
      // evidence at the next user-request boundary or the live Run's next turn.
      status: "ready",
      summary: { critical, inconclusive, warning },
      taskId: task.id,
    };
  }
}
