// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0 (the "License");
import { createTest } from "../../../test/support/tagged/compat.mjs";
import assert from "node:assert/strict";
import { ApiClient } from "../src/api/client.js";
import { cancelExport, discardInspection, importPackage, inspectPackage, openExportStream, packagePreview, startCopy, startExport } from "../src/api/research-package.js";

const { test } = createTest(import.meta.url, {
  tags: ["category:ut", "os:linux", "os:windows", "os:macos", "arch:amd64", "arch:arm64"],
});

test("package preview preserves scope, options, selected files and authentication", async () => {
  const previous = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    const url = new URL(String(input), "http://localhost");
    assert.equal(url.searchParams.get("sessionId"), "session/1");
    assert.equal(url.searchParams.get("includeFullMemoryGraph"), "0");
    assert.equal(url.searchParams.get("includeFullTrajectory"), "1");
    assert.deepEqual(url.searchParams.getAll("filePath"), ["a b.csv"]);
    assert.equal(new Headers(init?.headers).get("authorization"), "Bearer local-token");
    return Response.json({ revision: "r1", files: [], omissions: [], estimatedBytes: 0 });
  };
  try { await packagePreview(new ApiClient("local-token"), "p/1", "session/1", "complete", true, false, ["a b.csv"]); } finally { globalThis.fetch = previous; }
});

test("an inspected package imports without uploading its bytes again", async () => {
  const previous = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    assert.equal(new URL(String(input), "http://localhost").searchParams.get("inspectionChecksum"), "checked/hash");
    assert.equal(init?.body, undefined);
    return Response.json({ importedSessionIds: ["restored"] });
  };
  try { assert.deepEqual(await importPackage(new ApiClient("token"), "p", new Blob(["archive"]), "checked/hash"), { importedSessionIds: ["restored"] }); }
  finally { globalThis.fetch = previous; }
});

test("an expired inspection cache falls back to the original bytes, without retrying other conflicts", async () => {
  const previous = globalThis.fetch;
  const bytes = new Blob(["archive"]);
  let calls = 0;
  globalThis.fetch = async (_input, init) => {
    if (++calls === 1) return Response.json({ error: "Inspected package expired; upload it again" }, { status: 409 });
    assert.equal(init?.body, bytes);
    return Response.json({ importedSessionIds: ["restored"] });
  };
  try {
    await importPackage(new ApiClient("token"), "p", bytes, "old"); assert.equal(calls, 2);
    calls = 0;
    globalThis.fetch = async () => { calls++; return Response.json({ error: "Research package import is already in progress" }, { status: 409 }); };
    await assert.rejects(importPackage(new ApiClient("token"), "p", bytes, "checked"), /already in progress/);
    assert.equal(calls, 1);
  } finally { globalThis.fetch = previous; }
});
test("import sends original bytes; branch requests retain boundary and idempotency key", async () => {
  const previous = globalThis.fetch; let calls = 0;
  const bytes = new Blob([new Uint8Array([0, 127, 255])]);
  globalThis.fetch = async (input, init) => {
    calls++;
    if (String(input).endsWith("/import")) { assert.equal(init?.body, bytes); assert.equal(new Headers(init?.headers).get("content-type"), "application/octet-stream"); }
    else if (String(input).endsWith("/conversation-branches")) assert.deepEqual(JSON.parse(String(init?.body)), { requestId: "retry-key", messageId: "reply-2" });
    else { const body = JSON.parse(String(init?.body)); assert.equal(body.revision, "r1"); }
    return Response.json({});
  };
  try {
    const client = new ApiClient("token"); await importPackage(client, "p", bytes); await startCopy(client, "s", "retry-key", "reply-2");
    await startExport(client, "p", { sessionId: "s", revision: "r1", level: "necessary", includeFullTrajectory: false, includeFullMemoryGraph: false });
    assert.equal(calls, 3);
  } finally { globalThis.fetch = previous; }
});

test("cancelExport POSTs to the task's cancel action", async () => {
  const previous = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    assert.match(String(input), /\/exports\/task-1\/cancel$/);
    assert.equal(init?.method, "POST");
    return Response.json({ id: "task-1", status: "canceled", filename: "p.sdresearch" });
  };
  try {
    const result = await cancelExport(new ApiClient("token"), "p", "task-1");
    assert.equal(result.status, "canceled");
  } finally { globalThis.fetch = previous; }
});

test("openExportStream hands the completed archive over as a live body", async () => {
  const previous = globalThis.fetch;
  globalThis.fetch = async (input) => {
    assert.match(String(input), /\/exports\/task-1\/download$/);
    return new Response(new Uint8Array([1, 2, 3]));
  };
  try {
    const response = await openExportStream(new ApiClient("token"), "p", { id: "task-1", status: "completed", filename: "p.sdresearch" });
    // The caller saves through `body`; nothing here may pre-buffer the archive.
    assert.ok(response.body, "the archive must stay readable as a stream");
    const reader = response.body.getReader();
    const chunk = await reader.read();
    assert.deepEqual([...(chunk.value ?? [])], [1, 2, 3]);
    reader.releaseLock();
  } finally { globalThis.fetch = previous; }
});

test("inspectPackage forwards its abort signal and discardInspection DELETEs the checked receipt", async () => {
  const previous = globalThis.fetch;
  const controller = new AbortController();
  const calls: Array<{ url: URL; init?: RequestInit }> = [];
  globalThis.fetch = async (input, init) => {
    const url = new URL(String(input), "http://localhost");
    calls.push({ url, init });
    if (init?.method === "DELETE") return Response.json({ discarded: true });
    return Response.json({ manifest: { omissions: [], source: { title: "pkg" } }, objectCount: 1, recordsBytes: 2, packageChecksum: "checked/hash" });
  };
  try {
    const client = new ApiClient("token");
    const bytes = new Blob(["archive"]);
    const inspection = await inspectPackage(client, "p/1", bytes, controller.signal);
    assert.equal(inspection.packageChecksum, "checked/hash");
    assert.equal(calls.length, 1);
    assert.equal(calls[0]!.url.pathname, "/api/projects/p%2F1/research-package/inspect");
    assert.equal(calls[0]!.init?.method, "POST");
    assert.equal(calls[0]!.init?.body, bytes);
    assert.equal(calls[0]!.init?.signal, controller.signal);
    assert.deepEqual(await discardInspection(client, "p/1", "checked/hash?x"), { discarded: true });
    assert.equal(calls.length, 2);
    assert.equal(calls[1]!.url.pathname, "/api/projects/p%2F1/research-package/inspect");
    assert.equal(calls[1]!.init?.method, "DELETE");
    assert.equal(calls[1]!.url.searchParams.get("inspectionChecksum"), "checked/hash?x");
  } finally { globalThis.fetch = previous; }
});
