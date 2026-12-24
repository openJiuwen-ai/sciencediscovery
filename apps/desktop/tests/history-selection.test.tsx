// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0
import assert from "node:assert/strict";
import React from "react";
import { createTest } from "../../../test/support/tagged/compat.mjs";
import { HistoryChannelStatus } from "../src/views/HistoryChannelStatus.js";
import { subscribeSessionCitationRecheck } from "../src/views/session-citation-recheck.js";
import { TEXT } from "../src/text.js";
import { StubClient } from "./api-stub.js";
import { act, create, type ReactTestRenderer } from "./support/dom-renderer.js";

const { test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64"] });
Object.defineProperty(globalThis, "IS_REACT_ACT_ENVIRONMENT", { configurable: true, writable: true, value: true });
const status = { scopeId: "project:notes", generation: 1, channels: [], nativeVerified: false };
const files = [{ id: "note", name: "note.txt" }];
const version = (n: number) => ({ id: "v" + n, artifactId: "note", version: n });
const response = (n: number, label: string, scopeId = status.scopeId) => ({
  scopeId, object: { versionId: version(n).id }, channels: [], nativeVerified: false,
  hits: [{ caseId: label, citations: [], channels: [] }],
});
const initial = () => new StubClient().reply(status).reply(files).reply([version(1)]);

async function show(stub: StubClient) {
  let view!: ReactTestRenderer;
  const client = stub.asClient();
  const panel = (id: string) => <HistoryChannelStatus client={client} sessionId={id} />;
  await act(async () => { view = create(panel("s")); });
  const find = (label: string) => view.root.findAll(n => n.type === "button" && n.props.children === label)[0];
  const handler = (label: string) => {
    const click = find(label)?.props.onClick;
    assert.ok(typeof click === "function", label);
    return click;
  };
  return {
    posts: () => stub.calls.filter(call => call.init.method === "POST")
      .map(call => (JSON.parse(String(call.init.body)) as { object: { versionId: string } }).object.versionId),
    versionReads: () => stub.calls.filter(call => call.path.endsWith("/versions")).length,
    selected: () => view.root.findAllByType("select")[1]?.props.value,
    query: () => handler(TEXT.researchHistory.query),
    disabled: () => find(TEXT.researchHistory.query)?.props.disabled ?? true,
    retryClick: () => handler(TEXT.researchHistory.retry),
    retryDisabled: () => find(TEXT.researchHistory.retry)?.props.disabled,
    refresh: () => act(async () => { handler(TEXT.researchHistory.retry)(); }),
    switchSession: () => act(async () => { view.update(panel("other")); }),
    json: () => JSON.stringify(view.toJSON()),
    close: () => act(async () => { view.unmount(); }),
  };
}

test("rechecking the same file asks for its new version before another query", async () => {
  const versions = Promise.withResolvers<ReturnType<typeof version>[]>();
  const ui = await show(initial().reply(status).reply(files).reply(versions.promise).reply(response(2, "new-hit")));
  try {
    await ui.refresh();
    assert.equal(ui.versionReads(), 2, "version list was not refreshed");
    assert.equal(ui.disabled(), true);
    await act(async () => { versions.resolve([version(2)]); });
    assert.equal(ui.selected(), "v2");
    assert.equal(ui.disabled(), false);
    await act(async () => { ui.query()(); });
    assert.deepEqual(ui.posts(), ["v2"]);
    assert.match(ui.json(), /new-hit/);
  } finally { await ui.close(); }
});

test("a delayed file list invalidates the old selection immediately, even for the same artifact ID", async () => {
  const list = Promise.withResolvers<typeof files>();
  const ui = await show(initial().reply(status).reply(list.promise).reply([]));
  try {
    const oldQuery = ui.query();
    await ui.refresh();
    assert.equal(ui.disabled(), true, "old query still enabled during refresh");
    await act(async () => { oldQuery(); });
    assert.deepEqual(ui.posts(), []);
    await act(async () => { list.resolve(files); });
    assert.equal(ui.disabled(), true);
    assert.ok(!ui.selected());
    assert.deepEqual(ui.posts(), []);
  } finally { await ui.close(); }
});

test("an earlier version list cannot win when two rechecks return the same file", async () => {
  const old = Promise.withResolvers<ReturnType<typeof version>[]>();
  const ui = await show(new StubClient().reply(status).reply(files).reply(old.promise)
    .reply(status).reply(files).reply([version(2)]));
  try {
    await ui.refresh();
    await act(async () => { old.resolve([version(1)]); });
    assert.equal(ui.selected(), "v2");
    assert.deepEqual(ui.posts(), []);
  } finally { await ui.close(); }
});

test("two immediate query events produce one request and the next deliberate click remains usable", async () => {
  const request = Promise.withResolvers<ReturnType<typeof response>>();
  const ui = await show(initial().reply(request.promise).reply(response(1, "deliberate-click")));
  try {
    const click = ui.query();
    await act(async () => { click(); click(); });
    assert.deepEqual(ui.posts(), ["v1"]);
    await act(async () => { request.resolve(response(1, "first-click")); });
    assert.match(ui.json(), /first-click/);
    assert.equal(ui.disabled(), false);
    await act(async () => { ui.query()(); });
    assert.deepEqual(ui.posts(), ["v1", "v1"]);
    assert.match(ui.json(), /deliberate-click/);
  } finally { await ui.close(); }
});

for (const change of ["close", "session"] as const) {
  test("a detached query callback after " + change + " cannot issue an old-session POST", async () => {
    const ui = await show(initial().reply(status).reply(files).reply([version(1)]).reply(response(1, "obsolete-hit")));
    const oldClick = ui.query();
    if (change === "close") await ui.close();
    try {
      if (change === "session") await ui.switchSession();
      await act(async () => { oldClick(); });
      assert.deepEqual(ui.posts(), []);
      assert.doesNotMatch(ui.json(), /obsolete-hit/);
    } finally {
      if (change === "session") await ui.close();
    }
  });
}

for (const change of ["scope", "version"] as const) {
  test("a mismatched response " + change + " never renders a result or its metrics", async () => {
    const wrong = change === "version" ? response(2, "wrong-result") : response(1, "wrong-result", "project:other");
    const ui = await show(initial().reply({ ...wrong, elapsedMs: 98761 }).reply(response(1, "valid-result")));
    try {
      await act(async () => { ui.query()(); });
      assert.doesNotMatch(ui.json(), /wrong-result|98761/);
      assert.ok(ui.json().includes(TEXT.researchHistory.queryFailed));
      assert.equal(ui.disabled(), false);
      await act(async () => { ui.query()(); });
      assert.match(ui.json(), /valid-result/);
    } finally { await ui.close(); }
  });
}

test("a failed status recheck blocks queries until the scope can be verified", async () => {
  const ui = await show(initial().fail(new Error("unavailable")).reply(files).reply([version(2)])
    .reply(status).reply(files).reply([version(3)]));
  try {
    await ui.refresh();
    assert.ok(ui.json().includes(TEXT.researchHistory.readFailed));
    assert.equal(ui.disabled(), true);
    await ui.refresh();
    assert.equal(ui.selected(), "v3");
    assert.equal(ui.disabled(), false);
    assert.deepEqual(ui.posts(), []);
  } finally { await ui.close(); }
});

test("a recheck is single-flight while its status is pending, with no duplicate citation reset", async () => {
  const pending = Promise.withResolvers<typeof status>();
  const stub = initial().reply(pending.promise).reply(files).reply([version(2)]);
  const ui = await show(stub);
  const resets: string[] = [];
  const stop = subscribeSessionCitationRecheck(s => resets.push(s));
  try {
    const click = ui.retryClick();
    await act(async () => { click(); click(); });
    assert.deepEqual(resets, ["s"]);
    assert.equal(ui.retryDisabled(), true, "keep the recheck control visible but disabled");
    assert.equal(ui.disabled(), true);
    assert.equal(stub.calls.filter(x => x.path.endsWith("/research-history")).length, 2);
    assert.equal(stub.calls.filter(x => x.path.endsWith("/artifacts")).length, 2);
    await act(async () => { pending.resolve(status); });
    assert.equal(ui.retryDisabled(), false);
    assert.equal(ui.disabled(), false);
    assert.equal(ui.selected(), "v2");
    assert.deepEqual(ui.posts(), []);
  } finally {
    stop();
    await ui.close();
  }
});

for (const event of ["close", "session"] as const) {
  test("a detached recheck after " + event + " does not reset citations or fetch any data", async () => {
    const stub = initial().reply(status).reply(files).reply([version(2)]).reply(status).reply([]);
    const ui = await show(stub);
    const oldRecheck = ui.retryClick();
    const resets: string[] = [];
    const stop = subscribeSessionCitationRecheck(s => resets.push(s));
    try {
      if (event === "close") await ui.close();
      else await ui.switchSession();
      const count = stub.calls.length;
      await act(async () => { oldRecheck(); });
      assert.equal(stub.calls.length, count);
      assert.deepEqual(resets, []);
      if (event === "session") assert.equal(ui.selected(), "v2");
    } finally {
      stop();
      if (event === "session") await ui.close();
    }
  });
}

test("a newly chosen version and an earlier hit may have distinct citation versions", async () => {
  const other = response(1, "correct-hit");
  const ui = await show(initial().reply({
    ...other, hits: [{ ...other.hits[0], citations: [{ caseId: "correct-hit", name: "prior-note.txt",
      artifactId: "prior", versionId: "old-version", version: 9, sha256: "sample" }] }],
  }));
  try {
    await act(async () => { ui.query()(); });
    assert.match(ui.json(), /correct-hit/);
    assert.match(ui.json(), /prior-note.txt/);
  } finally { await ui.close(); }
});
