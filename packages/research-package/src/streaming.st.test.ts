// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0 (the "License");
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { createServer, get } from "node:http";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough, Writable } from "node:stream";
import type { TestContext } from "node:test";
import { createTest } from "../../../test/support/tagged/compat.mjs";
import { createResearchPackage, fileObjectStream, importResearchPackage, importResearchPackageStreamed, sha256, writeResearchPackage } from "./index.js";

const { test } = createTest(import.meta.url, { tags: ["category:st", "os:linux", "os:windows", "os:macos", "arch:amd64", "arch:arm64"] });
const input = { source: { projectId: "owned-stream-project", title: "Stream integrity" }, records: { sessions: [] } };
async function directory(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), "sd-round2-stream-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}
async function bounded<T>(promise: Promise<T>, ms = 5000): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try { return await Promise.race([promise, new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error("operation did not settle within its test budget")), ms); })]); }
  finally { clearTimeout(timer); }
}

test("R2C-PKG-007: changed file bytes between hash and tar passes never receive a valid export receipt", async t => {
  const root = await directory(t);
  const original = randomBytes(256 * 1024);
  for (const replacement of [original.subarray(0, original.length - 1), Buffer.concat([original, Buffer.from("x")]), Buffer.from(original).fill(83)]) {
    const path = join(root, "object.bin");
    await writeFile(path, original);
    const file = fileObjectStream(path, original.length, sha256(original));
    let opens = 0;
    const mutable = { ...file, open: async function* () {
      if (++opens === 2) await writeFile(path, replacement);
      yield* file.open();
    } };
    const destination = new Writable({ write(_chunk, _encoding, done) { done(); } });
    await assert.rejects(writeResearchPackage({ ...input, objects: [mutable] }, destination), /grew|shrank|checksum|integrity/i);
    assert.equal(opens, 2);
    assert.deepEqual(await readFile(path), replacement, "export cleanup does not rewrite the caller's file");
    const successChunks: Buffer[] = [];
    await writeFile(path, original);
    const receipt = await writeResearchPackage({ ...input, objects: [file] }, new Writable({ write(chunk, _encoding, done) { successChunks.push(Buffer.from(chunk)); done(); } }));
    const archive = Buffer.concat(successChunks);
    assert.equal(receipt.packageChecksum, sha256(archive));
    assert.deepEqual(Buffer.from(importResearchPackage(archive).objects.get(sha256(original))!), original);
  }
});

test("R2C-PKG-008: disconnecting a real HTTP export rejects it and a later download verifies", async t => {
  const root = await directory(t);
  const bytes = randomBytes(2 * 1024 * 1024);
  const path = join(root, "payload.bin");
  await writeFile(path, bytes);
  const object = fileObjectStream(path, bytes.length, sha256(bytes));
  let firstResolve!: (result: { rejected: boolean; receipt: boolean }) => void;
  const first = new Promise<{ rejected: boolean; receipt: boolean }>(resolve => { firstResolve = resolve; });
  let requests = 0;
  const server = createServer((_request, response) => {
    const attempt = ++requests;
    void writeResearchPackage({ ...input, objects: [object] }, response).then(
      () => { if (attempt === 1) firstResolve({ rejected: false, receipt: true }); },
      () => { if (attempt === 1) firstResolve({ rejected: true, receipt: false }); },
    );
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise<void>(resolve => { server.close(() => resolve()); server.closeAllConnections(); }));
  const address = server.address(); assert.ok(address && typeof address === "object");
  const url = `http://127.0.0.1:${address.port}/export`;
  await new Promise<void>((resolve, reject) => {
    const request = get(url, response => {
      response.once("data", () => { response.destroy(); request.destroy(); resolve(); });
      response.on("error", () => {});
    });
    request.on("error", error => { if ((error as NodeJS.ErrnoException).code !== "ECONNRESET") reject(error); });
  });
  assert.deepEqual(await bounded(first), { rejected: true, receipt: false });
  const response = await fetch(url);
  assert.equal(response.status, 200);
  const downloaded = new Uint8Array(await response.arrayBuffer());
  assert.deepEqual(Buffer.from(importResearchPackage(downloaded).objects.get(sha256(bytes))!), bytes);
  assert.equal(requests, 2);
});

test("R2C-PKG-009: AbortSignal interrupts a real import stalled inside an object entry", async t => {
  const root = await directory(t);
  const payload = randomBytes(2 * 1024 * 1024);
  const archive = createResearchPackage({ ...input, objects: [{ path: sha256(payload), bytes: payload }] }).bytes;
  const source = new PassThrough();
  const abort = new AbortController();
  const objectDirectory = join(root, "interrupted");
  const settled = importResearchPackageStreamed(source, { objectDirectory, signal: abort.signal }).then(
    () => ({ failed: false, reason: "unexpected completed receipt" }),
    error => ({ failed: true, reason: String(error) }),
  );
  // A real gzip/tar object has begun writing, but neither its entry nor input has ended.
  source.write(archive.subarray(0, Math.floor(archive.length / 2)));
  const target = join(objectDirectory, sha256(payload));
  await bounded((async () => {
    while (!(await stat(target).catch(() => undefined))?.size) await new Promise(resolve => setTimeout(resolve, 10));
  })());
  abort.abort();
  let early: Awaited<typeof settled> | undefined;
  try { early = await bounded(settled, 750); }
  catch { /* Release the owned socket equivalent below so a red test leaves no hanging producer. */ }
  finally { source.destroy(new Error("owned fixture cleanup")); }
  await bounded(settled);
  assert.ok(early?.failed, "abort must settle without waiting for the producer to supply another byte");
  assert.match(early.reason, /abort/i);
  const imported = await importResearchPackageStreamed((async function* () { yield archive; })(), { objectDirectory: join(root, "healthy") });
  assert.equal(imported.receipt.importedObjectCount, 1);
  assert.deepEqual(Buffer.from(await imported.objects.get(sha256(payload))!), payload);
});
