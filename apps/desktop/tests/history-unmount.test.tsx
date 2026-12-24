// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0 (the "License");

import assert from "node:assert/strict";
import React from "react";
import { createTest } from "../../../test/support/tagged/compat.mjs";
import { HistoryChannelStatus } from "../src/views/HistoryChannelStatus.js";
import { act, create, type ReactTestRenderer } from "./support/dom-renderer.js";

const { test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64"] });
const status = "/api/sessions/old/research-history";
const artifacts = "/api/sessions/old/artifacts";

for (const mode of ["ordinary", "stay"] as const) {
  test("history reads after both 503s but before the retry deadline: " + mode, async context => {
    const previous = Object.getOwnPropertyDescriptor(globalThis, "IS_REACT_ACT_ENVIRONMENT");
    Object.defineProperty(globalThis, "IS_REACT_ACT_ENVIRONMENT", { configurable: true, writable: true, value: true });
    context.mock.timers.enable({ apis: ["setTimeout"] });
    let view!: ReactTestRenderer;
    const reads = new Map<string, number>();
    const client = {
      async request(path: string, init?: RequestInit) {
        const key = (init?.method ?? "GET") + " " + path;
        const count = (reads.get(key) ?? 0) + 1;
        reads.set(key, count);
        if (count === 1) throw Object.assign(new Error("starting"), { status: 503 });
        return path === status ? { scopeId: "project:fixture", channels: [] } : [];
      },
    };
    const page = (active: boolean) => <main>{active
      ? <HistoryChannelStatus client={client as never} sessionId="old" />
      : <p>Ordinary conversation</p>}</main>;
    const expectReads = (n: number) => assert.deepEqual(reads, new Map([["GET " + status, n], ["GET " + artifacts, n]]));
    const advance = (ms: number) => act(async () => { context.mock.timers.tick(ms); });
    try {
      await act(async () => { view = create(page(true)); });
      expectReads(1);
      // Both rejections have settled. Exercise expiry during the sleep,
      // unlike an unmount while the first transport reads are still pending.
      await advance(49);
      expectReads(1);
      if (mode === "ordinary") await act(async () => { view.update(page(false)); });
      await advance(1);
      expectReads(mode === "stay" ? 2 : 1);
      await advance(5000);
      expectReads(mode === "stay" ? 2 : 1);
      assert.equal(view.root.findAllByProps({ className: "history-channel-status" }).length, mode === "stay" ? 1 : 0);
    } finally {
      await act(async () => view?.unmount());
      context.mock.timers.reset();
      if (previous) Object.defineProperty(globalThis, "IS_REACT_ACT_ENVIRONMENT", previous);
      else Reflect.deleteProperty(globalThis, "IS_REACT_ACT_ENVIRONMENT");
    }
  });
}
