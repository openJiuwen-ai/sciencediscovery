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

/**
 * T09: the case index's status line.
 *
 * Two things must hold. Every unfinished state must be distinguishable from a
 * finished one — otherwise a reader cannot tell "nothing to do" from "not done" —
 * and no failure may read as though the cases themselves were lost, because they
 * were saved before the index ever ran.
 */

import { createTest } from "../../../test/support/tagged/compat.mjs";
const { describe, it } = createTest(import.meta.url, {
  tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64"],
});
import assert from "node:assert/strict";

import React from "react";

import { caseIndexWork, readCaseIndexStatus, retryCaseIndex, type CaseIndexScopeStatus } from "../src/api/case-index.js";
import { setLanguage, TEXT } from "../src/text.js";
import { caseIndexSummary, CaseIndexStatus } from "../src/views/CaseIndexStatus.js";
import { StubClient } from "./api-stub.js";
import { act, create, type ReactTestRenderer } from "./support/dom-renderer.js";

Object.defineProperty(globalThis, "IS_REACT_ACT_ENVIRONMENT", { configurable: true, writable: true, value: true });

function clickHandler(value: unknown): () => void {
  assert.ok(typeof value === "function", "expected an enabled click handler");
  return () => { value(); };
}

async function flush(): Promise<void> {
  await act(async () => { await Promise.resolve(); });
}

const status = (counts: Partial<CaseIndexScopeStatus["counts"]>, extra: Partial<CaseIndexScopeStatus> = {})
  : CaseIndexScopeStatus => ({
  scopeId: "project:p1",
  counts: { pending: 0, building: 0, ready: 0, failed: 0, ...counts },
  entries: [],
  ...extra,
});

describe("the case index status line", () => {
  it("asks the server for the scope of the session it was given", async () => {
    const stub = new StubClient().reply(status({ ready: 2 }));
    await readCaseIndexStatus(stub.asClient(), "s-1");
    assert.equal(stub.calls[0]!.path, "/api/sessions/s-1/research-cases/index");
    await retryCaseIndex(stub.asClient(), "s-1");
    assert.equal(stub.calls[1]!.path, "/api/sessions/s-1/research-cases/index/retry");
    assert.equal(stub.calls[1]!.init.method, "POST");
  });

  it("counts unfinished work without counting ready entries", () => {
    assert.equal(caseIndexWork(status({ ready: 5 })), 0);
    assert.equal(caseIndexWork(status({ ready: 5, pending: 2 })), 2);
    assert.equal(caseIndexWork(status({ failed: 1, building: 1 })), 2);
  });

  it("names every state apart, and never calls an unfinished one done", () => {
    setLanguage("zh-CN");
    assert.equal(caseIndexSummary(status({}), false), TEXT.researchCase.indexIdle);
    assert.equal(caseIndexSummary(status({ ready: 3 }), false), TEXT.researchCase.indexReady(3));
    assert.equal(caseIndexSummary(status({ pending: 2 }), false), TEXT.researchCase.indexPending(2));
    assert.equal(caseIndexSummary(status({ building: 1 }), false), TEXT.researchCase.indexBuilding(1));
    assert.equal(caseIndexSummary(status({ failed: 4 }), false), TEXT.researchCase.indexFailed(4));
    assert.equal(caseIndexSummary(status({ ready: 1 }), true), TEXT.researchCase.indexDisabled);
    assert.equal(caseIndexSummary(status({ ready: 1 }, { unavailable: "disk full" }), false),
      TEXT.researchCase.indexUnavailable("disk full"));
  });

  it("reports a failure before a backlog, because only the failure needs action", () => {
    setLanguage("zh-CN");
    assert.equal(caseIndexSummary(status({ failed: 1, pending: 9 }), false),
      TEXT.researchCase.indexFailed(1));
  });

  it("says the index did not take part rather than that nothing was found", async () => {
    setLanguage("zh-CN");
    const stub = new StubClient().reply(status({}, { unavailable: "index unreachable" }));
    let view!: ReactTestRenderer;
    await act(async () => {
      view = create(<CaseIndexStatus client={stub.asClient()} sessionId="s-1" />);
    });
    try {
      await flush();
      const html = JSON.stringify(view.toJSON());
      assert.ok(html.includes(TEXT.researchCase.indexUnavailable("index unreachable")));
      // Nothing here may imply the cases are gone.
      assert.ok(!html.includes(TEXT.researchCase.indexIdle));
      assert.ok(!html.includes("0 条案例已建索引"));
    } finally {
      await act(async () => view.unmount());
    }
  });

  it("offers a retry while work remains and reports what the retry did", async () => {
    setLanguage("zh-CN");
    const stub = new StubClient()
      .reply(status({ pending: 2 }))
      .reply({ scopeId: "project:p1", attempted: 2, ready: 2, failed: 0 })
      .reply(status({ ready: 2 }));
    let view!: ReactTestRenderer;
    await act(async () => {
      view = create(<CaseIndexStatus client={stub.asClient()} sessionId="s-1" />);
    });
    try {
      await flush();
      const tree = view.toJSON();
      const html = JSON.stringify(tree);
      assert.ok(html.includes(TEXT.researchCase.indexRetry));
      assert.ok(html.includes(TEXT.researchCase.indexPending(2)));

      // Press the retry the panel drew.
      const button = view.root.findAll((node) => node.type === "button"
        && JSON.stringify(node.props.children).includes(TEXT.researchCase.indexRetry))[0];
      assert.ok(button, "a retry must be reachable while entries are unfinished");
      await act(async () => { clickHandler(button.props.onClick)(); });
      await flush();
      assert.ok(JSON.stringify(view.toJSON()).includes(TEXT.researchCase.indexRetryDone(2, 0)));
      assert.equal(stub.calls[1]!.init.method, "POST");
    } finally {
      await act(async () => view.unmount());
    }
  });

  it("shows nothing at all when the deployment has the index switched off", async () => {
    const stub = new StubClient();
    let view!: ReactTestRenderer;
    await act(async () => {
      view = create(<CaseIndexStatus client={stub.asClient()} sessionId="s-1" disabled />);
    });
    try {
      await flush();
      assert.equal(view.toJSON(), null);
      assert.deepEqual(stub.calls, []);
    } finally {
      await act(async () => view.unmount());
    }
  });

  it("names every retrieval channel, so a miss can be explained", async () => {
    setLanguage("zh-CN");
    const stub = new StubClient().reply(status({ ready: 1 }, { backends: [
      { name: "keyword", enabled: true },
      { name: "index", enabled: true },
      { name: "semantic", enabled: true, unavailable: "connection refused", model: "bge-small-en-v1.5" },
    ] }));
    let view!: ReactTestRenderer;
    await act(async () => {
      view = create(<CaseIndexStatus client={stub.asClient()} sessionId="s-1" />);
    });
    try {
      await flush();
      const html = JSON.stringify(view.toJSON());
      assert.ok(html.includes(TEXT.researchCase.backendKeyword));
      assert.ok(html.includes(TEXT.researchCase.backendIndex));
      assert.ok(html.includes(TEXT.researchCase.backendSemantic));
      // A configured-but-broken channel says so, and names the model it expected.
      assert.ok(html.includes(TEXT.researchCase.backendDown("connection refused")));
      assert.ok(html.includes(TEXT.researchCase.backendModel("bge-small-en-v1.5")));
    } finally {
      await act(async () => view.unmount());
    }
  });

  it("keeps the last reading when a re-read fails instead of blanking the panel", async () => {    setLanguage("zh-CN");
    const stub = new StubClient().reply(status({ ready: 7 })).fail(new Error("offline"));
    let view!: ReactTestRenderer;
    await act(async () => {
      view = create(<CaseIndexStatus client={stub.asClient()} sessionId="s-1" />);
    });
    try {
      await flush();
      assert.ok(JSON.stringify(view.toJSON()).includes(TEXT.researchCase.indexReady(7)));
    } finally {
      await act(async () => view.unmount());
    }
  });

  it("does not schedule a status read when a retry resolves after switching to ordinary chat", async () => {
    const retry = Promise.withResolvers<{ ready: number; failed: number }>();
    const stub = new StubClient().reply(status({ failed: 1 })).reply(retry.promise);
    let view!: ReactTestRenderer;
    await act(async () => { view = create(<CaseIndexStatus client={stub.asClient()} sessionId="task" />); });
    try {
      await act(async () => { clickHandler(view.root.findByType("button").props.onClick)(); });
      assert.equal(stub.calls[1]?.init.method, "POST");
      await act(async () => { view.update(<div>ordinary chat</div>); });
      await act(async () => { retry.resolve({ ready: 1, failed: 0 }); });
      assert.deepEqual(stub.calls.map((call) => call.init.method ?? "GET"), ["GET", "POST"]);
    } finally {
      await act(async () => view.unmount());
    }
  });

  it("keeps a late retry from unlocking the replacement session's retry", async () => {
    const first = Promise.withResolvers<unknown>();
    const second = Promise.withResolvers<unknown>();
    const stub = new StubClient().reply(status({ failed: 1 })).reply(first.promise)
      .reply(status({ failed: 2 })).reply(second.promise).reply(status({ ready: 2 }));
    let view!: ReactTestRenderer;
    await act(async () => { view = create(<CaseIndexStatus client={stub.asClient()} sessionId="first" />); });
    try {
      await act(async () => { clickHandler(view.root.findByType("button").props.onClick)(); });
      await act(async () => { view.update(<CaseIndexStatus client={stub.asClient()} sessionId="second" />); });
      assert.equal(view.root.findByType("button").props.disabled, false);
      await act(async () => { clickHandler(view.root.findByType("button").props.onClick)(); });
      await act(async () => { first.resolve({ ready: 1, failed: 0 }); });
      assert.equal(view.root.findByType("button").props.disabled, true);
      assert.equal(stub.calls.length, 4);
      await act(async () => { second.resolve({ ready: 2, failed: 0 }); });
      assert.equal(stub.calls.length, 5);
      assert.equal(stub.calls[4]?.path, "/api/sessions/second/research-cases/index");
      assert.ok(JSON.stringify(view.toJSON()).includes(TEXT.researchCase.indexReady(2)));
    } finally {
      await act(async () => view.unmount());
    }
  });

  it("submits one retry per gesture and still refreshes a mounted panel", async () => {
    const retry = Promise.withResolvers<unknown>();
    const stub = new StubClient().reply(status({ failed: 1 })).reply(retry.promise).reply(status({ ready: 1 }));
    let view!: ReactTestRenderer;
    await act(async () => { view = create(<CaseIndexStatus client={stub.asClient()} sessionId="task" />); });
    try {
      const click = clickHandler(view.root.findByType("button").props.onClick);
      await act(async () => { click(); click(); });
      assert.equal(stub.calls.filter((call) => call.init.method === "POST").length, 1);
      await act(async () => { retry.resolve({ ready: 1, failed: 0 }); });
      assert.deepEqual(stub.calls.map((call) => call.init.method ?? "GET"), ["GET", "POST", "GET"]);
      assert.ok(JSON.stringify(view.toJSON()).includes(TEXT.researchCase.indexReady(1)));
    } finally {
      await act(async () => view.unmount());
    }
  });
});
