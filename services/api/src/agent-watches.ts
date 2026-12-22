// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0 (the "License");

import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type { ExecutionOwner } from "@sciencediscovery/schema";
import type { AgentNotifications } from "./agent-notifications.js";

export type WatchTargetKind = "evolve_run" | "idea_research" | "execution";

export const WATCH_TARGET_KINDS: readonly WatchTargetKind[] = ["evolve_run", "idea_research", "execution"];

export type WatchState = "waiting" | "paused" | "completed" | "timed_out" | "stopped" | "interrupted";

/** What a resolver can say about a watched target. `missing` means the target
 *  is gone (deleted or never visible to this owner); `terminal` means it has
 *  finished and will not change again. */
export interface WatchTargetStatus {
  status: string;
  terminal: boolean;
  missing?: boolean;
  title?: string;
}

export type WatchTargetResolver = (owner: ExecutionOwner, targetId: string) => Promise<WatchTargetStatus>;

export interface AgentWatch extends ExecutionOwner {
  id: string;
  targetKind: WatchTargetKind;
  targetId: string;
  state: WatchState;
  createdAt: number;
  deadlineAt: number;
  pausedRemainingMs?: number;
  lastStatus?: string;
  lastCheckedAt?: number;
  finishedAt?: number;
  finishReason?: string;
}

export interface WatchOptions {
  clock?: () => number;
  defaultTimeoutMs?: number;
  maxTimeoutMs?: number;
  maxActivePerOwner?: number;
}

export const DEFAULT_WATCH_TIMEOUT_MS = 2 * 60 * 60 * 1000;
export const MAX_WATCH_TIMEOUT_MS = 24 * 60 * 60 * 1000;
export const MAX_ACTIVE_WATCHES_PER_OWNER = 5;
/** How often the dispatcher re-reads active targets between terminal events.
 *  Idea Tree research runs in another process, so its settle hooks only fire
 *  while this process has a grant or an open stream; after a restart a watch
 *  still needs to observe the research finishing. */
export const WATCH_RECHECK_INTERVAL_MS = 15_000;

interface WatchRow {
  id: string;
  session: string;
  agent: string;
  target_kind: string;
  target_id: string;
  state: string;
  created: number;
  deadline: number;
  paused_remaining: number | null;
  last_status: string | null;
  last_checked: number | null;
  finished: number | null;
  finish_reason: string | null;
}

function rowToWatch(row: WatchRow): AgentWatch {
  return {
    id: row.id,
    sessionId: row.session,
    agentId: row.agent,
    targetKind: row.target_kind as WatchTargetKind,
    targetId: row.target_id,
    state: row.state as WatchState,
    createdAt: Number(row.created),
    deadlineAt: Number(row.deadline),
    ...(row.paused_remaining === null ? {} : { pausedRemainingMs: Number(row.paused_remaining) }),
    ...(row.last_status === null ? {} : { lastStatus: row.last_status }),
    ...(row.last_checked === null ? {} : { lastCheckedAt: Number(row.last_checked) }),
    ...(row.finished === null ? {} : { finishedAt: Number(row.finished) }),
    ...(row.finish_reason === null ? {} : { finishReason: row.finish_reason }),
  };
}

function watchNotice(targetKind: WatchTargetKind, targetId: string, status: string): string {
  return `Watch ${targetKind} ${targetId} finished with status ${status}. Read its result with the matching tool and report to the user.`;
}

function timeoutNotice(targetKind: WatchTargetKind, targetId: string, lastStatus: string | undefined): string {
  return `Watch ${targetKind} ${targetId} timed out before the target finished; last known status: ${lastStatus ?? "unknown"}. The target may still be running. Report this to the user; do not start a second watch.`;
}

function missingNotice(targetKind: WatchTargetKind, targetId: string): string {
  return `Watch ${targetKind} ${targetId} stopped because the target no longer exists. Report this to the user; do not retry.`;
}

/**
 * Durable watches on background targets.
 *
 * A watch is written once and then waits for an event: the target's own settle
 * path calls `settleTarget`, a deadline tick writes the timeout notice, and a
 * boot reconciliation re-reads the target status. None of those deliver a model
 * turn by themselves — they only write one inbox notice, so the existing
 * dispatcher wakes the owning Agent exactly once.
 */
export class AgentWatches {
  private readonly clock: () => number;
  private readonly defaultTimeoutMs: number;
  private readonly maxTimeoutMs: number;
  private readonly maxActivePerOwner: number;
  private readonly resolvers = new Map<WatchTargetKind, WatchTargetResolver>();
  private sessionAvailable?: (sessionId: string) => "active" | "archived" | "missing";

  constructor(private readonly db: DatabaseSync, private readonly notifications: AgentNotifications, options: WatchOptions = {}) {
    this.clock = options.clock ?? Date.now;
    this.defaultTimeoutMs = options.defaultTimeoutMs ?? DEFAULT_WATCH_TIMEOUT_MS;
    this.maxTimeoutMs = options.maxTimeoutMs ?? MAX_WATCH_TIMEOUT_MS;
    this.maxActivePerOwner = options.maxActivePerOwner ?? MAX_ACTIVE_WATCHES_PER_OWNER;
    db.exec(`
      CREATE TABLE IF NOT EXISTS agent_watches (
        id TEXT PRIMARY KEY,
        session TEXT NOT NULL,
        agent TEXT NOT NULL,
        target_kind TEXT NOT NULL,
        target_id TEXT NOT NULL,
        state TEXT NOT NULL,
        created INTEGER NOT NULL,
        deadline INTEGER NOT NULL,
        paused_remaining INTEGER,
        last_status TEXT,
        last_checked INTEGER,
        finished INTEGER,
        finish_reason TEXT
      );
      CREATE INDEX IF NOT EXISTS agent_watches_session ON agent_watches(session, agent);
      CREATE INDEX IF NOT EXISTS agent_watches_target ON agent_watches(target_kind, target_id, state);
      CREATE UNIQUE INDEX IF NOT EXISTS agent_watches_active_target
        ON agent_watches(session, agent, target_kind, target_id)
        WHERE state IN ('waiting', 'paused');
    `);
  }

  setTargetResolver(kind: WatchTargetKind, resolver: WatchTargetResolver): void {
    this.resolvers.set(kind, resolver);
  }

  setSessionAvailable(check: (sessionId: string) => "active" | "archived" | "missing"): void {
    this.sessionAvailable = check;
  }

  list(owner: ExecutionOwner): AgentWatch[] {
    return (this.db.prepare("SELECT * FROM agent_watches WHERE session = ? AND agent = ? ORDER BY created, id")
      .all(owner.sessionId, owner.agentId) as unknown as WatchRow[]).map(rowToWatch);
  }

  listSession(sessionId: string): AgentWatch[] {
    return (this.db.prepare("SELECT * FROM agent_watches WHERE session = ? ORDER BY created, id")
      .all(sessionId) as unknown as WatchRow[]).map(rowToWatch);
  }

  /** All watches for several Sessions in one read (sidebar summaries). */
  listSessions(sessionIds: readonly string[]): Map<string, AgentWatch[]> {
    const result = new Map<string, AgentWatch[]>();
    if (!sessionIds.length) return result;
    const rows = this.db.prepare("SELECT * FROM agent_watches WHERE session IN (SELECT value FROM json_each(?)) ORDER BY created, id")
      .all(JSON.stringify([...new Set(sessionIds)])) as unknown as WatchRow[];
    for (const row of rows) {
      const watch = rowToWatch(row);
      const list = result.get(watch.sessionId) ?? [];
      list.push(watch);
      result.set(watch.sessionId, list);
    }
    return result;
  }

  get(owner: ExecutionOwner, id: string): AgentWatch | undefined {
    const row = this.db.prepare("SELECT * FROM agent_watches WHERE id = ? AND session = ? AND agent = ?")
      .get(id, owner.sessionId, owner.agentId) as unknown as WatchRow | undefined;
    return row ? rowToWatch(row) : undefined;
  }

  /** Registering the same target twice returns the existing active watch. */
  async create(owner: ExecutionOwner, input: { targetKind: WatchTargetKind; targetId: string; timeoutSeconds?: number }): Promise<AgentWatch> {
    if (!this.notifications.canWakeAgent(owner)) {
      throw new Error("Agent is stopped or Session is archived; resume before creating a watch");
    }
    if (!WATCH_TARGET_KINDS.includes(input.targetKind)) throw new Error(`Unknown watch target kind: ${String(input.targetKind)}`);
    const targetId = typeof input.targetId === "string" ? input.targetId.trim() : "";
    if (!targetId) throw new Error("Watch requires a target_id");
    const timeoutSeconds = input.timeoutSeconds ?? Math.floor(this.defaultTimeoutMs / 1000);
    if (!Number.isSafeInteger(timeoutSeconds) || timeoutSeconds < 1) throw new Error("timeout_seconds must be a positive integer");
    const timeoutMs = timeoutSeconds * 1000;
    if (timeoutMs > this.maxTimeoutMs) throw new Error(`timeout_seconds must be at most ${Math.floor(this.maxTimeoutMs / 1000)}`);

    const existing = this.db.prepare(`SELECT * FROM agent_watches
      WHERE session = ? AND agent = ? AND target_kind = ? AND target_id = ? AND state IN ('waiting', 'paused')`)
      .get(owner.sessionId, owner.agentId, input.targetKind, targetId) as unknown as WatchRow | undefined;
    if (existing) return rowToWatch(existing);

    let lastStatus: string | undefined;
    const resolver = this.resolvers.get(input.targetKind);
    if (resolver) {
      let observed: WatchTargetStatus | undefined;
      try {
        observed = await resolver(owner, targetId);
      } catch (error) {
        throw new Error(`Cannot inspect watch target ${input.targetKind} ${targetId}: ${error instanceof Error ? error.message : String(error)}`);
      }
      if (!observed || observed.missing) throw new Error(`Watch target ${input.targetKind} ${targetId} was not found`);
      if (observed.terminal) {
        throw new Error(`Watch target ${input.targetKind} ${targetId} has already ended (status: ${observed.status}); inspect its result instead of watching it`);
      }
      lastStatus = observed.status;
    }

    const now = this.clock();
    const watch: AgentWatch = {
      id: randomUUID(), ...owner, targetKind: input.targetKind, targetId, state: "waiting",
      createdAt: now, deadlineAt: now + timeoutMs, ...(lastStatus ? { lastStatus } : {}),
    };
    // The resolver above awaited; another create may have registered the same
    // target or filled the cap in the meantime. Re-check and insert in one
    // synchronous transaction so parallel calls stay idempotent and bounded.
    this.db.exec("SAVEPOINT watch_create");
    try {
      const raced = this.db.prepare(`SELECT * FROM agent_watches
        WHERE session = ? AND agent = ? AND target_kind = ? AND target_id = ? AND state IN ('waiting', 'paused')`)
        .get(owner.sessionId, owner.agentId, input.targetKind, targetId) as unknown as WatchRow | undefined;
      if (raced) {
        this.db.exec("RELEASE watch_create");
        return rowToWatch(raced);
      }
      const active = this.db.prepare("SELECT COUNT(*) AS count FROM agent_watches WHERE session = ? AND agent = ? AND state IN ('waiting', 'paused')")
        .get(owner.sessionId, owner.agentId) as { count: number };
      if (Number(active.count) >= this.maxActivePerOwner) {
        throw new Error(`At most ${this.maxActivePerOwner} active watches per Agent; cancel one first`);
      }
      this.db.prepare("INSERT INTO agent_watches (id, session, agent, target_kind, target_id, state, created, deadline, last_status, last_checked) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)")
        .run(watch.id, owner.sessionId, owner.agentId, watch.targetKind, targetId, watch.state, now, watch.deadlineAt, lastStatus ?? null, now);
      this.db.exec("RELEASE watch_create");
    } catch (error) {
      this.db.exec("ROLLBACK TO watch_create; RELEASE watch_create");
      throw error;
    }
    return watch;
  }

  pause(owner: ExecutionOwner, id: string): AgentWatch {
    const watch = this.requireOwned(owner, id);
    if (watch.state !== "waiting") throw new Error(`Watch is not running (state: ${watch.state})`);
    const remaining = Math.max(0, watch.deadlineAt - this.clock());
    this.db.prepare("UPDATE agent_watches SET state = 'paused', paused_remaining = ? WHERE id = ?").run(remaining, id);
    return this.requireOwned(owner, id);
  }

  async resume(owner: ExecutionOwner, id: string): Promise<AgentWatch> {
    const watch = this.requireOwned(owner, id);
    if (watch.state !== "paused") throw new Error(`Watch is not paused (state: ${watch.state})`);
    const now = this.clock();
    const remaining = watch.pausedRemainingMs ?? Math.max(0, watch.deadlineAt - now);
    this.db.prepare("UPDATE agent_watches SET state = 'waiting', deadline = ?, paused_remaining = NULL WHERE id = ?")
      .run(now + remaining, id);
    await this.reconcileOne(this.requireOwned(owner, id));
    return this.requireOwned(owner, id);
  }

  cancel(owner: ExecutionOwner, id: string): AgentWatch {
    const watch = this.requireOwned(owner, id);
    if (watch.state !== "waiting" && watch.state !== "paused") return watch;
    this.finish(watch, "stopped", "stopped");
    return this.requireOwned(owner, id);
  }

  private requireOwned(owner: ExecutionOwner, id: string): AgentWatch {
    const watch = this.get(owner, id);
    if (!watch) throw new Error("Watch not found for this Agent");
    return watch;
  }

  private finish(watch: AgentWatch, state: WatchState, reason: string, status?: string): void {
    const now = this.clock();
    this.db.prepare("UPDATE agent_watches SET state = ?, finished = ?, finish_reason = ?, last_status = coalesce(?, last_status), last_checked = ? WHERE id = ?")
      .run(state, now, reason, status ?? null, now, watch.id);
  }

  /** Record the single completion notice for a waiting watch, then close it.
   *  The notification insert is idempotent per watch id, so a crash between the
   *  two writes is repaired by the next reconciliation without a second wake. */
  private complete(watch: AgentWatch, state: WatchState, reason: string, status: string | undefined, message: string): void {
    const owner: ExecutionOwner = { sessionId: watch.sessionId, agentId: watch.agentId };
    this.notifications.watch(owner, watch.id, message);
    this.finish(watch, state, reason, status);
  }

  /** Target settled. Called by evolve, idea-tree and shell execution hooks. */
  settleTarget(targetKind: WatchTargetKind, targetId: string, status: string): number {
    const rows = this.db.prepare("SELECT * FROM agent_watches WHERE target_kind = ? AND target_id = ? AND state = 'waiting'")
      .all(targetKind, targetId) as unknown as WatchRow[];
    let settled = 0;
    for (const row of rows) {
      const watch = rowToWatch(row);
      this.complete(watch, "completed", status, status, watchNotice(targetKind, targetId, status));
      settled += 1;
    }
    // A paused watch learns the target's status but is settled only on resume.
    this.db.prepare("UPDATE agent_watches SET last_status = ?, last_checked = ? WHERE target_kind = ? AND target_id = ? AND state = 'paused'")
      .run(status, this.clock(), targetKind, targetId);
    return settled;
  }

  /** The target disappeared (deleted record, 404). */
  settleMissing(targetKind: WatchTargetKind, targetId: string): number {
    const rows = this.db.prepare("SELECT * FROM agent_watches WHERE target_kind = ? AND target_id = ? AND state = 'waiting'")
      .all(targetKind, targetId) as unknown as WatchRow[];
    let settled = 0;
    for (const row of rows) {
      const watch = rowToWatch(row);
      this.complete(watch, "completed", "target_missing", "missing", missingNotice(targetKind, targetId));
      settled += 1;
    }
    return settled;
  }

  /** Deadline tick, called from the dispatcher loop before inbox delivery. */
  async pollDeadlines(): Promise<number> {
    const now = this.clock();
    await this.recheckStale(now);
    const rows = this.db.prepare("SELECT * FROM agent_watches WHERE state = 'waiting' AND deadline <= ?")
      .all(now) as unknown as WatchRow[];
    let settled = 0;
    for (const row of rows) {
      const watch = rowToWatch(row);
      // Re-read after earlier awaits: a cancel, pause or settlement may have
      // changed the row since it was listed.
      const before = this.requireWaiting(watch.id);
      if (!before) continue;
      let lastStatus = before.lastStatus;
      const resolver = this.resolvers.get(before.targetKind);
      if (resolver) {
        try {
          const observed = await resolver({ sessionId: before.sessionId, agentId: before.agentId }, before.targetId);
          if (!this.requireWaiting(before.id)) continue;
          if (observed?.missing) {
            this.complete(before, "completed", "target_missing", "missing", missingNotice(before.targetKind, before.targetId));
            settled += 1;
            continue;
          }
          if (observed?.terminal) {
            this.complete(before, "completed", observed.status, observed.status, watchNotice(before.targetKind, before.targetId, observed.status));
            settled += 1;
            continue;
          }
          if (observed?.status) lastStatus = observed.status;
        } catch {
          // A read failure at the deadline is not proof the target is gone.
        }
      }
      if (!this.requireWaiting(before.id)) continue;
      this.complete(before, "timed_out", "timeout", lastStatus, timeoutNotice(before.targetKind, before.targetId, lastStatus));
      settled += 1;
    }
    return settled;
  }

  private requireWaiting(id: string): AgentWatch | undefined {
    const row = this.db.prepare("SELECT * FROM agent_watches WHERE id = ? AND state = 'waiting'")
      .get(id) as unknown as WatchRow | undefined;
    return row ? rowToWatch(row) : undefined;
  }

  /** Re-read targets that have not been checked for a while, independent of
   *  in-memory settle hooks (needed for out-of-process targets after boot). */
  private async recheckStale(now: number): Promise<void> {
    const rows = this.db.prepare(`SELECT * FROM agent_watches
      WHERE state = 'waiting' AND (last_checked IS NULL OR last_checked <= ?)`)
      .all(now - WATCH_RECHECK_INTERVAL_MS) as unknown as WatchRow[];
    for (const row of rows) {
      const watch = rowToWatch(row);
      if (!this.requireWaiting(watch.id)) continue;
      await this.reconcileOne(watch);
    }
  }

  /** Re-read every active watch, e.g. after an API restart. */
  async reconcile(): Promise<void> {
    const rows = this.db.prepare("SELECT * FROM agent_watches WHERE state IN ('waiting', 'paused') ORDER BY created, id")
      .all() as unknown as WatchRow[];
    for (const row of rows) {
      const watch = rowToWatch(row);
      const availability = this.sessionAvailable?.(watch.sessionId);
      if (availability && availability !== "active") {
        this.finish(watch, "stopped", availability === "archived" ? "session_archived" : "session_missing");
        continue;
      }
      await this.reconcileOne(watch);
    }
  }

  private async reconcileOne(watch: AgentWatch): Promise<void> {
    if (watch.state !== "waiting" && watch.state !== "paused") return;
    const resolver = this.resolvers.get(watch.targetKind);
    if (!resolver) return;
    let observed: WatchTargetStatus | undefined;
    try {
      observed = await resolver({ sessionId: watch.sessionId, agentId: watch.agentId }, watch.targetId);
    } catch {
      this.db.prepare("UPDATE agent_watches SET last_checked = ? WHERE id = ? AND state = 'waiting'").run(this.clock(), watch.id);
      return;
    }
    if (!observed) {
      this.db.prepare("UPDATE agent_watches SET last_checked = ? WHERE id = ? AND state = 'waiting'").run(this.clock(), watch.id);
      return;
    }
    const current = this.get({ sessionId: watch.sessionId, agentId: watch.agentId }, watch.id);
    if (!current || (current.state !== "waiting" && current.state !== "paused")) return;
    if (observed.missing) {
      if (current.state === "waiting") this.complete(current, "completed", "target_missing", "missing", missingNotice(current.targetKind, current.targetId));
      return;
    }
    if (observed.terminal) {
      if (current.state === "waiting") {
        this.complete(current, "completed", observed.status, observed.status, watchNotice(current.targetKind, current.targetId, observed.status));
      } else {
        this.db.prepare("UPDATE agent_watches SET last_status = ?, last_checked = ? WHERE id = ?")
          .run(observed.status, this.clock(), current.id);
      }
      return;
    }
    this.db.prepare("UPDATE agent_watches SET last_status = ?, last_checked = ? WHERE id = ?")
      .run(observed.status, this.clock(), current.id);
  }

  /** Stop every active watch in a session without writing a notice. Used
   *  when a session is archived at runtime; restore does not revive them. */
  stopSession(sessionId: string, reason = "session_archived"): number {
    const now = this.clock();
    const result = this.db.prepare(`UPDATE agent_watches SET state = 'stopped', finished = ?, finish_reason = ?
      WHERE session = ? AND state IN ('waiting', 'paused')`).run(now, reason, sessionId);
    return Number(result.changes);
  }

  deleteSession(sessionId: string): void {
    this.db.prepare("DELETE FROM agent_watches WHERE session = ?").run(sessionId);
  }

  snapshot(sessionId: string, agentId?: string): unknown {
    const where = agentId === undefined ? "session = ?" : "session = ? AND agent = ?";
    const args = agentId === undefined ? [sessionId] : [sessionId, agentId];
    return this.db.prepare(`SELECT * FROM agent_watches WHERE ${where} ORDER BY created, id`).all(...args);
  }
}
