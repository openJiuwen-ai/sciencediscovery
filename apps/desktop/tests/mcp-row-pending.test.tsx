// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0 (the "License");

import React from "react";
import assert from "node:assert/strict";
import { createTest } from "../../../test/support/tagged/compat.mjs";
import type { ApiClient } from "../src/api/client.js";
import { McpServers } from "../src/views/settings/system/McpServers.js";
import { TEXT } from "../src/text.js";
import { act, create, type ReactTestInstance, type ReactTestRenderer } from "./support/dom-renderer.js";

const { test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64"] });
Object.defineProperty(globalThis, "IS_REACT_ACT_ENVIRONMENT", { configurable: true, writable: true, value: true });
Object.defineProperty(globalThis, "document", { configurable: true, writable: true, value: { addEventListener() {}, removeEventListener() {} } });
Object.defineProperty(globalThis, "window", {
  configurable: true,
  writable: true,
  value: Object.assign(new EventTarget(), {
    clearInterval: (timer: ReturnType<typeof setInterval>) => clearInterval(timer),
    location: { origin: "http://127.0.0.1:5173" },
    setInterval: (fn: () => void, ms: number) => setInterval(fn, ms),
  }),
});

const t = TEXT.settings.system.mcp;

interface Deferred<T> {
  promise: Promise<T>;
  reject: (reason?: unknown) => void;
  resolve: (value: T) => void;
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((accept, refuse) => { resolve = accept; reject = refuse; });
  return { promise, reject, resolve };
}

function server(id: string, name: string, patch: Record<string, unknown> = {}) {
  return {
    args: [], authMode: "headers", authorization: undefined, checkedAt: undefined, command: "", cwd: "",
    description: name + " tools", durationMs: undefined, enabled: true, env: {}, error: undefined, headers: {},
    id, name, sourceId: id, status: "ready", timeoutSeconds: 30, tools: [], transport: "stdio", url: "", ...patch,
  };
}

type Call = { body?: unknown; method: string; path: string };

/** A client whose row writes wait on gates the test opens, so the pending state
 *  can be observed in the middle of a request rather than after it. */
function fakeClient(options: {
  servers: Array<Record<string, unknown>>; sources?: unknown[]; updateError?: string; settingsError?: string;
  settings?: string[]; testError?: string;
}) {
  const calls: Call[] = [];
  const gates: Array<{ id: string; gate: Deferred<void> }> = [];
  const settingsGates: Deferred<void>[] = [];
  const settingsReadGates: Deferred<void>[] = [];
  const testGates: Deferred<void>[] = [];
  let holdReads = false;
  let records = options.servers;
  let settings: Record<string, unknown> = { effective: { enabledConnectorIds: options.settings ?? [] }, overrides: {} };
  const api = {
    calls,
    currentSettings: () => settings,
    gates,
    holdSettingsReads: () => { holdReads = true; },
    settingsGates,
    settingsReadGates,
    testGates,
    request: async (path: string, init?: { body?: string; method?: string }) => {
      const method = init?.method ?? "GET";
      const body = init?.body ? JSON.parse(init.body) as Record<string, unknown> : undefined;
      records = [...records];
      calls.push({ body, method, path });
      if (path === "/api/mcp/servers" && method === "GET") return records;
      if (path === "/api/mcp/sources") return options.sources ?? [];
      if (path === "/api/settings" && method === "GET") {
        if (holdReads) {
          const gate = deferred<void>();
          settingsReadGates.push(gate);
          await gate.promise;
        }
        return settings;
      }
      if (path === "/api/settings" && method === "PUT") {
        const gate = deferred<void>();
        settingsGates.push(gate);
        await gate.promise;
        if (options.settingsError) throw new Error(options.settingsError);
        settings = { effective: { enabledConnectorIds: body?.enabledConnectorIds }, overrides: {} };
        return settings;
      }
      if (path.endsWith("/test")) {
        const gate = deferred<void>();
        testGates.push(gate);
        await gate.promise;
        if (options.testError) throw new Error(options.testError);
        const id = path.split("/").at(-2)!;
        return { ...records.find((item) => item.id === id), status: "ready" };
      }
      if (method === "PUT" && path.startsWith("/api/mcp/servers/")) {
        const id = path.split("/").at(-1)!;
        const gate = deferred<void>();
        gates.push({ gate, id });
        await gate.promise;
        if (options.updateError) throw new Error(options.updateError);
        const saved = { ...records.find((item) => item.id === id), ...body };
        records = records.map((item) => item.id === id ? saved : item);
        return saved;
      }
      throw new Error("unmocked " + method + " " + path);
    },
  };
  return api as unknown as ApiClient & {
    calls: Call[];
    currentSettings: () => Record<string, unknown>;
    gates: Array<{ gate: Deferred<void>; id: string }>;
    holdSettingsReads: () => void;
    settingsGates: Deferred<void>[];
    settingsReadGates: Deferred<void>[];
    testGates: Deferred<void>[];
  };
}

async function flush(times = 16): Promise<void> {
  for (let index = 0; index < times; index += 1) await Promise.resolve();
}

async function mount(client: ApiClient): Promise<ReactTestRenderer> {
  let renderer!: ReactTestRenderer;
  await act(async () => { renderer = create(<McpServers client={client} onConfirm={() => {}} onToast={() => {}} />); });
  await act(async () => { await flush(); });
  return renderer;
}

function text(node: ReactTestInstance | string): string {
  return typeof node === "string" ? node : node.props["aria-hidden"] ? "" : node.children.map((child) => text(child)).join("");
}

function button(root: ReactTestInstance, label: string): ReactTestInstance {
  const found = root.findAll((node) => node.type === "button" && text(node).trim() === label);
  assert.ok(found.length > 0, `no button labelled ${label}`);
  return found[0]!;
}

function rowSwitch(root: ReactTestInstance, name: string, label = t.enableService): ReactTestInstance {
  return root.findAll((node) => node.type === "button" && node.props.role === "switch"
    && node.props["aria-label"] === `${name} · ${label}`)[0]!;
}

function card(root: ReactTestInstance, name: string): ReactTestInstance {
  return root.findAll((node) => node.type === "article"
    && node.findAll((child) => child.props["aria-label"] === t.openDetails(name)).length > 0)[0]!;
}

function savingText(root: ReactTestInstance, name: string): string {
  return card(root, name).findAll((node) => node.props.className === "mcp-card-saving")
    .map((node) => text(node)).join("");
}

test("a single row toggle saves in place and leaves every other control untouched", async () => {
  const api = fakeClient({ servers: [server("custom-a", "Alpha"), server("custom-b", "Beta")] });
  const renderer = await mount(api);
  try {
    const alpha = rowSwitch(renderer.root, "Alpha");
    const beta = rowSwitch(renderer.root, "Beta");
    const add = button(renderer.root, t.addServer);
    const betaBefore = { checked: beta.props["aria-checked"], disabled: beta.props.disabled };
    assert.equal(add.props.disabled, false);

    await act(async () => { alpha.props.onClick(); await flush(); });

    assert.equal(api.gates.length, 1, "one row write, one request");
    assert.equal(api.gates[0]!.id, "custom-a");
    assert.equal(rowSwitch(renderer.root, "Alpha").props["aria-checked"], false, "the pressed row moves before the answer");
    assert.equal(rowSwitch(renderer.root, "Alpha").props.disabled, false, "saving is not expressed as a disabled switch");
    assert.match(savingText(renderer.root, "Alpha"), new RegExp(t.saving));
    assert.equal(card(renderer.root, "Alpha").props["aria-busy"], true);
    assert.equal(card(renderer.root, "Alpha").findAll((node) => node.props.className === "mcp-card-controls")[0]!
      .findAll((node) => node.props.className === "mcp-card-saving").length, 0, "the indicator stays out of the switch row");
    assert.equal(card(renderer.root, "Alpha").findAll((node) => node.props.className === "mcp-card-status")[0]!
      .findAll((node) => node.props.className === "mcp-card-saving").length, 1, "the indicator lives in the status line");

    assert.equal(api.calls.filter((call) => call.method === "PUT").length, 1);
    assert.equal(api.calls.some((call) => call.method === "PUT" && call.path === "/api/settings"), false, "a row toggle is not a global write");
    assert.equal(rowSwitch(renderer.root, "Beta").props["aria-checked"], betaBefore.checked);
    assert.equal(rowSwitch(renderer.root, "Beta").props.disabled, betaBefore.disabled, "another row keeps its enabled state and focusability");
    assert.equal(button(renderer.root, t.addServer).props.disabled, false, "the add button does not grey out");
    assert.equal(savingText(renderer.root, "Beta"), "", "only the pressed row shows saving");

    await act(async () => { api.gates[0]!.gate.resolve(); await flush(); });
    assert.equal(savingText(renderer.root, "Alpha"), "");
    assert.equal(rowSwitch(renderer.root, "Alpha").props["aria-checked"], false);
  } finally { await act(async () => renderer.unmount()); }
});

test("a refused row toggle rolls back to the server value and keeps the failure text", async () => {
  const api = fakeClient({ servers: [server("custom-a", "Alpha"), server("custom-b", "Beta")], updateError: "Alpha is busy" });
  const renderer = await mount(api);
  try {
    await act(async () => { rowSwitch(renderer.root, "Alpha").props.onClick(); await flush(); });
    assert.equal(rowSwitch(renderer.root, "Alpha").props["aria-checked"], false, "the intent paints immediately");
    assert.match(savingText(renderer.root, "Alpha"), new RegExp(t.saving));

    await act(async () => { api.gates[0]!.gate.resolve(); await flush(); });

    assert.equal(rowSwitch(renderer.root, "Alpha").props["aria-checked"], true, "a refused write puts the row back");
    assert.equal(savingText(renderer.root, "Alpha"), "");
    const failure = renderer.root.findAll((node) => node.props.role === "alert").map((node) => text(node)).join(" ");
    assert.match(failure, /Alpha is busy/);
    assert.equal(rowSwitch(renderer.root, "Beta").props["aria-checked"], true, "the other row never moved");
  } finally { await act(async () => renderer.unmount()); }
});

test("bulk switching advances row by row and never turns the page busy as a whole", async () => {
  const api = fakeClient({ servers: [server("custom-a", "Alpha"), server("custom-b", "Beta")] });
  const renderer = await mount(api);
  try {
    const disableAll = button(renderer.root, TEXT.settings.disableAll);
    await act(async () => { disableAll.props.onClick(); await flush(); });

    assert.equal(api.gates.length, 1, "the first row is written before the second");
    assert.equal(api.gates[0]!.id, "custom-a");
    assert.equal(rowSwitch(renderer.root, "Alpha").props["aria-checked"], false);
    assert.match(savingText(renderer.root, "Alpha"), new RegExp(t.saving));
    assert.equal(rowSwitch(renderer.root, "Beta").props["aria-checked"], true, "the second row has not been reached yet");
    assert.equal(savingText(renderer.root, "Beta"), "");
    assert.equal(button(renderer.root, t.addServer).props.disabled, true, "the batch disables Add while it runs");
    assert.equal(button(renderer.root, TEXT.settings.enableAll).props.disabled, true, "the batch pair waits for the batch");

    await act(async () => { api.gates[0]!.gate.resolve(); await flush(); });
    assert.equal(savingText(renderer.root, "Alpha"), "", "a finished row stops showing progress");
    assert.equal(api.gates.length, 2);
    assert.equal(api.gates[1]!.id, "custom-b");
    assert.equal(rowSwitch(renderer.root, "Beta").props["aria-checked"], false);
    assert.match(savingText(renderer.root, "Beta"), new RegExp(t.saving));

    await act(async () => { api.gates[1]!.gate.resolve(); await flush(); });
    assert.equal(savingText(renderer.root, "Beta"), "");
    assert.equal(rowSwitch(renderer.root, "Alpha").props["aria-checked"], false);
    assert.equal(rowSwitch(renderer.root, "Beta").props["aria-checked"], false);
    assert.equal(button(renderer.root, t.addServer).props.disabled, false);
    assert.equal(button(renderer.root, TEXT.settings.enableAll).props.disabled, false, "the batch pair is usable again");
  } finally { await act(async () => renderer.unmount()); }
});

test("a built-in default-use switch saves only that row", async () => {
  const source = (id: string, name: string) => ({
    manifest: { description: `${name} source`, displayName: name, id, tools: {} },
    status: { status: "ready" },
  });
  const api = fakeClient({ servers: [], sources: [source("web", "Web"), source("arxiv", "arXiv")] });
  const renderer = await mount(api);
  try {
    const web = rowSwitch(renderer.root, "Web", t.useByDefault);
    const arxiv = rowSwitch(renderer.root, "arXiv", t.useByDefault);
    assert.equal(web.props["aria-checked"], false);

    await act(async () => { web.props.onClick(); await flush(); });

    assert.equal(api.settingsGates.length, 1);
    assert.equal(rowSwitch(renderer.root, "Web", t.useByDefault).props["aria-checked"], true, "the pressed default moves first");
    assert.equal(rowSwitch(renderer.root, "Web", t.useByDefault).props.disabled, false);
    assert.match(savingText(renderer.root, "Web"), new RegExp(t.saving));
    assert.equal(rowSwitch(renderer.root, "arXiv", t.useByDefault).props["aria-checked"], arxiv.props["aria-checked"]);
    assert.equal(rowSwitch(renderer.root, "arXiv", t.useByDefault).props.disabled, false, "the other default keeps its focusability");
    assert.equal(button(renderer.root, t.addServer).props.disabled, false);
    assert.deepEqual(
      (api.calls.find((call) => call.method === "PUT")!.body as { enabledConnectorIds: string[] }).enabledConnectorIds,
      ["web"],
    );

    await act(async () => { api.settingsGates[0]!.resolve(); await flush(); });
    assert.equal(savingText(renderer.root, "Web"), "");
    assert.equal(rowSwitch(renderer.root, "Web", t.useByDefault).props["aria-checked"], true);
  } finally { await act(async () => renderer.unmount()); }
});

test("two built-in default toggles in flight keep both selections", async () => {
  const source = (id: string, name: string) => ({
    manifest: { description: `${name} source`, displayName: name, id, tools: {} },
    status: { status: "ready" },
  });
  const api = fakeClient({ servers: [], sources: [source("web", "Web"), source("arxiv", "arXiv")] });
  const renderer = await mount(api);
  try {
    await act(async () => { rowSwitch(renderer.root, "Web", t.useByDefault).props.onClick(); await flush(); });
    assert.equal(api.settingsGates.length, 1, "the first write is in flight");

    // The second row starts from the intent, not from the old server list.
    await act(async () => { rowSwitch(renderer.root, "arXiv", t.useByDefault).props.onClick(); await flush(); });
    assert.equal(api.settingsGates.length, 1, "the shared array is written one request at a time");
    assert.equal(rowSwitch(renderer.root, "Web", t.useByDefault).props["aria-checked"], true);
    assert.equal(rowSwitch(renderer.root, "arXiv", t.useByDefault).props["aria-checked"], true);
    assert.match(savingText(renderer.root, "Web"), new RegExp(t.saving));
    assert.match(savingText(renderer.root, "arXiv"), new RegExp(t.saving));
    assert.deepEqual(
      (api.calls.find((call) => call.method === "PUT")!.body as { enabledConnectorIds: string[] }).enabledConnectorIds,
      ["web"],
    );

    await act(async () => { api.settingsGates[0]!.resolve(); await flush(); });
    assert.equal(api.settingsGates.length, 2, "the queued write runs after the first answer");
    const writes = api.calls
      .filter((call) => call.method === "PUT" && call.path === "/api/settings")
      .map((call) => (call.body as { enabledConnectorIds: string[] }).enabledConnectorIds);
    assert.deepEqual(writes[0], ["web"]);
    assert.deepEqual([...writes[1]!].sort(), ["arxiv", "web"], "the second body carries the first row's selection");
    assert.equal(rowSwitch(renderer.root, "Web", t.useByDefault).props["aria-checked"], true);
    assert.equal(rowSwitch(renderer.root, "arXiv", t.useByDefault).props["aria-checked"], true);

    await act(async () => { api.settingsGates[1]!.resolve(); await flush(); });
    const effective = (api.currentSettings().effective as { enabledConnectorIds: string[] }).enabledConnectorIds;
    assert.deepEqual([...effective].sort(), ["arxiv", "web"], "no selection was dropped");
    assert.equal(rowSwitch(renderer.root, "Web", t.useByDefault).props["aria-checked"], true);
    assert.equal(rowSwitch(renderer.root, "arXiv", t.useByDefault).props["aria-checked"], true);
    assert.equal(savingText(renderer.root, "Web"), "");
    assert.equal(savingText(renderer.root, "arXiv"), "");
  } finally { await act(async () => renderer.unmount()); }
});

test("bulk and a row save never write the same server concurrently", async () => {
  const api = fakeClient({ servers: [server("custom-a", "Alpha"), server("custom-b", "Beta")] });
  const renderer = await mount(api);
  try {
    // A row write is in flight: the bulk pair waits instead of racing it.
    await act(async () => { rowSwitch(renderer.root, "Alpha").props.onClick(); await flush(); });
    assert.equal(api.gates.length, 1);
    assert.equal(api.gates[0]!.id, "custom-a");
    assert.equal(button(renderer.root, TEXT.settings.disableAll).props.disabled, true);
    await act(async () => { button(renderer.root, TEXT.settings.disableAll).props.onClick(); await flush(); });
    assert.equal(api.gates.length, 1, "a guarded bulk press does not start a second write");

    await act(async () => { api.gates[0]!.gate.resolve(); await flush(); });
    assert.equal(rowSwitch(renderer.root, "Alpha").props["aria-checked"], false);
    assert.equal(button(renderer.root, TEXT.settings.disableAll).props.disabled, false);

    // The bulk run now reaches only the server that is still on; a switch press
    // during the run is ignored rather than writing that server a second time.
    await act(async () => { button(renderer.root, TEXT.settings.disableAll).props.onClick(); await flush(); });
    assert.equal(api.gates.length, 2);
    assert.equal(api.gates[1]!.id, "custom-b");
    await act(async () => { rowSwitch(renderer.root, "Beta").props.onClick(); await flush(); });
    assert.equal(api.gates.length, 2, "the batch holds the row still");
    assert.equal(api.calls.filter((call) => call.method === "PUT" && call.path === "/api/mcp/servers/custom-b").length, 1);

    await act(async () => { api.gates[1]!.gate.resolve(); await flush(); });
    assert.equal(rowSwitch(renderer.root, "Alpha").props["aria-checked"], false);
    assert.equal(rowSwitch(renderer.root, "Beta").props["aria-checked"], false);
    assert.equal(savingText(renderer.root, "Beta"), "");
  } finally { await act(async () => renderer.unmount()); }
});

function builtin(id: string, name: string) {
  return { manifest: { description: `${name} source`, displayName: name, id, tools: {} }, status: { status: "ready" } };
}

function detailDialog(root: ReactTestInstance): ReactTestInstance {
  return root.findAll((node) => node.props.role === "dialog" && node.props["aria-label"] === t.details)[0]!;
}

function switchByLabel(root: ReactTestInstance, label: string): ReactTestInstance {
  return root.findAll((node) => node.type === "button" && node.props.role === "switch"
    && node.props["aria-label"] === label)[0]!;
}

function menuTrigger(root: ReactTestInstance, name: string): ReactTestInstance {
  return root.findByProps({ "aria-label": t.more(name) });
}

test("a held connection test disables that row's switch and menu but not its label", async () => {
  const api = fakeClient({ servers: [server("custom-a", "Alpha")] });
  const renderer = await mount(api);
  try {
    await act(async () => { button(renderer.root, t.test).props.onClick(); await flush(); });
    assert.equal(api.testGates.length, 1);
    assert.equal(rowSwitch(renderer.root, "Alpha").props.disabled, true, "the held test disables the row switch");
    assert.equal(menuTrigger(renderer.root, "Alpha").props.disabled, true);
    assert.equal(savingText(renderer.root, "Alpha"), "", "a test is not a save");

    await act(async () => { api.testGates[0]!.resolve(); await flush(); });
    assert.equal(rowSwitch(renderer.root, "Alpha").props.disabled, false);
    assert.equal(menuTrigger(renderer.root, "Alpha").props.disabled, false);
  } finally { await act(async () => renderer.unmount()); }
});

test("a refused built-in deselect keeps the source for a follow-up toggle while the reload is held", async () => {
  const api = fakeClient({ servers: [], sources: [builtin("web", "Web"), builtin("arxiv", "arXiv")], settings: ["web"] });
  const renderer = await mount(api);
  try {
    api.holdSettingsReads();
    await act(async () => { rowSwitch(renderer.root, "Web", t.useByDefault).props.onClick(); await flush(); });
    assert.equal(api.settingsGates.length, 1);
    await act(async () => { api.settingsGates[0]!.reject(new Error("Default refused")); await flush(30); });
    assert.equal(rowSwitch(renderer.root, "Web", t.useByDefault).props["aria-checked"], true, "a refused deselect rolls back");
    assert.equal(api.settingsReadGates.length, 1, "the reconciling read is held");

    await act(async () => { rowSwitch(renderer.root, "arXiv", t.useByDefault).props.onClick(); await flush(); });
    assert.equal(api.settingsGates.length, 2);
    const second = (api.calls.filter((call) => call.method === "PUT").at(-1)!.body as { enabledConnectorIds: string[] }).enabledConnectorIds;
    assert.deepEqual([...second].sort(), ["arxiv", "web"], "the still-enabled Web source was not dropped");

    // The held read is the old page state; resolving it must not win over the
    // selection the user already asked for.
    await act(async () => { api.settingsReadGates[0]!.resolve(); await flush(30); });
    assert.equal(rowSwitch(renderer.root, "Web", t.useByDefault).props["aria-checked"], true);
    assert.equal(rowSwitch(renderer.root, "arXiv", t.useByDefault).props["aria-checked"], true);

    await act(async () => { api.settingsGates[1]!.resolve(); await flush(30); });
    for (const gate of api.settingsReadGates.splice(0)) gate.resolve();
    await act(async () => { await flush(30); });
    const effective = (api.currentSettings().effective as { enabledConnectorIds: string[] }).enabledConnectorIds;
    assert.deepEqual([...effective].sort(), ["arxiv", "web"]);
  } finally { await act(async () => renderer.unmount()); }
});

test("a refused built-in select does not resurrect itself in the next write", async () => {
  const api = fakeClient({ servers: [], sources: [builtin("web", "Web"), builtin("arxiv", "arXiv")] });
  const renderer = await mount(api);
  try {
    api.holdSettingsReads();
    await act(async () => { rowSwitch(renderer.root, "Web", t.useByDefault).props.onClick(); await flush(); });
    await act(async () => { api.settingsGates[0]!.reject(new Error("Default refused")); await flush(30); });
    assert.equal(rowSwitch(renderer.root, "Web", t.useByDefault).props["aria-checked"], false);

    await act(async () => { rowSwitch(renderer.root, "arXiv", t.useByDefault).props.onClick(); await flush(); });
    const second = (api.calls.filter((call) => call.method === "PUT").at(-1)!.body as { enabledConnectorIds: string[] }).enabledConnectorIds;
    assert.deepEqual(second, ["arxiv"], "the refused source is not sent again");

    await act(async () => { api.settingsReadGates[0]!.resolve(); await flush(30); });
    await act(async () => { api.settingsGates[1]!.resolve(); await flush(30); });
    for (const gate of api.settingsReadGates.splice(0)) gate.resolve();
    await act(async () => { await flush(30); });
    const effective = (api.currentSettings().effective as { enabledConnectorIds: string[] }).enabledConnectorIds;
    assert.deepEqual(effective, ["arxiv"]);
    assert.equal(rowSwitch(renderer.root, "Web", t.useByDefault).props["aria-checked"], false);
  } finally { await act(async () => renderer.unmount()); }
});

test("a batch disables Add, form submit, row actions and row switches", async () => {
  const api = fakeClient({ servers: [server("custom-a", "Alpha"), server("custom-b", "Beta")] });
  const renderer = await mount(api);
  try {
    await act(async () => { button(renderer.root, t.addServer).props.onClick(); await flush(); });
    await act(async () => { button(renderer.root, t.manualEntry).props.onClick(); await flush(); });
    const submit = renderer.root.findAll((node) => node.type === "button" && node.props.type === "submit")[0]!;
    assert.equal(submit.props.disabled, false);

    await act(async () => { button(renderer.root, TEXT.settings.disableAll).props.onClick(); await flush(); });
    assert.equal(api.gates.length, 1);
    assert.equal(button(renderer.root, t.addServer).props.disabled, true, "Add is genuinely disabled");
    assert.equal(submit.props.disabled, true, "form submit is genuinely disabled");
    assert.equal(button(renderer.root, TEXT.settings.cancel).props.disabled, false, "the form can still be closed");
    assert.equal(rowSwitch(renderer.root, "Alpha").props.disabled, true, "the active row switch waits for the batch");
    assert.equal(rowSwitch(renderer.root, "Beta").props.disabled, true, "every row switch waits for the batch");
    assert.equal(button(renderer.root, t.test).props.disabled, true, "row actions wait for the batch");
    assert.equal(menuTrigger(renderer.root, "Beta").props.disabled, true);

    await act(async () => { button(renderer.root, TEXT.settings.cancel).props.onClick(); await flush(); });
    await act(async () => { api.gates[0]!.gate.resolve(); await flush(); });
    assert.equal(api.gates.length, 2);
    assert.equal(rowSwitch(renderer.root, "Alpha").props.disabled, true, "row switches stay disabled while the batch continues");
    await act(async () => { api.gates[1]!.gate.resolve(); await flush(); });
    assert.equal(button(renderer.root, t.addServer).props.disabled, false);
    assert.equal(rowSwitch(renderer.root, "Alpha").props.disabled, false, "row switches recover after the batch");
    assert.equal(rowSwitch(renderer.root, "Beta").props.disabled, false, "row switches recover after the batch");
  } finally { await act(async () => renderer.unmount()); }
});

test("a batch disables custom and built-in card switches, ignores presses, and restores them", async () => {
  const api = fakeClient({
    servers: [server("custom-a", "Alpha"), server("custom-b", "Beta")],
    sources: [builtin("web", "Web"), builtin("arxiv", "arXiv")],
    settings: ["web"],
  });
  const renderer = await mount(api);
  try {
    assert.equal(rowSwitch(renderer.root, "Beta").props.disabled, false);
    assert.equal(rowSwitch(renderer.root, "Web", t.useByDefault).props.disabled, false);
    assert.equal(rowSwitch(renderer.root, "Web", t.useByDefault).props["aria-checked"], true);

    await act(async () => { button(renderer.root, TEXT.settings.disableAll).props.onClick(); await flush(); });
    assert.equal(api.gates.length, 1);
    for (const [name, label] of [["Alpha", t.enableService], ["Beta", t.enableService], ["Web", t.useByDefault], ["arXiv", t.useByDefault]] as const) {
      assert.equal(rowSwitch(renderer.root, name, label).props.disabled, true, `${name} switch waits for the batch`);
    }

    const writesBefore = api.calls.filter((call) => call.method === "PUT").length;
    await act(async () => {
      rowSwitch(renderer.root, "Alpha").props.onClick();
      rowSwitch(renderer.root, "Beta").props.onClick();
      rowSwitch(renderer.root, "Web", t.useByDefault).props.onClick();
      rowSwitch(renderer.root, "arXiv", t.useByDefault).props.onClick();
      await flush();
    });
    assert.equal(api.gates.length, 1, "no extra server write starts during the batch");
    assert.equal(api.settingsGates.length, 0, "no built-in default write starts during the batch");
    assert.equal(api.calls.filter((call) => call.method === "PUT").length, writesBefore);
    assert.equal(rowSwitch(renderer.root, "Web", t.useByDefault).props["aria-checked"], true, "the ignored built-in press did not move the intent");

    await act(async () => { api.gates[0]!.gate.resolve(); await flush(); });
    assert.equal(api.gates.length, 2);
    assert.equal(rowSwitch(renderer.root, "Web", t.useByDefault).props.disabled, true, "built-in switches stay disabled while the batch continues");
    await act(async () => { api.gates[1]!.gate.resolve(); await flush(); });

    for (const [name, label] of [["Alpha", t.enableService], ["Beta", t.enableService], ["Web", t.useByDefault], ["arXiv", t.useByDefault]] as const) {
      assert.equal(rowSwitch(renderer.root, name, label).props.disabled, false, `${name} switch recovers after the batch`);
    }
    assert.equal(rowSwitch(renderer.root, "Alpha").props["aria-checked"], false);
    assert.equal(rowSwitch(renderer.root, "Beta").props["aria-checked"], false);
    assert.equal(rowSwitch(renderer.root, "Web", t.useByDefault).props["aria-checked"], true);

    await act(async () => { rowSwitch(renderer.root, "Web", t.useByDefault).props.onClick(); await flush(); });
    assert.equal(api.settingsGates.length, 1, "a built-in switch is usable again after the batch");
    await act(async () => { api.settingsGates[0]!.resolve(); await flush(); });
  } finally { await act(async () => renderer.unmount()); }
});

test("the details sheet shows its row saving inline and stays closable", async () => {
  const api = fakeClient({ servers: [server("custom-a", "Alpha")] });
  const renderer = await mount(api);
  try {
    await act(async () => { renderer.root.findByProps({ "aria-label": t.openDetails("Alpha") }).props.onClick(); await flush(); });
    const dialog = detailDialog(renderer.root);
    const service = dialog.findAll((node) => node.type === "button" && node.props.role === "switch"
      && node.props["aria-label"] === `Alpha · ${t.enableService}`)[0]!;
    await act(async () => { service.props.onClick(); await flush(); });

    assert.equal(api.gates.length, 1);
    const updated = detailDialog(renderer.root);
    const updatedService = updated.findAll((node) => node.type === "button" && node.props.role === "switch"
      && node.props["aria-label"] === `Alpha · ${t.enableService}`)[0]!;
    assert.equal(updatedService.props["aria-checked"], false);
    assert.equal(updatedService.props.disabled, false, "the sheet switch is not used as a saving indicator");
    assert.equal(updated.findAll((node) => node.props.className === "mcp-card-saving").length, 1);
    assert.equal(updated.findByProps({ "aria-label": TEXT.dialog.close }).props.disabled, false, "a row save does not block closing");
    assert.equal(button(updated, TEXT.settings.edit).props.disabled, true, "editing waits for the save");

    await act(async () => { api.gates[0]!.gate.resolve(); await flush(); });
    assert.equal(detailDialog(renderer.root).findAll((node) => node.props.className === "mcp-card-saving").length, 0);
    assert.equal(detailDialog(renderer.root).findByProps({ "aria-label": TEXT.dialog.close }).props.disabled, false);
  } finally { await act(async () => renderer.unmount()); }
});

test("Use by default waits for an Enable service save in the details sheet and works afterwards", async () => {
  const api = fakeClient({ servers: [server("custom-a", "Alpha", { enabled: false })] });
  const renderer = await mount(api);
  try {
    await act(async () => { renderer.root.findByProps({ "aria-label": t.openDetails("Alpha") }).props.onClick(); await flush(); });
    const dialog = detailDialog(renderer.root);
    const service = switchByLabel(dialog, `Alpha · ${t.enableService}`);
    assert.equal(service.props["aria-checked"], false, "the server starts disabled");

    await act(async () => { service.props.onClick(); await flush(); });
    assert.equal(api.gates.length, 1);
    assert.equal(api.gates[0]!.id, "custom-a");
    assert.equal((api.calls.find((call) => call.method === "PUT" && call.path === "/api/mcp/servers/custom-a")!.body as { enabled: boolean }).enabled, true);

    const updated = detailDialog(renderer.root);
    assert.equal(switchByLabel(updated, `Alpha · ${t.enableService}`).props["aria-checked"], true, "Enable service turns on immediately");
    const useByDefault = switchByLabel(updated, t.useByDefault);
    assert.equal(useByDefault.props["aria-checked"], false);
    assert.equal(useByDefault.props.disabled, true, "Use by default is disabled while Enable service saves");
    assert.equal(updated.findAll((node) => node.props.className === "mcp-card-saving").length, 1, "the saving indicator stays visible");
    await act(async () => { useByDefault.props.onClick(); await flush(); });
    assert.equal(api.settingsGates.length, 0, "clicking during the save sends no settings request");
    assert.equal(api.calls.some((call) => call.method === "PUT" && call.path === "/api/settings"), false);

    await act(async () => { api.gates[0]!.gate.resolve(); await flush(30); });
    const settled = detailDialog(renderer.root);
    assert.equal(switchByLabel(settled, `Alpha · ${t.enableService}`).props["aria-checked"], true, "the server stays enabled after the save");
    const enabledDefault = switchByLabel(settled, t.useByDefault);
    assert.equal(enabledDefault.props.disabled, false, "Use by default re-enables once the save completes");
    assert.equal(enabledDefault.props["aria-checked"], false);

    await act(async () => { enabledDefault.props.onClick(); await flush(); });
    assert.equal(api.settingsGates.length, 1);
    assert.deepEqual(
      (api.calls.find((call) => call.method === "PUT" && call.path === "/api/settings")!.body as { enabledConnectorIds: string[] }).enabledConnectorIds,
      ["custom-a"],
    );
    assert.equal(switchByLabel(detailDialog(renderer.root), t.useByDefault).props["aria-checked"], true);

    await act(async () => { api.settingsGates[0]!.resolve(); await flush(30); });
    const effective = (api.currentSettings().effective as { enabledConnectorIds: string[] }).enabledConnectorIds;
    assert.deepEqual(effective, ["custom-a"], "the enabled default is persisted on the server");
    assert.equal(switchByLabel(detailDialog(renderer.root), t.useByDefault).props["aria-checked"], true);
    assert.equal(switchByLabel(detailDialog(renderer.root), t.useByDefault).props.disabled, false);
  } finally { await act(async () => renderer.unmount()); }
});

test("a builtin source's details default switch is disabled while its own save is in flight", async () => {
  const api = fakeClient({ servers: [], sources: [builtin("web", "Web")] });
  const renderer = await mount(api);
  try {
    await act(async () => { renderer.root.findByProps({ "aria-label": t.openDetails("Web") }).props.onClick(); await flush(); });
    const hero = () => switchByLabel(detailDialog(renderer.root), `Web · ${t.useByDefault}`);
    assert.equal(hero().props["aria-checked"], false);

    await act(async () => { hero().props.onClick(); await flush(); });
    assert.equal(api.settingsGates.length, 1);
    assert.equal(hero().props["aria-checked"], true);
    assert.equal(hero().props.disabled, true, "the builtin hero switch waits for its save");
    assert.equal(detailDialog(renderer.root).findAll((node) => node.props.className === "mcp-card-saving").length, 1);
    await act(async () => { hero().props.onClick(); await flush(); });
    assert.equal(api.settingsGates.length, 1, "a second press during the save does not queue another write");

    await act(async () => { api.settingsGates[0]!.resolve(); await flush(30); });
    assert.equal(hero().props.disabled, false);
    assert.equal(hero().props["aria-checked"], true);
    const effective = (api.currentSettings().effective as { enabledConnectorIds: string[] }).enabledConnectorIds;
    assert.deepEqual(effective, ["web"]);
  } finally { await act(async () => renderer.unmount()); }
});

test("a refused Enable service save rolls back and releases Use by default", async () => {
  const api = fakeClient({ servers: [server("custom-a", "Alpha")], updateError: "Alpha is busy" });
  const renderer = await mount(api);
  try {
    await act(async () => { renderer.root.findByProps({ "aria-label": t.openDetails("Alpha") }).props.onClick(); await flush(); });
    await act(async () => { switchByLabel(detailDialog(renderer.root), `Alpha · ${t.enableService}`).props.onClick(); await flush(); });
    assert.equal(switchByLabel(detailDialog(renderer.root), t.useByDefault).props.disabled, true);

    await act(async () => { api.gates[0]!.gate.resolve(); await flush(30); });
    const dialog = detailDialog(renderer.root);
    assert.equal(switchByLabel(dialog, `Alpha · ${t.enableService}`).props["aria-checked"], true, "a refused enable rolls back");
    assert.equal(switchByLabel(dialog, t.useByDefault).props.disabled, false, "Use by default is usable again after the failure");
    assert.match(dialog.findAll((node) => node.props.role === "alert").map((node) => text(node)).join(" "), /Alpha is busy/);

    await act(async () => { switchByLabel(detailDialog(renderer.root), t.useByDefault).props.onClick(); await flush(); });
    assert.equal(api.settingsGates.length, 1);
    await act(async () => { api.settingsGates[0]!.resolve(); await flush(30); });
    const effective = (api.currentSettings().effective as { enabledConnectorIds: string[] }).enabledConnectorIds;
    assert.deepEqual(effective, ["custom-a"]);
  } finally { await act(async () => renderer.unmount()); }
});

test("a refused details Use by default toggle rolls back and keeps the failure text", async () => {
  const api = fakeClient({ servers: [server("custom-a", "Alpha")], settingsError: "Default refused" });
  const renderer = await mount(api);
  try {
    await act(async () => { renderer.root.findByProps({ "aria-label": t.openDetails("Alpha") }).props.onClick(); await flush(); });
    await act(async () => { switchByLabel(detailDialog(renderer.root), t.useByDefault).props.onClick(); await flush(); });
    assert.equal(api.settingsGates.length, 1);
    assert.equal(switchByLabel(detailDialog(renderer.root), t.useByDefault).props["aria-checked"], true);

    await act(async () => { api.settingsGates[0]!.resolve(); await flush(30); });
    const dialog = detailDialog(renderer.root);
    assert.equal(switchByLabel(dialog, t.useByDefault).props["aria-checked"], false, "a refused toggle rolls back");
    assert.match(dialog.findAll((node) => node.props.role === "alert").map((node) => text(node)).join(" "), /Default refused/);
    const effective = (api.currentSettings().effective as { enabledConnectorIds: string[] }).enabledConnectorIds;
    assert.deepEqual(effective, []);
  } finally { await act(async () => renderer.unmount()); }
});

test("a card's edit menu waits for that row's save", async () => {
  const api = fakeClient({ servers: [server("custom-a", "Alpha")] });
  const renderer = await mount(api);
  try {
    await act(async () => { rowSwitch(renderer.root, "Alpha").props.onClick(); await flush(); });
    const trigger = menuTrigger(renderer.root, "Alpha");
    assert.equal(trigger.props.disabled, true);
    await act(async () => { trigger.props.onClick(); await flush(); });
    assert.equal(renderer.root.findAll((node) => node.props.role === "menu").length, 0, "the stale edit menu cannot open");

    await act(async () => { api.gates[0]!.gate.resolve(); await flush(); });
    assert.equal(menuTrigger(renderer.root, "Alpha").props.disabled, false);
  } finally { await act(async () => renderer.unmount()); }
});
