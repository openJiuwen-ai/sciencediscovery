// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0 (the "License");
import { createTest } from "../../../test/support/tagged/compat.mjs";
const { test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64"] });
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { TestContext } from "node:test";
import { createElement } from "react";
import { act, create } from "./support/dom-renderer.js";
import type { ApiClient } from "../src/api/client.js";
import { LAST_PROJECT_STORAGE_KEY } from "../src/state/storage.js";
import { useWorkspace } from "../src/app/use-workspace.js";

interface SeededSession {
  id: string;
  projectId: string;
  title: string;
  updatedAt: string;
}

interface WorkspaceOptions {
  initiallyEmpty?: boolean;
  /** localStorage the renderer starts with; the same map is a fresh window's
   *  storage when a case mounts a second time. */
  storage?: Map<string, string>;
  /** Sessions the first `?state=all` read for their Project answers, so boot
   *  can resume one. Later reads answer empty, which keeps the bootstrap
   *  effect from re-running on every render. */
  firstListing?: SeededSession[];
}

async function workspace(t: TestContext, options: boolean | WorkspaceOptions = false) {
  const { initiallyEmpty = false, storage = new Map<string, string>(), firstListing = [] } =
    typeof options === "boolean" ? { initiallyEmpty: options } : options;
  const fakeWindow = Object.assign(new EventTarget(), {
    setInterval: () => 1,
    clearInterval: () => {},
  });
  const fakeDocument = Object.assign(new EventTarget(), { visibilityState: "visible" });
  const fakeStorage = {
    getItem: (key: string) => storage.get(key) ?? null,
    removeItem: (key: string) => { storage.delete(key); },
    setItem: (key: string, value: string) => { storage.set(key, value); },
  };
  const restoreGlobals: Array<() => void> = [];
  const globals: Array<[string, unknown]> = [
    ["window", fakeWindow],
    ["document", fakeDocument],
    ["IS_REACT_ACT_ENVIRONMENT", true],
    ["localStorage", fakeStorage],
  ];
  for (const [key, value] of globals) {
    const previous = Object.getOwnPropertyDescriptor(globalThis, key);
    Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
    restoreGlobals.push(() => { if (previous) Object.defineProperty(globalThis, key, previous); else Reflect.deleteProperty(globalThis, key); });
  }
  const data = {
    models: initiallyEmpty ? [] : [{ id: "first", name: "A", model: "a" }, { id: "second", name: "B", model: "b" }],
    globalModel: undefined as string | undefined,
    projectModel: undefined as string | undefined,
  };
  const calls: string[] = [];
  /** Creation and update bodies, so a case can read what actually went on the wire. */
  const writes: Array<{ method: string; path: string; body?: Record<string, unknown> }> = [];
  const sessions = new Map<string, { id: string; projectId: string; modelId: string; messages: unknown[] }>();
  const servedListings = new Set<string>();
  let counter = 0;
  const client = { token: randomUUID(), request: async (path: string, init: RequestInit = {}) => {
    calls.push(path);
    const method = init.method ?? "GET";
    const body = init.body ? JSON.parse(String(init.body)) as Record<string, unknown> : undefined;
    if (method !== "GET") writes.push({ method, path, body });
    if (path === "/api/health") return { status: "ok" };
    if (path === "/api/models") return data.models;
    if (path === "/api/providers") return { providers: [], presets: [] };
    if (path === "/api/settings") return { overrides: { modelId: data.globalModel }, effective: { modelId: data.globalModel, defaultApprovalMode: "ask_for_dangerous" } };
    if (path === "/api/projects/inbox/settings") return { effective: { modelId: data.projectModel ?? data.globalModel } };
    if (path === "/api/inbox") return { id: "inbox" };
    // Deliberately include history: it must never bypass an empty catalog gate.
    if (path === "/api/projects" && method === "GET") return [{ id: "old-project", name: "Existing history" }];
    if (method === "POST" && path === "/api/projects") {
      const firstSession = { id: "project-first", projectId: "new-project", modelId: "first", messages: [] };
      sessions.set(firstSession.id, firstSession);
      return { project: { id: "new-project", name: String(body?.name ?? "") }, firstSession };
    }
    const projectSessions = /^\/api\/projects\/([^/]+)\/sessions$/u.exec(path);
    if (projectSessions) {
      const projectId = decodeURIComponent(projectSessions[1]!);
      if (method === "GET") return [...sessions.values()].filter((session) => session.projectId === projectId);
      if (method === "POST") {
        counter += 1;
        const overrides = (body?.settingsOverrides ?? {}) as Record<string, unknown>;
        const created = { id: `created-${counter}`, projectId, modelId: String(overrides.modelId ?? body?.modelId ?? "first"), messages: [] };
        sessions.set(created.id, created);
        return created;
      }
    }
    const sessionMatch = /^\/api\/sessions\/([^/]+)(\/.*)?$/u.exec(path);
    if (sessionMatch) {
      const id = decodeURIComponent(sessionMatch[1]!);
      const rest = sessionMatch[2] ?? "";
      const current = sessions.get(id) ?? { id, projectId: "old-project", modelId: "first", messages: [] };
      if (method === "PATCH" && rest === "") {
        const next = { ...current, modelId: String(body?.modelId ?? current.modelId) };
        sessions.set(id, next);
        return next;
      }
      if (method === "GET" && rest === "") { sessions.set(id, current); return current; }
      if (rest === "/runs" || rest === "/files" || rest === "/artifact-outputs" || rest === "/artifacts") return [];
    }
    // Unfiltered: the sidebar draws the active set, the read answers with every
    // Session the Project holds, so membership can be pruned correctly. The
    // first answer may carry a seeded Session for the boot resume; later
    // answers are empty so the bootstrap effect settles.
    const allSessions = /^\/api\/projects\/([^/]+)\/sessions\?state=all$/u.exec(path);
    if (allSessions) {
      const projectId = decodeURIComponent(allSessions[1]!);
      if (!servedListings.has(projectId)) {
        servedListings.add(projectId);
        return firstListing.filter((session) => session.projectId === projectId);
      }
      return [];
    }
    assert.fail(`Unexpected request: ${method} ${path}`);
  } } as unknown as ApiClient;
  let handle: ReturnType<typeof useWorkspace> | undefined;
  const rejectAuth = () => assert.fail("Unexpected auth failure");
  function Harness() { handle = useWorkspace(client, rejectAuth); return null; }
  let renderer: ReturnType<typeof create> | undefined;
  t.after(async () => {
    try { await act(async () => renderer?.unmount()); }
    finally {
      restoreGlobals.reverse();
      for (const restore of restoreGlobals) restore();
    }
  });
  await act(async () => { renderer = create(createElement(Harness)); });
  return { data, calls, writes, storage, current: () => { assert.ok(handle); return handle; } };
}

test("an empty model catalog requires setup without reading or exposing history", async t => {
  const { current, calls } = await workspace(t, true);
  assert.equal(current().boot, "setup");
  assert.equal(current().state.selectedModelId, undefined);
  assert.ok(!calls.includes("/api/projects"));
  assert.ok(!calls.includes("/api/inbox"));
});

test("new drafts automatically select a model while preserving project and explicit choices", async t => {
  const { current, data } = await workspace(t);
  assert.equal(current().boot, "ready");
  assert.equal(current().state.selectedModelId, "first");
  assert.equal(current().state.defaultModelId, undefined);
  data.globalModel = "second";
  await act(async () => { await current().actions.refreshCatalog(); });
  assert.equal(current().state.selectedModelId, "second");
  data.projectModel = "first";
  await act(async () => { await current().actions.refreshCatalog(); });
  assert.equal(current().state.selectedModelId, "first");
  await act(async () => { await current().actions.selectModel("second"); });
  await act(async () => { await current().actions.refreshCatalog(); });
  assert.equal(current().state.selectedModelId, "second");
});

test("losing the last model returns to mandatory setup and configuration unlocks the workspace", async t => {
  const { current, data } = await workspace(t);
  await act(async () => { await current().actions.selectModel("second"); });
  data.models = [];
  await act(async () => { await current().actions.refreshCatalog(); });
  assert.equal(current().boot, "setup");
  assert.equal(current().state.selectedModelId, undefined);
  data.models = [{ id: "new", name: "New model", model: "new" }];
  data.globalModel = "new";
  await act(async () => { await current().actions.refreshCatalog(); });
  assert.equal(current().boot, "setup", "saving a model still requires finishing the wizard");
  await act(async () => { current().actions.finishSetup(); });
  assert.equal(current().boot, "ready");
  assert.equal(current().state.selectedModelId, "new");
});

/** Let a creation started by an action reach the fake server. */
async function settle() {
  for (let turn = 0; turn < 5; turn += 1) await act(async () => { await Promise.resolve(); });
}

test("a draft pick becomes the task model of the created conversation, not its review model", async t => {
  const { writes, current } = await workspace(t);
  await act(async () => { await current().actions.selectModel("second"); });
  await act(async () => { current().actions.newSession(); });
  await settle();
  const created = writes.filter((w) => w.method === "POST" && w.path === "/api/projects/inbox/sessions").at(-1);
  assert.ok(created, "the conversation was created");
  assert.deepEqual(created.body, { settingsOverrides: { modelId: "second" } },
    "only the task model follows the pick; the top-level shortcut would pin the review model too");
});

test("a new project's first conversation is switched to the same task model", async t => {
  const { writes, current } = await workspace(t);
  await act(async () => { await current().actions.selectModel("second"); });
  await act(async () => { await current().actions.createProject("New project"); });
  const update = writes.filter((w) => w.method === "PATCH" && w.path === "/api/sessions/project-first").at(-1);
  assert.deepEqual(update?.body, { modelId: "second" },
    "the project path changes the task model only, so both paths leave the review model alone");
});

test("a remembered Project is where a restart's new conversation goes", async t => {
  const storage = new Map([[LAST_PROJECT_STORAGE_KEY, "old-project"]]);
  const { current, writes } = await workspace(t, { storage });
  assert.equal(current().boot, "ready");
  assert.equal(current().state.activeProjectId, "old-project",
    "the chip and the composer read the remembered Project, not the inbox");
  await act(async () => { current().actions.newSession(); });
  await settle();
  assert.ok(
    writes.some((write) => write.method === "POST" && write.path === "/api/projects/old-project/sessions"),
    "the new conversation is created in the remembered Project",
  );
  assert.ok(
    !writes.some((write) => write.method === "POST" && write.path === "/api/projects/inbox/sessions"),
    "the first write of the restart no longer lands in the inbox",
  );
});

test("a remembered Project that no longer exists falls back to no Project and is dropped", async t => {
  const storage = new Map([[LAST_PROJECT_STORAGE_KEY, "deleted-project"]]);
  const { current } = await workspace(t, { storage });
  assert.equal(current().state.activeProjectId, "inbox");
  assert.equal(storage.has(LAST_PROJECT_STORAGE_KEY), false,
    "a stale id is not kept around to fail the next start too");
});

test("no remembered Project leaves the inbox in effect", async t => {
  const { current, storage } = await workspace(t);
  assert.equal(current().state.activeProjectId, "inbox");
  assert.equal(storage.has(LAST_PROJECT_STORAGE_KEY), false,
    "a fresh install writes nothing until the user picks a Project");
});

test("an explicit no-project choice is written as the remembered Project", async t => {
  const storage = new Map<string, string>();
  const { current } = await workspace(t, { storage });
  await act(async () => { current().actions.selectProject("old-project"); });
  assert.equal(storage.get(LAST_PROJECT_STORAGE_KEY), "old-project");
  await act(async () => { current().actions.selectProject(undefined); });
  assert.equal(storage.get(LAST_PROJECT_STORAGE_KEY), "inbox",
    "choosing 无项目 is a choice like any other, not a forgotten one");
});

test("a stored explicit no-project is respected on restart", async t => {
  const storage = new Map([[LAST_PROJECT_STORAGE_KEY, "inbox"]]);
  const { current } = await workspace(t, { storage });
  assert.equal(current().state.activeProjectId, "inbox");
});

test("an explicit no-project survives a boot that could resume a Project Session", async t => {
  const storage = new Map([[LAST_PROJECT_STORAGE_KEY, "inbox"]]);
  const { current, writes } = await workspace(t, {
    storage,
    firstListing: [{
      id: "session-project",
      projectId: "old-project",
      title: "Existing history conversation",
      updatedAt: "2026-12-09T00:00:00.000Z",
    }],
  });
  assert.equal(current().state.activeProjectId, "inbox",
    "the explicit 无项目 choice wins over a Project Session the boot could resume");
  assert.equal(storage.get(LAST_PROJECT_STORAGE_KEY), "inbox",
    "resuming a Project Session must not rewrite the stored explicit choice");

  await act(async () => { current().actions.newSession(); });
  await settle();
  assert.ok(
    writes.some((write) => write.method === "POST" && write.path === "/api/projects/inbox/sessions"),
    "新增会话 after that restart lands in 无项目",
  );
  assert.ok(
    !writes.some((write) => write.method === "POST" && write.path === "/api/projects/old-project/sessions"),
    "it must not move into the Project Session that was skipped",
  );
});

test("新增会话 keeps the Project of the session that was open", async t => {
  const { current, writes } = await workspace(t);
  await act(async () => { await current().actions.openSession("session-p", "old-project"); });
  assert.equal(current().state.activeProjectId, "old-project");

  await act(async () => { current().actions.newSession(); });
  await settle();
  assert.ok(
    writes.some((write) => write.method === "POST" && write.path === "/api/projects/old-project/sessions"),
    "the same-window 新增会话 stays in the Project it was opened from",
  );
  assert.ok(
    !writes.some((write) => write.method === "POST" && write.path === "/api/projects/inbox/sessions"),
    "it no longer silently moves the view and the conversation to the inbox",
  );
});
