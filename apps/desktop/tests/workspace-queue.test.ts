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
import { useWorkspace } from "../src/app/use-workspace.js";
import { TEXT } from "../src/text.js";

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

function detail(messages: ReadonlyArray<{ content: string; role: string }>, id = "s") {
  return {
    id,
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
function queueBackend(options: { runs?: unknown[]; cancelAnswer?: (run: { id: string }) => { status: string } | undefined; streams?: Array<(server: { recordQueued: (run: { id: string; status: string }) => void }, index: number) => Response> } = {}) {
  const streams = options.streams ?? [];
  const seen: string[] = [];
  let streamCount = 0;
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
      if (path.endsWith("/runs") && (init?.method ?? "GET") === "GET") {
        return Promise.resolve([...runs]);
      }
      if (/^\/api\/sessions\/[^/]+$/.test(path)) return Promise.resolve(detail([]));
      if (path.endsWith("/cancel") && init?.method === "POST") {
        // The cancel answer says the run left the queue as asked, unless the
        // case's own scenario answers otherwise — the scheduler can win the
        // race and report the run already running, or already finished.
        const run = runs.find((entry) => path.includes(`/runs/${(entry as { id: string }).id}/`));
        const override = options.cancelAnswer?.(run as { id: string });
        if (override !== undefined) return Promise.resolve({ ...(run as object), ...override });
        runs = runs.filter((entry) => (entry as { id: string }).id !== (run as { id: string } | undefined)?.id);
        return Promise.resolve({ ...(run as object), status: "cancelled" });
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
    fetchStream: () => {
      const respond = streams[streamCount] ?? (() => new Response(""));
      streamCount += 1;
      return Promise.resolve(respond({ recordQueued }, streamCount - 1));
    },
  };
  return {
    client: client as unknown as ApiClient,
    seen,
    /** The wire's own record: a frame that confirms a queue slot is also the
     *  server writing that run down, which a later list read must return. */
    recordQueued,
    set runs(next: unknown[]) {
      runs = next;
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
  const streams = options.streams ?? [];
  const seen: string[] = [];
  let streamCount = 0;
  const runsBySession: Record<string, unknown[]> = { ...(options.runsBySession ?? {}) };
  const runsFor = (path: string) => {
    const match = path.match(/^\/api\/sessions\/([^/]+)\/runs$/);
    return match ? runsBySession[match[1]!] ?? [] : undefined;
  };
  const client = {
    token: "",
    request: (path: string, init?: { method?: string }) => {
      seen.push(`${init?.method ?? "GET"} ${path}`);
      const listed = (init?.method ?? "GET") === "GET" ? runsFor(path) : undefined;
      if (listed !== undefined) return Promise.resolve([...listed]);
      if (/^\/api\/sessions\/[^/]+$/.test(path)) {
        const id = path.split("/").at(-1)!;
        return Promise.resolve(detail([], id));
      }
      return Promise.reject(new Error(`unexpected ${path}`));
    },
    fetchStream: () => {
      const respond = streams[streamCount] ?? (() => new Response(""));
      streamCount += 1;
      return Promise.resolve(respond({ recordQueued: () => {} }, streamCount - 1));
    },
  };
  return {
    client: client as unknown as ApiClient,
    seen,
    setSessionRuns(session: string, next: unknown[]) {
      runsBySession[session] = next;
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
      const opened = this.workspace.actions.openSession("s");
      await act(async () => {
        await tick();
        if (wait) await opened;
      });
      return () => renderer!.unmount();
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
  const originalRequest = backend.client.request.bind(backend.client);
  (backend.client as unknown as { request: typeof originalRequest }).request = (path: string, init?: { method?: string; body?: string }) => {
    if (path.endsWith("/queue-order")) {
      // The server's refusal: the order names a run the queue no longer holds.
      return Promise.reject(new Error("Order list must name every queued run and only queued runs"));
    }
    return originalRequest(path, init);
  };
  const harness = mount(backend.client);
  const close = await harness.open();
  assert.equal(harness.workspace.state.queuedRuns.length, 1, "the queued run opens in the panel");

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

  await act(async () => {
    await harness.workspace.actions.openSession("other");
    await tick();
  });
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
      () => {
        const opened = liveSse([
          { run: queuedRun("live", "first", 1), type: "run.queued" },
          { run: { ...(queuedRun("live", "first", 1) as object), status: "running" }, status: "running", type: "run.status" },
        ]);
        liveWire = opened.wire;
        return opened.response;
      },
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
      () => {
        const opened = liveSse([
          { run: queuedRun("next", "second", 2), type: "run.queued" },
          { run: { ...(queuedRun("next", "second", 2) as object), status: "running" }, status: "running", type: "run.status" },
        ]);
        followWire = opened.wire;
        return opened.response;
      },
    ],
  });
  const harness = mount(backend.client);
  const close = await harness.open();

  // The first send starts the live turn; the second queues behind it.
  void harness.workspace.actions.send("first");
  await act(async () => {
    await tick();
  });
  assert.equal(harness.workspace.state.run.runId, "live");
  void harness.workspace.actions.send("second");
  await act(async () => {
    await tick();
  });
  assert.equal(harness.workspace.state.queuedRuns.length, 1, "the queued run is in the queue");

  // The live turn ends: its terminal status closes the wire, the scheduler
  // takes the queued slot (the list read below will see it running), and the
  // settle that follows the wire's end must hand the view to the new run.
  backend.runs = [{ ...(queuedRun("next", "second", 2) as object), status: "running" }];
  await act(async () => {
    // The terminal frame, and the close the server makes behind it: that
    // close is what releases the send's own settle, one wire-end later.
    liveWire?.push({
      run: { ...(queuedRun("live", "first", 1) as object), status: "completed" },
      status: "completed",
      type: "run.status",
    });
    liveWire?.close();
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
    // The same pair for the handed-off run: terminal frame, server close.
    followWire?.push({
      run: { ...(queuedRun("next", "second", 2) as object), status: "completed" },
      status: "completed",
      type: "run.status",
    });
    followWire?.close();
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
      () => {
        const opened = liveSse([
          { run: queuedRun("live", "first", 1), type: "run.queued" },
          { run: { ...(queuedRun("live", "first", 1) as object), status: "running" }, status: "running", type: "run.status" },
        ]);
        liveWire = opened.wire;
        return opened.response;
      },
      // The queued submit's own wire: the slot is confirmed, and the wire
      // stays open like the server holds it.
      (server) => {
        server.recordQueued({ id: "next", status: "queued" });
        const opened = liveSse([{ run: queuedRun("next", "second", 2), type: "run.queued" }]);
        queueWire = opened.wire;
        return opened.response;
      },
      // The follow the settle of the *left* view would open — this case must
      // never consume it: nothing follows, the stream count stays at 2.
      () => liveSse([{ run: queuedRun("next", "second", 2), type: "run.queued" }]).response,
      // The re-open's own follow of the taken slot: it is the view's own
      // wire, and the case ends the run down it like the server would.
      () => {
        const opened = liveSse([
          { run: queuedRun("next", "second", 2), type: "run.queued" },
          { run: { ...(queuedRun("next", "second", 2) as object), status: "running" }, status: "running", type: "run.status" },
        ]);
        reopenWire = opened.wire;
        return opened.response;
      },
    ],
  });
  const harness = mount(backend.client);
  const close = await harness.open();

  // The live turn and a message queued behind it.
  void harness.workspace.actions.send("first");
  await act(async () => {
    await tick();
  });
  void harness.workspace.actions.send("second");
  await act(async () => {
    await tick();
  });
  assert.equal(harness.workspace.state.queuedRuns.length, 1, "the queued run is in the queue");

  // The turn ends, and the user leaves for another Session before the settle
  // reaches its hand-off: the wire's end released the settle, whose shared
  // refreshes are still in flight when the view moves.
  backend.setSessionRuns("s", [{ ...(queuedRun("next", "second", 2) as object), status: "running" }]);
  await act(async () => {
    liveWire?.push({
      run: { ...(queuedRun("live", "first", 1) as object), status: "completed" },
      status: "completed",
      type: "run.status",
    });
    liveWire?.close();
    await tick();
  });
  await act(async () => {
    await harness.workspace.actions.openSession("other");
    await tick();
  });
  // ...and comes back to the same Session before the settle lands its follow.
  // The re-open's own follow of the taken slot is *not* awaited here: it ends
  // when the case ends its wire below, and waiting for it would put the case
  // after the very turn it is arranging the timing of.
  backend.setSessionRuns("s", [{ ...(queuedRun("next", "second", 2) as object), status: "running" }]);
  await act(async () => {
    void harness.workspace.actions.openSession("s");
    await tick();
  });
  await act(async () => {
    liveWire?.close();
    for (let round = 0; round < 10; round += 1) await tick();
  });

  // The stale settle did not follow: the hand-off was gated on the view it
  // started in, which the leave-and-return retired. The re-open's own follow
  // took the slot instead — the fourth wire, and no fifth from the stale
  // settle behind it. The case ends the re-open's wire the way the server
  // would, so nothing is left pending behind it.
  assert.equal(backend.streamCount, 4, "the re-open's own follow is the only wire the slot opened");
  assert.equal(harness.workspace.state.run.runId, "next", "the re-opened view follows the taken run");
  backend.setSessionRuns("s", []);
  const endRun = (wire: { push: (lateEvent: unknown) => void; close: () => void } | undefined, id: string, prompt: string, order: number) => {
    wire?.push({
      run: { ...(queuedRun(id, prompt, order) as object), status: "completed" },
      status: "completed",
      type: "run.status",
    });
    wire?.close();
  };
  endRun(reopenWire, "next", "second", 2);
  endRun(queueWire, "next", "second", 2);
  closeWires();
  await act(async () => {
    for (let round = 0; round < 10; round += 1) await tick();
  });
  assert.equal(backend.streamCount, 4, "the settled re-open opened no further wire");
  close();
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
      () => {
        const opened = liveSse([
          { run: queuedRun("live", "first", 1), type: "run.queued" },
          { run: { ...(queuedRun("live", "first", 1) as object), status: "running" }, status: "running", type: "run.status" },
        ]);
        liveWire = opened.wire;
        return opened.response;
      },
      (server) => {
        server.recordQueued({ id: "next", status: "queued" });
        const opened = liveSse([{ run: queuedRun("next", "second", 2), type: "run.queued" }]);
        queueWire = opened.wire;
        return opened.response;
      },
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
    liveWire?.push({
      run: { ...(queuedRun("live", "first", 1) as object), status: "completed" },
      status: "completed",
      type: "run.status",
    });
    liveWire?.close();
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
  const originalRequest = backend.client.request.bind(backend.client);
  (backend.client as unknown as { request: typeof originalRequest }).request = (path: string, init?: { method?: string }) => {
    if (path.startsWith("/api/sessions/other")) return new Promise(() => {});
    return originalRequest(path, init);
  };
  const harness = mount(backend.client);
  const close = await harness.open();
  assert.equal(harness.workspace.state.queuedRuns.length, 1, "the queued run opens in the panel");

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
      () => {
        const opened = liveSse([
          { run: queuedRun("live", "first", 1), type: "run.queued" },
          { run: { ...(queuedRun("live", "first", 1) as object), status: "running" }, status: "running", type: "run.status" },
        ]);
        liveWire = opened.wire;
        return opened.response;
      },
      // The queued submit's wire: the slot is confirmed, the wire stays open.
      (server) => {
        server.recordQueued({ id: "next", status: "queued" });
        const opened = liveSse([{ run: queuedRun("next", "second", 2), type: "run.queued" }]);
        queueWire = opened.wire;
        return opened.response;
      },
      // The hand-off's follow of the taken slot, opened from the settle the
      // re-open's own follow ended with.
      () => {
        const opened = liveSse([
          { run: queuedRun("next", "second", 2), type: "run.queued" },
          { run: { ...(queuedRun("next", "second", 2) as object), status: "running" }, status: "running", type: "run.status" },
        ]);
        followWire = opened.wire;
        return opened.response;
      },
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
    liveWire?.push({
      run: { ...(queuedRun("live", "first", 1) as object), status: "completed" },
      status: "completed",
      type: "run.status",
    });
    liveWire?.close();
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
  const harness = mount(backend.client);
  const close = await harness.open();
  assert.equal(harness.workspace.state.queuedRuns.length, 1, "the queued run opens in the panel");
  assert.deepEqual(harness.workspace.state.toasts, [], "nothing has been reported yet");

  await act(async () => {
    await harness.workspace.actions.cancelQueuedRun("q1", { silent: true });
    for (let round = 0; round < 3; round += 1) await tick();
  });

  // The row left the queue through the server's own cancelled answer, and
  // the quiet path raised no toast about it — read from the workspace's own
  // toast surface, the one the app draws (F7), not a list the case wired
  // itself: the assertion has to fail if the silent contract breaks.
  assert.deepEqual(
    harness.workspace.state.queuedRuns.map((run) => run.id),
    [],
    "the edited row left the queue (F16)",
  );
  assert.ok(backend.seen.some((entry) => entry === "POST /api/sessions/s/runs/q1/cancel"), "the cancel went out");
  assert.deepEqual(harness.workspace.state.toasts, [], "the silent edit cancelled without a toast");

  close();
});

test("a refused recall still reports under silence — the scheduler won the race (F2, F7)", async () => {
  // The pencil's quiet path quiets only the accepted answer. A recall the
  // scheduler already overtook — the cancel answers `running` — removes the
  // row while its own run is about to answer, and the composer holds the
  // recalled copy: swallowing the report would let one gesture schedule
  // the same question twice with no notice. The started line must still
  // land on the workspace's own toast surface.
  const queued = queuedRun("q1", "the first question", 1);
  const backend = queueBackend({
    runs: [queued],
    cancelAnswer: () => ({ status: "running" }),
  });
  const harness = mount(backend.client);
  const close = await harness.open();
  assert.equal(harness.workspace.state.queuedRuns.length, 1, "the queued run opens in the panel");

  await act(async () => {
    await harness.workspace.actions.cancelQueuedRun("q1", { silent: true });
    for (let round = 0; round < 3; round += 1) await tick();
  });

  assert.ok(backend.seen.some((entry) => entry === "POST /api/sessions/s/runs/q1/cancel"), "the cancel went out");
  assert.equal(
    harness.workspace.state.toasts.length,
    1,
    "the refused recall reported on the real toast surface",
  );
  assert.equal(harness.workspace.state.toasts[0]?.message, TEXT.conversation.queuedCancelToastStarted,
    "the report is the started line, not the cancelled one");

  close();
});
