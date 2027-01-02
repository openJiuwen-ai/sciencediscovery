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
