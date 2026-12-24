// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0
import assert from "node:assert/strict";
import React from "react";
import { createTest } from "../../../test/support/tagged/compat.mjs";
import { useLanguage } from "../src/app/use-language.js";
import { getLanguage, setLanguage, TEXT } from "../src/text.js";
import { EN } from "../src/text/en.js";
import { ZH } from "../src/text/zh.js";
import { EvolveMemoryCard } from "../src/views/evolve/EvolveMemoryCard.js";
import { StubClient } from "./api-stub.js";
import { act, create, type ReactTestRenderer } from "./support/dom-renderer.js";

const { test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64"] });
Object.defineProperty(globalThis, "IS_REACT_ACT_ENVIRONMENT", { configurable: true, writable: true, value: true });

test("Memory dictionaries expose matching keys, kinds and formatter arities", () => {
  for (const section of ["researchHistory", "researchCase", "caseNotes"] as const) {
    const en = EN[section] as Record<string, unknown>;
    const zh = ZH[section] as Record<string, unknown>;
    assert.deepEqual(Object.keys(en).sort(), Object.keys(zh).sort());
    for (const key of Object.keys(en)) {
      const a = en[key], b = zh[key];
      assert.equal(typeof a, typeof b, section + "." + key);
      if (typeof a === "function" && typeof b === "function") assert.equal(a.length, b.length, key);
      else assert.ok(typeof a === "string" && a.trim() && typeof b === "string" && b.trim(), key);
    }
  }
});

for (const mode of ["ready", "partial", "unavailable", "semantic"] as const) {
  test("the expanded card re-renders a completed retry without further requests: " + mode, async () => {
    const prior = getLanguage();
    setLanguage("zh-CN");
    const scopeId = "project:notes";
    const work = { scopeId, entries: [], counts: { failed: 1, pending: 0, building: 0, ready: 0 } };
    const ready = { ...work, counts: { ...work.counts, failed: 0, ready: 2 } };
    const reply = { scopeId, attempted: 2, ready: mode === "partial" ? 1 : 2, failed: mode === "partial" ? 1 : 0,
      unavailable: mode === "unavailable" ? "offline" : undefined,
      semantic: mode === "semantic" ? { attempted: 1, completed: 0, failed: 1 } : undefined };
    const stub = new StubClient().reply(work).reply({ scopeId, channels: [], nativeVerified: false, generation: 1 })
      .reply([]).reply(reply).reply(ready);
    const client = stub.asClient();
    function Host() {
      useLanguage();
      return <EvolveMemoryCard client={client} refreshToken={0} readOnly={false} sessionId="notes" />;
    }
    let view!: ReactTestRenderer;
    const node = (className: string) => view.root.findByProps({ className });
    const click = (className: string) => act(async () => {
      const action = node(className).props.onClick;
      assert.ok(typeof action === "function");
      action();
    });
    function verify() {
      assert.equal(node("evolve-memory-toggle").props["aria-expanded"], true);
      assert.ok(JSON.stringify(view.toJSON()).includes(TEXT.researchHistory.noArtifact));
      const expected = mode === "semantic" ? TEXT.researchCase.semanticPending(1)
        : mode === "unavailable" ? TEXT.researchCase.indexUnavailable("offline")
        : TEXT.researchCase.indexRetryDone(reply.ready, reply.failed);
      assert.equal(node("case-index-outcome").props.children, expected);
      assert.deepEqual(stub.calls.map(c => c.init.method ?? "GET"), ["GET", "GET", "GET", "POST", "GET"]);
    }
    try {
      await act(async () => { view = create(<Host />); });
      await click("evolve-memory-toggle");
      await click("case-index-retry");
      verify();
      await act(async () => { setLanguage("en"); });
      verify();
      await act(async () => { setLanguage("zh-CN"); });
      verify();
    } finally {
      await act(async () => { view?.unmount(); });
      setLanguage(prior);
    }
  });
}
