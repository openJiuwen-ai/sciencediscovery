// Copyright (C) 2026 Huawei Technologies Co., Ltd.
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile, readdir, rm } from "node:fs/promises";
import { resolve } from "node:path";
import type { TestContext } from "node:test";
import type { RemoteWorkspaceFile, RemoteWorkspaceSnapshot } from "@sciencediscovery/schema";
import { runnerProcess, runnerToken } from "../../../test/helpers/runner-process.js";
import { createTest } from "../../../test/support/tagged/compat.mjs";

const { test } = createTest(import.meta.url, {
  tags: ["category:st", "os:linux", "os:windows", "os:macos", "arch:amd64", "arch:arm64"],
});

const workspace = "measurement/session-a";
const sibling = "measurement/session-b";
const sha = (data: Uint8Array) => createHash("sha256").update(data).digest("hex");
const pathFor = (resource: string, key: string, path?: string, conflict?: string) =>
  `/remote-workspace${resource}?${new URLSearchParams({ workspace: key, ...(path ? { path } : {}), ...(conflict ? { conflict } : {}) })}`;

async function asJson<T>(response: Response, status: number): Promise<T> {
  assert.equal(response.status, status, await response.clone().text());
  return await response.json() as T;
}

async function setup(t: TestContext, maxWorkspaceBytes = 100_000_000) {
  const runner = await runnerProcess(t, { sandboxProvider: "none", maxWorkspaceBytes });
  const baseHeaders = { authorization: `Bearer ${runnerToken}`, connection: "close" };
  const put = (path: string, data: Uint8Array, { key = workspace, conflict }: { key?: string; conflict?: string } = {}) =>
    fetch(runner.origin + pathFor("/file", key, path, conflict), {
      method: "PUT", headers: baseHeaders, body: new Uint8Array(data), signal: AbortSignal.timeout(15_000),
    });
  const transfer = (path: string, data: Uint8Array, headers: Record<string, string> = {}) =>
    fetch(runner.origin + pathFor("/transfer-file", workspace, path, "overwrite"), {
      method: "PUT", headers: { ...baseHeaders, "x-workspace-size": String(data.length), "x-workspace-sha256": sha(data), ...headers },
      body: new Uint8Array(data), signal: AbortSignal.timeout(15_000),
    });
  const write = async (path: string, data: Uint8Array, key = workspace) => {
    assert.deepEqual(await asJson(await put(path, data, { key }), 201), { path, size: data.length });
  };
  const file = (path: string, key = workspace) => runner.request(pathFor("/file", key, path));
  const live = async (path: string, key = workspace) => {
    const response = await file(path, key);
    assert.equal(response.status, 200);
    return Buffer.from(await response.arrayBuffer());
  };
  const list = async (key = workspace) => asJson<RemoteWorkspaceFile[]>(await runner.request(pathFor("/files", key)), 200);
  const selected = (paths: string[], queryKey = workspace, bodyKey = workspace) =>
    runner.request(pathFor("/files", queryKey), "POST", { paths, workspace: bodyKey });
  const capture = async (key = workspace, paths?: string[]) => asJson<RemoteWorkspaceSnapshot>(
    await runner.request("/remote-workspace/snapshots", "POST", { workspace: key, paths }), 201,
  );
  const fromSnapshot = (captured: RemoteWorkspaceSnapshot, path: string) =>
    runner.request(pathFor(`/snapshots/${captured.id}/file`, captured.workspace, path));
  const clear = (key = workspace) => runner.request(pathFor("", key), "DELETE");
  const local = (...parts: string[]) => resolve(runner.root, "remote-workspaces", ...workspace.split("/"), ...parts);
  return { put, transfer, write, list, selected, capture, fromSnapshot, clear, file, live, local };
}

test("Unicode and percent characters in a valid workspace filename round-trip through list, live download and snapshot", async t => {
  const f = await setup(t);
  const path = "results/光谱 50%+α.txt";
  const data = Buffer.from("峰值：两份\r\n");
  await f.write(path, data);
  assert.deepEqual((await f.list()).map(file => [file.path, file.size]), [[path, data.length]]);
  assert.deepEqual(await f.live(path), data);
  const captured = await f.capture(workspace, [path]);
  assert.deepEqual(captured.files.map(row => [row.path, row.sha256]), [[path, sha(data)]]);
  const download = await f.fromSnapshot(captured, path);
  assert.equal(download.status, 200);
  assert.deepEqual(Buffer.from(await download.arrayBuffer()), data);
});

test("an empty live file is versioned with its zero length and canonical content digest", async t => {
  const f = await setup(t);
  await f.write("empty-observation.txt", Buffer.alloc(0));
  const response = await f.file("empty-observation.txt");
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("content-length"), "0");
  assert.equal(response.headers.get("cache-control"), "no-store");
  assert.equal((await response.arrayBuffer()).byteLength, 0);
  const captured = await f.capture();
  assert.deepEqual(captured.files.map(row => [row.path, row.size, row.sha256]),
    [["empty-observation.txt", 0, sha(Buffer.alloc(0))]]);
});

test("a selection containing an absent name still returns the other requested file with its recorded modification time", async t => {
  const f = await setup(t);
  await f.write("chosen/data.txt", Buffer.from("experiment"));
  await f.write("other/file.txt", Buffer.from("unselected"));
  const result = await asJson<RemoteWorkspaceFile[]>(await f.selected(["chosen/data.txt", "missing.txt"]), 200);
  assert.deepEqual(result, (await f.list()).filter(row => row.path === "chosen/data.txt"));
  assert.ok(Number.isFinite(Date.parse(result[0]!.modifiedAt)));
});

test("a POST file-list request uses its explicit workspace and returns that collection only", async t => {
  const f = await setup(t);
  await f.write("return.txt", Buffer.from("in the query"));
  await f.write("return.txt", Buffer.from("in the request body"), sibling);
  const rows = await asJson<RemoteWorkspaceFile[]>(await f.selected(["return.txt"], workspace, sibling), 200);
  assert.deepEqual(rows.map(row => [row.path, row.size]), [["return.txt", 19]]);
  assert.equal((await f.live("return.txt")).toString(), "in the query");
  assert.equal((await f.live("return.txt", sibling)).toString(), "in the request body");
});

test("repeatedly clearing one workspace commits an empty snapshot while leaving another workspace and its export intact", async t => {
  const f = await setup(t);
  await f.write("removed.txt", Buffer.from("removed content"));
  await f.write("other.txt", Buffer.from("retained content"), sibling);
  const other = await f.capture(sibling);
  assert.deepEqual(await asJson(await f.clear(), 200), { deleted: true });
  assert.deepEqual(await asJson(await f.clear(), 200), { deleted: true });
  assert.deepEqual((await f.capture()).files, []);
  assert.deepEqual((await f.list(sibling)).map(row => row.path), ["other.txt"]);
  const captured = await f.fromSnapshot(other, "other.txt");
  assert.equal(captured.status, 200);
  assert.equal(await captured.text(), "retained content");
});

test("overlapping legacy creates of the same file publish one complete byte sequence and no staging file", async t => {
  const f = await setup(t);
  const first = Buffer.from([0x00, 0xff, 0x00, 0xff]);
  const second = Buffer.from([0x7f, 0x7f, 0x7f]);
  const outcomes = await Promise.all([f.put("legacy-publish.bin", first), f.put("legacy-publish.bin", second)]);
  assert.deepEqual(outcomes.map(row => row.status).sort(), [201, 409]);
  const accepted = outcomes[0]!.status === 201 ? first : second;
  assert.deepEqual(await f.live("legacy-publish.bin"), accepted);
  assert.deepEqual(await readdir(f.local()), ["legacy-publish.bin"]);
  assert.deepEqual((await f.capture()).files.map(row => row.sha256), [sha(accepted)]);
});

test("a workspace parent that became an ordinary file rejects a nested legacy write until the directory is restored", async t => {
  const f = await setup(t);
  const occupied = Buffer.from("currently a data file");
  await f.write("notes", occupied);
  const denied = await f.put("notes/day-one.txt", Buffer.from("nested data"));
  assert.equal(denied.status, 400);
  assert.match(await denied.text(), /parent must be a real directory/);
  assert.deepEqual(await readFile(f.local("notes")), occupied);
  await rm(f.local("notes"));
  await f.write("notes/day-one.txt", Buffer.from("nested data"));
  assert.deepEqual((await f.capture()).files.map(row => row.path), ["notes/day-one.txt"]);
});

test("a complete replacement carrying the wrong checksum leaves the old live and newly exported bytes intact", async t => {
  const f = await setup(t);
  const initial = Buffer.from("starting values"), desired = Buffer.from("updated values");
  await f.write("verified.txt", initial);
  const refused = await f.transfer("verified.txt", desired, { "x-workspace-sha256": sha(initial) });
  assert.equal(refused.status, 400);
  assert.deepEqual(await f.live("verified.txt"), initial);
  assert.deepEqual((await f.capture()).files.map(row => row.sha256), [sha(initial)]);
  assert.deepEqual(await readdir(f.local()), ["verified.txt"]);
  assert.equal((await f.transfer("verified.txt", desired)).status, 201);
  assert.deepEqual(await f.live("verified.txt"), desired);
});

test("mode metadata outside the executable bits refuses a file copy before replacing it", async t => {
  const f = await setup(t);
  const original = Buffer.from("original report");
  await f.write("readme.txt", original);
  const candidate = Buffer.from("later report");
  const wrong = await f.transfer("readme.txt", candidate, { "x-workspace-executable": String(0o200) });
  assert.equal(wrong.status, 400);
  assert.match(await wrong.text(), /Invalid verified upload metadata/);
  assert.deepEqual(await f.live("readme.txt"), original);
  const corrected = await f.transfer("readme.txt", candidate, { "x-workspace-executable": "0" });
  assert.deepEqual(await asJson(corrected, 201), { path: "readme.txt", size: candidate.length, sha256: sha(candidate) });
  assert.deepEqual(await f.live("readme.txt"), candidate);
});

test("raw workspace overwrite charges only the difference against the published limit", async t => {
  const f = await setup(t, 12);
  await f.write("first.txt", Buffer.from("abcdef"));
  await f.write("second.txt", Buffer.from("ghijkl"));
  const oversized = await f.put("first.txt", Buffer.from("1234567"), { conflict: "overwrite" });
  assert.equal(oversized.status, 400);
  assert.match(await oversized.text(), /exceeds its execution quota/);
  assert.deepEqual((await f.list()).map(row => [row.path, row.size]), [["first.txt", 6], ["second.txt", 6]]);
  assert.equal((await f.put("first.txt", Buffer.from("12345"), { conflict: "overwrite" })).status, 201);
  await f.write("new-byte.txt", Buffer.from("x"));
  assert.equal((await f.live("first.txt")).toString(), "12345");
  assert.equal((await f.list()).reduce((total, row) => total + row.size, 0), 12);
});
