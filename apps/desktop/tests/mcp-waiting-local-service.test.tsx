// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0 (the "License");
import { test } from "node:test";
import assert from "node:assert/strict";
import React from "react";
import { act, create, type ReactTestRenderer } from "react-test-renderer";

import type { ApiClient } from "../src/api/client.js";
import { McpServers } from "../src/views/settings/system/McpServers.js";
import { TEXT } from "../src/text.js";

// The settings form registers an Escape listener on the document; this renderer
// has none of its own.
const listeners = new Map<string, Set<() => void>>();
Object.assign(globalThis, {
  document: {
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

const t = TEXT.settings.system.mcp;

/** The built-in llm-wiki source as `/api/mcp/sources` reports it. */
function llmWiki(status: string) {
  const tools = Object.fromEntries(["get_page", "get_pages", "search"].map((id) => [id, { id }]));
  return {
    manifest: {
      description: "Search and read an LLM Wiki knowledge base in any domain through its HTTP API.",
      displayName: "LLM Wiki",
      id: "llm-wiki",
      tools,
      transport: { mcpServerId: "llm-wiki", type: "mcp" },
    },
    status: {
      availableTools: status === "ready" ? Object.keys(tools) : [],
      lastCheckedAt: "2026-01-01T00:00:00Z",
      missingTools: status === "ready" ? [] : Object.keys(tools),
      sourceId: "llm-wiki",
      status,
    },
  };
}

async function flush(times = 20): Promise<void> {
  for (let index = 0; index < times; index += 1) await Promise.resolve();
}

async function mount(sources: () => unknown[]): Promise<ReactTestRenderer> {
  const client = {
    request: async (path: string) => {
      if (path === "/api/mcp/servers") return [];
      if (path === "/api/mcp/sources") return sources();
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

function toggle(renderer: ReactTestRenderer) {
  return renderer.root.findAll((node) => node.type === "button" && node.props.role === "switch"
    && node.props["aria-label"] === `LLM Wiki · ${t.useByDefault}`)[0]!;
}

test("a built-in source waiting for its local service says so plainly and keeps its switch off", async () => {
  const renderer = await mount(() => [llmWiki("waiting")]);
  try {
    const markup = JSON.stringify(renderer.toJSON());
    assert.ok(markup.includes(t.statusWaiting), "the card names the state as waiting for the local service");
    assert.ok(!markup.includes(t.statusMisconfigured), "an unstarted local service is not a configuration error");
    assert.equal(toggle(renderer).props.disabled, true, "the source cannot be selected before its service answers");

    await act(async () => renderer.root.findByProps({ "aria-label": t.openDetails("LLM Wiki") }).props.onClick());
    const details = JSON.stringify(renderer.toJSON());
    assert.ok(details.includes(t.waitingLocalService), "the details say which local service to start");
  } finally { await act(async () => renderer.unmount()); }
});

test("a built-in source whose local service answers is connected and selectable", async () => {
  const renderer = await mount(() => [llmWiki("ready")]);
  try {
    const markup = JSON.stringify(renderer.toJSON());
    assert.ok(markup.includes(t.statusReady));
    assert.ok(!markup.includes(t.statusWaiting));
    assert.notEqual(toggle(renderer).props.disabled, true);
  } finally { await act(async () => renderer.unmount()); }
});

test("a waiting source is polled until its local service answers, then shows connected", async (context) => {
  context.mock.timers.enable({ apis: ["setInterval"] });
  let current = [llmWiki("waiting")];
  const renderer = await mount(() => current);
  try {
    assert.ok(JSON.stringify(renderer.toJSON()).includes(t.statusWaiting));
    current = [llmWiki("ready")];
    await act(async () => { context.mock.timers.tick(5_000); await flush(); });
    const markup = JSON.stringify(renderer.toJSON());
    assert.ok(markup.includes(t.statusReady), "the next poll shows the source connected");
    assert.ok(!markup.includes(t.statusWaiting));
    assert.notEqual(toggle(renderer).props.disabled, true);
  } finally { await act(async () => renderer.unmount()); }
});
