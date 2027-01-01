// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0 (the "License");
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mock } from "node:test";
import { register } from "node:module";
import React from "react";
import { DEFAULT_REVIEWER_SPECIALIST_LEVEL } from "@sciencediscovery/schema";
import { act, create, type ReactTestInstance } from "./dom-renderer.js";
import type {
  ChatMessage,
  ModelProfile,
  ModelProvider,
  ModelUsageBucket,
  Project,
  ScientificArtifact,
  ScientificArtifactVersion,
  Session,
  SessionArtifactOutput,
  SessionRun,
  SessionRunEvent,
  SessionUsageSummary,
  WorkbenchSearchResult,
} from "../../src/api/types.js";
import { GUIDE_STORAGE_KEY, LOCALE_STORAGE_KEY, RIGHT_PANEL_STORAGE_KEY, SIDEBAR_STORAGE_KEY } from "../../src/state/storage.js";
import { PANEL_COMPACT_WIDTH } from "../../src/app/panel-width.js";

const [language, scenario] = process.argv.slice(2);
assert.ok(language === "zh-CN" || language === "en");
assert.ok(scenario);
const initialToken = scenario === "auth-callback-failed" ? "" : randomUUID();
const storage = new Map<string, string>([[GUIDE_STORAGE_KEY, "1"], [LOCALE_STORAGE_KEY, language]]);
if (scenario.startsWith("guide-")) {
  storage.delete(GUIDE_STORAGE_KEY);
  mock.timers.enable({ apis: ["setTimeout"] });
}
if (scenario === "sidebar-collapsed") storage.set(SIDEBAR_STORAGE_KEY, "0");
if (scenario === "sidebar-and-panel") storage.set(RIGHT_PANEL_STORAGE_KEY, "1");
const localStorage = {
  getItem: (key: string) => storage.get(key) ?? null,
  setItem: (key: string, value: string) => { storage.set(key, value); },
  removeItem: (key: string) => { storage.delete(key); },
};
const fakeWindow = Object.assign(new EventTarget(), {
  innerWidth: scenario === "narrow-sidebar" ? 800 : 1440,
  localStorage,
  sdShell: { wizardIntroDone: true },
  location: { hash: "", pathname: "/", origin: "http://render.example.test" },
  history: { replaceState: () => {} },
  setInterval: () => 1,
  clearInterval: () => {},
  requestAnimationFrame: () => 1,
  cancelAnimationFrame: () => {},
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
const { AccountPage, SignedOutAccount } = await import("../../src/views/AccountPage.js");
const { Rail } = await import("../../src/views/Rail.js");
const { SystemSettingsDialog } = await import("../../src/views/SystemSettingsDialog.js");
const { LoginPage } = await import("../../src/views/LoginPage.js");
const { TEXT } = await import("../../src/text.js");

const now = new Date().toISOString();
const ACCOUNT_GATEWAY = "https://accounts.example.test";
const CREDITS_PROVIDER_ID = "credits-provider";
const CREDITS_MODEL_ID = "credits-current-model";
/** A credits model the gateway used to list and has retired. */
const RETIRED_CREDITS_MODEL_ID = "credits-retired-model";
/** The scenarios that start signed in, with the credits gateway answering. */
const SIGNED_IN_CREDITS = [
  "credits-refresh-send", "credits-session-switch", "credits-session-switch-typed",
  "credits-session-switch-typed-same-tick", "credits-retired-model-delete", "credits-retired-model-replace",
  "credits-retired-model-selected", "credits-retired-model-sign-out", "credits-retired-model-token-denied",
];
const realNow = Date.now;
let clock = realNow();
if (SIGNED_IN_CREDITS.includes(scenario)) {
  // A signed-in build gets its account-service base from Vite; the harness
  // supplies the same value through the loader's test-only global instead.
  Object.assign(globalThis, { __SCIENCEDISCOVERY_TEST_ENV__: { VITE_ACCOUNTS_API: ACCOUNT_GATEWAY } });
  // The machine's clock moved while the window was suspended. The refresh
  // timer was scheduled for later and never ran, so the stored token is due
  // when the reader presses send.
  Date.now = () => clock;
  storage.set(SESSION_STORAGE_KEY, JSON.stringify({
    userId: 1, openId: "openid-1", displayName: "Signed-in user",
    accessToken: "expired-token", refreshToken: "old-refresh-token",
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
const retiredCreditsModel: ModelProfile = { ...model(RETIRED_CREDITS_MODEL_ID, "Retired credits model"), providerId: CREDITS_PROVIDER_ID };
const olderRetiredCreditsModel: ModelProfile = { ...model("credits-retired-older", "Older retired model"), providerId: CREDITS_PROVIDER_ID };
const first = model("alpha", "Alpha model");
const data: { models: ModelProfile[]; projects: Project[]; sessions: Session[]; providers: ModelProvider[] } = {
  models: scenario === "last-model" ? [first] : [first, model("beta", "Beta model")],
  projects: [],
  sessions: [],
  providers: [],
};
const inbox: Project = { id: "inbox", name: "Inbox", kind: "inbox", createdAt: now, remoteRunnerHostIds: [], settingsOverrides: {} };
const calls: string[] = [];
/** The message posts of the auto-continuation scenario, in order: the client's
 *  own turn is asserted on the wire it actually posts. */
const messageBodies: string[] = [];
let releaseContinuation: (() => void) | undefined;
/** One SSE response body from the frames a run emits. */
function sseResponse(events: unknown[]): Response {
  return new Response(events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(""),
    { status: 200, headers: { "content-type": "text/event-stream" } });
}
const providerTokens: string[] = [];
const deletedModelIds: string[] = [];
/** For each delete request, the model the deleted one's references move to. */
const deletedModelReplacements: Array<string | null> = [];
let renewedToken: string | undefined;
let refreshGate: Promise<void> | undefined;
const unexpected: string[] = [];
let globalModel: string | undefined;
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
if (SIGNED_IN_CREDITS.includes(scenario)) {
  // The retired scenarios are machines that signed in before the gateway
  // retired a deployment: the profile written for it is still there. One also
  // holds the successor, with the retired profile still the default model; the
  // other holds only the retired profile, so the sync writes the successor.
  const PLAIN_MODEL = model("beta", "Beta model");
  data.models = scenario === "credits-retired-model-selected" ? [olderRetiredCreditsModel, retiredCreditsModel, creditsModel]
    : scenario === "credits-retired-model-delete" || scenario === "credits-retired-model-sign-out"
      || scenario === "credits-retired-model-token-denied" ? [retiredCreditsModel, creditsModel]
    : scenario === "credits-retired-model-replace" ? [retiredCreditsModel, PLAIN_MODEL]
    : [creditsModel];
  // The selected scenario's provider was renamed after its profiles were
  // written: the names stored on them are out of date.
  data.providers = [scenario === "credits-retired-model-selected" ? { ...creditsProvider, name: "Renamed gateway" } : creditsProvider];
  globalModel = scenario === "credits-retired-model-replace" || scenario === "credits-retired-model-selected"
    ? retiredCreditsModel.id : creditsModel.id;
}

/** The search scenarios and what each one seeds. */
const SEARCH_SCENARIOS = new Set([
  "search-artifact-hit",
  "search-artifact-hit-files-group",
  "search-artifact-hit-cross-session",
  "search-artifact-hit-no-session",
]);
/** One stored message of a seeded session. The detail route answers with these
 *  objects as they are, so `kind` reaches the transcript unchanged. */
type SeededMessage = {
  content: string;
  createdAt: string;
  id: string;
  kind?: ChatMessage["kind"];
  role: "user" | "assistant";
};
/** Session details whose transcript is not empty; an empty one is the welcome page (#2217). */
const sessionDetails = new Map<string, SeededMessage[]>();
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
  // A conversation with content: an empty one is the welcome page and draws no
  // task header at all (#2217), so the cross-session case could not tell "did not
  // switch" from "never opened". The detail route answers from this map.
  sessionDetails.set(currentSession.id, [
    { content: "看一下这个晶体结构", createdAt: now, id: "search-user", role: "user" },
    { content: "晶格常数是 5.43 Å。", createdAt: now, id: "search-assistant", role: "assistant" },
  ]);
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

/**
 * The retry scenario's two conversations: the client's own continuation failed
 * in one, the reader's typed question in the other. Both runs are finished, so
 * the App rebuilds them from their event logs — the path a reload takes — and
 * each failure card's 重试 has to leave on the channel its turn came from.
 */
const retryRuns = new Map<string, SessionRun[]>();
const retryEvents = new Map<string, SessionRunEvent[]>();
let retrySessions: { client: Session; typed: Session } | undefined;
if (scenario === "evolve-auto-retry") {
  data.models = [first];
  const project: Project = { ...inbox, id: "retry-project", name: "Retry project", kind: undefined };
  data.projects.push(project);
  const continuation = TEXT.evolve.checkpoint.autoContinue(1, 4);
  const answer = ["```evolve-checkpoint", "step: 1", "total: 4", "pace: auto", "title: 度量", "---", "body", "```"].join("\n");
  const snapshot = (id: string, sessionId: string, prompt: string, status: SessionRun["status"], clientOrigin?: "auto_continue") => ({
    annotationIds: [], clientOrigin, createdAt: now, id, prompt, queueOrder: 1,
    references: [], sessionId, settingsSnapshot: {} as SessionRun["settingsSnapshot"], status,
  });
  /** The event log one failed run left behind: queued with its own question, then
   *  the failure. The queue frame is where the reducer reads `clientOrigin`. */
  const seed = (
    session: Session,
    runId: string,
    prompt: string,
    questions: SeededMessage[],
    clientOrigin?: "auto_continue",
  ): void => {
    sessionDetails.set(session.id, questions);
    const run: SessionRun = {
      ...snapshot(runId, session.id, prompt, "failed", clientOrigin),
      error: "gateway stalled",
      userMessageId: questions[questions.length - 1]?.id,
    };
    retryRuns.set(session.id, [run]);
    retryEvents.set(`${session.id}/${runId}`, [
      {
        createdAt: now, runId, sessionId: session.id, sequence: 1,
        event: { type: "run.queued", run: snapshot(runId, session.id, prompt, "queued", clientOrigin) },
      },
      {
        createdAt: now, runId, sessionId: session.id, sequence: 2,
        event: { type: "run.failed", error: "gateway stalled", errorCode: "server-error" },
      },
    ]);
  };
  const clientSession = newSession(project.id);
  clientSession.title = "Stalled design";
  seed(clientSession, "run-client", continuation, [
    { content: "开始", createdAt: now, id: "client-question", role: "user" },
    { content: `第一步记录完成。\n\n${answer}`, createdAt: now, id: "client-answer", kind: "message", role: "assistant" },
    // The client's own turn, stored marked: no person typed it.
    { content: continuation, createdAt: now, id: "client-notice", kind: "auto_continue_notice", role: "user" },
  ], "auto_continue");
  const typedSession = newSession(project.id);
  typedSession.title = "Typed question";
  typedSession.updatedAt = new Date(Date.parse(now) - 1_000).toISOString();
  seed(typedSession, "run-typed", "把结果整理成表格", [
    { content: "把结果整理成表格", createdAt: now, id: "typed-question", role: "user" },
  ]);
  retrySessions = { client: clientSession, typed: typedSession };
}

globalThis.fetch = async (input, init = {}) => {
  const url = new URL(String(input), "http://render.example.test");
  const path = url.pathname;
  const method = init.method ?? "GET";
  // The continuation scenario needs the settle that follows a finished turn to
  // take a moment, as a real read does: the auto-continue hook decides in the
  // effect that follows the turn ending, and an instant re-read would reset the
  // run state before that effect runs (the live app sees a real round trip).
  if (scenario === "evolve-auto-continue" && method === "GET" && /^\/api\/sessions\/[^/]+(?:\/runs)?$/u.test(path)) {
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  calls.push(`${method} ${path}`);
  let result: unknown;
  if (url.hostname === "api.github.com") result = { stargazers_count: 1 };
  else if (url.hostname === "accounts.example.test") {
    if (path === "/v1/models") result = { data: [{ id: CREDITS_MODEL_ID }] };
    else if (path === "/v1/auth/logout") result = { ok: true };
    // The account page reads these when it opens on the way to 退出登录.
    else if (path === "/v1/me") result = {
      user: { id: 1, openid: "openid-1", openidTail: "1", displayName: "Signed-in user",
        avatarUrl: null, email: null, status: 0, createdAt: now, lastLoginAt: null },
      credit: { balance: 100_000, balanceCredits: 100, frozen: 0, frozenCredits: 0,
        totalEarned: 0, totalEarnedCredits: 0, totalSpent: 0, totalSpentCredits: 0, updatedAt: now },
      onlineSessions: 1, activeSessions: 1, currentSessionId: "session-1",
    };
    else if (path === "/v1/credits/ledger") result = { items: [], nextBeforeId: null };
    else if (path === "/v1/me/sessions") result = { currentSessionId: "session-1", items: [] };
    else if (path === "/v1/me/usage") result = { days: [], records: [] };
    else if (path === "/v1/auth/refresh" && scenario === "credits-retired-model-token-denied") {
      // The account service will not renew this session again.
      return Response.json({ error: { message: "session expired" } }, { status: 401 });
    }
    else if (path === "/v1/auth/refresh") {
      if (refreshGate) await refreshGate;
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
  else if (method === "POST" && path === `/api/providers/${CREDITS_PROVIDER_ID}/models`) {
    // The local service writes the profile for the model the gateway lists now.
    const body = JSON.parse(String(init.body)) as { model: string };
    data.models.push({ ...model(body.model, body.model), providerId: CREDITS_PROVIDER_ID });
    result = data.models.at(-1);
  }
  else if (method === "DELETE" && /^\/api\/models\/[^/]+$/u.test(path)) {
    const modelId = decodeURIComponent(path.split("/")[3] ?? "");
    deletedModelIds.push(modelId);
    deletedModelReplacements.push((JSON.parse(String(init.body)) as { replacementModelId?: string }).replacementModelId ?? null);
    data.models = data.models.filter((entry) => entry.id !== modelId);
    // The service moves the deleted model's references to the replacement.
    if (globalModel === modelId) globalModel = deletedModelReplacements.at(-1) ?? undefined;
    result = { deleted: modelId };
  }
  else if (path === "/api/settings") result = { ...settings(), overrides: globalModel ? { modelId: globalModel } : {} };
  else if (path === "/api/evolve/status") result = { state: "ready", canInitialize: false };
  else if (path === "/api/evolve/runs") result = [];
  else if (method === "GET" && /^\/api\/sessions\/[^/]+\/background-tasks$/u.test(path)) result = { tasks: [], counts: { active: 0, blocked: 0, paused: 0, completed: 0 } };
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
  } else if (/^\/api\/sessions\/[^/]+\/(artifact-outputs|artifact-directory)$/u.test(path)) {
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
  } else if (method === "GET" && /^\/api\/sessions\/[^/]+\/runs$/u.test(path) && retryRuns.has(path.split("/")[3] ?? "")) {
    // A finished run of this Session still has a failure card to press.
    result = retryRuns.get(path.split("/")[3]!) ?? [];
  } else if (method === "GET" && /^\/api\/sessions\/[^/]+\/runs\/[^/]+\/events$/u.test(path)) {
    result = retryEvents.get(`${path.split("/")[3]}/${path.split("/")[5]}`) ?? [];
  } else if (/^\/api\/sessions\/[^/]+\/(artifact-directory|artifact-outputs|artifacts|execution-runs|files|runs)$/u.test(path)) result = [];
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
  else if (method === "GET" && /^\/api\/sessions\/[^/]+\/schedules$/u.test(path)) result = { schedules: [], total: 0 };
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
    const body = String(init.body ?? "{}");
    messageBodies.push(body);
    if (scenario === "evolve-auto-continue") {
      // The send is posted before the App's effect has recorded its Session, and
      // a wire that answered in this same tick would have every frame dropped.
      // A real request does not come back that fast.
      await new Promise((resolve) => setTimeout(resolve, 150));
      const sessionId = path.split("/")[3]!;
      const snapshot = (prompt: string, status: string) => ({
        annotationIds: [], createdAt: now, id: "run-evolve", prompt, queueOrder: 1,
        references: [], sessionId, settingsSnapshot: {}, status,
      });
      if (messageBodies.length === 1) {
        // A no-confirm design ends its turn on an automatic card. Nobody is
        // typing, and the card offers nothing to press.
        const card = ["```evolve-checkpoint", "step: 1", "total: 4", "pace: auto", "title: 度量", "---", "body", "```"].join("\n");
        return sseResponse([
          { run: snapshot("开始", "queued"), type: "run.queued" },
          { model: { name: first.name }, runId: "run-evolve", settings: {}, type: "run.started" },
          { files: [], message: { content: `第一步记录完成。\n\n${card}`, createdAt: now, id: "answer-evolve", kind: "message", role: "assistant" }, type: "run.completed" },
        ]);
      }
      // The client's own continuation: hold its wire open so the optimistic
      // echo is on screen, then end it like any other turn.
      return new Promise<Response>((resolve) => {
        releaseContinuation = () => resolve(sseResponse([
          { run: { ...snapshot("继续步骤 1/4。", "completed"), id: "run-continuation" }, status: "completed", type: "run.status" },
        ]));
      });
    }
    // A run's message post opens an event stream. These scenarios only assert
    // that the post happened after the token refresh, not what the run said.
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
    const id = path.split("/")[3]!;
    result = { ...data.sessions.find(session => session.id === id), messages: sessionDetails.get(id) ?? [] };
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
function railItem(title: string) {
  const found = root().findAllByType("button")
    .filter(node => String(node.props.className).split(" ").includes("rail-item"))
    .find(node => node.props.title === title);
  assert.ok(found, `the rail has no ${title} entry`);
  return found;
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
/** The confirmation over whatever else is open; 设置 is a dialog too. */
function confirmDialog() {
  const found = root().findAllByProps({ role: "dialog" })
    .find(node => node.findAllByProps({ className: "modal-footer confirm-footer" }).length > 0);
  assert.ok(found, "no confirmation is on screen");
  return found;
}
/** 设置, opened on the 模型 page the way the composer's menu opens it. */
async function openModelSettings() {
  const open = root().findByType(Composer).props.onOpenSettings as () => void;
  await act(async () => { open(); });
  await act(async () => {
    await waitFor(() => root().findAllByProps({ className: "model-row" }).length > 0, "the model rows");
  });
}
/** Press a model row's delete action, naming the row when it has none. */
async function clickDelete(row: ReactTestInstance | undefined, modelId: string) {
  const bin = deleteIn(row);
  assert.ok(bin, `the row for ${modelId} has no delete action`);
  await click(bin);
}
/** The delete action on a model row, when the row has one. */
function deleteIn(row?: ReactTestInstance) {
  return row?.findAllByProps({ className: "model-icon-button" })
    .find(node => node.props["aria-label"] === TEXT.settings.model.delete);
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
/** The failure card's 重试, as the reader would press it. */
function retryButton(): ReactTestInstance | undefined {
  const found = root().findAll((node) => node.type === "button" && node.props.className === "run-failure-retry");
  if (found.length > 1) assert.fail(`expected one retry control, found ${found.length}`);
  const control = found[0];
  if (control === undefined) return undefined;
  assert.equal(control.props.disabled, false, "the retry control is offered");
  return control;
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
  const entry = root().findAllByType("button").find(node => classNames(node.props.className).includes("side-search-entry"));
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
  } else if (scenario.startsWith("guide-")) {
    const { DIALOG_SURFACE } = await import("../../src/views/dialog-escape.js");
    Object.assign(fakeDocument, {
      querySelector: (selector: string) => selector === DIALOG_SURFACE
        ? root().findAllByProps({ className: "config-backdrop" })[0] ?? null
        : null,
    });
    const tick = () => act(async () => { mock.timers.tick(400); });
    const tours = () => root().findAllByProps({ className: "tour-backdrop" }).length;
    await click(root().findByProps({ "data-guide": "settings" }));
    await tick();
    assert.equal(tours(), 0, "Settings still owns the screen");
    assert.equal(storage.has(GUIDE_STORAGE_KEY), false);
    const settings = root().findByType(SystemSettingsDialog);
    if (scenario === "guide-stored") storage.set(GUIDE_STORAGE_KEY, "1");
    const leave = scenario === "guide-replay" ? settings.props.onShowGuide : settings.props.onClose;
    assert.ok(typeof leave === "function");
    await act(async () => { leave(); });
    assert.equal(root().findAllByProps({ className: "config-backdrop" }).length, 0);
    assert.equal(tours(), scenario === "guide-replay" ? 1 : 0);
    if (scenario === "guide-replay") {
      const { Guide } = await import("../../src/views/Guide.js");
      const dismiss = root().findByType(Guide).props.onClose;
      assert.ok(typeof dismiss === "function");
      await act(async () => { dismiss(); });
      storage.delete(GUIDE_STORAGE_KEY); // Simulate storage that did not retain dismissal.
    }
    await tick();
    assert.equal(tours(), scenario === "guide-deferred" ? 1 : 0);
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
  } else if (scenario === "evolve-auto-continue") {
    assertModel();
    // A no-confirm design ends on an automatic card, and the client is the only
    // participant that can start the next turn. That turn has to leave on the
    // client's own channel, marked, and its live echo must not be a bubble the
    // reader appears to have typed.
    const onSend = root().findByType(Composer).props.onSend;
    assert.ok(typeof onSend === "function");
    await act(async () => { onSend("开始"); });
    // One `act` per tick: a single long act batches the whole turn, and the
    // effect that decides the continuation never sees the run start. Real
    // frames arrive across many commits.
    for (let tick = 0; tick < 120 && messageBodies.length < 2; tick += 1) {
      await act(async () => { await new Promise((resolve) => setTimeout(resolve, 50)); });
    }
    assert.ok(messageBodies.length >= 2, "the client's own continuation was not posted; requests: " + calls.slice(-8).join(", "));
    const typed = JSON.parse(messageBodies[0]!) as { clientOrigin?: string };
    const continuation = JSON.parse(messageBodies[1]!) as { clientOrigin?: string; content?: string };
    assert.equal(typed.clientOrigin, undefined, "the reader's own send declares no origin");
    assert.equal(continuation.clientOrigin, "auto_continue", "the App's auto channel marks its turn on the wire");
    assert.equal(continuation.content, TEXT.evolve.checkpoint.autoContinue(1, 4));
    const hasClass = (node: ReactTestInstance, name: string) => classNames(node.props.className).includes(name);
    const notices = root().findAll((node) => hasClass(node, "is-notice"));
    assert.ok(notices.some((node) => text(node).includes(TEXT.evolve.checkpoint.autoContinue(1, 4))),
      "the pending echo is drawn as the client's notice");
    const userRows = root().findAll((node) => hasClass(node, "message") && hasClass(node, "user"));
    assert.ok(!userRows.some((node) => text(node).includes(TEXT.evolve.checkpoint.autoContinue(1, 4))),
      "no user bubble is drawn for the continuation");
    releaseContinuation?.();
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 50)); });
  } else if (scenario === "evolve-auto-retry") {
    assertModel();
    const continuation = TEXT.evolve.checkpoint.autoContinue(1, 4);
    // The continuation's run failed, and the App rebuilt it from its event log:
    // the failure card carries the control the reader presses after a reload.
    await waitFor(() => retryButton() !== undefined, "the failed continuation's retry control");
    await click(retryButton()!);
    await waitFor(() => messageBodies.length === 1, "the retried continuation's post");
    const retried = JSON.parse(messageBodies[0]!) as { clientOrigin?: string; content?: string };
    assert.equal(retried.content, continuation, "the retry sends the same instruction again");
    assert.equal(retried.clientOrigin, "auto_continue",
      "a retried client turn goes back out on the client's channel, not the reader's");
    // The reader's own question is retried as the reader's own message.
    assert.ok(retrySessions !== undefined);
    retrySessions.typed.updatedAt = new Date(Date.parse(retrySessions.client.updatedAt) + 5_000).toISOString();
    await act(async () => { renderer?.unmount(); });
    await act(async () => { renderer = create(React.createElement(App, { initialToken: randomUUID() })); });
    await waitFor(() => retryButton() !== undefined, "the typed turn's retry control");
    await click(retryButton()!);
    await waitFor(() => messageBodies.length === 2, "the retried typed message");
    const typedRetry = JSON.parse(messageBodies[1]!) as { clientOrigin?: string; content?: string };
    assert.equal(typedRetry.content, "把结果整理成表格");
    assert.equal(typedRetry.clientOrigin, undefined, "a typed turn's retry declares no origin");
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
  } else if (scenario === "narrow-sidebar") {
    assertModel();
    const drawer = () => root().findAll(
      node => classNames(node.props.className).includes("sidebar")
        && classNames(node.props.className).includes("is-drawer"),
    );
    const scrim = () => root().findAllByProps({ className: "sidebar-drawer-scrim" });
    const sideNew = () => root().findAllByProps({ className: "side-new" }).length;
    assert.ok(shellClasses().includes("sidebar-hidden"), "below 820 the column is closed");
    assert.equal(drawer().length, 0, "no drawer before it is asked for");
    assert.equal(sideNew(), 1, "the hidden sidebar host keeps Ctrl+K search available");
    // Both entries stay on screen: the page head's toggle and the rail's 会话.
    assert.equal(sidebarToggle(false).props["aria-label"], TEXT.sidebar.expandSidebar);
    assert.ok(railItem(TEXT.rail.task), "the rail keeps its 会话 entry at narrow widths");
    // The head opens the drawer without rewriting the stored preference.
    await click(sidebarToggle(false));
    assert.equal(drawer().length, 1, "the head toggle opens the drawer");
    assert.equal(scrim().length, 1, "the drawer scrim is drawn");
    assert.equal(sideNew(), 1, "the session list is rendered in the drawer");
    assert.equal(storage.get(SIDEBAR_STORAGE_KEY), "1", "opening the drawer leaves the stored flag alone");
    assert.equal(sidebarToggle(true).props["aria-label"], TEXT.sidebar.collapseSidebar);
    // Its own toggle closes the drawer, and does not record a fold.
    await click(sidebarToggle(true));
    assert.equal(drawer().length, 0);
    assert.equal(storage.get(SIDEBAR_STORAGE_KEY), "1");
    // The rail's 会话 entry opens the same drawer.
    await click(railItem(TEXT.rail.task));
    assert.equal(drawer().length, 1, "the rail's 会话 opens the drawer");
    // Starting a session closes the drawer so the conversation can be seen.
    await click(root().findByProps({ className: "side-new" }));
    assert.equal(drawer().length, 0, "starting a session closes the drawer");
    assert.equal(storage.get(SIDEBAR_STORAGE_KEY), "1");
    // Widening the window brings the ordinary column back.
    fakeWindow.innerWidth = 1280;
    await act(async () => { fakeWindow.dispatchEvent(new Event("resize")); });
    assert.ok(!shellClasses().includes("sidebar-hidden"), "widening restores the column");
    assert.equal(drawer().length, 0, "the drawer class does not stand in for the column");
    assert.equal(sideNew(), 1);
    assert.equal(scrim().length, 0);
    // Fold it at the wide width, open the drawer at narrow, then widen again:
    // the reader's fold is what comes back, not the drawer's transient state.
    await click(sidebarToggle(true));
    assert.ok(shellClasses().includes("sidebar-hidden"));
    assert.equal(storage.get(SIDEBAR_STORAGE_KEY), "0");
    fakeWindow.innerWidth = 800;
    await act(async () => { fakeWindow.dispatchEvent(new Event("resize")); });
    assert.ok(shellClasses().includes("sidebar-hidden"));
    await click(sidebarToggle(false));
    assert.equal(drawer().length, 1);
    assert.equal(storage.get(SIDEBAR_STORAGE_KEY), "0", "the drawer still leaves the folded flag alone");
    fakeWindow.innerWidth = 1280;
    await act(async () => { fakeWindow.dispatchEvent(new Event("resize")); });
    assert.equal(drawer().length, 0, "widening drops the drawer");
    assert.ok(shellClasses().includes("sidebar-hidden"), "the stored fold survives the drawer");
    assert.equal(sideNew(), 0, "the folded column stays closed");
    assert.equal(storage.get(SIDEBAR_STORAGE_KEY), "0");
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
    // #2188: 会话 is the entry named after the Session list, so pressing it
    // restores the folded column instead of leaving the page without a list.
    await click(railItem(TEXT.rail.task));
    assert.ok(!shellClasses().includes("sidebar-hidden"), "the rail's 会话 must restore the folded column");
    assert.equal(root().findAllByProps({ className: "side-new" }).length, 1);
    assert.equal(storage.get(SIDEBAR_STORAGE_KEY), "1");
    // And the return from 设置 ends on that same list: the dialog closes and
    // the column is there, rather than the page the reader was left with.
    await click(sidebarToggle(true));
    await click(railItem(TEXT.rail.settings));
    assert.equal(root().findAllByProps({ role: "dialog" }).length, 1, "设置 opens over the page");
    assert.ok(shellClasses().includes("sidebar-hidden"));
    await click(railItem(TEXT.rail.task));
    assert.equal(root().findAllByProps({ role: "dialog" }).length, 0, "会话 leaves 设置");
    assert.ok(!shellClasses().includes("sidebar-hidden"), "returning from 设置 must show the list");
    assert.equal(root().findAllByProps({ className: "side-new" }).length, 1);
    // 设置's own directory folds like the session column, and the rail's 设置
    // entry brings it back the same way (#2188).
    await click(railItem(TEXT.rail.settings));
    const dialog = () => root().findByType(SystemSettingsDialog);
    const directoryFolded = () => dialog().findAllByProps({ className: "settings-main-fold" }).length;
    assert.equal(directoryFolded(), 0, "设置 opens with its directory");
    const collapseDirectory = dialog().findAllByProps({ className: "settings-nav-head" })[0]!
      .findAllByType("button")[0]!;
    await click(collapseDirectory);
    assert.equal(directoryFolded(), 1, "the settings directory folds away");
    await click(railItem(TEXT.rail.settings));
    assert.equal(directoryFolded(), 0, "the rail's 设置 must restore the folded directory");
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
  } else if (scenario === "credits-retired-model-delete") {
    // The gateway lists only the current model, so the retired one's profile
    // is the stale credits model. Its row in 设置 › 模型 is where it can be
    // removed — the composer's menu offers no such action — and the local
    // service is what removes it.
    const rowFor = (modelId: string) => root().findAllByProps({ className: "model-row" })
      .find(node => node.findAllByProps({ className: "model-row-name" }).some(name => text(name) === modelId));
    assert.equal(root().findByType(Composer).props.onDeleteModel, undefined, "the composer's menu has no delete to offer");
    await openModelSettings();
    const row = rowFor(RETIRED_CREDITS_MODEL_ID);
    assert.ok(row, "the retired model keeps its row in settings");
    assert.ok(text(row).includes(TEXT.settings.model.retired), `the row says the model is retired: ${text(row)}`);
    assert.equal(row.findAllByProps({ className: "model-icon-button" }).length, 1,
      "a retired model cannot run, so the bin is the row's only action");
    assert.equal(deleteIn(rowFor(CREDITS_MODEL_ID)), undefined, "the model the gateway still lists has no delete action");
    assert.equal(deletedModelIds.length, 0, "opening settings deletes nothing");
    await clickDelete(row, RETIRED_CREDITS_MODEL_ID);
    // The question names the model it will remove, so a slip cannot delete
    // another row.
    const question = root().findByProps({ className: "modal-footer confirm-footer" });
    assert.ok(text(confirmDialog()).includes("Retired credits model"));
    await click(question.findByProps({ className: "primary-button" }));
    await act(async () => {
      await waitFor(() => deletedModelIds.includes(RETIRED_CREDITS_MODEL_ID), "the delete request");
    });
    assert.deepEqual([...deletedModelIds], [RETIRED_CREDITS_MODEL_ID]);
    assert.equal(data.models.some((entry) => entry.id === RETIRED_CREDITS_MODEL_ID), false, "the local service removed the profile");
    assert.equal(rowFor(RETIRED_CREDITS_MODEL_ID), undefined, "the row is gone from the page");
    assert.ok(rowFor(CREDITS_MODEL_ID), "the model the gateway still lists stays");
    const pill = root().findByProps({ className: "composer-model-pill" });
    await act(async () => {
      (pill.props.onClick as (event: { stopPropagation: () => void }) => void)({ stopPropagation() {} });
    });
    assert.equal(
      root().findAllByProps({ className: "model-option" }).some((node) => node.props["data-model-id"] === RETIRED_CREDITS_MODEL_ID),
      false,
      "the retired model is gone from the menu",
    );
  } else if (scenario === "credits-retired-model-replace") {
    // This machine signed in when the gateway listed the retired model and
    // still has it as the default. The gateway now lists only its successor:
    // the startup sync must write the successor's profile and leave the retired
    // one where it is, and deleting that one from its settings row must hand
    // its role to a model the user picks.
    await act(async () => {
      await waitFor(() => data.models.some((entry) => entry.id === CREDITS_MODEL_ID), "the sync to write the newly listed model");
    });
    assert.ok(data.models.some((entry) => entry.id === RETIRED_CREDITS_MODEL_ID), "the sync does not remove the retired profile");
    await openModelSettings();
    const rows = () => root().findAllByProps({ className: "model-row" });
    const rowFor = (modelId: string) => rows()
      .find(node => node.findAllByProps({ className: "model-row-name" }).some(name => text(name) === modelId));
    assert.ok(rowFor(CREDITS_MODEL_ID), "the page lists the model the gateway lists now");
    assert.equal(deleteIn(rowFor(CREDITS_MODEL_ID)), undefined, "the current credits model cannot be deleted");
    await clickDelete(rowFor(RETIRED_CREDITS_MODEL_ID), RETIRED_CREDITS_MODEL_ID);
    // The retired model is the default, so the dialog asks which model takes
    // over before it lets the delete through.
    const dialog = confirmDialog();
    const picker = dialog.findByType("select");
    const pickerProps = picker.props as { value: string; onChange: (event: { target: { value: string } }) => void };
    assert.equal(pickerProps.value, "", "no replacement is chosen for the user");
    await act(async () => { pickerProps.onChange({ target: { value: CREDITS_MODEL_ID } }); });
    await click(dialog.findByProps({ className: "primary-button" }));
    await act(async () => {
      await waitFor(() => deletedModelIds.includes(RETIRED_CREDITS_MODEL_ID), "the delete request");
    });
    assert.equal(deletedModelReplacements.at(-1), CREDITS_MODEL_ID, "the chosen model takes over from the deleted one");
    assert.equal(rowFor(RETIRED_CREDITS_MODEL_ID), undefined, "the retired model's row is gone");
    assert.ok(rowFor(CREDITS_MODEL_ID), "the model the gateway lists now stays");
  } else if (scenario === "credits-retired-model-sign-out" || scenario === "credits-retired-model-token-denied") {
    // The gateway answered for the signed-in account and marked one profile
    // 已下线. That list is the account's: once the account is gone — the
    // user signs out, or the account service refuses to renew the session —
    // the row goes back to 登录后可用 alone, the one state that is true
    // without an account, and offers no delete.
    // Signed out a credits row is `model-row is-unavailable`, so rows are
    // matched by class rather than by the exact string.
    const rows = () => root().findAll((node) => typeof node.type === "string" && classNames(node.props.className).includes("model-row"));
    const rowFor = (modelId: string) => rows()
      .find(node => node.findAllByProps({ className: "model-row-name" }).some(name => text(name) === modelId));
    const assertSignedOutRow = () => {
      // The gateway's list went with the account, not just the tag it drew.
      assert.equal((root().findByType(SystemSettingsDialog).props as { staleModelIds?: ReadonlySet<string> }).staleModelIds, undefined, "no gateway list outlives the account it was read for");
      const row = rowFor(RETIRED_CREDITS_MODEL_ID);
      assert.ok(row, "the profile keeps its row while signed out");
      const rowText = text(row);
      // The title is the name and its tags, in order.
      assert.equal(text(row.findByProps({ className: "model-row-title" })), `${retiredCreditsModel.name}${TEXT.settings.model.requiresSignIn}`,
        "the row carries 登录后可用 alone, not 已下线 too");
      assert.ok(classNames(row.props.className).includes("is-unavailable"));
      const main = row.findByProps({ className: "model-row-main" });
      assert.equal(main.props["aria-expanded"], false);
      assert.equal(main.props.disabled, true, "a row that cannot open is not a pressable control");
      assert.equal(deleteIn(row), undefined, "signed out there is no delete: the next sign-in decides what is retired");
      assert.ok(rowFor(CREDITS_MODEL_ID), "the other credits profile keeps its row too");
      assert.equal(deletedModelIds.length, 0, "signing out deletes nothing");
    };
    await openModelSettings();
    await act(async () => {
      await waitFor(() => rows().length > 0 && text(rowFor(RETIRED_CREDITS_MODEL_ID) ?? "").includes(TEXT.settings.model.retired),
        "the gateway's list to mark the retired profile");
    });
    assert.ok(deleteIn(rowFor(RETIRED_CREDITS_MODEL_ID)), "signed in, the retired profile's row carries the delete");
    if (scenario === "credits-retired-model-sign-out") {
      await act(async () => { (root().findByType(Rail).props as { onOpenAccount: () => void }).onOpenAccount(); });
      await act(async () => { (root().findByType(AccountPage).props as { onSignOut: () => void }).onSignOut(); });
      await click(confirmDialog().findByProps({ className: "primary-button" }));
      await act(async () => {
        await waitFor(() => calls.includes("POST /v1/auth/logout"), "the session revocation");
      });
      // The account surface stays on the signed-out view; its close returns to
      // the workspace, where 设置 is opened again.
      await act(async () => { (root().findByType(SignedOutAccount).props as { onClose: () => void }).onClose(); });
    } else {
      // The token expired while the window was suspended; the window coming
      // back is what wakes the refresh loop, and the renewal is refused.
      clock += 16 * 60_000;
      await act(async () => { fakeWindow.dispatchEvent(new Event("focus")); });
      await act(async () => {
        await waitFor(() => calls.includes("POST /v1/auth/refresh"), "the refresh request");
      });
      await act(async () => {
        await waitFor(() => root().findAll((node) => (node.type as unknown) === LoginPage).length > 0, "the sign-in page without its local credential");
      });
      // The way back into the workspace without an account is the local token.
      const tokenLinks = () => root().findAllByType("button")
        .filter(node => text(node) === TEXT.login.localTokenLink);
      await act(async () => {
        await waitFor(() => tokenLinks().length >= 1, "the local token entry");
      });
      await click(tokenLinks()[0]!);
      const tokenInput = root().findByType("input");
      await act(async () => {
        (tokenInput.props.onChange as (event: { target: { value: string } }) => void)({ target: { value: "pasted-local-token" } });
      });
      await act(async () => {
        (root().findByType("form").props.onSubmit as (event: { preventDefault: () => void }) => void)({ preventDefault() {} });
      });
      await act(async () => {
        await waitFor(() => root().findAll((node) => (node.type as unknown) === Composer).length > 0, "the workspace after a pasted token", 15_000);
      });
    }
    assert.equal(root().findAll((node) => (node.type as unknown) === AccountPage).length, 0, "no account is signed in");
    // 设置 is opened again from the rail's 设置 entry.
    await act(async () => { (root().findByType(Rail).props as { onOpenCapability: (group: string) => void }).onOpenCapability("models"); });
    await act(async () => {
      await waitFor(() => rows().length > 0, "the model rows");
    });
    assertSignedOutRow();
  } else if (scenario === "credits-retired-model-selected") {
    // Two retired profiles. One of them is the default model and the model
    // picked on the landing composer, and the provider was renamed after the
    // profiles were written. Deleting it from its settings row must name the
    // model the way the menu does, must not offer the other retired model as
    // the replacement, and must leave the composer on a model that still
    // exists.
    const pill = () => root().findByProps({ className: "composer-model-pill" });
    await openModelSettings();
    const rows = () => root().findAllByProps({ className: "model-row" });
    const rowFor = (modelId: string) => rows()
      .find(node => node.findAllByProps({ className: "model-row-name" }).some(name => text(name) === modelId));
    assert.ok(rowFor(RETIRED_CREDITS_MODEL_ID) && rowFor("credits-retired-older") && rowFor(CREDITS_MODEL_ID), "the page lists all three profiles");
    assert.ok(deleteIn(rowFor(RETIRED_CREDITS_MODEL_ID)) && deleteIn(rowFor("credits-retired-older")), "the two retired rows carry the bin");
    assert.equal(deleteIn(rowFor(CREDITS_MODEL_ID)), undefined, "the row of the model the gateway still lists does not");
    assert.equal(deletedModelIds.length, 0, "opening settings deletes nothing");
    // The dialog's name is the menu row's: the provider's current name, not
    // the snapshot stored on the profile.
    await clickDelete(rowFor(RETIRED_CREDITS_MODEL_ID), RETIRED_CREDITS_MODEL_ID);
    const dialog = confirmDialog();
    const dialogText = text(dialog);
    assert.ok(dialogText.includes(TEXT.settings.model.deleteConfirm("Renamed gateway · Retired credits model")), `the dialog names the row as the menu does: ${dialogText}`);
    assert.equal(dialogText.includes("Older retired model"), false, `the other retired model is not offered: ${dialogText}`);
    const optionValues = dialog.findAllByType("option").map((node) => node.props.value as string);
    assert.deepEqual(optionValues, ["", CREDITS_MODEL_ID], "leaving the default unset and the current model are the only choices");
    const optionLabels = dialog.findAllByType("option").map((node) => text(node));
    assert.deepEqual(optionLabels, [TEXT.settings.model.leaveUnset, "Renamed gateway · Credits model"], "the options are named the way the rows are");
    const pickerProps = dialog.findByType("select").props as { value: string };
    assert.equal(pickerProps.value, CREDITS_MODEL_ID, "the one model that can run is chosen for the user");
    await act(async () => { (dialog.findByProps({ className: "primary-button" }).props.onClick as () => void)(); });
    await act(async () => {
      await waitFor(() => deletedModelIds.includes(RETIRED_CREDITS_MODEL_ID), "the delete request");
    });
    assert.equal(deletedModelReplacements.at(-1), CREDITS_MODEL_ID, "the current model takes over as the default");
    assert.equal(data.models.some((entry) => entry.id === RETIRED_CREDITS_MODEL_ID), false, "the local service removed the profile");
    assert.equal(rowFor(RETIRED_CREDITS_MODEL_ID), undefined, "the deleted model's row is gone");
    assert.equal(pill().props["data-model-id"], CREDITS_MODEL_ID, "the composer no longer points at the deleted model");
    assert.ok(rowFor("credits-retired-older"), "the other retired profile stays until the user removes it");
    // The other retired profile goes next while the current model is the pick:
    // a pick that still exists must survive the reload.
    await clickDelete(rowFor("credits-retired-older"), "credits-retired-older");
    const second = confirmDialog();
    assert.equal(second.findAllByType("select").length, 0, "the profile is not the default, so no replacement is asked for");
    await act(async () => { (second.findByProps({ className: "primary-button" }).props.onClick as () => void)(); });
    await act(async () => {
      await waitFor(() => deletedModelIds.includes("credits-retired-older"), "the second delete request");
    });
    await act(async () => {
      await waitFor(() => rows().length === data.models.length, "the page after the catalog reloaded");
    });
    assert.equal(rowFor("credits-retired-older"), undefined, "the second retired profile's row is gone");
    assert.equal(pill().props["data-model-id"], CREDITS_MODEL_ID, "the pick that still exists survives the reload");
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
    // The panel carries state classes (compact while no document is open), so
    // the match is on the token rather than the whole class attribute.
    const panel = () => root().findAll(
      node => String(node.props.className).split(" ").includes("workspace-panel"),
    ).length;
    assert.ok(!shellClasses().includes("sidebar-hidden"), "the sidebar is up with the panel open");
    assert.ok(!shellClasses().includes("workspace-hidden"), "the panel is up");
    assert.equal(root().findAllByProps({ className: "side-new" }).length, 1, "the session column is rendered");
    assert.equal(panel(), 1, "the panel is rendered");
    // The shell publishes the rendered width, not the remembered reading width:
    // surfaces outside the panel (the toast stack) read the same property.
    const shell = root().findAll(
      node => String(node.props.className).split(" ").includes("app-shell"),
    )[0];
    const shellStyle = shell?.props.style as Record<string, string> | undefined;
    assert.equal(
      shellStyle?.["--panel-width"],
      `${PANEL_COMPACT_WIDTH}px`,
      "the shell publishes the compact panel width",
    );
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
      assert.ok(calls.includes(`GET /api/sessions/${searchOtherSessionId}/artifact-directory`),
        "the hit Session's artifact directory has to be read");
    }
  } else assert.fail(`Unknown scenario: ${scenario}`);
  assert.equal(fakeDocument.documentElement.lang, language);
  assert.deepEqual(unexpected, []);
} finally {
  await act(async () => { renderer?.unmount(); });
}
console.log(`Rendered ${scenario} in ${language}`);
