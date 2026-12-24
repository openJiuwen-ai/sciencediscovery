// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0
import assert from "node:assert/strict";
import React from "react";
import { createTest } from "../../../test/support/tagged/compat.mjs";
import type { ResearchHistoryQuery, ResearchHistoryStatus } from "../src/api/research-history.js";
import { TEXT } from "../src/text.js";
import { EvolveMemoryCard } from "../src/views/evolve/EvolveMemoryCard.js";
import { StubClient } from "./api-stub.js";
import { act, create, type ReactTestInstance, type ReactTestRenderer } from "./support/dom-renderer.js";

const { test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64"] });
Object.defineProperty(globalThis, "IS_REACT_ACT_ENVIRONMENT", { configurable: true, writable: true, value: true });

const scopeId = "project:example";
const index = { scopeId, counts: { ready: 1, pending: 0, building: 0, failed: 0 }, entries: [] };
const file = { id: "note", name: "note.txt" };
const version = { id: "version-1", version: 1, artifactId: file.id };
const status = (reason: string): ResearchHistoryStatus => ({
  scopeId, generation: 1, nativeVerified: false, channels: [{ channel: "sequence", status: "closed", reason }],
});
const answer = (reason: string): ResearchHistoryQuery => ({
  scopeId, object: { versionId: version.id }, nativeVerified: false, hits: [],
  channels: [{ channel: "sequence", status: "closed", reason, rejected: 0, hits: [] }],
});
const base = "/api/sessions/task/";
const opening = ["GET " + base + "research-cases/index", "GET " + base + "research-history", "GET " + base + "artifacts"];
const loaded = [...opening, "GET " + base + "artifacts/note/versions"];
const queried = [...loaded, "POST " + base + "research-history/query"];

async function click(button: ReactTestInstance) {
  assert.equal(button.type, "button");
  assert.notEqual(button.props.disabled, true);
  const handler = button.props.onClick;
  assert.ok(typeof handler === "function");
  // Let the component start the request without waiting for its eventual reply.
  await act(async () => { handler(); });
}

async function mount(stub: StubClient) {
  let view!: ReactTestRenderer;
  await act(async () => {
    view = create(<EvolveMemoryCard client={stub.asClient()} sessionId="task" refreshToken={0} readOnly={false} />);
  });
  const toggle = () => view.root.findByProps({ className: "evolve-memory-toggle" });
  const requests = () => stub.calls.map(({ init, path }) => (init.method ?? "GET") + " " + path);
  const rendered = () => JSON.stringify(view.toJSON());
  assert.equal(toggle().props["aria-expanded"], false);
  assert.deepEqual(requests(), []);
  return {
    requests, rendered,
    async expand() {
      await click(toggle());
      assert.equal(toggle().props["aria-expanded"], true);
    },
    async collapse() {
      await click(toggle());
      assert.equal(toggle().props["aria-expanded"], false);
      assert.equal(view.root.findAllByProps({ className: "evolve-memory-body" }).length, 0);
    },
    async query() {
      const buttons = view.root.findAllByType("button").filter(node => node.props.children === TEXT.researchHistory.query);
      assert.equal(buttons.length, 1);
      await click(buttons[0]!);
    },
    close: () => act(async () => { view.unmount(); }),
  };
}

for (const outcome of ["success", "failure"] as const) {
  test("a late history query " + outcome + " leaves the reopened Memory card untouched", async () => {
    const pending = Promise.withResolvers<ResearchHistoryQuery>();
    // Both opens use the same client, session, artifact and version. Only the
    // card lifetime separates the two replies.
    const stub = new StubClient()
      .reply(index).reply(status("first-panel")).reply([file]).reply([version]).reply(pending.promise)
      .reply(index).reply(status("second-panel")).reply([file]).reply([version]).reply(answer("current-answer"));
    const card = await mount(stub);
    try {
      await card.expand();
      assert.deepEqual(card.requests(), loaded);
      await card.query();
      assert.deepEqual(card.requests(), queried);
      await card.collapse();
      assert.deepEqual(card.requests(), queried);
      await card.expand();
      assert.deepEqual(card.requests(), [...queried, ...loaded]);
      assert.ok(!card.rendered().includes("first-panel"));
      await card.query();
      assert.deepEqual(card.requests(), [...queried, ...queried]);
      const current = card.rendered();
      assert.ok(current.includes("second-panel"));
      assert.ok(current.includes("current-answer"));
      assert.ok(!current.includes(TEXT.researchHistory.queryFailed));
      await act(async () => {
        if (outcome === "success") pending.resolve(answer("obsolete-answer"));
        else pending.reject(new Error("obsolete error"));
      });
      assert.equal(card.rendered(), current, "no stale results, errors or changes to the new controls");
      assert.deepEqual(card.requests(), [...queried, ...queried]);
    } finally {
      await card.close();
    }
  });
}

for (const first of ["status", "files"] as const) {
  test("old Memory reads cannot select a file or start a version read after reopen, " + first + " first", async () => {
    const oldStatus = Promise.withResolvers<ResearchHistoryStatus>();
    const oldFiles = Promise.withResolvers<typeof file[]>();
    const stub = new StubClient()
      .reply(index).reply(oldStatus.promise).reply(oldFiles.promise)
      .reply(index).reply(status("active-status")).reply([file]).reply([version]);
    const card = await mount(stub);
    try {
      await card.expand();
      assert.deepEqual(card.requests(), opening);
      await card.collapse();
      assert.deepEqual(card.requests(), opening);
      await card.expand();
      const current = card.rendered();
      assert.ok(current.includes("active-status"));
      assert.ok(current.includes("note.txt"));
      assert.deepEqual(card.requests(), [...opening, ...loaded]);
      const resolve = {
        status: () => oldStatus.resolve(status("obsolete-status")),
        files: () => oldFiles.resolve([{ id: "obsolete", name: "obsolete.txt" }]),
      };
      for (const release of first === "status" ? [resolve.status, resolve.files] : [resolve.files, resolve.status]) {
        await act(async () => { release(); });
        assert.equal(card.rendered(), current);
        assert.deepEqual(card.requests(), [...opening, ...loaded], "only the current file may cause a version GET");
      }
    } finally {
      await card.close();
    }
  });
}
