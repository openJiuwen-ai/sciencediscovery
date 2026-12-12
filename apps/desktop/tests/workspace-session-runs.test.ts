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
import { randomUUID } from "node:crypto";
import { createElement } from "react";

import { act, create } from "./support/dom-renderer.js";
import type { ApiClient } from "../src/api/client.js";
import { mergeListedRuns, mergeRunSnapshot } from "../src/app/session-runs.js";
import { useWorkspace } from "../src/app/use-workspace.js";

// #2167: run state belongs to the Session's own row. The listing route carries
// `activeRun`, so the workspace must consume that one answer rather than read
// `/runs` per Session, and a background run's terminal event must clear the row
// without a reload.

const globals = globalThis as { window?: unknown; document?: unknown; IS_REACT_ACT_ENVIRONMENT?: boolean };
const fakeWindow = Object.assign(new EventTarget(), {
  setInterval: () => 1,
  clearInterval: () => {},
  setTimeout: (callback: () => void, ms: number) => {
    const timer = setTimeout(callback, ms);
    timer.unref();
    return timer;
  },
});
const fakeDocument = Object.assign(new EventTarget(), { visibilityState: "visible" });
globals.window = fakeWindow;
globals.document = fakeDocument;
globals.IS_REACT_ACT_ENVIRONMENT = true;

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

function liveSse() {
  let controllerRef: ReadableStreamDefaultController<Uint8Array> | undefined;
  const wire = {
    push(event: unknown) {
      controllerRef?.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(event)}\n\n`));
    },
    close() {
      try {
        controllerRef?.close();
      } catch {
        // Already closed by a terminal frame's own reader teardown.
      }
    },
  };
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      controllerRef = controller;
      // Stay open: a background run is live, and the case ends it itself.
    },
  });
  return { response: new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } }), wire };
}

test("one session-list read carries every row's activeRun, and a background end clears it", async (context) => {
  const calls: string[] = [];
  const streams: string[] = [];
  const wires: Array<ReturnType<typeof liveSse>["wire"]> = [];
  const now = "2026-01-01T00:00:00.000Z";
  const listedSessions = [{
    activeRun: { id: "run-background", status: "running" },
    createdAt: now,
    id: "background",
    projectId: "p1",
    title: "Untitled session",
    updatedAt: now,
  }];
  const client = {
    token: randomUUID(),
    request: async (path: string) => {
      calls.push(path);
      if (path === "/api/health") return { status: "ok", workspace: { maxFileBytes: 1_000_000 } };
      if (path === "/api/models") return [{ id: "m", model: "model", name: "Model" }];
      if (path === "/api/providers") return { presets: [], providers: [] };
      if (path === "/api/settings" || path === "/api/projects/inbox/settings") {
        return { effective: { modelId: "m" }, overrides: { modelId: "m" } };
      }
      if (path === "/api/inbox") return { createdAt: now, id: "inbox", name: "Inbox", updatedAt: now };
      if (path === "/api/projects") return [{ createdAt: now, id: "p1", name: "Project one", updatedAt: now }];
      if (path === "/api/projects/p1/sessions?state=all") return listedSessions;
      if (path === "/api/projects/inbox/sessions?state=all") return [];
      throw new Error(`unexpected request: ${path}`);
    },
    fetchStream: async (path: string) => {
      streams.push(path);
      const opened = liveSse();
      wires.push(opened.wire);
      return opened.response;
    },
  } as unknown as ApiClient;

  let handle: ReturnType<typeof useWorkspace> | undefined;
  const rejectAuth = () => {};
  function Harness() { handle = useWorkspace(client, rejectAuth); return null; }
  let renderer: ReturnType<typeof create> | undefined;
  context.after(async () => {
    for (const wire of wires) wire.close();
    await act(async () => renderer?.unmount());
    Reflect.deleteProperty(globals, "window");
    Reflect.deleteProperty(globals, "document");
  });

  await act(async () => { renderer = create(createElement(Harness)); });
  assert.ok(handle);
  assert.equal(handle.boot, "ready");

  // One listing per Project, and the row state came from that answer rather
  // than from a follow-up run read for each Session.
  const projectLists = calls.filter((path) => path === "/api/projects/p1/sessions?state=all");
  assert.equal(projectLists.length, 1, "the project's session list was read once, not once per row");
  assert.equal(calls.filter((path) => /^\/api\/sessions\/[^/]+\/runs(\?|$)/u.test(path)).length, 0,
    "the listing must not be followed by a per-Session run read");
  assert.deepEqual(handle.state.sessionRuns, {
    background: { id: "run-background", status: "running" },
  });
  // The background Session is followed on the existing run-events route; no new
  // endpoint or channel was introduced.
  assert.deepEqual(streams, ["/api/sessions/background/runs/run-background/events?after=0&statusOnly=1"]);

  // The run ends while another page is open: the stream's terminal event
  // updates the sidebar state, then the shared list read reconciles any queued
  // successor.
  await act(async () => {
    wires[0]!.push({
      run: { ...listedSessions[0], activeRun: undefined, id: "run-background", status: "completed" },
      status: "completed",
      type: "run.status",
    });
    await tick();
    await tick();
  });
  assert.deepEqual(handle.state.sessionRuns, {}, "a finished background run kept its sidebar mark");
  assert.equal(
    calls.filter((path) => path === "/api/projects/p1/sessions?state=all").length,
    2,
    "the terminal event reconciles with one more list read",
  );
});

test("a background stream that ends without a terminal frame reconciles and re-subscribes", async (context) => {
  globals.window = fakeWindow;
  globals.document = fakeDocument;
  globals.IS_REACT_ACT_ENVIRONMENT = true;
  const calls: string[] = [];
  const streams: string[] = [];
  const wires: Array<ReturnType<typeof liveSse>["wire"]> = [];
  const now = "2026-01-01T00:00:00.000Z";
  const listedSessions = [{
    activeRun: { id: "run-background", status: "running" },
    createdAt: now,
    id: "background",
    projectId: "p1",
    title: "Untitled session",
    updatedAt: now,
  }];
  const client = {
    token: randomUUID(),
    request: async (path: string) => {
      calls.push(path);
      if (path === "/api/health") return { status: "ok", workspace: { maxFileBytes: 1_000_000 } };
      if (path === "/api/models") return [{ id: "m", model: "model", name: "Model" }];
      if (path === "/api/providers") return { presets: [], providers: [] };
      if (path === "/api/settings" || path === "/api/projects/inbox/settings") {
        return { effective: { modelId: "m" }, overrides: { modelId: "m" } };
      }
      if (path === "/api/inbox") return { createdAt: now, id: "inbox", name: "Inbox", updatedAt: now };
      if (path === "/api/projects") return [{ createdAt: now, id: "p1", name: "Project one", updatedAt: now }];
      if (path === "/api/projects/p1/sessions?state=all") return listedSessions;
      if (path === "/api/projects/inbox/sessions?state=all") return [];
      throw new Error(`unexpected request: ${path}`);
    },
    fetchStream: async (path: string) => {
      streams.push(path);
      // The first wire dies without a terminal frame. The workspace must read
      // the list again and open a fresh wire for the run it still finds.
      if (streams.length === 1) throw new Error("SSE disconnected");
      const opened = liveSse();
      wires.push(opened.wire);
      return opened.response;
    },
  } as unknown as ApiClient;

  let handle: ReturnType<typeof useWorkspace> | undefined;
  const rejectAuth = () => {};
  function Harness() { handle = useWorkspace(client, rejectAuth); return null; }
  let renderer: ReturnType<typeof create> | undefined;
  context.after(async () => {
    for (const wire of wires) wire.close();
    await act(async () => renderer?.unmount());
    Reflect.deleteProperty(globals, "window");
    Reflect.deleteProperty(globals, "document");
  });

  await act(async () => { renderer = create(createElement(Harness)); });
  await act(async () => {
    for (let round = 0; round < 10; round += 1) await tick();
  });
  assert.ok(handle);
  assert.equal(handle.boot, "ready");
  assert.equal(
    calls.filter((path) => path === "/api/projects/p1/sessions?state=all").length,
    2,
    "a broken background stream did not reconcile the list",
  );
  assert.deepEqual(streams, [
    "/api/sessions/background/runs/run-background/events?after=0&statusOnly=1",
    "/api/sessions/background/runs/run-background/events?after=0&statusOnly=1",
  ], "the still-active run was not followed again");
  assert.deepEqual(handle.state.sessionRuns, {
    background: { id: "run-background", status: "running" },
  }, "the row lost its indicator while the run is still active");
});

test("a list read that predates a run event keeps the run the event added", () => {
  const current = { background: { id: "run-new", status: "running" as const } };
  const stale = mergeListedRuns(current, [{ archivedAt: undefined, id: "background" }], {
    eventsSinceRead: true,
    settledRunIds: new Set(),
  });
  assert.deepEqual(stale, current, "a snapshot with no activeRun erased a run that started during the read");

  const fresh = mergeListedRuns(current, [{ archivedAt: undefined, id: "background" }], {
    eventsSinceRead: false,
    settledRunIds: new Set(),
  });
  assert.deepEqual(fresh, {}, "without a racing event the list is the whole truth");
});

test("a settled terminal run does not come back from an older list answer", () => {
  const merged = mergeListedRuns({}, [{
    activeRun: { id: "run-done", status: "running" as const },
    archivedAt: undefined,
    id: "s",
  }], { eventsSinceRead: false, settledRunIds: new Set(["run-done"]) });
  assert.deepEqual(merged, {});
});

test("an in-flight event's same-run status survives an older list answer", () => {
  for (const eventStatus of ["running", "queued"] as const) {
    for (const listedStatus of ["blocked", "running", "queued"] as const) {
      const current = { s: { id: "run-one", status: eventStatus } };
      const sessions = [{ activeRun: { id: "run-one", status: listedStatus }, archivedAt: undefined, id: "s" }];
      assert.deepEqual(
        mergeListedRuns(current, sessions, { eventsSinceRead: true, settledRunIds: new Set() }),
        current,
        `the list's ${listedStatus} replaced the event's newer ${eventStatus}`,
      );
      assert.deepEqual(
        mergeListedRuns(current, sessions, { eventsSinceRead: false, settledRunIds: new Set() }),
        { s: { id: "run-one", status: listedStatus } },
        "a read taken after the event is the newer truth",
      );
    }
  }
});

test("one Session's snapshot keeps the most actionable run and clears only its own", () => {
  let runs = mergeRunSnapshot({}, "s", { id: "running", status: "running" });
  runs = mergeRunSnapshot(runs, "s", { id: "queued", status: "queued" });
  assert.deepEqual(runs, { s: { id: "running", status: "running" } }, "a queued message hid the executing turn");
  runs = mergeRunSnapshot(runs, "s", { id: "blocked", status: "blocked" });
  assert.deepEqual(runs, { s: { id: "blocked", status: "blocked" } }, "blocked is the most actionable state");
  runs = mergeRunSnapshot(runs, "s", { id: "other", status: "completed" });
  assert.deepEqual(runs, { s: { id: "blocked", status: "blocked" } }, "another run's end cleared this row");
  runs = mergeRunSnapshot(runs, "s", { id: "blocked", status: "completed" });
  assert.deepEqual(runs, {}, "the row's own terminal event did not clear it");
});
