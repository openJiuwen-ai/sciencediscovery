// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0 (the "License");

// Component-only checks. The parent records open attempts but does not
// confirm a successful navigation until the matching detail is mounted.
import assert from "node:assert/strict";
import React from "react";
import { createTest } from "../../../test/support/tagged/compat.mjs";
import { ApiRequestError } from "../src/api/client.js";
import { TEXT } from "../src/text.js";
import { ResearchPackage } from "../src/views/ResearchPackage.js";
import { act, create } from "./support/dom-renderer.js";

const { test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64"] });
const createdAt = "2026-01-01T00:00:00.000Z";
function detail(id: string, operationId = "op-" + id) {
  return { id, title: id, projectId: "p", messages: [], researchSnapshot: {
    operationId, state: "ready", createdAt, sessionIds: [id], packageChecksum: "demo",
    role: id === "A" ? "imported_snapshot" : "research_copy", continuationAvailable: id === "A",
  } };
}

for (const fault of [404, 410, 403, 503, "mismatch", "timeout", "switch", "opened"] as const) {
  test("retry an unopened destination after " + fault, async context => {
    const globals = globalThis as { document?: unknown; IS_REACT_ACT_ENVIRONMENT?: boolean };
    const oldDoc = Object.getOwnPropertyDescriptor(globals, "document");
    const oldAct = Object.getOwnPropertyDescriptor(globals, "IS_REACT_ACT_ENVIRONMENT");
    const posts: string[] = [], opens: string[] = [], unexpected: string[] = [];
    let reads = 0, release!: () => void;
    const held = new Promise<void>(done => { release = done; });
    const client = {
      async request(path: string, init?: RequestInit) {
        if (init?.method === "POST" && path === "/api/sessions/A/research-continuations") {
          posts.push(JSON.parse(String(init.body)).requestId);
          const target = new Set(posts).size === 1 ? "first" : "second";
          return { state: "ready", entrySessionId: target, sourceSessionId: "A", id: "op-" + target, createdAt };
        }
        if ((init?.method ?? "GET") === "GET" && path === "/api/sessions/first") {
          if (++reads === 1) {
            if (typeof fault === "number") throw new ApiRequestError("synthetic refusal", fault);
            if (fault === "mismatch") return detail("first", "unrelated");
            await held;
            if (fault === "opened") throw new ApiRequestError("late missing", 404);
          }
          return detail("first");
        }
        unexpected.push(path);
        throw new Error("unexpected request");
      },
    };
    let view!: ReturnType<typeof create>;
    context.after(async () => {
      try {
        await act(async () => { view?.unmount(); release(); });
        assert.deepEqual(unexpected, []);
      } finally {
        context.mock.timers.reset();
        if (oldDoc) Object.defineProperty(globals, "document", oldDoc);
        else delete globals.document;
        if (oldAct) Object.defineProperty(globals, "IS_REACT_ACT_ENVIRONMENT", oldAct);
        else delete globals.IS_REACT_ACT_ENVIRONMENT;
      }
    });
    context.mock.timers.enable({ apis: ["setTimeout"] });
    globals.IS_REACT_ACT_ENVIRONMENT = true;
    globals.document = { activeElement: null, addEventListener() {}, removeEventListener() {},
      querySelector: () => null, querySelectorAll: () => [] };
    const panel = (id: string) => <ResearchPackage client={client as never} projects={[]}
      detail={detail(id) as never} onRefresh={async () => {}} onOpen={target => opens.push(target)} />;
    const show = (id: string) => act(async () => { view.update(panel(id)); });
    const control = () => view.root.findAll(node =>
      node.type === "button" && node.props.children === TEXT.researchPackage.continue)[0]!;
    const click = () => act(async () => {
      const button = control();
      assert.equal(button.props.disabled, false);
      (button.props.onClick as () => void)();
    });
    await act(async () => { view = create(panel("A")); });
    await click();
    assert.deepEqual(opens, ["first"]);
    assert.equal(reads, 0);
    await click();
    assert.equal(reads, 1);
    if (fault === "timeout" || fault === "switch" || fault === "opened") {
      assert.equal(control().props.disabled, true);
      if (fault === "timeout") await act(async () => { context.mock.timers.tick(60_000); });
      else {
        await show(fault === "opened" ? "first" : "elsewhere");
        await show("A");
      }
      await act(async () => { release(); });
    }
    assert.equal(control().props.disabled, false, "recovery left the source locked");
    assert.deepEqual(opens, ["first"], "failed or stale verification navigated");
    assert.equal(posts.length, 1, "recovery created a second copy without a new gesture");
    if (fault === 404 || fault === 410) {
      assert.ok(JSON.stringify(view.toJSON()).includes(TEXT.researchPackage.copyMissing));
    }
    await click();
    if (fault === 404 || fault === 410 || fault === "opened") {
      assert.equal(new Set(posts).size, 2, "retired operation was replayed");
      assert.deepEqual(opens, ["first", "second"]);
    } else {
      assert.equal(posts.length, 1);
      assert.deepEqual(opens, ["first", "first"]);
    }
  });
}
