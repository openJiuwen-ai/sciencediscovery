// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0
import assert from "node:assert/strict";
import React from "react";
import { createTest } from "../../../test/support/tagged/compat.mjs";
import { CaseNotes } from "../src/views/CaseNotes.js";
import { TEXT } from "../src/text.js";
import { StubClient, json } from "./api-stub.js";
import { act, create, type ReactTestInstance, type ReactTestRenderer } from "./support/dom-renderer.js";

const { test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64"] });
Object.defineProperty(globalThis, "IS_REACT_ACT_ENVIRONMENT", { value: true, configurable: true, writable: true });
const t = TEXT.caseNotes;
const caseId = "a".repeat(64);
const note = { goal: "Schedule", action: "Read", outcome: "Tuesday", conditions: "Weekdays", limitations: "Local" };
const result = { total: 1, hits: [{ caseId, ...note }], unavailable: 0 };
const source = { caseId, name: "calendar.md", versionId: "v1", artifactId: "doc", version: 1, sha256: "b".repeat(64) };
const files = [{ id: "case", name: "research-cases/x.json" }, { id: "doc", name: "calendar.md" }];
const versions = [{ id: "v2", artifactId: "doc", version: 2 }, { id: "v1", artifactId: "doc", version: 1 }];

function event(node: ReactTestInstance, name: string, data?: unknown) {
  const fn = node.props[name];
  if (typeof fn !== "function") throw Error(name);
  fn(data);
}
const change = (node: ReactTestInstance, value: string) => act(async () => event(node, "onChange", { target: { value } }));
async function mount(stub: StubClient, locked = false) {
  let view!: ReactTestRenderer;
  let saves = 0;
  const client = stub.asClient();
  const panel = (sessionId: string, api = client, readOnly = locked) =>
    <CaseNotes client={api} readOnly={readOnly} sessionId={sessionId} onSaved={() => saves++} />;
  await act(async () => { view = create(panel("one")); });
  const nodes = (name: string) => view.root.findAllByType(name);
  const click = (name: string) => act(async () => {
    const button = nodes("button").find(node => node.props.children === name);
    assert.ok(button);
    event(button, "onClick");
  });
  const submit = (times = 1) => act(async () => {
    const form = view.root.findByType("form");
    for (let i = 0; i < times; i++) event(form, "onSubmit", { preventDefault() {} });
  });
  const fill = async () => {
    await click(t.add);
    assert.equal(nodes("option").length, 2);
    await change(nodes("select")[0]!, "doc");
    await change(nodes("select")[1]!, "v1");
    for (const [name, value] of Object.entries(note)) await change(view.root.findByProps({ name }), value);
  };
  return { click, nodes, submit, fill, saves: () => saves, html: () => JSON.stringify(view.toJSON()),
    swap: (id: string, api = client, readOnly = locked) => act(async () => view.update(panel(id, api, readOnly))),
    close: () => act(async () => view.unmount()) };
}

test("manual note binds the selected older version; double submit writes once and refreshes the index once", async () => {
  const pending = Promise.withResolvers<unknown>();
  const stub = new StubClient().reply(files).reply(versions).reply(pending.promise).reply(result);
  const ui = await mount(stub);
  try {
    assert.equal(stub.calls.length, 0);
    await ui.fill();
    await ui.submit(2);
    assert.equal(stub.calls.length, 3);
    assert.equal(stub.calls[2]!.init.method, "POST");
    assert.deepEqual(json(stub.calls[2]!), { ...note, evidenceVersionIds: ["v1"] });
    assert.equal(ui.saves(), 0);
    await act(async () => { pending.resolve({ caseId, versionId: "n1", artifactId: "n" }); });
    assert.equal(ui.saves(), 1);
    assert.ok(ui.html().includes(t.saved));
    await ui.submit();
    assert.ok(ui.html().includes(note.outcome));
  } finally { await ui.close(); }
});

test("a rejected save keeps text and permits a deliberate retry, never auto-resubmits", async () => {
  const stub = new StubClient().reply(files).reply(versions).fail(new Error("busy")).reply({ caseId, versionId: "n1", artifactId: "n" });
  const ui = await mount(stub);
  try {
    await ui.fill();
    await ui.submit();
    assert.ok(ui.html().includes(t.saveFailed) && ui.html().includes(note.goal));
    assert.equal(stub.calls.length, 3);
    await ui.submit();
    assert.equal(ui.saves(), 1);
    assert.deepEqual(json(stub.calls[2]!), json(stub.calls[3]!));
  } finally { await ui.close(); }
});

test("timeout or incomplete receipt never implies a successful save", async context => {
  context.mock.timers.enable({ apis: ["setTimeout"] });
  const pending = Promise.withResolvers<unknown>();
  const stub = new StubClient().reply(files).reply(versions).reply(pending.promise).reply({ caseId });
  const ui = await mount(stub);
  try {
    await ui.fill();
    await ui.submit();
    await act(async () => { context.mock.timers.tick(30_001); });
    assert.equal(stub.calls[2]!.init.signal?.aborted, true);
    assert.equal(stub.calls.length, 3);
    assert.ok(ui.html().includes(t.saveFailed));
    await ui.submit();
    await act(async () => { pending.resolve({ caseId, artifactId: "a", versionId: "v" }); });
    assert.equal(ui.saves(), 0);
    assert.ok(ui.html().includes(t.saveFailed) && ui.html().includes(note.goal));
  } finally { await ui.close(); }
});

test("snapshot only reads; a failed recheck discards the earlier source", async () => {
  const stub = new StubClient().reply({ ...result, unavailable: 2, degraded: "offline" })
    .reply({ caseId, ...note, status: "usable", citations: [source] }).reply({ caseId, status: "unavailable", reason: "gone" });
  const ui = await mount(stub, true);
  try {
    assert.ok(ui.html().includes(t.locked) && !ui.html().includes(t.add));
    await change(ui.nodes("input")[0]!, "Tuesday");
    await ui.submit();
    assert.ok(ui.html().includes(t.degraded) && ui.html().includes(t.unavailable(2)));
    assert.ok(!ui.html().includes(t.checked));
    await ui.click(t.check);
    assert.ok(ui.html().includes(source.name) && ui.html().includes(source.sha256));
    await ui.click(t.check);
    assert.ok(!ui.html().includes(source.name) && ui.html().includes(t.missing));
    assert.ok(stub.calls.every(c => (c.init.method ?? "GET") === "GET"));
  } finally { await ui.close(); }
});

test("session and connection changes discard text and cancel stale search results", async () => {
  const pending = Promise.withResolvers<unknown>();
  const stub = new StubClient().reply(pending.promise);
  const ui = await mount(stub);
  try {
    await change(ui.nodes("input")[0]!, "old query");
    await ui.submit();
    await ui.swap("two");
    assert.equal(stub.calls[0]!.init.signal?.aborted, true);
    await act(async () => { pending.resolve(result); });
    assert.ok(!ui.html().includes(note.goal) && !ui.html().includes("old query"));
    await change(ui.nodes("input")[0]!, "private query");
    await ui.swap("two", new StubClient().asClient());
    assert.ok(!ui.html().includes("private query"));
  } finally { await ui.close(); }
});

test("read-only transition during save does not display a stale confirmation", async () => {
  const pending = Promise.withResolvers<unknown>();
  const stub = new StubClient().reply(files).reply(versions).reply(pending.promise);
  const ui = await mount(stub);
  try {
    await ui.fill();
    await ui.submit();
    await ui.swap("one", undefined, true);
    assert.equal(stub.calls[2]!.init.signal?.aborted, true);
    await act(async () => { pending.resolve({ caseId }); });
    assert.equal(ui.saves(), 0);
    assert.ok(ui.html().includes(t.locked) && !ui.html().includes(note.goal));
  } finally { await ui.close(); }
});
