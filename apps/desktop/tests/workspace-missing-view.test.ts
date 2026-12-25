// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0
import assert from "node:assert/strict";
import { createElement } from "react";
import { readDraft, removeDraft, writeDraft } from "../src/app/draft-store.js";
import { createTest } from "../../../test/support/tagged/compat.mjs";
import { ApiRequestError, type ApiClient } from "../src/api/client.js";
import { useWorkspace, type WorkspaceHandle } from "../src/app/use-workspace.js";
import { act, create, type ReactTestRenderer } from "./support/dom-renderer.js";
import { catalogSession, workspaceCatalog } from "./support/workspace-catalog.js";

const { test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64"] });
Object.assign(globalThis, {
  IS_REACT_ACT_ENVIRONMENT: true,
  window: { setTimeout: () => 1, clearTimeout: () => {} },
});

const row = (title: string) => ({ ...catalogSession("a"), title, messages: [], runs: [] });
const missing = () => new ApiRequestError("Session not found", 404);
const file = { path: "sample.txt", size: 3, updatedAt: "2026-01-01T00:00:00.000Z" };

function backend() {
  const catalog = workspaceCatalog(["a", "b"]);
  const details: unknown[] = [];
  const runs: unknown[] = [];
  const files: unknown[] = [];
  const events: unknown[] = [];
  const eventReads: string[] = [];
  let reads = 0;
  const take = (values: unknown[], fallback: unknown) => {
    const next = values.shift() ?? fallback;
    if (next instanceof Error) throw next;
    return next;
  };
  const client = {
    token: "",
    async request(path: string, init?: RequestInit) {
      const answer = catalog.reply(path, init?.method);
      if (answer !== undefined) return answer;
      if (path === "/api/sessions/a") {
        reads += 1;
        return take(details, row("A"));
      }
      if (path === "/api/sessions/b") return { ...catalogSession("b"), messages: [], runs: [] };
      if (path === "/api/sessions/a/runs") return take(runs, []);
      if (path.includes("/runs/") && path.includes("/events?")) {
        eventReads.push(path);
        return take(events, []);
      }
      if (path === "/api/sessions/b/files") return [{ ...file, path: "other.txt" }];
      if (path === "/api/sessions/a/files") return take(files, [file]);
      if (path.endsWith("/settings")) return { enabled: false };
      return [];
    },
  } as unknown as ApiClient;
  return { client, details, runs, files, events, eventReads, reads: () => reads };
}

const noAuth = () => {};
async function mount(api: ApiClient) {
  let handle!: WorkspaceHandle;
  let view!: ReactTestRenderer;
  function Probe({ client }: { client: ApiClient }) {
    handle = useWorkspace(client, noAuth);
    return null;
  }
  await act(async () => { view = create(createElement(Probe, { client: api })); });
  return {
    state: () => handle.state,
    media: (id: string) => handle.actions.workspaceMediaFor(id),
    open: (id = "a") => act(async () => { await handle.actions.openSession(id); }),
    begin: async (id = "a") => {
      let done!: Promise<void>;
      await act(async () => { done = handle.actions.openSession(id); });
      return { done };
    },
    swap: (client: ApiClient) => act(async () => { view.update(createElement(Probe, { client })); }),
    close: () => act(async () => { view.unmount(); }),
  };
}

test("an authoritative detail 404 retires the cached preview and allows a fresh read", async () => {
  const source = backend();
  const ui = await mount(source.client);
  try {
    await ui.open();
    assert.equal(ui.state().panelFiles.length, 1);
    await ui.open("b");
    source.details.push(missing(), row("restored"));
    await ui.open();
    assert.equal(ui.state().sessionId, "a");
    assert.equal(ui.state().detail, undefined);
    assert.deepEqual(ui.state().panelFiles, []);
    assert.deepEqual(ui.state().replays, []);
    await ui.open();
    assert.equal(ui.state().detail?.title, "restored");
    assert.equal(source.reads(), 3);
  } finally { await ui.close(); }
});

for (const failure of ["runs", "outage"] as const) {
  test("the preview survives a secondary or temporary failure: " + failure, async () => {
    const source = backend();
    const ui = await mount(source.client);
    try {
      await ui.open();
      await ui.open("b");
      if (failure === "runs") source.runs.push(missing());
      else source.details.push(new ApiRequestError("temporary", 503));
      await ui.open();
      assert.equal(ui.state().detail?.title, "A");
      assert.equal(ui.state().panelFiles.length, 1);
    } finally { await ui.close(); }
  });
}

for (const first of ["old", "new"] as const) {
  test("a failed runs read followed by a retry ignores the first detail 404, " + first + " resolves first", async () => {
    const source = backend();
    const ui = await mount(source.client);
    const old = Promise.withResolvers<unknown>();
    const next = Promise.withResolvers<unknown>();
    try {
      source.details.push(old.promise, next.promise);
      source.runs.push(new Error("temporary"));
      await ui.open();
      const { done } = await ui.begin();
      await ui.open();
      assert.equal(source.reads(), 2);
      const expire = async () => { await act(async () => { old.reject(missing()); }); };
      if (first === "old") {
        await expire();
        assert.equal(ui.state().loadingSession, true);
        await ui.open();
        assert.equal(source.reads(), 2);
      }
      await act(async () => { next.resolve(row("current")); await done; });
      if (first === "new") await expire();
      assert.equal(ui.state().detail?.title, "current");
      assert.equal(ui.state().loadingSession, false);
    } finally { await ui.close(); }
  });
}

test("a late file list cannot reappear under a missing session after a round trip", async () => {
  const source = backend();
  const ui = await mount(source.client);
  const delayed = Promise.withResolvers<unknown>();
  try {
    source.files.push(delayed.promise);
    await ui.open();
    await ui.open("b");
    source.details.push(missing());
    await ui.open();
    await act(async () => { delayed.resolve([file]); });
    assert.deepEqual(ui.state().panelFiles, []);
    assert.equal(ui.state().detail, undefined);
  } finally { await ui.close(); }
});

test("a stale client cannot overwrite the same row after the client changes", async () => {
  const source = backend();
  const next = backend();
  const ui = await mount(source.client);
  const old = Promise.withResolvers<unknown>();
  try {
    source.details.push(old.promise);
    const { done } = await ui.begin();
    await ui.swap(next.client);
    next.details.push(row("new source"));
    await ui.open();
    await act(async () => { old.resolve(row("stale")); await done; });
    assert.equal(next.reads(), 1);
    assert.equal(ui.state().detail?.title, "new source");
    assert.equal(ui.state().loadingSession, false);
  } finally { await ui.close(); }
});

for (const late of ["success", "gone"] as const) {
  test("replacement during a cached open permits one new read after a late " + late, async () => {
    const source = backend();
    const next = backend();
    const ui = await mount(source.client);
    const old = Promise.withResolvers<unknown>();
    const own = Promise.withResolvers<unknown>();
    try {
      await ui.open();
      await ui.open("b");
      source.details.push(old.promise);
      const first = await ui.begin();
      assert.equal(ui.state().detail?.title, "A");
      await ui.swap(next.client);
      assert.equal(ui.state().detail, undefined);
      assert.deepEqual(ui.state().panelFiles, []);
      next.details.push(own.promise);
      const second = await ui.begin();
      await ui.open();
      assert.equal(next.reads(), 1);
      await act(async () => {
        if (late === "gone") old.reject(missing());
        else old.resolve(row("stale"));
        await first.done;
      });
      assert.equal(ui.state().loadingSession, true);
      assert.equal(ui.state().detail, undefined);
      await act(async () => { own.resolve(row("verified")); await second.done; });
      assert.equal(ui.state().detail?.title, "verified");
      assert.equal(ui.state().loadingSession, false);
    } finally { await ui.close(); }
  });
}

test("the detail 404 still withdraws a cached preview when the runs failure arrived first", async () => {
  const source = backend();
  const ui = await mount(source.client);
  const late = Promise.withResolvers<unknown>();
  try {
    await ui.open();
    await ui.open("b");
    source.details.push(late.promise);
    source.runs.push(new Error("unreachable"));
    await ui.open();
    assert.equal(ui.state().detail?.title, "A");
    await act(async () => { late.reject(missing()); });
    assert.equal(ui.state().detail, undefined);
    assert.deepEqual(ui.state().panelFiles, []);
    await ui.open();
    assert.equal(source.reads(), 3);
  } finally { await ui.close(); }
});

test("an auxiliary failure cannot strand a cached open across clients", async () => {
  const source = backend();
  const next = backend();
  const ui = await mount(source.client);
  const old = Promise.withResolvers<unknown>();
  try {
    await ui.open();
    await ui.open("b");
    source.details.push(old.promise);
    source.runs.push(new Error("unreachable"));
    await ui.open();
    assert.equal(ui.state().detail?.title, "A");
    assert.equal(ui.state().loadingSession, false);
    await ui.swap(next.client);
    next.details.push(row("second"));
    await ui.open();
    await act(async () => { old.reject(missing()); });
    assert.equal(next.reads(), 1);
    assert.equal(ui.state().detail?.title, "second");
  } finally { await ui.close(); }
});

test("missing detail preserves both drafts and the other session's file previews", async () => {
  const source = backend();
  const ui = await mount(source.client);
  try {
    await ui.open();
    writeDraft("a", { text: "unsent on A" });
    await ui.open("b");
    writeDraft("b", { text: "unsent on B" });
    const other = ui.media("b");
    assert.ok(other?.has("other.txt"));
    assert.ok(ui.media("a")?.has("sample.txt"));
    source.details.push(missing());
    await ui.open();
    assert.equal(ui.media("a"), undefined);
    assert.equal(ui.media("b"), other);
    assert.equal(readDraft("a").text, "unsent on A");
    assert.equal(readDraft("b").text, "unsent on B");
    await ui.open();
    assert.ok(ui.media("a")?.has("sample.txt"));
    assert.equal(ui.media("b"), other);
    assert.equal(readDraft("a").text, "unsent on A");
  } finally {
    removeDraft("a");
    removeDraft("b");
    await ui.close();
  }
});

const completed = (id: string) => ({ id, sessionId: "a", status: "completed", assistantMessageId: "answer-" + id });
const records = (id: string) => [
  { sequence: 1, event: { type: "assistant.response.started", responseId: id, turn: 1 } },
  { sequence: 2, event: { type: "assistant.delta", responseId: id, delta: id } },
];

for (const when of ["missing", "recovered", "offscreen"] as const) {
  test("late replay cannot replace the recovered preview when " + when, async () => {
    const source = backend();
    const ui = await mount(source.client);
    const old = Promise.withResolvers<unknown>();
    try {
      source.runs.push([completed("old")]);
      source.events.push(old.promise);
      const { done } = await ui.begin();
      assert.equal(source.eventReads.length, 1);
      await ui.open("b");
      source.details.push(missing());
      await ui.open();
      assert.deepEqual(ui.state().replays, []);
      const finish = async () => {
        await act(async () => { old.resolve(records("old")); await done; });
      };
      if (when === "missing") await finish();
      source.runs.push([completed("new")]);
      source.events.push(records("new"));
      await ui.open();
      const ids = () => ui.state().replays.map((item) => item.runId);
      assert.deepEqual(ids(), ["new"]);
      if (when === "recovered") await finish();
      await ui.open("b");
      if (when === "offscreen") await finish();
      const detail = Promise.withResolvers<unknown>();
      source.details.push(detail.promise);
      source.runs.push([completed("new")]);
      const again = await ui.begin();
      assert.deepEqual(ids(), ["new"], "the cached preview should still be the verified replay");
      await act(async () => { detail.resolve(row("restored")); await again.done; });
      assert.deepEqual(ids(), ["new"]);
      assert.equal(source.eventReads.length, 2);
    } finally { await ui.close(); }
  });
}


test("a valid late replay is available on return without refetching events", async () => {
  const source = backend();
  const ui = await mount(source.client);
  const events = Promise.withResolvers<unknown>();
  try {
    source.runs.push([completed("kept")]);
    source.events.push(events.promise);
    const { done } = await ui.begin();
    await ui.open("b");
    await act(async () => { events.resolve(records("kept")); await done; });
    assert.equal(ui.state().detail?.id, "b");
    assert.deepEqual(ui.state().replays, []);
    const detail = Promise.withResolvers<unknown>();
    source.details.push(detail.promise);
    source.runs.push([completed("kept")]);
    const again = await ui.begin();
    assert.deepEqual(ui.state().replays.map((item) => item.runId), ["kept"]);
    await act(async () => { detail.resolve(row("A")); await again.done; });
    assert.equal(source.eventReads.length, 1);
  } finally { await ui.close(); }
});

test("an old replay finishing first cannot cancel the replacement read", async () => {
  const source = backend();
  const ui = await mount(source.client);
  const old = Promise.withResolvers<unknown>();
  const fresh = Promise.withResolvers<unknown>();
  try {
    const reused = row("unchanged");
    source.details.push(reused, reused);
    source.runs.push([completed("old")], [completed("fresh")]);
    source.events.push(old.promise, fresh.promise);
    const first = await ui.begin();
    await ui.open("b");
    const second = await ui.begin();
    await act(async () => { old.resolve(records("old")); await first.done; });
    assert.deepEqual(ui.state().replays, []);
    await act(async () => { fresh.resolve(records("fresh")); await second.done; });
    assert.deepEqual(ui.state().replays.map((item) => item.runId), ["fresh"]);
  } finally { await ui.close(); }
});

test("a client swap drops the prior client's outstanding replay", async () => {
  const source = backend();
  const next = backend();
  const ui = await mount(source.client);
  const old = Promise.withResolvers<unknown>();
  try {
    source.runs.push([completed("retired")]);
    source.events.push(old.promise);
    const first = await ui.begin();
    await ui.swap(next.client);
    await act(async () => { old.resolve(records("retired")); await first.done; });
    assert.deepEqual(ui.state().replays, []);
    await ui.open("b");
    const detail = Promise.withResolvers<unknown>();
    next.details.push(detail.promise);
    const again = await ui.begin();
    assert.deepEqual(ui.state().replays, []);
    await act(async () => { detail.resolve(row("new source")); await again.done; });
    assert.equal(ui.state().detail?.title, "new source");
  } finally { await ui.close(); }
});
