// Copyright (C) 2026 Huawei Technologies Co., Ltd.
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import type { ExecutionCapability } from "@sciencediscovery/execution-router";
import type { Project, RunnerExecutionCapability, Session } from "@sciencediscovery/schema";
import { createTest } from "../../../test/support/tagged/compat.mjs";
import { apiFixture, ownedHttp } from "./http.fixture.js";

const { test } = createTest(import.meta.url, {
  tags: ["category:st", "swarm:required", "os:linux", "os:windows", "os:macos", "arch:amd64", "arch:arm64"],
});

const endpoint = "/api/execution-provider";

async function json<T>(response: Response, status = 200): Promise<T> {
  assert.equal(response.status, status, await response.clone().text());
  return await response.json() as T;
}

async function system(t: Parameters<typeof apiFixture>[0]) {
  const capability: RunnerExecutionCapability = {
    checkedAt: "2026-06-04T12:00:00.000Z", sandbox: "bubblewrap", sandboxUsable: true,
    dependencyAvailable: true, instanceId: "provider-lifecycle", ready: true, reason: "ready",
  };
  const scientificEnvs = { available: true, languages: ["python"], provisioner: "micromamba" };
  const state = { capabilityStatus: 200, healthStatus: 200, capabilityBody: capability as unknown, healthBody: undefined as unknown };
  const probes: { method: string | undefined; path: string | undefined; authorization: string | undefined }[] = [];
  let releaseProbe: (() => void) | undefined;
  let notifyProbe: (() => void) | undefined;
  let pending: Promise<void> | undefined;
  const runner = await ownedHttp(async (request, response) => {
    if (request.url === "/execution-capability" || request.url === "/health") {
      probes.push({ method: request.method, path: request.url, authorization: request.headers.authorization });
      const isCapability = request.url === "/execution-capability";
      if (isCapability && pending) {
        notifyProbe?.();
        await pending;
      }
      response.writeHead(isCapability ? state.capabilityStatus : state.healthStatus, { "content-type": "application/json" });
      response.end(JSON.stringify(isCapability ? state.capabilityBody : state.healthBody ?? { scientificEnvs }));
      return;
    }
    response.writeHead(404, { "content-type": "application/json" });
    response.end("{}");
  });
  t.after(async () => { releaseProbe?.(); await runner.close(); });
  const api = await apiFixture(t, { runnerUrl: runner.url });
  const view = async (refresh?: boolean) => (await json<{ capability: ExecutionCapability }>(
    refresh === undefined ? await api.request(endpoint) : await api.json(endpoint, { refresh }, "POST"),
  )).capability;
  const openSession = async (name: string, approvalMode: Session["approvalMode"], projectId?: string) => {
    const owner = projectId ?? (await json<Project>(await api.json("/api/projects", { name }, "POST"), 201)).id;
    return json<Session>(await api.json(`/api/projects/${owner}/sessions`, { title: name, approvalMode }, "POST"), 201);
  };
  const session = async (id: string) => json<Session>(await api.request(`/api/sessions/${id}`));
  const hold = () => {
    pending = new Promise<void>(resolve => { releaseProbe = resolve; });
    return new Promise<void>(resolve => { notifyProbe = resolve; });
  };
  const release = () => {
    releaseProbe?.();
    pending = undefined;
  };
  return { api, capability, scientificEnvs, state, probes, view, openSession, session, hold, release };
}

test("a cold capability read authenticates both upstream probes with the Runner credential", async t => {
  const f = await system(t);
  const result = await f.view();
  assert.equal(result.sandboxed, true);
  assert.deepEqual(result.scientificEnvs, { available: true, languages: ["python"], provisioner: "micromamba" });
  assert.deepEqual(f.probes, [
    { method: "GET", path: "/execution-capability", authorization: "Bearer owned-runner-token" },
    { method: "GET", path: "/health", authorization: "Bearer owned-runner-token" },
  ]);
});

test("ordinary reads and explicit false refresh preserve the same live capability cache", async t => {
  const f = await system(t);
  const first = await f.view();
  f.scientificEnvs.languages = ["r"];
  assert.deepEqual(await f.view(), first);
  assert.deepEqual(await f.view(false), first);
  assert.deepEqual(f.probes.map(call => call.path), ["/execution-capability", "/health"]);
});

test("concurrent cold readers share one paired probe while the first request is in flight", async t => {
  const f = await system(t);
  const entered = f.hold();
  const first = f.view();
  await entered;
  const second = f.view();
  f.release();
  const [a, b] = await Promise.all([first, second]);
  assert.deepEqual(a, b);
  assert.equal(f.probes.filter(call => call.path === "/execution-capability").length, 1);
  assert.equal(f.probes.filter(call => call.path === "/health").length, 1);
});

test("overlapping refresh and read requests return the refreshed health instead of the old capability view", async t => {
  const f = await system(t);
  await f.view();
  f.scientificEnvs.languages = ["r", "julia"];
  const entered = f.hold();
  const refresh = f.view(true);
  await entered;
  const read = f.view();
  const secondRefresh = f.view(true);
  try {
    const [early] = await Promise.race([
      Promise.all([read]).then(() => [true]),
      new Promise<[boolean]>(resolve => setTimeout(() => resolve([false]), 120)),
    ]);
    assert.equal(early, false, "a reader completed with the previous cache while refresh was held");
    assert.equal(f.probes.filter(call => call.path === "/execution-capability").length, 2);
  } finally {
    f.release();
  }
  const results = await Promise.all([refresh, read, secondRefresh]);
  for (const result of results) assert.deepEqual(result.scientificEnvs.languages, ["r", "julia"]);
  assert.equal(f.probes.filter(call => call.path === "/health").length, 2);
});

test("a capability outage leaves the separate live scientific environment view populated", async t => {
  const f = await system(t);
  f.state.capabilityStatus = 503;
  const result = await f.view();
  assert.equal(result.sandboxed, false);
  assert.deepEqual(result.scientificEnvs, { available: true, languages: ["python"], provisioner: "micromamba" });
  assert.deepEqual(f.probes.map(call => call.path), ["/execution-capability", "/health"]);
});

test("a health outage leaves verified sandbox capability visible and clears unavailable environment fields", async t => {
  const f = await system(t);
  f.state.healthStatus = 503;
  const result = await f.view();
  assert.equal(result.sandboxed, true);
  assert.deepEqual(result.scientificEnvs, { available: false, languages: [], provisioner: null });
});

test("a legacy Runner health payload without environment metadata keeps a stable empty environment view", async t => {
  const f = await system(t);
  f.state.healthBody = { service: "runner", platform: "win32" };
  assert.deepEqual((await f.view()).scientificEnvs, { available: false, languages: [], provisioner: null });
  assert.equal((await f.view()).sandboxed, true);
});

test("an unrecognized upstream provisioner cannot be selected while reported environment languages remain visible", async t => {
  const f = await system(t);
  f.scientificEnvs.provisioner = "legacy-provisioner";
  f.scientificEnvs.languages = ["r"];
  assert.deepEqual((await f.view()).scientificEnvs, { available: true, languages: ["r"], provisioner: null });
});

test("a cached degraded view recovers on explicit refresh after both Runner endpoints return", async t => {
  const f = await system(t);
  f.state.capabilityStatus = 503;
  f.state.healthStatus = 502;
  const degraded = await f.view();
  f.state.capabilityStatus = f.state.healthStatus = 200;
  assert.deepEqual(await f.view(), degraded);
  const recovered = await f.view(true);
  assert.equal(recovered.sandboxed, true);
  assert.deepEqual(recovered.scientificEnvs.languages, ["python"]);
  assert.equal(f.probes.length, 4);
});

test("restarting the control plane clears its previous capability snapshot and reads the current Runner", async t => {
  const f = await system(t);
  assert.equal((await f.view()).sandboxed, true);
  f.capability.sandboxUsable = false;
  f.scientificEnvs.languages = [];
  await f.api.stop();
  await f.api.start();
  const result = await f.view();
  assert.equal(result.sandboxed, false);
  assert.deepEqual(result.scientificEnvs.languages, []);
  assert.equal(f.probes.length, 4);
});

test("sandbox loss downgrades existing always-allow sessions in separate projects and persists their new modes", async t => {
  const f = await system(t);
  const a = await f.openSession("First plant growth study", "always_allow");
  const b = await f.openSession("Second water quality study", "always_allow");
  const unchanged = await f.openSession("Human review required", "ask_for_dangerous", a.projectId);
  assert.equal((await f.view()).sandboxed, true);
  f.capability.sandboxUsable = false;
  assert.equal((await f.view(true)).sandboxed, false);
  await f.api.stop();
  await f.api.start();
  for (const row of [a, b, unchanged]) assert.equal((await f.session(row.id)).approvalMode, "ask_for_dangerous");
});

test("sandbox loss also clears saved always_allow defaults from global and project settings (F16 review F3)", async t => {
  const f = await system(t);
  assert.equal((await f.view()).sandboxed, true);
  // Seed while sandboxed, where the HTTP layer allows always_allow defaults.
  // semanticReviewEnabled rides along to prove the strip only removes
  // defaultApprovalMode.
  await json(await f.api.json("/api/settings", { defaultApprovalMode: "always_allow", semanticReviewEnabled: false }, "PUT"));
  const project = await json<Project>(await f.api.json("/api/projects", { name: "Default cleared on downgrade" }, "POST"), 201);
  await json(await f.api.json(`/api/projects/${project.id}/settings`, { defaultApprovalMode: "always_allow", semanticReviewEnabled: false }, "PUT"));
  const readSettings = async () => {
    const global = await json<{ overrides: { defaultApprovalMode?: string; semanticReviewEnabled?: boolean } }>(await f.api.request("/api/settings"));
    const saved = await json<{ overrides: { defaultApprovalMode?: string; semanticReviewEnabled?: boolean } }>(await f.api.request(`/api/projects/${project.id}/settings`));
    return {
      globalMode: global.overrides.defaultApprovalMode,
      projectMode: saved.overrides.defaultApprovalMode,
      globalReview: global.overrides.semanticReviewEnabled,
      projectReview: saved.overrides.semanticReviewEnabled,
    };
  };
  assert.deepEqual(await readSettings(), {
    globalMode: "always_allow", projectMode: "always_allow",
    globalReview: false, projectReview: false,
  });
  f.capability.sandboxUsable = false;
  assert.equal((await f.view(true)).sandboxed, false);
  await f.api.stop();
  await f.api.start();
  assert.deepEqual(await readSettings(), {
    globalMode: undefined, projectMode: undefined,
    globalReview: false, projectReview: false,
  });
});

test("restored sandbox availability preserves the narrower approval an earlier downgrade wrote", async t => {
  const f = await system(t);
  const a = await f.openSession("Approval stays scoped after service recovery", "always_allow");
  await f.view();
  f.capability.sandboxUsable = false;
  await f.view(true);
  f.capability.sandboxUsable = true;
  assert.equal((await f.view(true)).sandboxed, true);
  assert.equal((await f.session(a.id)).approvalMode, "ask_for_dangerous");
});
