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

import { createTest } from "../../../test/support/tagged/compat.mjs";
const { test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64"] });
import assert from "node:assert/strict";

import { createElement } from "react";
import type { ChatMessage } from "@sciencediscovery/schema";
import { act, create, type ReactTestRenderer } from "react-test-renderer";

import { App } from "../src/App.js";
import { LocaleProvider } from "../src/i18n/index.js";
import { en, zhCN } from "../src/i18n/messages.js";

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

/** The sentence the desktop sends to carry an unattended evolve design past an
 *  automatic checkpoint card. It reaches the model unchanged, but the reader
 *  never typed it. */
const CONTINUATION = "继续步骤 1/4。";
const CREATED_AT = "2026-12-12T09:00:00.000Z";

function message(id: string, role: ChatMessage["role"], content: string, kind?: ChatMessage["kind"]): ChatMessage {
  return { content, createdAt: CREATED_AT, id, ...(kind ? { kind } : {}), role };
}

/** A session left by a no-confirm design: the reader's command, the answer that
 *  ended on a card, the client's own continuation, and the answer it produced. */
const session = {
  enabledConnectorIds: [],
  enabledSkillIds: [],
  id: "session-1",
  messages: [
    message("u1", "user", "/evolve-design --algorithm puct --no-confirm 压缩比"),
    message("a1", "assistant", "检查点 1/4 已记录。"),
    message("u2", "user", CONTINUATION, "auto_continue_notice"),
    message("a2", "assistant", "检查点 2/4 已记录。"),
  ],
  modelId: "model-1",
  projectId: "project-1",
  settingsOverrides: {},
  title: "Evolve auto-continue",
};

const model = { apiProtocol: "openai-chat-completions", apiVariant: "openai", baseUrl: "http://127.0.0.1:1/v1",
  facts: {}, hasApiToken: true, id: "model-1", model: "m1", name: "M1", providerId: "p" };

/** The startup requests the App makes for this one Session, each answered with
 *  the smallest shape that lets the transcript settle. */
function startupBody(path: string): unknown {
  const url = path.split("?")[0] ?? path;
  if (url === "/api/projects") return [{ id: "project-1", localRunnerEnabled: true, name: "Alpha", remoteRunnerHostIds: [] }];
  if (url === "/api/providers") return { presets: [], providers: [] };
  if (url === "/api/quota-settings") return { runnerMaxWorkspaceBytes: 3, uploadMaxFileBytes: 1, uploadMaxRequestBytes: 2 };
  if (url === "/api/model-catalog") return { models: [model] };
  if (url === "/api/models") return [model];
  if (url === "/api/mcp/proxy-policies") return { policies: {} };
  if (url === "/api/search") return { hasMore: false, results: [], total: 0 };
  if (url === "/api/settings") return { effective: {}, overrides: {}, sources: {} };
  if (url === "/api/memory/settings") return { enabled: false };
  if (url === "/api/memory/subgraph") return { edges: [], nodes: [], reason: "memory_graph_disabled" };
  if (url === "/api/projects/project-1/sessions") return [session];
  if (url === "/api/sessions/session-1") return session;
  if (url === "/api/sessions/session-1/runs") return [];
  if (url === "/api/sessions/session-1/agent-activity") return { agents: [], executions: [], timers: [], transfers: [] };
  if (url === "/api/sessions/session-1/usage") return { byModel: [], byRun: [], bySession: [], totals: {} };
  if (/\/configuration\/preflight$/.test(url)) return { status: "not_applicable" };
  if (/configuration-requests$/.test(url)) return { items: [] };
  if (url === "/api/connectors") return [];
  if (url === "/api/specialists") return [];
  return [];
}

/** The browser surface the App reads; this suite runs without a DOM. */
function installBrowserStubs(): () => void {
  const location = { hash: "", pathname: "/", search: "" };
  const applyUrl = (url: string) => {
    const parsed = new URL(url, "http://localhost");
    location.pathname = parsed.pathname; location.search = parsed.search; location.hash = parsed.hash;
  };
  const previous = {
    document: (globalThis as { document?: unknown }).document,
    localStorage: (globalThis as { localStorage?: unknown }).localStorage,
    window: (globalThis as { window?: unknown }).window,
  };
  Object.assign(globalThis, {
    document: { addEventListener: () => undefined, documentElement: { style: {} }, querySelector: () => null, removeEventListener: () => undefined },
    localStorage: { clear: () => undefined, getItem: () => null, key: () => null, length: 0, removeItem: () => undefined, setItem: () => undefined },
    window: {
      addEventListener: () => undefined, clearInterval, clearTimeout,
      history: {
        pushState: (_state: unknown, _title: string, url?: string | URL | null) => { if (url) applyUrl(String(url)); },
        replaceState: (_state: unknown, _title: string, url?: string | URL | null) => { if (url) applyUrl(String(url)); },
      },
      location,
      matchMedia: () => ({ addEventListener() {}, matches: false, removeEventListener() {} }),
      removeEventListener: () => undefined, setInterval, setTimeout,
    },
  });
  return () => {
    Object.assign(globalThis, {
      document: previous.document, localStorage: previous.localStorage, window: previous.window,
    });
  };
}

async function settle(times = 10): Promise<void> {
  for (let index = 0; index < times; index += 1) {
    await act(async () => { await new Promise<void>((resolve) => setImmediate(resolve)); });
  }
}

function tree(view: ReactTestRenderer): string {
  return JSON.stringify(view.toJSON());
}

/** The rendered text under one node, without serialising the whole tree. */
function textOf(node: unknown): string {
  if (typeof node === "string") return node;
  if (node === null || typeof node !== "object") return "";
  const children = (node as { children?: unknown[] }).children ?? [];
  return children.map(textOf).join("");
}

async function render(locale: "en" | "zh-CN"): Promise<ReactTestRenderer> {
  let view: ReactTestRenderer | undefined;
  await act(async () => {
    view = create(createElement(LocaleProvider, { initialLocale: locale }, createElement(App, { initialToken: "test-token" })));
  });
  await settle();
  return view!;
}

/** The role label the reader sees for the continuation, per locale. */
const CONTINUATION_LABELS = {
  en: en["app.roleClientContinuation"],
  "zh-CN": zhCN["app.roleClientContinuation"]!,
} as const;

async function continuationCase(locale: "en" | "zh-CN"): Promise<void> {
  const label = CONTINUATION_LABELS[locale];
  const restore = installBrowserStubs();
  const previousFetch = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input);
    return { json: async () => startupBody(url), ok: true, status: 200 } as Response;
  }) as typeof fetch;
  let view: ReactTestRenderer | undefined;
  try {
    view = await render(locale);
    const articles = view.root.findAll((node) => node.type === "article");
    // The marked turn is drawn by its own system record, with its own role
    // label — never as the researcher's bubble.
    const continuation = articles.filter((node) => typeof node.props?.className === "string"
      && node.props.className.includes("client-continuation"));
    assert.equal(continuation.length, 1, "the continuation is drawn once, as a client record");
    assert.equal(continuation[0]!.props["aria-label"], label);
    assert.ok(tree(view).includes(CONTINUATION), "the sentence the model read is still visible");
    // Exactly the reader's own command keeps the user article, and it is not
    // the continuation: recognition is by the stored kind, not by the text.
    const userArticles = articles.filter((node) => node.props?.className === "message user");
    assert.equal(userArticles.length, 1, "only the typed command keeps the researcher's role");
    assert.ok(!textOf(userArticles[0]).includes(CONTINUATION));
  } finally {
    if (view) await act(async () => { view!.unmount(); });
    globalThis.fetch = previousFetch;
    restore();
  }
}

// Each locale is a static declaration so the shared collector can audit the
// test registrations without running the module.
test("a client continuation reads as the client's own record, and only typed turns keep the user role (en)", async () => {
  await continuationCase("en");
});

test("a client continuation reads as the client's own record, and only typed turns keep the user role (zh-CN)", async () => {
  await continuationCase("zh-CN");
});
