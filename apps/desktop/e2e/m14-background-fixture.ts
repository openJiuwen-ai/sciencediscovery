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
 * M14 background-task API mock for the mocked Desktop specs.
 *
 * Mirrors `GET /api/sessions/:id/background-tasks` and
 * `POST .../background-tasks/:kind/:id/actions/stop` from
 * `services/api/src/http/background-tasks.ts`. Tasks are mutable between
 * polls, stops can succeed/refuse/delay, and the session summary the sidebar
 * reads can be updated alongside the task list.
 */
import { type Page, type Route } from "@playwright/test";

import {
  CREATED_AT,
  installMockApi,
  makeSession,
  type Mock,
  type MockOptions,
  type SessionRecord,
} from "./fixtures.js";

export type BackgroundKind = "execution" | "evolve" | "idea" | string;
export type BackgroundStatus = "queued" | "running" | "paused" | "blocked" | "completed" | "failed" | "stopped" | "interrupted" | string;

export interface BackgroundTaskRecord {
  id: string;
  kind: BackgroundKind;
  title: string;
  status: BackgroundStatus;
  startedAt?: string;
  finishedAt?: string;
  summary: string;
  actions?: string[];
  detailRef?: { kind: string; id: string };
  command?: string;
  shell?: string;
  exitCode?: number;
  output?: string;
  elapsedMs?: number;
  progress?: { current?: number; total?: number; percent?: number };
  target?: { kind: string; id: string; title?: string; status?: string };
}

export interface BackgroundCountsRecord {
  active: number;
  blocked: number;
  paused: number;
  completed: number;
}

export interface BackgroundRequestRecord {
  method: string;
  pathname: string;
  sessionId: string;
  kind?: string;
  id?: string;
  action?: string;
}

export interface BackgroundReply {
  status?: number;
  body?: unknown;
  abort?: boolean | "failed" | "connectionreset" | "timedout";
  delayMs?: number;
}

export interface BackgroundMock {
  readonly page: Page;
  readonly session: SessionRecord;
  readonly baseMock: Mock;
  readonly requests: BackgroundRequestRecord[];
  readonly routeHits: () => number;
  readonly tasks: () => BackgroundTaskRecord[];
  readonly counts: () => BackgroundCountsRecord;
  /** Override the next stop response; return undefined to use the default handler. */
  stopHandler?: (request: BackgroundRequestRecord) => BackgroundReply | Promise<BackgroundReply | undefined> | undefined;
  /** Override the next GET list response; return undefined to use the default store. */
  listHandler?: (request: BackgroundRequestRecord) => BackgroundReply | Promise<BackgroundReply | undefined> | undefined;
  stopDelayMs?: number;
  setTasks: (tasks: BackgroundTaskRecord[]) => void;
  updateTask: (keyOrId: string, patch: Partial<BackgroundTaskRecord>) => BackgroundTaskRecord | undefined;
  addTask: (task: BackgroundTaskRecord) => void;
  removeTask: (keyOrId: string) => boolean;
  updateSessionBackground: (background?: { active: number; blocked: number; paused: number; queued?: number }) => void;
  dispose: () => Promise<void>;
}

export interface BackgroundMockOptions {
  session?: SessionRecord;
  tasks?: BackgroundTaskRecord[];
  counts?: Partial<BackgroundCountsRecord>;
  baseMock?: Omit<MockOptions, "sessions">;
  stopHandler?: BackgroundMock["stopHandler"];
  listHandler?: BackgroundMock["listHandler"];
}

export const BACKGROUND_SESSION_ID = "session-m14-bg";

export function m14BackgroundSession(over: Partial<SessionRecord> = {}): SessionRecord {
  return makeSession({
    background: { active: 0, blocked: 0, paused: 0 } as never,
    id: BACKGROUND_SESSION_ID,
    messages: [
      { content: "查看后台任务", createdAt: CREATED_AT, id: "m14-bg-user", role: "user" },
      { content: "好的。", createdAt: CREATED_AT, id: "m14-bg-assistant", role: "assistant" },
    ],
    title: "M14 后台任务验收会话",
    ...over,
  });
}

const ACTIVE_STATUSES = new Set(["queued", "running", "paused", "blocked"]);

export function isActiveBackgroundStatus(status: string): boolean {
  return ACTIVE_STATUSES.has(status);
}

export function backgroundTaskRecord(
  over: Partial<BackgroundTaskRecord> & { id: string; kind: BackgroundKind },
): BackgroundTaskRecord {
  const active = isActiveBackgroundStatus(over.status ?? "running");
  const base: BackgroundTaskRecord = {
    id: over.id,
    kind: over.kind,
    title: over.title ?? `任务 ${over.id}`,
    status: over.status ?? "running",
    startedAt: over.startedAt ?? CREATED_AT,
    summary: over.summary ?? "正在处理",
    actions: over.actions ?? (active ? ["stop"] : []),
    detailRef: { kind: over.kind, id: over.id },
  };
  return { ...base, ...over };
}

export function backgroundKey(task: Pick<BackgroundTaskRecord, "kind" | "id">): string {
  return `${task.kind}:${task.id}`;
}

function computeCounts(tasks: readonly BackgroundTaskRecord[]): BackgroundCountsRecord {
  let active = 0;
  let blocked = 0;
  let paused = 0;
  let completed = 0;
  for (const task of tasks) {
    if (!isActiveBackgroundStatus(task.status)) {
      completed += 1;
      continue;
    }
    active += 1;
    if (task.status === "blocked") blocked += 1;
    if (task.status === "paused") paused += 1;
  }
  return { active, blocked, paused, completed };
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function json(route: Route, status: number, body: unknown): Promise<void> {
  return route.fulfill({ body: JSON.stringify(body), contentType: "application/json", status });
}

export async function installBackgroundMock(page: Page, options: BackgroundMockOptions = {}): Promise<BackgroundMock> {
  const session = options.session ?? m14BackgroundSession();
  const baseMock = await installMockApi(page, { ...(options.baseMock ?? {}), sessions: [session] });
  const ideaResearchHandler = async (route: Route) => { await route.fulfill({ json: { items: [] } }); };
  const ideaGraphHandler = async (route: Route) => { await route.fulfill({ json: { graph: null, hasIdeaTreeRun: false, treeIds: [] } }); };
  await page.route("**/api/sessions/*/idea-tree/research", ideaResearchHandler);
  await page.route("**/api/sessions/*/idea-tree/graph*", ideaGraphHandler);

  let tasks: BackgroundTaskRecord[] = [...(options.tasks ?? [])];
  let routeHits = 0;
  const requests: BackgroundRequestRecord[] = [];
  const listRoute = /^\/api\/sessions\/([^/]+)\/background-tasks$/u;
  const actionRoute = /^\/api\/sessions\/([^/]+)\/background-tasks\/([^/]+)\/([^/]+)\/actions\/([^/]+)$/u;

  const mock: BackgroundMock = {
    page,
    session,
    baseMock,
    requests,
    routeHits: () => routeHits,
    tasks: () => tasks,
    counts: () => ({ ...computeCounts(tasks), ...(options.counts ?? {}) }),
    ...(options.stopHandler === undefined ? {} : { stopHandler: options.stopHandler }),
    ...(options.listHandler === undefined ? {} : { listHandler: options.listHandler }),
    setTasks: (nextTasks: BackgroundTaskRecord[]) => {
      tasks = nextTasks;
    },
    updateTask: (keyOrId: string, patch: Partial<BackgroundTaskRecord>) => {
      const index = tasks.findIndex((task) => backgroundKey(task) === keyOrId || task.id === keyOrId);
      if (index === -1) return undefined;
      const updated = { ...tasks[index]!, ...patch };
      tasks = tasks.map((task, current) => current === index ? updated : task);
      return updated;
    },
    addTask: (task: BackgroundTaskRecord) => {
      tasks = [...tasks.filter((entry) => backgroundKey(entry) !== backgroundKey(task)), task];
    },
    removeTask: (keyOrId: string) => {
      const before = tasks.length;
      tasks = tasks.filter((task) => backgroundKey(task) !== keyOrId && task.id !== keyOrId);
      return tasks.length !== before;
    },
    updateSessionBackground: (background) => {
      const index = baseMock.state.sessions.findIndex((entry) => entry.id === session.id);
      if (index === -1) return;
      const record = { ...baseMock.state.sessions[index]! } as SessionRecord & { background?: unknown };
      if (background === undefined) delete record.background;
      else record.background = background;
      baseMock.state.sessions[index] = record;
    },
    dispose: async () => {
      await page.unroute("**/api/sessions/*/background-tasks**", handler).catch(() => undefined);
      await page.unroute("**/api/sessions/*/idea-tree/research", ideaResearchHandler).catch(() => undefined);
      await page.unroute("**/api/sessions/*/idea-tree/graph*", ideaGraphHandler).catch(() => undefined);
      await page.evaluate((sessionId) => {
        localStorage.removeItem(`background-tasks:${sessionId}`);
      }, session.id).catch(() => undefined);
    },
  };

  const handler = async (route: Route): Promise<void> => {
    routeHits += 1;
    const request = route.request();
    const method = request.method();
    const pathname = decodeURIComponent(new URL(request.url()).pathname);
    const listMatch = listRoute.exec(pathname);
    if (listMatch && method === "GET") {
      const sessionId = decodeURIComponent(listMatch[1]!);
      const record: BackgroundRequestRecord = { method, pathname, sessionId };
      requests.push(record);
      const custom = await mock.listHandler?.(record);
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
      await json(route, 200, { counts: { ...computeCounts(tasks), ...(options.counts ?? {}) }, tasks });
      return;
    }
    const actionMatch = actionRoute.exec(pathname);
    if (actionMatch && method === "POST") {
      const sessionId = decodeURIComponent(actionMatch[1]!);
      const kind = decodeURIComponent(actionMatch[2]!);
      const id = decodeURIComponent(actionMatch[3]!);
      const action = decodeURIComponent(actionMatch[4]!);
      const record: BackgroundRequestRecord = { method, pathname, sessionId, kind, id, action };
      requests.push(record);
      const custom = await mock.stopHandler?.(record);
      if (custom !== undefined) {
        if (custom.delayMs !== undefined && custom.delayMs > 0) await sleep(custom.delayMs);
        if (custom.abort !== undefined && custom.abort !== false) {
          await route.abort(custom.abort === true ? "failed" : custom.abort);
          return;
        }
        await json(route, custom.status ?? 200, custom.body ?? {});
        return;
      }
      if (mock.stopDelayMs !== undefined && mock.stopDelayMs > 0) await sleep(mock.stopDelayMs);
      if (sessionId !== session.id) {
        await json(route, 404, { error: `Session not found: ${sessionId}` });
        return;
      }
      if (action !== "stop") {
        await json(route, 409, { error: `Action is not supported for background tasks: ${action}` });
        return;
      }
      if (kind !== "execution" && kind !== "evolve" && kind !== "idea") {
        await json(route, 404, { error: `Background task not found: ${kind} ${id}` });
        return;
      }
      const index = tasks.findIndex((task) => task.kind === kind && task.id === id);
      const current = index === -1 ? undefined : tasks[index]!;
      if (current === undefined) {
        await json(route, 404, { error: `Background task not found: ${kind} ${id}` });
        return;
      }
      if (!isActiveBackgroundStatus(current.status) || !(current.actions ?? []).includes("stop")) {
        await json(route, 409, { error: `Action is not available for ${kind} ${id} (status: ${current.status})` });
        return;
      }
      const now = new Date().toISOString();
      const stopped: BackgroundTaskRecord = {
        ...current,
        status: "stopped",
        actions: [],
        finishedAt: now,
        summary: current.kind === "execution" ? "state stopped · outcome cancelled" : "stopped",
      };
      tasks = tasks.map((task, currentIndex) => currentIndex === index ? stopped : task);
      const nextCounts = computeCounts(tasks);
      const queued = tasks.filter((task) => task.status === "queued").length;
      mock.updateSessionBackground({ active: nextCounts.active, blocked: nextCounts.blocked, paused: nextCounts.paused, queued });
      await json(route, 200, { task: stopped });
      return;
    }
    await json(route, 404, { error: "not mocked" });
  };

  await page.route("**/api/sessions/*/background-tasks**", handler);
  return mock;
}

/** Replace `navigator.clipboard.writeText` with a recorder the spec can read. */
export async function installClipboardRecorder(page: Page): Promise<void> {
  await page.addInitScript(() => {
    const state = { fail: false, writes: [] as string[] };
    Object.defineProperty(window, "__m14Clipboard", { value: state, configurable: true });
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: {
        writeText: async (text: string) => {
          if (state.fail) throw new Error("clipboard denied");
          state.writes.push(String(text));
        },
      },
    });
  });
}

export async function readClipboardWrites(page: Page): Promise<string[]> {
  return page.evaluate(() => {
    const state = (window as unknown as { __m14Clipboard?: { writes: string[] } }).__m14Clipboard;
    return state === undefined ? [] : [...state.writes];
  });
}

export async function setClipboardFailure(page: Page, fail: boolean): Promise<void> {
  await page.evaluate((next) => {
    const state = (window as unknown as { __m14Clipboard?: { fail: boolean } }).__m14Clipboard;
    if (state !== undefined) state.fail = next;
  }, fail);
}
