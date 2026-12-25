// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0
import assert from "node:assert/strict";
import React from "react";
import { createTest } from "../../../test/support/tagged/compat.mjs";
import { setLanguage, TEXT } from "../src/text.js";
import { HistoryChannelStatus } from "../src/views/HistoryChannelStatus.js";
import { subscribeSessionCitationRecheck } from "../src/views/session-citation-recheck.js";
import { StubClient } from "./api-stub.js";
import { act, create, type ReactTestRenderer } from "./support/dom-renderer.js";

const { test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64"] });
Object.defineProperty(globalThis, "IS_REACT_ACT_ENVIRONMENT", { configurable: true, writable: true, value: true });
const status = { scopeId: "project:inbox", generation: 1, nativeVerified: false, channels: [] };
const files = [{ id: "note", name: "note.txt" }];
const versions = [{ id: "v1", artifactId: "note", version: 1 }];
const state = "GET research-history";
const list = "GET artifacts";
const items = "GET artifacts/note/versions";

async function mount(client: StubClient) {
  const events: string[] = [];
  const stop = subscribeSessionCitationRecheck(s => events.push(s));
  let view!: ReactTestRenderer;
  await act(async () => { view = create(<HistoryChannelStatus client={client.asClient()} sessionId="task" />); });
  const find = (label: string) => view.root.findAll(node => node.type === "button" && node.props.children === label)[0];
  return {
    events,
    body: () => JSON.stringify(view.toJSON()),
    methods: () => client.calls.map(({init,path}) => (init.method ?? "GET") + " " + path.replace("/api/sessions/task/", "")),
    retry: (label: string) => {
      const action = find(label)?.props.onClick;
      assert.ok(typeof action === "function", "expected a local retry button");
      return action;
    },
    disabled: () => find(TEXT.researchHistory.query)?.props.disabled ?? true,
    selected: () => view.root.findAllByType("select")[1]?.props.value,
    close: async () => { stop(); await act(async () => view.unmount()); },
  };
}

for (const language of ["zh-CN", "en"] as const) {
  const zh = language === "zh-CN";
  const retry = zh ? "重试读取" : "Retry loading";
  const filesFailed = zh ? "无法读取产物列表" : "Could not load artifacts";
  const versionsFailed = zh ? "无法读取版本列表" : "Could not load versions";
  const noVersion = zh ? "这个产物还没有可查询的版本" : "This artifact has no versions to query";

  test(language + " only a completed empty artifact list reports no artifacts", async () => {
    setLanguage(language);
    const pending = Promise.withResolvers<typeof files>();
    const ui = await mount(new StubClient().reply(status).reply(pending.promise));
    try {
      assert.ok(!ui.body().includes(TEXT.researchHistory.noArtifact), "reported empty before the list arrived");
      assert.ok(ui.body().includes(zh ? "正在读取产物" : "Loading artifacts"));
      await act(async () => { pending.resolve([]); });
      assert.ok(ui.body().includes(TEXT.researchHistory.noArtifact));
      assert.ok(!ui.body().includes(retry));
      assert.deepEqual(ui.methods(), [state, list]);
    } finally { await ui.close(); }
  });

  test(language + " a list read error can recover without resetting receipt citations", async () => {
    setLanguage(language);
    const stub = new StubClient().reply(status).fail(new Error("private error")).reply(files).reply(versions);
    const ui = await mount(stub);
    try {
      assert.ok(!ui.body().includes(TEXT.researchHistory.noArtifact), "read failure labelled as empty");
      assert.ok(ui.body().includes(filesFailed));
      assert.ok(!ui.body().includes("private error"));
      const click = ui.retry(retry);
      await act(async () => { click(); click(); });
      assert.equal(ui.selected(), "v1");
      assert.equal(ui.disabled(), false);
      assert.ok(!ui.body().includes(filesFailed));
      assert.deepEqual(ui.methods(), [state, list, list, items]);
      assert.deepEqual(ui.events, []);
    } finally { await ui.close(); }
  });

  test(language + " version loading is distinct from a successful empty list", async () => {
    setLanguage(language);
    const pending = Promise.withResolvers<typeof versions>();
    const ui = await mount(new StubClient().reply(status).reply(files).reply(pending.promise));
    try {
      assert.ok(ui.body().includes(zh ? "正在读取版本" : "Loading versions"));
      assert.ok(!ui.body().includes(noVersion));
      assert.ok(ui.disabled());
      await act(async () => { pending.resolve([]); });
      assert.ok(ui.body().includes(noVersion));
      assert.ok(!ui.body().includes(versionsFailed));
      assert.ok(ui.disabled());
      assert.deepEqual(ui.methods(), [state, list, items]);
    } finally { await ui.close(); }
  });

  test(language + " a version error only retries that list and never auto-submits", async () => {
    setLanguage(language);
    const next = Promise.withResolvers<typeof versions>();
    const stub = new StubClient().reply(status).reply(files).fail(new Error("private error")).reply(next.promise);
    const ui = await mount(stub);
    try {
      assert.ok(ui.body().includes(versionsFailed));
      assert.ok(!ui.body().includes("private error"));
      assert.ok(ui.disabled());
      const click = ui.retry(retry);
      await act(async () => { click(); click(); });
      assert.ok(ui.disabled());
      assert.ok(!ui.body().includes(versionsFailed));
      await act(async () => { next.resolve(versions); });
      assert.equal(ui.selected(), "v1");
      assert.equal(ui.disabled(), false);
      await act(async () => { click(); });
      assert.deepEqual(ui.methods(), [state, list, items, items]);
      assert.deepEqual(ui.events, []);
    } finally { await ui.close(); }
  });

  test(language + " versions belonging only to a different file are a failed read", async () => {
    setLanguage(language);
    const ui = await mount(new StubClient().reply(status).reply(files)
      .reply([{ id: "unexpected-version", artifactId: "other", version: 4 }]));
    try {
      assert.ok(ui.body().includes(versionsFailed));
      assert.ok(!ui.body().includes("unexpected-version"));
      assert.ok(ui.disabled());
    } finally { await ui.close(); }
  });
}


test("an old retry button from another failed file cannot re-read the newly selected file", async () => {
  setLanguage("en");
  const stub = new StubClient().reply(status).reply([...files, { id: "second", name: "second.txt" }])
    .fail(new Error("first list")).fail(new Error("second list"))
    .reply([{ id: "second-v1", artifactId: "second", version: 1 }]);
  let view!: ReactTestRenderer;
  const retry = () => {
    const click = view.root.findAll(n => n.type === "button" && n.props.children === "Retry loading")[0]?.props.onClick;
    assert.ok(typeof click === "function");
    return click;
  };
  try {
    await act(async () => { view = create(<HistoryChannelStatus client={stub.asClient()} sessionId="task" />); });
    const obsolete = retry();
    await act(async () => {
      const change = view.root.findAllByType("select")[0]?.props.onChange;
      assert.ok(typeof change === "function");
      change({ target: { value: "second" } });
    });
    assert.equal(stub.calls.length, 4);
    const active = retry();
    await act(async () => { obsolete(); });
    assert.equal(stub.calls.length, 4, "a retired handler initiated a read for the current file");
    await act(async () => { active(); });
    assert.equal(stub.calls.length, 5);
    assert.equal(view.root.findAllByType("select")[1]?.props.value, "second-v1");
    assert.deepEqual(stub.calls.slice(2).map(c => [c.init.method ?? "GET", c.path]), [
      ["GET", "/api/sessions/task/artifacts/note/versions"],
      ["GET", "/api/sessions/task/artifacts/second/versions"],
      ["GET", "/api/sessions/task/artifacts/second/versions"],
    ]);
  } finally { await act(async () => view?.unmount()); }
});
