// Copyright (C) 2026 Huawei Technologies Co., Ltd.
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { createReadStream, createWriteStream } from "node:fs";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Writable } from "node:stream";
import type { TestContext } from "node:test";
import { createTest } from "../../../test/support/tagged/compat.mjs";
import {
  fileObjectStream, importResearchPackageStreamed, inspectResearchPackage, sha256,
  writeResearchPackage, type ExportInput, type PackageObjectStream,
} from "./index.js";

const { test } = createTest(import.meta.url, {
  tags: ["category:st", "os:linux", "os:windows", "os:macos", "arch:amd64", "arch:arm64", "model:none"],
});

const source = { projectId: "owned-project", title: "Workspace package α" };
type StreamInput = Omit<ExportInput, "objects"> & { objects?: PackageObjectStream[] };

async function staging(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), "sd-file-package-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const path = (...names: string[]) => join(root, ...names);
  const object = async (name: string, bytes: Buffer) => {
    await writeFile(path(name), bytes);
    return fileObjectStream(path(name), bytes.length, sha256(bytes));
  };
  const exportFile = async (name: string, input: StreamInput) =>
    writeResearchPackage(input, createWriteStream(path(name), { flags: "wx", highWaterMark: 16 }));
  const importFile = (name: string, destination: string) => importResearchPackageStreamed(
    createReadStream(path(name), { highWaterMark: 79 }), { objectDirectory: path(destination) },
  );
  return { path, object, exportFile, importFile };
}

test("a manifest-only export produces an empty persistent object directory and preserves the selected session order", async t => {
  const files = await staging(t);
  const orderedSource = { ...source, sessionIds: ["later", "earlier"] };
  const records = { selection: null, outcome: ["later", "earlier"] };
  const receipt = await files.exportFile("manifest-only.sdresearch", { source: orderedSource, records });
  const imported = await files.importFile("manifest-only.sdresearch", "objects");
  assert.deepEqual(imported.manifest.source, orderedSource);
  assert.deepEqual(imported.records, records);
  assert.equal(imported.receipt.importedObjectCount, 0);
  assert.deepEqual(await readdir(files.path("objects")), []);
  assert.equal(imported.receipt.packageChecksum, receipt.packageChecksum);
});

test("an empty artifact is a present content-addressed file and survives an archive-to-archive copy", async t => {
  const files = await staging(t);
  const key = sha256(Buffer.alloc(0));
  const empty = await files.object("blank.txt", Buffer.alloc(0));
  const records = { artifact: key };
  await files.exportFile("first.sdresearch", { source, records, objects: [empty] });
  const first = await files.importFile("first.sdresearch", "first-objects");
  assert.equal(first.objects.has(key), true);
  assert.deepEqual(Buffer.from(first.objects.get(key)!), Buffer.alloc(0));
  assert.equal(first.receipt.importedObjectCount, 1);
  const materialized = fileObjectStream(files.path("first-objects", key), 0, key);
  await files.exportFile("second.sdresearch", { source, records: first.records, objects: [materialized] });
  const second = await files.importFile("second.sdresearch", "second-objects");
  assert.deepEqual(await readdir(files.path("second-objects")), [key]);
  assert.deepEqual(second.records, records);
  assert.deepEqual(await readFile(files.path("second-objects", key)), Buffer.alloc(0));
});

test("two isolated import directories can unpack the same archive concurrently without sharing object paths", async t => {
  const files = await staging(t);
  const bytes = Buffer.from("Owned simultaneous archive reads");
  const object = await files.object("original.txt", bytes);
  const digest = sha256(bytes);
  await files.exportFile("shared.sdresearch", { source, records: { object: digest }, objects: [object] });
  const [first, second] = await Promise.all([
    files.importFile("shared.sdresearch", "import-a"),
    files.importFile("shared.sdresearch", "import-b"),
  ]);
  await rm(files.path("import-a"), { recursive: true });
  assert.equal(first.receipt.packageChecksum, second.receipt.packageChecksum);
  assert.deepEqual(await readFile(files.path("import-b", digest)), bytes);
  assert.deepEqual(Buffer.from(second.objects.get(digest)!), bytes);
});

test("sink finalization failure prevents an export receipt after the archive bytes have been written", async t => {
  const files = await staging(t);
  const bytes = Buffer.from("Fail only after the final object");
  const object = await files.object("input.txt", bytes);
  const parts: Buffer[] = [];
  const corruptSink = new Writable({
    write(chunk, _encoding, done) { parts.push(Buffer.from(chunk)); done(); },
    final(done) { done(new Error("owned flush failure")); },
  });
  const input = { source, records: { object: sha256(bytes) }, objects: [object] };
  await assert.rejects(writeResearchPackage(input, corruptSink), /owned flush failure/);
  const readByInspect = inspectResearchPackage(Buffer.concat(parts));
  assert.equal(readByInspect.manifest.source.projectId, source.projectId);
  const successful = await files.exportFile("retry.sdresearch", input);
  assert.equal(successful.packageChecksum, sha256(await readFile(files.path("retry.sdresearch"))));
});

test("a Unicode package description roundtrips with its omissions and byte-accurate receipt", async t => {
  const files = await staging(t);
  const readme = "研究记录\nRésumé 🔬\n";
  const omissions = ["未収録", "partiële meting"];
  const bytes = Buffer.from([0, 255, 128, 13, 10]);
  const object = await files.object("mixed.bin", bytes);
  const request = { source, records: { "测定结果": ["ß", "🌍"] }, readme, omissions, objects: [object] };
  const receipt = await files.exportFile("unicode.sdresearch", request);
  const imported = await files.importFile("unicode.sdresearch", "objects");
  assert.deepEqual(imported.records, request.records);
  assert.equal(Buffer.from(imported.readme).toString("utf8"), readme);
  assert.deepEqual(imported.receipt.omissions, omissions);
  assert.deepEqual(receipt.omissions, omissions);
  assert.equal(imported.receipt.importedRecordBytes, Buffer.byteLength(JSON.stringify(request.records)));
  assert.deepEqual(await readFile(files.path("objects", sha256(bytes))), bytes);
});

test("the same disk object addressed in both accepted forms cannot appear twice in an archive", async t => {
  const files = await staging(t);
  const bytes = Buffer.from("Duplicate object identity");
  const full = await files.object("full.bin", bytes);
  const digest = sha256(bytes);
  const input = { source, records: { object: digest }, objects: [full, { ...full, path: digest }] };
  let publishedBytes = 0;
  const sink = new Writable({ write(chunk, _encoding, done) { publishedBytes += chunk.length; done(); } });
  await assert.rejects(writeResearchPackage(input, sink), /Duplicate package object/);
  assert.equal(publishedBytes, 0);
  sink.destroy();
  const receipt = await files.exportFile("without-duplicate.sdresearch", { ...input, objects: [full] });
  const imported = await files.importFile("without-duplicate.sdresearch", "objects");
  assert.equal(receipt.objectCount, 1);
  assert.deepEqual(await readdir(files.path("objects")), [digest]);
  assert.deepEqual(Buffer.from(imported.objects.get(digest)!), bytes);
});
