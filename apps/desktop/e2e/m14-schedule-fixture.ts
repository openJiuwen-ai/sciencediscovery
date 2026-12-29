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

/**
 * M14 schedule-task control-plane mock for the mocked Desktop specs.
 *
 * It follows the HTTP contract of `services/api/src/http/index.ts` and
 * `services/api/src/schedule/service.ts`: session-scoped CRUD, history,
 * expectedUpdatedAt conflict detection, quota, validation error codes and the
 * after/every/cron/rrule timing shapes. Specs can mutate the server state
 * while the page stays open (external edit/delete), queue a one-off failure or
 * delay, and inspect every request the panel sent.
 */
import { expect, type Locator, type Page, type Route } from "@playwright/test";

import {
  CREATED_AT,
  installMockApi,
  makeSession,
  type Mock,
  type MockOptions,
  type SessionRecord,
} from "./fixtures.js";

export type ScheduleState = "active" | "paused" | "ended";
export type ScheduleTarget = "this_session" | "new_once" | "new";
export type ScheduleDeliveryState = "delivered" | "failed";

export interface ScheduleTimingRecord {
  kind: "after" | "every" | "cron" | "rrule";
  expression: string;
  timezone?: string;
  intervalSeconds?: number;
}

export interface ScheduleDeliveryRecord {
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

export interface ScheduleDeliverySummary {
  at: string;
  dueAt: string;
  state: ScheduleDeliveryState;
  target?: ScheduleTarget;
  targetSessionId?: string;
  runId?: string;
  error?: string;
}

export interface ScheduleTaskRecord {
  id: string;
  sessionId: string;
  agentId: string;
  projectId: string;
  title: string;
  prompt: string;
  timing: ScheduleTimingRecord;
  target: ScheduleTarget;
  targetSessionId?: string;
  state: ScheduleState;
  createdAt: string;
  updatedAt: string;
  nextAt?: string;
  lastDelivery?: ScheduleDeliverySummary;
}

export interface MockRequestRecord {
  method: string;
  pathname: string;
  sessionId?: string;
  id?: string;
  history: boolean;
  query: string;
  body?: Record<string, unknown>;
}

export interface MockReply {
  status?: number;
  body?: unknown;
  abort?: boolean | "failed" | "connectionreset" | "timedout";
  delayMs?: number;
}

export interface ScheduleMock {
  readonly page: Page;
  readonly session: SessionRecord;
  readonly baseMock: Mock;
  readonly requests: MockRequestRecord[];
  /** Every request that reached the schedules route, including malformed ones. */
  readonly routeHits: () => number;
  readonly tasks: () => ScheduleTaskRecord[];
  readonly deliveries: (scheduleId: string) => ScheduleDeliveryRecord[];
  /** One-shot or persistent reply override. Return undefined to use the default route. */
  intercept?: (request: MockRequestRecord) => MockReply | Promise<MockReply | undefined> | undefined;
  seedDelivery: (scheduleId: string, delivery: ScheduleDeliveryRecord) => void;
  createTask: (over?: Partial<ScheduleTaskRecord>) => ScheduleTaskRecord;
  updateTask: (id: string, patch: Partial<ScheduleTaskRecord>) => ScheduleTaskRecord | undefined;
  removeTask: (id: string) => boolean;
  setTasks: (tasks: ScheduleTaskRecord[]) => void;
  dispose: () => Promise<void>;
}

export interface ScheduleMockOptions {
  session?: SessionRecord;
  tasks?: Array<Partial<ScheduleTaskRecord> & { id: string; title: string }>;
  deliveries?: Record<string, ScheduleDeliveryRecord[]>;
  maxActive?: number;
  baseMock?: Omit<MockOptions, "sessions">;
}

export const SCHEDULE_SESSION_ID = "session-m14";

const ACTIVE_STATES = new Set<ScheduleState>(["active", "paused"]);
const DEFAULT_SESSION: SessionRecord = makeSession({
  id: SCHEDULE_SESSION_ID,
  messages: [
    { content: "管理定时任务", createdAt: CREATED_AT, id: "m14-user-1", role: "user" },
    { content: "好的，已准备好。", createdAt: CREATED_AT, id: "m14-assistant-1", role: "assistant" },
  ],
  title: "M14 定时任务验收会话",
});

export function m14ScheduleSession(over: Partial<SessionRecord> = {}): SessionRecord {
  return { ...DEFAULT_SESSION, ...over };
}

export function scheduleTaskRecord(over: Partial<ScheduleTaskRecord> & { id: string; title: string }): ScheduleTaskRecord {
  const base: ScheduleTaskRecord = {
    id: over.id,
    sessionId: SCHEDULE_SESSION_ID,
    agentId: "main",
    projectId: DEFAULT_SESSION.projectId,
    title: over.title,
    prompt: `${over.title} 的内容`,
    timing: { kind: "every", expression: "60", intervalSeconds: 60 },
    target: "this_session",
    state: "active",
    createdAt: CREATED_AT,
    updatedAt: CREATED_AT,
    nextAt: new Date(Date.now() + 3_600_000).toISOString(),
  };
  return {
    ...base,
    ...over,
    timing: over.timing === undefined ? base.timing : { ...over.timing },
  };
}

function json(route: Route, status: number, body: unknown): Promise<void> {
  return route.fulfill({
    body: JSON.stringify(body),
    contentType: "application/json",
    status,
  });
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

const CRON_FIELD_RANGES: Array<[number, number]> = [
  [0, 59], // minute
  [0, 23], // hour
  [1, 31], // day of month
  [1, 12], // month
  [0, 7], // day of week
];

/** Enough of the server's five-field cron grammar to reject malformed expressions. */
function validCronExpression(expression: string): boolean {
  const fields = expression.trim().split(/\s+/u);
  if (fields.length !== 5) return false;
  return fields.every((field, index) => {
    const [min, max] = CRON_FIELD_RANGES[index]!;
    if (!/^(?:\*|\d+(?:-\d+)?)(?:\/\d+)?(?:(?:,|\/\d+\b)?(?:\d+(?:-\d+)?)(?:\/\d+)?)*$/u.test(field)) return false;
    for (const part of field.split(",")) {
      const [range, step] = part.split("/");
      if (step !== undefined && (!/^\d+$/u.test(step) || Number(step) === 0)) return false;
      const numbers = range === "*" ? [min, max] : (range ?? "").split("-").map(Number);
      if (numbers.some((value) => !Number.isInteger(value) || value < min || value > max)) return false;
      if (numbers.length === 2 && numbers[0]! > numbers[1]!) return false;
      if (numbers.length > 2) return false;
    }
    return true;
  });
}

function validTimezone(value: string): boolean {
  if (!/^(?:UTC|GMT|[A-Za-z_][A-Za-z0-9_+\-]*(?:\/[A-Za-z0-9_+\-]+)+)$/u.test(value)) return false;
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: value }).format(0);
    return true;
  } catch {
    return false;
  }
}

interface ScheduleApiError {
  code: string;
  error: string;
}

interface TimingParseResult {
  timing?: ScheduleTimingRecord;
  error?: ScheduleApiError;
}

/** Parse the timing body the UI posts (`{kind:"every", seconds}` / cron) into
 *  the canonical stored timing shape, following the service error codes. */
function parseRequestTiming(input: unknown): TimingParseResult {
  if (!isRecord(input)) return { error: { code: "SCHEDULE_INVALID_TIMING", error: "timing is required" } };
  const kind = input.kind;
  if (kind === "every" || kind === "after") {
    const seconds = input.seconds;
    if (typeof seconds !== "number" || !Number.isSafeInteger(seconds)) {
      return { error: { code: "SCHEDULE_INVALID_TIMING", error: "interval must be an integer number of seconds" } };
    }
    if (seconds < 60) {
      return { error: { code: "SCHEDULE_INTERVAL_TOO_SHORT", error: "interval must be at least 60 seconds" } };
    }
    return { timing: { kind, expression: String(seconds), ...(kind === "every" ? { intervalSeconds: seconds } : {}) } };
  }
  if (kind === "cron") {
    const expression = typeof input.expression === "string" ? input.expression.trim() : "";
    const timezone = typeof input.timezone === "string" ? input.timezone.trim() : "";
    if (!timezone || !validTimezone(timezone)) {
      return { error: { code: "SCHEDULE_INVALID_TIMING", error: "timezone must be an explicit IANA timezone such as Asia/Shanghai or UTC" } };
    }
    if (!validCronExpression(expression)) {
      return { error: { code: "SCHEDULE_INVALID_TIMING", error: "cron expression is invalid" } };
    }
    return { timing: { kind: "cron", expression, timezone } };
  }
  if (kind === "rrule") {
    const expression = typeof input.expression === "string" ? input.expression.trim() : "";
    if (!expression) return { error: { code: "SCHEDULE_INVALID_TIMING", error: "rrule expression is required" } };
    const timezone = typeof input.timezone === "string" && input.timezone.trim() !== "" ? input.timezone.trim() : undefined;
    return { timing: { kind: "rrule", expression, ...(timezone ? { timezone } : {}) } };
  }
  return { error: { code: "SCHEDULE_INVALID_TIMING", error: "unsupported timing kind" } };
}

function nextAtFor(timing: ScheduleTimingRecord, fromMs: number): string {
  if (timing.kind === "every" || timing.kind === "after") {
    const seconds = timing.intervalSeconds ?? Number(timing.expression) ?? 60;
    return new Date(fromMs + Math.max(60, seconds) * 1_000).toISOString();
  }
  if (timing.kind === "rrule") return new Date(fromMs + 86_400_000).toISOString();
  return new Date(fromMs + 3_600_000).toISOString();
}

function validateTitle(value: unknown): { value?: string; error?: ScheduleApiError } {
  if (typeof value !== "string") return { error: { code: "SCHEDULE_INVALID_INPUT", error: "title must be a string" } };
  const title = value.trim().replace(/\s+/gu, " ");
  if ([...title].length < 1 || [...title].length > 120) {
    return { error: { code: "SCHEDULE_INVALID_INPUT", error: "title must contain 1-120 characters" } };
  }
  return { value: title };
}

function validatePrompt(value: unknown): { value?: string; error?: ScheduleApiError } {
  if (typeof value !== "string") return { error: { code: "SCHEDULE_INVALID_INPUT", error: "prompt must be a string" } };
  const prompt = value.trim();
  if (!prompt || [...prompt].length > 8_000) {
    return { error: { code: "SCHEDULE_INVALID_INPUT", error: "prompt must contain 1-8000 characters" } };
  }
  return { value: prompt };
}

function validateTarget(value: unknown): { value?: ScheduleTarget; error?: ScheduleApiError } {
  if (value === undefined) return { value: "this_session" };
  if (value !== "this_session" && value !== "new_once" && value !== "new") {
    return { error: { code: "SCHEDULE_INVALID_TARGET", error: "target must be this_session, new_once or new" } };
  }
  return { value };
}

/** Install the schedule API mock for one session. The caller must not have
 *  installed a competing `schedules` route. */
export async function installScheduleMock(page: Page, options: ScheduleMockOptions = {}): Promise<ScheduleMock> {
  const session = options.session ?? m14ScheduleSession();
  const baseMock = await installMockApi(page, { ...(options.baseMock ?? {}), sessions: [session] });
  const ideaResearchRoute = (route: Route) => route.fulfill({ json: { items: [] } });
  const ideaGraphRoute = (route: Route) => route.fulfill({ json: { graph: null, hasIdeaTreeRun: false, treeIds: [] } });
  const ideaResearchHandler = async (route: Route) => { await ideaResearchRoute(route); };
  const ideaGraphHandler = async (route: Route) => { await ideaGraphRoute(route); };
  await page.route("**/api/sessions/*/idea-tree/research", ideaResearchHandler);
  await page.route("**/api/sessions/*/idea-tree/graph*", ideaGraphHandler);

  let counter = 0;
  let routeHits = 0;
  let clockMs = Date.now();
  const requests: MockRequestRecord[] = [];
  const historyStore = new Map<string, ScheduleDeliveryRecord[]>();
  let tasks: ScheduleTaskRecord[] = [];

  const nextUpdatedAt = (previous?: string): string => {
    const floor = previous === undefined ? 0 : Date.parse(previous) + 1;
    clockMs = Math.max(clockMs + 1_000, Number.isFinite(floor) ? floor : 0);
    return new Date(clockMs).toISOString();
  };
  const nextId = (): string => `task-m14-${++counter}`;
  const projectIdOf = (sessionId: string): string => sessionId === session.id ? session.projectId : "project-1";
  const activeCount = (sessionId: string): number => tasks.filter(
    (task) => task.sessionId === sessionId && ACTIVE_STATES.has(task.state),
  ).length;

  const seedTask = (partial: Partial<ScheduleTaskRecord> & { id: string; title: string }): ScheduleTaskRecord => {
    const record = scheduleTaskRecord({
      sessionId: session.id,
      projectId: session.projectId,
      ...partial,
    });
    tasks = [...tasks.filter((task) => task.id !== record.id), record];
    return record;
  };

  for (const partial of options.tasks ?? []) seedTask(partial);
  // Seed tasks are kept newest-first like the service's created DESC ordering.
  tasks = tasks.toSorted((left, right) => Date.parse(right.createdAt) - Date.parse(left.createdAt) || right.id.localeCompare(left.id));
  for (const [scheduleId, entries] of Object.entries(options.deliveries ?? {})) {
    historyStore.set(scheduleId, [...entries]
      .toSorted((left, right) => Date.parse(right.deliveredAt) - Date.parse(left.deliveredAt) || right.id.localeCompare(left.id)));
  }

  const match = /^\/api\/sessions\/([^/]+)\/schedules(?:\/([^/]+)(?:\/(history))?)?$/u;

  const handler = async (route: Route): Promise<void> => {
    routeHits += 1;
    const request = route.request();
    const method = request.method();
    const url = new URL(request.url());
    const pathname = decodeURIComponent(url.pathname);
    const bodyText = request.postData();
    let body: Record<string, unknown> | undefined;
    if (bodyText) {
      try {
        const parsed = JSON.parse(bodyText) as unknown;
        if (isRecord(parsed)) body = parsed;
      } catch { /* a malformed body is treated as absent */ }
    }
    const regex = match.exec(pathname);
    if (!regex) {
      await json(route, 404, { error: "not mocked" });
      return;
    }
    const sessionId = decodeURIComponent(regex[1]!);
    const id = regex[2] === undefined ? undefined : decodeURIComponent(regex[2]);
    const history = regex[3] === "history";
    const record: MockRequestRecord = {
      method,
      pathname,
      sessionId,
      ...(id === undefined ? {} : { id }),
      history,
      query: url.search,
      ...(body === undefined ? {} : { body }),
    };
    requests.push(record);

    const custom = await mock.intercept?.(record);
    if (custom !== undefined) {
      if (custom.delayMs !== undefined && custom.delayMs > 0) await sleep(custom.delayMs);
      if (custom.abort !== undefined && custom.abort !== false) {
        await route.abort(custom.abort === true ? "failed" : custom.abort);
        return;
      }
      await json(route, custom.status ?? 200, custom.body ?? {});
      return;
    }

    if (sessionId !== session.id) {
      await json(route, 404, { error: `Session not found: ${sessionId}` });
      return;
    }

    if (id === undefined) {
      if (method === "GET") {
        const params = url.searchParams;
        const limitRaw = params.get("limit");
        const offsetRaw = params.get("offset");
        const limit = limitRaw === null ? 50 : Number(limitRaw);
        const offset = offsetRaw === null ? 0 : Number(offsetRaw);
        if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) {
          await json(route, 400, { code: "SCHEDULE_INVALID_INPUT", error: "limit must be between 1 and 100" });
          return;
        }
        if (!Number.isSafeInteger(offset) || offset < 0) {
          await json(route, 400, { code: "SCHEDULE_INVALID_INPUT", error: "offset must be a non-negative integer" });
          return;
        }
        const activeParam = params.get("active");
        if (activeParam !== null && activeParam !== "true" && activeParam !== "false") {
          await json(route, 400, { code: "SCHEDULE_INVALID_INPUT", error: "active must be a boolean" });
          return;
        }
        const filtered = activeParam === "true"
          ? tasks.filter((task) => task.state === "active")
          : activeParam === "false"
            ? tasks.filter((task) => task.state !== "active")
            : tasks;
        await json(route, 200, { schedules: filtered.slice(offset, offset + limit), total: filtered.length });
        return;
      }
      if (method === "POST") {
        const title = validateTitle(body?.title);
        if (title.error) { await json(route, 400, title.error); return; }
        const prompt = validatePrompt(body?.prompt);
        if (prompt.error) { await json(route, 400, prompt.error); return; }
        const target = validateTarget(body?.target);
        if (target.error) { await json(route, 400, target.error); return; }
        const parsed = parseRequestTiming(body?.timing);
        if (parsed.error) { await json(route, 400, parsed.error); return; }
        if (activeCount(sessionId) >= (options.maxActive ?? 10)) {
          await json(route, 409, {
            code: "SCHEDULE_QUOTA_EXCEEDED",
            error: `At most ${options.maxActive ?? 10} active scheduled tasks per Agent; pause or delete one first`,
          });
          return;
        }
        const nowMs = Date.now();
        const created = scheduleTaskRecord({
          id: nextId(),
          sessionId,
          projectId: projectIdOf(sessionId),
          title: title.value!,
          prompt: prompt.value!,
          timing: parsed.timing!,
          target: target.value!,
          state: "active",
          createdAt: new Date(nowMs).toISOString(),
          updatedAt: new Date(nowMs).toISOString(),
          nextAt: nextAtFor(parsed.timing!, nowMs),
          ...(target.value === "new_once" ? { targetSessionId: `reserved-${counter}` } : {}),
        });
        tasks = [created, ...tasks];
        await json(route, 201, created);
        return;
      }
      await json(route, 405, { error: "Unsupported schedule operation" });
      return;
    }

    const index = tasks.findIndex((task) => task.id === id && task.sessionId === sessionId);
    const current = index === -1 ? undefined : tasks[index]!;
    if (current === undefined) {
      await json(route, 404, { code: "SCHEDULE_NOT_FOUND", error: "Scheduled task not found for this Agent" });
      return;
    }

    if (history) {
      if (method !== "GET") { await json(route, 405, { error: "Unsupported schedule operation" }); return; }
      const limitRaw = url.searchParams.get("limit");
      const limit = limitRaw === null ? 50 : Number(limitRaw);
      if (!Number.isSafeInteger(limit) || limit < 1 || limit > 50) {
        await json(route, 400, { code: "SCHEDULE_INVALID_INPUT", error: "history limit must be between 1 and 50" });
        return;
      }
      await json(route, 200, { deliveries: (historyStore.get(id) ?? []).slice(0, limit) });
      return;
    }

    if (method === "GET") {
      await json(route, 200, current);
      return;
    }

    if (method === "PATCH") {
      if (body?.action !== undefined && body.action !== "update" && body.action !== "pause" && body.action !== "resume") {
        await json(route, 400, { code: "SCHEDULE_INVALID_INPUT", error: "action must be update, pause or resume" });
        return;
      }
      const expected = body?.expectedUpdatedAt;
      if (expected !== undefined && (typeof expected !== "string" || expected !== current.updatedAt)) {
        await json(route, 409, {
          code: "SCHEDULE_CONFLICT",
          error: "The scheduled task changed since it was read; reload it and retry",
        });
        return;
      }
      const action = body?.action;
      const timingProvided = body?.timing !== undefined;
      const hasDefinition = body?.title !== undefined || body?.prompt !== undefined || timingProvided || body?.target !== undefined;
      if (action === "pause" || (body?.active === false && !hasDefinition)) {
        if (current.state === "ended") {
          await json(route, 409, { code: "SCHEDULE_INVALID_STATE", error: "An ended scheduled task cannot be paused" });
          return;
        }
        if (current.state === "paused") {
          await json(route, 200, current);
          return;
        }
        const paused: ScheduleTaskRecord = { ...current, state: "paused", nextAt: undefined, updatedAt: nextUpdatedAt(current.updatedAt) };
        tasks = tasks.map((task) => task.id === id ? paused : task);
        await json(route, 200, paused);
        return;
      }
      if (action === "resume" || (body?.active === true && !hasDefinition)) {
        if (current.state === "ended") {
          await json(route, 409, {
            code: "SCHEDULE_RULE_EXHAUSTED",
            error: "The schedule rule is exhausted; edit the timing or create a new task",
          });
          return;
        }
        if (current.state === "active") {
          await json(route, 200, current);
          return;
        }
        const resumedAt = Date.now();
        const resumed: ScheduleTaskRecord = {
          ...current,
          state: "active",
          nextAt: nextAtFor(current.timing, resumedAt),
          updatedAt: nextUpdatedAt(current.updatedAt),
        };
        tasks = tasks.map((task) => task.id === id ? resumed : task);
        await json(route, 200, resumed);
        return;
      }
      // update
      let next = { ...current };
      if (body?.title !== undefined) {
        const title = validateTitle(body.title);
        if (title.error) { await json(route, 400, title.error); return; }
        next.title = title.value!;
      }
      if (body?.prompt !== undefined) {
        const prompt = validatePrompt(body.prompt);
        if (prompt.error) { await json(route, 400, prompt.error); return; }
        next.prompt = prompt.value!;
      }
      if (body?.target !== undefined) {
        const target = validateTarget(body.target);
        if (target.error) { await json(route, 400, target.error); return; }
        if (target.value !== current.target) {
          next.target = target.value!;
          next.targetSessionId = target.value === "new_once" ? `reserved-${++counter}` : undefined;
        }
      }
      if (body?.active !== undefined && typeof body.active !== "boolean") {
        await json(route, 400, { code: "SCHEDULE_INVALID_INPUT", error: "active must be a boolean" });
        return;
      }
      if (body?.active === false && timingProvided) {
        await json(route, 400, { code: "SCHEDULE_INVALID_INPUT", error: "Pause the task before changing its timing, or update timing with active omitted/true" });
        return;
      }
      if (timingProvided) {
        const parsed = parseRequestTiming(body.timing);
        if (parsed.error) { await json(route, 400, parsed.error); return; }
        const nowMs = Date.now();
        next.timing = parsed.timing!;
        if (next.state === "ended") next.state = "active";
        if (next.state === "active") next.nextAt = nextAtFor(parsed.timing!, nowMs);
      }
      if (body?.active === true && next.state === "paused") {
        next.state = "active";
        next.nextAt = nextAtFor(next.timing, Date.now());
      } else if (body?.active === false) {
        if (current.state === "ended") {
          await json(route, 409, { code: "SCHEDULE_INVALID_STATE", error: "An ended scheduled task cannot be paused" });
          return;
        }
        next.state = "paused";
        next.nextAt = undefined;
      } else if (body?.active === true && current.state === "ended") {
        await json(route, 409, { code: "SCHEDULE_RULE_EXHAUSTED", error: "The schedule rule is exhausted; edit the timing instead" });
        return;
      }
      next.updatedAt = nextUpdatedAt(current.updatedAt);
      tasks = tasks.map((task) => task.id === id ? next : task);
      await json(route, 200, next);
      return;
    }

    if (method === "DELETE") {
      const queryExpected = url.searchParams.get("expectedUpdatedAt")
        ?? (typeof body?.expectedUpdatedAt === "string" ? body.expectedUpdatedAt : undefined);
      if (queryExpected !== null && queryExpected !== undefined && queryExpected !== current.updatedAt) {
        await json(route, 409, {
          code: "SCHEDULE_CONFLICT",
          error: "The scheduled task changed since it was read; reload it and retry",
        });
        return;
      }
      tasks = tasks.filter((task) => task.id !== id);
      historyStore.delete(id);
      await json(route, 200, { id, deleted: true });
      return;
    }

    await json(route, 405, { error: "Unsupported schedule operation" });
  };

  await page.route("**/api/sessions/*/schedules**", handler);

  const mock: ScheduleMock = {
    page,
    session,
    baseMock,
    requests,
    routeHits: () => routeHits,
    tasks: () => tasks,
    deliveries: (scheduleId: string) => [...(historyStore.get(scheduleId) ?? [])],
    seedDelivery: (scheduleId: string, delivery: ScheduleDeliveryRecord) => {
      const current = historyStore.get(scheduleId) ?? [];
      historyStore.set(scheduleId, [delivery, ...current]
        .toSorted((left, right) => Date.parse(right.deliveredAt) - Date.parse(left.deliveredAt) || right.id.localeCompare(left.id)));
    },
    createTask: (over: Partial<ScheduleTaskRecord> = {}) => {
      const created = seedTask({
        id: over.id ?? nextId(),
        title: over.title ?? `m14 任务 ${counter + 1}`,
        ...over,
      });
      return created;
    },
    updateTask: (id: string, patch: Partial<ScheduleTaskRecord>) => {
      const current = tasks.find((task) => task.id === id);
      if (current === undefined) return undefined;
      const updated: ScheduleTaskRecord = { ...current, ...patch, updatedAt: patch.updatedAt ?? nextUpdatedAt(current.updatedAt) };
      tasks = tasks.map((task) => task.id === id ? updated : task);
      return updated;
    },
    removeTask: (id: string) => {
      const before = tasks.length;
      tasks = tasks.filter((task) => task.id !== id);
      historyStore.delete(id);
      return tasks.length !== before;
    },
    setTasks: (nextTasks: ScheduleTaskRecord[]) => {
      tasks = nextTasks;
    },
    dispose: async () => {
      await page.unroute("**/api/sessions/*/schedules**", handler).catch(() => undefined);
      await page.unroute("**/api/sessions/*/idea-tree/research", ideaResearchHandler).catch(() => undefined);
      await page.unroute("**/api/sessions/*/idea-tree/graph*", ideaGraphHandler).catch(() => undefined);
      await page.evaluate(() => {
        for (const key of Object.keys(localStorage)) {
          if (key.startsWith("schedule-create-cards:")) localStorage.removeItem(key);
        }
      }).catch(() => undefined);
    },
  };
  return mock;
}

/** Open the right-side automation panel from the conversation's creation card. */
export async function openSchedulePanel(page: Page, title: string): Promise<Locator> {
  const card = page.locator(".schedule-task-card").filter({ hasText: title });
  await expect(card).toHaveCount(1, { timeout: 10_000 });
  await card.locator(".schedule-task-card-open").click();
  const panel = page.locator(".automation-panel");
  await expect(panel).toBeVisible();
  return panel;
}

/** Fill a new task form and return the panel. */
export async function startNewSchedulePanel(page: Page, panel: Locator): Promise<void> {
  await panel.getByRole("button", { name: "新建定时任务" }).click();
  await expect(panel.getByRole("button", { name: "创建任务", exact: true })).toBeDisabled();
}
