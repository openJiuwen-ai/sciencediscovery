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

// #1549: the desktop composer used to be locked for the whole run, so a
// follow-up could not be queued even though `POST /api/sessions/:id/runs` has
// always queued one. These cases pin the halves of the fix — the composer stays
// writable, the message lands as a queued run row, and the run is followed into
// the transcript once the active one ends (even when the server has already
// promoted it to `running` before the client read lands) — plus the policy that
// 停止 stops only the active run while a queued row is withdrawn from its own ✕.

import { createTest } from "../../../test/support/tagged/compat.mjs";
const { test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64"] });
import assert from "node:assert/strict";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";

import type { ApiClient } from "../src/api/client.js";
import type { SessionRun } from "../src/api/types.js";
import { useWorkspace } from "../src/app/use-workspace.js";
import { TEXT } from "../src/text.js";
import { EN } from "../src/text/en.js";
import { ZH } from "../src/text/zh.js";
import { Composer } from "../src/views/Composer.js";
import { act, create, type ReactTestRenderer } from "./support/dom-renderer.js";

// The app's toasts arm a `window.setTimeout`; `act` needs to know it is what
// flushes effects here, and the timer itself must not outlive the case.
const globals = globalThis as { window?: unknown; IS_REACT_ACT_ENVIRONMENT?: boolean };
globals.window = {
  setTimeout: (callback: () => void, ms: number) => {
    const timer = setTimeout(callback, ms);
    timer.unref();
    return timer;
  },
};
globals.IS_REACT_ACT_ENVIRONMENT = true;

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

/** Enough turns of the send/settle chain for one submission to land. */
async function flush(turns = 6) {
  for (let index = 0; index < turns; index += 1) await tick();
}

/** The server record a run row carries; only the fields the UI reads. */
function run(over: {
  id: string;
  prompt?: string;
  queueOrder?: number;
  sessionId?: string;
  status?: string;
}): SessionRun {
  return {
    annotationIds: [],
    createdAt: "2026-01-01T00:00:00.000Z",
    id: over.id,
    prompt: over.prompt ?? `prompt ${over.id}`,
    queueOrder: over.queueOrder ?? 1,
    references: [],
    sessionId: over.sessionId ?? "a",
    settingsSnapshot: { enabledConnectorIds: [], enabledSkillIds: [], modelId: "m", semanticReviewEnabled: false },
    status: over.status ?? "queued",
  } as unknown as SessionRun;
}

/** One SSE stream the case writes events into, exactly as the route would. */
interface FakeStream {
  end: () => void;
  emit: (event: unknown) => void;
  path: string;
}

/**
 * A backend with the routes this flow touches. `state.runs` and `state.messages`
 * are what each Session's reads answer with, so a case moves them forward the
 * way the server would when it starts and finishes runs.
 */
function backend() {
  const calls: { init?: RequestInit; path: string }[] = [];
  const streams: FakeStream[] = [];
  const state = {
    cancelAnswer: "cancelled",
    /** Stored transcript per Session, the shape `GET /api/sessions/:id` answers. */
    messages: {} as Record<string, { content: string; createdAt: string; id: string; role: string }[]>,
    /** Every run of every Session, oldest first. */
    runs: {} as Record<string, SessionRun[]>,
    submitAnswer: "queued",
    /** A message for the queue route to refuse, the way an archived Session or a
     *  bad reference does. `undefined` accepts the submit. */
    submitError: undefined as string | undefined,
  };
  const runsOf = (sessionId: string) => state.runs[sessionId] ?? [];
  /** Server-assigned ids, counted across Sessions the way the store's are. */
  let submitted = 0;
  const client = {
    token: "",
    request: async (path: string, init?: RequestInit) => {
      calls.push({ init, path });
      const sessionRuns = /^\/api\/sessions\/([^/]+)\/runs$/.exec(path);
      if (path.endsWith("/runs/current/cancel")) {
        const sessionId = /^\/api\/sessions\/([^/]+)\//.exec(path)![1]!;
        const active = runsOf(sessionId).find((entry) => entry.status === "running");
        return { cancelled: true, ...(active ? { runId: active.id } : {}) };
      }
      const runCancel = /^\/api\/sessions\/([^/]+)\/runs\/([^/]+)\/cancel$/.exec(path);
      if (runCancel) {
        const [, sessionId, runId] = runCancel;
        const existing = runsOf(sessionId!).find((entry) => entry.id === runId);
        const answered = {
          ...(existing ?? run({ id: runId!, sessionId })),
          status: state.cancelAnswer,
        } as SessionRun;
        state.runs[sessionId!] = runsOf(sessionId!)
          .map((entry) => entry.id === runId ? answered : entry);
        return answered;
      }
      if (sessionRuns && init?.method === "POST") {
        if (state.submitError !== undefined) throw new Error(state.submitError);
        const sessionId = sessionRuns[1]!;
        const body = JSON.parse(String(init.body)) as { content: string };
        submitted += 1;
        const created = run({
          id: `run-${submitted + 1}`,
          prompt: body.content,
          queueOrder: runsOf(sessionId).length + 1,
          sessionId,
          status: state.submitAnswer,
        });
        state.runs[sessionId] = [...runsOf(sessionId), created];
        return created;
      }
      if (sessionRuns) return runsOf(sessionRuns[1]!);
      const detail = /^\/api\/sessions\/([^/]+)$/.exec(path);
      if (detail) {
        const id = detail[1]!;
        return { id, messages: state.messages[id] ?? [], modelId: "m", projectId: "p" };
      }
      if (path === "/api/models") return [{ id: "m", name: "model" }];
      if (path === "/api/providers") return { presets: [], providers: [] };
      if (path.endsWith("/settings")) return {};
      if (path === "/api/inbox") return { id: "inbox" };
      return [];
    },
    fetchStream: async (path: string, init?: RequestInit) => {
      let end!: () => void;
      let emit!: (event: unknown) => void;
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          let closed = false;
          end = () => {
            if (closed) return;
            closed = true;
            controller.close();
          };
          emit = (event: unknown) => {
            if (!closed) controller.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(event)}\n\n`));
          };
          init?.signal?.addEventListener("abort", end, { once: true });
        },
      });
      streams.push({ emit: (event) => emit(event), end: () => end(), path });
      return new Response(stream);
    },
  } as unknown as ApiClient;
  return { calls, client, runsOf, state, streams };
}

async function mount(client: ApiClient) {
  let handle!: ReturnType<typeof useWorkspace>;
  let renderer!: ReactTestRenderer;
  function Harness() {
    handle = useWorkspace(client, () => {});
    return null;
  }
  await act(async () => {
    renderer = create(<Harness />);
  });
  return {
    get handle() { return handle; },
    close: () => act(async () => renderer.unmount()),
  };
}

/** Open a Session whose only run is already executing, and keep it streaming. */
async function openWithActiveRun(api: ReturnType<typeof backend>) {
  api.state.runs.a = [run({ id: "run-1", prompt: "first question", status: "running" })];
  const view = await mount(api.client);
  let opened!: Promise<void>;
  await act(async () => {
    opened = view.handle.actions.openSession("a");
    await tick();
  });
  assert.equal(api.streams.length, 1);
  api.streams[0]!.emit({
    type: "run.queued",
    run: run({ id: "run-1", prompt: "first question", status: "running" }),
  });
  await act(async () => { await tick(); });
  return { opened, view };
}

test("a follow-up typed during a run is queued through POST /runs and leaves the live stream alone", async () => {
  const api = backend();
  const view = await mount(api.client);
  await act(async () => { await view.handle.actions.openSession("a"); });

  // The first message starts the session's run as usual.
  void view.handle.actions.send("first question");
  await act(async () => { await flush(); });
  assert.equal(api.streams.length, 1);
  assert.ok(api.streams[0]!.path.endsWith("/api/sessions/a/messages"));
  await act(async () => {
    api.streams[0]!.emit({ type: "run.queued", run: run({ id: "run-1", prompt: "first question", status: "running" }) });
    api.streams[0]!.emit({ type: "assistant.snapshot", content: "the live answer", turn: 0 });
    await tick();
  });
  assert.equal(view.handle.state.running, true);
  assert.equal(view.handle.state.run.turns[0]?.responses[0]?.content, "the live answer");

  // The composer is no longer a locked door: this message is accepted while the
  // run is still going. It goes to the queue route, not a second /messages
  // stream, and it lands as a row rather than a transcript turn.
  await act(async () => { await view.handle.actions.send("follow-up"); });
  const submit = api.calls.find((call) => call.path === "/api/sessions/a/runs" && call.init?.method === "POST");
  assert.ok(submit, "the follow-up was submitted to POST /api/sessions/a/runs");
  assert.equal(JSON.parse(String(submit!.init!.body)).content, "follow-up");
  assert.equal(api.streams.length, 1, "the live run's stream was not replaced");
  assert.deepEqual(view.handle.state.queuedRuns.map((entry) => entry.prompt), ["follow-up"]);
  assert.equal(
    view.handle.state.run.turns[0]?.responses[0]?.content,
    "the live answer",
    "the live run's transcript was not clobbered by the second submission",
  );
  await view.close();
});

test("the queued run is followed when the server has already promoted it to running", async () => {
  const api = backend();
  const view = await mount(api.client);
  await act(async () => { await view.handle.actions.openSession("a"); });

  void view.handle.actions.send("first question");
  await act(async () => { await flush(); });
  await act(async () => {
    api.streams[0]!.emit({ type: "run.queued", run: run({ id: "run-1", prompt: "first question", status: "running" }) });
    await tick();
  });
  await act(async () => { await view.handle.actions.send("follow-up"); });
  assert.equal(view.handle.state.queuedRuns.length, 1);

  // The active run finishes, and the server has already started the follow-up
  // by the time the client's run read lands: the list reports it `running`, not
  // `queued`. That must still be followed — the row is not the only evidence a
  // run exists.
  api.state.messages.a = [
    { content: "first question", createdAt: "2026-01-01T00:00:00.000Z", id: "m1", role: "user" },
    { content: "the live answer", createdAt: "2026-01-01T00:00:01.000Z", id: "m2", role: "assistant" },
  ];
  api.state.runs.a = [
    run({ id: "run-1", prompt: "first question", status: "completed" }),
    run({ id: "run-2", prompt: "follow-up", queueOrder: 2, status: "running" }),
  ];
  await act(async () => {
    api.streams[0]!.emit({ type: "run.completed", message: { content: "the live answer" } });
    api.streams[0]!.emit({
      type: "run.status",
      run: run({ id: "run-1", prompt: "first question", status: "completed" }),
      status: "completed",
    });
    api.streams[0]!.end();
    await flush();
  });
  assert.equal(api.streams.length, 2, "the promoted run's events are being followed");
  assert.ok(api.streams[1]!.path.includes("/api/sessions/a/runs/run-2/events"));
  assert.deepEqual(view.handle.state.queuedRuns, [], "a promoted run has no waiting row");
  assert.equal(view.handle.state.running, true, "the server says this run is executing");

  // Its own events land in the transcript — the replay starts at its queue
  // frame and reaches its start, where 停止 is already the right control.
  await act(async () => {
    api.streams[1]!.emit({ type: "run.queued", run: run({ id: "run-2", prompt: "follow-up", queueOrder: 2 }) });
    await tick();
  });
  assert.equal(view.handle.state.running, false, "the replayed queue frame has not started it yet");
  await act(async () => {
    api.streams[1]!.emit({ type: "run.started", model: { name: "model" }, runId: "run-2", settings: {} });
    await tick();
  });
  assert.equal(view.handle.state.running, true, "the started run takes the 停止 control");
  await act(async () => {
    api.streams[1]!.emit({ type: "assistant.snapshot", content: "the queued answer", turn: 0 });
    await tick();
  });
  assert.equal(
    view.handle.state.run.turns[0]?.responses[0]?.content,
    "the queued answer",
    "the promoted run's answer streams into the transcript",
  );
  api.state.messages.a = [
    ...api.state.messages.a,
    { content: "follow-up", createdAt: "2026-01-01T00:00:02.000Z", id: "m3", role: "user" },
    { content: "the queued answer", createdAt: "2026-01-01T00:00:03.000Z", id: "m4", role: "assistant" },
  ];
  api.state.runs.a = [
    run({ id: "run-1", prompt: "first question", status: "completed" }),
    run({ id: "run-2", prompt: "follow-up", queueOrder: 2, status: "completed" }),
  ];
  await act(async () => {
    api.streams[1]!.emit({ type: "run.completed", message: { content: "the queued answer" } });
    api.streams[1]!.emit({
      type: "run.status",
      run: run({ id: "run-2", prompt: "follow-up", queueOrder: 2, status: "completed" }),
      status: "completed",
    });
    api.streams[1]!.end();
    await flush();
  });
  assert.equal(
    view.handle.state.detail?.messages.at(-1)?.content,
    "the queued answer",
    "the settled transcript keeps the queued run's answer",
  );
  assert.equal(api.streams.length, 2, "nothing was followed twice");
  await view.close();
});

test("停止 cancels only the active run and leaves the queued message to start", async () => {
  const api = backend();
  const { opened, view } = await openWithActiveRun(api);
  await act(async () => { await view.handle.actions.send("follow-up"); });
  assert.equal(view.handle.state.queuedRuns.length, 1);

  await act(async () => { await view.handle.actions.stop(); });
  assert.ok(api.calls.some((call) => call.path === "/api/sessions/a/runs/current/cancel"));
  assert.equal(
    api.calls.some((call) => call.path === "/api/sessions/a/runs/run-2/cancel"),
    false,
    "停止 never withdraws a queued message",
  );
  assert.equal(view.handle.state.queuedRuns.length, 1, "the queued row survived 停止");

  // The cancelled run's terminal frame ends its wire; the queued run starts and
  // is followed instead of being cancelled with it.
  api.state.runs.a = [
    run({ id: "run-1", prompt: "first question", status: "cancelled" }),
    run({ id: "run-2", prompt: "follow-up", queueOrder: 2 }),
  ];
  await act(async () => {
    api.streams[0]!.emit({
      type: "run.status",
      run: run({ id: "run-1", prompt: "first question", status: "cancelled" }),
      status: "cancelled",
    });
    api.streams[0]!.end();
    await flush();
  });
  await act(async () => { await opened; });
  assert.equal(api.streams.length, 2);
  assert.ok(api.streams[1]!.path.includes("/runs/run-2/events"));
  assert.equal(api.calls.some((call) => call.path === "/api/sessions/a/runs/run-2/cancel"), false);
  await view.close();
});

test("a Session opened mid-run lands that answer before the queued run takes the stream state", async () => {
  // openSession follows the executing run and returns without settling; the
  // drain that then follows the queued run must settle first, or clearing the
  // stream state for the next run would take the finished answer off screen.
  const api = backend();
  const { opened, view } = await openWithActiveRun(api);
  await act(async () => { await view.handle.actions.send("follow-up"); });

  api.state.messages.a = [
    { content: "first question", createdAt: "2026-01-01T00:00:00.000Z", id: "m1", role: "user" },
    { content: "the stored answer", createdAt: "2026-01-01T00:00:01.000Z", id: "m2", role: "assistant" },
  ];
  api.state.runs.a = [
    run({ id: "run-1", prompt: "first question", status: "completed" }),
    run({ id: "run-2", prompt: "follow-up", queueOrder: 2 }),
  ];
  await act(async () => {
    api.streams[0]!.emit({
      type: "run.status",
      run: run({ id: "run-1", prompt: "first question", status: "completed" }),
      status: "completed",
    });
    api.streams[0]!.end();
    await flush();
  });
  await act(async () => { await opened; });
  await act(async () => { await flush(); });

  assert.equal(api.streams.length, 2);
  assert.ok(api.streams[1]!.path.includes("/runs/run-2/events"));
  assert.equal(
    view.handle.state.detail?.messages.at(-1)?.content,
    "the stored answer",
    "the finished run reached the transcript before the next run cleared it",
  );
  await view.close();
});

test("two Sessions drain their own queues independently", async () => {
  const api = backend();
  // Session A is mid-drain: its run finished and its follow-up's wire is open.
  const { view } = await openWithActiveRun(api);
  await act(async () => { await view.handle.actions.send("follow-up"); });
  api.state.runs.a = [
    run({ id: "run-1", prompt: "first question", status: "completed" }),
    run({ id: "run-2", prompt: "follow-up", queueOrder: 2 }),
  ];
  await act(async () => {
    api.streams[0]!.emit({
      type: "run.status",
      run: run({ id: "run-1", prompt: "first question", status: "completed" }),
      status: "completed",
    });
    api.streams[0]!.end();
    await flush();
  });
  assert.equal(api.streams.length, 2);
  assert.ok(api.streams[1]!.path.includes("/api/sessions/a/runs/run-2/events"));

  // Session B has its own waiting run. A's open follow must not stand in its way.
  api.state.runs.b = [run({ id: "run-1", prompt: "B question", sessionId: "b" })];
  await act(async () => { await view.handle.actions.openSession("b"); });
  await act(async () => { await flush(); });
  assert.ok(
    api.streams.some((stream) => stream.path.includes("/api/sessions/b/runs/run-1/events")),
    "B's queued run is followed while A is still draining",
  );
  await view.close();
});

test("a queued row is withdrawn from its own ✕, and says so when the run already started", async () => {
  const api = backend();
  const { opened, view } = await openWithActiveRun(api);
  await act(async () => { await view.handle.actions.send("follow-up"); });
  const queued = view.handle.state.queuedRuns[0];
  assert.ok(queued);

  await act(async () => { await view.handle.actions.cancelQueuedRun(queued!); });
  assert.ok(api.calls.some((call) => call.path === "/api/sessions/a/runs/run-2/cancel"));
  assert.deepEqual(view.handle.state.queuedRuns, []);
  assert.equal(view.handle.state.toasts.at(-1)?.message, TEXT.composer.queuedCancelled);
  assert.equal(view.handle.state.toasts.at(-1)?.tone, "info");

  // A withdrawal that loses the race is reported, not pretended: the run has
  // started, so only 停止 can cancel it.
  api.state.cancelAnswer = "running";
  await act(async () => { await view.handle.actions.send("a second follow-up"); });
  const late = view.handle.state.queuedRuns[0];
  assert.ok(late);
  await act(async () => { await view.handle.actions.cancelQueuedRun(late!); });
  assert.deepEqual(view.handle.state.queuedRuns, []);
  assert.equal(view.handle.state.toasts.at(-1)?.message, TEXT.composer.queuedStarted);

  // Leave the active wire open so the unmount aborts it; nothing else to settle.
  await view.close();
  await act(async () => { await opened.catch(() => undefined); });
});

test("a refused queued submit hands the sentence back instead of losing it", async () => {
  const api = backend();
  const { opened, view } = await openWithActiveRun(api);
  api.state.submitError = "Session is archived and read-only";

  await act(async () => { await view.handle.actions.send("follow-up"); });
  assert.deepEqual(view.handle.state.queuedRuns, [], "a refused message leaves no row");
  assert.equal(view.handle.state.draftRestore?.text, "follow-up", "the sentence is handed back");
  assert.equal(view.handle.state.toasts.at(-1)?.tone, "error");
  assert.equal(view.handle.state.toasts.at(-1)?.message, "Session is archived and read-only");

  // A restored draft belongs to the Session it failed in.
  await act(async () => { await view.handle.actions.openSession("b"); });
  assert.equal(view.handle.state.draftRestore, undefined);

  await view.close();
  await act(async () => { await opened.catch(() => undefined); });
});

test("the already-started withdrawal says the stop was requested, not that one should be pressed", () => {
  for (const copy of [ZH.composer.queuedStarted, EN.composer.queuedStarted]) {
    assert.match(copy, /stop|停止/iu);
    // The request already aborted the run; pointing at 停止 would ask for the
    // same stop a second time.
    assert.doesNotMatch(copy, /请用|press Stop/iu);
  }
});

// ── the composer itself ─────────────────────────────────────────────────────

function composer(props: {
  cancelRun?: (run: SessionRun) => void;
  draftRestore?: { nonce: number; text: string };
  queuedRuns?: SessionRun[];
  readOnlyReason?: string;
  running?: boolean;
  send?: (content: string) => void;
}) {
  return (
    <Composer
      attachments={[]}
      models={[{ id: "m1", name: "测试模型" } as never]}
      onApprovalMode={() => {}}
      onCancelQueuedRun={props.cancelRun}
      onClearAttachments={() => {}}
      draftRestore={props.draftRestore}
      onCreateProject={() => {}}
      onOpenSettings={() => {}}
      onRemoveAttachment={() => {}}
      onRetryAttachment={() => {}}
      onSelectModel={() => {}}
      onSelectProject={() => {}}
      onSend={(content) => { props.send?.(content); }}
      onStop={() => {}}
      onUpload={() => {}}
      projects={[]}
      queuedRuns={props.queuedRuns}
      readOnlyReason={props.readOnlyReason}
      running={props.running ?? false}
      selectedModelId="m1"
      surfaceKey="s1"
      uploading={false}
    />
  );
}

test("the composer keeps its input and its queue control while a run is active", () => {
  const markup = renderToStaticMarkup(composer({ running: true }));
  assert.doesNotMatch(markup, /<textarea[^>]*disabled/, "the input stays writable during a run");
  assert.match(markup, new RegExp(`aria-label="${TEXT.composer.queueSend}"`));
  assert.match(markup, new RegExp(`aria-label="${TEXT.composer.stop}"`));
});

test("a read-only session still takes the input away", () => {
  const markup = renderToStaticMarkup(composer({ readOnlyReason: TEXT.errors.archivedComposer, running: true }));
  assert.match(markup, /<textarea[^>]*disabled/);
});

test("typing during a run enables the queue control, and the row's ✕ withdraws that run", async () => {
  const sent: string[] = [];
  const cancelled: string[] = [];
  let renderer!: ReactTestRenderer;
  await act(async () => { renderer = create(composer({ running: true, send: (content) => sent.push(content) })); });
  try {
    const area = renderer.root.findByProps({ id: "composer-textarea" });
    assert.ok(!area.props.disabled, "the old locked composer disabled this field");
    await act(async () => {
      (area.props.onChange as (event: { target: { value: string } }) => void)({ target: { value: "排队的问题" } });
    });
    const queue = renderer.root.findByProps({ "aria-label": TEXT.composer.queueSend });
    assert.equal(queue.props.disabled, false);
    await act(async () => { (queue.props.onClick as () => void)(); });
    assert.deepEqual(sent, ["排队的问题"]);

    // The row is the receipt, with the state word and a per-run withdraw.
    await act(async () => {
      renderer.update(composer({
        cancelRun: (entry) => cancelled.push(entry.id),
        queuedRuns: [run({ id: "run-9", prompt: "排队的问题" })],
        running: true,
      }));
    });
    const row = renderer.root.findByProps({ "aria-label": TEXT.composer.queuedRuns });
    assert.equal(row.type, "section");
    assert.equal(renderer.root.findByProps({ className: "composer-queued-state" }).props.children,
      TEXT.composer.queuedAfterRun);
    assert.equal(renderer.root.findByProps({ title: "排队的问题" }).props.children, "排队的问题");
    const withdraw = renderer.root.findByProps({ "aria-label": TEXT.composer.withdrawQueuedRun });
    await act(async () => { (withdraw.props.onClick as () => void)(); });
    assert.deepEqual(cancelled, ["run-9"]);
  } finally {
    await act(async () => { renderer.unmount(); });
  }
});

test("a restored draft lands in the input, and never replaces newer typing", async () => {
  let renderer!: ReactTestRenderer;
  await act(async () => { renderer = create(composer({ draftRestore: { nonce: 1, text: "排队的问题" }, running: true })); });
  try {
    const area = () => renderer.root.findByProps({ id: "composer-textarea" });
    await act(async () => { await tick(); });
    assert.equal(area().props.value, "排队的问题", "the refused sentence is back in the box");

    // The reader typed something else after the failure: their newer draft wins.
    await act(async () => {
      (area().props.onChange as (event: { target: { value: string } }) => void)({ target: { value: "新的草稿" } });
    });
    await act(async () => {
      renderer.update(composer({ draftRestore: { nonce: 2, text: "排队的问题" }, running: true }));
    });
    assert.equal(area().props.value, "新的草稿");

    // An empty box takes the next restored failure.
    await act(async () => {
      (area().props.onChange as (event: { target: { value: string } }) => void)({ target: { value: "" } });
    });
    await act(async () => {
      renderer.update(composer({ draftRestore: { nonce: 3, text: "再试一次" }, running: true }));
    });
    assert.equal(area().props.value, "再试一次");
  } finally {
    await act(async () => { renderer.unmount(); });
  }
});
