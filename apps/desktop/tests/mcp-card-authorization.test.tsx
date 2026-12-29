// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0 (the "License");
import assert from "node:assert/strict";
import { test } from "node:test";
import React from "react";
import { act, create, type ReactTestInstance, type ReactTestRenderer } from "react-test-renderer";

import type { ApiClient } from "../src/api/client.js";
import { setLanguage, TEXT } from "../src/text.js";
import { McpServers } from "../src/views/settings/system/McpServers.js";

// The settings form registers an Escape listener on the document; this renderer
// has none of its own.
const listeners = new Map<string, Set<() => void>>();
Object.assign(globalThis, {
  document: {
    documentElement: { lang: "" },
    addEventListener: (type: string, fn: () => void) => {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type)!.add(fn);
    },
    removeEventListener: (type: string, fn: () => void) => { listeners.get(type)?.delete(fn); },
  },
  window: Object.assign(new EventTarget(), {
    clearInterval: (timer: ReturnType<typeof setInterval>) => clearInterval(timer),
    location: { origin: "http://127.0.0.1:5173" },
    setInterval: (fn: () => void, ms: number) => setInterval(fn, ms),
  }),
});

function server(id: string, name: string, patch: Record<string, unknown> = {}) {
  return {
    args: [], authMode: "headers", authorization: undefined, checkedAt: undefined, command: "", cwd: "",
    description: "", durationMs: undefined, enabled: true, env: {}, error: undefined, headers: {},
    id, name, sourceId: id, status: "ready", timeoutSeconds: 30, tools: [], transport: "stdio", url: "",
    ...patch,
  };
}

const SERVERS = [
  server("custom-authorizing", "Authorizing", { authorization: { state: "authorizing" } }),
  server("custom-expired", "Expired", { authorization: { state: "expired" } }),
  server("custom-required", "Required", { authorization: { state: "required" } }),
  server("custom-authorized", "Authorized", { authorization: { state: "authorized" } }),
  server("custom-plain", "Plain"),
];

async function flush(times = 20): Promise<void> {
  for (let index = 0; index < times; index += 1) await Promise.resolve();
}

async function mount(): Promise<ReactTestRenderer> {
  const client = {
    request: async (path: string) => {
      if (path === "/api/mcp/servers") return SERVERS;
      if (path === "/api/mcp/sources") return [];
      if (path === "/api/settings") return { effective: { enabledConnectorIds: [] }, overrides: {}, sources: {} };
      throw new Error("unmocked " + path);
    },
  } as unknown as ApiClient;
  let renderer!: ReactTestRenderer;
  await act(async () => {
    renderer = create(React.createElement(McpServers, { client, onConfirm: () => {}, onToast: () => {} }));
  });
  await act(async () => { await flush(); });
  return renderer;
}

function text(node: ReactTestInstance | string): string {
  return typeof node === "string" ? node : node.props["aria-hidden"] ? "" : node.children.map((child) => text(child)).join("");
}

function card(root: ReactTestInstance, name: string, label: string): ReactTestInstance {
  const identity = root.findByProps({ "aria-label": label });
  let node: ReactTestInstance | null = identity;
  while (node && node.type !== "article") node = node.parent;
  assert.ok(node, `no card for ${name}`);
  return node;
}

function connection(root: ReactTestInstance, name: string, label: string) {
  const article = card(root, name, label);
  const node = article.findAll((child) => typeof child.props.className === "string"
    && /^mcp-connection is-/.test(child.props.className))[0];
  assert.ok(node, `no connection status for ${name}`);
  return { tone: String(node.props.className).replace("mcp-connection is-", ""), status: text(node) };
}

const LANGUAGES = [
  { language: "zh-CN", authorizing: "正在等待授权", unauthorized: "未授权", expired: "授权已过期", ready: "已连接" },
  { language: "en", authorizing: "Waiting for authorization", unauthorized: "Not authorized", expired: "Authorization expired", ready: "Connected" },
] as const;

test("MCP catalog card shows pending authorization as waiting with a neutral tone in both languages", async () => {
  try {
    for (const expected of LANGUAGES) {
      setLanguage(expected.language);
      const t = TEXT.settings.system.mcp;
      const renderer = await mount();
      try {
        const authorizing = connection(renderer.root, "Authorizing", t.openDetails("Authorizing"));
        assert.equal(authorizing.status, expected.authorizing);
        assert.equal(authorizing.status, t.authorizing);
        assert.notEqual(authorizing.status, expected.unauthorized);
        assert.notEqual(authorizing.status, t.unauthorized);
        assert.equal(authorizing.tone, "off", "pending authorization is a neutral waiting state, not a warning");

        const expired = connection(renderer.root, "Expired", t.openDetails("Expired"));
        assert.equal(expired.status, expected.expired);
        assert.equal(expired.status, t.authorizationExpired);
        assert.equal(expired.tone, "warn");

        const required = connection(renderer.root, "Required", t.openDetails("Required"));
        assert.equal(required.status, expected.unauthorized);
        assert.equal(required.status, t.unauthorized);
        assert.equal(required.tone, "warn");

        const authorized = connection(renderer.root, "Authorized", t.openDetails("Authorized"));
        assert.equal(authorized.status, expected.ready);
        assert.equal(authorized.status, t.statusReady);
        assert.equal(authorized.tone, "ok");

        const plain = connection(renderer.root, "Plain", t.openDetails("Plain"));
        assert.equal(plain.status, expected.ready);
        assert.equal(plain.tone, "ok");
      } finally {
        await act(async () => renderer.unmount());
      }
    }
  } finally {
    setLanguage("zh-CN");
  }
});
