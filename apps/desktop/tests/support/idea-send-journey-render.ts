// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0 (the "License");
// One App-level journey for #1631: an Idea Tree command has to leave with a
// research task, or say why it cannot leave.
//
// The composer suite pins the send gate on its own; this script drives the
// shell that owns the parameters card, the session and the landing page, which
// is where the silent no-op was reported: a bare `/idea-tree` left the send
// button enabled, posted nothing on the welcome page, and did nothing visible.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { register } from "node:module";
import React from "react";
import { DEFAULT_REVIEWER_SPECIALIST_LEVEL } from "@sciencediscovery/schema";
import { act, create, type ReactTestInstance } from "./dom-renderer.js";
import type { ModelProfile, Project, Session } from "../../src/api/types.js";
import { GUIDE_STORAGE_KEY, LOCALE_STORAGE_KEY } from "../../src/state/storage.js";
import { TEXT } from "../../src/text.js";

const COMMAND = "/idea-tree-team";
const BARE = "/idea-tree";
const TASK = "研究钙钛矿带隙";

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
Object.assign(globalThis, { React, window: fakeWindow, document: fakeDocument, localStorage, IS_REACT_ACT_ENVIRONMENT: true });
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
/** Every message the shell actually sent, in order. A silent no-op and a sent
 *  command are told apart by this list, not by what the screen looks like. */
const messages: string[] = [];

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
  else if (path === "/api/evolve/status") result = { state: "ready", canInitialize: false };
  else if (path === "/api/evolve/runs") result = [];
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
  } else if (/^\/api\/sessions\/[^/]+\/settings$/u.test(path)) result = sessionSettings;
  else if (/^\/api\/sessions\/[^/]+\/usage$/u.test(path)) {
    const sessionId = path.split("/")[3];
    const bucket = {
      key: "total", label: "Total", invocationCount: 0, reportedInvocationCount: 0, unreportedInvocationCount: 0,
      inputTokens: null, outputTokens: null, totalTokens: null, cacheReadTokens: null, cacheWriteTokens: null, costUsd: null,
    };
    result = { sessionId, totals: bucket, byRun: [], byModel: [], byInvocationKind: [], invocations: [] };
  } else if (/^\/api\/sessions\/[^/]+\/idea-tree\/research$/u.test(path)) result = { items: [] };
  else if (/^\/api\/sessions\/[^/]+\/idea-tree\/graph$/u.test(path)) result = { graph: null, hasIdeaTreeRun: false, treeIds: [] };
  else if (/^\/api\/sessions\/[^/]+\/(configuration-requests)$/u.test(path)) result = { items: [] };
  else if (/^\/api\/sessions\/[^/]+\/(artifact-reviews|reviewer-audit-tasks|files|runs|artifact-outputs)$/u.test(path)) result = [];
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
  // A press carries an event: the composer's own menu buttons read
  // `stopPropagation` off it.
  await act(async () => { await handler({ stopPropagation() {} }); });
}
/** Let the effects a press started (settings reads, the send, the settle)
 *  finish before the next assertion. */
async function flush() {
  await act(async () => {
    for (let tick = 0; tick < 20; tick += 1) await Promise.resolve();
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
/** The parameters card's top sentence, which has to match the hand-off that
 *  opened it: the settings row only seeds, a complete typed draft is sent. */
function cardHint(): string {
  const hint = root().findAllByProps({ className: "evolve-create-confirm-hint" })[0];
  assert.ok(hint, "the card draws its hint");
  return text(hint);
}
async function openIdeaTreeFromSettings() {
  const gear = root().findAllByType("button")
    .find(node => node.props["aria-label"] === TEXT.composer.sessionSettings);
  assert.ok(gear, "会话设置 is drawn");
  await click(gear);
  const row = root().findAllByProps({ className: "session-menu-row" })
    .find(node => text(node).includes(TEXT.composer.ideaTree));
  assert.ok(row, "the idea-tree row is drawn");
  await click(row);
  await flush();
}

try {
  await act(async () => { renderer = create(React.createElement(App, { initialToken })); });
  await flush();

  // 1. The reported frame: the welcome page with nothing but `/idea-tree` in
  //    the box. The button is disabled, the hint says which task is missing,
  //    and Enter cannot post the bare command anywhere.
  assert.equal(sendButton()?.props.disabled, true, "nothing typed yet cannot be sent");
  await change(BARE);
  assert.equal(sendButton()?.props.disabled, true, "a bare command cannot start a research");
  assert.equal(hint(), TEXT.composer.ideaTreeTaskMissing, "the hint names the missing task");
  await enter();
  await flush();
  assert.deepEqual(messages, [], "the landing page posts nothing for a bare command");

  // 2. A new session, the command with its task: Enter opens the parameters
  //    card and still sends nothing.
  await click(root().findByProps({ className: "side-new" }));
  await flush();
  const opened = sessions[0];
  assert.ok(opened, "the new session was created");
  await change(`${COMMAND} ${TASK}`);
  assert.equal(sendButton()?.props.disabled, false, "the task makes the command sendable");
  assert.equal(hint(), undefined, "nothing is missing");
  await enter();
  await flush();
  const confirm = root().findAllByProps({ className: "evolve-create-submit" })[0];
  assert.ok(confirm, "the parameters card is open");
  assert.equal(cardHint(), TEXT.ideaTreeOverride.hintSend,
    "the card says confirming sends the draft that already carries its task");
  assert.deepEqual(messages, [], "the card collects parameters before anything leaves");

  // 3. Confirming sends the draft once, through the shell, and the composer it
  //    came from is empty afterwards — no token, no message left behind.
  await click(confirm);
  await flush();
  assert.deepEqual(messages, [`${COMMAND} ${TASK}`], "confirming sent the command with its task, once");
  assert.equal(composerField().props.value, "", "the sent draft left the box");
  assert.equal(tokenDrawn(), false, "no token was seeded when the message had already left");
  assert.equal(root().findAllByProps({ className: "evolve-create-submit" }).length, 0,
    "the card is closed after sending");

  // 4. The same session, the bare command again: still no silent no-op.
  await change(BARE);
  assert.equal(sendButton()?.props.disabled, true, "a bare command is not sendable in a session either");
  assert.equal(hint(), TEXT.composer.ideaTreeTaskMissing, "the hint is there in a session too");
  await enter();
  await flush();
  assert.deepEqual(messages, [`${COMMAND} ${TASK}`], "Enter on a bare command sends nothing");

  // 5. 会话设置's hand-off stays seed-only, and a draft that was itself the
  //    command seeds the token with an empty task — the hint asks for it.
  await openIdeaTreeFromSettings();
  const seedConfirm = root().findAllByProps({ className: "evolve-create-submit" })[0];
  assert.ok(seedConfirm, "the parameters card is open from 会话设置");
  // The same card promises only a seed here: this hand-off never sends.
  assert.equal(cardHint(), TEXT.ideaTreeOverride.hintSeed,
    "the settings row says confirming places the command, not that it sends");
  await click(seedConfirm);
  await flush();
  assert.deepEqual(messages, [`${COMMAND} ${TASK}`], "the settings row never sends");
  assert.equal(tokenDrawn(), true, "the settings row seeds the token");
  assert.equal(composerField().props.value, "", "a draft that was only the command contributes no task");
  assert.equal(sendButton()?.props.disabled, true, "the seeded token without a task is not sendable");
  assert.equal(hint(), TEXT.composer.ideaTreeTaskMissing, "the seeded token asks for the missing task");

  // 6. The settings row with a command that already carries its task: still
  //    seed-only, and the card still says so. This is the case where a shared
  //    "confirm sends" hint would have been a lie.
  const clear = root().findAllByType("button")
    .find(node => node.props["aria-label"] === TEXT.composer.clearCommand);
  assert.ok(clear, "the token can be removed");
  await click(clear);
  await change(`${COMMAND} ${TASK}`);
  await openIdeaTreeFromSettings();
  const typedSeedConfirm = root().findAllByProps({ className: "evolve-create-submit" })[0];
  assert.ok(typedSeedConfirm, "the parameters card is open from 会话设置 with a complete draft");
  assert.equal(cardHint(), TEXT.ideaTreeOverride.hintSeed,
    "a complete draft opened from 会话设置 is still only seeded");
  await click(typedSeedConfirm);
  await flush();
  assert.deepEqual(messages, [`${COMMAND} ${TASK}`], "the settings row does not send even with a complete draft");
  assert.equal(tokenDrawn(), true, "the token is seeded");
  assert.equal(composerField().props.value, TASK, "the task under the command is seeded with it");
  assert.equal(sendButton()?.props.disabled, false, "the reader can send the seeded draft");

  assert.deepEqual(unexpected, []);
} finally {
  await act(async () => { renderer?.unmount(); });
}
console.log("Journey: a bare Idea Tree command never sends silently; a command with its task sends once");
