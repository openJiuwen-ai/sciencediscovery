// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0 (the "License");
// One App-level journey for #2928: clicking a legacy tree card must open the
// read-only tree in 任务, not bounce the panel back to 产物 on the same render.
//
// The pure helper suite pins taskTabKept's contract; this script drives the
// shell that owns the card's onOpen, the tab-keeping effect and the panel, which
// is where the wiring failed.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { register } from "node:module";
import React from "react";
import { DEFAULT_REVIEWER_SPECIALIST_LEVEL, type IdeaTreeGraph } from "@sciencediscovery/schema";
import { act, create, type ReactTestInstance } from "./dom-renderer.js";
import type { ModelProfile, Project, Session } from "../../src/api/types.js";
import { GUIDE_STORAGE_KEY, LOCALE_STORAGE_KEY } from "../../src/state/storage.js";

const TITLE = "旧版假设树会话";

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
const research = session("session-legacy", TITLE);
const sessions: Session[] = [research];
const legacyGraph: IdeaTreeGraph = {
  edges: [{ ordinal: 0, source: "root", target: "leaf", type: "child" }],
  nodes: [
    { activeExecutionId: null, artifactRefs: [], attemptCount: 1, childrenIds: ["leaf"], completedResultHandle: null, createdAt: "2026-11-01T00:00:00Z", depth: 0, hypothesis: "旧版根节点", id: "root", insight: null, lastExecutionId: null, parentId: null, priority: 1, pruneReason: null, result: null, score: null, searchStatus: "active", status: "done", updatedAt: "2026-11-01T00:00:00Z", kind: "direction", stages: {} },
    { activeExecutionId: null, artifactRefs: [], attemptCount: 1, childrenIds: [], completedResultHandle: null, createdAt: "2026-11-01T00:00:00Z", depth: 1, hypothesis: "旧版叶子", id: "leaf", insight: null, lastExecutionId: null, parentId: "root", priority: 2, pruneReason: null, result: null, score: 0.3, searchStatus: "pruned", status: "done", updatedAt: "2026-11-01T00:00:00Z", kind: "candidate", stages: {} },
  ],
  objective: "旧版目标",
  revision: 3,
  treeId: "tree-legacy",
  updatedAt: "2026-11-01T00:00:00Z",
};
const ideaTreeSettings = {
  templateId: "scientific-hypothesis-general/v1", explorationIntensity: "standard",
  maxTokens: 1_000_000, maxDepth: 3, maxNodes: 40, scoreDirection: "maximize",
};
const unexpected: string[] = [];

globalThis.fetch = async (input, init = {}) => {
  const url = new URL(String(input), "http://render.example.test");
  const path = url.pathname;
  const method = init.method ?? "GET";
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
  else if (method === "GET" && /^\/api\/sessions\/[^/]+\/background-tasks$/u.test(path)) result = { tasks: [], counts: { active: 0, blocked: 0, paused: 0, completed: 0 } };
  else if (path === "/api/inbox") result = inbox;
  else if (path === "/api/projects") result = [inbox];
  else if (/^\/api\/projects\/[^/]+\/settings$/u.test(path)) result = sessionSettings;
  else if (/^\/api\/projects\/[^/]+\/sessions$/u.test(path)) {
    const projectId = path.split("/")[3];
    assert.ok(projectId);
    result = sessions.filter(candidate => candidate.projectId === projectId);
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
  else if (/^\/api\/sessions\/[^/]+\/idea-tree\/graph$/u.test(path)) result = { graph: legacyGraph, hasIdeaTreeRun: true, treeIds: ["tree-legacy"] };
  else if (method === "GET" && /^\/api\/sessions\/[^/]+\/schedules$/u.test(path)) result = { schedules: [], total: 0 };
  else if (/^\/api\/sessions\/[^/]+\/(configuration-requests)$/u.test(path)) result = { items: [] };
  else if (/^\/api\/sessions\/[^/]+\/(artifact-reviews|reviewer-audit-tasks|execution-runs|files|runs|artifact-outputs|artifact-directory|artifacts)$/u.test(path)) result = [];
  else if (/^\/api\/sessions\/[^/]+\/reviewer-specialist\/settings$/u.test(path)) {
    result = { automaticReviewEnabled: true, level: DEFAULT_REVIEWER_SPECIALIST_LEVEL };
  } else if (path === "/api/reviewer-specialist/settings") result = { enabled: true, feedbackPolicy: "auto" };
  else if (/^\/api\/sessions\/[^/]+$/u.test(path)) {
    const sessionId = path.split("/")[3];
    const record = sessions.find(candidate => candidate.id === sessionId);
    assert.ok(record, `unknown session ${sessionId}`);
    result = {
      ...record,
      messages: [{ id: "m1", role: "user", content: "keep exploring", createdAt: now }],
    };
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
  await act(async () => { await handler(); });
}
async function flush() {
  await act(async () => {
    for (let tick = 0; tick < 20; tick += 1) await Promise.resolve();
  });
}
function legacyCard() {
  return root().findAllByProps({ className: "evolve-run-card idea-run-card is-legacy" })[0];
}

try {
  await act(async () => { renderer = create(React.createElement(App, { initialToken })); });
  await flush();

  // Open the session whose only Idea Tree is the legacy graph. The boot may
  // already have selected it; click its row only when the card is not there.
  if (legacyCard() === undefined) {
    const row = root().findAllByProps({ className: "side-session" })
      .find(node => text(node).includes(TITLE));
    assert.ok(row, "the legacy session is listed in the sidebar");
    await click(row);
    await flush();
  }
  const card = legacyCard();
  assert.ok(card, "the transcript foot draws the legacy tree card");
  assert.equal(root().findAllByProps({ className: "idea-panel" }).length, 0, "the tree is not open before the card is clicked");

  await click(card);
  await flush();

  // The card asks for 任务; the tab-keeping effect must keep it there because
  // the legacy tree is open, even though this session has no Evolve run.
  const activeTab = root().findAllByProps({ className: "panel-group-tab is-active" })[0];
  assert.ok(activeTab, "one panel group tab is active");
  assert.equal(text(activeTab), "任务", "the panel stayed on 任务");
  const taskBody = root().findAllByProps({ className: "panel-body is-task" })[0];
  assert.ok(taskBody, "the task body is drawn");
  const panel = taskBody.findAllByProps({ className: "idea-panel" })[0];
  assert.ok(panel, "the read-only legacy tree panel opened inside 任务");
  assert.match(text(panel), /旧版根节点/, "the legacy tree's nodes are visible");
  assert.deepEqual(unexpected, []);
} finally {
  await act(async () => { renderer?.unmount(); });
}
console.log("Journey: the legacy tree card kept the task tab and opened the read-only panel");
