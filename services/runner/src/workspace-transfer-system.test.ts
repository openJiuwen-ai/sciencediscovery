// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0 (the "License");

import { responseJson } from "../../../test/helpers/st-assertions.js";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readdir, stat, writeFile } from "node:fs/promises";
import { request } from "node:http";
import { resolve } from "node:path";
import type { RemoteWorkspaceSnapshot } from "@sciencediscovery/schema";
import { observe, runnerProcess, runnerToken } from "../../../test/helpers/runner-process.js";
import { createTest } from "../../../test/support/tagged/compat.mjs";

const { test } = createTest(import.meta.url, {
  tags: ["category:st", "os:linux", "os:windows", "os:macos", "arch:amd64", "arch:arm64"],
});

const runnerConfig = { sandboxProvider: "none" as const };
const workspace = "system-transfer/workspace";
const workspaceQuery = new URLSearchParams({ workspace });
const authorization = { authorization: `Bearer ${runnerToken}` };
type Runner = Awaited<ReturnType<typeof runnerProcess>>;

function digest(bytes: Buffer): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function query(path: string, conflict?: "reject" | "overwrite"): URLSearchParams {
  return new URLSearchParams({ workspace, path, ...(conflict ? { conflict } : {}) });
}

function uploadHeaders(bytes: Buffer) {
  return { ...authorization, "x-workspace-size": String(bytes.length), "x-workspace-sha256": digest(bytes) };
}

function upload(runner: Runner, path: string, bytes: Buffer, conflict?: "reject" | "overwrite") {
  return fetch(`${runner.origin}/remote-workspace/transfer-file?${query(path, conflict)}`, {
    method: "PUT", headers: uploadHeaders(bytes), body: new Uint8Array(bytes), signal: AbortSignal.timeout(15_000),
  });
}

async function readWorkspaceFile(runner: Runner, path: string, snapshot?: RemoteWorkspaceSnapshot): Promise<Buffer> {
  const base = snapshot ? `/remote-workspace/snapshots/${snapshot.id}/file` : "/remote-workspace/file";
  const response = await runner.request(`${base}?${query(path)}`);
  assert.equal(response.status, 200, await response.clone().text());
  return Buffer.from(await response.arrayBuffer());
}

async function snapshot(runner: Runner, paths?: string[]): Promise<RemoteWorkspaceSnapshot> {
  const response = await runner.request("/remote-workspace/snapshots", "POST", { workspace, paths });
  assert.equal(response.status, 201, await response.clone().text());
  return await responseJson<RemoteWorkspaceSnapshot>(response);
}

test("a committed Runner snapshot remains readable after clearing, rewriting and restarting the same workspace", { timeout: 90_000 }, async t => {
  const original = Buffer.from([0, 1, 0xff, 4]);
  const replacement = Buffer.from([0xff, 0, 0x7f, 0, 5]);
  const runner = await runnerProcess(t, runnerConfig);
  assert.equal((await upload(runner, "result.bin", original)).status, 201);
  const saved = await snapshot(runner);
  assert.equal(saved.files.find(file => file.path === "result.bin")?.sha256, digest(original));

  assert.equal((await runner.request(`/remote-workspace?${workspaceQuery}`, "DELETE")).status, 200);
  assert.equal((await upload(runner, "result.bin", replacement)).status, 201);
  await runner.stop();

  const restarted = await runnerProcess(t, runnerConfig, runner.root);
  try {
    assert.deepEqual(await readWorkspaceFile(restarted, "result.bin", saved), original);
    assert.deepEqual(await readWorkspaceFile(restarted, "result.bin"), replacement);
    const latest = await snapshot(restarted);
    assert.notEqual(latest.id, saved.id);
    assert.deepEqual(latest.files.map(({ path, size, sha256 }) => ({ path, size, sha256 })), [
      { path: "result.bin", size: replacement.length, sha256: digest(replacement) },
    ]);
  } finally {
    await restarted.stop();
  }
});

test("disconnecting during a verified overwrite preserves the committed bytes and permits a clean retry", { timeout: 90_000 }, async t => {
  const original = Buffer.from("previous immutable bytes");
  const replacement = Buffer.alloc(128 * 1024, 0x7a);
  const runner = await runnerProcess(t, runnerConfig);
  assert.equal((await upload(runner, "result.bin", original)).status, 201);
  const baseline = await snapshot(runner);
  const directory = resolve(runner.root, "remote-workspaces", workspace);

  const pending = request(`${runner.origin}/remote-workspace/transfer-file?${query("result.bin", "overwrite")}`, {
    method: "PUT", headers: { ...uploadHeaders(replacement), "content-length": replacement.length },
  });
  pending.on("error", () => { /* Destroying the unfinished upload closes its socket. */ });
  const disconnected = new Promise<void>(done => pending.once("close", done));
  pending.setTimeout(15_000, () => pending.destroy());
  t.after(() => { pending.destroy(); });
  const prefix = replacement.subarray(0, 8 * 1024);
  pending.write(prefix);
  const stage = await observe(async () => (await readdir(directory)).find(name => name.startsWith("result.bin.transfer-")),
    value => value !== undefined, "Runner starts writing the verified upload");
  assert.ok(stage);
  await observe(() => stat(resolve(directory, stage)).then(info => info.size), size => size === prefix.length,
    "Runner consumes a partial body before disconnect");
  assert.deepEqual(await readWorkspaceFile(runner, "result.bin"), original);
  pending.destroy();
  await disconnected;

  await observe(() => readdir(directory), entries => entries.length === 1 && entries[0] === "result.bin", "Runner removes the abandoned temporary upload");
  assert.deepEqual((await snapshot(runner)).files, baseline.files);
  assert.deepEqual(await readWorkspaceFile(runner, "result.bin"), original);
  const retry = await upload(runner, "result.bin", replacement, "overwrite");
  assert.equal(retry.status, 201, await retry.clone().text());
  assert.deepEqual(await readWorkspaceFile(runner, "result.bin"), replacement);
  assert.deepEqual(await readWorkspaceFile(runner, "result.bin", baseline), original);
});

test("verified overwrites charge the replacement delta and refuse an over-quota write without changing the workspace", { timeout: 90_000 }, async t => {
  const runner = await runnerProcess(t, { ...runnerConfig, maxWorkspaceBytes: 12 });
  assert.equal((await upload(runner, "keep.txt", Buffer.from("keep"))).status, 201);
  assert.equal((await upload(runner, "result.bin", Buffer.alloc(4, 0x61))).status, 201);
  const atCap = Buffer.alloc(8, 0x62);
  const replaced = await upload(runner, "result.bin", atCap, "overwrite");
  assert.equal(replaced.status, 201, await replaced.clone().text());
  assert.deepEqual(await replaced.json(), { path: "result.bin", size: atCap.length, sha256: digest(atCap) });
  const before = await snapshot(runner);

  const rejected = await upload(runner, "result.bin", Buffer.alloc(9, 0x63), "overwrite");
  assert.equal(rejected.status, 400, await rejected.clone().text());
  assert.match(await rejected.text(), /workspace exceeds its execution quota/i);
  assert.deepEqual((await snapshot(runner)).files, before.files);
  assert.deepEqual(await readWorkspaceFile(runner, "result.bin"), atCap);
  assert.deepEqual(await readWorkspaceFile(runner, "keep.txt"), Buffer.from("keep"));
});

test("concurrent no-overwrite transfers publish exactly one verified file and its matching snapshot", { timeout: 90_000 }, async t => {
  const runner = await runnerProcess(t, runnerConfig);
  const candidates = [Buffer.alloc(64 * 1024, 0x61), Buffer.alloc(64 * 1024, 0x62)];
  const responses = await Promise.all(candidates.map(bytes => upload(runner, "result.bin", bytes, "reject")));
  assert.deepEqual(responses.map(response => response.status).sort(), [201, 400]);
  const winner = responses.findIndex(response => response.status === 201);
  const bytes = candidates[winner]!;
  assert.deepEqual(await responses[winner]!.json(), { path: "result.bin", size: bytes.length, sha256: digest(bytes) });
  assert.match(await responses[1 - winner]!.text(), /workspace file already exists/i);
  const saved = await snapshot(runner);
  assert.deepEqual(saved.files.map(file => [file.path, file.size, file.sha256]), [["result.bin", bytes.length, digest(bytes)]]);
  assert.deepEqual(await readWorkspaceFile(runner, "result.bin", saved), bytes);
  assert.deepEqual(await readdir(resolve(runner.root, "remote-workspaces", workspace)), ["result.bin"]);
});

test("overlapping selections export each file once and cannot later read an unselected prefix sibling", { timeout: 90_000 }, async t => {
  const runner = await runnerProcess(t, runnerConfig);
  for (const path of ["data/input.csv", "data/sub/output.csv", "data-old/legacy.csv", "notes.txt"]) {
    assert.equal((await upload(runner, path, Buffer.from(path))).status, 201);
  }
  const selected = ["data", "data/sub/output.csv", "data", "missing"];
  const saved = await snapshot(runner, selected);
  assert.deepEqual(saved.files.map(file => file.path), ["data/input.csv", "data/sub/output.csv"]);
  const selectedList = await runner.request("/remote-workspace/files", "POST", { workspace, paths: selected });
  assert.equal(selectedList.status, 200);
  assert.deepEqual((await selectedList.json() as Array<{ path: string }>).map(file => file.path), saved.files.map(file => file.path));
  for (const file of saved.files) assert.deepEqual(await readWorkspaceFile(runner, file.path, saved), Buffer.from(file.path));
  const denied = await runner.request(`/remote-workspace/snapshots/${saved.id}/file?${query("data-old/legacy.csv")}`);
  assert.equal(denied.status, 400);
  assert.match(await denied.text(), /not selected/);
  assert.deepEqual(await readWorkspaceFile(runner, "data-old/legacy.csv"), Buffer.from("data-old/legacy.csv"));
});

test("an empty verified upload completely replaces the old bytes while the prior export remains readable", { timeout: 90_000 }, async t => {
  const runner = await runnerProcess(t, runnerConfig);
  const original = Buffer.from("old nonempty payload");
  assert.equal((await upload(runner, "empty.dat", original)).status, 201);
  const previous = await snapshot(runner);

  const receipt = await upload(runner, "empty.dat", Buffer.alloc(0), "overwrite");
  assert.equal(receipt.status, 201, await receipt.clone().text());
  assert.deepEqual(await receipt.json(), { path: "empty.dat", size: 0, sha256: digest(Buffer.alloc(0)) });
  const current = await snapshot(runner);
  assert.equal(current.files[0]?.size, 0);
  assert.deepEqual(await readWorkspaceFile(runner, "empty.dat", current), Buffer.alloc(0));
  assert.deepEqual(await readWorkspaceFile(runner, "empty.dat", previous), original);
});

test("complete uploads with the wrong declared size never replace the committed file", { timeout: 90_000 }, async t => {
  const runner = await runnerProcess(t, runnerConfig);
  const original = Buffer.from("committed");
  const replacement = Buffer.from("new payload");
  assert.equal((await upload(runner, "checked.txt", original)).status, 201);
  const before = await snapshot(runner);
  for (const [size, error] of [[replacement.length - 1, /byte limit/], [replacement.length + 1, /size changed/]] as const) {
    const refused = await fetch(`${runner.origin}/remote-workspace/transfer-file?${query("checked.txt", "overwrite")}`, {
      method: "PUT", headers: { ...uploadHeaders(replacement), "x-workspace-size": String(size) },
      body: new Uint8Array(replacement), signal: AbortSignal.timeout(15_000),
    });
    assert.equal(refused.status, 400);
    assert.match(await refused.text(), error);
    assert.deepEqual(await readWorkspaceFile(runner, "checked.txt"), original);
    assert.deepEqual((await snapshot(runner)).files, before.files);
  }
  assert.equal((await upload(runner, "checked.txt", replacement, "overwrite")).status, 201);
  assert.deepEqual(await readWorkspaceFile(runner, "checked.txt"), replacement);
});

test("an operator edit in an idle workspace is included in a new checkpoint without mutating prior checkpoint bytes", { timeout: 90_000 }, async t => {
  const runner = await runnerProcess(t, runnerConfig);
  const old = Buffer.from("first version");
  const changed = Buffer.from("file changed directly while idle");
  assert.equal((await upload(runner, "edited.txt", old)).status, 201);
  const initial = await snapshot(runner);
  await writeFile(resolve(runner.root, "remote-workspaces", workspace, "edited.txt"), changed);
  const checkpoint = await snapshot(runner, ["edited.txt"]);
  assert.equal(checkpoint.files[0]?.sha256, digest(changed));
  assert.deepEqual(await readWorkspaceFile(runner, "edited.txt", initial), old);
  assert.deepEqual(await readWorkspaceFile(runner, "edited.txt", checkpoint), changed);
});

test("verified overwrite of a directory name leaves the directory's committed descendants intact", { timeout: 90_000 }, async t => {
  const runner = await runnerProcess(t, runnerConfig);
  const child = Buffer.from("child contents");
  assert.equal((await upload(runner, "output/result.txt", child)).status, 201);
  const baseline = await snapshot(runner);
  const refusal = await upload(runner, "output", Buffer.from("would replace a directory"), "overwrite");
  assert.equal(refusal.status, 400);
  assert.match(await refusal.text(), /special files/);
  assert.deepEqual(await readdir(resolve(runner.root, "remote-workspaces", workspace)), ["output"]);
  assert.deepEqual((await snapshot(runner)).files, baseline.files);
  assert.deepEqual(await readWorkspaceFile(runner, "output/result.txt"), child);
});

test("over-limit path selection is refused and an exact-limit subset exports only its claimed files", { timeout: 90_000 }, async t => {
  const runner = await runnerProcess(t, runnerConfig);
  assert.equal((await upload(runner, "unselected.txt", Buffer.from("outside selection"))).status, 201);
  const directory = resolve(runner.root, "remote-workspaces", workspace);
  const paths = Array.from({ length: 51 }, (_, index) => `sample-${String(index).padStart(2, "0")}.txt`);
  await Promise.all(paths.map(path => writeFile(resolve(directory, path), path)));
  const refused = await runner.request("/remote-workspace/snapshots", "POST", { workspace, paths });
  assert.equal(refused.status, 400);
  assert.match(await refused.text(), /at most 50 paths/);
  const selected = await snapshot(runner, paths.slice(0, 50));
  assert.deepEqual(selected.files.map(file => file.path), paths.slice(0, 50));
  assert.deepEqual(await readWorkspaceFile(runner, paths[49]!, selected), Buffer.from(paths[49]!));
  assert.deepEqual(await readWorkspaceFile(runner, paths[50]!), Buffer.from(paths[50]!));
});
