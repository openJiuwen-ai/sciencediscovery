// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0 (the "License");
import { test } from "node:test";
import assert from "node:assert/strict";
import { canStreamExport, writeExportStream, type ExportShellBridge } from "../src/app/export-bridge.js";
import { readResearchPackageBlob, ResearchPackageDownloadStalledError, withResearchPackageIdleTimeout } from "../src/api/research-package-stream.js";

function streamOf(chunks: number[][]): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(new Uint8Array(chunk));
      controller.close();
    },
  });
}

function recordingBridge(failAt?: number) {
  const events: string[] = [];
  const bytes: number[] = [];
  let chunks = 0;
  const bridge: ExportShellBridge = {
    saveDialog: async () => ({ canceled: true, token: null }),
    write: async () => ({ ok: true }),
    streamBegin: async () => { events.push("begin"); return { ok: true }; },
    streamChunk: async (_token, data) => {
      chunks += 1;
      if (failAt === chunks) throw new Error("disk full");
      events.push(`chunk:${data.byteLength}`);
      bytes.push(...new Uint8Array(data));
      return { ok: true };
    },
    streamEnd: async () => { events.push("end"); return { ok: true }; },
    streamAbort: async () => { events.push("abort"); return { ok: true }; },
    showInFolder: async () => ({ ok: true }),
    downloadsDir: async () => "",
  };
  return { bridge, events, bytes };
}

test("the archive crosses the shell boundary chunk by chunk", async () => {
  // #1211 F2: the shell used to receive one ArrayBuffer holding the whole archive.
  const { bridge, events, bytes } = recordingBridge();
  await writeExportStream(bridge, "token-1", streamOf([[1, 2], [3, 4, 5]]), { recordId: "r1" });
  assert.deepEqual(events, ["begin", "chunk:2", "chunk:3", "end"]);
  assert.deepEqual(bytes, [1, 2, 3, 4, 5]);
});

test("a continuous download can exceed the idle timeout budget", async () => {
  const encoder = new TextEncoder();
  const body = new ReadableStream<Uint8Array>({
    async start(controller) {
      for (const part of ["one", "two", "three", "four"]) {
        controller.enqueue(encoder.encode(part));
        await new Promise((resolve) => setTimeout(resolve, 8));
      }
      controller.close();
    },
  });
  const response = withResearchPackageIdleTimeout(new Response(body), 15);
  assert.equal(await response.text(), "onetwothreefour");
});

test("a failed chunk aborts the destination and cancels the response body", async () => {
  // #1216 F3: releasing the lock only unlocks; the server keeps producing into a body
  // nobody reads, so the failure path has to cancel it.
  const { bridge, events } = recordingBridge(2);
  const reads: string[] = [];
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new Uint8Array([1]));
      controller.enqueue(new Uint8Array([2]));
    },
    cancel: () => { reads.push("cancel"); },
  });
  await assert.rejects(writeExportStream(bridge, "token-1", body), /disk full/);
  assert.deepEqual(events, ["begin", "chunk:1", "abort"], "no end after a failure");
  assert.deepEqual(reads, ["cancel"], "the response body is cancelled");
});

test("a retired visit stops before the next chunk or end and aborts once", async () => {
  for (const hold of ["begin", "body", "chunk"] as const) {
    const events: string[] = [];
    const gate = Promise.withResolvers<void>();
    let live = true;
    const bridge: ExportShellBridge = {
      saveDialog: async () => ({ canceled: true, token: null }),
      write: async () => ({ ok: true }),
      streamBegin: async () => {
        events.push("begin");
        if (hold === "begin") await gate.promise;
        return { ok: true };
      },
      streamChunk: async () => {
        events.push("chunk");
        if (hold === "chunk") await gate.promise;
        return { ok: true };
      },
      streamEnd: async () => { events.push("end"); return { ok: true }; },
      streamAbort: async () => { events.push("abort"); return { ok: true }; },
      showInFolder: async () => ({ ok: true }),
      downloadsDir: async () => "",
    };
    const body = new ReadableStream<Uint8Array>({
      async start(controller) {
        if (hold === "body") await gate.promise;
        controller.enqueue(new Uint8Array([1, 2]));
        controller.close();
      },
    });
    const pending = writeExportStream(bridge, "token-1", body, { recordId: "r1" }, () => live);
    if (hold === "begin") {
      while (!events.includes("begin")) await Promise.resolve();
    } else if (hold === "chunk") {
      while (!events.includes("chunk")) await Promise.resolve();
    } else {
      while (!events.includes("begin")) await Promise.resolve();
    }
    live = false;
    gate.resolve();
    await assert.rejects(pending, (reason: unknown) => reason instanceof DOMException && reason.name === "AbortError");
    assert.equal(events.includes("end"), false, `${hold} must not finish a retired destination`);
    assert.equal(events.filter((event) => event === "abort").length, 1, `${hold} abort once`);
    if (hold !== "chunk") assert.equal(events.includes("chunk"), false, `${hold} must not write a later chunk`);
  }
});

test("an abort cancels a hung first read that ignores the signal", { timeout: 1_000 }, async () => {
  const events: string[] = [];
  const cancels: string[] = [];
  const ctrl = new AbortController();
  const bridge: ExportShellBridge = {
    saveDialog: async () => ({ canceled: true, token: null }),
    write: async () => ({ ok: true }),
    streamBegin: async () => { events.push("begin"); return { ok: true }; },
    streamChunk: async () => { events.push("chunk"); return { ok: true }; },
    streamEnd: async () => { events.push("end"); return { ok: true }; },
    streamAbort: async () => { events.push("abort"); return { ok: true }; },
    showInFolder: async () => ({ ok: true }),
    downloadsDir: async () => "",
  };
  const body = new ReadableStream<Uint8Array>({
    start() {},
    cancel: () => { cancels.push("cancel"); },
  });
  const pending = writeExportStream(bridge, "token-1", body, { recordId: "r1" }, () => !ctrl.signal.aborted, ctrl.signal);
  while (!events.includes("begin")) await Promise.resolve();
  await new Promise((resolve) => setTimeout(resolve, 20));
  ctrl.abort();
  await assert.rejects(pending, (reason: unknown) => reason instanceof DOMException && reason.name === "AbortError");
  assert.deepEqual(cancels, ["cancel"], "the hung body is cancelled without waiting for a chunk");
  assert.deepEqual(events, ["begin", "abort"]);
});

test("a blocked body cancel still aborts an uncommitted destination once", { timeout: 1_000 }, async () => {
  const events: string[] = [];
  const gate = Promise.withResolvers<void>();
  const seen = Promise.withResolvers<void>();
  const ctrl = new AbortController();
  const bridge: ExportShellBridge = {
    saveDialog: async () => ({ canceled: true, token: null }),
    write: async () => ({ ok: true }),
    streamBegin: async () => { events.push("begin"); return { ok: true }; },
    streamChunk: async () => {
      events.push("chunk");
      seen.resolve();
      await new Promise((resolve) => setTimeout(resolve, 5));
      throw new DOMException("Stopped", "AbortError");
    },
    streamEnd: async () => { events.push("end"); return { ok: true }; },
    streamAbort: async () => { events.push("abort"); return { ok: true }; },
    showInFolder: async () => ({ ok: true }),
    downloadsDir: async () => "",
  };
  const body = new ReadableStream<Uint8Array>({
    start(controller) { controller.enqueue(new Uint8Array([7])); },
    cancel: () => gate.promise,
  });
  const pending = writeExportStream(bridge, "token-1", body, { recordId: "r1" }, () => !ctrl.signal.aborted, ctrl.signal)
    .then(() => "completed", (reason: unknown) => reason);
  await seen.promise;
  ctrl.abort();
  await new Promise((resolve) => setTimeout(resolve, 45));
  assert.equal(events.filter((event) => event === "abort").length, 1, "abort before the blocked cancel is released");
  gate.resolve();
  const reason = await pending;
  assert.ok(reason instanceof DOMException && reason.name === "AbortError");
  assert.equal(events.filter((event) => event === "abort").length, 1, "abort after the blocked cancel is released");
  assert.equal(events.includes("end"), false);
});

test("an abort during streamEnd keeps the committed destination", { timeout: 1_000 }, async () => {
  const events: string[] = [];
  const gate = Promise.withResolvers<void>();
  const seen = Promise.withResolvers<void>();
  const ctrl = new AbortController();
  const bridge: ExportShellBridge = {
    saveDialog: async () => ({ canceled: true, token: null }),
    write: async () => ({ ok: true }),
    streamBegin: async () => { events.push("begin"); return { ok: true }; },
    streamChunk: async () => { events.push("chunk"); return { ok: true }; },
    streamEnd: async () => { events.push("end"); seen.resolve(); await gate.promise; return { ok: true }; },
    streamAbort: async () => { events.push("abort"); return { ok: true }; },
    showInFolder: async () => ({ ok: true }),
    downloadsDir: async () => "",
  };
  const pending = writeExportStream(bridge, "token-1", streamOf([[7]]), { recordId: "r1" }, () => !ctrl.signal.aborted, ctrl.signal);
  await seen.promise;
  ctrl.abort();
  await new Promise((resolve) => setTimeout(resolve, 45));
  assert.equal(events.filter((event) => event === "abort").length, 0, "abort is withheld while the destination is committing");
  gate.resolve();
  await pending;
  assert.deepEqual(events, ["begin", "chunk", "end"]);
});

test("a call without a signal still saves in the background", async () => {
  const { bridge, events, bytes } = recordingBridge();
  await writeExportStream(bridge, "token-1", streamOf([[9, 8]]), { recordId: "bg" });
  assert.deepEqual(events, ["begin", "chunk:2", "end"]);
  assert.deepEqual(bytes, [9, 8]);
});

test("a shell without the streaming channels is refused rather than silently buffered", async () => {
  const legacy: ExportShellBridge = {
    saveDialog: async () => ({ canceled: true, token: null }),
    write: async () => ({ ok: true }),
    showInFolder: async () => ({ ok: true }),
    downloadsDir: async () => "",
  };
  assert.equal(canStreamExport(legacy), false);
  await assert.rejects(writeExportStream(legacy, "token-1", streamOf([[1]])), /streaming saves/);
});


test("preserves the idle timeout when Blob conversion masks the stream error", async () => {
  const response = withResearchPackageIdleTimeout(new Response(new ReadableStream({})), 5);
  const nativeBlob = response.blob.bind(response);
  response.blob = () => nativeBlob().catch(() => { throw new TypeError("Failed to fetch"); });
  await assert.rejects(readResearchPackageBlob(response), ResearchPackageDownloadStalledError);
});

test("reports a stalled download while cancellation of the source is still pending", { timeout: 1_000 }, async () => {
  const reasons: unknown[] = [];
  let finishCancel!: () => void;
  const cancellation = new Promise<void>((resolve) => { finishCancel = resolve; });
  const body = new ReadableStream<Uint8Array>({
    cancel(reason) {
      reasons.push(reason);
      return cancellation;
    },
  });
  const response = withResearchPackageIdleTimeout(new Response(body), 5);
  try {
    await assert.rejects(response.arrayBuffer(), (reason: unknown) => {
      assert.ok(reason instanceof ResearchPackageDownloadStalledError);
      assert.deepEqual(reasons, [reason], "the source is cancelled exactly once with the timeout reason");
      return true;
    });
  } finally {
    finishCancel();
  }
});
