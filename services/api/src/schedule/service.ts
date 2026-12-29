// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0 (the "License");

import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type { ExecutionOwner } from "@sciencediscovery/schema";

import { ScheduleError, ScheduleTargetUnavailableError } from "./errors.js";
import {
  nextOccurrenceAfter,
  parseStoredTiming,
  parseTiming,
  type ParsedTiming,
  type ScheduleTiming,
  type ScheduleTimingInput,
} from "./timing.js";

export type ScheduleState = "active" | "paused" | "ended";
export type ScheduleTarget = "this_session" | "new_once" | "new";
export type ScheduleDeliveryState = "delivered" | "failed";

export const MAX_ACTIVE_SCHEDULES_PER_OWNER = 10;
export const MAX_SCHEDULE_TITLE_LENGTH = 120;
export const MAX_SCHEDULE_PROMPT_LENGTH = 8_000;
export const MAX_SCHEDULE_HISTORY = 50;
export const DEFAULT_SCHEDULE_LIST_LIMIT = 50;
export const MAX_SCHEDULE_LIST_LIMIT = 100;

export interface ScheduleCreateInput {
  projectId: string;
  title: string;
  prompt: string;
  timing: ScheduleTimingInput;
  target?: ScheduleTarget;
}

export interface ScheduleUpdateInput {
  title?: string;
  prompt?: string;
  timing?: ScheduleTimingInput;
  target?: ScheduleTarget;
  active?: boolean;
  expectedUpdatedAt?: string;
}

export interface ScheduleListQuery {
  active?: boolean;
  limit?: number;
  offset?: number;
}

export interface ScheduleDeliverySummary {
  at: string;
  dueAt: string;
  state: ScheduleDeliveryState;
  target?: ScheduleTarget;
  targetSessionId?: string;
  runId?: string;
  error?: string;
}

export interface ScheduleTask extends ExecutionOwner {
  id: string;
  projectId: string;
  title: string;
  prompt: string;
  timing: ScheduleTiming;
  target: ScheduleTarget;
  /** Reserved/associated Session id for new_once (and the last created Session for new in history). */
  targetSessionId?: string;
  state: ScheduleState;
  createdAt: string;
  updatedAt: string;
  nextAt?: string;
  lastDelivery?: ScheduleDeliverySummary;
}

export interface ScheduleDelivery {
  id: string;
  scheduleId: string;
  dueAt: string;
  deliveredAt: string;
  state: ScheduleDeliveryState;
  target: ScheduleTarget;
  targetSessionId?: string;
  runId?: string;
  error?: string;
}

export interface ScheduleView {
  schedule: ScheduleTask;
  deliveries: ScheduleDelivery[];
}

export interface ScheduleDeliveryRequest {
  schedule: ScheduleTask;
  creatorSessionId: string;
  projectId: string;
  target: ScheduleTarget;
  targetSessionId: string;
  createSession: boolean;
  prompt: string;
  dueAt: number;
}

export interface ScheduleDeliveryResult {
  sessionId: string;
  runId?: string;
}

export type ScheduleDeliveryHandler = (request: ScheduleDeliveryRequest) => Promise<ScheduleDeliveryResult>;
export type ScheduleSessionAvailability = "active" | "archived" | "missing";

export interface ScheduleServiceOptions {
  clock?: () => number;
  maxActivePerOwner?: number;
  maxHistory?: number;
  newSessionId?: () => string;
  deliver?: ScheduleDeliveryHandler;
  sessionStatus?: (sessionId: string) => ScheduleSessionAvailability;
}

interface ScheduleRow {
  id: string;
  session: string;
  agent: string;
  project: string;
  title: string;
  prompt: string;
  timing_kind: string;
  timing_expression: string;
  timezone: string | null;
  interval_seconds: number | null;
  anchor_at: number;
  rrule_index: number | null;
  target: string;
  target_session: string | null;
  target_session_created: number;
  state: string;
  created: number;
  updated: number;
  next_at: number | null;
  last_delivery_at: number | null;
  last_delivery_due: number | null;
  last_delivery_state: string | null;
  last_delivery_session: string | null;
  last_delivery_run: string | null;
  last_delivery_error: string | null;
}

interface DeliveryRow {
  id: string;
  schedule: string;
  session: string;
  agent: string;
  due_at: number;
  delivered_at: number;
  state: string;
  target: string;
  target_session: string | null;
  run_id: string | null;
  error: string | null;
}

const SCHEDULE_TARGETS: readonly ScheduleTarget[] = ["this_session", "new_once", "new"];

function iso(instant: number): string {
  return new Date(instant).toISOString();
}

function timingFromRow(row: ScheduleRow): ScheduleTiming {
  const kind = row.timing_kind as ScheduleTiming["kind"];
  return {
    kind,
    expression: row.timing_expression,
    ...(row.timezone ? { timezone: row.timezone } : {}),
    ...(row.interval_seconds !== null && kind === "every" ? { intervalSeconds: Number(row.interval_seconds) } : {}),
  };
}

function deliverySummaryFromRow(row: ScheduleRow): ScheduleDeliverySummary | undefined {
  if (row.last_delivery_state === null || row.last_delivery_at === null) return undefined;
  return {
    at: iso(Number(row.last_delivery_at)),
    dueAt: iso(Number(row.last_delivery_due ?? row.last_delivery_at)),
    state: row.last_delivery_state as ScheduleDeliveryState,
    ...(row.target ? { target: row.target as ScheduleTarget } : {}),
    ...(row.last_delivery_session ? { targetSessionId: row.last_delivery_session } : {}),
    ...(row.last_delivery_run ? { runId: row.last_delivery_run } : {}),
    ...(row.last_delivery_error ? { error: row.last_delivery_error } : {}),
  };
}

function rowToTask(row: ScheduleRow): ScheduleTask {
  const lastDelivery = deliverySummaryFromRow(row);
  return {
    id: row.id,
    sessionId: row.session,
    agentId: row.agent,
    projectId: row.project,
    title: row.title,
    prompt: row.prompt,
    timing: timingFromRow(row),
    target: row.target as ScheduleTarget,
    ...(row.target_session !== null && row.target === "new_once" ? { targetSessionId: row.target_session } : {}),
    state: row.state as ScheduleState,
    createdAt: iso(Number(row.created)),
    updatedAt: iso(Number(row.updated)),
    ...(row.next_at !== null ? { nextAt: iso(Number(row.next_at)) } : {}),
    ...(lastDelivery ? { lastDelivery } : {}),
  };
}

function rowToDelivery(row: DeliveryRow): ScheduleDelivery {
  return {
    id: row.id,
    scheduleId: row.schedule,
    dueAt: iso(Number(row.due_at)),
    deliveredAt: iso(Number(row.delivered_at)),
    state: row.state as ScheduleDeliveryState,
    target: row.target as ScheduleTarget,
    ...(row.target_session ? { targetSessionId: row.target_session } : {}),
    ...(row.run_id ? { runId: row.run_id } : {}),
    ...(row.error ? { error: row.error } : {}),
  };
}

function validateTitle(value: unknown): string {
  if (typeof value !== "string") throw new ScheduleError("SCHEDULE_INVALID_INPUT", "title must be a string");
  const title = value.trim().replace(/\s+/gu, " ");
  const length = [...title].length;
  if (length < 1 || length > MAX_SCHEDULE_TITLE_LENGTH) {
    throw new ScheduleError("SCHEDULE_INVALID_INPUT", `title must contain 1-${MAX_SCHEDULE_TITLE_LENGTH} characters`);
  }
  return title;
}

function validatePrompt(value: unknown): string {
  if (typeof value !== "string") throw new ScheduleError("SCHEDULE_INVALID_INPUT", "prompt must be a string");
  const prompt = value.trim();
  if (!prompt || [...prompt].length > MAX_SCHEDULE_PROMPT_LENGTH) {
    throw new ScheduleError("SCHEDULE_INVALID_INPUT", `prompt must contain 1-${MAX_SCHEDULE_PROMPT_LENGTH} characters`);
  }
  return prompt;
}

function validateTarget(value: unknown, fallback: ScheduleTarget = "this_session"): ScheduleTarget {
  if (value === undefined) return fallback;
  if (typeof value !== "string" || !SCHEDULE_TARGETS.includes(value as ScheduleTarget)) {
    throw new ScheduleError("SCHEDULE_INVALID_TARGET", "target must be this_session, new_once or new");
  }
  return value as ScheduleTarget;
}

function validateProjectId(value: unknown): string {
  if (typeof value !== "string" || !value.trim()) throw new ScheduleError("SCHEDULE_INVALID_INPUT", "projectId is required");
  return value.trim();
}

function validateListQuery(query: ScheduleListQuery | undefined): Required<Pick<ScheduleListQuery, "limit" | "offset">> & { active?: boolean } {
  const limit = query?.limit ?? DEFAULT_SCHEDULE_LIST_LIMIT;
  const offset = query?.offset ?? 0;
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > MAX_SCHEDULE_LIST_LIMIT) {
    throw new ScheduleError("SCHEDULE_INVALID_INPUT", `limit must be between 1 and ${MAX_SCHEDULE_LIST_LIMIT}`);
  }
  if (!Number.isSafeInteger(offset) || offset < 0) throw new ScheduleError("SCHEDULE_INVALID_INPUT", "offset must be a non-negative integer");
  if (query?.active !== undefined && typeof query.active !== "boolean") throw new ScheduleError("SCHEDULE_INVALID_INPUT", "active must be a boolean");
  return { ...(query?.active === undefined ? {} : { active: query.active }), limit, offset };
}

/**
 * Durable Host scheduled tasks.
 *
 * Each due occurrence enqueues one normal model turn through the supplied
 * delivery handler. The service itself never runs commands and never wakes a
 * model for anything except a task prompt. Occurrences are claimed (nextAt
 * advanced) before the handler is awaited, so a restart cannot replay a
 * missed occurrence in a burst.
 */
export class ScheduleService {
  private readonly clock: () => number;
  private readonly maxActivePerOwner: number;
  private readonly maxHistory: number;
  private readonly newSessionId: () => string;
  private deliver?: ScheduleDeliveryHandler;
  private sessionStatus?: (sessionId: string) => ScheduleSessionAvailability;
  private polling = false;

  constructor(private readonly db: DatabaseSync, options: ScheduleServiceOptions = {}) {
    this.clock = options.clock ?? Date.now;
    this.maxActivePerOwner = options.maxActivePerOwner ?? MAX_ACTIVE_SCHEDULES_PER_OWNER;
    this.maxHistory = options.maxHistory ?? MAX_SCHEDULE_HISTORY;
    this.newSessionId = options.newSessionId ?? randomUUID;
    this.deliver = options.deliver;
    this.sessionStatus = options.sessionStatus;
    db.exec(`
      CREATE TABLE IF NOT EXISTS schedules (
        id TEXT PRIMARY KEY,
        session TEXT NOT NULL,
        agent TEXT NOT NULL,
        project TEXT NOT NULL,
        title TEXT NOT NULL,
        prompt TEXT NOT NULL,
        timing_kind TEXT NOT NULL,
        timing_expression TEXT NOT NULL,
        timezone TEXT,
        interval_seconds INTEGER,
        anchor_at INTEGER NOT NULL,
        rrule_index INTEGER,
        target TEXT NOT NULL,
        target_session TEXT,
        target_session_created INTEGER NOT NULL DEFAULT 0,
        state TEXT NOT NULL,
        created INTEGER NOT NULL,
        updated INTEGER NOT NULL,
        next_at INTEGER,
        last_delivery_at INTEGER,
        last_delivery_due INTEGER,
        last_delivery_state TEXT,
        last_delivery_session TEXT,
        last_delivery_run TEXT,
        last_delivery_error TEXT
      );
      CREATE INDEX IF NOT EXISTS schedules_due ON schedules(state, next_at);
      CREATE INDEX IF NOT EXISTS schedules_owner ON schedules(session, agent, created);
      CREATE TABLE IF NOT EXISTS schedule_deliveries (
        id TEXT PRIMARY KEY,
        schedule TEXT NOT NULL,
        session TEXT NOT NULL,
        agent TEXT NOT NULL,
        due_at INTEGER NOT NULL,
        delivered_at INTEGER NOT NULL,
        state TEXT NOT NULL,
        target TEXT NOT NULL,
        target_session TEXT,
        run_id TEXT,
        error TEXT
      );
      CREATE INDEX IF NOT EXISTS schedule_deliveries_schedule ON schedule_deliveries(schedule, delivered_at);
    `);
  }

  setDelivery(handler: ScheduleDeliveryHandler | undefined): void {
    this.deliver = handler;
  }

  /** A Session moved to another Project: its schedules deliver into the
   *  Session's current Project from now on. */
  reassignSessionProject(sessionId: string, projectId: string): void {
    this.db.prepare("UPDATE schedules SET project = ? WHERE session = ?").run(projectId, sessionId);
  }

  setSessionStatus(check: ((sessionId: string) => ScheduleSessionAvailability) | undefined): void {
    this.sessionStatus = check;
  }

  private transaction<T>(operation: () => T): T {
    this.db.exec("SAVEPOINT schedule_change");
    try {
      const value = operation();
      this.db.exec("RELEASE schedule_change");
      return value;
    } catch (error) {
      this.db.exec("ROLLBACK TO schedule_change; RELEASE schedule_change");
      throw error;
    }
  }

  private rowById(id: string): ScheduleRow | undefined {
    return this.db.prepare("SELECT * FROM schedules WHERE id = ?").get(id) as unknown as ScheduleRow | undefined;
  }

  private requireRow(owner: ExecutionOwner, id: string): ScheduleRow {
    if (typeof id !== "string" || !id) throw new ScheduleError("SCHEDULE_NOT_FOUND", "Scheduled task not found", 404);
    const row = this.db.prepare("SELECT * FROM schedules WHERE id = ? AND session = ? AND agent = ?")
      .get(id, owner.sessionId, owner.agentId) as unknown as ScheduleRow | undefined;
    if (!row) throw new ScheduleError("SCHEDULE_NOT_FOUND", "Scheduled task not found for this Agent", 404);
    return row;
  }

  requireSessionRow(sessionId: string, id: string): ScheduleRow {
    if (typeof id !== "string" || !id) throw new ScheduleError("SCHEDULE_NOT_FOUND", "Scheduled task not found", 404);
    const row = this.db.prepare("SELECT * FROM schedules WHERE id = ? AND session = ?").get(id, sessionId) as unknown as ScheduleRow | undefined;
    if (!row) throw new ScheduleError("SCHEDULE_NOT_FOUND", "Scheduled task not found", 404);
    return row;
  }

  private futureForTiming(parsed: ParsedTiming, now: number, anchorAt: number, minimumIndex = 0): { at: number; rruleIndex?: number } {
    const next = nextOccurrenceAfter(parsed, now, anchorAt, minimumIndex);
    if (!next) throw new ScheduleError("SCHEDULE_RULE_EXHAUSTED", "The schedule rule has no future occurrence", 409);
    return next;
  }

  private reserveTargetSession(target: ScheduleTarget): string | null {
    return target === "new_once" ? this.newSessionId() : null;
  }

  create(owner: ExecutionOwner, input: ScheduleCreateInput): ScheduleTask {
    if (!owner || typeof owner.sessionId !== "string" || typeof owner.agentId !== "string" || !owner.sessionId || !owner.agentId) {
      throw new ScheduleError("SCHEDULE_INVALID_INPUT", "owner session and agent are required");
    }
    const projectId = validateProjectId(input?.projectId);
    const title = validateTitle(input?.title);
    const prompt = validatePrompt(input?.prompt);
    const target = validateTarget(input?.target);
    if (!input?.timing || typeof input.timing !== "object") throw new ScheduleError("SCHEDULE_INVALID_TIMING", "timing is required");
    const parsed = parseTiming(input.timing);
    const now = this.clock();
    const next = this.futureForTiming(parsed, now, now);
    const targetSession = this.reserveTargetSession(target);
    const id = randomUUID();
    const row: ScheduleRow = {
      id, session: owner.sessionId, agent: owner.agentId, project: projectId,
      title, prompt, timing_kind: parsed.timing.kind, timing_expression: parsed.timing.expression,
      timezone: parsed.timing.timezone ?? null,
      interval_seconds: parsed.timing.intervalSeconds ?? null,
      anchor_at: now,
      rrule_index: next.rruleIndex ?? null,
      target, target_session: targetSession, target_session_created: 0,
      state: "active", created: now, updated: now, next_at: next.at,
      last_delivery_at: null, last_delivery_due: null, last_delivery_state: null,
      last_delivery_session: null, last_delivery_run: null, last_delivery_error: null,
    };
    this.transaction(() => {
      const active = this.db.prepare("SELECT COUNT(*) AS count FROM schedules WHERE session = ? AND agent = ? AND state IN ('active', 'paused')")
        .get(owner.sessionId, owner.agentId) as { count: number };
      if (Number(active.count) >= this.maxActivePerOwner) {
        throw new ScheduleError("SCHEDULE_QUOTA_EXCEEDED", `At most ${this.maxActivePerOwner} active scheduled tasks per Agent; pause or delete one first`, 409);
      }
      this.db.prepare(`INSERT INTO schedules (
        id, session, agent, project, title, prompt, timing_kind, timing_expression, timezone, interval_seconds,
        anchor_at, rrule_index, target, target_session, target_session_created, state, created, updated, next_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
        row.id, row.session, row.agent, row.project, row.title, row.prompt, row.timing_kind, row.timing_expression,
        row.timezone, row.interval_seconds, row.anchor_at, row.rrule_index, row.target, row.target_session,
        row.target_session_created, row.state, row.created, row.updated, row.next_at,
      );
    });
    return rowToTask(row);
  }

  private listRows(where: string, args: readonly (string | number | null)[], query: ScheduleListQuery | undefined): { schedules: ScheduleTask[]; total: number } {
    const { active, limit, offset } = validateListQuery(query);
    const filters: string[] = [where];
    const parameters: Array<string | number | null> = [...args];
    if (active === true) filters.push("state = 'active'");
    else if (active === false) filters.push("state IN ('paused', 'ended')");
    const filterSql = filters.join(" AND ");
    const total = Number((this.db.prepare(`SELECT COUNT(*) AS count FROM schedules WHERE ${filterSql}`).get(...parameters) as { count: number }).count);
    const rows = this.db.prepare(`SELECT * FROM schedules WHERE ${filterSql} ORDER BY created DESC, id DESC LIMIT ? OFFSET ?`)
      .all(...parameters, limit, offset) as unknown as ScheduleRow[];
    return { schedules: rows.map(rowToTask), total };
  }

  list(owner: ExecutionOwner, query?: ScheduleListQuery): { schedules: ScheduleTask[]; total: number } {
    return this.listRows("session = ? AND agent = ?", [owner.sessionId, owner.agentId], query);
  }

  listSession(sessionId: string, query?: ScheduleListQuery): { schedules: ScheduleTask[]; total: number } {
    return this.listRows("session = ?", [sessionId], query);
  }

  get(owner: ExecutionOwner, id: string): ScheduleTask {
    return rowToTask(this.requireRow(owner, id));
  }

  getForSession(sessionId: string, id: string): ScheduleTask {
    return rowToTask(this.requireSessionRow(sessionId, id));
  }

  ownerOf(row: ScheduleRow): ExecutionOwner {
    return { sessionId: row.session, agentId: row.agent };
  }

  view(owner: ExecutionOwner, id: string): ScheduleView {
    const task = this.get(owner, id);
    return { schedule: task, deliveries: this.history(owner, id, 10) };
  }

  private historyRows(row: ScheduleRow, limit: number): ScheduleDelivery[] {
    return (this.db.prepare("SELECT * FROM schedule_deliveries WHERE schedule = ? ORDER BY delivered_at DESC, id DESC LIMIT ?")
      .all(row.id, limit) as unknown as DeliveryRow[]).map(rowToDelivery);
  }

  history(owner: ExecutionOwner, id: string, limit = this.maxHistory): ScheduleDelivery[] {
    const row = this.requireRow(owner, id);
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > this.maxHistory) {
      throw new ScheduleError("SCHEDULE_INVALID_INPUT", `history limit must be between 1 and ${this.maxHistory}`);
    }
    return this.historyRows(row, limit);
  }

  historyForSession(sessionId: string, id: string, limit = this.maxHistory): ScheduleDelivery[] {
    const row = this.requireSessionRow(sessionId, id);
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > this.maxHistory) {
      throw new ScheduleError("SCHEDULE_INVALID_INPUT", `history limit must be between 1 and ${this.maxHistory}`);
    }
    return this.historyRows(row, limit);
  }

  private checkExpected(row: ScheduleRow, expectedUpdatedAt: unknown): void {
    if (expectedUpdatedAt === undefined) return;
    if (typeof expectedUpdatedAt !== "string" || expectedUpdatedAt !== iso(Number(row.updated))) {
      throw new ScheduleError("SCHEDULE_CONFLICT", "The scheduled task changed since it was read; reload it and retry", 409);
    }
  }

  private nextUpdated(row: ScheduleRow, now: number): number {
    return Math.max(now, Number(row.updated) + 1);
  }

  pause(owner: ExecutionOwner, id: string, expectedUpdatedAt?: string): ScheduleTask {
    const row = this.requireRow(owner, id);
    this.checkExpected(row, expectedUpdatedAt);
    if (row.state === "paused") return rowToTask(row);
    if (row.state === "ended") throw new ScheduleError("SCHEDULE_INVALID_STATE", "An ended scheduled task cannot be paused", 409);
    const updated = this.nextUpdated(row, this.clock());
    this.db.prepare("UPDATE schedules SET state = 'paused', next_at = NULL, updated = ? WHERE id = ?").run(updated, row.id);
    return rowToTask(this.requireRow(owner, id));
  }

  resume(owner: ExecutionOwner, id: string, expectedUpdatedAt?: string): ScheduleTask {
    const row = this.requireRow(owner, id);
    this.checkExpected(row, expectedUpdatedAt);
    if (row.state === "active") return rowToTask(row);
    if (row.state === "ended") throw new ScheduleError("SCHEDULE_RULE_EXHAUSTED", "The schedule rule is exhausted; edit the timing or create a new task", 409);
    const parsed = parseStoredTiming(timingFromRow(row));
    const now = this.clock();
    const minimumIndex = row.rrule_index ?? 0;
    const next = this.futureForTiming(parsed, now, Number(row.anchor_at), minimumIndex);
    const updated = this.nextUpdated(row, now);
    this.db.prepare("UPDATE schedules SET state = 'active', next_at = ?, rrule_index = ?, updated = ? WHERE id = ?")
      .run(next.at, next.rruleIndex ?? null, updated, row.id);
    return rowToTask(this.requireRow(owner, id));
  }

  update(owner: ExecutionOwner, id: string, input: ScheduleUpdateInput): ScheduleTask {
    const row = this.requireRow(owner, id);
    this.checkExpected(row, input?.expectedUpdatedAt);
    const now = this.clock();
    let title = row.title;
    let prompt = row.prompt;
    let target = row.target as ScheduleTarget;
    if (input.title !== undefined) title = validateTitle(input.title);
    if (input.prompt !== undefined) prompt = validatePrompt(input.prompt);
    if (input.target !== undefined) target = validateTarget(input.target);
    if (input.active !== undefined && typeof input.active !== "boolean") {
      throw new ScheduleError("SCHEDULE_INVALID_INPUT", "active must be a boolean");
    }
    if (input.active === false && input.timing !== undefined) {
      throw new ScheduleError("SCHEDULE_INVALID_INPUT", "Pause the task before changing its timing, or update timing with active omitted/true");
    }

    let timingKind = row.timing_kind;
    let timingExpression = row.timing_expression;
    let timezone = row.timezone;
    let intervalSeconds = row.interval_seconds;
    let anchorAt = Number(row.anchor_at);
    let rruleIndex = row.rrule_index;
    let targetSession = row.target_session;
    let targetSessionCreated = Number(row.target_session_created);
    let state = row.state as ScheduleState;
    let nextAt = row.next_at;

    if (input.timing !== undefined) {
      const parsed = parseTiming(input.timing);
      const next = this.futureForTiming(parsed, now, now);
      timingKind = parsed.timing.kind;
      timingExpression = parsed.timing.expression;
      timezone = parsed.timing.timezone ?? null;
      intervalSeconds = parsed.timing.intervalSeconds ?? null;
      anchorAt = now;
      rruleIndex = next.rruleIndex ?? null;
      nextAt = next.at;
      if (state === "paused") nextAt = null;
      else if (state === "ended") state = "active";
    }
    if (target !== row.target) {
      targetSession = this.reserveTargetSession(target);
      targetSessionCreated = 0;
    }

    if (input.active === true) {
      if (state === "active") {
        // already active: keep the computed or existing next time
      } else if (state === "paused") {
        const parsed = parseStoredTiming({
          kind: timingKind as ScheduleTiming["kind"], expression: timingExpression,
          ...(timezone ? { timezone } : {}), ...(intervalSeconds !== null ? { intervalSeconds: Number(intervalSeconds) } : {}),
        });
        const next = this.futureForTiming(parsed, now, anchorAt, rruleIndex ?? 0);
        state = "active";
        nextAt = next.at;
        rruleIndex = next.rruleIndex ?? null;
      } else {
        throw new ScheduleError("SCHEDULE_RULE_EXHAUSTED", "The schedule rule is exhausted; edit the timing instead", 409);
      }
    } else if (input.active === false) {
      if (state === "ended") throw new ScheduleError("SCHEDULE_INVALID_STATE", "An ended scheduled task cannot be paused", 409);
      if (state === "active") {
        state = "paused";
        nextAt = null;
      }
    }

    const updated = this.nextUpdated(row, now);
    this.transaction(() => {
      this.db.prepare(`UPDATE schedules SET title = ?, prompt = ?, timing_kind = ?, timing_expression = ?, timezone = ?,
        interval_seconds = ?, anchor_at = ?, rrule_index = ?, target = ?, target_session = ?, target_session_created = ?,
        state = ?, updated = ?, next_at = ? WHERE id = ?`).run(
        title, prompt, timingKind, timingExpression, timezone, intervalSeconds, anchorAt, rruleIndex, target,
        targetSession, targetSessionCreated, state, updated, nextAt, row.id,
      );
    });
    return rowToTask(this.requireRow(owner, id));
  }

  delete(owner: ExecutionOwner, id: string, expectedUpdatedAt?: string): { id: string; deleted: true } {
    const row = this.requireRow(owner, id);
    this.checkExpected(row, expectedUpdatedAt);
    this.transaction(() => {
      this.db.prepare("DELETE FROM schedule_deliveries WHERE schedule = ?").run(row.id);
      this.db.prepare("DELETE FROM schedules WHERE id = ?").run(row.id);
    });
    return { id: row.id, deleted: true };
  }

  /** Pause every active task owned by a Session, e.g. when the Session is archived. */
  pauseSession(sessionId: string, _reason = "session_archived"): number {
    const rows = this.db.prepare("SELECT * FROM schedules WHERE session = ? AND state = 'active'")
      .all(sessionId) as unknown as ScheduleRow[];
    const now = this.clock();
    this.transaction(() => {
      for (const row of rows) {
        this.db.prepare("UPDATE schedules SET state = 'paused', next_at = NULL, updated = ? WHERE id = ?").run(this.nextUpdated(row, now), row.id);
      }
    });
    return rows.length;
  }

  deleteSession(sessionId: string): void {
    this.transaction(() => {
      this.db.prepare("DELETE FROM schedule_deliveries WHERE session = ? OR schedule IN (SELECT id FROM schedules WHERE session = ?)")
        .run(sessionId, sessionId);
      this.db.prepare("DELETE FROM schedules WHERE session = ?").run(sessionId);
    });
  }

  private recordDelivery(row: ScheduleRow, delivery: {
    dueAt: number; at: number; state: ScheduleDeliveryState; target: ScheduleTarget;
    targetSessionId?: string; runId?: string; error?: string;
  }): void {
    const id = randomUUID();
    this.transaction(() => {
      // A task deleted while its delivery was awaiting the handler keeps no
      // orphan history entry: delete already removed its history.
      if (!this.rowById(row.id)) return;
      this.db.prepare(`INSERT INTO schedule_deliveries
        (id, schedule, session, agent, due_at, delivered_at, state, target, target_session, run_id, error)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
        id, row.id, row.session, row.agent, delivery.dueAt, delivery.at, delivery.state, delivery.target,
        delivery.targetSessionId ?? null, delivery.runId ?? null, delivery.error ?? null,
      );
      this.db.prepare(`DELETE FROM schedule_deliveries WHERE schedule = ? AND id NOT IN (
        SELECT id FROM schedule_deliveries WHERE schedule = ? ORDER BY delivered_at DESC, id DESC LIMIT ?
      )`).run(row.id, row.id, this.maxHistory);
      this.db.prepare(`UPDATE schedules SET last_delivery_at = ?, last_delivery_due = ?, last_delivery_state = ?,
        last_delivery_session = ?, last_delivery_run = ?, last_delivery_error = ? WHERE id = ?`).run(
        delivery.at, delivery.dueAt, delivery.state, delivery.targetSessionId ?? null,
        delivery.runId ?? null, delivery.error ?? null, row.id,
      );
    });
  }

  private availability(sessionId: string): ScheduleSessionAvailability {
    return this.sessionStatus?.(sessionId) ?? "active";
  }

  /** Record a failed delivery and stop the task from retrying future slots. */
  private async failUnavailable(row: ScheduleRow, dueAt: number, error: string): Promise<boolean> {
    const now = this.clock();
    const updated = this.nextUpdated(row, now);
    this.transaction(() => {
      const current = this.rowById(row.id);
      if (!current) return;
      this.db.prepare("UPDATE schedules SET state = 'paused', next_at = NULL, updated = ? WHERE id = ?").run(updated, row.id);
    });
    this.recordDelivery(row, { dueAt, at: now, state: "failed", target: row.target as ScheduleTarget, error });
    return true;
  }

  private async deliverOne(id: string): Promise<boolean> {
    const row = this.rowById(id);
    if (!row || row.state !== "active" || row.next_at === null) return false;
    const now = this.clock();
    const dueAt = Number(row.next_at);
    if (dueAt > now) return false;

    const parsed = parseStoredTiming(timingFromRow(row));
    const target = row.target as ScheduleTarget;
    const creatorStatus = this.availability(row.session);
    if (creatorStatus !== "active") {
      return await this.failUnavailable(row, dueAt, creatorStatus === "archived"
        ? "target_session_archived: the Session is archived"
        : "target_session_missing: the Session was not found");
    }

    let targetSessionId = row.session;
    let createSession = false;
    if (target === "this_session") {
      targetSessionId = row.session;
    } else if (target === "new_once") {
      targetSessionId = row.target_session ?? this.newSessionId();
      const status = this.availability(targetSessionId);
      if (status === "archived") {
        return await this.failUnavailable(row, dueAt, "target_session_archived: the reserved Session is archived");
      }
      if (status === "missing") {
        if (Number(row.target_session_created) === 1) {
          return await this.failUnavailable(row, dueAt, "target_session_missing: the reserved Session was deleted");
        }
        createSession = true;
      }
    } else {
      targetSessionId = this.newSessionId();
      createSession = true;
    }

    // Claim the occurrence before awaiting the handler. A crash between claim
    // and delivery loses one occurrence but can never replay a burst.
    let nextAt: number | null = null;
    let rruleIndex: number | null = row.rrule_index;
    let nextState: ScheduleState = row.state as ScheduleState;
    if (parsed.kind === "rrule") {
      const minIndex = (row.rrule_index ?? 0) + 1;
      const next = nextOccurrenceAfter(parsed, now, Number(row.anchor_at), minIndex);
      if (next) {
        nextAt = next.at;
        rruleIndex = next.rruleIndex ?? null;
      } else {
        nextState = "ended";
        rruleIndex = null;
      }
    } else {
      const next = nextOccurrenceAfter(parsed, now, Number(row.anchor_at));
      if (next) nextAt = next.at;
      else nextState = "ended";
    }
    const stateChanged = nextState !== row.state;
    const updated = stateChanged ? this.nextUpdated(row, now) : Number(row.updated);
    // Compare-and-swap on the previously read slot: another process sharing
    // this SQLite catalog may have claimed the same next_at between our read
    // and this write. Only the writer whose UPDATE matched that old slot
    // (changes === 1) may deliver.
    const claim = this.db.prepare("UPDATE schedules SET next_at = ?, rrule_index = ?, state = ?, updated = ? WHERE id = ? AND state = 'active' AND next_at = ?")
      .run(nextAt, rruleIndex, nextState, updated, id, row.next_at);
    if (Number(claim.changes) !== 1) return false;
    // If a concurrent pause/resume/update changed the row, stop before delivery.
    const claimed = this.rowById(id);
    if (!claimed || claimed.state !== nextState || (claimed.next_at ?? null) !== nextAt) return false;

    const task = rowToTask(row);
    const handler = this.deliver;
    if (!handler) {
      // No delivery channel in this process: restore the pending slot for a
      // later process that has one rather than claiming without delivery.
      this.db.prepare("UPDATE schedules SET next_at = ?, rrule_index = ?, state = ?, updated = ? WHERE id = ?")
        .run(row.next_at, row.rrule_index, row.state, row.updated, id);
      return false;
    }
    try {
      const result = await handler({
        schedule: task, creatorSessionId: row.session, projectId: row.project, target, targetSessionId,
        createSession, prompt: row.prompt, dueAt,
      });
      if (target === "new_once" && Number(row.target_session_created) === 0) {
        this.db.prepare("UPDATE schedules SET target_session_created = 1, target_session = ? WHERE id = ?").run(result.sessionId, id);
      }
      this.recordDelivery(row, {
        dueAt, at: this.clock(), state: "delivered", target,
        targetSessionId: result.sessionId ?? targetSessionId, ...(result.runId ? { runId: result.runId } : {}),
      });
      return true;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (error instanceof ScheduleTargetUnavailableError) {
        const failedAt = this.clock();
        this.transaction(() => {
          const current = this.rowById(id);
          if (!current) return;
          this.db.prepare("UPDATE schedules SET state = 'paused', next_at = NULL, updated = ? WHERE id = ?")
            .run(this.nextUpdated(current, failedAt), id);
        });
      }
      this.recordDelivery(row, {
        dueAt, at: this.clock(), state: "failed", target, ...(targetSessionId ? { targetSessionId } : {}), error: message,
      });
      return true;
    }
  }

  /** Deliver every active task whose next occurrence is due. Each task is
   *  attempted at most once per tick; missed occurrences are skipped and the
   *  next future occurrence is computed instead. */
  async tick(): Promise<number> {
    if (this.polling) return 0;
    this.polling = true;
    try {
      const now = this.clock();
      const rows = this.db.prepare("SELECT id FROM schedules WHERE state = 'active' AND next_at IS NOT NULL AND next_at <= ? ORDER BY next_at, created, id")
        .all(now) as unknown as Array<{ id: string }>;
      let attempts = 0;
      for (const row of rows) {
        if (await this.deliverOne(row.id)) attempts += 1;
      }
      return attempts;
    } finally {
      this.polling = false;
    }
  }
}
