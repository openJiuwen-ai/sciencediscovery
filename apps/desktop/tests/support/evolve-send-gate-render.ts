// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0 (the "License");
// One App-level journey for #3083: while the evolve runtime is not ready, a
// seeded or typed `/evolve-design` submission makes no POST and keeps the
// draft, ordinary chat still sends, and after readiness returns the preserved
// seeded draft sends exactly once.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { register } from "node:module";
import React from "react";
import { DEFAULT_REVIEWER_SPECIALIST_LEVEL } from "@sciencediscovery/schema";
import { act, create, type ReactTestInstance } from "./dom-renderer.js";
import type { ModelProfile, Project, Session } from "../../src/api/types.js";
import { GUIDE_STORAGE_KEY, LOCALE_STORAGE_KEY } from "../../src/state/storage.js";
import { TEXT } from "../../src/text.js";

const initialToken = randomUUID();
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
const fakeDocument = Object.assign(new EventTarget(), { documentElement: { lang: "" }, visibilityState: "visible" });
// tsx's classic JSX transform also needs React in modules that use only named
// hook imports. These globals exist only for this rendering child process.
Object.assign(globalThis, {
  React,
  window: fakeWindow,
  document: fakeDocument,
  localStorage,
  IS_REACT_ACT_ENVIRONMENT: true,
});
register("./render-css-loader.mjs", import.meta.url);
const { App } = await import("../../src/App.js");

const now = new Date().toISOString();
const model: ModelProfile = {
  id: "alpha", name: "Alpha model", model: "alpha", baseUrl: "https://models.example.test/v1",
  createdAt: now, updatedAt: now, hasApiToken: true, proxyPolicy: "inherit", vision: false,
};
const inbox: Project = { id: "inbox", name: "Inbox", kind: "inbox", createdAt: now, remoteRunnerHostIds: [], settingsOverrides: {} };
function session(id: string, title: string): Session {
  return {
    id, projectId: "inbox", title, modelId: model.id, settingsOverrides: { modelId: model.id },
    createdAt: now, updatedAt: now, approvalMode: "ask_for_dangerous",
    permissionEpochId: randomUUID(), reviewerAutomaticReviewEnabled: true,
    reviewerSpecialistLevel: DEFAULT_REVIEWER_SPECIALIST_LEVEL,
    enabledConnectorIds: [], enabledSkillIds: [], reviewCriteria: [], reviewMode: "auto", semanticReviewEnabled: true,
  };
}
const sessions: Session[] = [];
let next = 0;
const ideaTreeSettings = {
  templateId: "scientific-hypothesis-general/v1", explorationIntensity: "standard",
  maxTokens: 1_000_000, maxDepth: 3, maxNodes: 40, scoreDirection: "maximize",
};
const unexpected: string[] = [];
/** Every message the shell actually posted, in order. A refused draft and a
 *  sent one are told apart by this list, not by what the screen looks like. */
const messages: string[] = [];
let statusReads = 0;
let evolveState: "ready" | "not_initialized" = "ready";

globalThis.fetch = async (input, init = {}) => {
  const url = new URL(String(input), "http://render.example.test");
  const path = url.pathname;
  const method = init.method ?? "GET";
  if (method === "POST" && /^\/api\/sessions\/[^/]+\/messages$/u.test(path)) {
    const body = JSON.parse(String(init.body ?? "{}")) as { content?: string };
    messages.push(body.content ?? "");
    // The run's own event stream: empty here, because this journey is about
    // what left the composer, not about the answer.
    return new Response("", { status: 200, headers: { "content-type": "text/event-stream" } });
  }
  let result: unknown;
  const sessionSettings = { overrides: {}, effective: { modelId: model.id }, sources: {} };
  if (url.hostname === "api.github.com") result = { stargazers_count: 1 };
  else if (path === "/api/health") result = { status: "ok" };
  else if (path === "/api/models") result = [model];
  else if (path === "/api/providers") result = { providers: [], presets: [] };
  else if (path === "/api/specialists" || path === "/api/skills") result = [];
  else if (path === "/api/settings/idea-tree") result = ideaTreeSettings;
  else if (path === "/api/settings") result = { ...sessionSettings, overrides: { modelId: model.id } };
  else if (path === "/api/evolve/status") {
    statusReads += 1;
    result = { state: evolveState, canInitialize: false };
  }
  else if (path === "/api/evolve/runs") result = [];
  else if (method === "GET" && /^\/api\/sessions\/[^/]+\/background-tasks$/u.test(path)) result = { tasks: [], counts: { active: 0, blocked: 0, paused: 0, completed: 0 } };
  else if (path === "/api/inbox") result = inbox;
  else if (path === "/api/projects") result = [inbox];
  else if (/^\/api\/projects\/[^/]+\/settings$/u.test(path)) result = sessionSettings;
  else if (/^\/api\/projects\/[^/]+\/sessions$/u.test(path)) {
    const projectId = path.split("/")[3];
    assert.ok(projectId);
    if (method === "POST") {
      next += 1;
      const created = session(`session-${next}`, `Rendered session ${next}`);
      sessions.push(created);
      result = created;
    } else {
      result = sessions.filter(candidate => candidate.projectId === projectId);
    }
  } else if (path === "/api/environments") result = [];
  else if (/^\/api\/sessions\/[^/]+\/settings$/u.test(path)) result = sessionSettings;
  else if (/^\/api\/sessions\/[^/]+\/usage$/u.test(path)) {
    const sessionId = path.split("/")[3];
    const bucket = {
      key: "total", label: "Total", invocationCount: 0, reportedInvocationCount: 0, unreportedInvocationCount: 0,
      inputTokens: null, outputTokens: null, totalTokens: null, cacheReadTokens: null, cacheWriteTokens: null, costUsd: null,
    };
    result = { sessionId, totals: bucket, byRun: [], byModel: [], byInvocationKind: [], invocations: [] };
  } else if (/^\/api\/sessions\/[^/]+\/idea-tree\/research$/u.test(path)) result = { items: [] };
  else if (/^\/api\/sessions\/[^/]+\/idea-tree\/graph$/u.test(path)) result = { graph: null, hasIdeaTreeRun: false, treeIds: [] };
  else if (method === "GET" && /^\/api\/sessions\/[^/]+\/schedules$/u.test(path)) result = { schedules: [], total: 0 };
  else if (/^\/api\/sessions\/[^/]+\/(configuration-requests)$/u.test(path)) result = { items: [] };
  else if (/^\/api\/sessions\/[^/]+\/(artifact-reviews|reviewer-audit-tasks|artifacts|files|runs|execution-runs|artifact-outputs|artifact-directory)$/u.test(path)) result = [];
  else if (/^\/api\/sessions\/[^/]+\/reviewer-specialist\/settings$/u.test(path)) {
    result = { automaticReviewEnabled: true, level: DEFAULT_REVIEWER_SPECIALIST_LEVEL };
  } else if (path === "/api/reviewer-specialist/settings") result = { enabled: true, feedbackPolicy: "auto" };
  else if (/^\/api\/sessions\/[^/]+$/u.test(path)) {
    const sessionId = path.split("/")[3];
    const record = sessions.find(candidate => candidate.id === sessionId);
    assert.ok(record, `unknown session ${sessionId}`);
    result = { ...record, messages: [] };
  } else {
    unexpected.push(`${method} ${path}`);
    return Response.json({ error: `Unexpected request: ${method} ${path}` }, { status: 500 });
  }
  return Response.json(result);
};

function text(node: ReactTestInstance | string): string {
  return typeof node === "string" ? node : node.children.map(text).join("");
}
let renderer: ReturnType<typeof create> | undefined;
function root() { assert.ok(renderer); return renderer.root; }
async function click(node: ReactTestInstance) {
  const handler = node.props.onClick;
  assert.ok(typeof handler === "function");
  await act(async () => { await handler({ stopPropagation() {} }); });
}
/** Let fetch microtasks, effects and the composer's async readiness check land. */
async function flush() {
  await act(async () => {
    for (let tick = 0; tick < 30; tick += 1) await Promise.resolve();
    await new Promise((resolve) => setTimeout(resolve, 0));
    for (let tick = 0; tick < 30; tick += 1) await Promise.resolve();
  });
}
function composerField() {
  const fields = root().findAllByProps({ id: "composer-textarea" });
  assert.equal(fields.length, 1, "one composer is drawn");
  const field = fields[0];
  assert.ok(field);
  return field;
}
function change(value: string) {
  const handler = composerField().props.onChange as (event: { target: { value: string } }) => void;
  return act(async () => { handler({ target: { value } }); });
}
function enter() {
  const handler = composerField().props.onKeyDown as (event: {
    key: string; shiftKey: boolean; preventDefault: () => void;
  }) => void;
  return act(async () => { handler({ key: "Enter", shiftKey: false, preventDefault() {} }); });
}
function sendButton() {
  return root().findAllByType("button")
    .find(node => node.props["aria-label"] === TEXT.composer.send);
}
function hint(): string | undefined {
  const node = root().findAllByProps({ className: "composer-hint" })[0];
  return node === undefined ? undefined : text(node);
}
function tokenDrawn(): boolean {
  return root().findAllByProps({ className: "composer-command" }).length > 0;
}

try {
  await act(async () => { renderer = create(React.createElement(App, { initialToken })); });
  await flush();

  // A new session, then a typed design command to open the setup dialog and
  // seed its token into the composer.
  await click(root().findByProps({ className: "side-new" }));
  await flush();
  assert.ok(sessions[0], "the new session was created");
  await change("/evolve-design 让压缩比更高");
  await enter();
  await flush();
  const confirm = root().findAllByProps({ className: "evolve-create-submit" })[0];
  assert.ok(confirm, "the ready runtime opened the design dialog");
  assert.equal(confirm.props.disabled, false, "the ready runtime enables the dialog's submit");
  const form = root().findByProps({ className: "evolve-create-body" });
  await act(async () => {
    (form.props.onSubmit as (event: { preventDefault: () => void }) => void)({ preventDefault() {} });
  });
  await flush();
  assert.equal(tokenDrawn(), true, "confirming seeded the command token");
  assert.equal(composerField().props.value, "让压缩比更高", "the task was seeded under the token");
  assert.deepEqual(messages, [], "seeding never sends");

  // The app last read `ready`; the sidecar is now down. Pressing send must
  // re-read the status, not trust the cached ready, and refuse without a POST.
  evolveState = "not_initialized";
  const readsBeforeBlocked = statusReads;
  await click(sendButton()!);
  await flush();
  assert.ok(statusReads > readsBeforeBlocked, "the send performed a fresh status read");
  assert.deepEqual(messages, [], "no message was posted while the runtime was unready");
  assert.equal(composerField().props.value, "让压缩比更高", "the seeded sentence is preserved");
  assert.equal(tokenDrawn(), true, "the command token is preserved");
  assert.equal(hint(), TEXT.composer.evolveRuntimeNotReady, "the refusal explains why it did not send");

  // Recovery: the next send reads ready again and sends the preserved token
  // and sentence exactly once.
  evolveState = "ready";
  const readsBeforeRecovery = statusReads;
  await enter();
  await flush();
  assert.ok(statusReads > readsBeforeRecovery, "the recovery send refreshed the status too");
  assert.equal(messages.length, 1, "the recovered draft sends exactly once");
  assert.equal(messages[0], "/evolve-design --algorithm puct 让压缩比更高");
  assert.equal(composerField().props.value, "", "the sent draft clears");
  assert.equal(tokenDrawn(), false, "the sent token clears");
  assert.equal(hint(), undefined, "the readiness error clears after sending");

  // A typed command is gated the same way: Enter keeps the text and opens no
  // dialog while the runtime is unready.
  evolveState = "not_initialized";
  await change("/evolve-design 第二个任务");
  await enter();
  await flush();
  assert.equal(messages.length, 1, "the typed command posted nothing while unready");
  assert.equal(composerField().props.value, "/evolve-design 第二个任务", "the typed draft is preserved");
  assert.equal(hint(), TEXT.composer.evolveRuntimeNotReady, "the typed send says why it was refused");
  assert.equal(root().findAllByProps({ className: "evolve-create-submit" }).length, 0,
    "an unready typed command does not detour through the dialog");

  // The send button is gated as well, still without losing the draft.
  await click(sendButton()!);
  await flush();
  assert.equal(messages.length, 1, "the button refusal also posted nothing");
  assert.equal(composerField().props.value, "/evolve-design 第二个任务", "the button refusal preserved the draft");

  // Ordinary chat is untouched: it posts while the evolve runtime is unready.
  await change("普通聊天消息");
  await enter();
  await flush();
  assert.equal(messages.length, 2, "ordinary chat still posted while evolve is unready");
  assert.equal(messages[1], "普通聊天消息");
  assert.equal(hint(), undefined, "ordinary chat draws no evolve readiness error");
  assert.deepEqual(unexpected, []);
} finally {
  await act(async () => { renderer?.unmount(); });
}
console.log("Journey: evolve design sends are gated while unready, preserve the draft, and recover exactly once");
