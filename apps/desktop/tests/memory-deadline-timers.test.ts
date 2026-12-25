// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0
import assert from "node:assert/strict";
import { createTest } from "../../../test/support/tagged/compat.mjs";
import { readMemoryMetadata } from "../src/views/memory-metadata.js";

const { test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64"] });

test("owner cancellation clears both startup and deadline timers, and success leaves none behind", async () => {
  const original = globalThis.setTimeout;
  const clear = globalThis.clearTimeout;
  const live = new Map<ReturnType<typeof original>, number>();
  Object.assign(globalThis, {
    setTimeout(fn: () => void, ms: number) {
      const id = original(fn, ms);
      live.set(id, ms);
      return id;
    },
    clearTimeout(id: ReturnType<typeof original>) {
      live.delete(id);
      clear(id);
    },
  });
  const owner = new AbortController();
  try {
    assert.equal(await readMemoryMetadata(owner.signal, async () => 7), 7);
    assert.deepEqual([...live.values()], []);
    const starting = readMemoryMetadata(owner.signal, async () => {
      throw Object.assign(new Error("fixture"), { status: 503 });
    }, { retryStartup: true });
    await Promise.resolve();
    assert.deepEqual([...live.values()].sort((a,b) => a-b), [50, 15000]);
    owner.abort();
    assert.deepEqual([...live.values()], []);
    await assert.rejects(starting, { name: "AbortError" });
    let calls = 0;
    await assert.rejects(readMemoryMetadata(owner.signal, async () => ++calls), { name: "AbortError" });
    assert.equal(calls, 0);
    assert.deepEqual([...live.values()], []);
  } finally {
    for (const id of live.keys()) clear(id);
    Object.assign(globalThis, { setTimeout: original, clearTimeout: clear });
  }
});

test("a rejected authorization read is not repeated", async () => {
  const owner = new AbortController();
  let calls = 0;
  const denied = Object.assign(new Error("denied"), { status: 403 });
  await assert.rejects(readMemoryMetadata(owner.signal, async () => {
    calls++;
    throw denied;
  }, { retryStartup: true }), (error: unknown) => error === denied);
  assert.equal(calls, 1);
  assert.equal(owner.signal.aborted, false);
});
