// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0 (the "License");
// One App-level journey for #1628: a hand-typed Idea Tree command must wait for
// the parameters card while the open conversation's detail read is in flight.
//
// `state.detail` is cleared during a read, but `state.sessionId` is the stable
// "a conversation is open" fact. Gating the command on `state.detail?.id` let
// the command skip the card and post immediately in that window, disagreeing
// with the card's own `state.sessionId`-based confirm gate.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { register } from "node:module";
import React from "react";
import { DEFAULT_REVIEWER_SPECIALIST_LEVEL } from "@sciencediscovery/schema";
import { act, create, type ReactTestInstance } from "./dom-renderer.js";
import type { ModelProfile, Project, Session } from "../../src/api/types.js";
import { GUIDE_STORAGE_KEY, LOCALE_STORAGE_KEY } from "../../src/state/storage.js";
import { TEXT } from "../../src/text.js";

const [language] = process.argv.slice(2);
assert.ok(language === "zh-CN" || language === "en");

const COMMAND = "/idea-tree-team";
const TASK = "研究钙钛矿带隙";

const initialToken = randomUUID();
const storage = new Map<string, string>([[GUIDE_STORAGE_KEY, "1"], [LOCALE_STORAGE_KEY, language]]);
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
Object.assign(globalThis, { React, window: fakeWindow, document: fakeDocument, localStorage, IS_REACT_ACT_ENVIRONMENT: true });
register("./render-css-loader.mjs", import.meta.url);
const { App } = await import("../../src/App.js");

const now = new Date().toISOString();
const model: ModelProfile = {
  id: "alpha", name: "Alpha model", model: "alpha", baseUrl: "https://models.example.test/v1",
  createdAt: now, updatedAt: now, hasApiToken: true, proxyPolicy: "inherit", vision: false,
};
const inbox: Project = { id: "inbox", name: "Inbox", kind: "inbox", createdAt: now, remoteRunnerHostIds: [], settingsOverrides: {} };
const research: Session = {
  id: "session-a", projectId: "inbox", title: "Held open", modelId: model.id,
  settingsOverrides: { modelId: model.id }, createdAt: now, updatedAt: now,
  approvalMode: "ask_for_dangerous", permissionEpochId: randomUUID(),
  reviewerAutomaticReviewEnabled: true, reviewerSpecialistLevel: DEFAULT_REVIEWER_SPECIALIST_LEVEL,
  enabledConnectorIds: [], enabledSkillIds: [], reviewCriteria: [], reviewMode: "auto", semanticReviewEnabled: true,
};

// The detail read the user's click started stays open, exactly as it is while the
// shell has already set the Session id but not yet painted its record.
let releaseDetail: (() => void) | undefined;
const detailGate = new Promise<void>((resolve) => { releaseDetail = resolve; });
let held = false;

const ideaTreeSettings = {
  templateId: "scientific-hypothesis-general/v1", explorationIntensity: "standard",
  maxTokens: 1_000_000, maxDepth: 3, maxNodes: 40, scoreDirection: "maximize",
};
const sessionSettings = { overrides: {}, effective: { modelId: model.id }, sources: {} };
const sentMessages: string[] = [];
const unexpected: string[] = [];

globalThis.fetch = async (input, init = {}) => {
  const url = new URL(String(input), "http://render.example.test");
  const path = url.pathname;
  const method = init.method ?? "GET";
  if (method === "POST" && path === `/api/sessions/${research.id}/messages`) {
    const body = JSON.parse(String(init.body ?? "{}")) as { content?: string };
    sentMessages.push(body.content ?? "");
    return new Response("", { status: 200, headers: { "content-type": "text/event-stream" } });
  }
  let result: unknown;
  if (url.hostname === "api.github.com") result = { stargazers_count: 1 };
  else if (path === "/api/health") result = { status: "ok" };
  else if (path === "/api/models") result = [model];
  else if (path === "/api/providers") result = { providers: [], presets: [] };
  else if (path === "/api/specialists" || path === "/api/skills") result = [];
  else if (path === "/api/settings/idea-tree") result = ideaTreeSettings;
  else if (path === "/api/settings") result = { ...sessionSettings, overrides: { modelId: model.id } };
  else if (path === "/api/evolve/status") result = { state: "ready", canInitialize: true };
  else if (path === "/api/evolve/runs") result = [];
  else if (path === "/api/inbox") result = inbox;
  else if (path === "/api/projects") result = [inbox];
  else if (/^\/api\/projects\/[^/]+\/settings$/u.test(path)) result = sessionSettings;
  else if (/^\/api\/projects\/[^/]+\/sessions$/u.test(path)) result = [research];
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
  else if (/^\/api\/sessions\/[^/]+\/(configuration-requests)$/u.test(path)) result = { items: [] };
  else if (/^\/api\/sessions\/[^/]+\/(artifact-reviews|reviewer-audit-tasks|execution-runs|files|runs|artifact-outputs|artifacts)$/u.test(path)) result = [];
  else if (path === "/api/environments") result = [];
  else if (/^\/api\/sessions\/[^/]+\/reviewer-specialist\/settings$/u.test(path)) {
    result = { automaticReviewEnabled: true, level: DEFAULT_REVIEWER_SPECIALIST_LEVEL };
  } else if (path === "/api/reviewer-specialist/settings") result = { enabled: true, feedbackPolicy: "auto" };
  else if (/^\/api\/sessions\/[^/]+$/u.test(path)) {
    if (!held) {
      held = true;
      await detailGate;
    }
    result = { ...research, messages: [{ id: "m1", role: "user", content: "keep exploring", createdAt: now }] };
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

try {
  await act(async () => { renderer = create(React.createElement(App, { initialToken })); });
  await flush();

  // 1. Open the session. Its record stays in flight.
  const row = root().findAllByProps({ className: "side-session" })
    .find(node => text(node).includes(research.title));
  assert.ok(row, "the session is listed in the sidebar");
  await click(row);
  await flush();

  // 2. Type the Idea Tree command and press send while the detail is still open.
  const change = composerField().props.onChange as (event: { target: { value: string } }) => void;
  await act(async () => { change({ target: { value: `${COMMAND} ${TASK}` } }); });
  const send = root().findAllByType("button")
    .find(node => node.props["aria-label"] === TEXT.composer.send);
  assert.ok(send, "the composer draws its send action");
  assert.equal(send.props.disabled, false, "the command with a task is sendable");
  await click(send);
  await flush();

  // 3. The parameters card opens, and nothing was posted.
  const title = root().findAllByProps({ id: "idea-tree-override-title" });
  assert.equal(title.length, 1, "the parameters card is open");
  assert.deepEqual(sentMessages, [], "nothing was sent before the parameters card");
  assert.deepEqual(unexpected, []);

  releaseDetail?.();
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)); });
  assert.equal(root().findAllByProps({ id: "idea-tree-override-title" }).length, 1,
    "the card survives the detail arriving");
  assert.deepEqual(sentMessages, [], "nothing was sent after the detail arrived either");
} finally {
  await act(async () => { renderer?.unmount(); });
}
console.log(`Journey (${language}): a typed Idea Tree command waits for its parameters card while the session detail is still loading`);
