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

import { createTest } from "../../../test/support/tagged/compat.mjs";
const { test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64"] });
import assert from "node:assert/strict";
import { mkdir, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import type { IncomingMessage } from "node:http";
import { join, resolve } from "node:path";
import { Readable } from "node:stream";
import type { TestContext } from "node:test";


import {
  allocateUploadPath,
  measureWorkspaceBytes,
  parseConflictPolicy,
  readMultipartUploads,
  sanitizeUploadFilename,
  uploadWorkspaceParts,
  WORKSPACE_UPLOAD_HEADERS_MALFORMED_CODE,
  writeWorkspaceUpload,
  type MultipartUploadPart,
  type WorkspaceUploadLimits,
} from "./workspace-upload.js";

const limits: WorkspaceUploadLimits = {
  maxFileBytes: 1_024,
  maxRequestBytes: 4_096,
  maxWorkspaceBytes: 2_048,
};

async function tempWorkspace(context: TestContext, label: string): Promise<string> {
  const root = resolve(process.cwd(), ".tmp", `workspace-upload-${label}-${Date.now()}-${process.pid}`);
  await mkdir(root, { recursive: true });
  context.after(() => rm(root, { force: true, recursive: true }));
  return root;
}

/** The content a request spooled under `dataDir`, as `directory/file` names. */
async function spooledFiles(dataDir: string): Promise<string[]> {
  const root = join(dataDir, "workspace-uploads");
  const directories = await readdir(root).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return [];
    throw error;
  });
  const files: string[] = [];
  for (const directory of directories) {
    for (const file of await readdir(join(root, directory))) files.push(`${directory}/${file}`);
  }
  return files.sort();
}

async function spooledBytes(dataDir: string): Promise<number> {
  let total = 0;
  for (const file of await spooledFiles(dataDir)) total += (await stat(join(dataDir, "workspace-uploads", file))).size;
  return total;
}

/** `bytes` in the shape `readMultipartUploads` hands a received part to `writeWorkspaceUpload` in. */
async function spooled(context: TestContext, bytes: Buffer): Promise<{ path: string; size: number }> {
  const directory = await tempWorkspace(context, "spooled");
  const path = join(directory, "part-0");
  await writeFile(path, bytes);
  return { path, size: bytes.length };
}

/** Reads `request` with a spool of its own that is removed when the test ends. */
async function readBatch(context: TestContext, request: IncomingMessage, label: string) {
  const dataDir = await tempWorkspace(context, `${label}-spool`);
  const batch = await readMultipartUploads(request, limits, dataDir);
  context.after(() => batch.dispose());
  return batch;
}

test("sanitizeUploadFilename rejects absolute and traversal names", () => {
  assert.equal(sanitizeUploadFilename("sales.csv"), "sales.csv");
  assert.throws(() => sanitizeUploadFilename("../../outside.csv"), /plain basename/);
  assert.throws(() => sanitizeUploadFilename("C:\\\\temp\\\\data.bin"), /plain basename/);
  assert.throws(() => sanitizeUploadFilename("/tmp/data.bin"), /plain basename/);
  assert.throws(() => sanitizeUploadFilename("nested/path.csv"), /plain basename/);
  assert.throws(() => sanitizeUploadFilename(".."), /plain basename|invalid/);
});

test("sanitizeUploadFilename rejects Windows reserved device names", () => {
  // On a Windows workspace these names never reach the file system: the OS maps
  // them, with any extension, to a device, so the upload passes the rest of the
  // guard and only fails later, at write time, with a raw EPERM or ENOENT.
  for (const name of [
    "CON", "con.csv", "nul.txt", "AUX", "PRN.dat", "COM1.log", "lpt9.dat", "conin$.txt", "conout$",
    "CON .csv", "nul.", "COM\u00b9.txt", "com\u00b2.csv", "LPT\u00b3.log",
  ]) {
    assert.throws(() => sanitizeUploadFilename(name), /reserved device name/, name);
  }
  // The stream syntax addresses the same device, so it is the same reservation.
  for (const name of ["nul:stream", "con:$DATA"]) {
    assert.throws(() => sanitizeUploadFilename(name), /reserved device name/, name);
  }
  // A name that merely begins with a reserved word, or uses a two-digit port,
  // is an ordinary file and keeps working.
  for (const name of ["conifer.csv", "console.log", "auxiliary.csv", "com10.csv", "lpt0.csv", "report:2024.csv"]) {
    assert.equal(sanitizeUploadFilename(name), name);
  }
});

test("parseConflictPolicy defaults to rename", () => {
  assert.equal(parseConflictPolicy(undefined), "rename");
  assert.equal(parseConflictPolicy("overwrite"), "overwrite");
  assert.throws(() => parseConflictPolicy("merge"), /conflict must be/);
});

test("allocateUploadPath renames on conflict by default", async (context) => {
  const workspace = await tempWorkspace(context, "rename");
  await writeFile(resolve(workspace, "input.csv"), "a\n");
  const first = await allocateUploadPath(workspace, "input.csv", "rename");
  assert.deepEqual(first, { path: "input-1.csv", status: "renamed" });
  await assert.rejects(allocateUploadPath(workspace, "input.csv", "reject"), /already exists/);
});

test("writeWorkspaceUpload rejects traversal names instead of basename collapse", async (context) => {
  const workspace = await tempWorkspace(context, "basename");
  await assert.rejects(
    writeWorkspaceUpload({
      conflict: "overwrite",
      file: await spooled(context, Buffer.from("owned")),
      filename: "../../link/secret.bin",
      limits,
      workspaceRoot: workspace,
    }),
    /plain basename/,
  );
  await assert.rejects(stat(resolve(workspace, "secret.bin")), { code: "ENOENT" });
  await assert.rejects(stat(resolve(workspace, "..", "secret.bin")), { code: "ENOENT" });
});

test("readMultipartUploads keeps zero-byte file parts", async (context) => {
  const boundary = "----sa-empty-upload";
  const body = Buffer.from(
    [
      `--${boundary}`,
      'Content-Disposition: form-data; name="files"; filename="empty.txt"',
      "",
      "",
      `--${boundary}`,
      'Content-Disposition: form-data; name="files"; filename="notes.txt"',
      "",
      "hello",
      `--${boundary}--`,
      "",
    ].join("\r\n"),
  );
  const request = Readable.from([body]) as IncomingMessage;
  request.headers = { "content-type": `multipart/form-data; boundary=${boundary}` };
  const { parts } = await readBatch(context, request, "empty-upload");
  assert.equal(parts.length, 2);
  assert.equal(parts[0]?.filename, "empty.txt");
  assert.equal(parts[0]?.file?.size, 0);
  assert.equal((await readFile(parts[0]!.file!.path)).length, 0);
  assert.equal(parts[1]?.filename, "notes.txt");
  assert.equal(await readFile(parts[1]!.file!.path, "utf8"), "hello");
});

test("writeWorkspaceUpload accepts empty files", async (context) => {
  const workspace = await tempWorkspace(context, "empty");
  const written = await writeWorkspaceUpload({
    conflict: "rename",
    file: await spooled(context, Buffer.alloc(0)),
    filename: "empty.txt",
    limits,
    workspaceRoot: workspace,
  });
  assert.equal(written.path, "empty.txt");
  assert.equal(written.bytesWritten, 0);
  assert.equal((await readFile(resolve(workspace, "empty.txt"))).length, 0);
  assert.equal(await measureWorkspaceBytes(workspace), 0);
});

test("readMultipartUploads allows body when maxRequestBytes is 0 (unlimited)", async (context) => {
  const boundary = "----sa-unlimited-upload";
  const body = Buffer.from(
    [
      `--${boundary}`,
      'Content-Disposition: form-data; name="files"; filename="notes.txt"',
      "",
      "hello",
      `--${boundary}--`,
      "",
    ].join("\r\n"),
  );
  const request = Readable.from([body]) as IncomingMessage;
  request.headers = { "content-type": `multipart/form-data; boundary=${boundary}` };
  const dataDir = await tempWorkspace(context, "unlimited-upload");
  const batch = await readMultipartUploads(request, { maxFileBytes: 0, maxRequestBytes: 0 }, dataDir);
  context.after(() => batch.dispose());
  assert.equal(batch.parts.length, 1);
  assert.equal(batch.parts[0]?.filename, "notes.txt");
  assert.equal(await readFile(batch.parts[0]!.file!.path, "utf8"), "hello");
});

test("writeWorkspaceUpload enforces file and workspace quotas", async (context) => {
  const workspace = await tempWorkspace(context, "quota");
  const quotaLimits: WorkspaceUploadLimits = {
    maxFileBytes: 1_500,
    maxRequestBytes: 4_096,
    maxWorkspaceBytes: 2_048,
  };
  await assert.rejects(
    writeWorkspaceUpload({
      conflict: "rename",
      file: await spooled(context, Buffer.alloc(2_000)),
      filename: "big.bin",
      limits: quotaLimits,
      workspaceRoot: workspace,
    }),
    /upload limit/,
  );
  await writeWorkspaceUpload({
    conflict: "rename",
    file: await spooled(context, Buffer.alloc(1_000)),
    filename: "a.bin",
    limits: quotaLimits,
    workspaceRoot: workspace,
  });
  await assert.rejects(
    writeWorkspaceUpload({
      conflict: "rename",
      file: await spooled(context, Buffer.alloc(1_100)),
      filename: "b.bin",
      limits: quotaLimits,
      workspaceRoot: workspace,
    }),
    /workspace quota/,
  );
  assert.equal(await measureWorkspaceBytes(workspace), 1_000);
  assert.equal((await readFile(resolve(workspace, "a.bin"))).length, 1_000);
});

test("writeWorkspaceUpload checks the allocated Artifact path before writing", async (context) => {
  const workspace = await tempWorkspace(context, "artifact-preflight");
  await writeFile(resolve(workspace, "report.md"), "original\n");
  await assert.rejects(
    writeWorkspaceUpload({
      assertArtifactPath: (path) => {
        if (path === "REPORT.md") throw Object.assign(new Error("ARTIFACT_NAME_COLLISION"), { code: "ARTIFACT_NAME_COLLISION" });
      },
      conflict: "overwrite",
      file: await spooled(context, Buffer.from("replacement\n")),
      filename: "REPORT.md",
      limits,
      workspaceRoot: workspace,
    }),
    /ARTIFACT_NAME_COLLISION/,
  );
  assert.equal(await readFile(resolve(workspace, "report.md"), "utf8"), "original\n");
  assert.deepEqual((await readdir(workspace)).sort(), ["report.md"],
    "the refused variant must not create or overwrite a second directory entry");
});

function multipartUpload(
  boundary: string,
  parts: Array<{ content: string; headers: string[] }>,
): IncomingMessage {
  const lines: string[] = [];
  for (const part of parts) {
    lines.push(`--${boundary}`, ...part.headers, "", part.content);
  }
  lines.push(`--${boundary}--`, "");
  const request = Readable.from([Buffer.from(lines.join("\r\n"))]) as IncomingMessage;
  request.headers = { "content-type": `multipart/form-data; boundary=${boundary}` };
  return request;
}

/** The file parts of a small body, as `filename` plus the content spooled for it. */
async function readNamedParts(context: TestContext, request: IncomingMessage, label: string): Promise<Array<{ content: string; filename: string }>> {
  const { parts } = await readBatch(context, request, label);
  const named = [];
  for (const part of parts) named.push({ content: await readFile(part.file!.path, "utf8"), filename: part.filename });
  return named;
}

test("readMultipartUploads keeps a quoted filename that contains a semicolon", async (context) => {
  const parts = await readNamedParts(context, multipartUpload("----sa-quoted-name", [
    {
      content: "a,b",
      headers: ['Content-Disposition: form-data; name="files"; filename="trial;phase2.csv"', "Content-Type: text/csv"],
    },
    {
      content: "c,d",
      headers: ['Content-Disposition: form-data; name="files"; filename="plain.csv"', "Content-Type: text/csv"],
    },
  ]), "quoted-name");
  assert.deepEqual(parts.map((part) => part.filename), ["trial;phase2.csv", "plain.csv"]);
});

test("readMultipartUploads uses a plain filename verbatim instead of percent-decoding it", async (context) => {
  const parts = await readNamedParts(context, multipartUpload("----sa-plain-name", [
    {
      content: "100%",
      headers: ['Content-Disposition: form-data; name="files"; filename="100%25.txt"'],
    },
    {
      content: "b",
      headers: ['Content-Disposition: form-data; name="files"; filename="a%2Fb.csv"'],
    },
  ]), "plain-name");
  // RFC 7578 4.2: only filename* is percent-encoded, so a plain filename is verbatim.
  assert.deepEqual(parts.map((part) => part.filename), ["100%25.txt", "a%2Fb.csv"]);
});

test("readMultipartUploads decodes an RFC 5987 filename* exactly once", async (context) => {
  const parts = await readNamedParts(context, multipartUpload("----sa-extended-name", [
    {
      content: "a,b",
      headers: ["Content-Disposition: form-data; name=\"files\"; filename*=UTF-8''trial%3Bphase2.csv"],
    },
    {
      content: "c,d",
      headers: [
        "Content-Disposition: form-data; name=\"files\"; filename=\"fallback.csv\"; filename*=UTF-8''100%2525.txt",
      ],
    },
  ]), "extended-name");
  // Decoded once: %3B becomes ';' and %2525 becomes '%25' (not '%' from a second decode).
  assert.deepEqual(parts.map((part) => part.filename), ["trial;phase2.csv", "100%25.txt"]);
});

test("an unusable filename* falls back to the plain filename", async (context) => {
  // RFC 6266 4.3: a `filename*` that is empty or cannot be decoded is ignored,
  // and the `filename` parameter is used instead.
  const parts = await readNamedParts(context, multipartUpload("----sa-extended-fallback", [
    {
      content: "a",
      headers: ["Content-Disposition: form-data; name=\"files\"; filename=\"empty-extended.csv\"; filename*=UTF-8''"],
    },
    {
      content: "b",
      headers: ["Content-Disposition: form-data; name=\"files\"; filename=\"undecodable.csv\"; filename*=UTF-8''100%ZZ.csv"],
    },
    {
      content: "c",
      headers: ["Content-Disposition: form-data; name=\"files\"; filename=\"decoded.csv\"; filename*=UTF-8''100%2525.csv"],
    },
  ]), "extended-fallback");
  assert.deepEqual(parts.map((part) => part.filename), ["empty-extended.csv", "undecodable.csv", "100%25.csv"]);
});

/** Places the parts of a small body the way the upload route does. */
async function placeParts(context: TestContext, parts: MultipartUploadPart[], label: string, workspaceRoot?: string) {
  const workspace = workspaceRoot ?? await tempWorkspace(context, label);
  return await uploadWorkspaceParts({
    conflict: "rename",
    limits,
    listFiles: async () => [],
    parts,
    workspaceRoot: workspace,
  });
}

test("a percent-looking plain filename does not fail the other files in the batch", async (context) => {
  const workspace = await tempWorkspace(context, "percent-name");
  const { parts } = await readBatch(context, multipartUpload("----sa-percent-batch", [
    {
      content: "x,y",
      headers: ['Content-Disposition: form-data; name="files"; filename="a%2Fb.csv"'],
    },
    {
      content: "c,d",
      headers: ['Content-Disposition: form-data; name="files"; filename="trial;phase2.csv"'],
    },
  ]), "percent-batch");
  const result = await placeParts(context, parts, "percent-name", workspace);
  assert.deepEqual(result.uploaded.map((item) => item.path).sort(), ["a%2Fb.csv", "trial;phase2.csv"]);
  assert.deepEqual(result.errors, []);
  assert.deepEqual((await readFile(resolve(workspace, "trial;phase2.csv"))).toString(), "c,d");
});

test("an unusable name fails only its own entry in a mixed batch", async (context) => {
  const workspace = await tempWorkspace(context, "invalid-name-batch");
  const { parts } = await readBatch(context, multipartUpload("----sa-invalid-batch", [
    {
      content: "owned",
      headers: ['Content-Disposition: form-data; name="files"; filename="../evil.csv"'],
    },
    {
      content: "nested",
      headers: ["Content-Disposition: form-data; name=\"files\"; filename*=UTF-8''a%2Fb.csv"],
    },
    {
      content: "c,d",
      headers: ['Content-Disposition: form-data; name="files"; filename="trial;phase2.csv"'],
    },
  ]), "invalid-batch");
  const result = await placeParts(context, parts, "invalid-name-batch", workspace);
  // #713 acceptance: the good file lands, the two unusable names are reported
  // against their own entries instead of aborting the whole upload.
  assert.deepEqual(result.uploaded.map((item) => item.status).sort(), ["created", "failed", "failed"]);
  assert.deepEqual(result.uploaded.filter((item) => item.status === "failed").map((item) => item.originalName), [
    "../evil.csv",
    "a/b.csv",
  ]);
  assert.equal(result.errors.length, 2);
  assert.deepEqual((await readFile(resolve(workspace, "trial;phase2.csv"))).toString(), "c,d");
  await assert.rejects(stat(resolve(workspace, "..", "evil.csv")), { code: "ENOENT" });
});

test("a batch of nothing but unusable names is still rejected as a bad request", async (context) => {
  const workspace = await tempWorkspace(context, "invalid-name-only");
  const { parts } = await readBatch(context, multipartUpload("----sa-invalid-only", [
    {
      content: "owned",
      headers: ['Content-Disposition: form-data; name="files"; filename="../evil.csv"'],
    },
  ]), "invalid-only");
  // WSP-003 keeps its 400: with no usable entry there is no partial upload to answer with.
  await assert.rejects(placeParts(context, parts, "invalid-name-only", workspace), { code: "INVALID_UPLOAD_PATH" });
  await assert.rejects(stat(resolve(workspace, "..", "evil.csv")), { code: "ENOENT" });
});

const STREAM_BOUNDARY = "----sa-streamed-upload";
const MIB = 1024 * 1024;
// The last bytes of a chunk may wait for the next one while the reader rules out a delimiter that continues into it.
const CARRIED = 64;

function streamedRequest(body: AsyncGenerator<Buffer>): IncomingMessage {
  const request = Readable.from(body) as IncomingMessage;
  request.headers = { "content-type": `multipart/form-data; boundary=${STREAM_BOUNDARY}` };
  return request;
}

/** The delimiter and headers that open a file part. */
function partHead(filename: string): Buffer {
  return Buffer.from(`--${STREAM_BOUNDARY}\r\nContent-Disposition: form-data; name="files"; filename="${filename}"\r\n\r\n`);
}

/** One whole file part, without the delimiter that follows it. */
function filePart(filename: string, content: Buffer): Buffer {
  return Buffer.concat([partHead(filename), content, Buffer.from("\r\n")]);
}

const CLOSING_BOUNDARY = Buffer.from(`--${STREAM_BOUNDARY}--\r\n`);

/** How many chunks the request stream may read ahead of the receiver (`Readable.from` keeps its buffer full). */
const READ_AHEAD = 16;

/** Fails unless at least `receivedBytes` of what was offered so far is already on disk. */
async function assertSpooled(dataDir: string, receivedBytes: number): Promise<void> {
  const onDisk = await spooledBytes(dataDir);
  assert.ok(onDisk >= receivedBytes - CARRIED, `${onDisk} of ${receivedBytes} received bytes are on disk`);
}

/** Resolves once `condition` holds; fails the test if it does not within a few seconds. */
async function waitFor(condition: () => Promise<boolean>): Promise<void> {
  for (let tries = 0; !(await condition()); tries += 1) {
    assert.ok(tries < 1_000, "the condition was not met in time");
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

test("a large upload is written to disk while it arrives instead of being collected in memory", async (context) => {
  const dataDir = await tempWorkspace(context, "spooled-large");
  const chunks = 64;
  const expected = Buffer.alloc(MIB * chunks);
  for (let index = 0; index < chunks; index += 1) expected.fill(index + 1, index * MIB, (index + 1) * MIB);
  async function* body(): AsyncGenerator<Buffer> {
    yield partHead("big.bin");
    for (let index = 0; index < chunks; index += 1) {
      // Asked for chunk `index`: the chunks before it were offered a while ago
      // (the stream reads at most `READ_AHEAD` chunks ahead of the receiver),
      // so they have to be on disk already rather than waiting in memory for
      // the body to end.
      await assertSpooled(dataDir, Math.max(0, index - READ_AHEAD) * MIB);
      yield expected.subarray(index * MIB, (index + 1) * MIB);
    }
    yield Buffer.concat([Buffer.from("\r\n"), CLOSING_BOUNDARY]);
  }
  const batch = await readMultipartUploads(streamedRequest(body()), { maxFileBytes: 0, maxRequestBytes: 0 }, dataDir);
  context.after(() => batch.dispose());
  assert.equal(batch.parts.length, 1);
  assert.equal(batch.parts[0]?.filename, "big.bin");
  assert.equal(batch.parts[0]?.file?.size, expected.length);
  // The part is a file that holds exactly what was sent, not a copy of it in memory.
  assert.deepEqual(Object.keys(batch.parts[0]!).sort(), ["fieldName", "file", "filename"]);
  assert.deepEqual(await readFile(batch.parts[0]!.file!.path), expected);
  await batch.dispose();
  assert.deepEqual(await spooledFiles(dataDir), []);
});

test("a request past its byte limit is refused while it arrives and leaves nothing spooled", async (context) => {
  const dataDir = await tempWorkspace(context, "request-limit");
  const maxRequestBytes = 8 * MIB;
  let offered = 0;
  async function* body(): AsyncGenerator<Buffer> {
    yield partHead("endless.bin");
    while (true) {
      offered += 1;
      yield Buffer.alloc(MIB, 1);
    }
  }
  const request = streamedRequest(body());
  await assert.rejects(
    readMultipartUploads(request, { maxFileBytes: 0, maxRequestBytes }, dataDir),
    {
      code: "PAYLOAD_TOO_LARGE",
      message: `Workspace upload exceeds the ${maxRequestBytes} byte limit`,
    },
  );
  // Refused at the chunk that crossed the line, not once the body ended: that is
  // the eighth or ninth chunk, and the request was stopped right there.
  assert.ok(offered >= 8 && offered <= 9, `${offered} chunks were offered`);
  assert.equal(request.destroyed, true);
  assert.deepEqual(await spooledFiles(dataDir), []);
});

test("an interrupted request leaves nothing of what it had received", async (context) => {
  const dataDir = await tempWorkspace(context, "interrupted");
  async function* body(): AsyncGenerator<Buffer> {
    yield partHead("partial.bin");
    yield Buffer.alloc(MIB, 1);
    yield Buffer.alloc(MIB, 1);
    // Two chunks had been received and were on disk when the client goes away.
    await waitFor(async () => (await spooledBytes(dataDir)) >= 2 * MIB - CARRIED);
    throw Object.assign(new Error("aborted"), { code: "ECONNRESET" });
  }
  await assert.rejects(
    readMultipartUploads(streamedRequest(body()), { maxFileBytes: 0, maxRequestBytes: 0 }, dataDir),
    { code: "ECONNRESET" },
  );
  assert.deepEqual(await spooledFiles(dataDir), []);
});

test("a file past the per-file limit stops being kept while it arrives and fails on its own", async (context) => {
  const dataDir = await tempWorkspace(context, "file-limit");
  const chunkBytes = 64 * 1024;
  const maxFileBytes = 16 * chunkBytes;
  async function* body(): AsyncGenerator<Buffer> {
    yield filePart("first.txt", Buffer.from("12345"));
    yield partHead("too-big.bin");
    for (let index = 0; index < 32; index += 1) {
      if (index === 24) {
        // Past the limit (1.5 MiB of a 1 MiB file was offered): the spooled
        // content of the oversized part is gone while the part is still
        // arriving, and the file before it is still spooled.
        await waitFor(async () => !(await spooledFiles(dataDir)).some((file) => file.endsWith("/part-1")));
        assert.deepEqual((await spooledFiles(dataDir)).map((file) => file.split("/")[1]), ["part-0"]);
      }
      yield Buffer.alloc(chunkBytes, 1);
    }
    yield Buffer.concat([Buffer.from("\r\n"), filePart("second.txt", Buffer.from("abcde")), CLOSING_BOUNDARY]);
  }
  const batch = await readMultipartUploads(streamedRequest(body()), { maxFileBytes, maxRequestBytes: 0 }, dataDir);
  context.after(() => batch.dispose());
  assert.deepEqual(batch.parts.map((part) => part.filename), ["first.txt", "too-big.bin", "second.txt"]);
  assert.equal(batch.parts[1]?.refusal?.code, "PAYLOAD_TOO_LARGE");
  assert.match(String(batch.parts[1]?.refusal?.message), new RegExp(`${maxFileBytes} byte upload limit`));
  assert.equal(batch.parts[1]?.file, undefined);
  const workspace = await tempWorkspace(context, "file-limit-workspace");
  const result = await uploadWorkspaceParts({
    conflict: "rename",
    limits: { maxFileBytes, maxRequestBytes: 0, maxWorkspaceBytes: 0 },
    listFiles: async () => [],
    parts: batch.parts,
    workspaceRoot: workspace,
  });
  // The oversized file fails on its own; the files before and after it still land.
  assert.deepEqual(result.uploaded.map((item) => item.status), ["created", "failed", "created"]);
  assert.deepEqual(result.errors.map((item) => item.name), ["too-big.bin"]);
  assert.equal(await readFile(resolve(workspace, "first.txt"), "utf8"), "12345");
  assert.equal(await readFile(resolve(workspace, "second.txt"), "utf8"), "abcde");
  await batch.dispose();
  assert.deepEqual(await spooledFiles(dataDir), []);
});

/** `body` as a request that delivers at most `chunkBytes` at a time. */
function chunkedRequest(boundary: string, body: Buffer, chunkBytes: number): IncomingMessage {
  const chunks: Buffer[] = [];
  for (let offset = 0; offset < body.length; offset += chunkBytes) chunks.push(body.subarray(offset, offset + chunkBytes));
  const request = Readable.from(chunks) as IncomingMessage;
  request.headers = { "content-type": `multipart/form-data; boundary=${boundary}` };
  return request;
}

test("a body split at any byte boundary is read like the same body in one chunk", async (context) => {
  const boundary = "----sa-split-upload";
  // A preamble, a field that is not a file, a content that resembles a delimiter, and an epilogue.
  const body = Buffer.from([
    "preamble the parser skips\r\n",
    `--${boundary}`,
    'Content-Disposition: form-data; name="kind"',
    "",
    "data",
    `--${boundary}`,
    'Content-Disposition: form-data; name="files"; filename="first.bin"',
    "Content-Type: application/octet-stream",
    "",
    "\u0000\u0001\u0002--not-a-boundary\r\n\u0003",
    `--${boundary}`,
    "Content-Disposition: form-data; name=\"files\"; filename*=UTF-8''second%20file.csv",
    "",
    "a,b\r\nc,d",
    `--${boundary}--`,
    "epilogue\r\n",
  ].join("\r\n"));
  const expected = [
    { content: "\u0000\u0001\u0002--not-a-boundary\r\n\u0003", filename: "first.bin" },
    { content: "a,b\r\nc,d", filename: "second file.csv" },
  ];
  for (const chunkBytes of [body.length, 1, 7, 64, 4096]) {
    const dataDir = await tempWorkspace(context, `split-${chunkBytes}`);
    const batch = await readMultipartUploads(chunkedRequest(boundary, body, chunkBytes), limits, dataDir);
    const parts = [];
    for (const part of batch.parts) parts.push({ content: await readFile(part.file!.path, "utf8"), filename: part.filename });
    await batch.dispose();
    assert.deepEqual(parts, expected, `chunks of ${chunkBytes} bytes`);
    assert.deepEqual(await spooledFiles(dataDir), []);
  }
});

test("a part header past its ceiling is refused instead of being collected", async (context) => {
  const dataDir = await tempWorkspace(context, "header-ceiling");
  for (const [headerBytes, accepted] of [[8 * 1024, true], [64 * 1024, false]] as const) {
    const target = join(dataDir, String(headerBytes));
    await mkdir(target, { recursive: true });
    const request = multipartUpload("----sa-long-header", [
      {
        content: "payload",
        headers: ['Content-Disposition: form-data; name="files"; filename="notes.txt"', `X-Note: ${"n".repeat(headerBytes)}`],
      },
    ]);
    const reading = readMultipartUploads(request, { maxFileBytes: 0, maxRequestBytes: 0 }, target);
    if (accepted) {
      const batch = await reading;
      context.after(() => batch.dispose());
      assert.equal(await readFile(batch.parts[0]!.file!.path, "utf8"), "payload");
      assert.deepEqual((await spooledFiles(target)).map((file) => file.split("/")[1]), ["part-0"]);
    } else {
      await assert.rejects(reading, (error) => {
        assert.match((error as Error).message, /multipart headers are malformed/);
        // The route answers 400 by this code, not the wording.
        assert.equal((error as { code?: string }).code, WORKSPACE_UPLOAD_HEADERS_MALFORMED_CODE);
        return true;
      });
      assert.deepEqual(await spooledFiles(target), []);
    }
  }
});

test("a malformed body keeps its refusal and leaves nothing spooled", async (context) => {
  const boundary = "----sa-malformed";
  const head = `--${boundary}\r\nContent-Disposition: form-data; name="files"; filename="a.txt"\r\n\r\n`;
  const cases: Array<[string, string, RegExp]> = [
    ["a delimiter followed by neither a line break nor the closing dashes", `--${boundary}XX`, /multipart body is malformed/],
    ["a body that ends right after a delimiter", `${head}content\r\n--${boundary}`, /multipart body is malformed/],
    ["a part whose headers never end", head.replace("\r\n\r\n", "\r\n"), /multipart headers are malformed/],
    ["a part that is never closed", `${head}content`, /no closing boundary/],
    ["no file field at all", `--${boundary}\r\nContent-Disposition: form-data; name="kind"\r\n\r\ndata\r\n--${boundary}--\r\n`, /at least one file field/],
  ];
  for (const [index, [label, text, refusal]] of cases.entries()) {
    for (const chunkBytes of [text.length, 1]) {
      const dataDir = await tempWorkspace(context, `malformed-${index}-${chunkBytes}`);
      await assert.rejects(
        readMultipartUploads(chunkedRequest(boundary, Buffer.from(text), chunkBytes), limits, dataDir),
        refusal,
        `${label} (chunks of ${chunkBytes} bytes)`,
      );
      assert.deepEqual(await spooledFiles(dataDir), [], label);
    }
  }
});
