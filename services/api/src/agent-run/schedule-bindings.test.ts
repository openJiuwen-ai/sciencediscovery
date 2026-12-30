// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0 (the "License");

import { createTest } from "../../../../test/support/tagged/compat.mjs";
const { test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64"] });
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";

import type { PermissionAuthorization, PermissionEpoch } from "@sciencediscovery/schema";
import type { AgentPermissionRuntime, PrivilegeRequest } from "@sciencediscovery/governance";
import type { RunnerClient } from "@sciencediscovery/executor";
import type { ProvenanceRecorder } from "@sciencediscovery/provenance";
import { ScheduleService } from "../schedule/service.js";
import type { SessionStore } from "../store.js";
import { createWorkspaceExecutionBindings } from "./workspace-bindings.js";

const BASE = Date.parse("2026-01-01T00:00:00Z");

function fixture(t: { after(fn: () => void): void }) {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  const schedules = new ScheduleService(db, { clock: () => BASE, newSessionId: () => "reserved-session" });
  const session = { id: "session", projectId: "project" };
  const store = {
    assertSessionWritable: () => session,
    getSession: (id: string) => id === "session" ? session : undefined,
    schedules,
  } as unknown as SessionStore;
  const permissionCalls: PrivilegeRequest[] = [];
  let allow = true;
  const permission: AgentPermissionRuntime = {
    getEpoch: () => ({ id: "epoch" }) as PermissionEpoch,
    requirePrivilege: async (request) => {
      permissionCalls.push(request);
      if (!allow) throw new Error(`Permission denied: ${request.summary}`);
      return { id: "authorization", action: request.action, resource: request.resource, source: "user_once" } as PermissionAuthorization;
    },
  };
  const bindings = createWorkspaceExecutionBindings({
    store, agentId: "main", sessionId: "session", executionId: "turn",
    workspaceRoot: "/workspace", permissionScopeLabel: "test",
    runnerClient: {} as RunnerClient, provenanceRecorder: {} as ProvenanceRecorder, permission,
  });
  return {
    schedules, permissionCalls, binding: bindings.schedules!,
    setAllow: (value: boolean) => { allow = value; },
  };
}

test("creating, updating and resuming scheduled tasks requires an explicit permission grant", async (t) => {
  const { schedules, permissionCalls, binding, setAllow } = fixture(t);
  setAllow(false);
  await assert.rejects(binding.create({
    title: "Check PR", prompt: "Check whether it merged", target: "this_session",
    timing: { kind: "every", seconds: 300 },
  }), /Permission denied: Create scheduled task "Check PR"/);
  assert.equal(permissionCalls.length, 1);
  assert.equal(permissionCalls[0]!.action, "host");
  assert.equal(permissionCalls[0]!.resource, "schedule:create:session");
  assert.match(permissionCalls[0]!.summary, /every 300s/);
  assert.equal(schedules.list({ sessionId: "session", agentId: "main" }).total, 0, "a refused card creates nothing");

  setAllow(true);
  const created = await binding.create({
    title: "Check PR", prompt: "Check whether it merged", target: "this_session",
    timing: { kind: "every", seconds: 300 },
  }) as { id: string; state: string; timing: { kind: string } };
  assert.equal(created.state, "active");
  assert.equal(created.timing.kind, "every");
  assert.equal(permissionCalls.length, 2);

  const updated = await binding.edit({ id: created.id, action: "update", title: "Renamed", prompt: "New prompt" }) as { title: string };
  assert.equal(updated.title, "Renamed");
  assert.equal(permissionCalls.length, 3);
  assert.equal(permissionCalls[2]!.action, "host");
  assert.equal(permissionCalls[2]!.resource, `schedule:update:session:${created.id}`);

  setAllow(false);
  await assert.rejects(binding.edit({ id: created.id, action: "update", title: "Blocked" }), /Permission denied/);
  assert.equal((await binding.view(created.id) as { schedule: { title: string } }).schedule.title, "Renamed");
  await assert.rejects(binding.edit({ id: created.id, action: "update", title: "Resumed", active: true }), /Permission denied/);
  setAllow(true);
  const resumed = await binding.edit({ id: created.id, action: "resume" }) as { state: string };
  assert.equal(resumed.state, "active");
  assert.equal(permissionCalls.at(-1)!.resource, `schedule:resume:session:${created.id}`);
});

test("the owning Agent may pause or delete a running task without a new prompt", async (t) => {
  const { permissionCalls, binding, schedules } = fixture(t);
  const created = await binding.create({
    title: "Watch release", prompt: "Check release status", target: "new_once",
    timing: { kind: "cron", expression: "0 9 * * *", timezone: "Asia/Shanghai" },
  }) as { id: string; targetSessionId: string };
  const afterCreate = permissionCalls.length;
  assert.equal(created.targetSessionId, "reserved-session");

  const paused = await binding.edit({ id: created.id, action: "pause" }) as { state: string };
  assert.equal(paused.state, "paused");
  assert.equal(permissionCalls.length, afterCreate, "pause does not prompt again");
  const updatedPause = await binding.edit({ id: created.id, action: "update", active: false }) as { state: string };
  assert.equal(updatedPause.state, "paused");
  assert.equal(permissionCalls.length, afterCreate, "active:false only is a pause, not a definition change");

  assert.equal(schedules.list({ sessionId: "session", agentId: "main" }, { active: true }).total, 0);
  const listed = binding.list({ active: false, limit: 5, offset: 0 }) as { total: number; schedules: Array<{ id: string }> };
  assert.equal(listed.total, 1);
  assert.equal(listed.schedules[0]!.id, created.id);

  const deleted = await binding.edit({ id: created.id, action: "delete" }) as { deleted: boolean };
  assert.equal(deleted.deleted, true);
  assert.equal(permissionCalls.length, afterCreate, "delete does not prompt again");
});

test("schedule binding errors carry the service code and foreign owners cannot manage a task", async (t) => {
  const { binding, schedules } = fixture(t);
  await assert.rejects(async () => binding.view("missing"), /SCHEDULE_NOT_FOUND:/);
  const created = await binding.create({
    title: "Owned task", prompt: "Check", target: "this_session", timing: { kind: "every", seconds: 60 },
  }) as { id: string };
  // A different agent in the same Session is not the creator.
  const foreign = createWorkspaceExecutionBindings({
    store: {
      assertSessionWritable: () => ({ id: "session", projectId: "project" }),
      getSession: () => ({ id: "session", projectId: "project" }),
      schedules,
    } as unknown as SessionStore,
    agentId: "subagent:child", sessionId: "session", executionId: "turn",
    workspaceRoot: "/workspace", permissionScopeLabel: "test",
    runnerClient: {} as RunnerClient, provenanceRecorder: {} as ProvenanceRecorder,
    permission: {
      getEpoch: () => ({ id: "epoch" }) as PermissionEpoch,
      requirePrivilege: async () => { throw new Error("should not ask"); },
    },
  }).schedules!;
  await assert.rejects(async () => foreign.edit({ id: created.id, action: "pause" }), /SCHEDULE_NOT_FOUND:/);
  assert.equal((await binding.view(created.id) as { schedule: { state: string } }).schedule.state, "active");
});


// M14 gap scan 2026-12-30: A2 sub-agent schedule ownership, visibility and quota.
test("A2: a sub-agent only sees and manages its own scheduled tasks with an independent quota", async (t) => {
  const { schedules, permissionCalls, binding } = fixture(t);
  const childCalls: string[] = [];
  const mainTask = await binding.create({
    title: "Main task", prompt: "Main owned", target: "this_session", timing: { kind: "every", seconds: 60 },
  }) as { id: string };
  const subagent = async (agentId: string) => createWorkspaceExecutionBindings({
    store: {
      assertSessionWritable: () => ({ id: "session", projectId: "project" }),
      getSession: () => ({ id: "session", projectId: "project" }),
      schedules,
    } as unknown as SessionStore,
    agentId, sessionId: "session", executionId: "turn",
    workspaceRoot: "/workspace", permissionScopeLabel: "test",
    runnerClient: {} as RunnerClient, provenanceRecorder: {} as ProvenanceRecorder,
    permission: {
      getEpoch: () => ({ id: "epoch" }) as PermissionEpoch,
      requirePrivilege: async (request) => {
        childCalls.push(`${agentId}:${request.resource}`);
        return { id: "auth", action: request.action, resource: request.resource, source: "user_once" } as PermissionAuthorization;
      },
    },
  }).schedules!;
  const child = await subagent("subagent:child-a");
  const sibling = await subagent("subagent:child-b");
  const callsBefore = permissionCalls.length;
  assert.deepEqual(child.list({}), { schedules: [], total: 0 }, "the child does not see the main Agent's plans");
  await assert.rejects(async () => child.view(mainTask.id), /SCHEDULE_NOT_FOUND:/);
  await assert.rejects(async () => child.edit({ id: mainTask.id, action: "pause" }), /SCHEDULE_NOT_FOUND:/);
  await assert.rejects(async () => child.edit({ id: mainTask.id, action: "delete" }), /SCHEDULE_NOT_FOUND:/);
  assert.equal(schedules.get({ sessionId: "session", agentId: "main" }, mainTask.id).state, "active");

  const childTask = await child.create({
    title: "Child task", prompt: "Child owned", target: "this_session", timing: { kind: "every", seconds: 120 },
  }) as { id: string };
  assert.notEqual(childTask.id, mainTask.id);
  assert.equal((child.list({}) as { total: number }).total, 1);
  assert.equal((binding.list({}) as { total: number }).total, 1, "the main tool list stays scoped to main");
  await assert.rejects(async () => binding.view(childTask.id), /SCHEDULE_NOT_FOUND:/);
  await assert.rejects(async () => sibling.edit({ id: childTask.id, action: "pause" }), /SCHEDULE_NOT_FOUND:/);
  assert.equal(permissionCalls.length, callsBefore, "main's permission ledger is not touched by a child creation");
  assert.equal(childCalls.length, 1, "the child creation prompted exactly once under the child owner");
  // The session-scoped panel view can list both owners, while each tool stays isolated.
  const sessionTasks = schedules.listSession("session");
  assert.equal(sessionTasks.total, 2);
  assert.deepEqual(sessionTasks.schedules.map((task) => task.id).sort(), [mainTask.id, childTask.id].sort());
  assert.deepEqual(sessionTasks.schedules.map((task) => task.agentId).sort(), ["main", "subagent:child-a"].sort());

  // Quota is counted per owner: filling the child quota leaves main unaffected.
  for (let index = 1; index < 10; index += 1) {
    await child.create({
      title: `Child ${index}`, prompt: "Child owned", target: "this_session", timing: { kind: "every", seconds: 600 },
    });
  }
  await assert.rejects(child.create({
    title: "Child overflow", prompt: "Child owned", target: "this_session", timing: { kind: "every", seconds: 60 },
  }), /SCHEDULE_QUOTA_EXCEEDED/);
  assert.equal((binding.list({}) as { total: number }).total, 1);
  const mainSecond = await binding.create({
    title: "Main second", prompt: "Main owned", target: "this_session", timing: { kind: "every", seconds: 60 },
  }) as { id: string };
  assert.notEqual(mainSecond.id, childTask.id);
  assert.equal((binding.list({}) as { total: number }).total, 2);
});
