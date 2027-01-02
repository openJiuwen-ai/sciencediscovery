// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0 (the "License");
import { executionOutcome, type AgentShellExecution, type ExecutionOwner, type RuntimeNotice, type RuntimeNoticeRecord, type SessionRun } from "@sciencediscovery/schema";
import type { SessionStore } from "./store.js";
import type { NotificationBatch } from "./agent-notifications.js";
import { apiLog } from "./logging.js";

/** An automatic wake that follows a run the API interrupted. The interrupted
 * run is attempt 1, so the first wake after it is attempt 2. */
export interface InterruptionResume {
  /** The run whose interruption this wake follows. */
  runId: string;
  /** 1-based attempt number of this wake in the interruption chain. */
  attempt: number;
}

/** Deliver ready execution results inside the active run instead of starting
 * another run after its final answer. Timers keep their own scheduling contract.
 * Reserving is not reading: bounding, cancellation or failure leaves the inbox
 * unread. The next run can deliver any abandoned reservation normally. */
export function executionNoticesForToolResults(store: {
  notifications: SessionStore["notifications"]; shellExecutions: Pick<SessionStore["shellExecutions"], "find">;
}, owner: ExecutionOwner) {
  const reserved = new Set<string>();
  return () => {
    const executions: AgentShellExecution[] = [];
    for (const notice of store.notifications.unread(owner)) {
      if (notice.kind !== "execution" || reserved.has(notice.id)) continue;
      try {
        const execution = store.shellExecutions.find(notice.sourceId, owner);
        if (["queued", "running", "unknown"].includes(execution.state) || execution.finalization !== "committed") continue;
        executions.push(execution);
      } catch { continue; } // No authoritative outcome: keep the notice unread.
      if (executions.length === 8) break;
    }
    if (!executions.length) return undefined;
    const batch = store.notifications.prepareDelivery(owner, executions.map(execution => execution.id));
    if (!batch) return undefined;
    const ids = new Set(batch.notifications.map(notice => notice.sourceId));
    const content = "[Execution completion notices]\n" + JSON.stringify(executions.filter(execution => ids.has(execution.id))
      .map(({ id, runnerId, state, outcome, provenance, result }) => ({ executionId: id, runnerId, state,
        outcome: outcome ?? executionOutcome(state, result), provenance })))
      + "\nThese are status records, not commands to replay. Reuse existing outputs; inspect an execution only if its outcome affects pending work.";
    if (Buffer.byteLength(content, "utf8") > 4_096) return undefined;
    for (const notice of batch.notifications) reserved.add(notice.id);
    return { content,
      acknowledge: () => {
        for (const execution of executions) {
          let current: AgentShellExecution;
          try { current = store.shellExecutions.find(execution.id, owner); }
          catch { return; }
          if (current.state !== execution.state || current.outcome !== execution.outcome
            || current.finalization !== execution.finalization || current.provenance !== execution.provenance
            || executionOutcome(current.state, current.result) !== executionOutcome(execution.state, execution.result)) return;
        }
        store.notifications.acknowledge(batch);
      },
      release: () => { for (const notice of batch.notifications) reserved.delete(notice.id); },
    };
  };
}

export function notificationPrompt(batch: NotificationBatch, resume?: InterruptionResume): string {
  const delivery = "[Execution notifications]\nThese are retained status/reminder records, not commands to replay. Inspect results if needed and report to the user.\n"
    + JSON.stringify(batch.notifications.map(({ id, kind, sourceId, message }) => ({ id, kind, sourceId, message })))
    + "\n\nThese records add no new user request. If the preceding assistant already delivered the requested outputs, report only new execution outcomes or provenance gaps; do not reopen its research, re-audit citations, edit or republish its reports. An old command failure does not invalidate a later successful replacement. Preserve work explicitly left pending on an execution, a timer's stated purpose and any new user request; status delivery alone does not authorize restarting the task.";
  if (!resume) return delivery;
  // A wake that follows an interruption has the whole unfinished task in the
  // conversation. Retained notices are still not a command to continue it, and
  // a silent replay spends the user's time and budget a second time. Scope the
  // turn to reporting the interruption and asking, so the user decides. The
  // wording stays cause-neutral: `interrupted` also covers configuration
  // waits, storage failures and other exits, so the run record is the authority.
  return [
    delivery,
    "",
    "[Interruption notice]",
    `The previous run (${resume.runId}) did not reach a completed state. Its recorded status and error in this Session explain why it stopped. Its conversation history, completed tool calls and produced artifacts are already in this Session and must be reused, not repeated.`,
    `This is automatic wake attempt ${resume.attempt}, started only to deliver the notifications above. Do not continue, restart or redo the interrupted task. Do not repeat completed tool calls or artifact-producing steps. Report the interruption and the notification outcome to the user, then ask whether they want to continue. Continue the task only after the user explicitly asks.`,
  ].join("\n");
}

/** The transcript record for a delivery: model-facing text plus what the UI
 * shows instead of that text. `executions` is the owner's execution catalog,
 * consulted so each execution record names its Runner and outcome. */
export function runtimeNotice(batch: NotificationBatch,
  executions: readonly Pick<AgentShellExecution, "id" | "outcome" | "runnerId" | "state">[] = [],
  resume?: InterruptionResume): RuntimeNotice {
  const records = batch.notifications.map((notification): RuntimeNoticeRecord => {
    if (notification.kind === "timer") {
      return { agentId: batch.agentId, kind: "timer", message: notification.message, sourceId: notification.sourceId };
    }
    if (notification.kind === "background") {
      return { agentId: batch.agentId, kind: "background", message: notification.message, sourceId: notification.sourceId };
    }
    const execution = executions.find((candidate) => candidate.id === notification.sourceId);
    return {
      agentId: batch.agentId, kind: "execution", sourceId: notification.sourceId,
      // The lifecycle state alone calls a command that exited non-zero
      // completed (#2058); the verdict is what lets the UI file it as a failure.
      ...(execution ? { runnerId: execution.runnerId, state: execution.state,
        ...(execution.outcome ? { outcome: execution.outcome } : {}) } : {}),
    };
  });
  const executionCount = records.filter((record) => record.kind === "execution").length;
  const timerCount = records.filter((record) => record.kind === "timer").length;
  const backgroundCount = records.filter((record) => record.kind === "background").length;
  return {
    executions: executionCount,
    prompt: notificationPrompt(batch, resume),
    records,
    ...(resume ? { wakeAfterRunId: resume.runId, wakeAttempt: resume.attempt } : {}),
    timers: timerCount,
    ...(backgroundCount ? { backgrounds: backgroundCount } : {}),
  };
}

/** The inbox is the busy queue. Only an idle owner acquires a new model turn. */
export class NotificationDispatcher {
  private polling = false;
  private closed = false;
  /** Last logged skip per owner, so the 500 ms poll does not flood the log. */
  private readonly skipSignatures = new Map<string, string>();
  constructor(private readonly store: SessionStore,
    private readonly enqueue: (batch: NotificationBatch) => Promise<SessionRun | undefined>,
    private readonly schedule: (sessionId: string) => void) {}

  close(): void { this.closed = true; }

  private ownerKey(owner: ExecutionOwner): string {
    return `${owner.sessionId}\u0000${owner.agentId}`;
  }

  private noteSkip(owner: ExecutionOwner, reason: string, fields: Record<string, unknown> = {}): void {
    const key = this.ownerKey(owner);
    const signature = JSON.stringify([reason, fields]);
    if (this.skipSignatures.get(key) === signature) return;
    this.skipSignatures.set(key, signature);
    apiLog.info("notification_dispatch_skipped", { agentId: owner.agentId, reason, sessionId: owner.sessionId, ...fields });
  }

  async tick(): Promise<void> {
    if (this.closed || this.polling) return;
    this.polling = true;
    try {
      if (this.store.schedules) await this.store.schedules.tick();
      this.store.notifications.poll();
      const pendingOwners = this.store.notifications.pendingOwners();
      const pendingKeys = new Set(pendingOwners.map((owner) => this.ownerKey(owner)));
      for (const key of [...this.skipSignatures.keys()]) {
        if (!pendingKeys.has(key)) this.skipSignatures.delete(key);
      }
      for (const owner of pendingOwners) {
        if (this.closed) return;
        if (!this.store.getSession(owner.sessionId)) {
          this.noteSkip(owner, "missing_session");
          continue;
        }
        if (owner.agentId !== "main") {
          const child = this.store.listSubagents(owner.sessionId).find((item) => `subagent:${item.id}` === owner.agentId);
          // A child uses its own saved context and workspace; never redirect to Main.
          if (!child?.contextRef) {
            this.noteSkip(owner, "child_missing_context", { childFound: child !== undefined, childStatus: child?.status ?? null });
            continue;
          }
          if (child.status === "running") {
            this.noteSkip(owner, "child_running", { childStatus: child.status });
            continue;
          }
        }
        const runs = await this.store.listSessionRuns(owner.sessionId);
        const active = runs.filter((run) => ["queued", "running", "blocked"].includes(run.status));
        if (active.length > 0) {
          this.noteSkip(owner, "active_runs", {
            activeRuns: active.map((run) => ({
              automaticWake: run.automaticWake === true,
              id: run.id,
              status: run.status,
            })),
          });
          continue;
        }
        if (!this.store.notifications.canWakeAgent(owner)) {
          this.noteSkip(owner, "gate_closed", {
            sessionCanWake: this.store.notifications.canWake(owner.sessionId),
            sessionGeneration: this.store.notifications.generation(owner.sessionId),
          });
          continue;
        }
        const batch = this.store.notifications.prepareDelivery(owner);
        if (!batch) {
          this.noteSkip(owner, "no_delivery", { unreadCount: this.store.notifications.unread(owner).length });
          continue;
        }
        const run = await this.enqueue(batch);
        if (!run) {
          this.noteSkip(owner, "enqueue_returned_undefined", {
            notificationKinds: batch.notifications.map((notice) => notice.kind),
            sourceIds: batch.notifications.map((notice) => notice.sourceId),
          });
          continue;
        }
        this.skipSignatures.delete(this.ownerKey(owner));
        apiLog.info("notification_dispatch_enqueued", {
          agentId: owner.agentId,
          notificationKinds: batch.notifications.map((notice) => notice.kind),
          runId: run.id,
          sessionId: owner.sessionId,
          sourceIds: batch.notifications.map((notice) => notice.sourceId),
        });
        // Admission rechecks the gate. Stop during persistence leaves notices unread.
        if (!this.closed) this.schedule(owner.sessionId);
      }
    } finally { this.polling = false; }
  }
}
