// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0 (the "License");
// you may not use this file except in compliance with the License.

import { createTest } from "../../../test/support/tagged/compat.mjs";
const { test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64"] });
import assert from "node:assert/strict";

import type { RunnerClient } from "@sciencediscovery/executor";
import type { SessionStore } from "./store.js";
import { manageRunnerEnvironment, runnerWorkspaceBindings, runnerTarget } from "./runner-management.js";

test("remote environment management forwards every operation without writing into the local catalog", async () => {
  const calls: Array<[string, unknown[]]> = [];
  const methods = ["getEnvironmentSetup", "setupScientificEnvironments", "listEnvironmentRevisions", "listEnvironments", "createEnvironment", "installEnvironment", "uninstallEnvironment", "deleteEnvironment"];
  const runner = Object.fromEntries(methods.map((name) => [name, async (...args: unknown[]) => { calls.push([name, args]); return name === "listEnvironments" ? [{ id: "env" }] : { id: "revision" }; }])) as unknown as RunnerClient;
  const store = { getEnvironmentSourceSettings: () => ({ condaSource: "upstream", pipSource: "upstream" }) } as SessionStore;
  for (const [path, method] of [["environment-setup", "GET"], ["environment-setup", "POST"], ["environment-revisions", "GET"], ["environments", "GET"], ["environments", "POST"], ["environments/env/install", "POST"], ["environments/env/uninstall", "POST"], ["environments/env", "DELETE"]]) {
    await manageRunnerEnvironment(runner, store, path!, method!, { name: "analysis", language: "r", packages: ["numpy"], manager: "conda", workspaceRoot: "untrusted", runnerWorkspaceKey: "untrusted" });
  }
  assert.deepEqual(calls.map(([name]) => name), [...methods.slice(0, 6), "listEnvironments", "uninstallEnvironment", "listEnvironments", "deleteEnvironment"]);
  const install = calls.find(([name]) => name === "installEnvironment")![1][1] as Record<string, unknown>;
  assert.equal(install.workspaceRoot, undefined);
  assert.equal(install.runnerWorkspaceKey, undefined);
  await assert.rejects(manageRunnerEnvironment(runner, store, "environments/env/install", "POST", { packages: ["local.whl"] }), /Session workspace/);
  for (const body of [{}, { packages: ["numpy", 2] }, { packages: "numpy" }]) {
    await assert.rejects(manageRunnerEnvironment(runner, store, "environments/env/install", "POST", body), /packages must be an array of strings/);
    await assert.rejects(manageRunnerEnvironment(runner, store, "environments/env/uninstall", "POST", body), /packages must be an array of strings/);
  }
  await assert.rejects(manageRunnerEnvironment(runner, store, "environments", "PUT", {}), /Unsupported/);
});

test("workspace management includes other Projects, archived Sessions and previous use after deselection", async () => {
  const states: string[] = [];
  const store = {
    getRemoteHost: () => ({ workspaceNamespace: "target" }),
    listProjects: () => [{ id: "p1", name: "First", remoteRunnerHostIds: ["host"] }, { id: "p2", name: "Second", remoteRunnerHostIds: [] }],
    listSessions: (id: string, state: string) => { states.push(state); return id === "p1" ? [{ id: "s1", title: "Inherited" }] : [{ id: "s2", title: "Previous use", remoteRunnerHostIds: [] }, { id: "unused", title: "Unused" }]; },
    listRemoteWorkspaceSyncs: () => [],
    listExecutionRuns: async (id: string) => id === "s2" ? [{ runnerId: "host" }] : [],
  } as unknown as SessionStore;
  const items = await runnerWorkspaceBindings(store, "host");
  assert.deepEqual(items.map((item) => item.sessionId), ["s1", "s2"]);
  assert.equal(items[1]!.workspaceKey, "p2/s2/runners/target");
  assert.deepEqual(states, ["all", "all"]);
});

test("default Runner availability does not invent remote workspaces without explicit selection or prior use", async () => {
  const store = {
    getRemoteHost: () => ({ workspaceNamespace: "target" }),
    listProjects: () => [{ id: "p", name: "Default", remoteRunnerHostIds: [] }],
    listSessions: () => [
      { id: "unused", title: "Never used" },
      { id: "synced", title: "Synced before deselection", runnerIds: [] },
      { id: "executed", title: "Executed before deselection", runnerIds: [] },
      { id: "explicit", title: "Explicitly selected", runnerIds: ["host"] },
      { id: "legacy", title: "Legacy selection", remoteRunnerHostIds: ["host"] },
      { id: "other-host", title: "Used elsewhere" },
    ],
    listRemoteWorkspaceSyncs: (id: string) => id === "synced" ? [{ hostId: "host" }]
      : id === "other-host" ? [{ hostId: "elsewhere" }] : [],
    listExecutionRuns: async (id: string) => id === "executed" ? [{ runnerId: "host" }]
      : id === "other-host" ? [{ runnerId: "elsewhere" }] : [],
  } as unknown as SessionStore;
  const items = await runnerWorkspaceBindings(store, "host");
  assert.deepEqual(items.map(item => item.sessionId), ["synced", "executed", "explicit", "legacy"]);
  assert.equal(items.every(item => item.workspaceKey.startsWith("p/")), true);
});


for (const id of ["local", "host"]) {
  test(`${id} exposes the same connection and workspace contract`, async () => {
    const resources = { workspaceDisk: { path: "/runner/workspaces" } };
    const store = {
      dataDir: "/app/data", getRemoteHost: () => ({ id: "host", alias: "node", workspaceNamespace: "target" }),
      listProjects: () => [{ id: "p", name: "Project", runnerIds: [id], remoteRunnerHostIds: ["host"] }],
      listSessions: () => [{ id: "s", title: "Session" }], listRemoteWorkspaceSyncs: () => [],
      workspacePath: () => "/app/data/projects/p/s/workspace",
    } as unknown as SessionStore;
    const local = { health: async () => ({ runnerVersion: "v1" }), resources: async () => resources } as unknown as RunnerClient;
    const remote = { runnerStatusWithResources: async () => ({ state: "ready", resources }) } as unknown as Parameters<typeof runnerTarget>[2];
    const target = await runnerTarget(store, local, remote, id);
    assert.equal(target.id, id);
    assert.equal(target.runnerStatus?.state, "ready");
    assert.equal(target.runnerStatus?.resources?.npu, undefined, "absent hardware stays absent");
    const [binding] = await runnerWorkspaceBindings(store, id);
    assert.equal(binding?.runnerId, id);
    assert.equal(binding?.projectId, "p");
    assert.equal(binding?.workspaceKey, id === "local" ? "/app/data/projects/p/s/workspace" : "p/s/runners/target");
  });
}

test("built-in Runner reports connection and resource errors without claiming it is ready", async () => {
  const store = { dataDir: "/app/data" } as SessionStore;
  const local = { health: async () => { throw new Error("connection refused"); } } as unknown as RunnerClient;
  const target = await runnerTarget(store, local, {} as Parameters<typeof runnerTarget>[2], "local");
  assert.equal(target.runnerStatus?.state, "error");
  assert.match(target.runnerStatus?.error ?? "", /connection refused/);
  local.health = async () => ({ runnerVersion: "v1" }) as Awaited<ReturnType<RunnerClient["health"]>>;
  local.resources = async () => { throw new Error("resources unavailable"); };
  const reachable = await runnerTarget(store, local, {} as Parameters<typeof runnerTarget>[2], "local");
  assert.equal(reachable.runnerStatus?.state, "ready");
  assert.equal(reachable.runnerStatus?.resources, undefined);
  assert.match(reachable.runnerStatus?.resourcesError ?? "", /resources unavailable/);
});

test("the unified catalog retains machine reachability when its Runner is disconnected", async () => {
  const host = { id: "host", alias: "node" };
  const store = { getRemoteHost: () => host } as unknown as SessionStore;
  let probes = 0;
  const remote = {
    runnerStatusWithResources: async () => ({ state: "disconnected" }),
    reachability: async (target: unknown) => {
      assert.equal(target, host);
      probes++;
      return { state: "online", checkedAt: "2026-09-12T00:00:00.000Z" };
    },
  } as unknown as Parameters<typeof runnerTarget>[2];
  const target = await runnerTarget(store, {} as RunnerClient, remote, "host");
  assert.equal(target.reachability?.state, "online");
  assert.equal(target.runnerStatus?.state, "disconnected");
  remote.runnerStatusWithResources = async () => ({ hostId: "host", state: "ready" });
  const connected = await runnerTarget(store, {} as RunnerClient, remote, "host");
  assert.equal(connected.reachability, undefined);
  assert.equal(probes, 1, "a connected Runner already proves the machine is online");
});

test("a page render reads reachability without waiting for the machine", async () => {
  const host = { id: "host", alias: "node" };
  const store = { getRemoteHost: () => host } as unknown as SessionStore;
  const remote = {
    runnerStatusWithResources: async () => ({ state: "disconnected" }),
    reachabilityNow: (target: unknown) => {
      assert.equal(target, host);
      return { state: "checking", checkedAt: "2026-09-12T00:00:00.000Z" };
    },
  } as unknown as Parameters<typeof runnerTarget>[2];
  const target = await runnerTarget(store, {} as RunnerClient, remote, "host", { reachability: "now" });
  assert.equal(target.reachability?.state, "checking");
  assert.equal(target.runnerStatus?.state, "disconnected");
});

test("environment authorization forwards the boolean and rejects other bodies", async () => {
  const calls: unknown[][] = [];
  const runner = {
    setExternalEnvironmentAuthorization: async (...args: unknown[]) => { calls.push(args); return { id: "env" }; },
  } as unknown as RunnerClient;
  await manageRunnerEnvironment(runner, {} as SessionStore, "environments/env/authorization", "PUT", { authorized: true });
  assert.deepEqual(calls, [["env", true]]);
  await assert.rejects(
    manageRunnerEnvironment(runner, {} as SessionStore, "environments/env/authorization", "PUT", { authorized: "yes" }),
    /authorized must be a boolean/u,
  );
});
