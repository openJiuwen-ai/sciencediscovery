// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0 (the "License");
// One App-level journey for #1628: the Idea Tree parameters card is opened while
// the session's detail read is still in flight.
//
// `state.detail` is cleared during a read, but `state.sessionId` is the stable
// "a conversation is open" fact. Passing the former made the card claim there
// was no conversation, so it drew "open a conversation first" and disabled the
// confirm that seeds the command. This script opens a session, holds its detail
// request open, then opens the card from the composer's session menu.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { register } from "node:module";
import React from "react";
import { DEFAULT_REVIEWER_SPECIALIST_LEVEL } from "@sciencediscovery/schema";
import { act, create, type ReactTestInstance } from "./dom-renderer.js";
import type { ModelProfile, Project, Session } from "../../src/api/types.js";
import { GUIDE_STORAGE_KEY, LOCALE_STORAGE_KEY } from "../../src/state/storage.js";

const [language] = process.argv.slice(2);
assert.ok(language === "zh-CN" || language === "en");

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
const { TEXT } = await import("../../src/text.js");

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
const unexpected: string[] = [];

globalThis.fetch = async (input, init = {}) => {
  const url = new URL(String(input), "http://render.example.test");
  const path = url.pathname;
  const method = init.method ?? "GET";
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

try {
  await act(async () => { renderer = create(React.createElement(App, { initialToken })); });

  // 1. Open the session. Its record stays in flight.
  const row = root().findAllByProps({ className: "side-session" })
    .find(node => text(node).includes(research.title));
  assert.ok(row, "the session is listed in the sidebar");
  await click(row);

  // 2. While the detail read is still open, open 会话设置 -> 研究思路树.
  const settingsButton = root().findAllByProps({ className: "composer-plus composer-settings" })[0];
  assert.ok(settingsButton, "the composer offers session settings");
  await click(settingsButton);
  const ideaRow = root().findAllByProps({ className: "session-menu-row" })
    .find(node => text(node) === TEXT.composer.ideaTree);
  assert.ok(ideaRow, "the session menu offers the Idea Tree parameters");
  await click(ideaRow);

  // 3. The card is about a conversation: it must not ask for one to be opened,
  //    and its confirm must be able to seed the command.
  const title = root().findAllByProps({ id: "idea-tree-override-title" });
  assert.equal(title.length, 1, "the parameters card is open");
  assert.equal(text(root()).includes(TEXT.ideaTreeOverride.noSession), false,
    "an open conversation is not reported as missing while its detail is still loading");
  const confirm = root().findAllByProps({ className: "evolve-create-submit" })[0];
  assert.ok(confirm, "the card draws its confirm action");
  assert.equal(confirm.props.disabled, false, "the seed can be confirmed for the open conversation");

  // 4. Let the read finish; the card still belongs to the same conversation.
  releaseDetail?.();
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)); });
  assert.equal(root().findAllByProps({ id: "idea-tree-override-title" }).length, 1,
    "the card survives the detail arriving");
  assert.equal(text(root()).includes(TEXT.ideaTreeOverride.noSession), false);
  assert.deepEqual(unexpected, []);
} finally {
  await act(async () => { renderer?.unmount(); });
}
console.log(`Journey (${language}): an open conversation whose detail is still loading keeps its parameters card`);
