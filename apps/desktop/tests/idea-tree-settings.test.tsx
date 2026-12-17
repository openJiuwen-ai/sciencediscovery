// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0 (the "License");
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import React from "react";
import { act, create, type ReactTestRenderer } from "react-test-renderer";

import { ApiRequestError, type ApiClient } from "../src/api/client.js";
import { EN } from "../src/text/en.js";
import { ZH } from "../src/text/zh.js";
import { TEXT } from "../src/text.js";
import { ListSelect } from "../src/views/settings/ListSelect.js";
import { IdeaTreeSettings } from "../src/views/settings/IdeaTreeSettings.js";

const SETTINGS = {
  templateId: "scientific-hypothesis-general/v1",
  explorationIntensity: "standard",
  maxTokens: null,
  maxDepth: 5,
  maxNodes: 100,
  scoreDirection: "maximize",
  designSystemPrompt: "",
};

function client(options: { failRead?: boolean } = {}) {
  const calls: Array<{ path: string; method: string; body?: unknown }> = [];
  const stub = {
    calls,
    request: async (path: string, init?: { method?: string; body?: string }) => {
      calls.push({ path, method: init?.method ?? "GET", body: init?.body ? JSON.parse(init.body) : undefined });
      if (options.failRead) throw new ApiRequestError("Evolve is not initialized or unavailable", 503);
      if ((init?.method ?? "GET") === "PUT") return { ...SETTINGS, ...(JSON.parse(init!.body!) as object) };
      return SETTINGS;
    },
  };
  return stub as unknown as ApiClient & { calls: typeof calls };
}

async function flush(times = 8): Promise<void> {
  for (let tick = 0; tick < times; tick += 1) await Promise.resolve();
}

test("the pane renders only the settings the API accepts", async () => {
  const api = client();
  let view!: ReactTestRenderer;
  await act(async () => { view = create(React.createElement(IdeaTreeSettings, { client: api })); });
  await act(async () => { await flush(); });
  const text = JSON.stringify(view.toJSON());
  assert.match(text, /研究模板/);
  assert.match(text, /探索强度/);
  assert.match(text, /评分方向/);
  assert.match(text, /最大深度/);
  assert.match(text, /最大节点数/);
  // The retired engine fields must not come back through this pane.
  assert.doesNotMatch(text, /最多轮次/);
  assert.doesNotMatch(text, /每轮候选数/);
  assert.doesNotMatch(text, /评估提示词/);
  // Every stage follows the research model's thinking level, so the pane's
  // per-stage effort rows stay out; the values are no longer configurable.
  assert.doesNotMatch(text, /各阶段思考强度/);
  assert.doesNotMatch(text, /跟随模型/);
  // The save row sits at the right edge of the page, like the other settings
  // pages' actions: `is-end` is the shared modifier that does it.
  const actions = view.root.findAll((node) => node.type === "div" && String(node.props.className ?? "").includes("settings-actions"));
  assert.equal(actions.length, 1, "one action row");
  assert.equal(actions[0]!.props.className, "settings-actions is-end");
  view.unmount();
});

test("saving sends the live field set", async () => {
  const api = client();
  let view!: ReactTestRenderer;
  await act(async () => { view = create(React.createElement(IdeaTreeSettings, { client: api })); });
  await act(async () => { await flush(); });
  await act(async () => { typeNumber(view, "最大深度", "7"); });
  const save = view.root.findAll((node) => node.type === "button" && childrenText(node.props.children).includes("保存"))[0]!;
  await act(async () => { save.props.onClick(); });
  await act(async () => { await flush(); });
  const put = api.calls.find((call) => call.method === "PUT");
  assert.ok(put, "the pane PUTs the settings");
  assert.equal(put!.path, "/api/settings/idea-tree");
  assert.equal((put!.body as { maxDepth: number }).maxDepth, 7);
  assert.equal((put!.body as { templateId: string }).templateId, "scientific-hypothesis-general/v1");
  assert.equal("rounds" in (put!.body as object), false, "retired fields are not sent");
  assert.equal("roleThinkingEfforts" in (put!.body as object), false, "stages follow the model, so no effort map is sent");
  view.unmount();
});

test("a 503 is shown as a prerequisite, not as an empty form", async () => {
  const api = client({ failRead: true });
  let view!: ReactTestRenderer;
  await act(async () => { view = create(React.createElement(IdeaTreeSettings, { client: api })); });
  await act(async () => { await flush(); });
  const text = JSON.stringify(view.toJSON());
  assert.match(text, /尚未就绪/);
  view.unmount();
});

/** The text a node draws, walked through arrays and elements.
 *
 *  `JSON.stringify(node.props.children)` used to be enough, but an icon-free
 *  button is no longer the only kind: the app-drawn select's trigger carries
 *  elements, and serialising a React element walks its owner back-references. */
function childrenText(value: unknown): string {
  if (typeof value === "string" || typeof value === "number") return String(value);
  if (Array.isArray(value)) return value.map(childrenText).join("");
  if (value !== null && typeof value === "object" && "props" in value) {
    return childrenText((value as { props?: { children?: unknown } }).props?.children);
  }
  return "";
}

function inputByLabel(view: ReactTestRenderer, label: string) {
  return view.root.findAll((node) => node.type === "input" && node.props["aria-label"] === label)[0]!;
}

function textareaByLabel(view: ReactTestRenderer, label: string) {
  return view.root.findAll((node) => node.type === "textarea" && node.props["aria-label"] === label)[0]!;
}

function saveButton(view: ReactTestRenderer) {
  // The page-level Save lives in the bottom action row. A custom prompt editor
  // draws its own Save button earlier in the DOM, so look inside the actions row
  // rather than taking the first button that says 保存.
  const actions = view.root.findAll((node) => node.type === "div" && String(node.props.className ?? "").includes("settings-actions"))[0]!;
  return actions.findAllByType("button")[0]!;
}

function promptMode(view: ReactTestRenderer, label: string) {
  return view.root.findAllByType(ListSelect).find((node) => String(node.props.label).includes(label))!;
}

function promptSaveButtons(view: ReactTestRenderer) {
  return view.root.findAll((node) => node.type === "button" && String(node.props.className ?? "").includes("idea-prompt-save-btn"));
}

function promptCounter(view: ReactTestRenderer) {
  return view.root.findAll((node) => node.type === "span" && String(node.props.className ?? "").includes("idea-prompt-counter"))[0]!;
}

function stubClient(initial: Record<string, unknown>) {
  let server = { ...initial };
  const calls: Array<{ path: string; method: string; body?: unknown }> = [];
  const stub = {
    calls,
    request: async (path: string, init?: { method?: string; body?: string }) => {
      const method = init?.method ?? "GET";
      const body = init?.body ? JSON.parse(init.body) as Record<string, unknown> : undefined;
      calls.push({ path, method, body });
      if (method === "PUT") {
        server = { ...server, ...body };
        return server;
      }
      return server;
    },
  };
  return { api: stub as unknown as ApiClient & { calls: typeof calls }, calls };
}

/** Fire the event the browser sends for this field. The fallback to `onChange`
 *  keeps these regressions meaningful on the pre-fix component, which had no
 *  `onInput`; the assertions then describe the old behaviour instead of failing
 *  on a missing prop. */
function typeNumber(view: ReactTestRenderer, label: string, value: string, badInput = false) {
  const input = inputByLabel(view, label);
  const handler = input.props.onInput ?? input.props.onChange;
  const field = { value, validity: { badInput } };
  handler({ currentTarget: field, target: field });
}

function numberAlerts(view: ReactTestRenderer) {
  return view.root.findAll((node) => node.type === "small" && node.props.role === "alert" && String(node.props.className ?? "").includes("row-note is-error"));
}

async function openPane(api: ApiClient & { calls: unknown[] }) {
  let view!: ReactTestRenderer;
  await act(async () => { view = create(React.createElement(IdeaTreeSettings, { client: api })); });
  await act(async () => { await flush(); });
  return view;
}

test("an invalid token limit is refused instead of silently becoming 'no cap'", async () => {
  for (const typed of ["-5", "1e999", "0", "1.5"]) {
    const api = client();
    const view = await openPane(api);
    await act(async () => { typeNumber(view, "token 上限", typed); });
    assert.equal(inputByLabel(view, "token 上限").props.value, typed, `${typed} stays visible in the box`);
    assert.equal(inputByLabel(view, "token 上限").props["aria-invalid"], true, `${typed} is marked invalid on the input`);
    assert.equal(numberAlerts(view).length, 1, `${typed} shows one visible error`);
    assert.equal(numberAlerts(view)[0]!.props.children, "请输入不小于 1 的整数；留空表示不额外限制。");
    assert.equal(saveButton(view).props.disabled, true, `${typed} blocks Save`);
    // React-test-renderer still calls onClick with the disabled prop, so this also
    // proves the guard in save() refuses, not just the button appearance.
    await act(async () => { saveButton(view).props.onClick(); });
    await act(async () => { await flush(); });
    assert.equal(api.calls.filter((call) => call.method === "PUT").length, 0, `${typed} must not leave as a PUT`);
    view.unmount();
  }
});

test("maxDepth and maxNodes refuse values outside the store's ranges", async () => {
  // The notes name the range each field enforces: depth 1..20, nodes 2..10000.
  const cases = [
    ["最大深度", "0", "请输入 1 到 20 的整数。"],
    ["最大深度", "21", "请输入 1 到 20 的整数。"],
    ["最大深度", "-2", "请输入 1 到 20 的整数。"],
    ["最大深度", "2.5", "请输入 1 到 20 的整数。"],
    ["最大深度", "", "请输入 1 到 20 的整数。"],
    ["最大节点数", "0", "请输入 2 到 10000 的整数。"],
    ["最大节点数", "1", "请输入 2 到 10000 的整数。"],
    ["最大节点数", "10001", "请输入 2 到 10000 的整数。"],
    ["最大节点数", "2.5", "请输入 2 到 10000 的整数。"],
    ["最大节点数", "", "请输入 2 到 10000 的整数。"],
  ] as const;
  for (const [label, typed, note] of cases) {
    const api = client();
    const view = await openPane(api);
    await act(async () => { typeNumber(view, label, typed); });
    assert.equal(inputByLabel(view, label).props["aria-invalid"], true, `${label}=${typed} is marked invalid`);
    assert.equal(numberAlerts(view).length, 1, `${label}=${typed} shows one visible error`);
    assert.equal(numberAlerts(view)[0]!.props.role, "alert");
    assert.equal(numberAlerts(view)[0]!.props.children, note);
    // The note is the input's description, so assistive tech names the field.
    assert.equal(inputByLabel(view, label).props["aria-describedby"], numberAlerts(view)[0]!.props.id);
    assert.equal(saveButton(view).props.disabled, true, `${label}=${typed} blocks Save`);
    await act(async () => { saveButton(view).props.onClick(); });
    await act(async () => { await flush(); });
    assert.equal(api.calls.filter((call) => call.method === "PUT").length, 0, `${label}=${typed} must not be saved`);
    view.unmount();
  }
});

test("the inputs declare the store's bounds", async () => {
  const view = await openPane(client());
  const depth = inputByLabel(view, "最大深度");
  const nodes = inputByLabel(view, "最大节点数");
  const tokens = inputByLabel(view, "token 上限");
  assert.equal(depth.props.min, 1);
  assert.equal(depth.props.max, 20);
  assert.equal(nodes.props.min, 2);
  assert.equal(nodes.props.max, 10000);
  assert.equal(tokens.props.min, 1);
  view.unmount();
});

test("the boundary values at both ends of each range still save", async () => {
  const low = client();
  const lowView = await openPane(low);
  await act(async () => { typeNumber(lowView, "最大深度", "1"); });
  await act(async () => { typeNumber(lowView, "最大节点数", "2"); });
  await act(async () => { typeNumber(lowView, "token 上限", "1"); });
  await act(async () => { saveButton(lowView).props.onClick(); });
  await act(async () => { await flush(); });
  const lowPut = low.calls.filter((call) => call.method === "PUT")[0]!;
  assert.deepEqual(
    { maxDepth: (lowPut.body as { maxDepth: number }).maxDepth, maxNodes: (lowPut.body as { maxNodes: number }).maxNodes, maxTokens: (lowPut.body as { maxTokens: number }).maxTokens },
    { maxDepth: 1, maxNodes: 2, maxTokens: 1 },
  );
  lowView.unmount();

  const high = client();
  const highView = await openPane(high);
  await act(async () => { typeNumber(highView, "最大深度", "20"); });
  await act(async () => { typeNumber(highView, "最大节点数", "10000"); });
  await act(async () => { typeNumber(highView, "token 上限", String(Number.MAX_SAFE_INTEGER)); });
  await act(async () => { saveButton(highView).props.onClick(); });
  await act(async () => { await flush(); });
  const highPut = high.calls.filter((call) => call.method === "PUT")[0]!;
  assert.deepEqual(
    { maxDepth: (highPut.body as { maxDepth: number }).maxDepth, maxNodes: (highPut.body as { maxNodes: number }).maxNodes, maxTokens: (highPut.body as { maxTokens: number }).maxTokens },
    { maxDepth: 20, maxNodes: 10000, maxTokens: Number.MAX_SAFE_INTEGER },
  );
  highView.unmount();
});

test("a reload that lands after an edit does not overwrite the refused text", async () => {
  const calls: Array<{ method: string; body?: unknown }> = [];
  let gets = 0;
  let releaseReload!: () => void;
  const gate = new Promise<void>((resolve) => { releaseReload = resolve; });
  const stub = {
    request: async (path: string, init?: { method?: string; body?: string }) => {
      const method = init?.method ?? "GET";
      calls.push({ method, body: init?.body ? JSON.parse(init.body) : undefined });
      if (method === "PUT") return { ...SETTINGS, ...(JSON.parse(init!.body!) as object) };
      gets += 1;
      if (gets === 1) return SETTINGS;
      await gate;
      return { ...SETTINGS, maxDepth: 3 };
    },
  };
  let view!: ReactTestRenderer;
  await act(async () => { view = create(React.createElement(IdeaTreeSettings, { client: stub as unknown as ApiClient })); });
  await act(async () => { await flush(); });
  await act(async () => { typeNumber(view, "最大深度", "7"); });
  await act(async () => { saveButton(view).props.onClick(); });
  await act(async () => { await flush(); });
  // save() reloads; while that GET is pending the user edits the same field.
  await act(async () => { typeNumber(view, "最大深度", "-5"); });
  await act(async () => { releaseReload(); await flush(); });
  assert.equal(inputByLabel(view, "最大深度").props.value, "-5", "typed text survives the late reload");
  assert.equal(inputByLabel(view, "最大深度").props["aria-invalid"], true, "the refused field is not healed");
  assert.equal(numberAlerts(view).length, 1);
  view.unmount();
});

test("a valid edit typed while the post-save reload is in flight is what Save sends next", async () => {
  const calls: Array<{ method: string; body?: unknown }> = [];
  let server: Record<string, unknown> = { ...SETTINGS };
  let gets = 0;
  let releaseReload!: () => void;
  const gate = new Promise<void>((resolve) => { releaseReload = resolve; });
  const stub = {
    request: async (path: string, init?: { method?: string; body?: string }) => {
      const method = init?.method ?? "GET";
      calls.push({ method, body: init?.body ? JSON.parse(init.body) : undefined });
      if (method === "PUT") { server = { ...server, ...(JSON.parse(init!.body!) as object) }; return server; }
      gets += 1;
      if (gets === 2) await gate;
      return server;
    },
  };
  let view!: ReactTestRenderer;
  await act(async () => { view = create(React.createElement(IdeaTreeSettings, { client: stub as unknown as ApiClient })); });
  await act(async () => { await flush(); });
  await act(async () => { typeNumber(view, "最大深度", "7"); });
  await act(async () => { saveButton(view).props.onClick(); });
  await act(async () => { await flush(); });
  // The reload is in flight; type a valid 9. The old effect put the server's 7
  // back into the draft, so the next Save would have sent 7 while the box showed 9.
  await act(async () => { typeNumber(view, "最大深度", "9"); });
  await act(async () => { releaseReload(); await flush(); });
  assert.equal(inputByLabel(view, "最大深度").props.value, "9", "typed 9 survives the late reload");
  assert.equal(inputByLabel(view, "最大深度").props["aria-invalid"], false);
  await act(async () => { saveButton(view).props.onClick(); });
  await act(async () => { await flush(); });
  const puts = calls.filter((call) => call.method === "PUT");
  assert.equal(puts.length, 2);
  assert.equal((puts[1]!.body as { maxDepth: number }).maxDepth, 9, "the next Save sends what the box shows");
  assert.equal(inputByLabel(view, "最大深度").props.value, "9");
  view.unmount();
});

test("a prompt edit typed while the post-save reload is in flight survives", async () => {
  const calls: Array<{ method: string; body?: unknown }> = [];
  let server: Record<string, unknown> = { ...SETTINGS };
  let gets = 0;
  let releaseReload!: () => void;
  const gate = new Promise<void>((resolve) => { releaseReload = resolve; });
  const stub = {
    request: async (path: string, init?: { method?: string; body?: string }) => {
      const method = init?.method ?? "GET";
      calls.push({ method, body: init?.body ? JSON.parse(init.body) : undefined });
      if (method === "PUT") { server = { ...server, ...(JSON.parse(init!.body!) as object) }; return server; }
      gets += 1;
      if (gets === 2) await gate;
      return server;
    },
  };
  let view!: ReactTestRenderer;
  await act(async () => { view = create(React.createElement(IdeaTreeSettings, { client: stub as unknown as ApiClient })); });
  await act(async () => { await flush(); });
  await act(async () => { typeNumber(view, "最大深度", "7"); });
  await act(async () => { saveButton(view).props.onClick(); });
  await act(async () => { await flush(); });
  // Switch the design stage prompt from 默认 to 自定义, then type while reload is in flight.
  const designMode = view.root.findAllByType(ListSelect).find((node) => String(node.props.label).includes("设计阶段"))!;
  await act(async () => { designMode.props.onChange("custom"); });
  await act(async () => { textareaByLabel(view, "设计阶段").props.onChange({ target: { value: "keep this prompt" } }); });
  await act(async () => { releaseReload(); await flush(); });
  assert.equal(textareaByLabel(view, "设计阶段").props.value, "keep this prompt");
  await act(async () => { saveButton(view).props.onClick(); });
  await act(async () => { await flush(); });
  const puts = calls.filter((call) => call.method === "PUT");
  assert.equal(puts.length, 2);
  assert.equal((puts[1]!.body as { designSystemPrompt: string }).designSystemPrompt, "keep this prompt");
  assert.equal(textareaByLabel(view, "设计阶段").props.value, "keep this prompt");
  view.unmount();
});

test("an edit typed while the PUT is in flight is not replaced by its response", async () => {
  const calls: Array<{ method: string; body?: unknown }> = [];
  let server: Record<string, unknown> = { ...SETTINGS };
  let releasePut!: () => void;
  const gate = new Promise<void>((resolve) => { releasePut = resolve; });
  const stub = {
    request: async (path: string, init?: { method?: string; body?: string }) => {
      const method = init?.method ?? "GET";
      calls.push({ method, body: init?.body ? JSON.parse(init.body) : undefined });
      if (method === "PUT") {
        await gate;
        server = { ...server, ...(JSON.parse(init!.body!) as object) };
        return server;
      }
      return server;
    },
  };
  let view!: ReactTestRenderer;
  await act(async () => { view = create(React.createElement(IdeaTreeSettings, { client: stub as unknown as ApiClient })); });
  await act(async () => { await flush(); });
  await act(async () => { typeNumber(view, "最大深度", "7"); });
  await act(async () => { saveButton(view).props.onClick(); });
  await act(async () => { await flush(); });
  assert.equal(saveButton(view).props.disabled, true, "the PUT is in flight");
  await act(async () => { typeNumber(view, "最大深度", "9"); });
  await act(async () => { releasePut(); await flush(); });
  assert.equal(inputByLabel(view, "最大深度").props.value, "9", "typed 9 is not replaced by the response's 7");
  const saved = view.root.findAll((node) => node.type === "small" && node.props.role === "status");
  assert.equal(saved.length, 0, "the pane does not claim the typed 9 was saved");
  await act(async () => { saveButton(view).props.onClick(); });
  await act(async () => { await flush(); });
  const puts = calls.filter((call) => call.method === "PUT");
  assert.equal(puts.length, 2);
  assert.equal((puts[1]!.body as { maxDepth: number }).maxDepth, 9);
  assert.equal(inputByLabel(view, "最大深度").props.value, "9");
  view.unmount();
});

test("an empty token limit still means the API's null, and valid counts still save", async () => {
  const api = client();
  const view = await openPane(api);
  await act(async () => { typeNumber(view, "token 上限", "4096"); });
  await act(async () => { typeNumber(view, "token 上限", ""); });
  await act(async () => { typeNumber(view, "最大节点数", "200"); });
  assert.equal(inputByLabel(view, "token 上限").props["aria-invalid"], false);
  assert.equal(saveButton(view).props.disabled, false, "valid values keep Save enabled");
  await act(async () => { saveButton(view).props.onClick(); });
  await act(async () => { await flush(); });
  const puts = api.calls.filter((call) => call.method === "PUT");
  assert.equal(puts.length, 1, "one PUT for valid values");
  assert.equal((puts[0]!.body as { maxTokens: number | null }).maxTokens, null, "empty stays null");
  assert.equal((puts[0]!.body as { maxNodes: number }).maxNodes, 200);
  assert.equal((puts[0]!.body as { maxDepth: number }).maxDepth, 5);
  view.unmount();
});

test("correcting a refused value clears the error and saves the corrected number", async () => {
  const api = client();
  const view = await openPane(api);
  await act(async () => { typeNumber(view, "token 上限", "-5"); });
  assert.equal(numberAlerts(view).length, 1);
  await act(async () => { typeNumber(view, "token 上限", "4096"); });
  assert.equal(inputByLabel(view, "token 上限").props["aria-invalid"], false);
  assert.equal(numberAlerts(view).length, 0, "the error disappears once the value is valid");
  assert.equal(saveButton(view).props.disabled, false);
  await act(async () => { saveButton(view).props.onClick(); });
  await act(async () => { await flush(); });
  const puts = api.calls.filter((call) => call.method === "PUT");
  assert.equal(puts.length, 1);
  assert.equal((puts[0]!.body as { maxTokens: number }).maxTokens, 4096);
  view.unmount();
});

test("a number input's badInput state is refused instead of read as an empty box", async () => {
  // Chromium reports "1e999" in <input type="number"> as value="" with
  // validity.badInput=true; treating that as empty is what saved maxTokens: null.
  for (const label of ["最大深度", "最大节点数"]) {
    const api = client();
    const view = await openPane(api);
    await act(async () => { typeNumber(view, label, "", true); });
    assert.equal(inputByLabel(view, label).props["aria-invalid"], true, `${label}: badInput is invalid`);
    assert.equal(numberAlerts(view).length, 1, `${label}: one alert`);
    assert.equal(saveButton(view).props.disabled, true, `${label}: badInput blocks Save`);
    await act(async () => { saveButton(view).props.onClick(); });
    await act(async () => { await flush(); });
    assert.equal(api.calls.filter((call) => call.method === "PUT").length, 0, `${label}: no PUT`);
    view.unmount();
  }

  const api = client();
  const view = await openPane(api);
  await act(async () => { typeNumber(view, "token 上限", "", true); });
  assert.equal(inputByLabel(view, "token 上限").props["aria-invalid"], true, "tokens: badInput is invalid");
  assert.equal(numberAlerts(view).length, 1, "tokens: one alert");
  assert.equal(numberAlerts(view)[0]!.props.children, "请输入不小于 1 的整数；留空表示不额外限制。");
  assert.equal(saveButton(view).props.disabled, true, "tokens: badInput blocks Save");
  await act(async () => { saveButton(view).props.onClick(); });
  await act(async () => { await flush(); });
  assert.equal(api.calls.filter((call) => call.method === "PUT").length, 0, "badInput must not become maxTokens: null");

  // The field recovers as soon as the text is a real number again.
  await act(async () => { typeNumber(view, "token 上限", "12"); });
  assert.equal(inputByLabel(view, "token 上限").props["aria-invalid"], false);
  assert.equal(numberAlerts(view).length, 0);
  await act(async () => { saveButton(view).props.onClick(); });
  await act(async () => { await flush(); });
  const puts = api.calls.filter((call) => call.method === "PUT");
  assert.equal(puts.length, 1);
  assert.equal((puts[0]!.body as { maxTokens: number }).maxTokens, 12);
  view.unmount();
});

test("the scope and stage prompt mode fields draw the app's own list, and picking one still saves it", async () => {
  const api = client();
  const view = await openPane(api);
  const selects = view.root.findAllByType(ListSelect);
  assert.equal(selects.length, 6, "3 scope fields + 3 stage prompt mode selectors are app-drawn selects");
  assert.equal(view.root.findAllByType("select").length, 0, "no native select is left in the pane");
  assert.deepEqual(selects.map((node) => node.props.caption), [false, false, false, false, false, false]);
  assert.deepEqual(selects.slice(0, 3).map((node) => node.props.value),
    ["scientific-hypothesis-general/v1", "maximize", "standard"]);
  assert.deepEqual(selects.slice(3).map((node) => node.props.value),
    ["default", "default", "default"]);

  // Picking from the app's own list travels the same path as the old control.
  const intensity = selects.find((node) => node.props.value === "standard")!;
  await act(async () => { intensity.props.onChange("deep"); });
  await act(async () => { saveButton(view).props.onClick(); });
  await act(async () => { await flush(); });
  const put = api.calls.find((call) => call.method === "PUT");
  assert.ok(put, "the pane PUTs the settings");
  assert.equal((put!.body as { explorationIntensity: string }).explorationIntensity, "deep");
  view.unmount();
});

test("the bare list keeps the English labels inside its 200px box", () => {
  // A grid column sized by min-content let "General scientific hypothesis" widen
  // the trigger past the card's right edge; the bare box must give the value a
  // column it can shrink in, or the English pane's three fields stop sharing an
  // edge with the two short ones.
  const css = readFileSync(new URL("../src/styles/design.css", import.meta.url), "utf8")
    .replace(/\/\*[\s\S]*?\*\//g, "");
  const bodies: string[] = [];
  for (const match of css.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    const selectors = match[1].split(",").map((part) => part.trim());
    if (selectors.includes(".list-select.is-bare") || selectors.includes(".list-select-value")) bodies.push(match[2]);
  }
  const block = bodies.join("\n");
  assert.match(block, /grid-template-columns:\s*minmax\(0,\s*1fr\)/u, "the bare box's column can shrink");
  assert.match(block, /min-width:\s*0/u, "and the value inside it can shrink with it");
});

test("the unavailable copy does not ask the user to start the shell-managed Evolve sidecar", () => {
  const copies = [
    EN.ideaTree.unavailable,
    EN.ideaTree.create.unavailable,
    EN.settings.system.ideaTree.unavailable,
    ZH.ideaTree.unavailable,
    ZH.ideaTree.create.unavailable,
    ZH.settings.system.ideaTree.unavailable,
  ];
  for (const copy of copies) {
    assert.doesNotMatch(copy, /start the Evolve|Evolve service|启动 Evolve|Evolve 服务/iu);
    assert.match(copy, /not ready yet|尚未就绪/u);
  }
});

test("switching a stage prompt to Default clears only that prompt and keeps other drafts", async () => {
  const { api, calls } = stubClient({
    ...SETTINGS,
    designSystemPrompt: "saved design",
    aggregatorSystemPrompt: "saved agg",
  });
  const view = await openPane(api);
  assert.equal(promptMode(view, "设计阶段").props.value, "custom");
  assert.equal(textareaByLabel(view, "汇总阶段").props.value, "saved agg");
  await act(async () => { typeNumber(view, "最大深度", "7"); });
  await act(async () => { textareaByLabel(view, "汇总阶段").props.onChange({ target: { value: "edited agg" } }); });

  await act(async () => { promptMode(view, "设计阶段").props.onChange("default"); });
  await act(async () => { await flush(); });

  const puts = calls.filter((call) => call.method === "PUT");
  assert.equal(puts.length, 1, "defaulting one prompt is a single clear request");
  assert.deepEqual(puts[0]!.body, { designSystemPrompt: "" }, "only the cleared prompt is in the body");
  assert.equal(promptMode(view, "设计阶段").props.value, "default");
  assert.equal(textareaByLabel(view, "设计阶段"), undefined, "the cleared editor disappears");
  assert.equal(textareaByLabel(view, "汇总阶段").props.value, "edited agg", "another prompt draft is kept");
  assert.equal(inputByLabel(view, "最大深度").props.value, "7", "an unsaved scope edit is kept");
  assert.equal(calls.filter((call) => call.method === "GET").length, 1, "clearing does not reload the page");
  assert.equal(
    view.root.findAll((node) => node.type === "small" && node.props.role === "status").length,
    0,
    "unsaved scope and prompt drafts mean the page must not report Saved",
  );
  view.unmount();
});

test("clearing a prompt with no other drafts reports the page as saved", async () => {
  const { api } = stubClient({
    ...SETTINGS,
    designSystemPrompt: "saved design",
  });
  const view = await openPane(api);
  await act(async () => { promptMode(view, "设计阶段").props.onChange("default"); });
  await act(async () => { await flush(); });

  assert.equal(promptMode(view, "设计阶段").props.value, "default");
  const saved = view.root.findAll((node) => node.type === "small" && node.props.role === "status");
  assert.equal(saved.length, 1, "with every draft saved the footer reports Saved");
  view.unmount();
});

test("a prompt can be cleared with Default while a scope number is invalid", async () => {
  const { api, calls } = stubClient({
    ...SETTINGS,
    designSystemPrompt: "saved design",
  });
  const view = await openPane(api);
  await act(async () => { typeNumber(view, "最大深度", "0"); });
  assert.equal(inputByLabel(view, "最大深度").props["aria-invalid"], true);
  assert.equal(promptMode(view, "设计阶段").props.disabled, false, "the mode select stays enabled");

  await act(async () => { promptMode(view, "设计阶段").props.onChange("default"); });
  await act(async () => { await flush(); });

  const puts = calls.filter((call) => call.method === "PUT");
  assert.equal(puts.length, 1, "Default still sends the clear");
  assert.deepEqual(puts[0]!.body, { designSystemPrompt: "" }, "the clear does not depend on scope numbers");
  assert.equal(promptMode(view, "设计阶段").props.value, "default");
  assert.equal(textareaByLabel(view, "设计阶段"), undefined);
  assert.equal(inputByLabel(view, "最大深度").props.value, "0", "the invalid number is left for the user to fix");
  assert.equal(saveButton(view).props.disabled, true);
  assert.equal(
    view.root.findAll((node) => node.type === "small" && node.props.role === "status").length,
    0,
    "an invalid scope field means the page is not wholly saved",
  );
  view.unmount();
});

test("a failed prompt clear stays in Custom mode with the saved text, and can be retried", async () => {
  let server: Record<string, unknown> = { ...SETTINGS, designSystemPrompt: "saved design" };
  let failNext = true;
  const calls: Array<{ method: string; body?: unknown }> = [];
  const stub = {
    request: async (_path: string, init?: { method?: string; body?: string }) => {
      const method = init?.method ?? "GET";
      const body = init?.body ? JSON.parse(init.body) as Record<string, unknown> : undefined;
      calls.push({ method, body });
      if (method === "PUT") {
        if (failNext) {
          failNext = false;
          throw new ApiRequestError("too busy", 500);
        }
        server = { ...server, ...body };
        return server;
      }
      return server;
    },
  };
  const view = await openPane(stub as unknown as ApiClient & { calls: unknown[] });
  await act(async () => { promptMode(view, "设计阶段").props.onChange("default"); });
  await act(async () => { await flush(); });

  let puts = calls.filter((call) => call.method === "PUT");
  assert.equal(puts.length, 1);
  assert.deepEqual(puts[0]!.body, { designSystemPrompt: "" });
  assert.equal(promptMode(view, "设计阶段").props.value, "custom", "the failed clear does not pretend the prompt is gone");
  assert.equal(textareaByLabel(view, "设计阶段").props.value, "saved design", "the saved text stays visible");
  assert.match(JSON.stringify(view.toJSON()), /too busy/u, "the failure is shown");

  await act(async () => { promptMode(view, "设计阶段").props.onChange("default"); });
  await act(async () => { await flush(); });
  puts = calls.filter((call) => call.method === "PUT");
  assert.equal(puts.length, 2, "picking Default again retries the clear");
  assert.equal(promptMode(view, "设计阶段").props.value, "default");
  assert.equal(textareaByLabel(view, "设计阶段"), undefined);
  view.unmount();
});

test("an in-flight prompt clear disables the controls and sends one request", async () => {
  let server: Record<string, unknown> = {
    ...SETTINGS,
    designSystemPrompt: "saved design",
    aggregatorSystemPrompt: "saved agg",
  };
  const calls: Array<{ method: string; body?: unknown }> = [];
  let releasePut!: () => void;
  const gate = new Promise<void>((resolve) => { releasePut = resolve; });
  let hold = true;
  const stub = {
    calls,
    request: async (_path: string, init?: { method?: string; body?: string }) => {
      const method = init?.method ?? "GET";
      const body = init?.body ? JSON.parse(init.body) as Record<string, unknown> : undefined;
      calls.push({ method, body });
      if (method === "PUT") {
        if (hold) {
          hold = false;
          await gate;
        }
        server = { ...server, ...body };
        return server;
      }
      return server;
    },
  };
  const view = await openPane(stub as unknown as ApiClient & { calls: unknown[] });
  await act(async () => { promptMode(view, "设计阶段").props.onChange("default"); });
  await act(async () => { await flush(); });

  assert.equal(promptMode(view, "设计阶段").props.disabled, true, "the mode select is disabled while clearing");
  assert.equal(textareaByLabel(view, "设计阶段").props.disabled, true, "the textarea is disabled while clearing");
  assert.equal(textareaByLabel(view, "汇总阶段").props.disabled, false, "the other prompt's editor stays usable");
  assert.equal(saveButton(view).props.disabled, true, "page Save is disabled while the clear is in flight");
  // A second pick while the request is pending must not send another clear.
  await act(async () => { promptMode(view, "设计阶段").props.onChange("default"); });
  await act(async () => { await flush(); });
  assert.equal(calls.filter((call) => call.method === "PUT").length, 1);

  await act(async () => { releasePut(); await flush(); });
  assert.equal(promptMode(view, "设计阶段").props.value, "default");
  assert.equal(textareaByLabel(view, "设计阶段"), undefined);
  assert.equal(textareaByLabel(view, "汇总阶段").props.value, "saved agg");
  assert.equal(saveButton(view).props.disabled, false);
  assert.equal(calls.filter((call) => call.method === "PUT").length, 1);
  view.unmount();
});

test("switching a prompt to Custom during the post-save reload keeps its editor open", async () => {
  const calls: Array<{ method: string; body?: unknown }> = [];
  let server: Record<string, unknown> = { ...SETTINGS };
  let gets = 0;
  let releaseReload!: () => void;
  const gate = new Promise<void>((resolve) => { releaseReload = resolve; });
  const stub = {
    request: async (_path: string, init?: { method?: string; body?: string }) => {
      const method = init?.method ?? "GET";
      calls.push({ method, body: init?.body ? JSON.parse(init.body) : undefined });
      if (method === "PUT") {
        server = { ...server, ...(JSON.parse(init!.body!) as object) };
        return server;
      }
      gets += 1;
      if (gets === 2) await gate;
      return server;
    },
  };
  const view = await openPane(stub as unknown as ApiClient & { calls: unknown[] });
  await act(async () => { typeNumber(view, "最大深度", "7"); });
  await act(async () => { saveButton(view).props.onClick(); });
  await act(async () => { await flush(); });
  // The post-save GET is pending. Picking Custom is itself an edit and must
  // keep the editor open when that stale GET lands (F2).
  await act(async () => { promptMode(view, "设计阶段").props.onChange("custom"); });
  await act(async () => { releaseReload(); await flush(); });
  assert.equal(promptMode(view, "设计阶段").props.value, "custom", "the choice survives the late reload");
  assert.ok(textareaByLabel(view, "设计阶段"), "the editor stays open");
  assert.equal(textareaByLabel(view, "设计阶段").props.value, "");
  assert.equal(inputByLabel(view, "最大深度").props.value, "7");
  view.unmount();
});

test("a legacy over-limit prompt is flagged, blocks its own save, and can be shortened and saved", async () => {
  const legacy = "x".repeat(1001);
  const { api, calls } = stubClient({ ...SETTINGS, designSystemPrompt: legacy });
  const view = await openPane(api);
  const tooLong = TEXT.settings.system.ideaTree.promptTooLong;
  const textarea = () => textareaByLabel(view, "设计阶段");
  assert.equal(promptMode(view, "设计阶段").props.value, "custom");
  assert.equal(textarea().props.value, legacy, "the stored prompt is shown in full, not truncated");
  assert.equal(textarea().props.maxLength, 1000);
  assert.equal(textarea().props["aria-invalid"], true);
  assert.equal(childrenText(promptCounter(view).props.children), "1001/1000");
  assert.match(String(promptCounter(view).props.className), /is-error/u);
  assert.equal(numberAlerts(view).length, 1);
  assert.equal(numberAlerts(view)[0]!.props.children, tooLong);
  assert.equal(textarea().props["aria-describedby"], numberAlerts(view)[0]!.props.id);
  assert.equal(promptSaveButtons(view)[0]!.props.disabled, true, "the over-limit prompt cannot be saved as-is");
  // The page save stays available because buildBody omits the untouched legacy
  // prompt; the API keeps the stored value while other fields save.
  assert.equal(saveButton(view).props.disabled, false);

  await act(async () => { promptSaveButtons(view)[0]!.props.onClick(); });
  await act(async () => { await flush(); });
  assert.equal(calls.filter((call) => call.method === "PUT").length, 0, "the blocked prompt save sends nothing");

  const shortened = "y".repeat(1000);
  await act(async () => { textarea().props.onChange({ target: { value: shortened } }); });
  assert.equal(numberAlerts(view).length, 0, "the error clears once within the limit");
  assert.equal(childrenText(promptCounter(view).props.children), "1000/1000");
  assert.doesNotMatch(String(promptCounter(view).props.className), /is-error/u);
  assert.equal(textarea().props["aria-invalid"], false);
  assert.equal(promptSaveButtons(view)[0]!.props.disabled, false, "the shortened prompt can be saved");
  await act(async () => { promptSaveButtons(view)[0]!.props.onClick(); });
  await act(async () => { await flush(); });
  const puts = calls.filter((call) => call.method === "PUT");
  assert.equal(puts.length, 1);
  assert.equal((puts[0]!.body as { designSystemPrompt: string }).designSystemPrompt, shortened);
  assert.equal(promptMode(view, "设计阶段").props.value, "custom");
  assert.equal(textarea().props.value, shortened);
  view.unmount();
});

test("a page save while a legacy over-limit prompt is stored preserves it and saves other fields", async () => {
  const legacy = "x".repeat(1001);
  const { api, calls } = stubClient({ ...SETTINGS, designSystemPrompt: legacy });
  const view = await openPane(api);
  await act(async () => { typeNumber(view, "最大深度", "7"); });
  await act(async () => { saveButton(view).props.onClick(); });
  await act(async () => { await flush(); });
  let puts = calls.filter((call) => call.method === "PUT");
  assert.equal(puts.length, 1);
  assert.equal("designSystemPrompt" in (puts[0]!.body as object), false, "the over-limit legacy prompt is not resent");
  assert.equal((puts[0]!.body as { maxDepth: number }).maxDepth, 7);
  assert.equal(textareaByLabel(view, "设计阶段").props.value, legacy, "the stored prompt is still shown");
  assert.equal(numberAlerts(view).length, 1, "and still flagged until shortened or cleared");
  assert.equal(inputByLabel(view, "最大深度").props.value, "7");

  // The flagged prompt can still be cleared deliberately through Default.
  await act(async () => { promptMode(view, "设计阶段").props.onChange("default"); });
  await act(async () => { await flush(); });
  puts = calls.filter((call) => call.method === "PUT");
  assert.equal(puts.length, 2);
  assert.deepEqual(puts[1]!.body, { designSystemPrompt: "" });
  assert.equal(promptMode(view, "设计阶段").props.value, "default");
  assert.equal(textareaByLabel(view, "设计阶段"), undefined);
  assert.equal(numberAlerts(view).length, 0);
  view.unmount();
});

test("a short local prompt draft shows its count and clears without a request", async () => {
  const api = client();
  const view = await openPane(api);
  await act(async () => { promptMode(view, "设计阶段").props.onChange("custom"); });
  await act(async () => { textareaByLabel(view, "设计阶段").props.onChange({ target: { value: "abc" } }); });
  assert.equal(childrenText(promptCounter(view).props.children), "3/1000");
  assert.doesNotMatch(String(promptCounter(view).props.className), /is-error/u);
  assert.equal(textareaByLabel(view, "设计阶段").props.maxLength, 1000);
  assert.equal(numberAlerts(view).length, 0);

  await act(async () => { promptMode(view, "设计阶段").props.onChange("default"); });
  await act(async () => { await flush(); });
  assert.equal(api.calls.filter((call) => call.method === "PUT").length, 0, "clearing an unsaved local draft needs no request");
  assert.equal(promptMode(view, "设计阶段").props.value, "default");
  assert.equal(textareaByLabel(view, "设计阶段"), undefined);
  assert.equal(api.calls.filter((call) => call.method === "GET").length, 1);
  view.unmount();
});

test("an inline prompt save sends the draft and keeps the Custom editor open", async () => {
  const api = client();
  const view = await openPane(api);
  await act(async () => { promptMode(view, "设计阶段").props.onChange("custom"); });
  await act(async () => { textareaByLabel(view, "设计阶段").props.onChange({ target: { value: "new prompt" } }); });
  assert.equal(promptSaveButtons(view)[0]!.props.disabled, false);
  await act(async () => { promptSaveButtons(view)[0]!.props.onClick(); });
  await act(async () => { await flush(); });
  const puts = api.calls.filter((call) => call.method === "PUT");
  assert.equal(puts.length, 1);
  assert.deepEqual(puts[0]!.body, { designSystemPrompt: "new prompt" }, "the inline save sends only its own prompt");
  assert.equal(promptMode(view, "设计阶段").props.value, "custom");
  assert.equal(textareaByLabel(view, "设计阶段").props.value, "new prompt");
  view.unmount();
});

test("an inline prompt save leaves unsaved scope edits and another prompt draft behind", async () => {
  const { api, calls } = stubClient({
    ...SETTINGS,
    designSystemPrompt: "saved design",
    aggregatorSystemPrompt: "saved agg",
  });
  const view = await openPane(api);
  await act(async () => { typeNumber(view, "最大深度", "7"); });
  await act(async () => { textareaByLabel(view, "设计阶段").props.onChange({ target: { value: "new design" } }); });
  await act(async () => { textareaByLabel(view, "汇总阶段").props.onChange({ target: { value: "edited agg" } }); });

  await act(async () => { promptSaveButtons(view)[0]!.props.onClick(); });
  await act(async () => { await flush(); });

  const puts = calls.filter((call) => call.method === "PUT");
  assert.equal(puts.length, 1);
  assert.deepEqual(puts[0]!.body, { designSystemPrompt: "new design" }, "only the saved prompt is sent");
  assert.equal(inputByLabel(view, "最大深度").props.value, "7", "the unsaved scope edit stays in the draft");
  assert.equal(textareaByLabel(view, "汇总阶段").props.value, "edited agg", "the other prompt draft is untouched");
  assert.equal(textareaByLabel(view, "设计阶段").props.value, "new design");
  assert.equal(promptSaveButtons(view)[0]!.props.disabled, true, "the saved prompt is no longer dirty");
  assert.equal(
    view.root.findAll((node) => node.type === "small" && node.props.role === "status").length,
    0,
    "other unsaved drafts mean the page must not report Saved",
  );
  assert.equal(saveButton(view).props.disabled, false);

  await act(async () => { saveButton(view).props.onClick(); });
  await act(async () => { await flush(); });
  const pagePut = calls.filter((call) => call.method === "PUT")[1]!;
  assert.equal((pagePut.body as { maxDepth: number }).maxDepth, 7);
  assert.equal((pagePut.body as { designSystemPrompt: string }).designSystemPrompt, "new design");
  assert.equal((pagePut.body as { aggregatorSystemPrompt: string }).aggregatorSystemPrompt, "edited agg");
  view.unmount();
});
