// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0 (the "License");
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { register } from "node:module";
import React from "react";
import { DEFAULT_REVIEWER_SPECIALIST_LEVEL } from "@sciencediscovery/schema";
import { act, create, type ReactTestInstance } from "./dom-renderer.js";
import type {
  ModelProfile,
  ModelProvider,
  ModelUsageBucket,
  Project,
  ScientificArtifact,
  ScientificArtifactVersion,
  Session,
  SessionArtifactOutput,
  SessionUsageSummary,
  WorkbenchSearchResult,
} from "../../src/api/types.js";
import { GUIDE_STORAGE_KEY, LOCALE_STORAGE_KEY, RIGHT_PANEL_STORAGE_KEY, SIDEBAR_STORAGE_KEY } from "../../src/state/storage.js";

const [language, scenario] = process.argv.slice(2);
assert.ok(language === "zh-CN" || language === "en");
assert.ok(scenario);
const initialToken = scenario === "auth-callback-failed" ? "" : randomUUID();
const storage = new Map<string, string>([[GUIDE_STORAGE_KEY, "1"], [LOCALE_STORAGE_KEY, language]]);
if (scenario === "sidebar-collapsed") storage.set(SIDEBAR_STORAGE_KEY, "0");
if (scenario === "sidebar-and-panel") storage.set(RIGHT_PANEL_STORAGE_KEY, "1");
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
// The search dialog narrows `document.activeElement` with `instanceof
// HTMLElement`; the harness's refs are null, so the branch only needs the
// global to exist.
class FakeHTMLElement {}
// A HUAWEI callback that failed returns to the app as a fresh page load with
// the error in the fragment, before any local token exists.
if (scenario === "auth-callback-failed") fakeWindow.location.hash = "#error=access_denied";
// tsx's classic JSX transform also needs React in modules that use only named
// hook imports. These globals exist only for this rendering child process.
Object.assign(globalThis, { HTMLElement: FakeHTMLElement, React, window: fakeWindow, document: fakeDocument, localStorage, IS_REACT_ACT_ENVIRONMENT: true });
register("./render-css-loader.mjs", import.meta.url);
const { SESSION_STORAGE_KEY } = await import("@sciencediscovery/account-session");
const { App } = await import("../../src/App.js");
const { Composer } = await import("../../src/views/Composer.js");
const { SystemSettingsDialog } = await import("../../src/views/SystemSettingsDialog.js");
const { LoginPage } = await import("../../src/views/LoginPage.js");
const { TEXT } = await import("../../src/text.js");

const now = new Date().toISOString();
const ACCOUNT_GATEWAY = "https://accounts.example.test";
const CREDITS_PROVIDER_ID = "credits-provider";
const CREDITS_MODEL_ID = "deepseek-v4.1-flash-1017";
const realNow = Date.now;
let clock = realNow();
const creditsSignedInScenario = scenario === "credits-refresh-send"
  || scenario === "credits-session-switch"
  || scenario === "credits-session-switch-typed"
  || scenario === "credits-session-switch-typed-same-tick"
  || scenario === "credits-run-unauthorized"
  || scenario === "credits-run-denied";
// A signed-in account with a custom (non-credits) model selected. A 401 on
// that run must stay the custom provider's own problem.
const customRunScenario = scenario === "custom-run-unauthorized";
const runFailureScenario = scenario === "credits-run-unauthorized"
  || scenario === "credits-run-denied"
  || customRunScenario;
if (creditsSignedInScenario || customRunScenario) {
  // A signed-in build gets its account-service base from Vite; the harness
  // supplies the same value through the loader's test-only global instead.
  Object.assign(globalThis, { __SCIENCEDISCOVERY_TEST_ENV__: { VITE_ACCOUNTS_API: ACCOUNT_GATEWAY } });
  // The machine's clock moved while the window was suspended. The refresh
  // timer was scheduled for later and never ran, so the stored token is due
  // when the reader presses send.
  Date.now = () => clock;
  storage.set(SESSION_STORAGE_KEY, JSON.stringify({
    userId: 1, openId: "openid-1", displayName: "Signed-in user",
    // The two run-failure scenarios stay inside the local validity window: the
    // gateway rejects the token even though the clock still calls it valid,
    // which is the defect the forced refresh exists for.
    accessToken: runFailureScenario ? "stale-token" : "expired-token",
    refreshToken: "old-refresh-token",
    accessExpiresAt: new Date(clock + 15 * 60_000).toISOString(),
    balanceCredits: 100, createdAt: now, isNewUser: false,
  }));
}
function model(id: string, name: string): ModelProfile {
  return { id, name, model: id, baseUrl: "https://models.example.test/v1", createdAt: now, updatedAt: now,
    hasApiToken: true, proxyPolicy: "inherit", vision: false };
}
const creditsProvider: ModelProvider = {
  id: CREDITS_PROVIDER_ID, name: "华为账号积分", baseUrl: `${ACCOUNT_GATEWAY}/v1`,
  apiProtocol: "openai-chat-completions", apiVariant: "openai",
  modelDiscovery: "openai-models", proxyPolicy: "inherit", hasApiToken: true,
  tokenOptional: false, createdAt: now, updatedAt: now,
};
const creditsModel: ModelProfile = { ...model(CREDITS_MODEL_ID, "Credits model"), providerId: CREDITS_PROVIDER_ID };
const CUSTOM_PROVIDER_ID = "custom-provider";
const customProvider: ModelProvider = {
  id: CUSTOM_PROVIDER_ID, name: "自定义网关", baseUrl: "https://custom.example.test/v1",
  apiProtocol: "openai-chat-completions", apiVariant: "openai",
  modelDiscovery: "openai-models", proxyPolicy: "inherit", hasApiToken: true,
  tokenOptional: false, createdAt: now, updatedAt: now,
};
const customModel: ModelProfile = { ...model("custom-model", "Custom model"), providerId: CUSTOM_PROVIDER_ID };
const first = model("alpha", "Alpha model");
const data: { models: ModelProfile[]; projects: Project[]; sessions: Session[]; providers: ModelProvider[] } = {
  models: scenario === "last-model" ? [first] : [first, model("beta", "Beta model")],
  projects: [],
  sessions: [],
  providers: [],
};
const inbox: Project = { id: "inbox", name: "Inbox", kind: "inbox", createdAt: now, remoteRunnerHostIds: [], settingsOverrides: {} };
const calls: string[] = [];
const providerTokens: string[] = [];
let renewedToken: string | undefined;
let refreshGate: Promise<void> | undefined;
let settleGate: Promise<void> | undefined;
let releaseSettle: (() => void) | undefined;
let messagePosted = false;
const unexpected: string[] = [];
let globalModel: string | undefined;
if (runFailureScenario) {
  // The settle that follows a failed run resets the live run state after two
  // reads. Hold the session read so the failure stays on screen long enough
  // for the App's recovery effect to run, as it does between the real reads.
  settleGate = new Promise<void>((resolve) => { releaseSettle = resolve; });
}
function settings(session?: Session) {
  return { overrides: session?.settingsOverrides ?? {}, effective: { modelId: session?.modelId ?? globalModel }, sources: {} };
}
function sessionUsage(sessionId: string): SessionUsageSummary {
  const totals: ModelUsageBucket = {
    key: "total", label: "Total", invocationCount: 0, reportedInvocationCount: 0, unreportedInvocationCount: 0,
    inputTokens: null, outputTokens: null, totalTokens: null, cacheReadTokens: null, cacheWriteTokens: null, costUsd: null,
  };
  return { sessionId, totals, byRun: [], byModel: [], byInvocationKind: [], invocations: [] };
}
function newSession(projectId: string): Session {
  const session: Session = {
    id: randomUUID(), projectId, title: "Rendered session", modelId: data.models[0]?.id,
    settingsOverrides: data.models[0] ? { modelId: data.models[0].id } : {},
    createdAt: now, updatedAt: now, approvalMode: "ask_for_dangerous",
    permissionEpochId: randomUUID(), reviewerAutomaticReviewEnabled: true, reviewerSpecialistLevel: DEFAULT_REVIEWER_SPECIALIST_LEVEL,
    enabledConnectorIds: [], enabledSkillIds: [], reviewCriteria: [], reviewMode: "auto", semanticReviewEnabled: true,
  };
  data.sessions.push(session);
  return session;
}
if (scenario === "empty-catalog") {
  data.models = [];
  data.projects.push({ ...inbox, id: "history-project", name: "Existing history", kind: undefined });
  newSession("history-project");
}
if (scenario === "sign-in-unconfigured") data.models = [];
if (creditsSignedInScenario) {
  data.models = [creditsModel];
  data.providers = [creditsProvider];
  globalModel = creditsModel.id;
}
if (customRunScenario) {
  // The selected model is the custom one; the signed-in account still has its
  // credits provider so a missing guard would visibly rotate it.
  data.models = [customModel, creditsModel];
  data.providers = [customProvider, creditsProvider];
  globalModel = customModel.id;
}

/** The search scenarios and what each one seeds. */
const SEARCH_SCENARIOS = new Set([
  "search-artifact-hit",
  "search-artifact-hit-files-group",
  "search-artifact-hit-cross-session",
  "search-artifact-hit-no-session",
]);
let searchHit: WorkbenchSearchResult | undefined;
let searchOtherSessionId: string | undefined;
let searchArtifacts = (_sessionId: string): SessionArtifactOutput[] => [];
const artifactContents = new Map<string, string>([
  ["figure-v1", "The first figure revision."],
  ["figure-v2", "The newest figure revision."],
]);
if (SEARCH_SCENARIOS.has(scenario)) {
  data.models = [first];
  // Two conversations so the cross-session case has somewhere else to live.
  // The current one is newer, which is what the boot resume opens.
  const project: Project = { ...inbox, id: "search-project", name: "Search project", kind: undefined };
  data.projects.push(project);
  const currentSession = newSession("inbox");
  currentSession.title = "Current conversation";
  currentSession.updatedAt = new Date(Date.parse(now) + 2_000).toISOString();
  const otherSession = newSession(project.id);
  otherSession.title = "Other conversation";
  searchOtherSessionId = otherSession.id;

  const hitSession = scenario === "search-artifact-hit-cross-session" ? otherSession : currentSession;
  const artifact: ScientificArtifact = {
    createdAt: now,
    createdInSessionId: hitSession.id,
    createdInSessionTitle: hitSession.title,
    currentVersion: 2,
    id: "figure",
    kind: "markdown",
    logicalName: "figure.md",
    name: "figure.md",
    origin: "llm_declared",
    projectId: hitSession.projectId,
    sessionId: hitSession.id,
    updatedAt: now,
  };
  const versionOf = (id: string, number: number): ScientificArtifactVersion => ({
    artifactId: artifact.id,
    content: { hash: `sha256:${id}`, size: 12 },
    createdAt: now,
    executionRunIds: [],
    id,
    inputArtifactVersionIds: [],
    mediaType: "text/markdown",
    projectId: hitSession.projectId,
    sessionId: hitSession.id,
    sourcePath: "figure.md",
    version: number,
  });
  const outputs: SessionArtifactOutput[] = [
    { artifact, version: versionOf("figure-v1", 1) },
    { artifact, version: versionOf("figure-v2", 2) },
  ];
  searchArtifacts = (sessionId) => sessionId === hitSession.id ? outputs : [];
  searchHit = {
    detail: "",
    id: `artifact:${artifact.id}`,
    kind: "artifact",
    label: artifact.name,
    path: artifact.name,
    projectId: hitSession.projectId,
    projectName: project.name,
    sessionId: hitSession.id,
    sessionTitle: hitSession.title,
    updatedAt: now,
  };
  if (scenario === "search-artifact-hit-files-group") storage.set(RIGHT_PANEL_STORAGE_KEY, "1");
  // The Session was deleted between the search and the click: the hit still
  // reaches the app, but it names no Session to read.
  if (scenario === "search-artifact-hit-no-session") searchHit = { ...searchHit, sessionId: undefined };
}

globalThis.fetch = async (input, init = {}) => {
  const url = new URL(String(input), "http://render.example.test");
  const path = url.pathname;
  const method = init.method ?? "GET";
  calls.push(`${method} ${path}`);
  let result: unknown;
  if (url.hostname === "api.github.com") result = { stargazers_count: 1 };
  else if (url.hostname === "accounts.example.test") {
    if (path === "/v1/models") result = { data: [{ id: CREDITS_MODEL_ID }] };
    else if (path === "/v1/auth/refresh") {
      if (refreshGate) await refreshGate;
      if (scenario === "credits-run-denied") {
        return Response.json(
          { error: { code: "invalid_token", message: "refresh token is not valid" } },
          { status: 401 },
        );
      }
      renewedToken = "renewed-token";
      result = {
        accessToken: renewedToken,
        accessExpiresIn: 900,
        refreshToken: "renewed-refresh-token",
        refreshExpiresAt: new Date(clock + 30 * 86_400_000).toISOString(),
        isNewUser: false,
        user: {
          id: 1, openid: "openid-1", openidTail: "1", displayName: "Signed-in user",
          avatarUrl: null, email: null, status: 0, createdAt: now, lastLoginAt: null,
        },
        credit: {
          balance: 100_000, balanceCredits: 100, frozen: 0, frozenCredits: 0,
          totalEarned: 0, totalEarnedCredits: 0, totalSpent: 0, totalSpentCredits: 0, updatedAt: now,
        },
      };
    } else {
      unexpected.push(`${method} ${path}`);
      return Response.json({ error: `Unexpected request: ${method} ${path}` }, { status: 500 });
    }
  }
  else if (path === "/api/health") result = { status: "ok" };
  else if (path === "/api/models") result = data.models;
  else if (path === "/api/specialists" || path === "/api/skills" || path === "/api/connectors") result = [];
  // When the scenario signs in, the credits-gateway routes are answered above.
  // A build with no account-service base never reaches them: its provider list
  // is empty and the App skips the sync.
  else if (path === "/api/providers") result = { providers: data.providers, presets: [] };
  else if (/^\/api\/providers\/[^/]+$/u.test(path) && method === "PUT") {
    const body = JSON.parse(String(init.body)) as { apiToken?: string };
    if (body.apiToken) providerTokens.push(body.apiToken);
    result = { ...creditsProvider, updatedAt: now };
  }
  else if (path === "/api/settings") result = { ...settings(), overrides: globalModel ? { modelId: globalModel } : {} };
  else if (path === "/api/evolve/status") result = { state: "ready", canInitialize: false };
  else if (path === "/api/evolve/runs") result = [];
  else if (path === "/api/inbox") result = inbox;
  else if (path === "/api/projects" && method === "POST") {
    const project: Project = { ...inbox, id: "new-project", name: "Rendered project", kind: undefined };
    data.projects.push(project);
    result = { project, firstSession: newSession(project.id) };
  } else if (path === "/api/projects") result = data.projects;
  else if (/^\/api\/projects\/[^/]+\/settings$/u.test(path)) result = settings();
  else if (/^\/api\/projects\/[^/]+\/sessions$/u.test(path)) {
    const projectId = path.split("/")[3];
    assert.ok(projectId);
const state = url.searchParams.get("state") ?? "active";
    result = method === "POST" ? newSession(projectId) : data.sessions.filter(session => session.projectId === projectId
      && (state === "archived" ? Boolean(session.archivedAt) : !session.archivedAt));
  } else if (path === "/api/search") {
    result = {
      hasMore: false,
      limit: 20,
      offset: 0,
      results: searchHit === undefined ? [] : [searchHit],
      total: searchHit === undefined ? 0 : 1,
    };
  } else if (/^\/api\/sessions\/[^/]+\/artifact-outputs$/u.test(path)) {
    const sessionId = path.split("/")[3];
    assert.ok(sessionId);
    result = searchArtifacts(sessionId);
  } else if (/^\/api\/sessions\/[^/]+\/artifacts$/u.test(path)) {
    const sessionId = path.split("/")[3];
    assert.ok(sessionId);
    result = [...new Map(searchArtifacts(sessionId).map((entry) => [entry.artifact.id, entry.artifact])).values()];
  } else if (/^\/api\/sessions\/[^/]+\/artifacts\/[^/]+\/versions$/u.test(path)) {
    const [, , , sessionId, artifactId] = path.split("/");
    assert.ok(sessionId);
    result = searchArtifacts(sessionId)
      .filter((entry) => entry.artifact.id === artifactId)
      .map((entry) => entry.version);
  } else if (/^\/api\/sessions\/[^/]+\/artifact-versions\/[^/]+\/content$/u.test(path)) {
    const versionId = path.split("/")[5];
    assert.ok(versionId);
    return new Response(artifactContents.get(versionId) ?? "", {
      headers: { "content-type": "text/markdown" },
    });
  } else if (/^\/api\/sessions\/[^/]+\/(artifact-outputs|artifacts|execution-runs|files|runs)$/u.test(path)) result = [];
  // Opening a session reads its Idea Tree researches, and asks the legacy graph
  // route when there are none; both are product calls rather than unexpected
  // ones. Starting a research is not expected in these scenarios, so a POST
  // still falls through to the unexpected list.
  else if (method === "GET" && /^\/api\/sessions\/[^/]+\/idea-tree\/research$/u.test(path)) result = { items: [] };
  else if (method === "GET" && /^\/api\/sessions\/[^/]+\/idea-tree\/graph$/u.test(path)) result = { graph: null, hasIdeaTreeRun: false, treeIds: [] };
  else if (/^\/api\/sessions\/[^/]+\/usage$/u.test(path)) {
    const sessionId = path.split("/")[3];
    assert.ok(sessionId);
    result = sessionUsage(sessionId);
  }
  else if (method === "GET" && /^\/api\/sessions\/[^/]+\/configuration-requests$/u.test(path)) result = { items: [] };
  else if (/^\/api\/sessions\/[^/]+\/(artifact-reviews|reviewer-audit-tasks)$/u.test(path)) result = [];
  else if (path === "/api/reviewer-specialist/settings") result = { enabled: true, feedbackPolicy: "auto" };
  else if (/^\/api\/sessions\/[^/]+\/reviewer-specialist\/settings$/u.test(path)) {
    const session = data.sessions.find(candidate => path.includes(candidate.id));
    result = {
      automaticReviewEnabled: session?.reviewerAutomaticReviewEnabled ?? true,
      level: session?.reviewerSpecialistLevel ?? DEFAULT_REVIEWER_SPECIALIST_LEVEL,
    };
  } else if (method === "GET" && /^\/api\/sessions\/[^/]+\/configuration-requests$/u.test(path)) result = { items: [] };
  else if (/^\/api\/sessions\/[^/]+\/settings$/u.test(path)) result = settings(data.sessions.find(session => path.includes(session.id)));
  else if (method === "POST" && /^\/api\/sessions\/[^/]+\/messages$/u.test(path)) {
    // A run's message post opens an event stream. This scenario only asserts
    // that the post happened after the token refresh, not what the run said.
    if (runFailureScenario) {
      // The account gateway rejected the token while the stored session still
      // looked valid. Only a credits-model run may rotate it; a custom
      // provider's key failure must stay that provider's own error.
      messagePosted = true;
      return new Response(
        'data: {"type":"run.failed","error":"The model service returned 401 invalid_token","errorCode":"unauthorized"}\n\n',
        { status: 200, headers: { "content-type": "text/event-stream" } },
      );
    }
    return new Response("", { status: 200, headers: { "content-type": "text/event-stream" } });
  }
  else if (method === "POST" && /^\/api\/sessions\/[^/]+\/restore$/u.test(path)) {
    // 恢复. The failing scenario answers the 409 an archived write gets, so the
    // banner's "stays put and says why" path is exercised too.
    if (scenario === "archived-restore-fails") {
      return Response.json({ error: "Session is archived and read-only" }, { status: 409 });
    }
    const restored = data.sessions.find(session => path.split("/")[3] === session.id);
    assert.ok(restored, "restore of a Session that is not in the fixture");
    delete restored.archivedAt;
    result = { ...restored, messages: [] };
  }
  else if (/^\/api\/sessions\/[^/]+$/u.test(path)) {
    // See `settleGate`: the failed run must stay on screen until the recovery
    // effect has seen it.
    if (messagePosted && settleGate) await settleGate;
    result = { ...data.sessions.find(session => path.endsWith(session.id)), messages: [] };
  }
  else {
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
function shellClasses(): string[] {
  const shells = root().findAllByType("div")
    .filter(node => String(node.props.className).split(" ").includes("app-shell"));
  assert.equal(shells.length, 1);
  const shell = shells[0];
  assert.ok(shell);
  return String(shell.props.className).split(" ").filter(Boolean);
}
function sidebarToggle(open: boolean) {
  const found = root().findAllByProps({ className: "icon-btn side-toggle" })
    .filter(node => node.props["aria-expanded"] === open);
  assert.equal(found.length, 1);
  const toggle = found[0];
  assert.ok(toggle);
  return toggle;
}
function assertSetup() {
  // With no account and no model the entry page is the sign-in step; the
  // bring-your-own-model route sits beside it as a button rather than as a
  // tab, and the workspace stays closed until one of them succeeds.
  assert.equal(root().findAllByProps({ className: "login-tabs" }).length, 0);
  assert.equal(root().findAllByProps({ className: "login-entry" }).length, 1);
  assert.equal(root().findAllByProps({ className: "login-skip-button" }).length, 1);
  assert.ok(root().findAllByType("h1").some(node => text(node) === TEXT.login.title));
  assert.equal(root().findAllByProps({ className: "composer-model-pill" }).length, 0);
  assert.equal(root().findAllByType("div").filter(node => String(node.props.className).split(" ").includes("app-shell")).length, 0);
}
function assertModel() {
  const pills = root().findAllByProps({ className: "composer-model-pill" });
  assert.equal(pills.length, 1);
  assert.ok(pills[0]);
  assert.equal(text(pills[0]), first.name);
  assert.equal(root().findAllByProps({ className: "wizard-progress" }).length, 0);
}
async function click(node: ReactTestInstance) {
  const handler = node.props.onClick;
  assert.ok(typeof handler === "function");
  await act(async () => { await handler(); });
}
async function waitFor(predicate: () => boolean, label: string, timeoutMs = 5_000): Promise<void> {
  const deadline = realNow() + timeoutMs;
  while (!predicate()) {
    if (realNow() > deadline) assert.fail(`timed out waiting for ${label}; requests: ${calls.slice(-12).join(", ")}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}
function composerText(): string {
  return String(root().findByProps({ id: "composer-textarea" }).props.value ?? "");
}
async function typeDraft(value: string): Promise<void> {
  const onChange = root().findByProps({ id: "composer-textarea" }).props.onChange as
    | ((event: { target: { value: string } }) => void)
    | undefined;
  await act(async () => { onChange?.({ target: { value } }); });
}
function classNames(className: unknown): string[] {
  return String(className ?? "").split(" ").filter(Boolean);
}
function activeGroupText(): string {
  const active = root().findAllByType("button").filter(node => classNames(node.props.className).includes("is-active")
    && classNames(node.props.className).includes("panel-group-tab"));
  assert.equal(active.length, 1, "the panel must have exactly one active group");
  return text(active[0]!);
}
function activeDocName(): string | undefined {
  const active = root().findAllByType("div").filter(node => classNames(node.props.className).includes("doc-tab")
    && classNames(node.props.className).includes("is-active"));
  if (active.length === 0) return undefined;
  const name = active[0]!.findAllByProps({ className: "doc-tab-name" })[0];
  return name === undefined ? undefined : text(name);
}
/** Open the sidebar search, type the seeded query and pick the 产物 hit. */
async function openArtifactSearchHit(): Promise<void> {
  const entry = root().findAllByProps({ className: "side-head-button" })[0];
  assert.ok(entry, "the sidebar has no search entry");
  await click(entry);
  const input = root().findByProps({ className: "search-panel-input" });
  const onChange = input.props.onChange as ((event: { target: { value: string } }) => void) | undefined;
  assert.ok(typeof onChange === "function");
  await act(async () => { onChange({ target: { value: "figure" } }); });
  await waitFor(() => root().findAllByProps({ className: "search-hit" }).length > 0,
    "the artifact search hit; requests: " + calls.slice(-8).join(", "));
  await click(root().findAllByProps({ className: "search-hit" })[0]!);
}
try {
  await act(async () => { renderer = create(React.createElement(App, { initialToken })); });
  if (scenario === "sign-in-unconfigured") {
    // The machine token is already in place (localToken === token). This build
    // has no account-service base, so signing in must not reach the credits
    // gateway: the custom-model wizard is the only way into the workspace.
    assertSetup();
    const authenticated = root().findByType(LoginPage).props.onAuthenticated;
    assert.ok(typeof authenticated === "function");
    const session = {
      userId: 1, openId: "open-id", displayName: "Signed-in user",
      accessToken: "gateway-token", refreshToken: "refresh-token",
      accessExpiresAt: new Date(Date.now() + 3_600_000).toISOString(),
      balanceCredits: 100, createdAt: now,
    };
    await act(async () => { await authenticated(session, initialToken); });
    assert.ok(!calls.some(call => call.endsWith("/v1/models")), "an unconfigured build must not call the account gateway");
    assert.ok(!calls.includes("POST /api/providers"), "no credits provider without an account service");
    // The credits model never arrives, so the model wizard — not a silent
    // workspace — is what the signed-in user sees next.
    assert.equal(root().findAllByProps({ className: "wizard-progress" }).length, 1);
    assert.equal(root().findAllByProps({ className: "composer-model-pill" }).length, 0);
  } else if (scenario === "empty-catalog") {
    assertSetup();
    assert.ok(!calls.includes("GET /api/projects"), "existing history must not bypass the rendered setup gate");
    assert.ok(!JSON.stringify(renderer?.toJSON()).includes("Existing history"));
    data.models = [first];
    globalModel = first.id;
    // The entry page's model path delivers success through the actual
    // LoginPage -> App callback; no boot or selected-model state is injected.
    const configured = root().findByType(LoginPage).props.onModelConfigured;
    assert.ok(typeof configured === "function");
    data.projects = [];
    data.sessions = [];
    await act(async () => { await configured({}); });
    assertModel();
  } else if (scenario === "last-model") {
    assertModel();
    data.models = [];
    await act(async () => { fakeWindow.dispatchEvent(new Event("focus")); });
    assertSetup();
  } else if (scenario === "new-session") {
    assertModel();
    await click(root().findByProps({ className: "side-new" }));
    assert.ok(calls.includes("POST /api/projects/inbox/sessions"));
    assertModel();
  } else if (scenario === "specialists-refresh") {
    assertModel();
    const composer = root().findByType(Composer);
    const before = composer.props.specialistsEpoch;
    const openSettings = composer.props.onOpenSettings;
    assert.ok(typeof before === "number");
    assert.ok(typeof openSettings === "function");
    await act(async () => { openSettings(); });
    const dialog = root().findByType(SystemSettingsDialog);
    assert.notEqual(dialog.props.group, "specialists");
    const changeGroup = dialog.props.onGroupChange;
    assert.ok(typeof changeGroup === "function");
    await act(async () => { changeGroup("specialists"); });
    const closeSettings = root().findByType(SystemSettingsDialog).props.onClose;
    assert.ok(typeof closeSettings === "function");
    await act(async () => { closeSettings(); });
    assert.equal(root().findByType(Composer).props.specialistsEpoch, before + 1,
      "visiting Experts from another settings pane must refresh the composer catalog");
  } else if (scenario === "new-project") {
    assertModel();
    // Exercise the real Composer -> App -> create-project API callback; the
    // separate naming dialog is unrelated to the model selection contract.
    const createProject = root().findByType(Composer).props.onCreateProject;
    assert.ok(typeof createProject === "function");
    await act(async () => { await createProject("Rendered project"); });
    assert.ok(calls.includes("POST /api/projects"));
    assert.equal(data.sessions[0]?.projectId, "new-project");
    assertModel();
  } else if (scenario === "sidebar-collapsed") {
    assertModel();
    // The stored fold survives the first render: the column is not there.
    assert.ok(shellClasses().includes("sidebar-hidden"), "a stored collapse must survive the first render");
    assert.equal(root().findAllByProps({ className: "side-new" }).length, 0);
    // The page head asks for the column back, which records the choice.
    await click(sidebarToggle(false));
    assert.ok(!shellClasses().includes("sidebar-hidden"));
    assert.equal(storage.get(SIDEBAR_STORAGE_KEY), "1");
    // Fold it again and render a fresh App: the refresh the issue reports.
    await click(sidebarToggle(true));
    assert.equal(storage.get(SIDEBAR_STORAGE_KEY), "0");
    await act(async () => { renderer?.unmount(); });
    await act(async () => { renderer = create(React.createElement(App, { initialToken: randomUUID() })); });
    assert.ok(shellClasses().includes("sidebar-hidden"), "a reload must not bring the folded column back");
  } else if (scenario === "credits-refresh-send") {
    // The startup effect syncs the provider with the stored token first.
    await act(async () => {
      await waitFor(() => calls.some(call => call.startsWith("PUT /api/providers/")), "the startup provider sync");
    });
    const onSend = root().findByType(Composer).props.onSend;
    assert.ok(typeof onSend === "function");
    // The window was suspended; time passed and the stored token is now
    // expired. Pressing send is the first request after the wake.
    clock += 16 * 60_000;
    await act(async () => {
      onSend("hello after a wake");
      await waitFor(() => calls.some(call => call.endsWith("/messages")), "the message post");
    });
    const refreshIndex = calls.indexOf("POST /v1/auth/refresh");
    const messageIndex = calls.findIndex(call => call.endsWith("/messages"));
    const providerIndex = calls
      .map((call, index) => ({ call, index }))
      .filter(({ call }) => call.startsWith("PUT /api/providers/"))
      .at(-1)?.index ?? -1;
    assert.ok(refreshIndex >= 0, "the send must refresh the expired token");
    assert.ok(refreshIndex < providerIndex, "the provider must take the refreshed token before the run");
    assert.ok(providerIndex < messageIndex, "the message must be posted only after the provider sync");
    assert.equal(providerTokens.at(-1), renewedToken);
  } else if (scenario === "credits-session-switch" || scenario === "credits-session-switch-typed" || scenario === "credits-session-switch-typed-same-tick") {
    await act(async () => {
      await waitFor(() => calls.some(call => call.startsWith("PUT /api/providers/")), "the startup provider sync");
    });
    let release!: () => void;
    refreshGate = new Promise<void>((resolve) => { release = resolve; });
    clock += 16 * 60_000;
    const onSend = root().findByType(Composer).props.onSend;
    assert.ok(typeof onSend === "function");
    await act(async () => {
      onSend("written for the draft");
      await waitFor(() => calls.includes("POST /v1/auth/refresh"), "the refresh request");
    });
    // The reader moves on while the refresh is still in flight.
    await click(root().findByProps({ className: "side-new" }));
    assert.equal(data.sessions.length, 1, "the reader opened another Session");
    if (scenario === "credits-session-switch-typed") await typeDraft("typed here");
    if (scenario === "credits-session-switch-typed-same-tick") {
      // The refresh resolves in the same tick as the keystroke, before the
      // passive effect that reports the draft has run: the shell still believes
      // the field is empty when it decides where the skipped sentence goes.
      const onChange = root().findByProps({ id: "composer-textarea" }).props.onChange as
        | ((event: { target: { value: string } }) => void)
        | undefined;
      assert.ok(typeof onChange === "function");
      onChange({ target: { value: "typed here" } });
    }
    release();
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 50)); });
    assert.ok(!calls.some(call => call.endsWith("/messages")), "the send must not land in the newly opened Session");
    if (scenario === "credits-session-switch-typed") {
      assert.equal(composerText(), "typed here", "a dropped draft must not replace what the reader typed");
      assert.ok(text(root()).includes(TEXT.errors.draftNotSent), "the reader is told the draft was not sent");
    } else if (scenario === "credits-session-switch-typed-same-tick") {
      assert.equal(composerText(), "typed here", "a seed applied in the keystroke's tick must not replace typed text");
    } else {
      assert.equal(composerText(), "written for the draft", "the dropped draft is restored to the composer drawn now");
    }
  } else if (runFailureScenario) {
    await act(async () => {
      await waitFor(() => calls.some(call => call.startsWith("PUT /api/providers/")), "the startup provider sync");
    });
    assert.equal(providerTokens.at(-1), "stale-token", "the startup sync stores the token the gateway later rejects");
    const onSend = root().findByType(Composer).props.onSend;
    assert.ok(typeof onSend === "function");
    // Start the send and let its failure stream land. The act boundary is what
    // flushes the run state and runs the recovery effect; waiting for the
    // refresh inside this same scope would never see it.
    await act(async () => {
      onSend("hello after a wake");
      await waitFor(() => calls.some(call => call.endsWith("/messages")), "the message post");
    });
    if (customRunScenario) {
      // No recovery may start for a custom provider. Give one a chance to
      // appear before asserting its absence.
      await act(async () => { await new Promise((resolve) => setTimeout(resolve, 100)); });
    } else {
      await act(async () => {
        await waitFor(() => calls.includes("POST /v1/auth/refresh"), "the forced refresh after the 401");
      });
    }
    // Let the settle finish now that the recovery has (or must not have)
    // started; the effect itself no longer depends on the live run state.
    releaseSettle?.();
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 100)); });

    assert.equal(calls.filter(call => call === "POST /v1/auth/refresh").length, customRunScenario ? 0 : 1,
      customRunScenario
        ? "a custom provider's rejected key must not refresh the account session"
        : "the rejected token must be refreshed exactly once");
    assert.equal(calls.filter(call => call.endsWith("/messages")).length, 1,
      "a recovered run must not be replayed automatically");
    if (customRunScenario) {
      assert.ok(!calls.includes("POST /v1/auth/refresh"),
        "a custom provider's rejected key must not rotate the account session");
      assert.equal(providerTokens.filter(token => token === "renewed-token").length, 0,
        "a custom provider's rejected key must not rewrite the credits provider");
      assert.ok(!text(root()).includes(TEXT.account.sessionRefreshed),
        "a custom provider's rejected key must not claim the sign-in was refreshed");
      assert.ok(!text(root()).includes(TEXT.account.sessionExpired),
        "a custom provider's rejected key must not claim the sign-in expired");
      assert.ok(storage.get(SESSION_STORAGE_KEY), "the account session must stay signed in");
    } else if (scenario === "credits-run-unauthorized") {
      assert.equal(renewedToken, "renewed-token");
      assert.equal(providerTokens.filter(token => token === "renewed-token").length, 1,
        "the provider must be rewritten with the renewed token");
      assert.ok(text(root()).includes(TEXT.account.sessionRefreshed),
        "the reader is not told that the sign-in was refreshed");
      assert.ok(storage.get(SESSION_STORAGE_KEY), "the renewed session must stay signed in");
    } else {
      assert.equal(providerTokens.filter(token => token === "renewed-token").length, 0,
        "a denied refresh has no new token to write");
      assert.ok(text(root()).includes(TEXT.account.sessionExpired),
        "the reader is not told that the sign-in expired");
      assert.equal(storage.get(SESSION_STORAGE_KEY), undefined,
        "a denied refresh must clear the stored session");
    }
  } else if (scenario === "archived-session" || scenario === "archived-restore-fails") {
    assertModel();
    // An archived Session with **no messages**: the page falls back to the
    // welcome screen, and the row has to be there too (#1686 review F1).
    const archived = newSession("inbox");
    archived.archivedAt = now;
    await act(async () => { fakeWindow.dispatchEvent(new Event("focus")); });

    const rail = root().findAllByProps({ className: "rail-item" })
      .find(node => node.props.title === TEXT.settings.system.title);
    assert.ok(rail, "the rail has no 设置 entry");
    await click(rail);
    // The group's name follows the reader's language, so match both spellings.
    const group = root().findAllByType("button")
      .find(node => /^(Session management|会话管理)$/u.test(text(node)));
    assert.ok(group, "设置 has no 会话管理 group");
    await click(group);
    const open = root().findAllByProps({ className: "session-management-button" })[0];
    assert.ok(open, "会话管理 has no 打开 action");
    await click(open);

    const bannerOf = () => root().findAllByProps({ className: "session-archived-banner" });
    assert.equal(bannerOf().length, 1, "an archived empty Session shows no row, which is the case #1686 reports");

    const actions = () => bannerOf()[0]!.findAllByType("button");
    const back = actions().find(node => String(node.props.className).includes("secondary-button"));
    const restore = actions().find(node => String(node.props.className).includes("primary-button"));
    assert.ok(back && restore, "the row does not carry both actions");

    // 返回会话管理 reopens 设置 on the list the row came from.
    await click(back!);
    assert.equal(root().findAllByProps({ role: "dialog" }).length, 1, "返回会话管理 did not open 设置");
    assert.ok(
      root().findAllByProps({ className: "session-management-button" }).length > 0,
      "设置 did not open on the 会话管理 list",
    );
    const close = root().findAllByProps({ className: "settings-modal-close" })[0];
    if (close) await click(close);

    // 恢复 is one request, and the row goes because the reply leaves the archive.
    await click(restore!);
    assert.equal(
      calls.filter(call => call === `POST /api/sessions/${archived.id}/restore`).length,
      1,
      "恢复 did not issue exactly one restore",
    );
    if (scenario === "archived-session") {
      assert.equal(bannerOf().length, 0, "the row outlived the restore");
      assert.ok(!text(root()).includes(TEXT.errors.archivedBanner),
        "the archived sentence is still on the page after the restore");
    } else {
      assert.equal(bannerOf().length, 1, "a refused restore dropped the row");
      const viewport = root().findAllByProps({ className: "toast-viewport" });
      assert.equal(viewport.length, 1, "a refused restore said nothing");
      assert.ok(
        viewport.some(node => text(node).includes("archived")),
        "the toast does not carry the server's reason",
      );
    }
  } else if (scenario === "sidebar-and-panel") {
    assertModel();
    // #1634: the panel used to take the sidebar's place. Both columns are up on
    // the first render now, because the stored panel flag no longer suppresses
    // the task column.
    const panel = () => root().findAllByProps({ className: "workspace-panel" }).length;
    assert.ok(!shellClasses().includes("sidebar-hidden"), "the sidebar is up with the panel open");
    assert.ok(!shellClasses().includes("workspace-hidden"), "the panel is up");
    assert.equal(root().findAllByProps({ className: "side-new" }).length, 1, "the session column is rendered");
    assert.equal(panel(), 1, "the panel is rendered");
    // Folding the sidebar leaves the panel open — the move that used to close it.
    await click(sidebarToggle(true));
    assert.ok(shellClasses().includes("sidebar-hidden"));
    assert.equal(panel(), 1, "folding the sidebar must not close the panel");
    // And asking for it back leaves the panel open too.
    await click(sidebarToggle(false));
    assert.ok(!shellClasses().includes("sidebar-hidden"));
    assert.equal(panel(), 1, "showing the sidebar must not close the panel");
    assert.equal(root().findAllByProps({ className: "side-new" }).length, 1);
  } else if (scenario === "auth-callback-failed") {
    // The browser-served Linux build has no Electron shell to hand over the
    // local credential. A failed HUAWEI callback arrives as a fresh page load,
    // and this failure panel is what the reader sees; the documented token
    // path has to be reachable from it without another reload.
    const entryLinks = () => root().findAllByType("button")
      .filter(node => text(node) === TEXT.login.localTokenLink);
    await waitFor(() => entryLinks().length >= 1, "the local token entry on the failure panel");
    assert.ok(text(root()).includes(TEXT.login.errorBody), "the failure panel is not the page that landed");
    await click(entryLinks()[0]!);
    assert.ok(text(root()).includes(TEXT.login.localTokenTitle), "the token form did not open");
    assert.ok(text(root()).includes(TEXT.login.localTokenBody), "the token form is missing the location hint");
    // Submitting a valid token has to release the callback latch as well:
    // otherwise boot becomes ready behind a settling branch that still renders
    // the sign-in page, with the token form already gone. One configured model
    // keeps this about the latch rather than the first-run model wizard.
    data.models = [first];
    const tokenInput = root().findByType("input");
    const onChange = tokenInput.props.onChange as ((event: { target: { value: string } }) => void) | undefined;
    assert.ok(typeof onChange === "function");
    await act(async () => { onChange({ target: { value: "pasted-local-token" } }); });
    const onSubmit = root().findByType("form").props.onSubmit as ((event: { preventDefault: () => void }) => void) | undefined;
    assert.ok(typeof onSubmit === "function");
    await act(async () => { onSubmit({ preventDefault: () => {} }); });
    const onWorkspace = () => root().findAllByType("div")
      .some(node => String(node.props.className ?? "").split(" ").includes("app-shell"));
    await act(async () => {
      await waitFor(onWorkspace, "the workspace after a pasted token", 15_000);
    });
  } else if (scenario === "search-artifact-hit-no-session") {
    assertModel();
    await openArtifactSearchHit();
    assert.ok(shellClasses().includes("workspace-hidden"),
      "a hit with no Session must not open an empty 产物 panel");
    assert.equal(activeDocName(), undefined, "and no document may appear for it");
  } else if (SEARCH_SCENARIOS.has(scenario)) {
    assertModel();
    if (scenario === "search-artifact-hit-files-group") {
      const filesTab = root().findAllByProps({ className: "panel-group-tab" })
        .find(node => text(node) === TEXT.workspace.groups.files);
      assert.ok(filesTab, "the panel has no 工作区 group tab");
      await click(filesTab);
      assert.equal(activeGroupText(), TEXT.workspace.groups.files);
    }
    await openArtifactSearchHit();
    await act(async () => {
      await waitFor(() => activeGroupText() === TEXT.workspace.groups.artifacts, "the 产物 group");
      await waitFor(() => activeDocName() === "figure.md", "the hit's document tab");
      await waitFor(() => text(root()).includes("The newest figure revision."), "the newest version");
    });
    assert.ok(!text(root()).includes("The first figure revision."), "v1 must not be what the hit renders");
    assert.ok(!shellClasses().includes("workspace-hidden"), "the hit must open the panel");
    assert.ok(shellClasses().includes("panel-open"), "the panel has to report itself open");
    if (scenario === "search-artifact-hit-cross-session") {
      const title = root().findAllByProps({ className: "task-head-title" });
      assert.equal(title.length, 1);
      assert.equal(text(title[0]!), "Current conversation", "the open conversation must not switch to the hit's Session");
      assert.ok(searchOtherSessionId !== undefined);
      assert.ok(!calls.includes(`GET /api/sessions/${searchOtherSessionId}`),
        "opening the hit must not read the other Session's detail: " + calls.slice(-8).join(", "));
      assert.ok(calls.includes(`GET /api/sessions/${searchOtherSessionId}/artifact-outputs`),
        "the hit Session's artifact list has to be read");
      assert.ok(calls.includes(`GET /api/sessions/${searchOtherSessionId}/artifacts`),
        "the hit Session's artifact directory has to be read");
    }
  } else assert.fail(`Unknown scenario: ${scenario}`);
  assert.equal(fakeDocument.documentElement.lang, language);
  assert.deepEqual(unexpected, []);
} finally {
  await act(async () => { renderer?.unmount(); });
}
console.log(`Rendered ${scenario} in ${language}`);
