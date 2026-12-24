// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0 (the "License");

import assert from "node:assert/strict";
import React from "react";
import { createTest } from "../../../test/support/tagged/compat.mjs";
import { TEXT } from "../src/text.js";
import { HistoryChannelStatus } from "../src/views/HistoryChannelStatus.js";
import { act, create, type ReactTestRenderer } from "./support/dom-renderer.js";

const { test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64"] });

// Hold the transport even after abort so that a late error can race the replacement.
function transport(holdVersions: boolean) {
  const pending: { key: string; signal: AbortSignal | null | undefined; fail: () => void }[] = [];
  const client = {
    async request(path: string, init?: RequestInit) {
      if (path.endsWith("/research-history")) return { scopeId: "project:fixture", channels: [] };
      if (path.endsWith("/artifacts")) return [{ id: "a", name: "note.txt" }, { id: "b", name: "other.txt" }];
      if (!holdVersions && path.endsWith("/versions")) {
        return [1, 2].map(version => ({ id: "v" + version, artifactId: "a", version }));
      }
      const version = path.endsWith("/query") ? " " + JSON.parse(String(init?.body)).object.versionId : "";
      const key = (init?.method ?? "GET") + " " + path + version;
      return new Promise<never>((_, reject) => {
        pending.push({ key, signal: init?.signal, fail: () => reject(Object.assign(new Error("late"), { status: 503 })) });
      });
    },
  };
  return { client, pending };
}

for (const mode of ["query-version", "query-close", "query-session", "versions-file", "versions-unmount"] as const) {
  test("history aborts the superseded transport: " + mode, async context => {
    const previous = Object.getOwnPropertyDescriptor(globalThis, "IS_REACT_ACT_ENVIRONMENT");
    Object.defineProperty(globalThis, "IS_REACT_ACT_ENVIRONMENT", { configurable: true, writable: true, value: true });
    context.mock.timers.enable({ apis: ["setTimeout"] });
    const versions = mode.startsWith("versions-");
    const { client, pending } = transport(versions);
    const page = (id: string) => <main>{id && <HistoryChannelStatus client={client as never} sessionId={id} />}</main>;
    let view!: ReactTestRenderer;
    let unmounted = false;
    const submit = () => {
      const button = view.root.findAll(node =>
        node.type === "button" && node.props.children === TEXT.researchHistory.query)[0];
      assert.ok(button && !button.props.disabled, "expected an enabled query button");
      return button.props.onClick as () => void;
    };
    const keys = () => pending.map(item => item.key);
    const expected = [versions
      ? "GET /api/sessions/one/artifacts/a/versions"
      : "POST /api/sessions/one/research-history/query v2"];
    try {
      await act(async () => { view = create(page("one")); });
      const oldSubmit = versions ? undefined : submit();
      if (oldSubmit) await act(async () => { oldSubmit(); });
      assert.deepEqual(keys(), expected);
      const first = pending[0]!;
      assert.equal(first.signal?.aborted, false, "request must start with a live signal");
      await act(async () => {
        if (mode === "versions-unmount") {
          view.unmount();
          unmounted = true;
        } else if (mode === "query-close" || mode === "query-session") {
          view.update(page(mode === "query-close" ? "" : "two"));
        } else {
          const select = view.root.findAll(node => node.type === "select")[versions ? 0 : 1]!;
          const change = select.props.onChange as (event: { target: { value: string } }) => void;
          change({ target: { value: versions ? "b" : "v1" } });
        }
      });
      assert.equal(first.signal?.aborted, true, "the previous request is still live");
      if (mode === "versions-file") expected.push("GET /api/sessions/one/artifacts/b/versions");
      await act(async () => { oldSubmit?.(); });
      assert.deepEqual(keys(), expected, "an old handler must not dispatch again");
      if (mode === "query-version" || mode === "query-session") {
        await act(async () => { submit()(); });
        expected.push(mode === "query-version"
          ? "POST /api/sessions/one/research-history/query v1"
          : "POST /api/sessions/two/research-history/query v2");
      }
      assert.deepEqual(keys(), expected);
      if (expected.length > 1) assert.equal(pending[1]!.signal?.aborted, false);
      await act(async () => { first.fail(); });
      await act(async () => { context.mock.timers.tick(500); });
      assert.deepEqual(keys(), expected, "a late failure must not retry the old request");
      if (expected.length > 1) assert.equal(pending[1]!.signal?.aborted, false);
    } finally {
      await act(async () => {
        if (!unmounted) view?.unmount();
        for (const item of pending) item.fail();
      });
      context.mock.timers.reset();
      if (previous) Object.defineProperty(globalThis, "IS_REACT_ACT_ENVIRONMENT", previous);
      else Reflect.deleteProperty(globalThis, "IS_REACT_ACT_ENVIRONMENT");
    }
  });
}
