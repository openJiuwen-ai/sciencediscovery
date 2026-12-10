// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0 (the "License");

import assert from "node:assert/strict";
import { copyFile, mkdir, open, readdir, stat } from "node:fs/promises";
import { resolve } from "node:path";
import type { TestContext } from "node:test";
import { createTest } from "../../../test/support/tagged/compat.mjs";
import { runnerProcess, runnerToken } from "../../../test/helpers/runner-process.js";
import { RefStore, VersionStore, type AgentStateRef } from "./versioning.js";
import { workspaceHeadName } from "./workspace-lease.js";
import { workspaceSnapshotFiles } from "./workspace-snapshot.js";

const { test } = createTest(import.meta.url, { tags: ["category:st", "os:linux", "arch:amd64", "arch:arm64"] });
async function until<T>(read: () => Promise<T>, accepts: (value: T) => boolean): Promise<T> {
  const deadline = Date.now() + 30_000;
  do { const value = await read(); if (accepts(value)) return value; await new Promise(done => setTimeout(done, 25)); } while (Date.now() < deadline);
  throw new Error("Actual transfer did not settle");
}
async function runner(t: TestContext) {
  const { origin, root } = await runnerProcess(t, { maxWorkspaceBytes: 256 * 1024 * 1024 });
  const request = (path: string, init: RequestInit = {}) => fetch(origin + path, { ...init, headers: { authorization: `Bearer ${runnerToken}`, ...init.headers } });
  const workspace = resolve(root, "remote-workspaces", "owned"); await mkdir(workspace, { recursive: true });
  return { root, workspace, request };
}

test("R2C-PKG-006 actual source CAS mutation after first streamed chunk aborts target publication and intact retry succeeds", { timeout: 120_000 }, async t => {
  const source = await runner(t), target = await runner(t);
  const original = resolve(source.workspace, "large.bin");
  // Much larger than socket/read-ahead buffers: the far tail is still unread when the first chunk arrives.
  const size = 128 * 1024 * 1024, block = Buffer.alloc(1024 * 1024, 0x61);
  const file = await open(original, "wx"); try { for (let index = 0; index < 128; index++) await file.writeFile(block); } finally { await file.close(); }
  const snapshotResponse = await source.request("/remote-workspace/snapshots", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ workspace: "owned", paths: ["large.bin"] }) });
  assert.equal(snapshotResponse.status, 201, await snapshotResponse.clone().text());
  const snapshot = await snapshotResponse.json() as { id: string; files: Array<{ size: number; sha256: string; executable: number }> };
  const metadata = snapshot.files[0]!; assert.equal(metadata.size, size);
  const object = resolve(source.root, "versioning", "data", "blobs", "sha256", metadata.sha256);
  const path = `/remote-workspace/snapshots/${snapshot.id}/file?workspace=owned&path=large.bin`;
  const endpoint = "/remote-workspace/transfer-file?workspace=owned&path=large.bin&conflict=reject";
  const uploadHeaders = { "x-workspace-size": String(size), "x-workspace-sha256": metadata.sha256, "x-workspace-executable": String(metadata.executable) };
  let changed = false, observedBytes = 0, sourceFailure: unknown;
  const damaged = await source.request(path); assert.equal(damaged.status, 200); assert.ok(damaged.body);
  async function* corruptAfterFirstChunk() {
    try { for await (const chunk of damaged.body!) {
      observedBytes += chunk.length; yield chunk;
      if (!changed) {
        assert.ok(observedBytes > 0 && observedBytes < size / 2);
        const handle = await open(object, "r+");
        try { await handle.write(Buffer.from("damaged!"), 0, 8, size - 4096); await handle.sync(); } finally { await handle.close(); }
        changed = true;
      }
    } } catch (error) { sourceFailure = error; throw error; }
  }
  let success = false;
  try {
    const response = await target.request(endpoint, { method: "PUT", headers: uploadHeaders, body: corruptAfterFirstChunk() as unknown as RequestInit["body"], duplex: "half" } as RequestInit);
    success = response.ok; await response.text();
  } catch (error) { assert.match(String(error), /fetch failed|terminated|integrity|socket/iu); }
  assert.equal(changed, true); assert.equal(success, false);
  await until(() => readdir(target.workspace), files => files.length === 0);
  await assert.rejects(stat(resolve(target.workspace, "large.bin")), { code: "ENOENT" });
  const versions = new VersionStore(target.root), refs = await RefStore.open(versions);
  try {
    const head = await until(async () => refs.head(workspaceHeadName(target.workspace)), value => value !== null);
    const record = await versions.readRecord<{ workspace: AgentStateRef }>(head!);
    assert.equal((await workspaceSnapshotFiles(versions, record.value.workspace)).length, 0, "durable target head has no damaged file");
  } finally { refs.close(); }
  assert.match(String(sourceFailure), /terminated|socket|fetch/iu, "source HTTP stream must fail at integrity verification");
  await copyFile(original, object);
  const intact = await source.request(path); assert.equal(intact.status, 200);
  const retried = await target.request(endpoint, { method: "PUT", headers: uploadHeaders, body: intact.body, duplex: "half" } as RequestInit);
  assert.equal(retried.status, 201, await retried.clone().text());
  assert.equal((await retried.json() as { sha256: string }).sha256, metadata.sha256);
  assert.equal((await stat(resolve(target.workspace, "large.bin"))).size, size);
  assert.deepEqual(await readdir(target.workspace), ["large.bin"]);
  const verified = await target.request("/remote-workspace/snapshots", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ workspace: "owned" }) });
  assert.equal(verified.status, 201);
  assert.equal((await verified.json() as { files: Array<{ sha256: string }> }).files[0]!.sha256, metadata.sha256);
});
