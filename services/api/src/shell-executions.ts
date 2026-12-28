// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0 (the "License");

import { createHash, randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { VersionStore, type AgentStateRef } from "@sciencediscovery/cas";
import type { ShellExecutionContext } from "@sciencediscovery/provenance";
import type { RunnerClient } from "@sciencediscovery/executor";
import { assertRecoveryContext, executionOutcome, MAX_EXECUTION_STATUS_WAIT_MS, projectExecutionRecovery, unknownRecovery, type RecoveryContext } from "@sciencediscovery/schema";
import { shortErrorMessage, type OperationalLogger } from "@sciencediscovery/operational-logging";
import type { AgentShellExecution, ExecutionOutcome, ExecutionOwner, ExecutionRun, ManagedExecution, ShellExecutionResult } from "@sciencediscovery/schema";
import type { AgentNotifications } from "./agent-notifications.js";
import { apiLog } from "./logging.js";
import { portableShellResult } from "./research-shell-result.js";

type RecoveryAttempt = { context: RecoveryContext; requestDigest: string };
type StopExecutionOutcome = { id: string; ok: boolean; error?: string };
type Record = Omit<AgentShellExecution, "result"> & {
  resultRef?: AgentStateRef;
  historical?: boolean;
  candidateResultRef?: AgentStateRef;
  candidateFailure?: AuthoritativeFailure;
  originalExecutionContext?: ShellExecutionContext;
  expectedRunnerInstanceId?: string;
  catalogRevision?: number;
  submissionDigest?: string;
};
type AuthoritativeFailure = { state: "failed" | "cancelled"; finishedAt: string; startedAt?: string; error?: string };
export interface ExecutionRecoveryHandlers {
  /** Must re-check current Session/Agent/Runner authorization on every call. */
  runner(execution: AgentShellExecution): RunnerClient;
  finalize(context: ShellExecutionContext, result: ShellExecutionResult, runner: RunnerClient,
    status: "succeeded" | "failed" | "cancelled"): Promise<ShellExecutionResult>;
  finalizeFailure?(context: ShellExecutionContext, failure: AuthoritativeFailure): Promise<void>;
}
const publicRecord = ({ historical: _historical, originalExecutionContext: _, expectedRunnerInstanceId: __, catalogRevision: ___, submissionDigest: ______, candidateResultRef: ____, candidateFailure: _____, ...record }: Record) => record;
// PR 472 stored its private provenance context under the name later used by
// explicit continuation. Upgrade that older shape without exposing it publicly.
const readRecord = (json: string): Record => {
  const record = JSON.parse(json) as Record;
  const candidate: unknown = record.recoveryContext;
  if (candidate !== undefined) {
    // A legacy private context must match this catalog entry, including its
    // permission epoch. Malformed/mixed shapes never become public metadata.
    if (candidate && typeof candidate === "object" && "permissionEpoch" in candidate) {
      const legacy = candidate as ShellExecutionContext;
      if (legacy.executionId === record.id && legacy.sessionId === record.sessionId
        && legacy.agentId === record.agentId && legacy.runnerId === record.runnerId
        && legacy.turnId === record.turnId && typeof legacy.code === "string"
        && typeof legacy.workspaceRoot === "string" && legacy.permissionEpoch
        && legacy.permissionEpoch.sessionId === record.sessionId
        && Array.isArray(legacy.permissionEpoch.mounts) && Array.isArray(legacy.permissionEpoch.secretRefs)) {
        record.originalExecutionContext ??= legacy;
      }
      delete record.recoveryContext;
    } else {
      try {
        assertRecoveryContext(candidate);
        const { parentExecutionId, recoveryPointId, manifestDigest, attemptToken } = candidate;
        record.recoveryContext = { parentExecutionId, recoveryPointId, manifestDigest, attemptToken };
      } catch { delete record.recoveryContext; }
    }
  }
  if (record.recovery !== undefined) record.recovery = projectExecutionRecovery(record.recovery);
  return record;
};
const stableDigest = (value: unknown) => createHash("sha256").update(JSON.stringify(value, (_key, item: unknown) =>
  item && typeof item === "object" && !Array.isArray(item)
    ? Object.fromEntries(Object.entries(item).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)) : item)).digest("hex");
class RecoveryError extends Error {
  constructor(readonly code: string, message: string) { super(message); }
}
type RecordExecution = (id: string, dispatch: RunnerClient["executeShell"], status: () => ExecutionRun["status"]) => Promise<ShellExecutionResult>;
type RunnerResolver = (runnerId: string) => RunnerClient;
const terminal = (state: ManagedExecution["state"]) => state !== "queued" && state !== "running";
const MAX_CONSECUTIVE_OBSERVATION_FAILURES = 5;
const MAX_OBSERVATION_RETRY_DELAY_MS = 5_000;
// Fixed safe display text for the structured non-retryable conflict codes, used
// at the persistence boundary. Whatever the source of the error (a remote
// Runner body or a local finalizer), the raw message is never written into
// execution.error / lastError.message under these codes — only this fixed text.
// Written as an object literal type because the local `Record` type below
// shadows the global `Record<K, V>` utility here.
const RUNNER_CONFLICT_MESSAGES: Readonly<{
  RESULT_DIGEST_MISMATCH: string;
  EXECUTION_RESULT_CONFLICT: string;
}> = {
  RESULT_DIGEST_MISMATCH: "Runner execution result digest mismatch",
  EXECUTION_RESULT_CONFLICT: "Runner execution result conflict",
};
const RUNNER_REQUEST_TIMEOUT_MS = 10_000;
/** A cancel for an execution the Runner may no longer hold must not hold the
 *  caller open: the caller is already ending this work, and a project delete
 *  waits behind it (#1012). Two seconds is enough for a Runner that has the
 *  record; one that does not answers immediately with 404. */
const CANCELLED_UNCONFIRMED_TIMEOUT_MS = 2_000;
/** Attempts at committing an already-produced result before the record stops
 *  being rewritten. See `unavailable()`. */
const COMMIT_RETRY_LIMIT = 5;
class RecordedRunnerFailure extends Error {}
/** Raised inside the managed dispatch when the owning turn was stopped before the Runner submission. */
class TurnStoppedBeforeDispatchError extends Error {
  constructor() { super("Run stopped before the execution was dispatched"); this.name = "TurnStoppedBeforeDispatchError"; }
}

/**
 * A Runner observation settles an outcome only when it carries a committed
 * version receipt — or never started, so nothing can still be running.
 * Everything else leaves the outcome unconfirmed: the command may have run,
 * but no committed result proves how it ended.
 */
const settledObservation = (observed: ManagedExecution): boolean =>
  Boolean(observed.version) || !observed.startedAt;

/**
 * The provenance status of the Runner's last observation. A lost observation
 * is `unconfirmed`: neither a success nor a failure. When a completed
 * observation carries a committed result, the exit code settles succeeded vs
 * failed — the same rule live observe and later reconcile both use.
 */
const observedStatus = (observed: ManagedExecution | undefined): ExecutionRun["status"] => {
  if (!observed) return "unconfirmed";
  switch (observed.state) {
    case "completed":
      if (!(observed.result && observed.version)) return "unconfirmed";
      return observed.result.exitCode === 0 ? "succeeded" : "failed";
    case "failed": return settledObservation(observed) ? "failed" : "unconfirmed";
    case "cancelled": return settledObservation(observed) ? "cancelled" : "unconfirmed";
    default: return "unconfirmed";
  }
};

/**
 * What the observation says about *how* the run ended, as opposed to whether
 * provenance calls it a success. A command that exited non-zero is a failed run
 * in provenance terms; `outcome` is what tells the model and the UI that the
 * runner did its job, and that the exit code is the command's own verdict
 * (#2058). Records written before the field existed are derived, not guessed.
 */
const observedOutcome = (observed: ManagedExecution) =>
  observed.outcome ?? executionOutcome(observed.state, observed.result);

/**
 * Whether an execution can be continued from its checkpoint. The Runner writes
 * recovery evidence only for a command that ran and exited non-zero, and since
 * #2058 reports that as `state: "completed"` with `outcome: "command-failed"`.
 * Reading the lifecycle state alone therefore refused every continuation with
 * `ORIGINAL_NOT_RECOVERABLE`. Records written before `outcome` existed keep
 * their `state: "failed"` and are accepted as before; a completed execution is
 * accepted only when its command failed, never when it succeeded or exited 0
 * with part of its network refused.
 */
const recoverable = (execution: Pick<AgentShellExecution, "outcome" | "result" | "state">): boolean =>
  execution.state === "failed"
  || (execution.outcome ?? executionOutcome(execution.state, execution.result)) === "command-failed";

/**
 * A Runner outcome adopted for an execution whose own outcome was never
 * observed. The command is not replayed: the Runner's committed record for
 * that Execution ID is read and adopted as-is.
 */
export interface AdoptedShellOutcome {
  /** The shell execution record that now carries the committed outcome. */
  execution: AgentShellExecution;
  /** The Runner's committed observation. */
  observed: ManagedExecution;
  /** The outcome the Runner settled. */
  status: "succeeded" | "failed" | "cancelled";
}

/**
 * Records the real provenance outcome of an adopted execution. It runs after
 * the shell record is durable, and its failure never invalidates that record.
 */
export type OutcomeAdopter = (adopted: AdoptedShellOutcome) => Promise<void>;
type ObservationFailure = { cause?: unknown; code?: unknown; message?: unknown; name?: unknown; statusCode?: unknown };
const observationFailureChain = (error: unknown): ObservationFailure[] => {
  const chain: ObservationFailure[] = [];
  const seen = new Set<unknown>();
  let current = error;
  while (current && typeof current === "object" && !seen.has(current) && chain.length < 8) {
    seen.add(current);
    const failure = current as ObservationFailure;
    chain.push(failure);
    current = failure.cause;
  }
  return chain;
};
const observationHttpStatus = (chain: ObservationFailure[]): number | undefined => {
  for (const failure of chain) {
    if (typeof failure.statusCode === "number") return failure.statusCode;
    const match = typeof failure.message === "string"
      ? /Runner request failed \((\d{3})\)/i.exec(failure.message) : null;
    if (match) return Number(match[1]);
  }
  return undefined;
};
const retryableObservationFailure = (error: unknown): boolean => {
  const chain = observationFailureChain(error);
  const status = observationHttpStatus(chain);
  if (status !== undefined) return status === 502 || status === 503 || status === 504;
  return chain.some((failure) =>
    failure.name === "TimeoutError" || failure.name === "AbortError"
    || (typeof failure.message === "string" && /fetch failed|operation was aborted|Remote runner is not connected/i.test(failure.message))
    || (typeof failure.code === "string" && /^(?:ECONNRESET|ECONNREFUSED|ETIMEDOUT|EHOSTUNREACH|ENETUNREACH|EAI_AGAIN|UND_ERR_[A-Z0-9_]+)$/i.test(failure.code)));
};
/**
 * A submission the Runner answered with a definite refusal: the command never
 * entered its queue. A 4xx is that refusal; a transport failure or a 5xx is
 * not, because the command may already have run.
 */
const submissionRejected = (error: unknown): boolean => {
  const status = observationHttpStatus(observationFailureChain(error));
  return status !== undefined && status >= 400 && status < 500;
};
const SAFE_ERROR_CODE = /^[A-Za-z][A-Za-z0-9_.:-]{0,63}$/;
const SAFE_REASON_MAX_LENGTH = 200;
const FIXED_CONFLICT_CODES = new Set(["RESULT_DIGEST_MISMATCH", "EXECUTION_RESULT_CONFLICT"]);
/** An allowlisted identifier for the underlying failure, never arbitrary remote text. */
const underlyingErrorCode = (error: unknown): string | undefined => {
  if (error instanceof RecoveryError) return error.code;
  for (const failure of observationFailureChain(error)) {
    if (typeof failure.code === "string" && SAFE_ERROR_CODE.test(failure.code)) return failure.code;
  }
  return undefined;
};
/** A short, redacted reason for persistence/model display. Conflict codes keep their
 *  fixed safe text, and HTTP failures keep only their status (never a response body). */
const safeFailureReason = (error: unknown): string | undefined => {
  if (error instanceof RecoveryError) return undefined;
  const code = (error as { code?: unknown } | undefined)?.code;
  if (typeof code === "string" && FIXED_CONFLICT_CODES.has(code)) return undefined;
  if (observationHttpStatus(observationFailureChain(error)) !== undefined) return undefined;
  const messages = observationFailureChain(error)
    .map((failure) => typeof failure.message === "string" ? failure.message.trim() : "")
    .filter((message, index, all) => message.length > 0 && all.indexOf(message) === index);
  if (!messages.length) return undefined;
  const reason = shortErrorMessage(new Error(messages.join(": ")), SAFE_REASON_MAX_LENGTH).trim();
  return reason && reason !== "Unknown error" ? reason : undefined;
};
const unconfirmedOutcomeSummary = (execution: Record): string => {
  const lastError = execution.observation?.lastError;
  const codes = [lastError?.code, lastError?.cause && lastError.cause !== lastError.code ? lastError.cause : undefined]
    .filter((value): value is string => Boolean(value));
  const reason = lastError?.message ?? execution.error;
  if (codes.length && reason) return `${codes.join("/")}: ${reason}`;
  return codes.join("/") || reason || "underlying cause unavailable";
};
const errorDetail = (error: unknown): string => {
  if (!(error instanceof Error)) return String(error);
  const chain = observationFailureChain(error);
  const code = chain.map((failure) => failure.code).find((value): value is string => typeof value === "string");
  if (code) return `${error.message} (${code})`;
  const status = observationHttpStatus(chain);
  return status !== undefined && !error.message.includes(String(status)) ? `${error.message} (HTTP ${status})` : error.message;
};
/** Log fields naming what actually failed: `fetch failed` alone does not say whether a socket, a gateway or the Runner did. */
const failureFields = (error: unknown) => {
  const chain = observationFailureChain(error);
  const causes = chain.slice(1).flatMap((failure) => typeof failure.message === "string" && failure.message ? [failure.message] : []);
  const code = chain.map((failure) => failure.code).find((value): value is string => typeof value === "string");
  const status = observationHttpStatus(chain);
  return {
    errorMessage: shortErrorMessage(error),
    ...(causes.length ? { errorCause: shortErrorMessage(causes.join(": ")) } : {}),
    ...(code ? { errorCode: code } : {}),
    ...(status !== undefined ? { httpStatus: status } : {}),
  };
};
const correlation = (execution: Record) => ({
  executionId: execution.id, runnerId: execution.runnerId, sessionId: execution.sessionId, agentId: execution.agentId,
});
const ownerOf = (execution: Record): ExecutionOwner => ({ sessionId: execution.sessionId, agentId: execution.agentId });
const assertOwner = (execution: Record, value: ManagedExecution) => {
  if (value.id !== execution.id || value.sessionId !== execution.sessionId || value.agentId !== execution.agentId) {
    throw new Error("Runner Execution identity mismatch");
  }
};
/** The API lost track of the outcome; the Runner that owns this Execution ID may still know it. */
const reconcilable = (execution: Record) => execution.state === "unknown" && execution.provenance === "unconfirmed";
/** Nonterminal work whose writer is gone: the row still says queued/running, but
 *  the lease that would keep a live writer authoritative has expired. A restart
 *  that saw the old writer's lease still live used to leave such a row
 *  `running` forever, because only `unknown` rows were selected afterwards
 *  (#2468 A6-02). Adoption still goes through `reconcile`, which never submits. */
const abandoned = (execution: Record, leased: boolean) => !terminal(execution.state) && !leased;

/** Tracks accepted work independently of an Agent turn. It never replays commands. */
export class ShellExecutions {
  private readonly active = new Map<string, Promise<void>>();
  private readonly reconciling = new Map<string, Promise<AgentShellExecution>>();
  /** Turns the user stopped in this process: keyed by session + turn, never reused by a new run. */
  private readonly stoppedTurns = new Map<string, number>();
  private runnerConnection?: (runnerId: string) => string;
  private readonly leaseOwner = randomUUID();
  private recovery?: ExecutionRecoveryHandlers;
  private timer?: ReturnType<typeof setInterval>;
  private closed = false;
  private scan?: Promise<void>;
  private recoveryWake = false;
  private outcomeAdopter?: OutcomeAdopter;

  constructor(private readonly db: DatabaseSync, private readonly versions: VersionStore,
    private readonly notifications: AgentNotifications, private readonly pollMs = 200,
    private readonly waitForPoll: (ms: number) => Promise<void> = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    private readonly log: Pick<OperationalLogger, "info" | "warn"> = apiLog) {
    db.exec(`CREATE TABLE IF NOT EXISTS shell_executions (id TEXT PRIMARY KEY, session TEXT NOT NULL, agent TEXT NOT NULL, record TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS shell_execution_leases (id TEXT PRIMARY KEY, owner TEXT NOT NULL, expires INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS shell_execution_notice_suppression (execution TEXT PRIMARY KEY, session TEXT NOT NULL, agent TEXT NOT NULL);`);
    db.exec(`CREATE TABLE IF NOT EXISTS recovery_attempts (
      session TEXT NOT NULL, agent TEXT NOT NULL, token TEXT NOT NULL,
      request_digest TEXT NOT NULL, execution TEXT NOT NULL, PRIMARY KEY(session, agent, token))`);
    for (const row of db.prepare("SELECT record FROM shell_executions").all()) {
      const execution = readRecord(String(row.record));
      const leased = this.db.prepare("SELECT 1 FROM shell_execution_leases WHERE id = ? AND expires > ?").get(execution.id, Date.now());
      if (!execution.historical && !terminal(execution.state) && !leased) {
        this.log.warn("shell_execution_orphaned", { ...correlation(execution), state: execution.state, accepted: execution.accepted });
        execution.state = "unknown";
        execution.provenance = "unconfirmed";
        execution.error = "API restarted before finalization; recovering the original Runner execution. The command was not replayed.";
        execution.observation = { ...execution.observation, status: "stale", failureCount: 0 };
        delete execution.finishedAt;
        this.save(execution);
      } else if (!leased && JSON.stringify(execution) !== String(row.record)) {
        // Upgrade legacy evidence only when it changed; retain the CAS revision.
        this.save(execution);
      }
    }
  }

  /** Names the connection each Runner request went through, so a lost observation is not read as a failed job. */
  describeRunnerConnections(describe: (runnerId: string) => string): void {
    this.runnerConnection = describe;
  }

  /**
   * Install the writer that records an adopted outcome in the provenance log.
   * It runs only when an execution whose outcome was never observed is
   * adopted as a committed Runner result (via settle / reconcile).
   */
  setOutcomeAdopter(adopter: OutcomeAdopter): void {
    this.outcomeAdopter = adopter;
  }

  private connection(runnerId: string): { runnerConnection?: string } {
    if (!this.runnerConnection) return {};
    try { return { runnerConnection: this.runnerConnection(runnerId) }; }
    catch { return { runnerConnection: "unavailable" }; }
  }

  private save(execution: Record): void {
    if (execution.recovery !== undefined) execution.recovery = projectExecutionRecovery(execution.recovery);
    const revision = execution.catalogRevision ?? 0;
    const next = { ...execution, catalogRevision: revision + 1 };
    const row = this.db.prepare("SELECT id FROM shell_executions WHERE id = ?").get(execution.id);
    if (!row) {
      this.db.prepare("INSERT INTO shell_executions VALUES (?, ?, ?, ?)")
        .run(execution.id, execution.sessionId, execution.agentId, JSON.stringify(next));
    } else {
      const changed = this.db.prepare("UPDATE shell_executions SET record = ? WHERE id = ? AND coalesce(json_extract(record, '$.catalogRevision'), 0) = ?")
        .run(JSON.stringify(next), execution.id, revision);
      if (!changed.changes) throw new RecoveryError("STALE_OBSERVER", "Execution changed while this observer was reading it");
    }
    execution.catalogRevision = next.catalogRevision;
  }

  private acquire(id: string): boolean {
    return Boolean(this.db.prepare(`INSERT INTO shell_execution_leases VALUES (?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET owner=excluded.owner, expires=excluded.expires WHERE expires <= ?`)
      .run(id, this.leaseOwner, Date.now() + 30_000, Date.now()).changes);
  }

  private release(id: string): void {
    try { this.db.prepare("DELETE FROM shell_execution_leases WHERE id = ? AND owner = ?").run(id, this.leaseOwner); }
    catch { /* database may already be closed during API shutdown */ }
  }

  /** Whether some writer still holds a live lease on this execution. */
  private leaseLive(id: string): boolean {
    try { return Boolean(this.db.prepare("SELECT 1 FROM shell_execution_leases WHERE id = ? AND expires > ?").get(id, Date.now())); }
    catch { return true; }
  }

  private heartbeat(id: string): ReturnType<typeof setInterval> {
    const timer = setInterval(() => {
      try { this.db.prepare("UPDATE shell_execution_leases SET expires = ? WHERE id = ? AND owner = ?")
        .run(Date.now() + 30_000, id, this.leaseOwner); } catch { /* shutdown/storage failure: never dispatch */ }
    }, 10_000);
    timer.unref();
    return timer;
  }

  /** Start only after the authenticated Runner resolver and finalizer are ready. */
  configureRecovery(handlers: ExecutionRecoveryHandlers): void {
    this.recovery = handlers;
    if (this.timer) clearInterval(this.timer);
    this.timer = setInterval(() => { void this.reconcilePending().catch(() => undefined); }, 1_000);
    this.timer.unref();
    void this.cancelSuppressedOrphans();
    void this.reconcilePending(undefined, true).catch(() => undefined);
  }

  /** Mark these turns as stopped by the user. A later submission from them is refused,
   *  and their non-terminal executions are cancelled by `cancelForStoppedTurns`. */
  markTurnsStopped(sessionId: string, turnIds: readonly string[]): void {
    const now = Date.now();
    for (const turnId of turnIds) this.stoppedTurns.set(`${sessionId}\0${turnId}`, now);
    if (this.stoppedTurns.size > 4096) {
      const cutoff = now - 24 * 60 * 60 * 1000;
      for (const [key, at] of this.stoppedTurns) if (at < cutoff) this.stoppedTurns.delete(key);
    }
  }

  isTurnStopped(sessionId: string, turnId: string): boolean {
    return this.stoppedTurns.has(`${sessionId}\0${turnId}`);
  }

  /** Suppress the completion notice for one execution, durably and without touching
   *  the execution record's revision (a live observer may still be writing it). */
  private suppressExecutionNotice(execution: Record): void {
    this.db.prepare("INSERT OR IGNORE INTO shell_execution_notice_suppression(execution, session, agent) VALUES (?, ?, ?)")
      .run(execution.id, execution.sessionId, execution.agentId);
  }

  private noticeSuppressed(executionId: string): boolean {
    return Boolean(this.db.prepare("SELECT 1 FROM shell_execution_notice_suppression WHERE execution = ?").get(executionId));
  }

  /**
   * User Stop: cancel every non-terminal execution the stopped turns started
   * (including queued/running/unknown) and suppress their completion notices,
   * so a cancelled task can neither land as an artifact nor answer the next
   * user message. Terminal executions keep their record; any unread notice is
   * marked read. Never throws: one failed Runner cancel does not stop the rest.
   */
  async cancelForStoppedTurns(
    sessionId: string,
    turnIds: ReadonlySet<string>,
    runner?: RunnerResolver,
  ): Promise<StopExecutionOutcome[]> {
    const matches = this.db.prepare("SELECT record FROM shell_executions WHERE session = ? ORDER BY rowid")
      .all(sessionId).map((row) => readRecord(String(row.record))).filter((record) => turnIds.has(record.turnId));
    const outcomes = await Promise.all(matches.map(async (record): Promise<StopExecutionOutcome> => {
      const owner = ownerOf(record);
      this.notifications.markRead(owner, "execution", record.id);
      if (record.historical || (terminal(record.state) && record.state !== "unknown")) return { id: record.id, ok: true };
      this.suppressExecutionNotice(record);
      if (!runner) {
        this.log.warn("shell_execution_stop_cancel_unavailable", { ...correlation(record) });
        return { id: record.id, ok: false, error: "Runner resolver unavailable" };
      }
      try {
        await this.cancel(record.id, owner, runner, { suppressNotice: true });
        return { id: record.id, ok: true };
      } catch (error) {
        this.log.warn("shell_execution_stop_cancel_failed", { ...correlation(record), ...failureFields(error), ...this.connection(record.runnerId) });
        return { id: record.id, ok: false, error: shortErrorMessage(error) };
      }
    }));
    return outcomes;
  }

  /** After an API restart, a Stop-marked execution that became `unknown` is
   *  cancelled best-effort instead of leaving its workspace blocked. */
  private async cancelSuppressedOrphans(): Promise<void> {
    if (!this.recovery) return;
    const rows = this.db.prepare(`SELECT r.record FROM shell_executions r
      JOIN shell_execution_notice_suppression s ON s.execution = json_extract(r.record, '$.id')
      WHERE json_extract(r.record, '$.state') IN ('queued', 'running', 'unknown')
        AND coalesce(json_extract(r.record, '$.historical'), 0) = 0`).all();
    for (const row of rows) {
      const record = readRecord(String(row.record));
      if (this.active.has(record.id)) continue;
      try {
        await this.cancel(record.id, ownerOf(record), (runnerId) => this.recovery!.runner(publicRecord(this.record(record.id, ownerOf(record)))), { suppressNotice: true });
      } catch (error) {
        this.log.warn("shell_execution_stop_recovery_failed", { ...correlation(record), ...failureFields(error), ...this.connection(record.runnerId) });
      }
    }
  }

  close(): void { this.closed = true; if (this.timer) clearInterval(this.timer); }

  /** Bounded polling also detects reconnection, without recreating an execution. */
  async reconcilePending(runnerId?: string, force = false): Promise<void> {
    if (this.scan) {
      if (runnerId || force) this.recoveryWake = true;
      return this.scan;
    }
    const scan = (async () => {
      let target = runnerId;
      let refresh = force;
      do {
        this.recoveryWake = false;
        await this.scanPending(target, refresh);
        // Coalesce reconnect/auth-change events arriving during an older scan.
        target = undefined;
        refresh = true;
      } while (this.recoveryWake && !this.closed);
    })().finally(() => { if (this.scan === scan) this.scan = undefined; });
    this.scan = scan;
    return scan;
  }

  private async scanPending(runnerId?: string, force = false): Promise<void> {
    if (this.closed || !this.recovery) return;
    const rows = this.db.prepare(`SELECT record FROM shell_executions
      WHERE json_extract(record, '$.provenance') != 'committed'
      AND (json_extract(record, '$.state') = 'unknown'
        OR (json_extract(record, '$.state') IN ('queued', 'running')
          AND NOT EXISTS (SELECT 1 FROM shell_execution_leases l
            WHERE l.id = json_extract(record, '$.id') AND l.expires > ?)))
      AND (json_type(record, '$.originalExecutionContext') = 'object' OR json_type(record, '$.recoveryContext.permissionEpoch') = 'object')
      AND (? IS NULL OR json_extract(record, '$.runnerId') = ?)
      AND (? OR coalesce(json_extract(record, '$.observation.lastError.retryable'), 1) != 0)
      AND (? OR coalesce(json_extract(record, '$.observation.nextRetryAt'), '') <= ?)
      ORDER BY coalesce(json_extract(record, '$.observation.nextRetryAt'), ''), rowid LIMIT 100`)
      .all(Date.now(), runnerId ?? null, runnerId ?? null, Number(force || Boolean(runnerId)), Number(force || Boolean(runnerId)), new Date().toISOString());
    const due = rows.map(row => readRecord(String(row.record))).filter(record => !record.historical && !this.active.has(record.id));
    for (let offset = 0; offset < Math.min(due.length, 100); offset += 4) {
      await Promise.all(due.slice(offset, offset + 4).map(record => this.reconcile(record.id, record).catch(() => undefined)));
    }
  }

  private assertObserved(execution: Record, value: ManagedExecution): void {
    if (value.id !== execution.id || value.sessionId !== execution.sessionId || value.agentId !== execution.agentId)
      throw new RecoveryError("EXECUTION_IDENTITY_MISMATCH", "Runner Execution identity mismatch");
    if (execution.expectedRunnerInstanceId && value.receipt?.runnerInstanceId !== execution.expectedRunnerInstanceId)
      throw new RecoveryError("ORIGINAL_RUNNER_MISMATCH", "The original Runner execution ledger is unavailable or was replaced");
    if (execution.receipt && (!value.receipt || value.receipt.requestDigest !== execution.receipt.requestDigest))
      throw new RecoveryError("EXECUTION_ID_CONFLICT", "Runner Execution request digest changed");
    if (execution.candidateFailure && (value.state !== execution.candidateFailure.state || value.result))
      throw new RecoveryError("EXECUTION_ID_CONFLICT", "Runner changed an already observed terminal failure");
    if (execution.candidateResultRef && (execution.runnerVersionId !== value.version?.digest
      || execution.evidence?.resultDigest !== value.evidence?.resultDigest))
      throw new RecoveryError("EXECUTION_ID_CONFLICT", "Runner changed an already observed immutable result");
    if (execution.receipt && value.receipt && value.receipt.revision < execution.receipt.revision)
      throw new RecoveryError("STALE_OBSERVER", "Runner returned an older execution revision");
  }

  private observed(execution: Record, value: ManagedExecution): void {
    this.assertObserved(execution, value);
    execution.recovery = projectExecutionRecovery(value.recovery);
    execution.accepted = true;
    execution.dispatchPhase = "accepted";
    if (value.receipt) { execution.receipt = value.receipt; execution.expectedRunnerInstanceId = value.receipt.runnerInstanceId; }
    if (value.evidence) execution.evidence = value.evidence;
    if (value.startedAt && !execution.startedAt) execution.startedAt = new Date().toISOString();
    // A retry of a pinned, already-failed commit must not reopen the outcome for
    // the duration of the attempt: the package carries `state`, so a projection
    // read mid-attempt would see `running`/`pending` for a record whose outcome
    // never changed (#1018 review F2). Receipts and evidence still advance; the
    // verdict the export reads does not.
    if (this.retryingPinnedCommit(execution)) {
      execution.observation = {
        ...execution.observation, status: "fresh", lastObservedAt: new Date().toISOString(),
        lastRunnerState: value.state,
        // The attempt counter survives, or the budget below can never run out.
        failureCount: execution.observation?.failureCount ?? 0,
      };
      this.save(execution);
      return;
    }
    execution.observation = { status: "fresh", lastObservedAt: new Date().toISOString(), lastRunnerState: value.state, failureCount: 0, nextRetryAt: new Date(Date.now() + 1_000).toISOString() };
    execution.state = value.state === "queued" ? "queued" : value.state === "unknown" ? "unknown" : "running";
    execution.finalization = "pending";
    execution.provenance = "pending";
    delete execution.error;
    delete execution.finishedAt;
    this.save(execution);
  }

  /** True while a record is retrying a commit that has already failed once. Both
   *  provenance commits are covered: an existing result pins `candidateResultRef`, a
   *  terminal failure pins `candidateFailure`, and without the second term the failure
   *  commit was reopened by every attempt and its budget could never run out. */
  private retryingPinnedCommit(execution: Record): boolean {
    return execution.finalization === "failed"
      && Boolean(execution.candidateResultRef || execution.candidateFailure)
      && execution.observation?.lastError?.code === "PROVENANCE_COMMIT_FAILED";
  }

  private assertTerminalEvidence(observed: ManagedExecution): void {
    if (!observed.receipt) return; // old Runner records remain readable, but cannot be restarted by recovery
    const evidence = observed.evidence;
    if (!evidence?.processTerminated || evidence.runnerInstanceId !== observed.receipt.runnerInstanceId
      || evidence.revision !== observed.receipt.revision)
      throw new RecoveryError("PROCESS_STATE_UNVERIFIABLE", "Runner has not supplied matching process termination evidence");
    if (observed.version && evidence.workspaceVersionDigest !== observed.version.digest)
      throw new RecoveryError("RESULT_NOT_COMMITTED", "Runner workspace receipt does not match its termination evidence");
    if (observed.result && !evidence.resultDigest)
      throw new RecoveryError("RESULT_NOT_COMMITTED", "Runner result has no immutable digest");
  }

  private async commitFailure(execution: Record, observed: ManagedExecution,
    finalizeFailure = this.recovery?.finalizeFailure): Promise<void> {
    if (execution.originalExecutionContext) {
      if (!finalizeFailure) throw new RecoveryError("PROVENANCE_COMMIT_FAILED", "Authoritative failure finalizer is unavailable");
      execution.candidateFailure ??= { state: observed.state as "failed" | "cancelled",
        finishedAt: observed.finishedAt ?? new Date().toISOString(),
        ...(observed.startedAt ? { startedAt: observed.startedAt } : {}), ...(observed.error ? { error: observed.error } : {}) };
      this.save(execution);
      await finalizeFailure(execution.originalExecutionContext, execution.candidateFailure);
    }
    this.finish(execution, { state: observed.state, provenance: "committed", error: observed.error, outcome: observedOutcome(observed) });
    // Context-backed failures already used the immutable finalizer above.
    // Legacy managed dispatch recorded uncertainty until this verified outcome.
    if (!execution.originalExecutionContext) await this.recordAdoptedOutcome(execution, observed);
  }

  private async existingResult(execution: Record, observed: ManagedExecution): Promise<ShellExecutionResult> {
    if (execution.candidateResultRef)
      return JSON.parse((await this.versions.readState(execution.candidateResultRef)).toString()) as ShellExecutionResult;
    const result = { ...observed.result!, workspaceVersion: observed.version! };
    // Pin before invoking any side-effecting finalizer. Runner clock conversion may
    // differ on later requests, but retries must consume these same immutable bytes.
    execution.runnerVersionId = observed.version!.digest;
    execution.candidateResultRef = await this.versions.put("agent-state", JSON.stringify(result), "application/json");
    this.save(execution);
    return result;
  }

  private unavailable(execution: Record, error: unknown, fallback = "OBSERVATION_UNAVAILABLE"): void {
    if (error instanceof RecoveryError && error.code === "STALE_OBSERVER") return;
    const httpStatus = observationHttpStatus(observationFailureChain(error));
    const authorization = error instanceof Error && /not allowed|may not run|may only run|Session.*(?:not found|archived)|not writable|not available to this Agent|Runner.*not.*allow/i.test(error.message);
    const explicitCode = (error as { code?: unknown } | undefined)?.code;
    const code = error instanceof RecoveryError ? error.code
      : explicitCode === "RESULT_DIGEST_MISMATCH" || explicitCode === "EXECUTION_RESULT_CONFLICT" ? explicitCode
      : authorization ? "AUTHORIZATION_REVOKED"
      : httpStatus === 401 || httpStatus === 403 ? "AUTHORIZATION_REVOKED"
      : httpStatus === 404 ? "EXECUTION_NOT_FOUND" : fallback;
    const retryable = !["AUTHORIZATION_REVOKED", "EXECUTION_NOT_FOUND", "ORIGINAL_RUNNER_MISMATCH",
      "EXECUTION_IDENTITY_MISMATCH", "EXECUTION_ID_CONFLICT", "RESULT_DIGEST_MISMATCH", "EXECUTION_RESULT_CONFLICT",
      "PROCESS_STATE_UNVERIFIABLE", "RECOVERY_CONTEXT_UNAVAILABLE"].includes(code)
      && (httpStatus === undefined || httpStatus >= 500);
    const failureCount = (execution.observation?.failureCount ?? 0) + 1;
    // A failed provenance commit is deterministic: the same bytes are committed
    // again, so a storage problem either clears within a few attempts or never.
    // Past this limit the retry only rewrites the ledger every few seconds,
    // which kept a session's export revision moving forever (#1018). The record
    // stays `unknown` and keeps blocking new work — an unconfirmed outcome is
    // settled by an explicit cancel, not by a timeout — it just stops churning.
    // `>=`, not `>`: the limit is a number of attempts, so the fifth exhausting
    // attempt stops the loop and the message below names the same number.
    const commitRetryExhausted = fallback === "PROVENANCE_COMMIT_FAILED" && failureCount >= COMMIT_RETRY_LIMIT;
    // Never retain arbitrary HTTP bodies, command arguments or authentication values.
    const transportCode = observationFailureChain(error).map(failure => failure.code)
      .find((value): value is string => typeof value === "string" && /^(?:E[A-Z0-9_]{1,30}|UND_ERR_[A-Z0-9_]+)$/.test(value));
    const exhausted = error instanceof Error ? /Runner status remained unavailable after (\d+) consecutive attempts/.exec(error.message) : null;
    const baseDetail = error instanceof RecoveryError ? error.message
      : explicitCode === "RESULT_DIGEST_MISMATCH" || explicitCode === "EXECUTION_RESULT_CONFLICT"
        ? RUNNER_CONFLICT_MESSAGES[explicitCode]
      : httpStatus ? `Runner observation returned HTTP ${httpStatus}`
      : `${exhausted ? exhausted[0] : fallback === "PROVENANCE_COMMIT_FAILED"
        ? "Existing execution result could not be committed; retry uses the same result"
        : "Runner observation is unavailable; the original execution was not replayed"}${transportCode ? ` (${transportCode})` : ""}`;
    // Keep the underlying short reason where it is safe to persist it, without
    // copying remote HTTP bodies, command arguments or credentials.
    const reason = safeFailureReason(error);
    const detail = reason && !baseDetail.includes(reason) ? `${baseDetail}: ${reason}` : baseDetail;
    // Diagnosability without opening the redaction boundary this function
    // documents above: the underlying code is an allowlisted identifier and the
    // short reason is redacted; raw remote response bodies are never retained.
    const safeCause = transportCode ?? underlyingErrorCode(error);
    // The stopped explanation has to land in `execution.error`: that is the field the
    // panel renders (`AgentActivityPanel.tsx:99`), while `observation.lastError` is not
    // read by any client. Churn-safe: the export projection takes `lastError.code`, and
    // the stop happens once because nothing reschedules it afterwards.
    const stopped = `${detail}. Retrying the commit stopped after ${COMMIT_RETRY_LIMIT} attempts; the result may still exist on the Runner. This workspace refuses new shell commands until this execution settles: restarting the local service retries the commit once, and cancel asks the Runner to stop it.`;
    execution.error = commitRetryExhausted ? stopped : detail;
    execution.state = "unknown";
    execution.provenance = "unconfirmed";
    execution.finalization = fallback === "PROVENANCE_COMMIT_FAILED" ? "failed" : "pending";
    delete execution.finishedAt;
    execution.observation = { ...execution.observation, status: "blocked", failureCount,
      ...(retryable && !commitRetryExhausted ? { nextRetryAt: new Date(Date.now() + Math.min(1_000 * 2 ** Math.min(failureCount - 1, 6), 60_000)).toISOString() } : {}),
      lastError: { code, message: commitRetryExhausted ? stopped : detail,
        retryable: retryable && !commitRetryExhausted,
        ...(safeCause && safeCause !== code ? { cause: safeCause } : {}), ...(httpStatus ? { httpStatus } : {}) } };
    if (!retryable || commitRetryExhausted) delete execution.observation.nextRetryAt;
    this.save(execution);
  }

  /** The Runner answered a submission with a definite 4xx: the command never ran.
   *  Settle it failed (committed) with a visible error instead of an unknown outcome. */
  private rejectSubmission(execution: Record, error: unknown): void {
    const httpStatus = observationHttpStatus(observationFailureChain(error));
    const code = httpStatus === 404 ? "EXECUTION_NOT_FOUND"
      : httpStatus === 401 || httpStatus === 403 ? "AUTHORIZATION_REVOKED" : "SUBMISSION_REJECTED";
    const detail = httpStatus === 404
      ? "Runner did not find this execution for the requesting Agent; the command was not run"
      : `Runner rejected the execution submission (HTTP ${httpStatus ?? "unknown"}); the command was not run`;
    execution.observation = { ...execution.observation, status: "blocked",
      failureCount: (execution.observation?.failureCount ?? 0) + 1,
      lastError: { code, message: detail, retryable: false, ...(httpStatus ? { httpStatus } : {}) } };
    this.finish(execution, { state: "failed", provenance: "committed", error: detail, outcome: "infrastructure-failed" });
  }

  /** True when the Runner has definitively refused to hand over an execution it
   *  had already accepted: 401/403 mean "not yours any more", 404 means "not
   *  there". None of these become readable by waiting, so they are terminal.
   *  Only when no result was captured yet: once `existingResult` has pinned the
   *  bytes, a later refusal is a recoverable finalization failure, not an
   *  unreadable result. */
  private acceptedButUnreadable(execution: Record, error: unknown): boolean {
    if (!execution.accepted || execution.candidateResultRef) return false;
    const httpStatus = observationHttpStatus(observationFailureChain(error));
    return httpStatus === 401 || httpStatus === 403 || httpStatus === 404;
  }

  /** Settle an accepted execution whose result can no longer be read. It is
   *  recorded as failed with committed provenance, and the message says what is
   *  actually known: the command was accepted and may have run, but the Runner
   *  will not return its result, so the workspace must be inspected before
   *  anything is re-run. */
  private failUnreadableResult(execution: Record, error: unknown): void {
    const httpStatus = observationHttpStatus(observationFailureChain(error));
    const code = httpStatus === 404 ? "EXECUTION_NOT_FOUND" : "AUTHORIZATION_REVOKED";
    const detail = "Runner accepted this command but would not return its result"
      + ` (HTTP ${httpStatus ?? "unknown"}). The outcome could not be read;`
      + " inspect the workspace before running anything again.";
    execution.observation = { ...execution.observation, status: "blocked",
      failureCount: (execution.observation?.failureCount ?? 0) + 1,
      lastError: { code, message: detail, retryable: false, ...(httpStatus ? { httpStatus } : {}) } };
    this.finish(execution, { state: "failed", provenance: "committed", error: detail, outcome: "infrastructure-failed" });
  }

  /** Observation and existing-result finalization only. This method cannot submit. */
  async reconcile(id: string, owner: ExecutionOwner, handlers = this.recovery, runner?: RunnerResolver, signal?: AbortSignal): Promise<AgentShellExecution> {
    let execution = this.record(id, owner);
    // `finish()` is the only writer of `finalization: "committed"`, and a cancel
    // settlement is deliberately left `provenance: "unconfirmed"`, so provenance alone
    // does not identify it. Without this term the status read the workspace guard tells
    // the agent to make (`get`/`wait` reconcile before reading) would push a settled
    // record back to `unknown` and re-block the workspace — #1012 again.
    if (execution.historical || execution.provenance === "committed" || execution.finalization === "committed"
      || this.active.has(id) || (!handlers && !runner) || this.closed) return this.get(id, owner);
    if (!this.acquire(id)) return this.get(id, owner);
    const heartbeat = this.heartbeat(id);
    let following = false;
    const work = Promise.resolve().then(async () => {
      execution = this.record(id, owner);
      try {
        if (!execution.originalExecutionContext && runner) {
          const timeout = AbortSignal.timeout(RUNNER_REQUEST_TIMEOUT_MS);
          let observed: ManagedExecution;
          try {
            observed = await runner(execution.runnerId).getShellExecution(id, ownerOf(execution), signal ? AbortSignal.any([signal, timeout]) : timeout);
            assertOwner(execution, observed);
            runner(execution.runnerId);
          } catch (error) {
            this.log.warn("shell_execution_reconcile_failed", { ...correlation(execution), ...failureFields(error), ...this.connection(execution.runnerId) });
            return;
          }
          this.observed(execution, observed);
          if (terminal(observed.state)) await this.settle(execution, observed);
          else {
            execution.provenance = "pending";
            delete execution.finishedAt;
            delete execution.error;
            this.notifications.reopenExecution(execution, id);
            this.save(execution);
            const follow = this.follow(execution, () => runner(execution.runnerId), observed)
              .then(final => this.settle(execution, final))
              .catch((error: unknown) => {
                this.log.warn("shell_execution_unconfirmed", { ...correlation(execution), accepted: true, stage: "observation",
                  ...failureFields(error), ...this.connection(execution.runnerId) });
                this.unavailable(execution, error, "OBSERVATION_UNAVAILABLE");
              }).catch(() => undefined)
              .finally(() => { clearInterval(heartbeat); this.release(id); this.active.delete(id); });
            following = true;
            this.active.set(id, follow);
          }
          const reconciled = this.record(id, owner);
          this.log.info("shell_execution_reconciled", { ...correlation(execution), runnerState: observed.state,
            state: reconciled.state, provenance: reconciled.provenance });
          return;
        }
        if (!handlers || !execution.originalExecutionContext || !execution.expectedRunnerInstanceId)
          throw new RecoveryError("RECOVERY_CONTEXT_UNAVAILABLE", "Original execution context or Runner identity is missing; inspect existing logs. A new run is not safe automatically.");
        if (execution.originalExecutionContext.executionId !== execution.id || execution.originalExecutionContext.sessionId !== execution.sessionId
          || execution.originalExecutionContext.agentId !== execution.agentId || execution.originalExecutionContext.runnerId !== execution.runnerId)
          throw new RecoveryError("EXECUTION_IDENTITY_MISMATCH", "Stored execution context does not match its original owner and Runner");
        execution.observation = { ...execution.observation, status: "reconciling", failureCount: execution.observation?.failureCount ?? 0 };
        this.save(execution);
        const client = handlers.runner(publicRecord(execution));
        const observed = await client.getShellExecution(id, owner, AbortSignal.timeout(10_000));
        handlers.runner(publicRecord(execution)); // permissions may change during the read
        this.observed(execution, observed);
        if (observed.state === "unknown") throw new RecoveryError("PROCESS_STATE_UNVERIFIABLE", "Runner cannot verify the original process state; do not start a replacement");
        if (!terminal(observed.state)) return;
        this.assertTerminalEvidence(observed);
        if (!observed.result && (observed.state === "failed" || observed.state === "cancelled") && (observed.version || !observed.startedAt)) {
          if (observed.version) execution.runnerVersionId = observed.version.digest;
          await this.commitFailure(execution, observed, handlers.finalizeFailure);
          return;
        }
        if (!observed.result || !observed.version || (!execution.originalExecutionContext.explicitHandoff && !observed.result.workspaceSnapshot))
          throw new RecoveryError("RESULT_NOT_COMMITTED", "Runner terminated without a committed result; recovery will not rerun it");
        const candidate = await this.existingResult(execution, observed);
        const guardedClient = new Proxy(client, { get(target, key) {
          const value = Reflect.get(target, key);
          if (typeof value !== "function") return value;
          return async (...args: unknown[]) => {
            handlers.runner(publicRecord(execution));
            const output: unknown = await value.apply(target, args);
            handlers.runner(publicRecord(execution));
            return output;
          };
        } });
        const status = observedStatus(observed);
        if (status === "unconfirmed") throw new RecoveryError("RESULT_NOT_COMMITTED", "Runner outcome remains unconfirmed");
        const result = await handlers.finalize(execution.originalExecutionContext, candidate, guardedClient, status);
        handlers.runner(publicRecord(execution));
        execution.resultRef = await this.versions.put("agent-state", JSON.stringify(result), "application/json");
        this.finish(execution, { state: observed.state, provenance: "committed", outcome: observedOutcome(observed) });
      } catch (error) { this.unavailable(execution, error, execution.observation?.lastRunnerState && terminal(execution.observation.lastRunnerState) ? "PROVENANCE_COMMIT_FAILED" : "OBSERVATION_UNAVAILABLE"); }
    }).catch(() => undefined).finally(() => { if (!following) { clearInterval(heartbeat); this.release(id); this.active.delete(id); } });
    this.active.set(id, work);
    await work;
    return this.get(id, owner);
  }

  private record(id: string, owner: ExecutionOwner): Record {
    const row = this.db.prepare("SELECT record FROM shell_executions WHERE id = ? AND session = ? AND agent = ?")
      .get(id, owner.sessionId, owner.agentId);
    if (!row) throw new Error("Execution not found for this Agent");
    return readRecord(String(row.record));
  }

  snapshot(sessionId: string, agentId?: string): Record[] {
    const where = agentId === undefined ? "session = ?" : "session = ? AND agent = ?";
    const args = agentId === undefined ? [sessionId] : [sessionId, agentId];
    return this.db.prepare(`SELECT record FROM shell_executions WHERE ${where} ORDER BY rowid`).all(...args)
      .map((row) => publicRecord(readRecord(String(row.record))));
  }

  /**
   * The executions as the export revision should see them: only what a package
   * would carry, never the retry bookkeeping.
   *
   * `snapshot()` includes `observation.nextRetryAt` and `failureCount`, which a
   * rescheduled retry rewrites every few seconds while the session itself is
   * unchanged. Hashing that made the revision move forever, so a session with
   * one execution stuck in the commit-retry loop could never be exported
   * (#1018). A real change — state, provenance, finalization, the error code or
   * the committed result — still changes this projection.
   */
  revisionSnapshot(sessionId: string): Array<{
    accepted: boolean; error: string | undefined; finalization: string | undefined;
    finishedAt: string | undefined; id: string; provenance: string;
    resultRef: unknown; startedAt: string | undefined; state: string;
  }> {
    return this.snapshot(sessionId).map((record) => ({
      accepted: record.accepted,
      error: (record.observation?.lastError as { code?: string } | undefined)?.code,
      finalization: record.finalization,
      finishedAt: record.finishedAt,
      id: record.id,
      provenance: record.provenance,
      resultRef: record.resultRef,
      startedAt: record.startedAt,
      state: record.state,
    }));
  }

  list(owner: ExecutionOwner): AgentShellExecution[] {
    return this.snapshot(owner.sessionId).filter((item) => item.agentId === owner.agentId).map(({ resultRef: _, ...item }) => ({ ...item, recovery: item.recovery ?? unknownRecovery() }));
  }

  /** Background executions for several Sessions from one durable read. The
   *  session list summary must not issue a query per Session or per owner. */
  backgroundBySessions(sessionIds: readonly string[]): Map<string, AgentShellExecution[]> {
    const result = new Map<string, AgentShellExecution[]>();
    if (!sessionIds.length) return result;
    const rows = this.db.prepare("SELECT session, record FROM shell_executions WHERE session IN (SELECT value FROM json_each(?)) ORDER BY rowid")
      .all(JSON.stringify([...new Set(sessionIds)])) as Array<{ session: string; record: string }>;
    for (const row of rows) {
      const record = readRecord(row.record);
      if (record.background !== true) continue;
      const session = String(row.session);
      const list = result.get(session) ?? [];
      const { resultRef: _, ...execution } = publicRecord(record);
      list.push({ ...execution, recovery: execution.recovery ?? unknownRecovery() } as AgentShellExecution);
      result.set(session, list);
    }
    return result;
  }

  /** The catalog entry alone: state and timestamps without reading the result payload. */
  find(id: string, owner: ExecutionOwner): AgentShellExecution {
    const { resultRef: _, ...execution } = publicRecord(this.record(id, owner));
    return { ...execution, recovery: execution.recovery ?? unknownRecovery() };
  }

  async get(id: string, owner: ExecutionOwner): Promise<AgentShellExecution> {
    const { resultRef, ...execution } = publicRecord(this.record(id, owner));
    execution.recovery ??= unknownRecovery();
    if (!resultRef) return execution;
    const result = JSON.parse((await this.versions.readState(resultRef)).toString()) as ShellExecutionResult;
    if (execution.runnerId === "local") return { ...execution, result };
    // Runner-owned objects are external evidence. Exposing them as local
    // ObjectRefs makes Agent turn closure validation read absent API blobs.
    // Convert on read so results persisted by older APIs are safe to inspect too.
    const { workspaceSnapshot, workspaceVersion, ...output } = result;
    const scoped = ({ digest, ...ref }: AgentStateRef) => ({ ...ref, runnerId: execution.runnerId, objectId: digest });
    return { ...execution, result: { ...output,
      ...(workspaceSnapshot ? { workspaceSnapshot: scoped(workspaceSnapshot) } : {}),
      ...(workspaceVersion ? { workspaceVersion: scoped(workspaceVersion) } : {}),
    } };
  }

  async restoreHistorical(source: AgentShellExecution): Promise<void> {
    const { result, runnerVersionId: _version, ...execution } = source;
    // Runner workspace receipts address another installation, not this one.
    const output = result ? portableShellResult(result) : undefined;
    const resultRef = result ? await this.versions.put("agent-state", JSON.stringify(output), "application/json") : undefined;
    this.save({ ...execution, historical: true, resultRef,
      state: terminal(source.state) && source.state !== "unknown" ? source.state : "cancelled",
      finishedAt: source.finishedAt ?? new Date().toISOString(),
    });
  }

  /** Return only after the Runner acknowledges acceptance (or an explicit unknown outcome). */
  async start(owner: ExecutionOwner, { ownerSignal, background, ...identity }: { runnerId: string; workspaceId: string; turnId: string; ownerSignal?: AbortSignal; background?: boolean },
    runner: () => RunnerClient, recordExecution: RecordExecution, contextOrAttempt?: ((id: string) => ShellExecutionContext) | RecoveryAttempt,
    finalizeFailure?: ExecutionRecoveryHandlers["finalizeFailure"], continuation?: RecoveryAttempt): Promise<AgentShellExecution> {
    ownerSignal?.throwIfAborted();
    if (this.isTurnStopped(owner.sessionId, identity.turnId)) throw new Error("Run stopped before the execution started");
    const context = typeof contextOrAttempt === "function" ? contextOrAttempt : undefined;
    const recoveryAttempt = typeof contextOrAttempt === "function" ? continuation : contextOrAttempt;

    if (this.closed) throw new Error("Shell execution storage is closed");
    if (recoveryAttempt) {
      assertRecoveryContext(recoveryAttempt.context);
      if (!/^[a-f0-9]{64}$/.test(recoveryAttempt.requestDigest)) throw new Error("INVALID_RECOVERY_REQUEST_DIGEST");
      const previous = this.db.prepare("SELECT request_digest, execution FROM recovery_attempts WHERE session = ? AND agent = ? AND token = ?")
        .get(owner.sessionId, owner.agentId, recoveryAttempt.context.attemptToken);
      if (previous) {
        if (previous.request_digest !== recoveryAttempt.requestDigest) throw new Error("RECOVERY_ATTEMPT_CONFLICT");
        return this.get(String(previous.execution), owner); // including unknown: NEVER redispatch
      }
      const parent = this.record(recoveryAttempt.context.parentExecutionId, owner);
      if (parent.runnerId !== identity.runnerId || parent.workspaceId !== identity.workspaceId) throw new Error("RECOVERY_TARGET_MISMATCH");
      if (!recoverable(parent) || parent.provenance !== "committed" || !parent.runnerVersionId
        || parent.recovery?.capability !== "supported" || parent.recovery.manifestRef?.objectId !== recoveryAttempt.context.manifestDigest
        || !parent.recovery.manifest?.continuation.points.some(point => point.id === recoveryAttempt.context.recoveryPointId)) {
        throw new Error("ORIGINAL_NOT_RECOVERABLE");
      }
    }
    const execution: Record = { ...owner, ...identity, id: randomUUID(), state: "queued",
      queuedAt: new Date().toISOString(), accepted: false, provenance: "pending", dispatchPhase: "prepared", finalization: "pending",
      ...(background !== undefined ? { background } : {}),
      ...(recoveryAttempt ? { recoveryContext: recoveryAttempt.context } : {}) };
    if (context) {
      execution.originalExecutionContext = context(execution.id);
      // The command is public metadata for background task surfaces, but the
      // private recovery context is not: store the command on the record at
      // creation so legacy/private contexts are never projected into the public shape.
      if (background === true && typeof execution.originalExecutionContext.code === "string") {
        execution.command = execution.originalExecutionContext.code;
      }
      if (execution.originalExecutionContext.toolCallId) {
        // A replay of one logical tool call has the same ID even after API restart.
        execution.id = `shell:${stableDigest({ ...owner, turnId: identity.turnId, toolCallId: execution.originalExecutionContext.toolCallId })}`;
        execution.originalExecutionContext.executionId = execution.id;
        const { id: _epochId, createdAt: _epochCreated, reason: _epochReason, memoryLostReason: _memoryReason,
          ...permissionScope } = execution.originalExecutionContext.permissionEpoch;
        execution.submissionDigest = stableDigest({ identity, context: { ...execution.originalExecutionContext, permissionEpoch: permissionScope },
          ...(recoveryAttempt ? { recoveryAttempt } : {}) });
        const existing = this.db.prepare("SELECT record FROM shell_executions WHERE id = ?").get(execution.id);
        if (existing) {
          const original = readRecord(String(existing.record));
          if (original.submissionDigest !== execution.submissionDigest || original.sessionId !== owner.sessionId || original.agentId !== owner.agentId)
            throw new RecoveryError("EXECUTION_ID_CONFLICT", "Logical submission identity was already used with a different request");
          return this.get(original.id, owner);
        }
      }
    }
    if (context) {
      const uncertain = this.snapshot(owner.sessionId).find(record => record.runnerId === identity.runnerId
        && record.workspaceId === identity.workspaceId && record.state === "unknown");
      if (uncertain?.id === execution.id && execution.submissionDigest) {
        const original = this.record(execution.id, owner);
        if (original.submissionDigest === execution.submissionDigest) return this.get(execution.id, owner);
        throw new RecoveryError("EXECUTION_ID_CONFLICT", "Logical submission identity was already used with a different request");
      }
      // Any unconfirmed outcome in this workspace blocks new work: it must be
      // inspected first and a replacement is never submitted automatically. When
      // the record also lacks a recovery context there is no auto-recovery path
      // at all, so the message explains that limit and how to proceed safely.
      // snapshot() strips originalExecutionContext via publicRecord, so read the full
      // record here to distinguish a recoverable unknown from a legacy one.
      if (uncertain) {
        const row = this.db.prepare("SELECT record FROM shell_executions WHERE id = ? AND session = ?").get(uncertain.id, owner.sessionId);
        const full = row ? readRecord(String(row.record)) : undefined;
        const summary = unconfirmedOutcomeSummary(full ?? uncertain);
        const message = full?.originalExecutionContext
          ? `Execution ${uncertain.id} has an unconfirmed outcome (${summary}). Inspect execution_status to re-synchronize it before starting more work in this workspace; if the outcome cannot be confirmed, call execution_cancel(execution_id="${uncertain.id}") to explicitly settle it as cancelled (it may have run; inspect workspace side effects) before starting new work. No replacement was submitted.`
          : `Execution ${uncertain.id} has an unconfirmed outcome (${summary}) and no recovery context; it cannot be auto-recovered and keeps this workspace blocked until explicitly settled. Inspect execution_status/execution_logs before continuing; if the outcome cannot be confirmed, call execution_cancel(execution_id="${uncertain.id}") to explicitly settle it as cancelled (it may have run; inspect workspace side effects). No replacement was submitted. New work in a separate workspace is only safe when it shares no mutable resources or external side effects (such as the same external target or remote resource) with this unknown task — switching workspaces is not a generally safe way to re-run it.`;
        throw new RecoveryError("ORIGINAL_EXECUTION_UNCONFIRMED", message);
      }
    }
    this.db.exec("SAVEPOINT recovery_intent");
    try {
      this.save(execution); // intent and continuation token precede the only submission attempt
      if (recoveryAttempt) this.db.prepare("INSERT INTO recovery_attempts VALUES (?, ?, ?, ?, ?)")
        .run(owner.sessionId, owner.agentId, recoveryAttempt.context.attemptToken, recoveryAttempt.requestDigest, execution.id);
      this.db.exec("RELEASE recovery_intent");
    } catch (error) {
      this.db.exec("ROLLBACK TO recovery_intent; RELEASE recovery_intent");
      if (recoveryAttempt) {
        const existing = this.db.prepare("SELECT request_digest, execution FROM recovery_attempts WHERE session = ? AND agent = ? AND token = ?")
          .get(owner.sessionId, owner.agentId, recoveryAttempt.context.attemptToken);
        if (existing) {
          if (existing.request_digest !== recoveryAttempt.requestDigest) throw new Error("RECOVERY_ATTEMPT_CONFLICT");
          return this.get(String(existing.execution), owner);
        }
      }
      // Another API can win between the optimistic lookup and atomic insert/CAS.
      // Return that same intent, never schedule a second dispatch closure.
      if (execution.submissionDigest) {
        const row = this.db.prepare("SELECT record FROM shell_executions WHERE id = ?").get(execution.id);
        if (row) {
          const original = readRecord(String(row.record));
          if (original.submissionDigest === execution.submissionDigest && original.sessionId === owner.sessionId && original.agentId === owner.agentId)
            return this.get(original.id, owner);
          throw new RecoveryError("EXECUTION_ID_CONFLICT", "Logical submission identity was already used with a different request");
        }
      }
      throw error;
    }
    this.acquire(execution.id);
    const heartbeat = this.heartbeat(execution.id);
    let acknowledge!: () => void;
    const accepted = new Promise<void>((resolve) => { acknowledge = resolve; });
    let observed: ManagedExecution | undefined;
    let stage: "submission" | "observation" | "finalization" = "submission";
    const stopOwnedExecution = () => {
      void Promise.resolve().then(() => runner().cancelShellExecution(execution.id, owner, AbortSignal.timeout(RUNNER_REQUEST_TIMEOUT_MS)))
        .catch(error => this.log.warn("shell_execution_owner_cancel_failed", { ...correlation(execution), ...failureFields(error) }));
    };
    const work = Promise.resolve().then(async () => {
      try {
        if (this.isTurnStopped(execution.sessionId, execution.turnId)) {
          // The turn was stopped between start() and dispatch: settle locally
          // without ever submitting the command to the Runner.
          this.suppressExecutionNotice(execution);
          this.notifications.markRead(owner, "execution", execution.id);
          this.finish(this.record(execution.id, owner), { state: "cancelled", provenance: "unconfirmed",
            error: "Run stopped before the execution was dispatched", outcome: "cancelled" });
          acknowledge();
          return;
        }
        const result = await recordExecution(execution.id, async (request) => {
          if (this.isTurnStopped(execution.sessionId, execution.turnId)) throw new TurnStoppedBeforeDispatchError();
          if (execution.originalExecutionContext && typeof runner().health === "function") {
            const health = await runner().health();
            execution.expectedRunnerInstanceId = health.runnerInstanceId;
          }
          execution.dispatchPhase = "dispatching";
          this.save(execution);
          observed = await runner().startShellExecution(request, AbortSignal.timeout(10_000));
          this.observed(execution, observed);
          if (!terminal(observed.state) && this.isTurnStopped(execution.sessionId, execution.turnId)) {
            // Stop raced the Runner acceptance: mark the notice suppressed and
            // cancel by the accepted ID while the follow loop collects the outcome.
            this.suppressExecutionNotice(execution);
            stopOwnedExecution();
          }
          if (ownerSignal && !terminal(observed.state)) {
            // A timeout may race the Runner's acceptance. Cancel by the accepted ID
            // and keep observing until the Runner confirms the process outcome.
            if (ownerSignal.aborted) stopOwnedExecution();
            else ownerSignal.addEventListener("abort", stopOwnedExecution, { once: true });
          }
          acknowledge();
          stage = "observation";
          observed = await this.follow(execution, runner, observed, (value) => { observed = value; });
          stage = "finalization";
          if (observed.state === "unknown") throw new RecoveryError("PROCESS_STATE_UNVERIFIABLE", "Runner cannot verify the original process state; do not start a replacement");
          this.assertTerminalEvidence(observed);
          if (!observed.result && (observed.state === "failed" || observed.state === "cancelled")
            && settledObservation(observed)) {
            throw new RecordedRunnerFailure(observed.error ?? `Execution ${observed.state} before producing a result`);
          }
          if (!observed.result || !observed.version || (!request.explicitHandoff && !observed.result.workspaceSnapshot)) {
            throw new Error(observed.error ?? "Runner ended without a committed result; inspect its state before retrying");
          }
          // The envelope receipt is authoritative, including older Runners
          // that do not duplicate it inside the result payload.
          return this.existingResult(execution, observed);
        }, () => observedStatus(observed));
        execution.recovery = projectExecutionRecovery(observed?.recovery);
        execution.resultRef = await this.versions.put("agent-state", JSON.stringify(result), "application/json");
        execution.runnerVersionId = observed!.version!.digest;
        this.finish(execution, { state: observed!.state, provenance: "committed", outcome: observedOutcome(observed!) });
      } catch (error) {
        if (error instanceof TurnStoppedBeforeDispatchError) {
          this.suppressExecutionNotice(execution);
          this.notifications.markRead(owner, "execution", execution.id);
          this.finish(this.record(execution.id, owner), { state: "cancelled", provenance: "unconfirmed",
            error: "Run stopped before the execution was dispatched", outcome: "cancelled" });
          return;
        }
        // A lost submit response or failed provenance does not prove the command did not run.
        const recorded = error instanceof RecordedRunnerFailure;
        execution.recovery = projectExecutionRecovery(observed?.recovery);
        if (observed?.version) execution.runnerVersionId = observed.version.digest;
        if (!recorded) {
          this.log.warn("shell_execution_unconfirmed", { ...correlation(execution), accepted: execution.accepted, stage,
            ...failureFields(error), ...this.connection(execution.runnerId) });
        }
        if (recorded) {
          try { await this.commitFailure(execution, observed!, finalizeFailure); }
          catch (failure) { this.unavailable(execution, failure, "PROVENANCE_COMMIT_FAILED"); }
        } else if (!execution.accepted && submissionRejected(error)) {
          // The Runner refused the submission outright: the command never ran,
          // so this is a definite failure, not an unknown outcome. Settle it
          // failed so the tool call fails visibly instead of blocking the run.
          this.rejectSubmission(execution, error);
        } else if (this.acceptedButUnreadable(execution, error)) {
          // Accepted, but the Runner will not hand the finished execution over
          // (401/403/404 — #998's finalization-stage "Execution not found for
          // this Agent"). Nothing here is retryable and there is no result to
          // wait for, so an unknown outcome only keeps the tool call and the
          // run alive forever.
          this.failUnreadableResult(execution, error);
        } else this.unavailable(execution, error, !execution.accepted ? "SUBMIT_OUTCOME_UNKNOWN" : observed && terminal(observed.state) ? "PROVENANCE_COMMIT_FAILED" : "OBSERVATION_UNAVAILABLE");
      } finally {
        ownerSignal?.removeEventListener("abort", stopOwnedExecution);
        acknowledge();
      }
    }).catch(() => {
      // Storage failures must not become an unhandled rejection or a successful completion.
      acknowledge();
    }).finally(() => { clearInterval(heartbeat); this.release(execution.id); this.active.delete(execution.id); });
    this.active.set(execution.id, work);
    await accepted;
    return this.get(execution.id, owner);
  }

  /**
   * Query the same Execution ID until the Runner reports a terminal state.
   * A retryable failure only delays the next query and any answer resets the
   * count; MAX_CONSECUTIVE_OBSERVATION_FAILURES in a row ends the observation,
   * never the command, and is never answered by submitting it again.
   */
  private async follow(execution: Record, runner: () => RunnerClient, first: ManagedExecution,
    seen: (value: ManagedExecution) => void = () => undefined): Promise<ManagedExecution> {
    let observed = first;
    let failures = 0;
    let delayMs = this.pollMs;
    while (true) {
      this.observed(execution, observed);
      seen(observed);
      // When it started, on this machine's clock. The Runner reports its
      // own `startedAt`, and a machine whose clock nobody disciplines can
      // be minutes off — copying it here would file the start before the
      // queue time and scramble every timeline built from these records.
      if (observed.startedAt && !execution.startedAt) execution.startedAt = new Date().toISOString();
      // Runner termination is not API completion until provenance has committed.
      execution.state = observed.state === "queued" ? "queued" : "running";
      this.save(execution);
      if (terminal(observed.state)) return observed;
      await this.waitForPoll(delayMs);
      if (this.closed) throw new RecoveryError("API_SHUTDOWN", "API observation stopped; the original Runner execution was not cancelled");
      try {
        observed = await runner().getShellExecution(execution.id, ownerOf(execution), AbortSignal.timeout(RUNNER_REQUEST_TIMEOUT_MS));
        runner(); // re-check authorization after network I/O
        if (failures) this.log.info("shell_execution_observation_recovered", { ...correlation(execution), consecutiveFailures: failures });
        failures = 0;
        delayMs = this.pollMs;
      } catch (error) {
        const retryable = retryableObservationFailure(error);
        failures++;
        const exhausted = !retryable || failures >= MAX_CONSECUTIVE_OBSERVATION_FAILURES;
        // The command has already been accepted. A failed status read is
        // not a failed execution; query the same ID again, never submit it.
        delayMs = Math.min(this.pollMs * 2 ** (failures - 1), MAX_OBSERVATION_RETRY_DELAY_MS);
        this.log.warn("shell_execution_observation_failed", { ...correlation(execution), consecutiveFailures: failures,
          maxConsecutiveFailures: MAX_CONSECUTIVE_OBSERVATION_FAILURES, retryable, ...(exhausted ? {} : { retryInMs: delayMs }),
          ...failureFields(error), ...this.connection(execution.runnerId) });
        if (!retryable) throw error;
        if (exhausted) {
          throw new Error(`Runner status remained unavailable after ${failures} consecutive attempts: ${errorDetail(error)}`, { cause: error });
        }
      }
    }
  }

  /** Adopt the Runner's terminal record under the same rules as an uninterrupted observation. */
  private async settle(execution: Record, observed: ManagedExecution): Promise<void> {
    execution.recovery = projectExecutionRecovery(observed.recovery);
    if (observed.state !== "unknown") this.assertTerminalEvidence(observed);
    if (observed.version) execution.runnerVersionId = observed.version.digest;
    if (observed.state !== "unknown" && observed.result && observed.version) {
      execution.resultRef = await this.versions.put("agent-state",
        JSON.stringify({ ...observed.result, workspaceVersion: observed.version }), "application/json");
      delete execution.error;
      // Drop the premature "unconfirmed" notice so finish can insert the real outcome.
      this.notifications.reopenExecution(ownerOf(execution), execution.id);
      this.finish(execution, { state: observed.state, provenance: "committed", outcome: observedOutcome(observed) });
      await this.recordAdoptedOutcome(execution, observed);
      return;
    }
    if ((observed.state === "failed" || observed.state === "cancelled") && settledObservation(observed)) {
      this.notifications.reopenExecution(ownerOf(execution), execution.id);
      this.finish(execution, { state: observed.state, provenance: "committed",
        error: observed.error ?? `Execution ${observed.state} before producing a result`, outcome: observedOutcome(observed) });
      await this.recordAdoptedOutcome(execution, observed);
      return;
    }
    // A Runner restart or an uncommitted end leaves the Runner itself without an outcome.
    const error = `Runner could not confirm the outcome: ${observed.error ?? "it ended without a committed result"}. The command was not replayed.`;
    this.unavailable(execution, new RecoveryError("PROCESS_STATE_UNVERIFIABLE", error), "OBSERVATION_UNAVAILABLE");
  }

  /**
   * Append the real provenance outcome for an execution that settle() just
   * committed. Failures here never undo the durable shell record.
   */
  private async recordAdoptedOutcome(execution: Record, observed: ManagedExecution): Promise<void> {
    const status = observedStatus(observed);
    if (status !== "succeeded" && status !== "failed" && status !== "cancelled") return;
    try {
      await this.outcomeAdopter?.({
        execution: this.find(execution.id, ownerOf(execution)),
        observed,
        status,
      });
    } catch (error) {
      this.log.warn("shell_execution_outcome_not_recorded", {
        ...correlation(execution), ...failureFields(error), ...this.connection(execution.runnerId),
      });
    }
  }

  private finish(execution: Record, patch: Pick<Record, "state" | "provenance"> & { error?: string; outcome?: ExecutionOutcome }): void {
    const next = { ...execution, ...patch, finalization: "committed" as const, finishedAt: new Date().toISOString() };
    if (!patch.error) delete next.error;
    if (!next.outcome) delete next.outcome;
    this.db.exec("SAVEPOINT shell_completion");
    try {
      this.save(next);
      this.db.prepare("UPDATE agent_notifications SET source = source || ':legacy-unknown', read_at = coalesce(read_at, ?) WHERE session = ? AND agent = ? AND kind = 'execution' AND source = ? AND message LIKE '%unknown%'")
        .run(Date.now(), execution.sessionId, execution.agentId, execution.id);
      // The model reads this line when the notice wakes it. A non-zero exit is a
      // completed execution (#2058), so without the verdict here a command that
      // failed reads as finished work.
      const verdict = next.outcome === "command-failed" ? "; the command exited non-zero"
        : next.outcome === "network-denied" ? "; the sandbox refused at least one outbound host" : "";
      this.notifications.complete(execution, execution.id,
        `Execution ${execution.id} on Runner ${execution.runnerId}: ${next.state}${verdict}; provenance ${next.provenance}. Use execution_status / execution_logs to inspect. Do not replay the command.`,
        { silent: this.noticeSuppressed(execution.id) });
      this.db.prepare("DELETE FROM shell_execution_notice_suppression WHERE execution = ?").run(execution.id);
      this.db.exec("RELEASE shell_completion");
    } catch (error) {
      this.db.exec("ROLLBACK TO shell_completion; RELEASE shell_completion");
      throw error;
    }
  }

  /**
   * A wait deadline never reaches the process controller. With a Runner
   * resolver, an unconfirmed execution is first reconciled with its Runner.
   */
  async wait(id: string, owner: ExecutionOwner, waitMs: number, signal?: AbortSignal, runner?: RunnerResolver): Promise<AgentShellExecution> {
    const execution = this.record(id, owner);
    if (!Number.isSafeInteger(waitMs) || waitMs < 0 || waitMs > MAX_EXECUTION_STATUS_WAIT_MS) {
      throw new Error(`wait_ms must be between 0 and ${MAX_EXECUTION_STATUS_WAIT_MS}`);
    }
    if (runner && (reconcilable(execution) || abandoned(execution, this.leaseLive(id)))) {
      let reconciliation = this.reconciling.get(id);
      if (!reconciliation && !this.active.has(id)) {
        reconciliation = this.reconcile(id, owner, this.recovery, runner, signal)
          .finally(() => this.reconciling.delete(id));
        this.reconciling.set(id, reconciliation);
      }
      await reconciliation;
    }
    const work = this.active.get(id);
    if (work && waitMs > 0 && !signal?.aborted) {
      await new Promise<void>((resolve) => {
        const done = () => { clearTimeout(timer); signal?.removeEventListener("abort", done); resolve(); };
        const timer = setTimeout(done, waitMs);
        signal?.addEventListener("abort", done, { once: true });
        void work.then(done);
      });
    }
    return this.get(id, owner);
  }

  async logs(id: string, owner: ExecutionOwner, runner: (id: string) => RunnerClient, cursor = 0) {
    const execution = this.record(id, owner);
    if (execution.historical) {
      const { result } = await this.get(id, owner);
      const chunks = ([{ stream: "stdout" as const, text: result?.stdout ?? "" }, { stream: "stderr" as const, text: result?.stderr ?? "" }])
        .map((chunk, index) => ({ ...chunk, cursor: index + 1 })).filter((chunk) => chunk.cursor > cursor && chunk.text);
      return { chunks, nextCursor: Math.max(cursor, 2), truncated: false, retentionTruncated: false };
    }
    return runner(execution.runnerId).shellExecutionLogs(id, owner, cursor, AbortSignal.timeout(RUNNER_REQUEST_TIMEOUT_MS));
  }

  /**
   * Cancel one execution.
   *
   * For an unconfirmed outcome (`state="unknown"`) the Runner call is
   * best-effort: that execution may already be gone from the Runner's ledger,
   * and a cancel that waits on a Runner which will never answer is what left the
   * request line unfinished in #1012, with the project delete parked behind it
   * until the adapter's read deadline. The caller asked to end this work, so the
   * record settles as `cancelled` locally either way — otherwise the workspace
   * guard keeps refusing every new command in it and the only recovery is
   * restarting the stack.
   *
   * Only an explicit cancel settles an unknown record. The guard keeps its
   * meaning for everyone who has not asked: work that never reported may still
   * be running out there.
   */
  async cancel(id: string, owner: ExecutionOwner, runner: (id: string) => RunnerClient,
    options: { suppressNotice?: boolean } = {}): Promise<AgentShellExecution> {
    let execution = this.record(id, owner);
    if (options.suppressNotice) {
      this.suppressExecutionNotice(execution);
      this.notifications.markRead(owner, "execution", id);
    }
    // Unknown after restart may still be running remotely; cancellation is safe, resubmission is not.
    if (!execution.historical && (!terminal(execution.state) || execution.state === "unknown")) {
      const unconfirmed = execution.state === "unknown";
      try {
        await runner(execution.runnerId).cancelShellExecution(id, owner,
          AbortSignal.timeout(unconfirmed ? CANCELLED_UNCONFIRMED_TIMEOUT_MS : RUNNER_REQUEST_TIMEOUT_MS));
      } catch (error) {
        // A confirmed-running execution keeps failing loudly: the caller needs to
        // know the Runner did not take the cancel. An unconfirmed one has no
        // Runner answer to wait for, so the local settlement below is the answer.
        if (!unconfirmed) throw error;
        this.log.warn("shell_execution_cancel_unconfirmed", {
          ...correlation(execution), failure: errorDetail(error), state: execution.state,
        });
      }
      if (unconfirmed) this.settleCancelled(id, owner, execution);
    }
    return this.get(id, owner);
  }

  /** Settle a record the caller cancelled although its outcome was never confirmed.
   *
   *  An observer write can land while the Runner call above is pending — `reconcile`
   *  runs before every `execution_status` and `wait`, and each of those rewrites an
   *  `unknown` record — so `finish`'s revision CAS can come back `STALE_OBSERVER`.
   *  Cancelling is idempotent, so re-read and repeat instead of answering 500 and
   *  settling nothing: this is the one action the whole change exists to make
   *  reliable, and the race is the normal shape of the #1012 flow rather than an
   *  exotic one. */
  private settleCancelled(id: string, owner: ExecutionOwner, start: Record): void {
    let execution = start;
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const lastError = execution.observation?.lastError;
      const codeLabel = [lastError?.code, lastError?.cause && lastError.cause !== lastError.code ? lastError.cause : undefined]
        .filter(Boolean).join("/");
      const reason = execution.error ?? lastError?.message ?? "the outcome was never confirmed";
      const summary = codeLabel ? `${codeLabel}: ${reason}` : reason;
      try {
        this.finish(execution, {
          error: `Cancelled before the Runner confirmed the outcome; it may have run. (${summary})`,
          provenance: "unconfirmed",
          state: "cancelled",
          outcome: "cancelled",
        });
        return;
      } catch (error) {
        if (!(error instanceof RecoveryError) || error.code !== "STALE_OBSERVER" || attempt === 2) throw error;
        execution = this.record(id, owner);
        // Another writer reached a final verdict first; the caller wanted this
        // execution stopped and it is settled, so accept what is stored.
        if (execution.finalization === "committed" && terminal(execution.state)) return;
      }
    }
  }
}
