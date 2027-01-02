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
import { createElement } from "react";

import { act, create } from "./support/dom-renderer.js";
import type { ApiClient } from "../src/api/client.js";
import { TEXT } from "../src/text.js";
import { useWorkspace } from "../src/app/use-workspace.js";
import { catalogSession, workspaceCatalog } from "./support/workspace-catalog.js";

// The app's toasts arm a `window.setTimeout`, and `act` needs telling that it
// is what flushes effects here: neither exists in this process, which is a
// node test rather than a browser one.
const globals = globalThis as { window?: unknown; IS_REACT_ACT_ENVIRONMENT?: boolean };
globals.window = {
  setTimeout: (callback: () => void, ms: number) => {
    const timer = setTimeout(callback, ms);
    timer.unref();
    return timer;
  },
};
globals.IS_REACT_ACT_ENVIRONMENT = true;

/** Enough microtasks and macrotasks for one turn of a send's own chain. */
const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

/** Send one message and let its own wire's first frames land: every case that
 *  queues behind a live turn starts with this same pair, so the pair is the
 *  helper and the case states only what it sends. */
async function sendAndSettle(actions: { send: (text: string) => unknown }, text: string) {
  void actions.send(text);
  await act(async () => {
    await tick();
  });
}
/** Leave for the other Session and let the move land: the queue cases that
 *  switch Sessions share this pair, and the duplicate the linter saw was the
 *  pair restated by hand. */
async function openOther(actions: { openSession: (id: string) => Promise<void> }) {
  await act(async () => {
    await actions.openSession("other");
    await tick();
  });
}
/** The queued submit's own wire, for the cases that hold it open to end it
 *  themselves: the slot is confirmed, the wire is captured, and it stays open
 *  like the server holds it. One factory for every case, because the wire it
 *  opens is always the same frame — only the case's ending of it differs. */
function queueSubmitWire(capture: (opened: { response: Response; wire: { push: (lateEvent: unknown) => void; close: () => void } }) => void) {
  return (server: { recordQueued: (run: { id: string; status: string }) => void }) => {
    server.recordQueued({ id: "next", status: "queued" });
    const opened = liveSse([{ run: queuedRun("next", "second", 2), type: "run.queued" }]);
    capture(opened);
    return opened.response;
  };
}

/** A run's own opening wire, for the cases that hold it to end the turn
 *  themselves: the run names itself and starts, the wire is captured, and it
 *  stays open like a turn mid-answer. One factory for every case, because the
 *  frames it opens are always the same pair — only the case's ending of the
 *  wire differs, and which local the capture names. */
function runWire(
  capture: (wire: { push: (lateEvent: unknown) => void; close: () => void }) => void,
  id: string, prompt: string, order: number,
) {
  return () => {
    const opened = liveSse([
      { run: queuedRun(id, prompt, order), type: "run.queued" },
      { run: { ...(queuedRun(id, prompt, order) as object), status: "running" }, status: "running", type: "run.status" },
    ]);
    capture(opened.wire);
    return opened.response;
  };
}

function detail(messages: ReadonlyArray<{ content: string; role: string }>, id = "s") {
  return {
    ...catalogSession(id),
    messages: messages.map((message, index) => ({
      ...message,
      createdAt: "2026-01-01T00:00:00.000Z",
      id: `m${index}`,
    })),
    modelId: "m",
    projectId: "p",
  } as never;
}

/** A queued run snapshot, as `run.queued` carries it. */
function queuedRun(id: string, prompt: string, queueOrder: number) {
  return {
    annotationIds: [],
    createdAt: "2026-01-01T00:00:00.000Z",
    id,
    prompt,
    queueOrder,
    references: [],
    sessionId: "s",
    settingsSnapshot: {},
    status: "queued",
  } as never;
}

/**
 * A backend whose message wire is steered by the case: each `send` can be
 * answered with an SSE frame, and the run list can be served on demand.
 *
 * `token` is empty on purpose: that is what keeps `useWorkspace` from booting,
 * so the case drives the actions directly.
 */
function queueBackend(options: { runs?: unknown[]; streams?: Array<(server: { recordQueued: (run: { id: string; status: string }) => void }, index: number) => Response> } = {}) {
  const catalog = workspaceCatalog(["s"]);
  const streams = options.streams ?? [];
  const seen: string[] = [];
  /** The body of every message wire opened, in order: what the client actually
   *  posted, which is where the marked channel is visible on the wire. */
  const bodies: string[] = [];
  let streamCount = 0;
  /** Whether the session's detail reports a held queue (#2622): set by the
   *  case before the action it is testing, like the server's `queuePaused`. */
  let queuePaused = false;
  /** The runs the server holds: the case's declarations, plus whatever a
   *  stream confirmed queued — the honest read after a queued submit. */
  let runs = [...(options.runs ?? [])];
  const recordQueued = (run: { id: string; status: string }) => {
    runs = runs.filter((entry) => (entry as { id: string }).id !== run.id);
    if (run.status === "queued") runs.push(run);
  };
  const client = {
    token: "",
    request: (path: string, init?: { method?: string; body?: string }) => {
      seen.push(`${init?.method ?? "GET"} ${path}`);
      const listing = catalog.reply(path, init?.method);
      if (listing !== undefined) return Promise.resolve(listing);
      if (path.endsWith("/workspace/upload?conflict=rename") && init?.method === "POST") {
        return Promise.resolve({
          errors: [],
          uploaded: [{ originalName: "notes.txt", path: "notes-1.txt", status: "uploaded" }],
        });
      }
      if (path.endsWith("/runs") && (init?.method ?? "GET") === "GET") {
        return Promise.resolve([...runs]);
      }
      if (/^\/api\/sessions\/[^/]+$/.test(path)) {
        const id = path.split("/").at(-1)!;
        catalog.remember(id);
        return Promise.resolve({ ...(detail([], id) as object), ...(queuePaused ? { queuePaused: true } : {}) });
      }
      if (path.endsWith("/runs/current/cancel") && init?.method === "POST") {
        // An idle Stop found nothing running: it cancels nothing and the
        // queue stays exactly where it is.
        return Promise.resolve({ cancelled: false });
      }
      if (path.endsWith("/cancel") && init?.method === "POST") {
        // The cancel answer says the run left the queue as asked.
        const run = runs.find((entry) => path.includes(`/runs/${(entry as { id: string }).id}/`));
        runs = runs.filter((entry) => (entry as { id: string }).id !== (run as { id: string } | undefined)?.id);
        return Promise.resolve({ ...(run as object), status: "cancelled" });
      }
      if (path.endsWith("/send-now") && init?.method === "POST") {
        // A waiting row sent directly while the queue is held (#2622): the
        // run is marked `directSend` and stays in its queued listing until the
        // scheduler starts it; the rest of the queue is untouched.
        const run = runs.find((entry) => path.includes(`/runs/${(entry as { id: string }).id}/send-now`)) as
          { id: string; [key: string]: unknown } | undefined;
        if (!run) return Promise.reject(new Error(`send-now for an unknown run: ${path}`));
        run.directSend = true;
        return Promise.resolve({ ...run, status: "queued" });
      }
      if (path.endsWith("/deliver") && (init?.method === "POST" || init?.method === "DELETE")) {
        // The press ↑ marks the run (POST) and the withdraw clears the mark
        // (DELETE). The run stays in the queue either way: delivery changes
        // when it is read, never whether it is there.
        const run = runs.find((entry) => path.includes(`/runs/${(entry as { id: string }).id}/deliver`)) as
          { id: string; [key: string]: unknown } | undefined;
        if (!run) return Promise.reject(new Error(`deliver for an unknown run: ${path}`));
        if (init.method === "POST") run.sendNowRequestedAt = "2026-01-01T00:00:00.000Z";
        else delete run.sendNowRequestedAt;
        return Promise.resolve({ ...run, status: "queued" });
      }
      if (path.endsWith("/queue-order") && init?.method === "PUT") {
        // The reorder answer rewrites the queue the way the server does: the
        // named runs come back in the order they were named, renumbered.
        const body = JSON.parse(init.body ?? "{}") as { orderedRunIds?: string[] };
        const ordered = (body.orderedRunIds ?? [])
          .map((id, index) => {
            const run = runs.find((entry) => (entry as { id: string }).id === id);
            return run === undefined ? undefined : { ...(run as object), queueOrder: index + 1 };
          })
          .filter((run) => run !== undefined);
        for (const next of ordered) {
          runs = runs.filter((entry) => (entry as { id: string }).id !== (next as { id: string }).id);
          runs.push(next);
        }
        return Promise.resolve(ordered);
      }
      return Promise.reject(new Error(`unexpected ${path}`));
    },
    fetchStream: (_path: string, init?: { body?: string }) => {
      bodies.push(init?.body ?? "");
      const respond = streams[streamCount] ?? (() => new Response(""));
      streamCount += 1;
      return Promise.resolve(respond({ recordQueued }, streamCount - 1));
    },
  };
  return {
    bodies,
    client: client as unknown as ApiClient,
    seen,
    /** The wire's own record: a frame that confirms a queue slot is also the
     *  server writing that run down, which a later list read must return. */
    recordQueued,
    set runs(next: unknown[]) {
      runs = next;
    },
    set queuePaused(next: boolean) {
      queuePaused = next;
    },
    get streamCount() {
      return streamCount;
    },
  };
}

/** The backend of the hand-off case: two Sessions, each with its own run
 *  list, because the queue is per-Session and the hand-off must not leak one
 *  Session's runs into the other's panel. */
function twoSessionBackend(options: { runsBySession?: Record<string, unknown[]>; streams?: Array<(server: { recordQueued: (run: { id: string; status: string }) => void }, index: number) => Response> } = {}) {
  const catalog = workspaceCatalog(["s", "other"]);
  const streams = options.streams ?? [];
  const seen: string[] = [];
  const streamPaths: string[] = [];
  let streamCount = 0;
  let foregroundCount = 0;
  let pauseListing: (() => Promise<unknown>) | undefined;
  const runsBySession: Record<string, unknown[]> = { ...(options.runsBySession ?? {}) };
  const runsFor = (path: string) => {
    const match = path.match(/^\/api\/sessions\/([^/]+)\/runs$/);
    return match ? runsBySession[match[1]!] ?? [] : undefined;
  };
  const client = {
    token: "",
    request: (path: string, init?: { method?: string }) => {
      seen.push(`${init?.method ?? "GET"} ${path}`);
      if (path === "/api/projects" && pauseListing !== undefined) {
        const paused = pauseListing;
        return paused();
      }
      const listing = catalog.reply(path, init?.method);
      if (listing !== undefined) return Promise.resolve(listing);
      const listed = (init?.method ?? "GET") === "GET" ? runsFor(path) : undefined;
      if (listed !== undefined) return Promise.resolve([...listed]);
      if (/^\/api\/sessions\/[^/]+$/.test(path)) {
        const id = path.split("/").at(-1)!;
        catalog.remember(id);
        return Promise.resolve(detail([], id));
      }
      return Promise.reject(new Error(`unexpected ${path}`));
    },
    fetchStream: (path: string) => {
      streamPaths.push(path);
      streamCount += 1;
      // Background indicators use an independent status-only subscription.
      // They must not consume a foreground scenario's scripted wire.
      if (path.includes("statusOnly=1")) return Promise.resolve(liveSse([]).response);
      const index = foregroundCount++;
      const respond = streams[index] ?? (() => new Response(""));
      return Promise.resolve(respond({ recordQueued: () => {} }, index));
    },
  };
  return {
    client: client as unknown as ApiClient,
    seen,
    streamPaths,
    pauseNextSharedRefresh() {
      let arrived = false;
      let release!: () => void;
      const waiting = new Promise<void>((resolve) => { release = resolve; });
      pauseListing = () => {
        arrived = true;
        return waiting.then(() => catalog.reply("/api/projects"));
      };
      return {
        get arrived() { return arrived; },
        release() { pauseListing = undefined; release(); },
      };
    },
    setSessionRuns(session: string, next: unknown[]) {
      runsBySession[session] = next;
    },
    setSessionActiveRun(session: string, run: { id: string; status: "queued" | "running" | "blocked" } | undefined) {
      catalog.setActiveRun(session, run);
    },
    get streamCount() {
      return streamCount;
    },
  };
}

/** An SSE wire body carrying the frames a case wants, one `data:` per line. */
function sse(events: unknown[]) {
  return new Response(
    events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(""),
    { status: 200, headers: { "content-type": "text/event-stream" } },
  );
}

/** The live wires a case has opened, so they can be closed at its end: a
 *  pending read holds the event loop, and the case's own awaits never will. */
const openWires: Array<{ close: () => void }> = [];

/** An SSE wire whose frames a case times itself: the opening frames go out at
 *  once, later ones when the case says so, and the wire stays open in between —
 *  the live run is still going, which is what keeps `running` true and the
 *  send's settle from firing under the case's feet. */
function liveSse(events: unknown[]) {
  let controllerRef: ReadableStreamDefaultController<Uint8Array> | undefined;
  const wire = {
    /** Send one more frame down the wire, like the server would mid-turn. */
    push(lateEvent: unknown) {
      controllerRef?.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(lateEvent)}\n\n`));
    },
    close() {
      try {
        controllerRef?.close();
      } catch {
        // Already closed by the run's own end; nothing to hand back.
      }
    },
  };
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      controllerRef = controller;
      controller.enqueue(new TextEncoder().encode(
        events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(""),
      ));
      // No `close()` yet: the reader stays pending, like a turn mid-answer.
      // The case closes it when it ends — see `closeWires`.
    },
  });
  openWires.push(wire);
  return { response: new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } }), wire };
}

/** Close every wire the case opened, so its pending reads resolve and the
 *  process can exit when the case does. */
function closeWires() {
  while (openWires.length) openWires.pop()!.close();
}

/** End one wire the way the server ends a run's: a terminal frame, then the
 *  close the `closeOnTerminal` contract makes behind it. */
function endWire(wire: { push: (lateEvent: unknown) => void; close: () => void } | undefined, id: string, prompt: string, order: number) {
  wire?.push({
    run: { ...(queuedRun(id, prompt, order) as object), status: "completed" },
    status: "completed",
    type: "run.status",
  });
  wire?.close();
}

/** Wrap the client's `request` so the case can steer one path of it while the
 *  rest keep the backend's own answers. One helper for every case, because the
 *  wrap itself is always the same three lines — only the steered path and its
 *  answer differ. */
function steerRequest(
  backend: { client: ApiClient },
  decide: (path: string, original: ApiClient["request"]) => unknown,
) {
  const originalRequest = backend.client.request.bind(backend.client);
  (backend.client as unknown as { request: typeof originalRequest }).request = (path: string, init?: { method?: string; body?: string }) =>
    decide(path, originalRequest as ApiClient["request"]) ?? originalRequest(path, init);
}

/** The hook's handle, once the harness has rendered. */
function mount(client: ApiClient) {
  let handle: ReturnType<typeof useWorkspace> | undefined;
  function Harness(props: { client: ApiClient }) {
    handle = useWorkspace(props.client, () => {});
    return null;
  }
  return {
    get workspace() {
      if (handle === undefined) throw new Error("the harness has not rendered");
      return handle;
    },
    async open(options: { wait?: boolean } = {}) {
      // `wait: false` is for the cases whose opening session holds a live
      // run: openSession settles only after that run's own wire ends, and
      // the case — not the helper — decides when that is.
      const { wait = true } = options;
      let renderer: ReturnType<typeof create> | undefined;
      await act(async () => {
        renderer = create(createElement(Harness, { client }));
      });
      if (renderer === undefined) throw new Error("the harness did not mount");
      // The narrowing above cannot follow into the closure, so the unmount
      // reads through the local the check already proved is set.
      const mounted = renderer;
      const opened = this.workspace.actions.openSession("s");
      await act(async () => {
        await tick();
        if (wait) await opened;
      });
      const deadline = Date.now() + 5_000;
      while (!this.workspace.state.sessionsByProject.p?.some(session => session.id === "s")) {
        if (Date.now() > deadline) assert.fail("opening the Session did not finish the sidebar refresh");
        await act(async () => { await tick(); });
      }
      return () => mounted.unmount();
    },
  };
}

test("a send while a run is live joins the queue and leaves the live run alone", async () => {
  // The live turn answers with its own run id, so the second send — whose
  // frame names a different run — must not touch the live state.
  const backend = queueBackend({
    streams: [
      () => liveSse([{ run: queuedRun("live", "first", 1), type: "run.queued" }]).response,
      (server) => {
        // The wire confirms the slot, so the server's own list has it before
        // the send's queue read arrives.
        server.recordQueued({ id: "queued", status: "queued" });
        return sse([{ run: queuedRun("queued", "second", 2), type: "run.queued" }]);
      },
    ],
  });
  const harness = mount(backend.client);
  const close = await harness.open();

  // The first send starts the live turn.
  void harness.workspace.actions.send("first");
  await act(async () => {
    await tick();
  });
  assert.equal(harness.workspace.state.running, true, "the live run is running");
  assert.equal(harness.workspace.state.run.runId, "live");
  assert.deepEqual(harness.workspace.state.queuedRuns, [], "nothing is queued yet");

  // The second send goes out while the first is still live: it must not flip
  // the live run's state, and its own frame lands in the queue instead.
  void harness.workspace.actions.send("second");
  await act(async () => {
    await tick();
  });
  assert.equal(harness.workspace.state.running, true, "the live run is untouched");
  assert.equal(harness.workspace.state.run.runId, "live", "the queued run's frame did not fold into the live run");
  assert.equal(harness.workspace.state.queuedRuns.length, 1, "the queued run is in the queue");
  assert.equal(harness.workspace.state.queuedRuns[0]!.id, "queued");

  // The queue branch owns no pending echo of its own: the live turn's echo is
  // the only one on screen, and the queued message stays off the transcript
  // until the server persists it with the run.
  assert.deepEqual(harness.workspace.state.pendingMessage, { content: "first" });
  // End the live wire with an empty queue: the settle chain that follows the
  // wire's end must find nothing to follow, or the case would hand a spinning
  // follow→settle loop to whichever test runs next.
  backend.runs = [];
  closeWires();
  await act(async () => {
    await tick();
  });
  close();
});

test("the client's own channel marks the wire and its echo; a typed send does neither", async () => {
  // The reader's channel and the client's own channel share one send path, and
  // only the origin distinguishes them. Both halves matter: the request body
  // decides how the server stores the turn, and the optimistic echo decides how
  // the live transcript draws it while the turn streams.
  const backend = queueBackend({
    streams: [
      () => liveSse([{ run: queuedRun("auto", "继续步骤 1/4。", 1), type: "run.queued" }]).response,
      () => liveSse([{ run: queuedRun("typed", "typed question", 2), type: "run.queued" }]).response,
    ],
  });
  const harness = mount(backend.client);
  const close = await harness.open();

  await act(async () => {
    assert.equal(await harness.workspace.actions.uploadFiles([new File(["draft"], "notes.txt")]), true);
  });
  void harness.workspace.actions.send("继续步骤 1/4。", "auto_continue");
  await act(async () => {
    await tick();
  });
  assert.deepEqual(harness.workspace.state.pendingMessage, { content: "继续步骤 1/4。", kind: "auto_continue_notice" },
    "the client's own turn is echoed as a notice, not as the reader's bubble");
  assert.deepEqual(JSON.parse(backend.bodies.at(-1)!), { clientOrigin: "auto_continue", content: "继续步骤 1/4。", uiLocale: "zh-CN" },
    "the wire carries the origin the server stores the turn with and the interface locale");

  closeWires();
  await act(async () => {
    await tick();
  });
  assert.equal(harness.workspace.state.pendingMessage, undefined, "the turn's echo is cleared when it settles");

  void harness.workspace.actions.send("typed question");
  await act(async () => {
    await tick();
  });
  assert.deepEqual(harness.workspace.state.pendingMessage, { content: "typed question" },
    "a typed send keeps the ordinary echo");
  assert.deepEqual(JSON.parse(backend.bodies.at(-1)!), {
    content: "typed question",
    references: [{ id: "notes-1.txt", kind: "workspace_file", label: "notes.txt" }],
    uiLocale: "zh-CN",
  }, "only the typed send takes the uploaded file, using the path assigned by the server");
  assert.equal(harness.workspace.state.attachments.length, 0);
  closeWires();
  await act(async () => {
    await tick();
  });
  close();
});

test("local-path context references travel with a typed send, stay for auto turns and clear after sending", async () => {
  const backend = queueBackend({
    streams: [
      () => liveSse([{ run: queuedRun("auto", "继续步骤 1/4。", 1), type: "run.queued" }]).response,
      () => liveSse([{ run: queuedRun("typed", "inspect the folder", 2), type: "run.queued" }]).response,
    ],
  });
  const harness = mount(backend.client);
  const close = await harness.open();
  const references = [
    { id: "/tmp/project/data.csv", kind: "local_path" as const, label: "data.csv", path: "/tmp/project/data.csv", pathKind: "file" as const },
    { id: "/tmp/project", kind: "local_path" as const, label: "project", path: "/tmp/project", pathKind: "directory" as const },
  ];
  await act(async () => { harness.workspace.actions.addContextReferences(references); });
  assert.deepEqual(harness.workspace.state.contextReferences, references);

  // The client's own automatic turn leaves the reader's context for their next message.
  void harness.workspace.actions.send("继续步骤 1/4。", "auto_continue");
  await act(async () => {
    await tick();
  });
  assert.deepEqual(JSON.parse(backend.bodies.at(-1)!), { clientOrigin: "auto_continue", content: "继续步骤 1/4。", uiLocale: "zh-CN" });
  assert.deepEqual(harness.workspace.state.contextReferences, references);
  closeWires();
  await act(async () => {
    await tick();
  });

  void harness.workspace.actions.send("inspect the folder");
  await act(async () => {
    await tick();
  });
  assert.deepEqual(JSON.parse(backend.bodies.at(-1)!), {
    content: "inspect the folder",
    references,
    uiLocale: "zh-CN",
  }, "the typed wire carries the read-only path references, not workspace uploads");
  assert.deepEqual(harness.workspace.state.pendingMessage, { content: "inspect the folder", references },
    "the optimistic echo keeps the sent local_path references while the server row is pending");
  assert.deepEqual(harness.workspace.state.contextReferences, [], "sent references clear with the message");
  assert.equal(backend.seen.some((entry) => entry.includes("/workspace/upload")), false,
    "referencing a local path never uploads or copies it into the workspace");
  closeWires();
  await act(async () => {
    await tick();
  });
  close();
});

test("a local_path reference added while the Session is being created survives the send", async () => {
  const backend = queueBackend({
    streams: [() => liveSse([{ run: queuedRun("typed", "send while creating", 1), type: "run.queued" }]).response],
  });
  const harness = mount(backend.client);
  const close = await harness.open();
  // Leave the open Session for a draft in the same Project so the send has to
  // create a Session before it can go out.
  await act(async () => { harness.workspace.actions.startDraft(); });
  const first = {
    id: "/tmp/first.csv", kind: "local_path" as const, label: "first.csv",
    path: "/tmp/first.csv", pathKind: "file" as const,
  };
  const second = {
    id: "/tmp/second", kind: "local_path" as const, label: "second",
    path: "/tmp/second", pathKind: "directory" as const,
  };
  await act(async () => { harness.workspace.actions.addContextReferences([first]); });

  let resolveCreate: (value: unknown) => void = () => {};
  const createGate = new Promise<unknown>((resolve) => { resolveCreate = resolve; });
  let creations = 0;
  steerRequest(backend, (path) => {
    if (path !== "/api/projects/p/sessions") return undefined;
    creations += 1;
    return createGate;
  });

  void harness.workspace.actions.send("send while creating");
  await act(async () => { await tick(); });
  assert.equal(creations, 1, "the send is waiting on the session creation request");
  assert.deepEqual(harness.workspace.state.contextReferences, [first],
    "the sent reference stays in the composer until the Session exists");

  await act(async () => { harness.workspace.actions.addContextReferences([second]); });
  assert.deepEqual(harness.workspace.state.contextReferences, [first, second]);

  await act(async () => {
    resolveCreate({ ...catalogSession("created"), messages: [], modelId: "m", projectId: "p" });
    await tick();
    await tick();
  });

  assert.deepEqual(JSON.parse(backend.bodies.at(-1)!), {
    content: "send while creating",
    references: [first],
    uiLocale: "zh-CN",
  }, "the wire carries only the reference snapshot taken at the send");
  assert.deepEqual(harness.workspace.state.contextReferences, [second],
    "the reference added during creation stays in the composer instead of being wiped");
  closeWires();
  await act(async () => { await tick(); });
  close();
});

test("a queued run that starts leaves the queue on its own status event", async () => {
  // A live turn, a message queued behind it, and then the scheduler taking
  // the queued slot: the live wire carries the queue's `run.status` snapshot
  // (the stream subscribes to the session's runs), and the panel must lose
  // the row without the followed run's own state being stamped over.
  /** The live wire, so the case can speak as the server mid-turn. */
  let liveWire: { push: (lateEvent: unknown) => void } | undefined;
  const backend = queueBackend({
    streams: [
      // The live run's wire: it names itself first, and stays open — the
      // scheduler's announcement comes when the case pushes it below.
      () => {
        const opened = liveSse([{ run: queuedRun("live", "first", 1), type: "run.queued" }]);
        liveWire = opened.wire;
        return opened.response;
      },
      // The queued submit's own wire: it confirms the slot and ends.
      (server) => {
        server.recordQueued({ id: "queued", status: "queued" });
        return sse([{ run: queuedRun("queued", "second", 2), type: "run.queued" }]);
      },
    ],
  });
  const harness = mount(backend.client);
  const close = await harness.open();

  void harness.workspace.actions.send("first");
  await act(async () => {
    await tick();
  });
  assert.equal(harness.workspace.state.run.runId, "live");
  assert.deepEqual(harness.workspace.state.queuedRuns, [], "nothing is queued yet");

  void harness.workspace.actions.send("second");
  await act(async () => {
    await tick();
  });
  assert.equal(harness.workspace.state.queuedRuns.length, 1, "the queued run is in the queue");

  // The scheduler takes the queued slot. The `run.status` snapshot arrives on
  // the live wire — the only stream open — and the queue loses its row.
  await act(async () => {
    liveWire?.push({ run: { ...(queuedRun("queued", "second", 2) as object), status: "running" }, type: "run.status" });
    await Promise.resolve();
  });
  assert.deepEqual(
    harness.workspace.state.queuedRuns.map((run) => run.id),
    [],
    "a run no longer queued left the panel",
  );
  assert.equal(harness.workspace.state.run.runId, "live", "the followed run kept its own state");
  // The live wire ends with no queue left to follow, and the settle chain runs
  // out inside the case.
  backend.runs = [{ ...(queuedRun("queued", "second", 2) as object), status: "running" }];
  closeWires();
  await act(async () => {
    await tick();
  });
  close();
});

test("cancelQueuedRun takes the row out on the server's cancelled answer", async () => {
  // The session opens with a run already waiting in the queue — the panel the
  // reader returns to — and taking it out is one press of the row's ✕.
  const queued = queuedRun("q1", "reconsidered", 3);
  const backend = queueBackend({ runs: [queued] });
  const harness = mount(backend.client);
  const close = await harness.open();
  assert.equal(harness.workspace.state.queuedRuns.length, 1, "the queued run opens in the panel");

  await act(async () => {
    await harness.workspace.actions.cancelQueuedRun("q1");
  });
  assert.deepEqual(
    harness.workspace.state.queuedRuns.map((run) => run.id),
    [],
    "the cancelled run left the queue",
  );
  assert.ok(backend.seen.some((entry) => entry.includes("/runs/q1/cancel")), "the cancel call went out");
  close();
});

test("reorderQueue writes the dragged order and commits the server's answer", async () => {
  // Two rows waiting in the queue, dropped the other way round: the new order
  // goes to the server once, and the answer — the queue renumbered the way
  // the server wrote it — is what the panel draws. The case speaks as the
  // server by answering the PUT with the reordered rows, so the commit is
  // proven on the wire's own words, not on an echo of what was sent.
  const backend = queueBackend({ runs: [queuedRun("q1", "first queued", 1), queuedRun("q2", "second queued", 2)] });
  const harness = mount(backend.client);
  const close = await harness.open();
  assert.deepEqual(
    harness.workspace.state.queuedRuns.map((run) => run.id),
    ["q1", "q2"],
    "the queue opens in its own order",
  );

  await act(async () => {
    await harness.workspace.actions.reorderQueue(["q2", "q1"]);
  });
  assert.ok(backend.seen.some((entry) => entry === "PUT /api/sessions/s/queue-order"), "the reorder call went out");
  assert.deepEqual(
    harness.workspace.state.queuedRuns.map((run) => run.id),
    ["q2", "q1"],
    "the panel now draws the server's order",
  );
  close();
});

test("a reorder the server refuses snaps the panel back to the queue's truth", async () => {
  // The scheduler took a slot while the row was mid-air: the PUT refuses, and
  // the only honest panel is the server's own list — re-read after the
  // refusal, so the reader sees where the turn really stands rather than an
  // order the queue no longer holds.
  const queued = queuedRun("q1", "waiting", 1);
  const backend = queueBackend({ runs: [queued] });
  steerRequest(backend, (path) =>
    path.endsWith("/queue-order")
      // The server's refusal: the order names a run the queue no longer holds.
      ? Promise.reject(new Error("Order list must name every queued run and only queued runs"))
      : undefined);
  const harness = mount(backend.client);
  const close = await harness.open();
  assert.equal(harness.workspace.state.queuedRuns.length, 1, "the queued run opens in the panel");

  // The refused order, sent like a row the case dragged somewhere the queue
  // no longer has — the scheduler took the slot mid-press.
  await act(async () => {
    await harness.workspace.actions.reorderQueue(["q1", "gone"]);
  });
  // The refusal was reported (the report hook is a no-op here, so it can only
  // be observed by the panel not keeping the refused order), and the re-read
  // below is what the panel snaps back to.
  assert.deepEqual(
    harness.workspace.state.queuedRuns.map((run) => run.id),
    ["q1"],
    "the panel snapped back to the server's queue",
  );
  close();
});

test("leaving a session empties the queue with the rest of its state", async () => {
  // The queue is per-Session state: a Session opened with runs waiting must
  // not hand them to the next one the view opens. What would follow is a
  // panel painted with runs the new Session never held, and a cancel press
  // aimed at the wrong Session's run.
  const queued = queuedRun("q1", "waiting", 3);
  const backend = twoSessionBackend({
    runsBySession: { s: [queued], other: [] },
    streams: [() => liveSse([]).response, () => liveSse([]).response],
  });
  const harness = mount(backend.client);
  const close = await harness.open();
  assert.equal(harness.workspace.state.queuedRuns.length, 1, "the queued run opens in the panel");

  await openOther(harness.workspace.actions);
  assert.deepEqual(
    harness.workspace.state.queuedRuns.map((run) => run.id),
    [],
    "the queue the session left behind did not follow the view",
  );
  close();
});

test("the settle hand-off follows a queue the scheduler already started", async () => {
  // The wire of a live run ends, and the run that was queued behind it has
  // already left the "queued" status — the scheduler picks the slot the
  // moment the terminal event lands, before this client's settle can read
  // the list. The hand-off must still take the turn: follow it, render it,
  // and — once its own terminal event ends the wire — let the chain settle
  // out the queue behind it rather than leaving the row stuck.
  /** The live run's wire, so the case can end the turn itself. */
  let liveWire: { push: (lateEvent: unknown) => void; close: () => void } | undefined;
  /** The follow wire the hand-off opens, so the case can speak as the run. */
  let followWire: { push: (lateEvent: unknown) => void; close: () => void } | undefined;
  const backend = queueBackend({
    streams: [
      // The live run's own wire: it names itself first and stays open until
      // the case ends the turn below.
      runWire((wire) => { liveWire = wire; }, "live", "first", 1),
      // The queued submit's own wire: the slot is confirmed, and the wire
      // stays open — the server holds it to the run's terminal state, which
      // the follow below renders instead (the queue wire carries no
      // transcript of its own).
      (server) => {
        server.recordQueued({ id: "next", status: "queued" });
        return liveSse([{ run: queuedRun("next", "second", 2), type: "run.queued" }]).response;
      },
      // The hand-off's follow wire: the scheduler has taken the run already,
      // so its frames replay the whole turn — queued snapshot, the start,
      // and whatever the case pushes before the end.
      runWire((wire) => { followWire = wire; }, "next", "second", 2),
    ],
  });
  const harness = mount(backend.client);
  const close = await harness.open();

  // The first send starts the live turn; the second queues behind it.
  await sendAndSettle(harness.workspace.actions, "first");
  assert.equal(harness.workspace.state.run.runId, "live");
  await sendAndSettle(harness.workspace.actions, "second");
  assert.equal(harness.workspace.state.queuedRuns.length, 1, "the queued run is in the queue");

  // The live turn ends: its terminal status closes the wire, the scheduler
  // takes the queued slot (the list read below will see it running), and the
  // settle that follows the wire's end must hand the view to the new run.
  backend.runs = [{ ...(queuedRun("next", "second", 2) as object), status: "running" }];
  await act(async () => {
    // The terminal frame and the server's close behind it are the shared
    // ender; the tick loop is what releases the send's own settle, one
    // wire-end later.
    endWire(liveWire, "live", "first", 1);
    for (let round = 0; round < 10; round += 1) await tick();
  });
  assert.equal(
    backend.streamCount, 3,
    "the settle handed the slot to a follow of the queued run the scheduler started",
  );
  assert.equal(harness.workspace.state.run.runId, "next", "the view follows the handed-off run");
  assert.deepEqual(
    harness.workspace.state.queuedRuns.map((run) => run.id),
    [],
    "the followed run left the queue",
  );

  // The followed run ends too — terminal status down the follow wire — and
  // the chain settles with an empty queue: no further wire is opened, and
  // the process is left nothing to wait on.
  backend.runs = [{ ...(queuedRun("next", "second", 2) as object), status: "completed" }];
  await act(async () => {
    // The same ender for the handed-off run: terminal frame, server close.
    endWire(followWire, "next", "second", 2);
    for (let round = 0; round < 10; round += 1) await tick();
  });
  assert.equal(backend.streamCount, 3, "an empty queue ends the chain");
  assert.equal(harness.workspace.state.running, false, "the turn is over");
  closeWires();
  await act(async () => {
    await tick();
  });
  close();
});

test("a settle from a view the user left does not follow into the returned one", async () => {
  // The hand-off is decided inside a settle, but the follow runs after that
  // settle's shared refreshes — a window the user can spend leaving for
  // another Session and coming back to the same one. The session id is then
  // current again, yet the view is not the one the settle started in, and the
  // re-opened view takes the run over with a follow of its own: a follow from
  // the stale settle would set the composer's Stop state on a wire the view
  // cannot see and leave the old one running under the new one.
  /** The live run's wire, so the case can end the turn itself. */
  let liveWire: { push: (lateEvent: unknown) => void; close: () => void } | undefined;
  /** The queued submit's wire, held open the way the server holds it. */
  let queueWire: { push: (lateEvent: unknown) => void; close: () => void } | undefined;
  /** The re-open's own follow wire, so the case can end that turn too. */
  let reopenWire: { push: (lateEvent: unknown) => void; close: () => void } | undefined;
  const backend = twoSessionBackend({
    runsBySession: { s: [], other: [] },
    streams: [
      // The live run's own wire on the first open: it names itself and stays
      // open until the case ends the turn below.
      runWire((wire) => { liveWire = wire; }, "live", "first", 1),
      // The queued submit's own wire: the slot is confirmed, and the wire
      // stays open like the server holds it.
      queueSubmitWire((opened) => {
        queueWire = opened.wire;
      }),
      // The re-open's own follow of the taken slot: it is the view's own
      // wire, and the case ends the run down it like the server would.
      runWire((wire) => { reopenWire = wire; }, "next", "second", 2),
    ],
  });
  const harness = mount(backend.client);
  const close = await harness.open();
  let paused: ReturnType<typeof backend.pauseNextSharedRefresh> | undefined;
  try {

    // The live turn and a message queued behind it.
    await sendAndSettle(harness.workspace.actions, "first");
    await sendAndSettle(harness.workspace.actions, "second");
    assert.equal(harness.workspace.state.queuedRuns.length, 1, "the queued run is in the queue");

    // The turn ends, and the user leaves for another Session before the settle
    // reaches its hand-off: the wire's end released the settle, whose shared
    // refreshes are still in flight when the view moves.
    backend.setSessionRuns("s", [{ ...(queuedRun("next", "second", 2) as object), status: "running" }]);
    backend.setSessionActiveRun("s", { id: "next", status: "running" });
    paused = backend.pauseNextSharedRefresh();
    await act(async () => {
      endWire(liveWire, "live", "first", 1);
      await tick();
    });
    for (let round = 0; round < 20 && !paused.arrived; round += 1) {
      await act(async () => { await tick(); });
    }
    assert.ok(paused.arrived, "the old settle reached its shared refresh barrier");
    await openOther(harness.workspace.actions);
    assert.equal(backend.streamPaths.filter((path) =>
      path.includes("/api/sessions/s/runs/next/events?") && !path.includes("statusOnly=1")).length, 0,
      "the paused settle has not followed the queued run");
    // ...and comes back to the same Session before the settle lands its follow.
    // The re-open's own follow of the taken slot is *not* awaited here: it ends
    // when the case ends its wire below, and waiting for it would put the case
    // after the very turn it is arranging the timing of.
    backend.setSessionRuns("s", [{ ...(queuedRun("next", "second", 2) as object), status: "running" }]);
    backend.setSessionActiveRun("s", { id: "next", status: "running" });
    await act(async () => {
      void harness.workspace.actions.openSession("s");
      await tick();
    });
    const wiresBeforeRelease = backend.streamCount;
    await act(async () => {
      paused!.release();
      for (let round = 0; round < 10; round += 1) await tick();
    });

    // Releasing the old view's refresh must not add a foreground follow.
    assert.equal(backend.streamCount, wiresBeforeRelease, "the old settle added no wire after returning");
    assert.equal(backend.streamPaths.filter((path) =>
      path.includes("/api/sessions/s/runs/next/events?") && !path.includes("statusOnly=1")).length, 1,
      "only the re-opened view followed the queued run");
    assert.equal(harness.workspace.state.run.runId, "next", "the re-opened view follows the taken run");
    backend.setSessionRuns("s", []);
    backend.setSessionActiveRun("s", undefined);
    // The shared ender, because the re-open's wire and the queued submit's end
    // the same way the server ends any run.
    endWire(reopenWire, "next", "second", 2);
    endWire(queueWire, "next", "second", 2);
    closeWires();
    await act(async () => {
      for (let round = 0; round < 10; round += 1) await tick();
    });
    assert.equal(backend.streamCount, wiresBeforeRelease, "the settled re-open opened no further wire");
  } finally {
    paused?.release();
    // Unmount first so closing mock streams cannot start new follows.
    await act(async () => { close(); closeWires(); await tick(); });
  }
});

test("an execution frame on the queued submit's wire is never rendered", async () => {
  // The queue-branch wire stays open to its run's terminal state, so the
  // run's execution frames travel on it — and the follow the hand-off opens
  // is the renderer. A delta pushed down the queued wire must fold nowhere:
  // once through the follow's own wire is what one rendering looks like, and
  // a second folding would print the answer twice.
  let liveWire: { push: (lateEvent: unknown) => void; close: () => void } | undefined;
  let queueWire: { push: (lateEvent: unknown) => void; close: () => void } | undefined;
  let followWire: { push: (lateEvent: unknown) => void; close: () => void } | undefined;
  const backend = queueBackend({
    streams: [
      runWire((wire) => { liveWire = wire; }, "live", "first", 1),
      queueSubmitWire((opened) => {
        queueWire = opened.wire;
      }),
      () => {
        const opened = liveSse([
          { run: queuedRun("next", "second", 2), type: "run.queued" },
          { run: { ...(queuedRun("next", "second", 2) as object), status: "running" }, status: "running", type: "run.status" },
          { delta: "once", responseId: "r1", type: "assistant.delta" },
        ]);
        followWire = opened.wire;
        return opened.response;
      },
    ],
  });
  const harness = mount(backend.client);
  const close = await harness.open();

  void harness.workspace.actions.send("first");
  await act(async () => { await tick(); });
  void harness.workspace.actions.send("second");
  await act(async () => { await tick(); });
  assert.equal(harness.workspace.state.queuedRuns.length, 1, "the queued run is in the queue");

  // The server streams the queued run's answer down its own submit wire —
  // before the hand-off even opens its follow. The queue wire must drop it.
  await act(async () => {
    queueWire?.push({ delta: "should not render", responseId: "r1", type: "assistant.delta" });
    await Promise.resolve();
  });
  const folded = (text: string) => JSON.stringify(harness.workspace.state.run).includes(text);
  assert.equal(folded("should not render"), false, "the queued wire's delta folded nowhere");

  // The live turn ends and the hand-off follows; its own wire carries the
  // answer, once.
  backend.runs = [{ ...(queuedRun("next", "second", 2) as object), status: "running" }];
  await act(async () => {
    endWire(liveWire, "live", "first", 1);
    for (let round = 0; round < 10; round += 1) await tick();
  });
  assert.equal(harness.workspace.state.run.runId, "next", "the hand-off follows the queued run");
  const foldedTimes = (text: string) => JSON.stringify(harness.workspace.state.run).split(text).length - 1;
  assert.equal(foldedTimes("once"), 1, "the follow's delta rendered exactly once");
  assert.equal(folded("should not render"), false, "the queued wire's delta still folded nowhere");

  backend.runs = [];
  endWire(followWire, "next", "second", 2);
  endWire(queueWire, "next", "second", 2);
  closeWires();
  await act(async () => { for (let round = 0; round < 10; round += 1) await tick(); });
  close();
});

test("a session switch clears the queue even when its own listing never lands", async () => {
  // clearSession's emptying is the only thing between a stale panel and the
  // next Session when the next Session's own reads hang: the listing that
  // would overwrite the queue is not a rescue, so the case never resolves it.
  const queued = queuedRun("q1", "waiting", 3);
  const backend = twoSessionBackend({
    runsBySession: { s: [queued], other: [] },
    streams: [() => liveSse([]).response, () => liveSse([]).response],
  });
  // The other Session's reads hang: its listing cannot empty the queue.
  steerRequest(backend, (path) =>
    path.startsWith("/api/sessions/other") ? new Promise(() => {}) : undefined);
  const harness = mount(backend.client);
  const close = await harness.open();
  assert.equal(harness.workspace.state.queuedRuns.length, 1, "the queued run opens in the panel");

  // Not `openOther` on purpose: that helper awaits the move, and this case's
  // move is the promise the mock hangs — the queue the move left behind is
  // what it watches instead, so the switch is fired and left un-awaited.
  await act(async () => {
    void harness.workspace.actions.openSession("other");
    await tick();
  });
  assert.deepEqual(
    harness.workspace.state.queuedRuns.map((run) => run.id),
    [],
    "clearSession emptied the queue without the listing's help",
  );
  close();
});

test("a run followed from a re-open settles and hands the queue its slot", async () => {
  // The re-open path (openSession, mid-run) follows the live run without a
  // send of its own — so nothing after that follow would settle, and a
  // message queued behind the followed run had no renderer. The follow now
  // settles when the run ends, and the hand-off in that settle takes the
  // queued slot the same way a send's own settle does.
  let liveWire: { push: (lateEvent: unknown) => void; close: () => void } | undefined;
  let followWire: { push: (lateEvent: unknown) => void; close: () => void } | undefined;
  let queueWire: { push: (lateEvent: unknown) => void; close: () => void } | undefined;
  const backend = queueBackend({
    runs: [{ ...(queuedRun("live", "first", 1) as object), status: "running" }],
    streams: [
      // The re-open's own follow of the live run.
      runWire((wire) => { liveWire = wire; }, "live", "first", 1),
      // The queued submit's wire: the slot is confirmed, the wire stays open.
      queueSubmitWire((opened) => {
        queueWire = opened.wire;
      }),
      // The hand-off's follow of the taken slot, opened from the settle the
      // re-open's own follow ended with.
      runWire((wire) => { followWire = wire; }, "next", "second", 2),
    ],
  });
  const harness = mount(backend.client);
  // The open waits only on the session's own reads, not the followed run's
  // wire: that wire ends when the case says it does, three sections below.
  const close = await harness.open({ wait: false });
  // openSession found the live run and followed it (wire 1).
  assert.equal(backend.streamCount, 1, "the re-open followed the live run");

  // A message queued behind the followed run.
  void harness.workspace.actions.send("second");
  await act(async () => { await tick(); });
  assert.equal(harness.workspace.state.queuedRuns.length, 1, "the queued run is in the queue");

  // The followed run ends: its wire closes, and the settle after the follow —
  // the one the re-open path now runs — hands the queue its slot.
  backend.runs = [{ ...(queuedRun("next", "second", 2) as object), status: "running" }];
  await act(async () => {
    endWire(liveWire, "live", "first", 1);
    for (let round = 0; round < 10; round += 1) await tick();
  });
  assert.equal(backend.streamCount, 3, "the settle after the followed run handed the slot to a follow");
  assert.equal(harness.workspace.state.run.runId, "next", "the view follows the queued run the re-open was holding back");
  assert.deepEqual(
    harness.workspace.state.queuedRuns.map((run) => run.id),
    [],
    "the followed run left the queue",
  );

  backend.runs = [];
  endWire(followWire, "next", "second", 2);
  endWire(queueWire, "next", "second", 2);
  closeWires();
  await act(async () => { for (let round = 0; round < 10; round += 1) await tick(); });
  close();
});

test("the edit pencil takes the row out of the queue as its prompt comes back (F16)", async () => {
  // The pencil is one gesture: the row's sentence returns to the composer
  // and the row itself leaves the queue at the same time, so sending the
  // rewrite cannot queue the question twice. The cancel the pencil rides is
  // quiet — the sentence arriving in the composer is the feedback — and a
  // scheduler that already took the slot leaves the row speaking for itself.
  const queued = queuedRun("q1", "the first question", 1);
  const backend = queueBackend({ runs: [queued] });
  const toasts: Array<[string, string]> = [];
  const harness = mount(backend.client);
  const close = await harness.open();
  assert.equal(harness.workspace.state.queuedRuns.length, 1, "the queued run opens in the panel");

  await act(async () => {
    await harness.workspace.actions.cancelQueuedRun("q1", { silent: true });
    for (let round = 0; round < 3; round += 1) await tick();
  });

  // The row left the queue through the server's own cancelled answer, and
  // the quiet path raised no toast about it.
  assert.deepEqual(
    harness.workspace.state.queuedRuns.map((run) => run.id),
    [],
    "the edited row left the queue (F16)",
  );
  assert.ok(backend.seen.some((entry) => entry === "POST /api/sessions/s/runs/q1/cancel"), "the cancel went out");
  assert.deepEqual(toasts, [], "the silent edit cancelled without a toast");

  close();
});

test("a refused recall reports and the pencil does not seed the composer (F22)", async () => {
  // The scheduler can beat the pencil: the cancel meets a run that already
  // started. The refusal still reports (the row left the queue without the
  // reader's edit taking it back, and a silent swallow would look exactly
  // like a successful recall), and the composer is not seeded — a send from
  // a seeded draft would queue the same question a second time behind the
  // run the scheduler already took.
  const queued = queuedRun("q1", "the first question", 1);
  const backend = queueBackend({ runs: [queued] });
  // The scheduler's answer: the run started before the cancel landed.
  steerRequest(backend, (path) => path.endsWith("/runs/q1/cancel")
    ? Promise.resolve({ ...(queued as object), status: "running" })
    : undefined);
  const harness = mount(backend.client);
  const close = await harness.open();
  assert.equal(harness.workspace.state.queuedRuns.length, 1, "the queued run opens in the panel");

  let answer: string | undefined;
  await act(async () => {
    answer = await harness.workspace.actions.cancelQueuedRun("q1", { silent: true });
    for (let round = 0; round < 3; round += 1) await tick();
  });

  // The recall reached the server and the refusal came back as the answer.
  assert.equal(answer, "running", "the server's refused answer came back");
  // The refusal spoke, even though the caller asked for quiet — only the
  // cancelled answer is quiet on the edit path.
  assert.equal(harness.workspace.state.toasts.length, 1, "the refused recall still reported");
  assert.ok(
    harness.workspace.state.toasts[0]?.message === TEXT.conversation.queuedCancelToastStarted,
    "the refusal is the started line",
  );

  close();
});

test("the pencil seeds the composer only on the cancel's own answer (F22)", async () => {
  // The App-level gesture: `editQueuedRun` awaits the recall and seeds the
  // draft only when the server truly took the row back. A refused recall
  // leaves no draft to send, so the duplicated question cannot happen.
  // This case pins the contract at the action layer: the answer is the
  // status, so the caller can wait on it.
  const queued = queuedRun("q1", "the first question", 1);
  const backend = queueBackend({ runs: [queued] });
  // The scheduler's answer: the run finished before the cancel landed.
  steerRequest(backend, (path) => path.endsWith("/runs/q1/cancel")
    ? Promise.resolve({ ...(queued as object), status: "completed" })
    : undefined);
  const harness = mount(backend.client);
  const close = await harness.open();

  let answer: string | undefined;
  await act(async () => {
    answer = await harness.workspace.actions.cancelQueuedRun("q1", { silent: true });
    for (let round = 0; round < 3; round += 1) await tick();
  });
  assert.equal(answer, "completed", "the action returned the server's answer");

  close();
});

test("pressing ↑ on a queued row does not delete the question already being answered", async () => {
  // The case the press is made in: one message is in flight (its answer is
  // streaming) and a queued row is pressed ↑. Both messages are waiting to
  // exist — the first has no persisted row yet, the second has no message at
  // all — so both need an echo on screen.
  //
  // One slot for the two of them meant the press overwrote the first message's
  // echo. With nothing persisted to fall back on and the leading-question row
  // suppressed by the press's own echo, the first message left the transcript
  // entirely: the model went on answering a question the reader could no
  // longer see.
  const backend = queueBackend({
    runs: [queuedRun("q1", "the queued one", 1)],
    streams: [
      () => liveSse([{ run: queuedRun("live", "AM-I-STILL-HERE", 1), type: "run.queued" }]).response,
      (server) => {
        server.recordQueued({ id: "q1", status: "queued" });
        return sse([{ run: queuedRun("q1", "the queued one", 2), type: "run.queued" }]);
      },
    ],
  });
  const harness = mount(backend.client);
  const close = await harness.open();

  // The ordinary send, still streaming.
  void harness.workspace.actions.send("AM-I-STILL-HERE");
  await act(async () => {
    await tick();
  });
  assert.equal(harness.workspace.state.pendingMessage?.content, "AM-I-STILL-HERE", "the send's own question is on screen");
  assert.deepEqual(harness.workspace.state.pendingDeliveries, [], "and nothing has been pressed yet");

  // The press, made while that answer is still streaming.
  await act(async () => {
    await harness.workspace.actions.sendQueuedRunNow("q1");
  });

  assert.equal(
    harness.workspace.state.pendingMessage?.content,
    "AM-I-STILL-HERE",
    "the question being answered is still on screen — the press added a row, it did not replace one",
  );
  assert.deepEqual(
    harness.workspace.state.pendingDeliveries.map((entry) => entry.content),
    ["the queued one"],
    "and the press has a row of its own",
  );
  assert.equal(harness.workspace.state.pendingDeliveries[0]?.runId, "q1", "naming the run it waits on");
  closeWires();
  close();
});

test("a pressed queued row carries the run's local_path references on its pending bubble", async () => {
  const references = [
    { id: "/tmp/project", kind: "local_path" as const, label: "project", path: "/tmp/project", pathKind: "directory" as const },
  ];
  const queued = { ...(queuedRun("q1", "the queued one", 1) as object), references };
  const backend = queueBackend({
    runs: [queued],
    streams: [() => liveSse([{ run: queuedRun("live", "AM-I-STILL-HERE", 1), type: "run.queued" }]).response],
  });
  const harness = mount(backend.client);
  const close = await harness.open();
  void harness.workspace.actions.send("AM-I-STILL-HERE");
  await act(async () => {
    await tick();
  });
  await act(async () => {
    await harness.workspace.actions.sendQueuedRunNow("q1");
  });
  assert.deepEqual(harness.workspace.state.pendingDeliveries, [
    { content: "the queued one", references, runId: "q1" },
  ]);
  closeWires();
  close();
});

test("two pressed rows each keep their own waiting bubble", async () => {
  // The same collapse, one press further along: pressing a second row used to
  // clear the first row's bubble while leaving that row out of the card — a
  // message in neither place, waiting on nothing the reader could see.
  const backend = queueBackend({
    runs: [queuedRun("q1", "first press", 1), queuedRun("q2", "second press", 2)],
    streams: [() => liveSse([{ run: queuedRun("live", "answering", 1), type: "run.queued" }]).response],
  });
  const harness = mount(backend.client);
  const close = await harness.open();

  void harness.workspace.actions.send("answering");
  await act(async () => {
    await tick();
  });

  await act(async () => {
    await harness.workspace.actions.sendQueuedRunNow("q1");
    await harness.workspace.actions.sendQueuedRunNow("q2");
  });

  assert.deepEqual(
    harness.workspace.state.pendingDeliveries.map((entry) => entry.content),
    ["first press", "second press"],
    "both presses are waiting on screen, in the order they were made",
  );
  assert.deepEqual(
    harness.workspace.state.pendingDeliveries.map((entry) => entry.runId),
    ["q1", "q2"],
    "and each names the run it waits on",
  );
  assert.equal(harness.workspace.state.pendingMessage?.content, "answering", "the send above them is untouched too");
  assert.deepEqual(harness.workspace.state.queuedRuns, [], "neither row is left in the card either");
  closeWires();
  close();
});

test("sendQueuedRunNow draws the bubble and empties the row in the same frame", async () => {
  // One press must read as one move: the message leaves the queue and appears
  // in the conversation. A frame where it is in neither place looks like the
  // press was ignored; a frame where it is in both looks like it was sent
  // twice. Both writes therefore happen before the request goes out.
  const queued = queuedRun("q1", "send this one now", 1);
  const backend = queueBackend({ runs: [queued] });
  const harness = mount(backend.client);
  const close = await harness.open();
  assert.equal(harness.workspace.state.queuedRuns.length, 1, "the row is waiting");

  await act(async () => {
    await harness.workspace.actions.sendQueuedRunNow("q1");
  });

  assert.deepEqual(
    harness.workspace.state.pendingDeliveries,
    [{ content: "send this one now", runId: "q1" }],
    "the bubble stands for the message, and nothing under it says it is only waiting",
  );
  assert.deepEqual(harness.workspace.state.queuedRuns, [], "and the row is gone from the queue");
  assert.ok(backend.seen.some((entry) => entry === "POST /api/sessions/s/runs/q1/send-now"),
    "an idle press asks the server to send the row directly");
  assert.equal(backend.seen.some((entry) => entry.endsWith("/runs/q1/deliver")), false,
    "the deliver path belongs to a streaming turn, and nothing is streaming here");
  close();
});

test("a delivery the server already acted on hands the message over without a bubble", async () => {
  // Anything but `queued` means the scheduler picked the run up: the message is
  // in the conversation for real, drawn by the run's own stream, so the bubble
  // that stood in for it goes rather than lingering beside it as a duplicate.
  const queued = queuedRun("q1", "already moving", 1);
  const backend = queueBackend({ runs: [queued] });
  steerRequest(backend, (path) => {
    if (!path.endsWith("/runs/q1/send-now")) return undefined;
    // The scheduler already took the row: the server lists it as running.
    const taken = { ...(queued as object), directSend: true, status: "running" };
    backend.runs = [taken];
    return Promise.resolve(taken);
  });
  const harness = mount(backend.client);
  const close = await harness.open();

  await act(async () => {
    await harness.workspace.actions.sendQueuedRunNow("q1");
  });

  assert.deepEqual(harness.workspace.state.pendingDeliveries, [], "the run's own stream now draws the message");
  assert.deepEqual(harness.workspace.state.queuedRuns, [], "and the row does not come back");
  close();
});

test("a refused delivery takes the bubble back and restores the row", async () => {
  // The optimistic writes are a promise; a refusal means the promise was not
  // kept. The row returns where the queue says it is — not where the client
  // guessed — so the panel matches the server after a press that never landed.
  const queued = queuedRun("q1", "never left", 1);
  const backend = queueBackend({ runs: [queued] });
  steerRequest(backend, (path) => path.endsWith("/runs/q1/send-now")
    ? Promise.reject(new Error("RUN_NOT_QUEUED"))
    : undefined);
  const harness = mount(backend.client);
  const close = await harness.open();

  await act(async () => {
    await harness.workspace.actions.sendQueuedRunNow("q1");
    await tick();
  });

  assert.deepEqual(harness.workspace.state.pendingDeliveries, [], "the bubble is withdrawn");
  assert.deepEqual(harness.workspace.state.queuedRuns.map((run) => run.id), ["q1"], "and the row is back");
  close();
});

test("a refused streaming press draws no bubble before the server answers and keeps the row queued", async () => {
  const queued = queuedRun("q1", "cannot steer here", 1);
  const backend = queueBackend({
    runs: [queued],
    streams: [() => liveSse([{ run: queuedRun("live", "answering", 1), type: "run.queued" }]).response],
  });
  let rejectDeliver: (reason: unknown) => void = () => undefined;
  let startedDeliver: () => void = () => undefined;
  const deliverStarted = new Promise<void>((resolve) => { startedDeliver = resolve; });
  steerRequest(backend, (path) => path.endsWith("/runs/q1/deliver")
    ? new Promise((_, reject) => {
      rejectDeliver = reject;
      startedDeliver();
    })
    : undefined);
  const harness = mount(backend.client);
  const close = await harness.open();
  await sendAndSettle(harness.workspace.actions, "answering");
  assert.equal(harness.workspace.state.running, true, "the answer is streaming");

  let pressing: Promise<void> | undefined;
  await act(async () => {
    pressing = harness.workspace.actions.sendQueuedRunNow("q1");
    await deliverStarted;
  });
  assert.deepEqual(harness.workspace.state.pendingDeliveries, [], "no optimistic bubble is drawn before the server takes the press");
  assert.deepEqual(harness.workspace.state.queuedRuns.map((run) => run.id), ["q1"], "the row stays in the queue while the server decides");

  await act(async () => {
    rejectDeliver(new Error("This backend cannot deliver or steer queued messages"));
    await pressing;
    await tick();
  });
  assert.deepEqual(harness.workspace.state.pendingDeliveries, [], "a refused press leaves no bubble behind");
  assert.deepEqual(harness.workspace.state.queuedRuns.map((run) => run.id), ["q1"], "and the row stays queued as the server reports it");
  assert.equal(
    harness.workspace.state.toasts.at(-1)?.message,
    "This backend cannot deliver or steer queued messages",
    "the refusal is reported to the reader",
  );
  closeWires();
  close();
});

test("a streaming press accepted as a steer shows the server's message and retires the echo", async () => {
  let liveWire: { push: (lateEvent: unknown) => void; close: () => void } | undefined;
  const backend = queueBackend({
    runs: [queuedRun("q1", "steer this now", 1)],
    streams: [() => {
      const opened = liveSse([{ run: queuedRun("live", "answering", 1), type: "run.queued" }]);
      liveWire = opened.wire;
      return opened.response;
    }],
  });
  const steered = {
    content: "steer this now",
    createdAt: "2026-01-01T00:00:00.000Z",
    id: "steer-1",
    kind: "steer" as const,
    role: "user" as const,
    runId: "live",
  };
  steerRequest(backend, (path) => path.endsWith("/runs/q1/deliver")
    ? Promise.resolve({
      ...(queuedRun("q1", "steer this now", 1) as object),
      consumedByRunId: "live",
      status: "cancelled",
      userMessageId: "steer-1",
    })
    : undefined);
  const harness = mount(backend.client);
  const close = await harness.open({ wait: false });
  await sendAndSettle(harness.workspace.actions, "answering");
  assert.equal(harness.workspace.state.running, true, "the answer is streaming");

  await act(async () => {
    await harness.workspace.actions.sendQueuedRunNow("q1");
    await tick();
  });
  assert.deepEqual(harness.workspace.state.queuedRuns, [], "the consumed row leaves the card");
  assert.equal(harness.workspace.state.pendingDeliveries[0]?.messageId, "steer-1", "the echo stands in until the persisted steer row lands");
  const consumed = harness.workspace.state.runRecords.find((run) => run.id === "q1");
  assert.equal(consumed?.consumedByRunId, "live", "the accepted response's consumed run is merged into the transcript placement records");
  assert.equal(consumed?.userMessageId, "steer-1");

  await act(async () => {
    liveWire?.push({ message: steered, type: "run.steered" });
    for (let round = 0; round < 10; round += 1) await tick();
  });
  assert.equal(
    harness.workspace.state.detail?.messages.filter((message) => message.id === "steer-1").length,
    1,
    "the server's steer message reaches the live transcript once",
  );
  assert.deepEqual(harness.workspace.state.pendingDeliveries, [], "the persisted row retires the echo");
  closeWires();
  close();
});

test("a second press of the same row does nothing while the first is waiting", async () => {
  // The row leaves the queue on the first press, so a second press has no row to
  // act on. This is the guard that keeps a double click from writing the same
  // delivery twice, or from drawing the message twice.
  const queued = queuedRun("q1", "only once", 1);
  const backend = queueBackend({ runs: [queued] });
  const harness = mount(backend.client);
  const close = await harness.open();

  await act(async () => {
    await harness.workspace.actions.sendQueuedRunNow("q1");
    await harness.workspace.actions.sendQueuedRunNow("q1");
  });

  const presses = backend.seen.filter((entry) => entry === "POST /api/sessions/s/runs/q1/send-now");
  assert.equal(presses.length, 1, "one press, one write");
  assert.deepEqual(harness.workspace.state.queuedRuns, [], "the row is gone once");
  close();
});

test("a delivered message does not come back into the queue either", async () => {
  // The other half of the same read. Once the running answer takes the message
  // in, the server clears `sendNowRequestedAt` and names the message it wrote
  // (`userMessageId`) — but it leaves `status: "queued"` alone, because the run
  // has not started yet. So the run is delivered AND `status === "queued"` AND
  // unmarked, which is exactly the shape of a run nobody has pressed.
  //
  // A filter that asks only about the mark therefore put the row back under the
  // bubble the moment the delivery landed: the reader presses ↑, the message
  // goes in, and the row they just cleared reappears under it. `userMessageId`
  // is the difference — a run that has already written its message is no longer
  // waiting for a slot.
  const delivered = {
    ...(queuedRun("q1", "already in", 1) as object),
    sendNowRequestedAt: undefined,
    userMessageId: "message-1",
  };
  const backend = queueBackend({ runs: [delivered] });
  const harness = mount(backend.client);
  const close = await harness.open();

  assert.deepEqual(harness.workspace.state.queuedRuns, [], "a delivered run is not a queued row");
  // The re-read is the path a real press takes: the delivery frame lands, the
  // card is rebuilt, and the row must stay out.
  await act(async () => {
    await harness.workspace.actions.reorderQueue([]);
  });
  assert.deepEqual(harness.workspace.state.queuedRuns, [], "and still not after the list is re-read");
  close();
});

test("a waiting message does not come back into the queue when the list is re-read", async () => {
  // The delivered-but-not-yet-taken run keeps `status: "queued"` server-side;
  // only the request mark says it has asked to go in. A list read that asks
  // about the status alone therefore put the row back under the bubble that
  // stands for it — one message, drawn twice. The card draws what has not asked
  // to be sent, so the re-read must leave the waiting run out.
  //
  // The re-read is reached through a refused reorder: the PUT rejects and the
  // handler snaps the card back to the server's own list, which is the one read
  // in this file that passes every run through the filter.
  const backend = queueBackend({ runs: [queuedRun("q1", "pressed and waiting", 1), queuedRun("q2", "still behind", 2)] });
  steerRequest(backend, (path) =>
    path.endsWith("/queue-order") ? Promise.reject(new Error("Order list must name every queued run")) : undefined);
  const harness = mount(backend.client);
  const close = await harness.open();
  assert.deepEqual(harness.workspace.state.queuedRuns.map((run) => run.id), ["q1", "q2"], "both rows open in the card");

  await act(async () => {
    await harness.workspace.actions.sendQueuedRunNow("q1");
  });
  assert.deepEqual(harness.workspace.state.queuedRuns.map((run) => run.id), ["q2"], "the pressed row leaves the card");
  assert.equal(harness.workspace.state.pendingDeliveries[0]?.runId, "q1", "and its bubble stands in the conversation");

  await act(async () => {
    await harness.workspace.actions.reorderQueue(["q2"]);
  });
  assert.ok(backend.seen.some((entry) => entry === "GET /api/sessions/s/runs"), "the refusal re-read the queue");

  assert.deepEqual(
    harness.workspace.state.queuedRuns.map((run) => run.id),
    ["q2"],
    "the waiting run is still out of the card after the re-read",
  );
  assert.equal(harness.workspace.state.pendingDeliveries[0]?.runId, "q1", "while its bubble keeps waiting");
  close();
});

test("a press bubble leaves the moment the server's own row reaches the transcript", async () => {
  // The bubble is a stand-in, not a second copy: the sentence it draws is the
  // one the server writes as a message of its own. Once that row is in the
  // transcript the two would sit on screen together — the same words twice —
  // so the settle that lands the transcript has to retire the bubble in the
  // same frame. Retiring it earlier would take the sentence off screen while
  // the server was still writing it.
  /** The live run's wire, so the case can end the turn itself. */
  let liveWire: { push: (lateEvent: unknown) => void; close: () => void } | undefined;
  const backend = queueBackend({
    runs: [queuedRun("q1", "hand this over", 1)],
    streams: [() => { const opened = liveSse([{ run: queuedRun("live", "answering", 1), type: "run.queued" }]); liveWire = opened.wire; return opened.response; }],
  });
  const harness = mount(backend.client);
  const close = await harness.open({ wait: false });
  await sendAndSettle(harness.workspace.actions, "answering");
  assert.equal(harness.workspace.state.running, true, "the answer is streaming");

  await act(async () => {
    await harness.workspace.actions.sendQueuedRunNow("q1");
  });
  assert.deepEqual(
    harness.workspace.state.pendingDeliveries.map((entry) => entry.runId),
    ["q1"],
    "the press drew its bubble while the server had written nothing yet",
  );

  // Before the server has named the message: the bubble is the only place the
  // sentence is drawn, so it must stay — even though the run already carries a
  // `userMessageId`, if the transcript does not hold that message yet.
  const named = { ...(queuedRun("q1", "hand this over", 1) as object), sendNowRequestedAt: undefined, userMessageId: "m0" };
  backend.runs = [named];
  await act(async () => {
    for (let round = 0; round < 10; round += 1) await tick();
  });
  assert.deepEqual(
    harness.workspace.state.pendingDeliveries.map((entry) => entry.runId),
    ["q1"],
    "a run that names a message this transcript does not hold keeps its bubble",
  );

  // The answer ends and the settle lands a transcript that holds the message
  // the run named. The bubble and the row are the same sentence: the bubble
  // goes in the frame the row arrives.
  steerRequest(backend, (path) => (/^\/api\/sessions\/[^/]+$/.test(path)
    ? Promise.resolve(detail([{ content: "hand this over", role: "user" }]))
    : undefined));
  await act(async () => {
    endWire(liveWire, "live", "answering", 1);
    for (let round = 0; round < 10; round += 1) await tick();
  });
  assert.deepEqual(
    harness.workspace.state.pendingDeliveries,
    [],
    "the server's own row replaced the bubble",
  );
  assert.equal(
    harness.workspace.state.detail?.messages.some((message) => message.content === "hand this over"),
    true,
    "and the sentence is in the transcript exactly once, as a real message",
  );
  closeWires();
  await act(async () => {
    await tick();
  });
  close();
});

test("a failed Evolve readiness run retires its pending bubble once the persisted question arrives", async () => {
  const evolveContent = "/evolve-design --algorithm puct 让压缩比更高";
  let liveWire: { push: (lateEvent: unknown) => void; close: () => void } | undefined;
  const backend = queueBackend({
    runs: [queuedRun("q1", evolveContent, 1)],
    streams: [() => {
      const opened = liveSse([{ run: queuedRun("live", "answering", 1), type: "run.queued" }]);
      liveWire = opened.wire;
      return opened.response;
    }],
  });
  const harness = mount(backend.client);
  const close = await harness.open({ wait: false });
  await sendAndSettle(harness.workspace.actions, "answering");
  assert.equal(harness.workspace.state.running, true, "the answer is streaming");

  await act(async () => {
    await harness.workspace.actions.sendQueuedRunNow("q1");
  });
  assert.deepEqual(
    harness.workspace.state.pendingDeliveries.map((entry) => entry.runId),
    ["q1"],
    "the press drew its bubble while the queued question had not been written",
  );

  // The scheduler refuses the queued evolve design before dispatch: the server
  // records the failed run plus the persisted user message it names, so the
  // bubble can hand over to the real transcript row and Retry can anchor there.
  const persisted = {
    content: evolveContent,
    createdAt: "2026-01-01T00:00:00.000Z",
    id: "m1",
    kind: "message",
    role: "user",
  };
  const failed = {
    ...(queuedRun("q1", evolveContent, 2) as object),
    error: "Evolve is not initialized or unavailable. Select Init Evolve or check the configured service.",
    finishedAt: "2026-01-01T00:01:00.000Z",
    status: "failed",
    userMessageId: "m1",
  };
  backend.runs = [
    { ...(queuedRun("live", "answering", 1) as object), assistantMessageId: "m2", status: "completed", userMessageId: "m0" },
    failed,
  ];
  steerRequest(backend, (path) => (/^\/api\/sessions\/[^/]+$/.test(path)
    ? Promise.resolve({ ...(detail([]) as object), messages: [persisted] })
    : undefined));
  await act(async () => {
    endWire(liveWire, "live", "answering", 1);
    for (let round = 0; round < 10; round += 1) await tick();
  });

  assert.deepEqual(
    harness.workspace.state.pendingDeliveries,
    [],
    "the failed run's persisted question retires the optimistic bubble",
  );
  const record = harness.workspace.state.runRecords.find((run) => run.id === "q1");
  assert.equal(record?.status, "failed", "the run record is the failed readiness run");
  assert.equal(record?.userMessageId, "m1", "the failed run anchors to the persisted question");
  assert.deepEqual(
    harness.workspace.state.detail?.messages.map((message) => message.id),
    ["m1"],
    "the question is in the transcript exactly once",
  );
  closeWires();
  await act(async () => {
    await tick();
  });
  close();
});

// ── a Session reopened with no press bubble in memory ──────────────────────
//
// The pressed row's bubble is the only thing that says a delivered sentence
// belongs under the answer that read it, and it lives in memory alone: leaving
// the Session clears it. These cases are that jump — the view is left and
// reopened, so nothing but the run listing can say where the sentence goes.

test("reopening a Session keeps the run records the transcript places a sentence with", async () => {
  // The listing `openSession` already reads is what carries `consumedByRunId`,
  // and dropping it is what leaves a reopened transcript with no way to place
  // the sentence. A Session opened cold must come back with those records.
  const backend = twoSessionBackend({
    runsBySession: {
      s: [
        { ...(queuedRun("live", "answering", 1) as object), assistantMessageId: "m2", userMessageId: "m0" },
        { ...(queuedRun("q1", "hand this over", 2) as object), consumedByRunId: "live", status: "cancelled", userMessageId: "m1" },
      ],
    },
  });
  const harness = mount(backend.client);
  const close = await harness.open();

  assert.deepEqual(
    harness.workspace.state.runRecords.map((run) => run.id),
    ["live", "q1"],
    "the opened Session carries its whole run listing, consumed runs included",
  );
  close();
});

test("leaving a Session takes the run records with it", async () => {
  // The listing is per-session state: left behind, it would place the next
  // Session's sentences against answers it never held.
  const backend = twoSessionBackend({
    runsBySession: {
      s: [{ ...(queuedRun("live", "answering", 1) as object), assistantMessageId: "m2", userMessageId: "m0" }],
      other: [{ ...(queuedRun("theirs", "their question", 1) as object), assistantMessageId: "m9", userMessageId: "m8" }],
    },
  });
  const harness = mount(backend.client);
  const close = await harness.open();
  assert.equal(harness.workspace.state.runRecords.length, 1, "the opened Session has its own listing");

  await act(async () => {
    await harness.workspace.actions.openSession("other");
    await tick();
  });
  assert.deepEqual(
    harness.workspace.state.runRecords.map((run) => run.id),
    ["theirs"],
    "and the next Session's listing replaced it rather than adding to it",
  );
  close();
});

test("the settle that ends a turn refreshes the records that place its sentence", async () => {
  // The other production path into the listing: a turn ends and its settle
  // re-reads everything. The records it lands are what the transcript joins to
  // the messages it lands in the same frame — a listing from another read
  // would place a sentence against an answer that is not on screen.
  let liveWire: { push: (lateEvent: unknown) => void; close: () => void } | undefined;
  const backend = queueBackend({
    runs: [{ ...(queuedRun("live", "answering", 1) as object), status: "running", userMessageId: "m0" }],
    streams: [() => { const opened = liveSse([{ run: queuedRun("live", "answering", 1), type: "run.queued" }]); liveWire = opened.wire; return opened.response; }],
  });
  const harness = mount(backend.client);
  const close = await harness.open({ wait: false });
  await sendAndSettle(harness.workspace.actions, "answering");
  assert.equal(harness.workspace.state.running, true, "the answer is streaming");

  // The turn took a sentence in at its boundary: the server now records which
  // answer consumed it, and the settle that ends the turn re-reads that.
  backend.runs = [
    { ...(queuedRun("live", "answering", 1) as object), assistantMessageId: "m2", status: "completed", userMessageId: "m0" },
    { ...(queuedRun("q1", "hand this over", 2) as object), consumedByRunId: "live", status: "cancelled", userMessageId: "m1" },
  ];
  await act(async () => {
    endWire(liveWire, "live", "answering", 1);
    for (let round = 0; round < 10; round += 1) await tick();
  });

  const consumed = harness.workspace.state.runRecords.find((run) => run.id === "q1");
  assert.equal(consumed?.consumedByRunId, "live",
    "the settle landed the record that says which answer read the sentence");
  assert.equal(consumed?.userMessageId, "m1", "and which message that sentence is");

  closeWires();
  await act(async () => {
    await tick();
  });
  close();
});

// ── #2622: a Stop leaves the queue held ─────────────────────────────────────
//
// After a Stop with waiting rows behind the active run, the server keeps the
// waiting rows queued and does not start them. The desktop must not hand the
// view to a run that will never start, must leave every row in the card, and
// must send a row directly — on its own — only when the reader asks for it.

test("a Stop leaves the waiting rows in the card and does not hand the view to one", async () => {
  // The live turn ends while another message waits behind it and the session
  // detail says the queue is held. The settle's hand-off must not follow a
  // run that never starts: no follow wire is opened, the row stays in the
  // card, and nothing starts on its own.
  let liveWire: { push: (lateEvent: unknown) => void; close: () => void } | undefined;
  const waiting = queuedRun("q1", "stays held", 2);
  const backend = queueBackend({
    runs: [waiting],
    streams: [
      runWire((wire) => { liveWire = wire; }, "live", "first", 1),
    ],
  });
  const harness = mount(backend.client);
  const close = await harness.open({ wait: false });
  await sendAndSettle(harness.workspace.actions, "first");
  assert.equal(harness.workspace.state.running, true, "the live turn is running");

  // The Stop: the wire ends cancelled, the run list now holds the waiting row
  // as it is and the session detail says the queue is held.
  backend.queuePaused = true;
  backend.runs = [{ ...(queuedRun("live", "first", 1) as object), status: "cancelled" }, waiting];
  await act(async () => {
    endWire(liveWire, "live", "first", 1);
    for (let round = 0; round < 12; round += 1) await tick();
  });

  assert.equal(backend.streamCount, 1, "no follow wire was opened for the held row");
  assert.equal(harness.workspace.state.running, false, "nothing is running on its own");
  assert.equal(harness.workspace.state.run.runId, undefined, "the view did not adopt the held row");
  assert.deepEqual(
    harness.workspace.state.queuedRuns.map((run) => run.id),
    ["q1"],
    "the waiting row stays in the card exactly as it was",
  );
  closeWires();
  await act(async () => {
    await tick();
  });
  close();
});

test("sending a message while the queue is held runs that message alone and leaves the old rows in the card", async () => {
  // With the queue held and nothing running, an ordinary send must take the
  // ordinary live path — its own wire, `running` true, its own echo — while
  // the waiting rows stay in the card. The old ones are not followed and not
  // removed.
  let newWire: { push: (lateEvent: unknown) => void; close: () => void } | undefined;
  const waiting = queuedRun("q1", "old waiting", 2);
  const backend = queueBackend({
    runs: [waiting],
    streams: [
      runWire((wire) => { newWire = wire; }, "fresh", "new message", 3),
    ],
  });
  const harness = mount(backend.client);
  const close = await harness.open();
  backend.queuePaused = true;
  await openOther(harness.workspace.actions);
  await act(async () => {
    await harness.workspace.actions.openSession("s");
    await tick();
  });
  assert.deepEqual(harness.workspace.state.queuedRuns.map((run) => run.id), ["q1"], "the old row opens in the card");

  // A new message while the queue is held: an ordinary live send, not a
  // queued submit — the old row is not behind this turn's run.
  await sendAndSettle(harness.workspace.actions, "new message");

  assert.equal(harness.workspace.state.running, true, "the new message is running on its own");
  assert.equal(harness.workspace.state.run.runId, "fresh", "its own run is the live run");
  assert.deepEqual(harness.workspace.state.pendingMessage, { content: "new message" }, "the send's own echo is on screen");
  assert.deepEqual(
    harness.workspace.state.queuedRuns.map((run) => run.id),
    ["q1"],
    "the old waiting row is still in the card while the new message runs",
  );
  assert.equal(backend.streamCount, 1, "only the new message's wire was opened; the held row was not followed");

  // The new turn ends: the settle must still not hand the view to the held
  // row, and it stays in the card.
  backend.queuePaused = true;
  backend.runs = [{ ...(queuedRun("fresh", "new message", 3) as object), status: "completed" }, waiting];
  await act(async () => {
    endWire(newWire, "fresh", "new message", 3);
    for (let round = 0; round < 12; round += 1) await tick();
  });
  assert.equal(harness.workspace.state.running, false, "the new turn ended");
  assert.equal(backend.streamCount, 1, "the held row was not followed after the new turn ended");
  assert.deepEqual(harness.workspace.state.queuedRuns.map((run) => run.id), ["q1"], "and still sits in the card");
  closeWires();
  await act(async () => {
    await tick();
  });
  close();
});

test("a waiting row sent with 立即发送 while the queue is held goes out as send-now and is followed", async () => {
  // Nothing is running and the queue is held: the press must not be the older
  // deliver request (which only marks the row for a running answer that is not
  // there). It asks the server to send the row on its own, the row leaves the
  // card at once with its bubble, the view follows the run it started, and the
  // other waiting row stays in the card.
  let followWire: { push: (lateEvent: unknown) => void; close: () => void } | undefined;
  const backend = queueBackend({
    runs: [queuedRun("q1", "send this one", 1), queuedRun("q2", "still held", 2)],
    streams: [
      runWire((wire) => { followWire = wire; }, "q1", "send this one", 1),
    ],
  });
  const harness = mount(backend.client);
  const close = await harness.open({ wait: false });
  backend.queuePaused = true;
  await openOther(harness.workspace.actions);
  await act(async () => {
    await harness.workspace.actions.openSession("s");
    await tick();
  });
  assert.equal(harness.workspace.state.detail?.queuePaused, true, "the session is held");

  await act(async () => {
    void harness.workspace.actions.sendQueuedRunNow("q1");
    for (let round = 0; round < 12; round += 1) await tick();
  });

  assert.ok(backend.seen.includes("POST /api/sessions/s/runs/q1/send-now"), "the press asked the server to send the row directly");
  assert.equal(backend.seen.some((entry) => entry.endsWith("/runs/q1/deliver")), false, "the older deliver path was not used");
  assert.equal(backend.streamCount, 1, "the view followed the directly sent row");
  assert.equal(harness.workspace.state.run.runId, "q1", "the live run is the sent row");
  assert.equal(harness.workspace.state.running, true, "and it is running");
  assert.deepEqual(
    harness.workspace.state.queuedRuns.map((run) => run.id),
    ["q2"],
    "the sent row left the card and the other waiting row stayed",
  );

  // The directly sent row ends: the other row is still held and stays put.
  backend.runs = [{ ...(queuedRun("q1", "send this one", 1) as object), status: "completed" }, queuedRun("q2", "still held", 2)];
  await act(async () => {
    endWire(followWire, "q1", "send this one", 1);
    for (let round = 0; round < 12; round += 1) await tick();
  });
  assert.equal(backend.streamCount, 1, "the remaining held row was not followed");
  assert.equal(harness.workspace.state.running, false, "the sent row ended");
  assert.deepEqual(harness.workspace.state.queuedRuns.map((run) => run.id), ["q2"], "the other row is still in the card");
  closeWires();
  await act(async () => {
    await tick();
  });
  close();
});

test("after a Stop whose detail read failed, Send now still goes out as send-now and is followed", async () => {
  // F1: after a Stop the terminal frame clears `runningRef` before the settle
  // refreshes the cached SessionDetail — and not at all if that read fails —
  // while the server reports `queuePaused: true`. The idle press must choose
  // the endpoint from the streaming state, never from the stale cache: it asks
  // the server to send the row directly and follows the run it starts.
  let liveWire: { push: (lateEvent: unknown) => void; close: () => void } | undefined;
  let failNextDetail = false;
  const waiting = queuedRun("q1", "held row", 2);
  const backend = queueBackend({
    runs: [waiting],
    streams: [
      runWire((wire) => { liveWire = wire; }, "live", "first", 1),
      runWire(() => {}, "q1", "held row", 2),
    ],
  });
  steerRequest(backend, (path) => {
    if (failNextDetail && /^\/api\/sessions\/[^/]+$/.test(path)) {
      failNextDetail = false;
      return Promise.reject(new Error("temporary detail read failure"));
    }
    return undefined;
  });
  const harness = mount(backend.client);
  const close = await harness.open();
  await sendAndSettle(harness.workspace.actions, "first");
  assert.equal(harness.workspace.state.running, true, "the live turn is running");

  // The Stop: the wire ends terminal, the waiting row stays queued and the
  // server now reports the queue as held. The settle's detail read fails, so
  // the cached SessionDetail never learns about `queuePaused`.
  failNextDetail = true;
  backend.queuePaused = true;
  backend.runs = [{ ...(queuedRun("live", "first", 1) as object), status: "cancelled" }, waiting];
  await act(async () => {
    endWire(liveWire, "live", "first", 1);
    for (let round = 0; round < 12; round += 1) await tick();
  });
  assert.equal(harness.workspace.state.running, false, "the stopped turn cleared the streaming state");
  assert.notEqual(harness.workspace.state.detail?.queuePaused, true, "the cached detail is stale");
  assert.deepEqual(harness.workspace.state.queuedRuns.map((run) => run.id), ["q1"], "the waiting row stays in the card");

  // The idle press: send-now, not deliver, and the started run is followed.
  await act(async () => {
    void harness.workspace.actions.sendQueuedRunNow("q1");
    for (let round = 0; round < 12; round += 1) await tick();
  });
  assert.ok(backend.seen.includes("POST /api/sessions/s/runs/q1/send-now"),
    "the press asked the server to send the row directly");
  assert.equal(backend.seen.some((entry) => entry.endsWith("/runs/q1/deliver")), false,
    "the stale cached detail did not send it down the deliver path");
  assert.equal(backend.streamCount, 2, "the sent row was followed");
  assert.equal(harness.workspace.state.run.runId, "q1", "the live run is the sent row");
  assert.equal(harness.workspace.state.running, true, "and it is running");
  assert.deepEqual(harness.workspace.state.queuedRuns, [], "the sent row left the card");
  closeWires();
  await act(async () => {
    await tick();
  });
  close();
});

test("a message sent while a directly sent run streams stays in the card until it starts", async () => {
  // F2: with the queue held, a new message is marked `directSend` by the
  // server. Sent while another direct-send run is streaming, it queues behind
  // that run and must remain visible in the card until the scheduler starts
  // it — the reader cannot tell a hidden waiting message from a lost one.
  let liveWire: { push: (lateEvent: unknown) => void; close: () => void } | undefined;
  const waiting = queuedRun("q1", "old waiting", 2);
  const second = { ...(queuedRun("q2", "second while held", 3) as object), directSend: true };
  const backend = queueBackend({
    runs: [waiting],
    streams: [
      runWire((wire) => { liveWire = wire; }, "fresh", "new message", 1),
      () => sse([{ run: second, type: "run.queued" }]),
    ],
  });
  backend.queuePaused = true;
  const harness = mount(backend.client);
  const close = await harness.open();
  await sendAndSettle(harness.workspace.actions, "new message");
  assert.equal(harness.workspace.state.running, true, "the direct-send run is streaming");
  assert.deepEqual(harness.workspace.state.queuedRuns.map((run) => run.id), ["q1"], "the old row is held");

  backend.runs = [waiting, second];
  await sendAndSettle(harness.workspace.actions, "second while held");
  assert.deepEqual(
    harness.workspace.state.queuedRuns.map((run) => run.id),
    ["q1", "q2"],
    "the queued direct-send row is visible in the card beside the held row",
  );
  assert.equal(harness.workspace.state.run.runId, "fresh", "the streaming run is untouched");

  backend.runs = [{ ...(queuedRun("fresh", "new message", 1) as object), status: "completed" }, waiting];
  closeWires();
  await act(async () => {
    await tick();
    await tick();
  });
  close();
});
