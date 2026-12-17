// Copyright (C) 2026 Huawei Technologies Co., Ltd.
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import type { SystemQuotaSettings, WorkspaceFile, WorkspaceFileProvenance } from "@sciencediscovery/schema";
import type { TestContext } from "node:test";
import { createTest } from "../../../test/support/tagged/compat.mjs";
import { apiFixture } from "./http.fixture.js";
import type { WorkspaceUploadResult } from "./workspace-upload.js";

const { test } = createTest(import.meta.url, {
  tags: ["category:st", "swarm:required", "os:linux", "os:windows", "os:macos", "arch:amd64", "arch:arm64", "model:none"],
});

async function body<T>(response: Response, status = 200): Promise<T> {
  assert.equal(response.status, status, await response.clone().text());
  return await response.json() as T;
}

type Upload = { name: string; bytes: Buffer };
const hash = (contents: Buffer) => createHash("sha256").update(contents).digest("hex");
const text = (name: string, value: string): Upload => ({ name, bytes: Buffer.from(value) });

async function setup(t: TestContext) {
  const api = await apiFixture(t);
  const { firstSession } = await body<{ firstSession: { id: string } }>(
    await api.json("/api/projects", { name: "Owned workspace" }, "POST"), 201,
  );
  const scope = `/api/sessions/${firstSession.id}`;
  const put = (uploads: Upload[], policy?: string) => {
    const form = new FormData();
    for (const item of uploads) form.append("files", new Blob([new Uint8Array(item.bytes)]), item.name);
    return api.request(`${scope}/workspace/upload${policy ? `?conflict=${policy}` : ""}`, { method: "POST", body: form });
  };
  const rawMultipart = (boundary: string, payload: Uint8Array) => api.request(`${scope}/workspace/upload`, {
    method: "POST", headers: { "content-type": `multipart/form-data; boundary="${boundary}"` },
    body: new Uint8Array(payload),
  });
  const open = (name: string, preview = false) => api.request(`${scope}/file?${new URLSearchParams({ path: name, preview: String(preview) })}`);
  const read = async (name: string) => {
    const response = await open(name);
    assert.equal(response.status, 200, await response.clone().text());
    return Buffer.from(await response.arrayBuffer());
  };
  const list = async () => body<WorkspaceFile[]>(await api.request(`${scope}/files`));
  const provenance = async (name: string) =>
    body<WorkspaceFileProvenance>(await api.request(`${scope}/workspace/provenance?path=${encodeURIComponent(name)}`));
  const quotas = async (change: Partial<SystemQuotaSettings>) => {
    const before = await body<SystemQuotaSettings>(await api.request("/api/quota-settings"));
    return body<SystemQuotaSettings>(await api.json("/api/quota-settings", { ...before, ...change }));
  };
  const reopen = async () => { await api.stop(); await api.start(); };
  return { api, scope, put, rawMultipart, open, read, list, provenance, quotas, reopen };
}

test("one oversized part does not consume the budget of later files or create a provenance revision", async t => {
  const target = await setup(t);
  await target.quotas({ uploadMaxFileBytes: 5, runnerMaxWorkspaceBytes: 10 });
  const input = [text("first.txt", "12345"), text("too-big.txt", "123456"), text("second.txt", "abcde")];
  const result = await body<WorkspaceUploadResult>(await target.put(input), 201);
  assert.deepEqual(result.uploaded.map(entry => entry.status), ["created", "failed", "created"]);
  assert.deepEqual(result.errors.map(entry => entry.name), ["too-big.txt"]);
  assert.match(result.errors[0]!.error, /5 byte upload limit/);
  await target.reopen();
  assert.deepEqual((await target.list()).map(file => file.path).sort(), ["first.txt", "second.txt"]);
  assert.equal((await target.open("too-big.txt")).status, 404);
  assert.equal((await target.api.request(`${target.scope}/workspace/provenance?path=too-big.txt`)).status, 404);
  for (const item of [input[0]!, input[2]!]) assert.deepEqual(await target.read(item.name), item.bytes);
});

test("a part header past its ceiling answers 400 and writes nothing", async t => {
  const target = await setup(t);
  const boundary = "Owned-header-ceiling-boundary";
  const payload = Buffer.concat([
    Buffer.from(
      `--${boundary}\r\nContent-Disposition: form-data; name="files"; filename="notes.txt"\r\n`
        + `X-Note: ${"n".repeat(64 * 1024)}\r\n\r\n`,
    ),
    Buffer.from("payload"),
    Buffer.from(`\r\n--${boundary}--\r\n`),
  ]);
  const refusal = await target.rawMultipart(boundary, payload);
  assert.equal(refusal.status, 400, await refusal.clone().text());
  assert.match(await refusal.text(), /multipart headers are malformed/);
  assert.deepEqual(await target.list(), []);
  await target.reopen();
  assert.deepEqual(await target.list(), []);
});

test("a single request exceeding the multipart-byte cap writes neither content nor metadata before retry", async t => {
  const target = await setup(t);
  await target.quotas({ uploadMaxRequestBytes: 64 });
  const file = text("request-bound.txt", "owned payload");
  const rejected = await body<{ error: string }>(await target.put([file]), 413);
  assert.match(rejected.error, /64 byte limit/);
  assert.deepEqual(await target.list(), []);
  await target.reopen();
  assert.deepEqual(await target.list(), []);
  assert.equal((await target.api.request(`${target.scope}/workspace/provenance?path=request-bound.txt`)).status, 404);
  await target.quotas({ uploadMaxRequestBytes: 0 });
  await body<WorkspaceUploadResult>(await target.put([file]), 201);
  assert.deepEqual(await target.read(file.name), file.bytes);
});

test("a smaller replacement immediately frees space for a following multipart member at the exact workspace quota", async t => {
  const target = await setup(t);
  await target.quotas({ runnerMaxWorkspaceBytes: 10, uploadMaxFileBytes: 20 });
  await body(await target.put([text("existing.txt", "1234567890")]), 201);
  const result = await body<WorkspaceUploadResult>(await target.put(
    [text("existing.txt", "new!"), text("uses-space.txt", "123456"), text("extra.txt", "x")], "overwrite",
  ), 201);
  assert.deepEqual(result.uploaded.map(entry => entry.status), ["overwritten", "created", "failed"]);
  assert.match(result.errors[0]!.error, /10 byte workspace quota/);
  await target.reopen();
  assert.deepEqual((await target.list()).map(file => [file.path, file.size]).sort(),
    [["existing.txt", 4], ["uses-space.txt", 6]]);
  assert.equal((await target.provenance("existing.txt")).revisions.length, 2);
});

test("an empty replacement remains readable with an empty hash and the previous provenance revision preserved", async t => {
  const target = await setup(t);
  const bytes = Buffer.from("the originally staged bytes");
  const name = "template.txt";
  await body(await target.put([{ name, bytes }]), 201);
  const result = await body<WorkspaceUploadResult>(await target.put([text(name, "")], "overwrite"), 201);
  assert.deepEqual(result.uploaded, [{ originalName: name, path: name, status: "overwritten", size: 0, hash: hash(Buffer.alloc(0)) }]);
  await target.reopen();
  const preview = await target.open(name, true);
  assert.equal(preview.status, 200);
  assert.equal(preview.headers.get("x-workspace-file-size"), "0");
  assert.equal(preview.headers.get("x-workspace-preview-truncated"), "false");
  assert.equal((await preview.arrayBuffer()).byteLength, 0);
  assert.equal((await target.provenance(name)).revisions.length, 2);
});

test("a Unicode extended multipart filename is canonical on disk and can be read back after an API restart", async t => {
  const target = await setup(t);
  const boundary = "Owned-extended-filename-boundary";
  const name = "测定 café;2.csv";
  const content = Buffer.from("index,value\n0,5\n");
  const payload = Buffer.concat([
    Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="files"; filename="fallback.csv"; filename*=UTF-8''${encodeURIComponent(name)}\r\n\r\n`),
    content, Buffer.from(`\r\n--${boundary}--\r\n`),
  ]);
  const receipt = await body<WorkspaceUploadResult>(await target.rawMultipart(boundary, payload), 201);
  assert.equal(receipt.uploaded[0]?.path, name);
  assert.equal(receipt.uploaded[0]?.hash, hash(content));
  await target.reopen();
  assert.deepEqual((await target.list()).map(file => file.path), [name]);
  assert.deepEqual(await target.read(name), content);
});

test("a browser file preview stops at its independent byte cap while the full download retains the suffix", async t => {
  const target = await setup(t);
  const previewBytes = 256 * 1024;
  const name = "owned-preview.txt";
  const contents = Buffer.concat([Buffer.alloc(previewBytes, 0x31), Buffer.from("trailing evidence α")]);
  await body(await target.put([{ name, bytes: contents }]), 201);
  const preview = await target.open(name, true);
  assert.equal(preview.status, 200);
  assert.equal(preview.headers.get("x-workspace-file-size"), String(contents.length));
  assert.equal(preview.headers.get("x-workspace-preview-truncated"), "true");
  assert.deepEqual(Buffer.from(await preview.arrayBuffer()), contents.subarray(0, previewBytes));
  await target.reopen();
  assert.deepEqual(await target.read(name), contents);
});

test("parallel rename uploads allocate distinct paths and expose matching file and receipt bytes after restart", async t => {
  const target = await setup(t);
  const first = text("owned-collision.txt", "first browser connection");
  const second = text("owned-collision.txt", "second browser connection");
  const [a, b] = await Promise.all([target.put([first]), target.put([second])]);
  const receipts = await Promise.all([body<WorkspaceUploadResult>(a, 201), body<WorkspaceUploadResult>(b, 201)]);
  const uploads = receipts.map(receipt => receipt.uploaded[0]!);
  assert.deepEqual(uploads.map(item => item.status).sort(), ["created", "renamed"]);
  assert.deepEqual(uploads.map(item => item.path).sort(), ["owned-collision-1.txt", "owned-collision.txt"]);
  await target.reopen();
  for (const [index, item] of uploads.entries()) {
    const expected = [first, second][index]!;
    assert.equal(item.hash, hash(expected.bytes));
    assert.deepEqual(await target.read(item.path!), expected.bytes);
  }
});

test("an archived conversation keeps its old workspace but rejects an upload until restored", async t => {
  const target = await setup(t);
  const original = text("record.txt", "original observation");
  const replacement = text("record.txt", "revised observation");
  await body(await target.put([original]), 201);
  await body(await target.api.request(`${target.scope}/archive`, { method: "POST" }));
  await target.reopen();
  const refusal = await target.put([replacement], "overwrite");
  assert.equal(refusal.status, 409, await refusal.clone().text());
  assert.match(await refusal.text(), /archived/i);
  assert.deepEqual(await target.read(original.name), original.bytes);
  await body(await target.api.request(`${target.scope}/restore`, { method: "POST" }));
  await body(await target.put([replacement], "overwrite"), 201);
  assert.deepEqual(await target.read(original.name), replacement.bytes);
  assert.equal((await target.provenance(original.name)).revisions.length, 2);
});
