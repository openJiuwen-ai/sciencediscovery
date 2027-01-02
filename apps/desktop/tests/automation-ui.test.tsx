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

import { createTest } from "../../../test/support/tagged/compat.mjs";
const { test } = createTest(import.meta.url, {
  tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64"],
});
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";

import { ApiRequestError, type ApiClient } from "../src/api/client.js";
import {
  createSchedule,
  deleteSchedule,
  listScheduleHistory,
  listSchedules,
  updateSchedule,
  type ScheduleDelivery,
  type ScheduleTask,
} from "../src/api/schedules.js";
import {
  formatInterval,
  scheduleDeliveryLabel,
  scheduleLastDeliveryLabel,
  scheduleStateLabel,
  scheduleTargetLabel,
  scheduleTimingLabel,
} from "../src/app/schedules.js";
import { TEXT } from "../src/text.js";
import { AutomationPage } from "../src/views/AutomationPage.js";
import { Rail } from "../src/views/Rail.js";
import { ScheduleTaskCards, scheduleAnchorFor, useScheduleCards, type ScheduleCreateCardModel } from "../src/views/ScheduleTaskCards.js";
import { act, create, type ReactTestInstance, type ReactTestRenderer } from "./support/dom-renderer.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const flush = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

function nodeText(node: ReactTestInstance): string {
  return node.children.map((child) => typeof child === "string" ? child : nodeText(child)).join("");
}

function button(view: ReactTestRenderer, label: string): ReactTestInstance {
  const found = view.root.findAll((node) => node.type === "button").find((node) => nodeText(node).trim() === label || node.props["aria-label"] === label);
  assert.ok(found, `button ${label} not found`);
  return found;
}

function input(view: ReactTestRenderer, label: string): ReactTestInstance {
  const found = view.root.findAll((node) => node.type === "input" || node.type === "textarea" || node.type === "select")
    .find((node) => node.props["aria-label"] === label || node.props.placeholder === label || node.props.id === label);
  assert.ok(found, `control ${label} not found`);
  return found;
}

function fieldInput(view: ReactTestRenderer, label: string): ReactTestInstance {
  const found = view.root.findAll((node) => node.type === "input")
    .find((node) => node.props.placeholder === label);
  assert.ok(found, `input with placeholder ${label} not found`);
  return found;
}

async function change(view: ReactTestRenderer, control: ReactTestInstance, value: string) {
  await act(async () => {
    control.props.onChange({ target: { value } });
    await flush();
  });
}

async function click(view: ReactTestRenderer, control: ReactTestInstance) {
  await act(async () => {
    control.props.onClick();
    await flush();
  });
}

function windowTabs(view: ReactTestRenderer): ReactTestInstance[] {
  return view.root.findAll((node) => typeof node.props.className === "string" && node.props.className.includes("automation-window-tab"));
}

function cardFor(view: ReactTestRenderer, title: string): ReactTestInstance {
  const found = view.root.findAll((node) => node.type === "article" && String(node.props.className ?? "").includes("automation-card"))
    .find((node) => nodeText(node).includes(title));
  assert.ok(found, `card ${title} not found`);
  return found;
}

function buttonIn(node: ReactTestInstance, label: string): ReactTestInstance {
  const found = node.findAll((child) => child.type === "button")
    .find((child) => nodeText(child).trim() === label || child.props["aria-label"] === label);
  assert.ok(found, `button ${label} not found`);
  return found;
}

async function selectTab(view: ReactTestRenderer, title: string) {
  const tab = windowTabs(view).find((entry) => nodeText(entry).includes(title));
  assert.ok(tab, `tab ${title} not found`);
  const label = tab.findAll((node) => node.type === "button" && String(node.props.className ?? "").includes("automation-tab-label"))[0];
  assert.ok(label, `tab label ${title} not found`);
  await click(view, label);
}

async function deleteActiveViaMenu(view: ReactTestRenderer, armedTitle: string) {
  await click(view, button(view, TEXT.automation.actions.more));
  const deleteItem = () => {
    const found = view.root.findAll((node) => node.type === "button" && node.props.role === "menuitem")
      .find((node) => nodeText(node).includes("删除"));
    assert.ok(found, "delete menu item not found");
    return found;
  };
  await click(view, deleteItem());
  assert.ok(nodeText(deleteItem()).includes(armedTitle), "the delete item should be armed");
  await click(view, deleteItem());
}

function alertText(view: ReactTestRenderer): string {
  return view.root.findAll((node) => node.props.role === "alert").map((node) => nodeText(node)).join("");
}

function sampleTask(over: Partial<ScheduleTask> = {}): ScheduleTask {
  return {
    id: "task-1",
    sessionId: "s1",
    agentId: "main",
    projectId: "p1",
    title: "每天 8:30 检查最新文献并推送",
    prompt: "检查最新文献并推送",
    timing: { kind: "cron", expression: "30 8 * * *", timezone: "Asia/Shanghai" },
    target: "this_session",
    state: "active",
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    nextAt: "2026-01-02T00:30:00.000Z",
    lastDelivery: { at: "2026-01-01T00:30:00.000Z", dueAt: "2026-01-01T00:30:00.000Z", state: "delivered", target: "this_session" },
    ...over,
  };
}

const CONFLICT_MESSAGE = "The scheduled task changed since it was read; reload it and retry";

function fakeClient(options: { tasks?: ScheduleTask[]; deliveries?: ScheduleDelivery[]; failLoad?: boolean; failSave?: boolean } = {}) {
  const calls: Array<{ path: string; method: string; body?: Record<string, unknown> }> = [];
  let tasks = [...(options.tasks ?? [sampleTask()])];
  let counter = 1;
  let clock = Math.max(Date.parse("2026-01-01T00:00:00.000Z"), ...tasks.map((task) => Date.parse(task.updatedAt) || 0));
  const nextUpdatedAt = (previous?: string) => {
    clock = Math.max(clock + 1_000, previous ? Date.parse(previous) + 1_000 : 0);
    return new Date(clock).toISOString();
  };
  const conflict = () => new ApiRequestError(CONFLICT_MESSAGE, 409, "SCHEDULE_CONFLICT");
  const client = {
    request: async <T,>(path: string, init: RequestInit = {}) => {
      const method = init.method ?? "GET";
      const body = init.body ? JSON.parse(String(init.body)) as Record<string, unknown> : undefined;
      calls.push({ path, method, ...(body ? { body } : {}) });
      if (method === "GET" && path.endsWith("/schedules")) {
        if (options.failLoad) throw new Error("load failed");
        return { schedules: tasks, total: tasks.length } as T;
      }
      if (method === "GET" && path.includes("/history")) return { deliveries: options.deliveries ?? [] } as T;
      if (method === "POST" && path.endsWith("/schedules")) {
        if (options.failSave) throw new Error("save failed");
        const created = sampleTask({
          id: `new-${counter++}`,
          title: String(body?.title ?? ""),
          prompt: String(body?.prompt ?? ""),
          timing: { kind: "every", expression: String((body?.timing as { seconds?: number } | undefined)?.seconds ?? 60), intervalSeconds: (body?.timing as { seconds?: number } | undefined)?.seconds ?? 60 },
          target: (body?.target as ScheduleTask["target"] ?? "this_session"),
          lastDelivery: undefined,
        });
        tasks = [created, ...tasks];
        return created as T;
      }
      if (method === "PATCH") {
        const id = decodeURIComponent(path.split("/").slice(-1)[0]!);
        const current = tasks.find((task) => task.id === id);
        assert.ok(current);
        if (typeof body?.expectedUpdatedAt === "string" && body.expectedUpdatedAt !== current.updatedAt) throw conflict();
        const action = body?.action;
        const updated: ScheduleTask = action === "pause"
          ? { ...current, state: "paused", updatedAt: nextUpdatedAt(current.updatedAt) }
          : action === "resume"
            ? { ...current, state: "active", updatedAt: nextUpdatedAt(current.updatedAt) }
            : {
              ...current,
              title: String(body?.title ?? current.title),
              prompt: String(body?.prompt ?? current.prompt),
              target: (body?.target as ScheduleTask["target"] ?? current.target),
              timing: body?.timing === undefined ? current.timing : { kind: "cron", expression: String((body.timing as { expression?: string }).expression ?? ""), timezone: String((body.timing as { timezone?: string }).timezone ?? "") },
              updatedAt: nextUpdatedAt(current.updatedAt),
            };
        tasks = tasks.map((task) => task.id === id ? updated : task);
        return updated as T;
      }
      if (method === "DELETE") {
        const [rawId, query] = path.split("/").at(-1)!.split("?");
        const id = decodeURIComponent(rawId!);
        const current = tasks.find((task) => task.id === id);
        assert.ok(current, `task ${id} not found`);
        const expected = new URLSearchParams(query ?? "").get("expectedUpdatedAt");
        if (expected !== null && expected !== current.updatedAt) throw conflict();
        tasks = tasks.filter((task) => task.id !== id);
        return { deleted: true } as T;
      }
      throw new Error(`unexpected request ${method} ${path}`);
    },
  } as unknown as ApiClient;
  return {
    client,
    calls,
    tasks: () => tasks,
    serverUpdate: (id: string, patch: Partial<ScheduleTask>) => {
      tasks = tasks.map((task) => task.id === id ? { ...task, ...patch } : task);
    },
    serverDelete: (id: string) => {
      tasks = tasks.filter((task) => task.id !== id);
    },
  };
}

test("schedule timing and status helpers produce localized summaries", () => {
  assert.equal(scheduleTimingLabel({ kind: "every", expression: "300", intervalSeconds: 300 }), TEXT.automation.timing.every(TEXT.automation.interval.minutes(5)));
  assert.equal(scheduleTimingLabel({ kind: "after", expression: "3600" }), TEXT.automation.timing.after(TEXT.automation.interval.hours(1)));
  assert.equal(scheduleTimingLabel({ kind: "cron", expression: "*/5 * * * *", timezone: "UTC" }), TEXT.automation.timing.cron("*/5 * * * *", "UTC"));
  assert.match(scheduleTimingLabel({ kind: "rrule", expression: "DTSTART:20260101T090000Z\nRRULE:FREQ=DAILY" }), /RRULE/u);
  assert.equal(formatInterval(90), TEXT.automation.interval.seconds(90));
  assert.equal(scheduleStateLabel("active"), TEXT.automation.state.active);
  assert.equal(scheduleTargetLabel("new_once"), TEXT.automation.target.new_once);
  assert.equal(scheduleDeliveryLabel("failed"), TEXT.automation.deliveryState.failed);
  assert.equal(scheduleLastDeliveryLabel(undefined), TEXT.automation.lastDelivery.never);
  assert.match(scheduleLastDeliveryLabel({ at: "2026-01-01T00:00:00Z", dueAt: "2026-01-01T00:00:00Z", state: "failed", error: "missing session" }), /missing session/u);
});

test("schedule API helpers address the session-scoped routes", async () => {
  const calls: Array<{ path: string; init: RequestInit }> = [];
  const client = {
    request: async <T,>(path: string, init: RequestInit = {}) => {
      calls.push({ path, init });
      if (path.endsWith("/history?limit=50")) return { deliveries: [] } as T;
      if ((init.method ?? "GET") === "DELETE") return { deleted: true } as T;
      return { id: "t1", schedules: [], total: 0 } as T;
    },
  } as unknown as ApiClient;
  await listSchedules(client, "s 1");
  await createSchedule(client, "s 1", { title: "Check", prompt: "Check it", timing: { kind: "every", seconds: 300 } });
  await updateSchedule(client, "s 1", "t1", { action: "pause", expectedUpdatedAt: "u1" });
  await deleteSchedule(client, "s 1", "t1", "u1");
  await listScheduleHistory(client, "s 1", "t1");
  assert.deepEqual(calls.map((call) => `${call.init.method ?? "GET"} ${call.path}`), [
    "GET /api/sessions/s%201/schedules",
    "POST /api/sessions/s%201/schedules",
    "PATCH /api/sessions/s%201/schedules/t1",
    "DELETE /api/sessions/s%201/schedules/t1?expectedUpdatedAt=u1",
    "GET /api/sessions/s%201/schedules/t1/history?limit=50",
  ]);
  assert.match(String(calls[1]!.init.body), /"kind":"every"/u);
  assert.match(String(calls[2]!.init.body), /"action":"pause"/u);
});

test("the automation page renders its empty state and the rail has no automation entry", () => {
  const page = renderToStaticMarkup(<AutomationPage client={{} as ApiClient} onClose={() => {}} />);
  assert.ok(page.includes(TEXT.automation.title));
  assert.ok(page.includes(TEXT.automation.noSession));
  const rail = renderToStaticMarkup(<Rail onOpenSettings={() => {}} onSelectTask={() => {}} settingsOpen={false} />);
  assert.equal(rail.includes(TEXT.automation.rail), false, "DSH entry is the conversation card, not the rail");
});

test("the automation surface stylesheet is loaded", () => {
  const css = readFileSync(new URL("../src/styles/automation.css", import.meta.url), "utf8");
  const index = readFileSync(new URL("../src/styles/index.css", import.meta.url), "utf8");
  assert.ok(index.includes('@import "./automation.css";'));
  assert.match(css, /\.automation-panel\s*\{[\s\S]*?position:\s*relative;/u);
  assert.match(css, /\.automation-timing-card\s*\{/u);
  assert.match(css, /\.automation-segment\s*\{/u);
});

test("session header controls stay on one line at panel width", () => {
  const design = readFileSync(new URL("../src/styles/design.css", import.meta.url), "utf8");
  const trajectory = readFileSync(new URL("../src/styles/trajectory.css", import.meta.url), "utf8");
  assert.match(design, /\.task-head-meta\s*\{[\s\S]*?white-space:\s*nowrap;/u);
  assert.match(design, /\.task-head-actions\s*\{[\s\S]*?flex:\s*0 0 auto;/u);
  assert.match(trajectory, /\.view-toggle\s*\{[\s\S]*?white-space:\s*nowrap;/u);
  assert.match(trajectory, /\.view-toggle button\s*\{[\s\S]*?white-space:\s*nowrap;/u);
});

test("the list opens the editor, returns to the list, and exposes the task tabs", async () => {
  const { client } = fakeClient({ deliveries: [{ id: "d1", scheduleId: "task-1", dueAt: "2026-01-01T00:30:00.000Z", deliveredAt: "2026-01-01T00:30:01.000Z", state: "delivered", target: "this_session" }] });
  let closed = 0;
  const opened: string[] = [];
  let view!: ReactTestRenderer;
  await act(async () => { view = create(<AutomationPage client={client} onClose={() => { closed += 1; }} onOpenSession={(id) => { opened.push(id); }} sessionId="s1" sessionTitle="验收会话" />); await flush(); });
  try {
    assert.ok(nodeText(view.root).includes("每天 8:30 检查最新文献并推送"));
    await click(view, button(view, TEXT.automation.actions.edit));
    assert.ok(nodeText(view.root).includes(TEXT.automation.fields.title));
    assert.ok(nodeText(view.root).includes(TEXT.automation.fields.prompt));
    assert.ok(nodeText(view.root).includes(TEXT.automation.fields.runTime));
    // Info note, history tab, more menu and linked-session action.
    await click(view, button(view, TEXT.automation.subtitle));
    assert.ok(nodeText(view.root).includes(TEXT.automation.subtitle));
    await click(view, view.root.findAll((node) => node.type === "button" && node.props.role === "tab")[1]!);
    assert.ok(nodeText(view.root).includes(TEXT.automation.history.title));
    assert.ok(nodeText(view.root).includes(TEXT.automation.deliveryState.delivered));
    await click(view, view.root.findAll((node) => node.type === "button" && node.props.role === "tab")[0]!);
    const linked = view.root.findAll((node) => node.type === "button").find((node) => nodeText(node).includes("验收会话"));
    assert.ok(linked, "linked-session button missing");
    assert.equal(closed, 0);
    await click(view, linked);
    assert.deepEqual(opened, ["s1"], "the linked-session button opens its session");
    assert.equal(closed, 0, "opening a linked session is not the generic close action");
    await click(view, button(view, TEXT.automation.actions.close));
    assert.equal(closed, 1, "closing the detail tab closes the panel");
  } finally {
    await act(async () => { view.unmount(); });
  }
});

test("creating a task walks every repeat choice, stepper, target and timezone control", async () => {
  const { client, calls, tasks } = fakeClient({ tasks: [] });
  let view!: ReactTestRenderer;
  await act(async () => { view = create(<AutomationPage client={client} onClose={() => {}} sessionId="s1" sessionTitle="验收会话" />); await flush(); });
  try {
    await click(view, button(view, TEXT.automation.newTask));
    assert.equal(button(view, TEXT.automation.actions.create).props.disabled, true, "empty task cannot save");
    await change(view, fieldInput(view, TEXT.automation.fields.titlePlaceholder), "每 5 分钟检查部署");
    await change(view, view.root.findAll((node) => node.type === "textarea")[0]!, "检查部署状态并汇报");
    assert.equal(button(view, TEXT.automation.actions.create).props.disabled, false);
    // Target selector switches between related and independent targets.
    await change(view, input(view, TEXT.automation.fields.target), "new_once");
    await change(view, input(view, TEXT.automation.fields.target), "this_session");
    // Every repeat option is offered; switching renders its controls.
    const repeat = input(view, TEXT.automation.fields.repeat);
    assert.deepEqual(repeat.findAll((node) => node.type === "option").map((node) => node.props.value), ["everyMinutes", "everyHours", "everyDays", "daily", "weekly", "cron"]);
    await change(view, repeat, "everyHours");
    await change(view, input(view, "automation-repeat-interval"), "2");
    await click(view, button(view, TEXT.automation.actions.increase));
    await click(view, button(view, TEXT.automation.actions.decrease));
    await change(view, input(view, TEXT.automation.fields.timezone), "Asia/Shanghai");
    await change(view, input(view, TEXT.automation.fields.repeat), "daily");
    await change(view, input(view, TEXT.automation.fields.time), "08:30");
    await change(view, input(view, TEXT.automation.fields.repeat), "weekly");
    await change(view, input(view, TEXT.automation.fields.weekday), "1");
    await change(view, input(view, TEXT.automation.fields.time), "09:00");
    await change(view, input(view, TEXT.automation.fields.repeat), "cron");
    await change(view, view.root.findAll((node) => node.type === "input").find((node) => node.props.placeholder === TEXT.automation.fields.cronPlaceholder)!, "0 8 * * *");
    await click(view, button(view, TEXT.automation.actions.create));
    const post = calls.find((call) => call.method === "POST");
    assert.ok(post);
    assert.equal(post.body?.title, "每 5 分钟检查部署");
    assert.deepEqual(post.body?.target, "this_session");
    assert.deepEqual(post.body?.timing, { kind: "cron", expression: "0 8 * * *", timezone: "Asia/Shanghai" });
    assert.ok(tasks().length === 1);
    assert.ok(nodeText(view.root).includes("每 5 分钟检查部署"));
  } finally {
    await act(async () => { view.unmount(); });
  }
});

test("editing validates fields, saves changed values and handles pause, resume, delete and failure", async () => {
  const { client, calls } = fakeClient({ tasks: [sampleTask()] });
  let view!: ReactTestRenderer;
  await act(async () => { view = create(<AutomationPage client={client} onClose={() => {}} sessionId="s1" sessionTitle="验收会话" />); await flush(); });
  try {
    await click(view, button(view, TEXT.automation.actions.edit));
    const save = button(view, TEXT.automation.actions.save);
    assert.equal(save.props.disabled, true, "unchanged task disables save");
    await change(view, fieldInput(view, TEXT.automation.fields.titlePlaceholder), "");
    await click(view, button(view, TEXT.automation.actions.save));
    assert.ok(nodeText(view.root).includes(TEXT.automation.errors.titleRequired));
    await change(view, fieldInput(view, TEXT.automation.fields.titlePlaceholder), "改名后的任务");
    await change(view, input(view, TEXT.automation.fields.repeat), "interval");
    await change(view, input(view, "automation-repeat-interval"), "0");
    await click(view, button(view, TEXT.automation.actions.save));
    assert.ok(nodeText(view.root).includes(TEXT.automation.errors.intervalRequired));
    await change(view, input(view, "automation-repeat-interval"), "5");
    await click(view, button(view, TEXT.automation.actions.save));
    const patch = calls.find((call) => call.method === "PATCH");
    assert.ok(patch);
    assert.equal(patch.body?.title, "改名后的任务");
    assert.equal(patch.body?.action, "update");
    assert.equal((patch.body?.timing as { kind: string }).kind, "every");
    // Saving keeps the detail open with the saved task.
    assert.ok(nodeText(view.root).includes("改名后的任务"));
    // More menu -> pause -> resume.
    await click(view, button(view, TEXT.automation.actions.more));
    await click(view, view.root.findAll((node) => node.type === "button" && node.props.role === "menuitem").find((node) => nodeText(node).trim() === TEXT.automation.actions.pause)!);
    assert.ok(calls.some((call) => call.method === "PATCH" && call.body?.action === "pause"));
    await click(view, button(view, TEXT.automation.actions.more));
    await click(view, view.root.findAll((node) => node.type === "button" && node.props.role === "menuitem").find((node) => nodeText(node).trim() === TEXT.automation.actions.resume)!);
    assert.ok(calls.some((call) => call.method === "PATCH" && call.body?.action === "resume"));
    // More menu -> delete -> visible two-press confirmation while the menu stays open.
    await click(view, button(view, TEXT.automation.actions.more));
    const menuDelete = () => view.root.findAll((node) => node.type === "button" && node.props.role === "menuitem" && nodeText(node).includes("删除"))[0]!;
    await click(view, menuDelete());
    assert.equal(calls.filter((call) => call.method === "DELETE").length, 0, "the first delete press only arms");
    assert.ok(nodeText(menuDelete()).includes("再按一次删除"), "the menu shows the armed delete confirmation");
    await click(view, menuDelete());
    assert.equal(calls.filter((call) => call.method === "DELETE").length, 1);
  } finally {
    await act(async () => { view.unmount(); });
  }
});

test("refreshing the editor reloads the run history tab as well as the task list", async () => {
  const { client, calls } = fakeClient({ tasks: [sampleTask()], deliveries: [] });
  let view!: ReactTestRenderer;
  await act(async () => { view = create(<AutomationPage client={client} initialTask={sampleTask()} onClose={() => {}} sessionId="s1" sessionTitle="验收会话" />); await flush(); });
  try {
    await click(view, view.root.findAll((node) => node.type === "button" && node.props.role === "tab")[1]!);
    await flush();
    const historyCalls = () => calls.filter((call) => call.method === "GET" && call.path.includes("/history")).length;
    assert.equal(historyCalls(), 1);
    await click(view, button(view, TEXT.automation.refresh));
    await flush();
    assert.equal(historyCalls(), 2, "refresh on the history tab must reload deliveries");
    assert.ok(calls.some((call) => call.method === "GET" && call.path.endsWith("/schedules")), "refresh still reloads the task list");
  } finally {
    await act(async () => { view.unmount(); });
  }
});

test("load and save failures stay visible and the form is preserved", async () => {
  const failedLoad = fakeClient({ failLoad: true });
  let view!: ReactTestRenderer;
  await act(async () => { view = create(<AutomationPage client={failedLoad.client} onClose={() => {}} sessionId="s1" sessionTitle="验收会话" />); await flush(); await flush(); });
  assert.ok(nodeText(view.root).includes("load failed"));
  await act(async () => { view.unmount(); });

  const failedSave = fakeClient({ tasks: [], failSave: true });
  await act(async () => { view = create(<AutomationPage client={failedSave.client} onClose={() => {}} sessionId="s1" sessionTitle="验收会话" />); await flush(); });
  await click(view, button(view, TEXT.automation.newTask));
  await change(view, fieldInput(view, TEXT.automation.fields.titlePlaceholder), "保留的任务");
  await change(view, view.root.findAll((node) => node.type === "textarea")[0]!, "保留的内容");
  await click(view, button(view, TEXT.automation.actions.create));
  assert.ok(nodeText(view.root).includes("save failed"));
  assert.ok(fieldInput(view, TEXT.automation.fields.titlePlaceholder).props.value === "保留的任务");
  await act(async () => { view.unmount(); });
});

export type _ScheduleTask = ScheduleTask;
export type _ScheduleDelivery = ScheduleDelivery;

test("opening a task directly starts in the detail editor, not the list", async () => {
  const { client } = fakeClient({ tasks: [sampleTask()] });
  let view!: ReactTestRenderer;
  await act(async () => { view = create(<AutomationPage client={client} initialTask={sampleTask()} onClose={() => {}} sessionId="s1" sessionTitle="验收会话" />); await flush(); });
  try {
    assert.equal(view.root.findAll((node) => node.props?.className === "automation-card").length, 0, "no list is shown before the detail");
    assert.ok(nodeText(view.root).includes(TEXT.automation.fields.title));
    assert.ok(nodeText(view.root).includes("每天 8:30 检查最新文献并推送"));
  } finally {
    await act(async () => { view.unmount(); });
  }
});

test("a created-task card opens the task and keeps a deleted marker after it disappears", async () => {
  const storage = new Map<string, string>();
  Object.defineProperty(globalThis, "localStorage", { configurable: true, value: {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => { storage.set(key, value); },
    removeItem: (key: string) => { storage.delete(key); },
  } });
  const { client } = fakeClient({ tasks: [sampleTask()] });
  const opened: ScheduleTask[] = [];
  let view!: ReactTestRenderer;
  await act(async () => { view = create(<ScheduleTaskCards client={client} onOpen={(task) => opened.push(task)} sessionId="s1" />); await flush(); });
  try {
    const card = view.root.findAll((node) => node.type === "button").find((node) => node.props["aria-label"] === TEXT.automation.card.openLabel("每天 8:30 检查最新文献并推送"));
    assert.ok(card, "the created-task card is missing");
    assert.ok(nodeText(view.root).includes(TEXT.automation.card.open));
    await click(view, card);
    assert.deepEqual(opened.map((task) => task.id), ["task-1"]);
  } finally {
    await act(async () => { view.unmount(); });
  }
  // If the schedule has gone when the card reloads, the cached card marks itself deleted and is not a button.
  const gone = fakeClient({ tasks: [] });
  await act(async () => { view = create(<ScheduleTaskCards client={gone.client} onOpen={() => {}} sessionId="s1" />); await flush(); });
  try {
    assert.ok(nodeText(view.root).includes(TEXT.automation.card.deleted));
    assert.equal(view.root.findAll((node) => node.type === "button").length, 0);
  } finally {
    await act(async () => { view.unmount(); });
    delete (globalThis as { localStorage?: unknown }).localStorage;
  }
});

test("opening a new task tab keeps the original task tab", async () => {
  const { client } = fakeClient({ tasks: [sampleTask()] });
  let view!: ReactTestRenderer;
  await act(async () => { view = create(<AutomationPage client={client} initialTask={sampleTask()} onClose={() => {}} sessionId="s1" sessionTitle="验收会话" />); await flush(); });
  try {
    await click(view, button(view, TEXT.automation.newTask));
    const tabs = view.root.findAll((node) => typeof node.props.className === "string" && node.props.className.includes("automation-window-tab"));
    assert.equal(tabs.length, 2, "the existing task tab stays beside the new one");
    const originalTab = tabs.find((tab) => nodeText(tab).includes("每天 8:30 检查最新文献并推送"));
    assert.ok(originalTab, "the original task tab is gone");
    const label = originalTab.findAll((node) => node.type === "button" && String(node.props.className ?? "").includes("automation-tab-label"))[0];
    await click(view, label!);
    assert.ok(nodeText(view.root).includes("2026") || nodeText(view.root).includes(TEXT.automation.fields.title));
    assert.equal(fieldInput(view, TEXT.automation.fields.titlePlaceholder).props.value, "每天 8:30 检查最新文献并推送");
  } finally {
    await act(async () => { view.unmount(); });
  }
});

test("editing only the title preserves an after or bounded RRULE timing", async () => {
  for (const timing of [
    { kind: "after" as const, expression: "300" },
    { kind: "rrule" as const, expression: "DTSTART:20260101T090000Z\nRRULE:FREQ=DAILY;COUNT=1" },
  ]) {
    const task = sampleTask({ id: `task-${timing.kind}`, timing, title: "一次性任务" });
    const { client, calls } = fakeClient({ tasks: [task] });
    let view!: ReactTestRenderer;
    await act(async () => { view = create(<AutomationPage client={client} initialTask={task} onClose={() => {}} sessionId="s1" sessionTitle="验收会话" />); await flush(); });
    try {
      await change(view, fieldInput(view, TEXT.automation.fields.titlePlaceholder), "只改标题");
      await click(view, button(view, TEXT.automation.actions.save));
      const patch = calls.find((call) => call.method === "PATCH");
      assert.ok(patch);
      assert.equal(patch.body?.title, "只改标题");
      assert.equal(patch.body?.timing, undefined, `${timing.kind} timing must not be rewritten`);
    } finally {
      await act(async () => { view.unmount(); });
    }
  }
});

test("a cached created-task card stays openable before the schedule read resolves", async () => {
  const storage = new Map<string, string>();
  Object.defineProperty(globalThis, "localStorage", { configurable: true, value: {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => { storage.set(key, value); },
    removeItem: (key: string) => { storage.delete(key); },
  } });
  const task = sampleTask();
  storage.set("schedule-create-cards:s1", JSON.stringify([{
    id: task.id, title: task.title, timing: task.timing, createdAt: task.createdAt,
    deleted: false, anchorMessageId: "m2", task,
  }]));
  const client = { request: () => new Promise(() => {}) } as unknown as ApiClient;
  let view!: ReactTestRenderer;
  await act(async () => { view = create(<ScheduleTaskCards client={client} onOpen={() => {}} sessionId="s1" />); await flush(); });
  try {
    assert.equal(nodeText(view.root).includes(TEXT.automation.card.deleted), false);
    assert.ok(view.root.findAll((node) => node.type === "button").length > 0, "the cached card is openable");
  } finally {
    await act(async () => { view.unmount(); });
    delete (globalThis as { localStorage?: unknown }).localStorage;
  }
});

test("discarding a new tab closes only that tab", async () => {
  const { client } = fakeClient({ tasks: [sampleTask()] });
  let closed = 0;
  let view!: ReactTestRenderer;
  await act(async () => { view = create(<AutomationPage client={client} initialTask={sampleTask()} onClose={() => { closed += 1; }} sessionId="s1" sessionTitle="验收会话" />); await flush(); });
  try {
    await click(view, button(view, TEXT.automation.newTask));
    assert.equal(view.root.findAll((node) => typeof node.props.className === "string" && node.props.className.includes("automation-window-tab")).length, 2);
    await click(view, button(view, TEXT.automation.actions.cancel));
    assert.equal(closed, 0, "the detail panel stays open");
    const tabs = view.root.findAll((node) => typeof node.props.className === "string" && node.props.className.includes("automation-window-tab"));
    assert.equal(tabs.length, 1);
    assert.ok(nodeText(tabs[0]!).includes("每天 8:30 检查最新文献并推送"));
  } finally {
    await act(async () => { view.unmount(); });
  }
});

test("changing only the timezone of an after task does not rewrite its timing", async () => {
  const task = sampleTask({ id: "after-task", timing: { kind: "after", expression: "300" }, title: "一次性提醒" });
  const { client, calls } = fakeClient({ tasks: [task] });
  let view!: ReactTestRenderer;
  await act(async () => { view = create(<AutomationPage client={client} initialTask={task} onClose={() => {}} sessionId="s1" sessionTitle="验收会话" />); await flush(); });
  try {
    await change(view, input(view, TEXT.automation.fields.timezone), "Asia/Tokyo");
    await click(view, button(view, TEXT.automation.actions.save));
    const patch = calls.find((call) => call.method === "PATCH");
    assert.ok(patch);
    assert.equal(patch.body?.timing, undefined, "timezone is not a timing field for interval/after");
  } finally {
    await act(async () => { view.unmount(); });
  }
});

test("an active turn keeps the created-task anchor unresolved until its assistant reply exists", () => {
  const createdAt = "2026-01-01T00:01:00.000Z";
  const user = { id: "u1", role: "user", createdAt: "2026-01-01T00:00:00.000Z" };
  const assistant = { id: "a1", role: "assistant", createdAt: "2026-01-01T00:02:00.000Z" };
  assert.equal(scheduleAnchorFor([user], createdAt, false), undefined);
  assert.equal(scheduleAnchorFor([user, assistant], createdAt, false), "a1");
  assert.equal(scheduleAnchorFor([user], "2026-01-01T00:03:00.000Z", false), undefined);
  assert.equal(scheduleAnchorFor([user], "2026-01-01T00:03:00.000Z", true), "u1");
});

test("H2 deleting a background task from the list closes its tab without disturbing the active task", async () => {
  const taskA = sampleTask({ id: "task-a", title: "任务A", prompt: "提示A" });
  const taskB = sampleTask({ id: "task-b", title: "任务B", prompt: "提示B" });
  const { client, tasks } = fakeClient({ tasks: [taskA, taskB] });
  let closed = 0;
  let view!: ReactTestRenderer;
  await act(async () => { view = create(<AutomationPage client={client} onClose={() => { closed += 1; }} sessionId="s1" sessionTitle="验收会话" />); await flush(); });
  try {
    // Open A and B as tabs, then return to the list where both cards are visible.
    await click(view, buttonIn(cardFor(view, "任务A"), TEXT.automation.actions.edit));
    await click(view, button(view, TEXT.automation.actions.backToList));
    await click(view, buttonIn(cardFor(view, "任务B"), TEXT.automation.actions.edit));
    assert.equal(windowTabs(view).length, 2, "both tasks are open as tabs");
    assert.equal(fieldInput(view, TEXT.automation.fields.titlePlaceholder).props.value, "任务B");
    await click(view, button(view, TEXT.automation.actions.backToList));

    // B is a background tab now: deleting its card must remove B's tab too.
    const deleteB = () => buttonIn(cardFor(view, "任务B"), TEXT.automation.actions.delete);
    await click(view, deleteB());
    await click(view, buttonIn(cardFor(view, "任务B"), TEXT.automation.actions.deleteConfirm("任务B")));
    assert.deepEqual(tasks().map((task) => task.id), ["task-a"]);
    assert.equal(closed, 0, "deleting a background task keeps the panel open");
    assert.ok(nodeText(view.root).includes("任务A"), "the list still shows the remaining task");

    await click(view, buttonIn(cardFor(view, "任务A"), TEXT.automation.actions.edit));
    const remainingTabs = windowTabs(view);
    assert.equal(remainingTabs.length, 1, "the deleted task's tab must be gone");
    assert.ok(nodeText(remainingTabs[0]!).includes("任务A"));
    assert.equal(fieldInput(view, TEXT.automation.fields.titlePlaceholder).props.value, "任务A");
    assert.equal(nodeText(view.root).includes("任务B"), false, "no stale form or label for the deleted task remains");
  } finally {
    await act(async () => { view.unmount(); });
  }
});

test("H2 deleting the current task closes its tab and selects the neighbour, then closes the panel", async () => {
  const taskA = sampleTask({ id: "task-a", title: "任务A", prompt: "提示A" });
  const taskB = sampleTask({ id: "task-b", title: "任务B", prompt: "提示B" });
  const { client, tasks } = fakeClient({ tasks: [taskA, taskB] });
  let closed = 0;
  let view!: ReactTestRenderer;
  await act(async () => { view = create(<AutomationPage client={client} initialTask={taskA} onClose={() => { closed += 1; }} sessionId="s1" sessionTitle="验收会话" />); await flush(); });
  try {
    await click(view, button(view, TEXT.automation.actions.backToList));
    await click(view, buttonIn(cardFor(view, "任务B"), TEXT.automation.actions.edit));
    assert.equal(windowTabs(view).length, 2);

    // Delete the active tab B: it closes and A becomes the active tab.
    await deleteActiveViaMenu(view, "再按一次删除");
    assert.deepEqual(tasks().map((task) => task.id), ["task-a"]);
    assert.equal(closed, 0, "the panel stays open while a neighbouring tab remains");
    assert.equal(windowTabs(view).length, 1);
    assert.equal(fieldInput(view, TEXT.automation.fields.titlePlaceholder).props.value, "任务A");

    // Delete the last tab A: the panel closes.
    await deleteActiveViaMenu(view, "再按一次删除");
    assert.deepEqual(tasks(), []);
    assert.equal(closed, 1, "closing the last tab closes the panel");
    assert.equal(windowTabs(view).length, 0);
  } finally {
    await act(async () => { view.unmount(); });
  }
});

test("H2 a background tab whose task disappeared after refresh is removed, never edited as stale data", async () => {
  const taskA = sampleTask({ id: "task-a", title: "任务A", prompt: "提示A" });
  const taskB = sampleTask({ id: "task-b", title: "任务B", prompt: "提示B" });
  const { client, serverDelete } = fakeClient({ tasks: [taskA, taskB] });
  let closed = 0;
  let view!: ReactTestRenderer;
  await act(async () => { view = create(<AutomationPage client={client} initialTask={taskA} onClose={() => { closed += 1; }} sessionId="s1" sessionTitle="验收会话" />); await flush(); });
  try {
    await click(view, button(view, TEXT.automation.actions.backToList));
    await click(view, buttonIn(cardFor(view, "任务B"), TEXT.automation.actions.edit));
    await selectTab(view, "任务A");
    assert.equal(fieldInput(view, TEXT.automation.fields.titlePlaceholder).props.value, "任务A");

    // Another window deletes B; refreshing this panel closes B's stale tab.
    serverDelete("task-b");
    await click(view, button(view, TEXT.automation.refresh));
    const tabs = windowTabs(view);
    assert.equal(tabs.length, 1, "the background tab of the deleted task is closed");
    assert.ok(nodeText(tabs[0]!).includes("任务A"));
    assert.equal(fieldInput(view, TEXT.automation.fields.titlePlaceholder).props.value, "任务A");
    assert.equal(closed, 0);
  } finally {
    await act(async () => { view.unmount(); });
  }
});

test("H3 a save conflict keeps the user's input and succeeds after refresh", async () => {
  const task = sampleTask({ id: "task-1", title: "原任务", updatedAt: "2026-01-01T00:00:00.000Z" });
  const { client, calls, tasks, serverUpdate } = fakeClient({ tasks: [task] });
  let view!: ReactTestRenderer;
  await act(async () => { view = create(<AutomationPage client={client} initialTask={task} onClose={() => {}} sessionId="s1" sessionTitle="验收会话" />); await flush(); });
  try {
    await change(view, fieldInput(view, TEXT.automation.fields.titlePlaceholder), "我的修改");
    serverUpdate("task-1", { title: "另一窗口修改", updatedAt: "2026-01-03T00:00:00.000Z" });

    await click(view, button(view, TEXT.automation.actions.save));
    assert.ok(alertText(view).includes(CONFLICT_MESSAGE), "the server conflict message is visible");
    assert.equal(fieldInput(view, TEXT.automation.fields.titlePlaceholder).props.value, "我的修改", "the input is preserved");
    assert.ok(nodeText(view.root).includes("我的修改"));
    assert.equal(windowTabs(view).length, 1, "the tab stays open");
    assert.equal(tasks()[0]!.title, "另一窗口修改", "the conflict does not silently overwrite the server");
    const patches = calls.filter((call) => call.method === "PATCH");
    assert.equal(patches.length, 1);
    assert.equal(patches[0]!.body?.expectedUpdatedAt, "2026-01-01T00:00:00.000Z");
    assert.equal(button(view, TEXT.automation.actions.save).props.disabled, false, "the user can retry after conflict");

    await click(view, button(view, TEXT.automation.refresh));
    assert.equal(alertText(view), "", "refresh clears the stale conflict message");
    assert.equal(fieldInput(view, TEXT.automation.fields.titlePlaceholder).props.value, "我的修改", "refresh keeps the user's input");

    await click(view, button(view, TEXT.automation.actions.save));
    const retried = calls.filter((call) => call.method === "PATCH");
    assert.equal(retried.length, 2, "retry after refresh sends the update");
    assert.equal(retried[1]!.body?.expectedUpdatedAt, "2026-01-03T00:00:00.000Z", "retry uses the refreshed revision");
    assert.equal(tasks()[0]!.title, "我的修改");
    assert.equal(alertText(view), "");
  } finally {
    await act(async () => { view.unmount(); });
  }
});

test("H3 pause, resume and delete conflicts keep the task open and succeed after refresh", async () => {
  const task = sampleTask({ id: "task-1", title: "冲突任务", prompt: "内容", state: "active", updatedAt: "2026-01-01T00:00:00.000Z" });
  const { client, calls, tasks, serverUpdate } = fakeClient({ tasks: [task] });
  let closed = 0;
  let view!: ReactTestRenderer;
  await act(async () => { view = create(<AutomationPage client={client} initialTask={task} onClose={() => { closed += 1; }} sessionId="s1" sessionTitle="验收会话" />); await flush(); });
  try {
    // Pause conflict from another writer: the task stays open and active locally.
    serverUpdate("task-1", { updatedAt: "2026-01-02T00:00:00.000Z" });
    await click(view, button(view, TEXT.automation.actions.more));
    await click(view, view.root.findAll((node) => node.type === "button" && node.props.role === "menuitem" && nodeText(node).trim() === TEXT.automation.actions.pause)[0]!);
    assert.ok(alertText(view).includes(CONFLICT_MESSAGE));
    assert.equal(tasks()[0]!.state, "active", "no silent pause");
    assert.equal(fieldInput(view, TEXT.automation.fields.titlePlaceholder).props.value, "冲突任务");
    assert.equal(windowTabs(view).length, 1);
    assert.equal(calls.filter((call) => call.method === "PATCH").at(-1)?.body?.expectedUpdatedAt, "2026-01-01T00:00:00.000Z");

    await click(view, button(view, TEXT.automation.refresh));
    assert.equal(alertText(view), "");
    await click(view, button(view, TEXT.automation.actions.more));
    await click(view, view.root.findAll((node) => node.type === "button" && node.props.role === "menuitem" && nodeText(node).trim() === TEXT.automation.actions.pause)[0]!);
    assert.equal(tasks()[0]!.state, "paused", "pause succeeds after refresh");
    assert.equal(alertText(view), "");

    // Resume conflict.
    serverUpdate("task-1", { updatedAt: "2026-01-04T00:00:00.000Z" });
    await click(view, button(view, TEXT.automation.actions.more));
    await click(view, view.root.findAll((node) => node.type === "button" && node.props.role === "menuitem" && nodeText(node).trim() === TEXT.automation.actions.resume)[0]!);
    assert.ok(alertText(view).includes(CONFLICT_MESSAGE));
    assert.equal(tasks()[0]!.state, "paused", "no silent resume");
    assert.equal(fieldInput(view, TEXT.automation.fields.titlePlaceholder).props.value, "冲突任务");

    await click(view, button(view, TEXT.automation.refresh));
    assert.equal(alertText(view), "");
    await click(view, button(view, TEXT.automation.actions.more));
    await click(view, view.root.findAll((node) => node.type === "button" && node.props.role === "menuitem" && nodeText(node).trim() === TEXT.automation.actions.resume)[0]!);
    assert.equal(tasks()[0]!.state, "active", "resume succeeds after refresh");
    assert.equal(alertText(view), "");

    // Delete conflict: the tab and task stay until the user refreshes and retries.
    serverUpdate("task-1", { updatedAt: "2026-01-06T00:00:00.000Z" });
    await click(view, button(view, TEXT.automation.actions.more));
    const menuDelete = () => view.root.findAll((node) => node.type === "button" && node.props.role === "menuitem" && nodeText(node).includes("删除"))[0]!;
    await click(view, menuDelete());
    await click(view, menuDelete());
    assert.ok(alertText(view).includes(CONFLICT_MESSAGE));
    assert.equal(tasks().length, 1, "the conflict does not delete the task");
    assert.equal(windowTabs(view).length, 1, "the tab remains open");
    assert.equal(closed, 0);
    assert.equal(fieldInput(view, TEXT.automation.fields.titlePlaceholder).props.value, "冲突任务");

    await click(view, button(view, TEXT.automation.refresh));
    assert.equal(alertText(view), "");
    await click(view, button(view, TEXT.automation.actions.more));
    await click(view, menuDelete());
    assert.equal(tasks().length, 1, "the first press only arms the delete");
    await click(view, menuDelete());
    assert.deepEqual(tasks(), []);
    assert.equal(closed, 1, "delete succeeds after refresh");
  } finally {
    await act(async () => { view.unmount(); });
  }
});


// M14 gap scan 2026-12-30: B5 creation-card storage boundaries and S3 anchor/cache lifecycle.
function sessionClient(tasksBySession: Record<string, ScheduleTask[]>) {
  const calls: string[] = [];
  const client = {
    request: async <T,>(path: string) => {
      calls.push(path);
      const match = /^\/api\/sessions\/([^/]+)\/schedules/.exec(path);
      const sessionId = match?.[1] ? decodeURIComponent(match[1]) : "";
      const tasks = tasksBySession[sessionId] ?? [];
      return { schedules: tasks, total: tasks.length } as T;
    },
  } as unknown as ApiClient;
  return { client, calls };
}

function CardsProbe({ api, sessionId, messages, options, onCards }: {
  api: ApiClient;
  sessionId: string;
  messages: Array<{ id: string; role: string; createdAt: string }>;
  options: { detailReady?: boolean; turnActive?: boolean };
  onCards: (cards: ScheduleCreateCardModel[]) => void;
}) {
  onCards(useScheduleCards(api, sessionId, messages, options));
  return null;
}

test("B5: stored creation cards tolerate non-array payloads, older entries and quota failures", async () => {
  const storage = new Map<string, string>();
  let quota = false;
  Object.defineProperty(globalThis, "localStorage", { configurable: true, value: {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => {
      if (quota) throw new Error("QuotaExceededError");
      storage.set(key, value);
    },
    removeItem: (key: string) => { storage.delete(key); },
  } });
  const task = sampleTask({ id: "server-task", title: "服务器任务" });
  try {
    for (const stored of [
      '{"not":"an array"}',
      '"string"',
      "123",
      "null",
      JSON.stringify([
        { id: "old-entry", title: "旧格式任务", timing: task.timing },
        { title: "缺少 id" },
        null,
      ]),
    ]) {
      storage.set("schedule-create-cards:s1", stored);
      const { client } = sessionClient({ s1: [task] });
      quota = true;
      let view!: ReactTestRenderer;
      await act(async () => { view = create(<ScheduleTaskCards client={client} onOpen={() => {}} sessionId="s1" />); await flush(); });
      try {
        assert.ok(nodeText(view.root).includes("服务器任务"), "the server task still renders despite a malformed cache");
      } finally {
        await act(async () => { view.unmount(); });
        quota = false;
      }
    }

    // Quota failures while writing after a successful read keep the card usable.
    storage.delete("schedule-create-cards:s1");
    const { client } = sessionClient({ s1: [task] });
    quota = true;
    const opened: ScheduleTask[] = [];
    let view!: ReactTestRenderer;
    await act(async () => { view = create(<ScheduleTaskCards client={client} onOpen={(value) => opened.push(value)} sessionId="s1" />); await flush(); });
    try {
      const card = view.root.findAll((node) => node.type === "button")
        .find((node) => node.props["aria-label"] === TEXT.automation.card.openLabel("服务器任务"));
      assert.ok(card, "a quota write failure did not prevent the card from rendering");
      await click(view, card);
      assert.deepEqual(opened.map((entry) => entry.id), ["server-task"]);
    } finally {
      await act(async () => { view.unmount(); });
      quota = false;
    }
  } finally {
    delete (globalThis as { localStorage?: unknown }).localStorage;
  }
});

test("S3: creation cards stay unresolved until the transcript settles and caches stay per Session", async () => {
  const storage = new Map<string, string>();
  Object.defineProperty(globalThis, "localStorage", { configurable: true, value: {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => { storage.set(key, value); },
    removeItem: (key: string) => { storage.delete(key); },
  } });
  const task = sampleTask({ id: "anchor-task", title: "锚点任务", createdAt: "2026-01-01T00:02:00.000Z" });
  const messages = [{ id: "assistant-1", role: "assistant", createdAt: "2026-01-01T00:01:00.000Z" }];
  const { client } = sessionClient({ s1: [task] });
  let cards: ScheduleCreateCardModel[] = [];
  let view!: ReactTestRenderer;
  try {
    await act(async () => {
      view = create(<CardsProbe api={client} messages={messages} onCards={(value) => { cards = value; }} options={{ detailReady: false, turnActive: false }} sessionId="s1" />);
      await flush();
    });
    assert.equal(cards.length, 1);
    assert.equal(cards[0]!.anchorMessageId, undefined, "an unsettled transcript leaves the anchor unresolved");
    assert.notEqual(cards[0]!.anchorResolved, true);

    await act(async () => {
      view.update(<CardsProbe api={client} messages={messages} onCards={(value) => { cards = value; }} options={{ detailReady: true, turnActive: false }} sessionId="s1" />);
      await flush();
    });
    assert.equal(cards[0]!.anchorMessageId, "assistant-1", "the settled fallback anchors to the last message");
    assert.equal(cards[0]!.anchorResolved, true);

    const s2Task = sampleTask({ id: "s2-task", title: "会话二任务", createdAt: "2026-01-01T00:03:00.000Z" });
    const page = sessionClient({ s1: [task], s2: [s2Task] });
    const s1Cache = storage.get("schedule-create-cards:s1");
    assert.ok(s1Cache?.includes("anchor-task"));
    cards = [];
    await act(async () => {
      view.update(<CardsProbe api={page.client} messages={messages} onCards={(value) => { cards = value; }} options={{ detailReady: true }} sessionId="s2" />);
      await flush();
    });
    assert.deepEqual(cards.map((card) => card.id), ["s2-task"], "switching Sessions shows only the new Session's cards");
    assert.ok(storage.get("schedule-create-cards:s1")?.includes("anchor-task"), "the previous Session cache is not overwritten");
    assert.ok(storage.get("schedule-create-cards:s2")?.includes("s2-task"));
    cards = [];
    await act(async () => {
      view.update(<CardsProbe api={page.client} messages={messages} onCards={(value) => { cards = value; }} options={{ detailReady: true }} sessionId="s1" />);
      await flush();
    });
    assert.deepEqual(cards.map((card) => card.id), ["anchor-task"]);
  } finally {
    await act(async () => { view?.unmount(); });
    delete (globalThis as { localStorage?: unknown }).localStorage;
  }
});
