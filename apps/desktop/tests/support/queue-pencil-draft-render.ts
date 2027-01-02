// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { register } from "node:module";
import React from "react";
import { DEFAULT_REVIEWER_SPECIALIST_LEVEL } from "@sciencediscovery/schema";
import { act, create, type ReactTestInstance } from "./dom-renderer.js";
import type { ModelProfile, Project, Session, SessionRun } from "../../src/api/types.js";
import { GUIDE_STORAGE_KEY, LOCALE_STORAGE_KEY, SIDEBAR_STORAGE_KEY } from "../../src/state/storage.js";
import { TEXT } from "../../src/text.js";

// F31: the pencil's recall must never replace a sentence the reader typed.
// With a draft in the composer, pressing ✏ on a queued row keeps the row and
// reports why; with an empty composer the row comes back as the draft.
// F36: the recall's restore never sends without a live run behind it — the
// sentence joins the draft instead, because a send with no live run is an
// execution the reader never asked for.

const storage = new Map<string, string>([[GUIDE_STORAGE_KEY, "1"], [LOCALE_STORAGE_KEY, "zh-CN"]]);
const localStorage = {
  getItem: (key: string) => storage.get(key) ?? null,
  setItem: (key: string, value: string) => { storage.set(key, value); },
  removeItem: (key: string) => { storage.delete(key); },
};
const fakeWindow = Object.assign(new EventTarget(), {
  innerWidth: 1440,
  localStorage,
  sdShell: { wizardIntroDone: true },
  location: { hash: "", pathname: "/", origin: "http://render.example.test" },
  history: { replaceState: () => {} },
  setInterval: () => 1,
  clearInterval: () => {},
  setTimeout,
  clearTimeout,
});
const fakeDocument = Object.assign(new EventTarget(), {
  documentElement: { lang: "" },
  visibilityState: "visible",
  querySelector: () => null,
  querySelectorAll: () => [] as Element[],
  getElementById: () => null,
  createElement: () => ({ style: {} as CSSStyleDeclaration, setAttribute: () => {} }),
});
Object.assign(globalThis, { React, window: fakeWindow, document: fakeDocument, localStorage, IS_REACT_ACT_ENVIRONMENT: true });
register("./render-css-loader.mjs", import.meta.url);
const { App } = await import("../../src/App.js");

const now = new Date().toISOString();
const initialToken = randomUUID();
const sessionId = randomUUID();
function model(id: string, name: string): ModelProfile {
  return { id, name, model: id, baseUrl: "https://models.example.test/v1", createdAt: now, updatedAt: now,
    hasApiToken: true, proxyPolicy: "inherit", vision: false };
}
const first = model("alpha", "Alpha model");
const session: Session = {
  id: sessionId, projectId: "inbox", title: "Queued session", modelId: first.id,
  settingsOverrides: { modelId: first.id }, createdAt: now, updatedAt: now, approvalMode: "ask_for_dangerous",
  permissionEpochId: randomUUID(), reviewerAutomaticReviewEnabled: true, reviewerSpecialistLevel: DEFAULT_REVIEWER_SPECIALIST_LEVEL,
  enabledConnectorIds: [], enabledSkillIds: [], reviewCriteria: [], reviewMode: "auto", semanticReviewEnabled: true,
};
const inbox: Project = { id: "inbox", name: "Inbox", kind: "inbox", createdAt: now, remoteRunnerHostIds: [], settingsOverrides: {} };
const settings = { overrides: {}, effective: { modelId: first.id }, sources: {} };

let queued: SessionRun[] = [
  { id: "live", prompt: "first question", status: "running", queueOrder: 0, createdAt: now, updatedAt: now } as unknown as SessionRun,
  { id: "q1", prompt: "queued one", status: "queued", queueOrder: 1, createdAt: now, updatedAt: now } as unknown as SessionRun,
];
const calls: string[] = [];
const unexpected: string[] = [];
/** Resolves when the in-flight cancel may answer (F33's window holder). */
let releaseCancel: (() => void) | undefined;
let holdCancel = false;
/** Ends the live run's wire the way the server would: one terminal
 *  run.status frame, then the stream closes. Settling that wire is what puts
 *  the running flag back down — the F36 window closing. */
let endLiveRun: (() => void) | undefined;
/** The prompt the next restore-send carries, so the fake answers with the
 *  sentence the case expects to see back in the queue. */
let restorePrompt: string | undefined;
globalThis.fetch = async (input: RequestInfo | URL, init: RequestInit = {}) => {
  const url = new URL(String(input), "http://render.example.test");
  const path = url.pathname;
  const method = init.method ?? "GET";
  calls.push(`${method} ${path}`);
  let result: unknown;
  if (url.hostname === "api.github.com") result = { stargazers_count: 1 };
  else if (path === "/api/health") result = { status: "ok" };
  else if (/^\/api\/sessions\/[^/]+\/runs\/[^/]+\/cancel$/u.test(path) && method === "POST") {
    // The recall's own answer: the run comes back cancelled, which is what
    // lets the prompt land in the composer as the draft. The F33 leg holds
    // the answer until the case says the reader has typed.
    const cancelledId = path.split("/")[5]!;
    const cancelledRun = queued.find(run => run.id === cancelledId);
    queued = queued.filter(run => run.id !== cancelledId);
    const answer = cancelledRun ?? { id: cancelledId, prompt: "queued one", status: "queued", queueOrder: 1, createdAt: now, updatedAt: now } as unknown as SessionRun;
    if (holdCancel) await new Promise<void>(resolve => { releaseCancel = resolve; });
    result = { ...(answer as object), status: "cancelled" };
  }
  else if (path === "/api/models") result = [first];
  else if (path === "/api/specialists" || path === "/api/skills") result = [];
  else if (path === "/api/providers") result = { providers: [], presets: [] };
  else if (path === "/api/settings") result = { ...settings, overrides: {} };
  else if (path === "/api/evolve/status") result = { state: "ready", canInitialize: false };
  else if (path === "/api/evolve/runs") result = [];
  else if (method === "GET" && /^\/api\/sessions\/[^/]+\/background-tasks$/u.test(path)) result = { tasks: [], counts: { active: 0, blocked: 0, paused: 0, completed: 0 } };
  else if (path === "/api/inbox" && method === "POST") result = inbox;
  else if (path === "/api/inbox") result = inbox;
  else if (path === "/api/projects") result = [inbox];
  else if (/^\/api\/projects\/[^/]+\/settings$/u.test(path)) result = settings;
  else if (/^\/api\/projects\/[^/]+\/sessions$/u.test(path) && method === "POST") {
    // The sidebar's new-session button creates one for real; an empty shell
    // is enough — the case only needs the view to leave the queued session.
    result = { ...session, id: randomUUID(), messages: [] };
  } else if (/^\/api\/projects\/[^/]+\/sessions$/u.test(path) && method === "GET") result = [session];
  else if (/^\/api\/sessions\/[^/]+\/messages$/u.test(path) && method === "POST") {
    // The restore path's re-send (F35): the queued submit's own wire, an SSE
    // stream that names the slot and stays open the way the server holds it.
    const restored = { id: "q1-restore", prompt: restorePrompt ?? "restored", status: "queued", queueOrder: queued.length, createdAt: now, updatedAt: now } as unknown as SessionRun;
    queued = [...queued, restored];
    const frame = `data: ${JSON.stringify({ run: restored, type: "run.queued" })}\n\n`;
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(frame));
        // Held open like the queue-branch wire the server holds.
      },
    });
    return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
  } else if (/^\/api\/sessions\/[^/]+\/(artifact-directory|artifact-outputs|artifacts|execution-runs|files|runs)$/u.test(path)) {
    // The live run's terminal frame took it out of the server's own listing
    // (F36): a finished run is not a live one, whatever the local mirror
    // still holds.
    const liveEnded = queued.every(run => run.id !== "live" || run.status !== "running");
    result = path.endsWith("/runs")
      ? (liveEnded ? queued.filter(run => run.id !== "live") : queued)
      : [];
  } else if (method === "GET" && /^\/api\/sessions\/[^/]+\/idea-tree\/research$/u.test(path)) result = { items: [] };
  else if (method === "GET" && /^\/api\/sessions\/[^/]+\/idea-tree\/graph$/u.test(path)) result = { graph: null, hasIdeaTreeRun: false, treeIds: [] };
  else if (/^\/api\/sessions\/[^/]+\/usage$/u.test(path)) result = { sessionId, totals: null, byRun: [], byModel: [], byInvocationKind: [], invocations: [] };
  else if (method === "GET" && /^\/api\/sessions\/[^/]+\/schedules$/u.test(path)) result = { schedules: [], total: 0 };
  else if (method === "GET" && /^\/api\/sessions\/[^/]+\/configuration-requests$/u.test(path)) result = { items: [] };
  else if (/^\/api\/sessions\/[^/]+\/(artifact-reviews|reviewer-audit-tasks)$/u.test(path)) result = [];
  else if (path === "/api/reviewer-specialist/settings") result = { enabled: true, feedbackPolicy: "auto" };
  else if (/^\/api\/sessions\/[^/]+\/reviewer-specialist\/settings$/u.test(path)) result = { automaticReviewEnabled: true, level: DEFAULT_REVIEWER_SPECIALIST_LEVEL };
  else if (/^\/api\/sessions\/[^/]+\/settings$/u.test(path)) result = settings;
  else if (/^\/api\/sessions\/[^/]+$/u.test(path)) result = { ...session, messages: [], runs: queued };
  else if (/\/runs\/[^/]+\/events$/u.test(path)) {
    // The live run's own wire. When the case ends it (F36), one terminal
    // run.status frame goes out and the stream closes — the settle that
    // follows is what drops the running flag, exactly as a real server
    // closing a finished run's wire does.
    const runId = path.split("/")[5];
    if (runId === "live") {
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          endLiveRun = () => {
            const finished = { id: "live", prompt: "first question", status: "completed", queueOrder: 0, createdAt: now, updatedAt: now } as unknown as SessionRun;
            queued = queued.map(run => run.id === "live" ? finished : run);
            controller.enqueue(new TextEncoder().encode(`data: ${JSON.stringify({ run: finished, status: "completed", type: "run.status" })}\n\n`));
            controller.close();
          };
        },
      });
      return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
    }
    const body = new ReadableStream<Uint8Array>({ start() { /* held open */ } });
    return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
  } else {
    unexpected.push(`${method} ${path}`);
    return Response.json({ error: `Unexpected request: ${method} ${path}` }, { status: 500 });
  }
  return Response.json(result);
};

let renderer: ReturnType<typeof create> | undefined;
function root() { assert.ok(renderer); return renderer.root; }
function textarea(): ReactTestInstance {
  const field = root().findAllByType("textarea");
  assert.equal(field.length, 1, "one composer textarea");
  const node = field[0];
  assert.ok(node);
  return node;
}
function pencilButtons(): ReactTestInstance[] {
  return root().findAllByProps({ "aria-label": TEXT.conversation.queuedEdit });
}

try {
  await act(async () => { renderer = create(React.createElement(App, { initialToken })); });
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 300)); });

  const sessionButtons = root().findAllByProps({ className: "side-session" });
  assert.ok(sessionButtons.length >= 1, "the session row is rendered");
  const openHandler = sessionButtons[0]!.props.onClick;
  assert.ok(typeof openHandler === "function");
  for (let round = 0; round < 6; round += 1) {
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 150)); });
  }

  // The queued row is there and its pencil is reachable.
  const pencils = pencilButtons();
  assert.equal(pencils.length, 1, "the queued row's pencil");
  const pencilClick = pencils[0]!.props.onClick;
  assert.ok(typeof pencilClick === "function");

  // The reader types a sentence of their own.
  const field = textarea();
  await act(async () => {
    const change = field.props.onChange;
    assert.ok(typeof change === "function");
    await change({ target: { value: "draft the pencil must keep" } });
  });
  assert.equal(textarea().props.value, "draft the pencil must keep", "the draft is in the field");

  // The pencil is pressed with the draft in place (F31): the row must stay,
  // the draft must stay, and no cancel may reach the server.
  const cancelsBefore = calls.filter(entry => entry.includes("/cancel")).length;
  await act(async () => { await pencilClick(); });
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 200)); });
  const cancelsAfter = calls.filter(entry => entry.includes("/cancel")).length;
  assert.equal(cancelsAfter, cancelsBefore, "the guarded recall sent no cancel (F31)");
  assert.equal(textarea().props.value, "draft the pencil must keep", "the reader's draft survived the recall press (F31)");
  const rows = root().findAllByProps({ "aria-label": TEXT.conversation.queuedCancel });
  assert.equal(rows.length, 1, "the queued row stayed in the queue (F31)");
  // The refusal spoke: the kept-draft notice is on the toast viewport.
  const notice = root().findAllByProps({ role: "status" })
    .some(viewport => nodeToText(viewport).includes(TEXT.conversation.queuedEditDraftKept));
  assert.ok(notice, "the kept-draft notice reported (F31)");

  // F33, first leg: with the composer empty the pencil starts the cancel,
  // the reader types inside the round-trip window, and the answer lands after
  // — the seed must not replace the words typed during the flight, and the
  // recalled sentence must not be lost either (F35): it goes back through
  // the send path and the queue shows it again.
  restorePrompt = "queued one";
  await act(async () => {
    const change = textarea().props.onChange;
    assert.ok(typeof change === "function");
    await change({ target: { value: "" } });
  });
  holdCancel = true;
  await act(async () => { void pencilClick(); });
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 100)); });
  // The reader types inside the round-trip window.
  await act(async () => {
    const change = textarea().props.onChange;
    assert.ok(typeof change === "function");
    await change({ target: { value: "typed during the flight" } });
  });
  assert.equal(textarea().props.value, "typed during the flight", "the in-flight words are in the field");
  releaseCancel?.();
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 300)); });
  assert.ok(calls.some(entry => entry.endsWith("/runs/q1/cancel") && entry.startsWith("POST ")), "the recall cancelled the row");
  assert.equal(textarea().props.value, "typed during the flight", "the seed did not replace the words typed during the flight (F33)");
  // The sentence went back the way it came (F35): the send path queued it
  // behind the live run, and the row is on the wall again.
  assert.ok(
    calls.some(entry => entry === `POST /api/sessions/${sessionId}/messages`),
    "the restore re-sent the sentence through the normal path (F35)",
  );
  const lostNotice = root().findAllByProps({ role: "status" })
    .some(viewport => nodeToText(viewport).includes(TEXT.conversation.queuedEditLostToDraft));
  assert.ok(lostNotice, "the lost-recall notice reported (F35)");
  // The row is the sentence, not just a row (F37): a restore that wrote the
  // wrong prompt would still count one row, so the text the queue shows is
  // what the assertion reads.
  const restoredPrompts = root().findAllByProps({ className: "queued-run-prompt" })
    .map(row => nodeToText(row));
  assert.equal(restoredPrompts.length, 1, "the restored sentence is back in the queue (F35)");
  assert.ok(restoredPrompts[0]!.includes("queued one"), "the restored row carries the recalled sentence (F37)");

  // F34, the happy path back in the proof: with the composer empty the
  // pencil's recall really does land the row's sentence in the field. A new
  // queued row arrives, the reader clears the in-flight words away, and the
  // recall goes through unguarded: cancel out, seed in — this is the leg a
  // permanently-refusing regression (a misread draftRef, an always-kept
  // guard) would lose while the two guarded legs above stay green.
  queued = [
    { id: "live", prompt: "first question", status: "running", queueOrder: 0, createdAt: now, updatedAt: now } as unknown as SessionRun,
    { id: "q2", prompt: "queued two", status: "queued", queueOrder: 1, createdAt: now, updatedAt: now } as unknown as SessionRun,
  ];
  holdCancel = false;
  await act(async () => {
    const change = textarea().props.onChange;
    assert.ok(typeof change === "function");
    await change({ target: { value: "" } });
  });
  // Re-open the session by leaving it first: same-session re-entry is a
  // no-op in the app, so the case goes out through the sidebar's own
  // new-session button and comes back through the session row — the leave
  // clears the view and the return re-reads the runs list, where the fresh
  // queued row is waiting.
  const newRow = root().findAllByProps({ className: "side-new" })[0];
  assert.ok(newRow !== undefined, "the sidebar's new-session button is rendered");
  const startDraft = newRow!.props.onClick;
  assert.ok(typeof startDraft === "function");
  await act(async () => { void startDraft(); });
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 200)); });
  assert.equal(pencilButtons().length, 0, "leaving cleared the queue panel");
  const sessionRows = root().findAllByProps({ className: "side-session" });
  assert.ok(sessionRows.length >= 1, "the session row is rendered");
  const openAgain = sessionRows[0]!.props.onClick;
  assert.ok(typeof openAgain === "function");
  await act(async () => { void openAgain(); });
  for (let round = 0; round < 6; round += 1) {
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 150)); });
  }
  const pencilsAgain = pencilButtons();
  assert.equal(pencilsAgain.length, 1, "a fresh queued row's pencil");
  const happyClick = pencilsAgain[0]!.props.onClick;
  assert.ok(typeof happyClick === "function");
  assert.equal(textarea().props.value, "", "the composer is empty before the happy recall");
  await act(async () => { await happyClick(); });
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 300)); });
  assert.ok(calls.some(entry => entry.endsWith("/runs/q2/cancel") && entry.startsWith("POST ")), "the happy recall cancelled the fresh row");
  assert.equal(textarea().props.value, "queued two", "the fresh row's prompt landed in the composer (F34)");

  // F36: the live run ends inside the recall's window, so there is nothing
  // left to queue behind when the cancel answers. The restore must not send
  // then — a send with no live run is an execution the reader never asked
  // for — so the sentence joins the draft instead, and the reader is told.
  // The wire's end is staged first (the live run goes terminal on its own
  // follow), the cancel is still held, the reader types, and only then does
  // the cancel answer — the window closed while it was in flight.
  queued = [
    { id: "live", prompt: "first question", status: "running", queueOrder: 0, createdAt: now, updatedAt: now } as unknown as SessionRun,
    { id: "q3", prompt: "queued three", status: "queued", queueOrder: 1, createdAt: now, updatedAt: now } as unknown as SessionRun,
  ];
  await act(async () => {
    const change = textarea().props.onChange;
    assert.ok(typeof change === "function");
    await change({ target: { value: "" } });
  });
  // Leave and come back, as the fresh row needs its runs list re-read: the
  // same re-entry no-op the F34 leg goes around.
  await act(async () => { void startDraft(); });
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 200)); });
  assert.equal(pencilButtons().length, 0, "leaving cleared the queue panel again");
  const sessionRowsF36 = root().findAllByProps({ className: "side-session" });
  assert.ok(sessionRowsF36.length >= 1, "the session row is rendered for the F36 leg");
  const openF36 = sessionRowsF36[0]!.props.onClick;
  assert.ok(typeof openF36 === "function");
  await act(async () => { void openF36(); });
  for (let round = 0; round < 6; round += 1) {
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 150)); });
  }
  const windowPencils = pencilButtons();
  assert.equal(windowPencils.length, 1, "the third leg's queued row is rendered");
  const windowClick = windowPencils[0]!.props.onClick;
  assert.ok(typeof windowClick === "function");
  // The cancel goes out and is held; the live run's wire ends inside the
  // window — its terminal frame closes the stream, the settle finds no
  // queue entry to hand off to (the cancel already took the row out of the
  // fake's list), and the running flag lands back down.
  holdCancel = true;
  await act(async () => { void windowClick(); });
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 100)); });
  await act(async () => { endLiveRun?.(); });
  for (let round = 0; round < 10; round += 1) {
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 150)); });
  }
  // The reader types inside the same window.
  await act(async () => {
    const change = textarea().props.onChange;
    assert.ok(typeof change === "function");
    await change({ target: { value: "typed during the end" } });
  });
  const sendsBefore = calls.filter(entry => entry === `POST /api/sessions/${sessionId}/messages`).length;
  releaseCancel?.();
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 400)); });
  const sendsAfter = calls.filter(entry => entry === `POST /api/sessions/${sessionId}/messages`).length;
  assert.equal(sendsAfter, sendsBefore, "the restore did not send without a live run (F36)");
  assert.equal(
    textarea().props.value,
    "typed during the end\nqueued three",
    "the sentence joined the draft instead of being sent (F36)",
  );
  const noLiveRunNotice = root().findAllByProps({ role: "status" })
    .some(viewport => nodeToText(viewport).includes(TEXT.conversation.queuedEditNoLiveRun));
  assert.ok(noLiveRunNotice, "the no-live-run notice reported (F36)");

  // F41: the same window again, but this time the keystroke is only in the
  // field — the shell's draft report has not run, so when the cancel answers
  // the recall still looks like the only copy the sentence has, and the seed
  // goes out with the queue's own `origin` on it. The composer's guard sees
  // the words the reader typed and refuses the seed, and the refusal carries
  // the origin through: the shell's gate lets the queue's recall restore the
  // sentence, where a skipped send's back-fill — the same refusal, no origin
  // — is left dropped as it was before this PR. Delete the gate, or the
  // composer's origin field, and this leg is the one that goes red.
  queued = [
    { id: "live", prompt: "first question", status: "running", queueOrder: 0, createdAt: now, updatedAt: now } as unknown as SessionRun,
    { id: "q5", prompt: "queued five", status: "queued", queueOrder: 1, createdAt: now, updatedAt: now } as unknown as SessionRun,
  ];
  await act(async () => {
    const change = textarea().props.onChange;
    assert.ok(typeof change === "function");
    await change({ target: { value: "" } });
  });
  await act(async () => { void startDraft(); });
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 200)); });
  const sessionRowsF41 = root().findAllByProps({ className: "side-session" });
  assert.ok(sessionRowsF41.length >= 1, "the session row is rendered for the F41 leg");
  const openF41 = sessionRowsF41[0]!.props.onClick;
  assert.ok(typeof openF41 === "function");
  await act(async () => { void openF41(); });
  for (let round = 0; round < 6; round += 1) {
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 150)); });
  }
  const originPencils = pencilButtons();
  assert.equal(originPencils.length, 1, "the F41 leg's queued row is rendered");
  const originClick = originPencils[0]!.props.onClick;
  assert.ok(typeof originClick === "function");
  holdCancel = true;
  await act(async () => { void originClick(); });
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 100)); });
  // The live run ends inside the window, as before: nothing is left to queue
  // behind, so the restore that follows must join the draft, not send.
  await act(async () => { await endLiveRun?.(); });
  for (let round = 0; round < 10; round += 1) {
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 150)); });
  }
  // The keystroke lands in the field only: no await, no act — the shell's
  // report of the draft stays a tick behind, exactly as the same-tick case
  // the send path already pins.
  const originChange = textarea().props.onChange as
    | ((event: { target: { value: string } }) => void)
    | undefined;
  assert.ok(typeof originChange === "function");
  originChange({ target: { value: "typed inside the window" } });
  const originSendsBefore = calls.filter(entry => entry === `POST /api/sessions/${sessionId}/messages`).length;
  releaseCancel?.();
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 400)); });
  const originSendsAfter = calls.filter(entry => entry === `POST /api/sessions/${sessionId}/messages`).length;
  assert.equal(originSendsAfter, originSendsBefore, "the refused recall's restore did not send (F41)");
  assert.equal(
    textarea().props.value,
    "typed inside the window\nqueued five",
    "the seed the gate let through joined the reader's words (F41)",
  );
  const originNotice = root().findAllByProps({ role: "status" })
    .some(viewport => nodeToText(viewport).includes(TEXT.conversation.queuedEditNoLiveRun));
  assert.ok(originNotice, "the F41 restore was reported, not silent (F41)");
  assert.deepEqual(unexpected, []);
} finally {
  await act(async () => { renderer?.unmount(); });
}
function nodeToText(node: ReactTestInstance | string): string {
  return typeof node === "string" ? node : node.children.map(nodeToText).join("");
}
console.log("F31 pencil keeps the reader's draft");
