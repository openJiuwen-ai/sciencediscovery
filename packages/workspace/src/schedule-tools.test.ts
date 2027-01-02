// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0 (the "License");

import { createTest } from "../../../test/support/tagged/compat.mjs";
const { test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64"] });
import assert from "node:assert/strict";
import type { PythonExecutionResult } from "@sciencediscovery/schema";

import type { AgentTool } from "@sciencediscovery/tools";
import { buildWorkspaceSystemPrompt, workspaceRulesForTool } from "./prompt.js";
import { createWorkspaceTools, type WorkspaceToolOptions } from "./workspace.js";

const signal = new AbortController().signal;

function fixture() {
  const calls: Array<{ method: string; value: unknown }> = [];
  const schedules: NonNullable<WorkspaceToolOptions["schedules"]> = {
    create: async (input) => {
      calls.push({ method: "create", value: input });
      return { id: "sched-1", ...input, state: "active" };
    },
    list: (query) => {
      calls.push({ method: "list", value: query });
      return { schedules: [{ id: "sched-1" }], total: 1 };
    },
    view: (id) => {
      calls.push({ method: "view", value: id });
      return { schedule: { id }, deliveries: [] };
    },
    edit: async (input) => {
      calls.push({ method: "edit", value: input });
      return { id: input.id, edited: input.action };
    },
  };
  const tools = createWorkspaceTools(process.cwd(), {
    enabledConnectorIds: [],
    executePython: async () => ({}) as PythonExecutionResult,
    schedules,
  });
  const byName = new Map<string, AgentTool>(tools.map((tool) => [tool.name as string, tool]));
  return { calls, tools, byName };
}

test("schedule tools register only when the Host schedule service is available", () => {
  const withService = createWorkspaceTools(process.cwd(), {
    enabledConnectorIds: [],
    executePython: async () => ({}) as PythonExecutionResult,
  }).map((tool) => tool.name);
  assert.ok(!withService.some((name) => String(name).startsWith("schedule_")));

  const { byName } = fixture();
  const names = [...byName.keys()].filter((name) => name.startsWith("schedule_")).sort();
  assert.deepEqual(names, ["schedule_create", "schedule_edit", "schedule_list", "schedule_view"]);
  const createDescription = String(byName.get("schedule_create")!.description);
  assert.match(createDescription, /explicit user permission/);
  assert.match(createDescription, /normal model turn/);
  assert.match(createDescription, /completion notices already wake you/);
  assert.match(String(byName.get("schedule_edit")!.description), /pause or delete a running task without a new permission card/);
});

test("schedule_create forwards one explicit timing and rejects missing or ambiguous timing", async () => {
  const { calls, byName } = fixture();
  const create = byName.get("schedule_create")!;
  const result = await create.execute("call-1", {
    title: "Check PR", prompt: "Check merge status", target: "new_once", every_seconds: 120,
  }, signal) as { details: Record<string, unknown>; content: Array<{ text: string }> };
  assert.deepEqual(calls[0], {
    method: "create",
    value: { title: "Check PR", prompt: "Check merge status", target: "new_once", timing: { kind: "every", seconds: 120 } },
  });
  assert.equal(result.details.id, "sched-1");
  assert.match(result.content[0]!.text, /"sched-1"/);

  await create.execute("call-2", { title: "Cron", prompt: "Run", target: "this_session", cron: "0 9 * * *", timezone: "Asia/Shanghai" }, signal);
  assert.deepEqual(calls[1]!.value, {
    title: "Cron", prompt: "Run", target: "this_session", timing: { kind: "cron", expression: "0 9 * * *", timezone: "Asia/Shanghai" },
  });
  await create.execute("call-3", {
    title: "RRule", prompt: "Run", target: "new",
    rrule: "DTSTART;TZID=Asia/Shanghai:20260101T090000\nRRULE:FREQ=DAILY;COUNT=2",
  }, signal);
  assert.deepEqual(calls[2]!.value, {
    title: "RRule", prompt: "Run", target: "new",
    timing: { kind: "rrule", rrule: "DTSTART;TZID=Asia/Shanghai:20260101T090000\nRRULE:FREQ=DAILY;COUNT=2" },
  });

  await assert.rejects(create.execute("call-4", { title: "No timing", prompt: "Run", target: "this_session" }, signal), /exactly one explicit timing/);
  await assert.rejects(create.execute("call-5", { title: "Two timings", prompt: "Run", target: "this_session", every_seconds: 60, after_seconds: 60 }, signal), /exactly one explicit timing/);
  await assert.rejects(create.execute("call-6", { title: "Cron no tz", prompt: "Run", target: "this_session", cron: "0 9 * * *" }, signal), /cron requires an explicit timezone/);
  assert.equal(calls.length, 3, "rejected calls never reach the service");
});

test("schedule_list, schedule_view and schedule_edit map parameters and actions", async () => {
  const { calls, byName } = fixture();
  const list = byName.get("schedule_list")!;
  await list.execute("call-1", { active: false, limit: 10, offset: 2 }, signal);
  assert.deepEqual(calls[0], { method: "list", value: { active: false, limit: 10, offset: 2 } });
  await list.execute("call-2", {}, signal);
  assert.deepEqual(calls[1], { method: "list", value: {} });

  const view = byName.get("schedule_view")!;
  const viewed = await view.execute("call-3", { id: "sched-1" }, signal) as { details: { schedule: { id: string } } };
  assert.equal(viewed.details.schedule.id, "sched-1");
  assert.deepEqual(calls[2], { method: "view", value: "sched-1" });

  const edit = byName.get("schedule_edit")!;
  await edit.execute("call-4", { id: "sched-1", action: "pause", expectedUpdatedAt: "2026-01-01T00:00:00.000Z" }, signal);
  assert.deepEqual(calls[3], { method: "edit", value: { id: "sched-1", action: "pause", expectedUpdatedAt: "2026-01-01T00:00:00.000Z" } });
  await edit.execute("call-5", { id: "sched-1", action: "delete" }, signal);
  assert.deepEqual(calls[4], { method: "edit", value: { id: "sched-1", action: "delete" } });
  await edit.execute("call-6", { id: "sched-1", action: "resume" }, signal);
  assert.deepEqual(calls[5], { method: "edit", value: { id: "sched-1", action: "resume", active: true } });
  await edit.execute("call-7", {
    id: "sched-1", action: "update", title: "Renamed", prompt: "New prompt", target: "new",
    after_seconds: 300, active: false, expectedUpdatedAt: "2026-01-01T00:00:00.000Z",
  }, signal);
  assert.deepEqual(calls[6], {
    method: "edit",
    value: {
      id: "sched-1", action: "update", title: "Renamed", prompt: "New prompt", target: "new",
      timing: { kind: "after", seconds: 300 }, active: false, expectedUpdatedAt: "2026-01-01T00:00:00.000Z",
    },
  });
  await assert.rejects(edit.execute("call-8", { id: "sched-1", action: "update", every_seconds: 60, cron: "0 9 * * *", timezone: "UTC" }, signal), /exactly one explicit timing/);
});

test("schedule prompt guidance names permission, model turns and background completion limits", () => {
  const rules = workspaceRulesForTool("schedule_create");
  assert.ok(rules.some((rule) => /require explicit user permission before creation or modification/.test(rule)));
  assert.ok(rules.some((rule) => /each delivery starts a model turn/.test(rule)));
  assert.ok(rules.some((rule) => /Do not use them to wait for a background execution or task: completion notices already wake you/.test(rule)));
  const visible = buildWorkspaceSystemPrompt([], true, { visibleToolNames: new Set(["schedule_create"]) });
  assert.match(visible, /Host scheduled tasks \(schedule_create\/list\/view\/edit\)/);
  const hidden = buildWorkspaceSystemPrompt([], true, { visibleToolNames: new Set(["read_file"]) });
  assert.doesNotMatch(hidden, /Host scheduled tasks/);
});
