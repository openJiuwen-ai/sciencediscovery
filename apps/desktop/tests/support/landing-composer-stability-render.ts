// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { register } from "node:module";
import React from "react";
import { DEFAULT_REVIEWER_SPECIALIST_LEVEL } from "@sciencediscovery/schema";
import { act, create, type ReactTestInstance } from "./dom-renderer.js";
import type { ModelProfile, Project, Session } from "../../src/api/types.js";
import { GUIDE_STORAGE_KEY, LOCALE_STORAGE_KEY } from "../../src/state/storage.js";

// #3156: opening an empty Session flips `landing` from false (record still in
// flight) to true (empty welcome page). The composer must stay the same
// instance across that flip, so a permission menu opened during the loading
// window stays expanded.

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
  id: sessionId, projectId: "inbox", title: "Empty session", modelId: first.id,
  settingsOverrides: { modelId: first.id }, createdAt: now, updatedAt: now, approvalMode: "ask_for_dangerous",
  permissionEpochId: randomUUID(), reviewerAutomaticReviewEnabled: true, reviewerSpecialistLevel: DEFAULT_REVIEWER_SPECIALIST_LEVEL,
  enabledConnectorIds: [], enabledSkillIds: [], reviewCriteria: [], reviewMode: "auto", semanticReviewEnabled: true,
};
const inbox: Project = { id: "inbox", name: "Inbox", kind: "inbox", createdAt: now, remoteRunnerHostIds: [], settingsOverrides: {} };
const settings = { overrides: {}, effective: { modelId: first.id }, sources: {} };

// The empty Session's own record is held open until the case has clicked the
// permission trigger during the loading window.
let releaseRecord: (() => void) | undefined;
const recordGate = new Promise<void>((resolve) => { releaseRecord = resolve; });
let holdRecord = true;
const calls: string[] = [];
const unexpected: string[] = [];
globalThis.fetch = async (input: RequestInfo | URL, init: RequestInit = {}) => {
  const url = new URL(String(input), "http://render.example.test");
  const path = url.pathname;
  const method = init.method ?? "GET";
  calls.push(`${method} ${path}`);
  if (url.hostname === "api.github.com") return Response.json({ stargazers_count: 1 });
  if (method === "GET" && path === `/api/sessions/${sessionId}` && holdRecord) {
    holdRecord = false;
    await recordGate;
    return Response.json({ ...session, messages: [], runs: [] });
  }
  let result: unknown;
  if (path === "/api/health") result = { status: "ok" };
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
  else if (/^\/api\/projects\/[^/]+\/sessions$/u.test(path) && method === "GET") result = [session];
  else if (/^\/api\/sessions\/[^/]+\/(artifact-directory|artifact-outputs|artifacts|execution-runs|files|runs)$/u.test(path)) result = [];
  else if (method === "GET" && /^\/api\/sessions\/[^/]+\/idea-tree\/research$/u.test(path)) result = { items: [] };
  else if (method === "GET" && /^\/api\/sessions\/[^/]+\/idea-tree\/graph$/u.test(path)) result = { graph: null, hasIdeaTreeRun: false, treeIds: [] };
  else if (/^\/api\/sessions\/[^/]+\/usage$/u.test(path)) result = { sessionId, totals: null, byRun: [], byModel: [], byInvocationKind: [], invocations: [] };
  else if (method === "GET" && /^\/api\/sessions\/[^/]+\/schedules$/u.test(path)) result = { schedules: [], total: 0 };
  else if (method === "GET" && /^\/api\/sessions\/[^/]+\/configuration-requests$/u.test(path)) result = { items: [] };
  else if (/^\/api\/sessions\/[^/]+\/(artifact-reviews|reviewer-audit-tasks)$/u.test(path)) result = [];
  else if (path === "/api/reviewer-specialist/settings") result = { enabled: true, feedbackPolicy: "auto" };
  else if (/^\/api\/sessions\/[^/]+\/reviewer-specialist\/settings$/u.test(path)) result = { automaticReviewEnabled: true, level: DEFAULT_REVIEWER_SPECIALIST_LEVEL };
  else if (/^\/api\/sessions\/[^/]+\/settings$/u.test(path)) result = settings;
  else if (/^\/api\/sessions\/[^/]+$/u.test(path)) result = { ...session, messages: [], runs: [] };
  else {
    unexpected.push(`${method} ${path}`);
    return Response.json({ error: `Unexpected request: ${method} ${path}` }, { status: 500 });
  }
  return Response.json(result);
};

let renderer: ReturnType<typeof create> | undefined;
function root() { assert.ok(renderer); return renderer.root; }
function wrapper(className: string): ReactTestInstance[] {
  return root().findAllByType("div").filter(node => String(node.props.className).split(" ").includes(className));
}
function textarea(): ReactTestInstance {
  const fields = root().findAllByType("textarea");
  assert.equal(fields.length, 1, "one composer textarea");
  return fields[0]!;
}
function permissionTrigger(): ReactTestInstance {
  const triggers = root().findAllByType("button").filter(node => String(node.props.className).split(" ").includes("composer-permission"));
  assert.equal(triggers.length, 1, "one permission trigger");
  return triggers[0]!;
}

try {
  await act(async () => { renderer = create(React.createElement(App, { initialToken })); });
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 300)); });

  // Open the empty Session from the sidebar; its record is held in flight.
  const sessionButtons = root().findAllByProps({ className: "side-session" });
  assert.ok(sessionButtons.length >= 1, "the session row is rendered");
  const openHandler = sessionButtons[0]!.props.onClick;
  assert.ok(typeof openHandler === "function");
  await act(async () => {
    openHandler();
    await new Promise(resolve => setTimeout(resolve, 50));
  });

  const main = root().findByProps({ className: "main-area" });
  assert.equal(main.props["aria-busy"], true, "the session record is still in flight");
  assert.equal(wrapper("landing").length, 0, "the loading window is in the session branch");

  // The reader opens the permission menu during the loading window.
  assert.equal(permissionTrigger().props["aria-expanded"], false);
  const click = permissionTrigger().props.onClick as (event: { stopPropagation: () => void }) => void;
  assert.ok(typeof click === "function");
  await act(async () => { click({ stopPropagation: () => {} }); });
  assert.equal(permissionTrigger().props["aria-expanded"], true, "the permission menu opened during the load window");
  const before = textarea();

  // The empty record lands: the page flips to the welcome page.
  await act(async () => { releaseRecord!(); await new Promise(resolve => setTimeout(resolve, 50)); });
  for (let round = 0; round < 8; round += 1) {
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 100)); });
  }

  assert.equal(wrapper("landing").length, 1, "the empty Session reached the welcome page");
  const trigger = permissionTrigger();
  assert.equal(trigger.props["aria-expanded"], true, "the open permission menu survived the landing flip");
  assert.equal(textarea(), before, "the composer instance survived the landing flip");
  assert.deepEqual(unexpected, []);
} finally {
  await act(async () => { renderer?.unmount(); });
}
console.log("F-LANDING permission menu survives the landing flip");
