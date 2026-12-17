// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0 (the "License");

import { createTest } from "../../../test/support/tagged/compat.mjs";
const { test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64"] });
// The children below are plain Node processes with no TypeScript loader, so
// they import this package's build output. The file itself runs from `src/`
// under the shared plan and from `dist/` under `pnpm --filter … test`, so
// anchor on the package root instead of on whichever of the two it is in.
const built = (name: string) => new URL(`dist/${name}`, new URL("..", new URL(".", import.meta.url))).href;

import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { chmod, mkdir, mkdtemp, open, readFile, rm, symlink, utimes, writeFile, type FileHandle } from "node:fs/promises";
import { resolve } from "node:path";

import { CasStore, sha256 } from "./index.js";
import { canonicalize, RECORD_MEDIA_TYPE, RefStore, snapshotWorkspace, StepCommitCoordinator, VersionStore,
  type AgentStateRef, type DataRef, type TrajectoryStep, type WorkspaceTree } from "./versioning.js";

async function fixture(run: (store: VersionStore, root: string) => Promise<void>) {
  await mkdir(resolve(".tmp"), { recursive: true });
  const root = await mkdtemp(resolve(".tmp/versioning-"));
  try { await run(new VersionStore(resolve(root, "storage")), root); }
  finally { await rm(root, { recursive: true, force: true }); }
}

test("JCS matches RFC number and UTF-16 ordering rules and rejects non-JSON values", () => {
  assert.equal(canonicalize({ z: -0, a: [1e30, 4.50, 2e-3, 1e-27] }), '{"a":[1e+30,4.5,0.002,1e-27],"z":0}');
  assert.equal(canonicalize({ "10": 0, "2": 0 }), '{"10":0,"2":0}');
  assert.equal(canonicalize({ "€": 1, "😀": 2, "\r": 3 }), '{"\\r":3,"€":1,"😀":2}');
  for (const value of [NaN, Infinity, undefined, 1n, new Date(), "\ud800", [,], { a: undefined }]) {
    assert.throws(() => canonicalize(value));
  }
  const cycle: unknown[] = []; cycle.push(cycle);
  assert.throws(() => canonicalize(cycle));
});

test("dual pools preserve typed identity, concurrent writes and OCI layout", async () => fixture(async (store) => {
  const [data, state] = await Promise.all([store.put("data", "same"), store.put("agent-state", "same")]);
  assert.equal(data.digest, state.digest);
  assert.notEqual(store.objectPath(data), store.objectPath(state));
  await assert.rejects(store.readData(state as unknown as DataRef), /cross-pool/);
  if (false) {
    // @ts-expect-error State references cannot be passed to the Data API.
    await store.readData(state);
    // @ts-expect-error Data references cannot be passed to the State API.
    await store.readState(data);
  }
  assert.deepEqual(await Promise.all(Array.from({ length: 8 }, () => store.put("data", "same"))), Array(8).fill(data));
  assert.equal(JSON.parse(await readFile(resolve(store.poolRoot("data"), "oci-layout"), "utf8")).imageLayoutVersion, "1.0.0");
  const a = await store.putRecord("Test", { b: 2, a: 1 });
  const b = await store.putRecord("Test", { a: 1, b: 2 });
  assert.deepEqual(a, b);
  await writeFile(store.objectPath(data), "evil");
  // This instance admitted those bytes when it published them, so it does not
  // read them back on every put; corruption is caught by a read, and by a
  // store that has not admitted the object.
  await assert.rejects(new VersionStore(store.dataDir).put("data", "same"), /integrity/);
  await assert.rejects(store.readData(data), /integrity/);
}));

test("legacy hash reads survive new pool writes without moving the original", async () => fixture(async (store) => {
  const bytes = Buffer.from("legacy"); const digest = sha256(bytes);
  const old = resolve(store.dataDir, "cas", "sha256", digest.slice(0, 2), digest);
  await mkdir(resolve(old, ".."), { recursive: true }); await writeFile(old, bytes);
  const legacy = new CasStore(store.dataDir);
  assert.deepEqual(await legacy.read(digest), bytes);
  const ref = await new CasStore(store.dataDir, "data").put(bytes);
  assert.equal(ref.hash, digest);
  assert.deepEqual(await readFile(old), bytes);
  const source = resolve(store.dataDir, "large.bin"); const large = Buffer.alloc(300_000, 97);
  await writeFile(source, large);
  assert.equal((await legacy.putFile(source)).hash, sha256(large));
  assert.deepEqual(await legacy.read(sha256(large)), large);
  assert.deepEqual(await legacy.retain({ hash: digest, size: bytes.length }, "data"), {
    pool: "data", digest: `sha256:${digest}`, size: bytes.length, mediaType: "application/octet-stream",
  });
  await assert.rejects(legacy.retain({ hash: digest, size: bytes.length + 1 }, "data"), /integrity/);
}));

test("Linux tree preserves raw names, case, symlinks, empty directories and executable bits", async () => fixture(async (store, root) => {
  const workspace = resolve(root, "workspace"); await mkdir(workspace);
  for (const name of ["A", "a", "é", "é"]) await writeFile(resolve(workspace, name), "identical");
  await mkdir(resolve(workspace, "empty"));
  await symlink("../outside", resolve(workspace, "link"));
  const raw = Buffer.concat([Buffer.from(`${workspace}/`), Buffer.from([0xff])]); await writeFile(raw, "raw");
  const first = await snapshotWorkspace(store, workspace);
  assert.deepEqual(await snapshotWorkspace(store, workspace), first);
  const tree = (await store.readRecord<WorkspaceTree>(first)).value;
  assert.equal(tree.entries.length, 7);
  assert.ok(tree.entries.some((entry) => entry.name === "_w"));
  assert.ok(tree.entries.some((entry) => entry.type === "symlink" && Buffer.from(entry.target, "base64url").toString() === "../outside"));
  await chmod(resolve(workspace, "a"), 0o755);
  const executable = await snapshotWorkspace(store, workspace); assert.notEqual(executable.digest, first.digest);
  await utimes(resolve(workspace, "a"), 100, 100);
  assert.deepEqual(await snapshotWorkspace(store, workspace), executable);
  await writeFile(resolve(workspace, "a"), "different"); await utimes(resolve(workspace, "a"), 100, 100);
  assert.notEqual((await snapshotWorkspace(store, workspace)).digest, executable.digest);
  execFileSync("mkfifo", [resolve(workspace, "pipe")]);
  await assert.rejects(snapshotWorkspace(store, workspace), /rejects FIFO/);
}));

test("snapshot records excluded directories as excluded entries and skips their contents", async () => fixture(async (store, root) => {
  const workspace = resolve(root, "workspace"); await mkdir(workspace);
  await writeFile(resolve(workspace, "readme"), "hello");
  await mkdir(resolve(workspace, "deps"), { recursive: true });
  await writeFile(resolve(workspace, "deps", "pkg.py"), "big");
  const tree = (await store.readRecord<WorkspaceTree>(await snapshotWorkspace(store, workspace))).value;
  assert.deepEqual(tree.entries.map((entry) => Buffer.from(entry.name, "base64url").toString()).sort(), ["deps", "readme"]);
  const deps = tree.entries.find((entry) => entry.type === "excluded");
  assert.ok(deps);
  assert.equal(Buffer.from(deps!.name, "base64url").toString(), "deps");
}));

test("snapshot exclude is configurable and an empty list disables exclusion", async () => fixture(async (store, root) => {
  const workspace = resolve(root, "workspace"); await mkdir(workspace);
  await mkdir(resolve(workspace, "vendor"), { recursive: true });
  await writeFile(resolve(workspace, "vendor", "x"), "data");
  const excluded = (await store.readRecord<WorkspaceTree>(await snapshotWorkspace(store, workspace, { exclude: ["vendor"] }))).value;
  assert.ok(excluded.entries.some((entry) => entry.type === "excluded"));
  const included = (await store.readRecord<WorkspaceTree>(await snapshotWorkspace(store, workspace, { exclude: [] }))).value;
  assert.ok(included.entries.every((entry) => entry.type !== "excluded"));
}));

test("refs validate closure, rollback injected faults and retain every committed history root", async () => fixture(async (store) => {
  const refs = await RefStore.open(store);
  try {
    const leaf = await store.put("data", "file");
    const first = await store.putRecord("Root", { leaf });
    assert.equal(await store.validateClosure(first), 2);
    const undeclared = await store.put("agent-state", canonicalize({ schemaVersion: 1, kind: "Root", value: { leaf }, dependencies: [] }), RECORD_MEDIA_TYPE);
    await assert.rejects(refs.commit(store, "undeclared", null, undeclared), /Undeclared/);
    const future = await store.put("agent-state", canonicalize({ schemaVersion: 2, kind: "Root", value: {}, dependencies: [] }), RECORD_MEDIA_TYPE);
    await assert.rejects(store.readRecord(future), /Unsupported/);
    await refs.commit(store, "agent/head", null, first);
    const second = await store.putRecord("Root", { parent: first });
    for (const point of ["before-transaction", "after-live-ref"]) {
      await assert.rejects(refs.commit(store, "agent/head", first, second, (at) => { if (at === point) throw new Error("fault"); }), /fault/);
      assert.deepEqual(refs.head("agent/head"), first);
      assert.equal(refs.history("agent/head").length, 1);
    }
    await refs.commit(store, "agent/head", first, second);
    assert.deepEqual(refs.history("agent/head"), [first, second]);
    assert.equal(refs.roots().length, 2);
    // A new instance has admitted nothing, so its first commit checks the whole closure.
    await rm(store.objectPath(leaf));
    await assert.rejects(store.validateClosure(second), { code: "ENOENT" });
    await assert.rejects(refs.commit(new VersionStore(store.dataDir), "agent/broken", null, second));
    assert.equal(refs.head("agent/broken"), null);
    assert.deepEqual(await store.put("data", "file"), leaf);
    await writeFile(store.objectPath(leaf), "evil");
    await assert.rejects(refs.commit(new VersionStore(store.dataDir), "agent/corrupt", null, second), /integrity/);
    assert.equal(refs.head("agent/corrupt"), null);
  } finally { refs.close(); }
}));

test("commits rehash only objects this instance has not admitted, while full audits reread everything", async (t) => fixture(async (store) => {
  const leaf = await store.put("data", "file");
  const root = await store.putRecord("Root", { leaf });
  const refs = await RefStore.open(store);
  try {
    await refs.commit(store, "agent/first", null, root);
    const records = t.mock.method(store, "readRecord"), blobs = t.mock.method(store, "verifyRef");
    await refs.commit(store, "agent/second", null, root);
    assert.deepEqual(refs.head("agent/second"), root);
    assert.deepEqual([records.mock.callCount(), blobs.mock.callCount()], [0, 0]);
    const next = await store.putRecord("Root", { parent: root, leaf: await store.put("data", "next") });
    assert.equal(await store.validateClosureForCommit(next), 2);
    assert.equal(await store.validateClosure(next), 4);
  } finally { refs.close(); }
}));

test("bytes admitted as a blob are still parsed when referenced as a record", async () => fixture(async (store) => {
  const missing = { pool: "data", digest: `sha256:${sha256("never written")}`, size: 13, mediaType: "application/octet-stream" } as const;
  const bytes = canonicalize({ schemaVersion: 1, kind: "Root", value: { missing }, dependencies: [missing] });
  const blob = await store.put("agent-state", bytes);
  assert.equal(await store.validateClosureForCommit(await store.putRecord("Holder", { blob })), 2);
  await assert.rejects(store.validateClosureForCommit({ ...blob, mediaType: RECORD_MEDIA_TYPE }), { code: "ENOENT" });
}));

test("observing a corrupt admitted object makes the next commit verify its closure again", async () => fixture(async (store) => {
  const leaf = await store.put("data", "file");
  const root = await store.putRecord("Root", { leaf });
  const refs = await RefStore.open(store);
  try {
    await refs.commit(store, "agent/first", null, root);
    await writeFile(store.objectPath(leaf), "evil");
    // Tampering after admission is found by reads, full audits and new instances.
    await assert.rejects(refs.commit(new VersionStore(store.dataDir), "agent/fresh", null, root), /integrity/);
    await assert.rejects(store.readData(leaf), /integrity/);
    await assert.rejects(refs.commit(store, "agent/after-read", null, root), /integrity/);
    assert.equal(refs.head("agent/after-read"), null);
  } finally { refs.close(); }
}));

test("a revocation during validation keeps that closure unadmitted", async () => fixture(async (store) => {
  const leaf = await store.put("data", "file");
  const base = await store.putRecord("Root", { leaf });
  await store.validateClosureForCommit(base);
  // Dependencies are visited from the end of their sorted list: skip base first, then hash extra.
  let extra = await store.put("data", "extra-0");
  for (let i = 1; extra.digest > base.digest; i++) extra = await store.put("data", `extra-${i}`);
  const next = await store.putRecord("Root", { base, extra });
  const verify = store.verifyRef.bind(store);
  store.verifyRef = async (ref) => {
    if (ref.digest === extra.digest) {
      await writeFile(store.objectPath(leaf), "evil");
      await assert.rejects(store.readData(leaf), /integrity/);
    }
    return verify(ref);
  };
  assert.equal(await store.validateClosureForCommit(next), 2, "base was skipped before the failure was observed");
  await assert.rejects(store.validateClosureForCommit(next), /integrity/);
}));

test("per-turn commit validation does not grow with the trajectory", async (t) => fixture(async (store) => {
  const refs = await RefStore.open(store);
  const records = t.mock.method(store, "readRecord"), blobs = t.mock.method(store, "verifyRef");
  const observations: AgentStateRef[] = [], perTurn: number[] = [];
  let head: AgentStateRef | null = null;
  try {
    for (let turn = 0; turn < 40; turn++) {
      observations.push(await store.putRecord("ToolObservation", { turn, content: await store.put("agent-state", `output ${turn}`) }));
      const state = await store.putRecord("AgentStateSnapshot", { turn, observations });
      const context = await store.putRecord("ContextAssemblyRecord", { turn, state });
      const before = records.mock.callCount() + blobs.mock.callCount();
      await refs.commit(store, `attempts/run/${turn}`, null, context);
      const step: AgentStateRef = await store.putRecord("TrajectoryStep", { turn, parent: head, context, state });
      await refs.commit(store, "agents/a/head", head, step);
      perTurn.push(records.mock.callCount() + blobs.mock.callCount() - before);
      head = step;
    }
    // Content, observation, state and context, then the step; history is never reread.
    assert.deepEqual([...new Set(perTurn)], [5]);
    assert.equal(await store.validateClosureForCommit(head!), 0);
    assert.equal(await store.validateClosure(head!), 5 * 40);
  } finally { refs.close(); }
}));

test("independent coordinators compare expected heads and same-path overwrite is captured", async () => fixture(async (store, root) => {
  const workspace = resolve(root, "workspace"); await mkdir(workspace);
  await writeFile(resolve(workspace, "result"), "old");
  const beforeTree = await snapshotWorkspace(store, workspace);
  await writeFile(resolve(workspace, "result"), "first"); await writeFile(resolve(workspace, "result"), "last");
  const afterTree = await snapshotWorkspace(store, workspace);
  const revision = await store.putRecord("AgentRevision", {});
  const before = await store.putRecord("AgentStateSnapshot", { agentId: "agent", agentRevision: revision, workspace: beforeTree });
  const after = await store.putRecord("AgentStateSnapshot", { agentId: "agent", agentRevision: revision, workspace: afterTree });
  const context = await store.putRecord("ContextAssemblyRecord", {});
  const modelContext = await store.putRecord("ModelContextSnapshot", {});
  const refs = await RefStore.open(store); const competing = await RefStore.open(store);
  const step: TrajectoryStep = { agentId: "agent", trajectoryId: "run", turn: 0, parent: null,
    revision, before, after, context, modelContext, actions: [], childTrajectories: [], eventSegments: [] };
  try {
    const results = await Promise.allSettled([
      new StepCommitCoordinator(store, refs, "head").commit(step),
      new StepCommitCoordinator(store, competing, "head").commit({ ...step, trajectoryId: "other" }),
    ]);
    assert.equal(results.filter((r) => r.status === "fulfilled").length, 1);
    const saved = (await store.readRecord<TrajectoryStep>(refs.head("head")!)).value;
    const savedState = (await store.readRecord<{ workspace: AgentStateRef }>(saved.after)).value;
    assert.deepEqual(savedState.workspace, await snapshotWorkspace(store, workspace));
    const entry = (await store.readRecord<WorkspaceTree>(savedState.workspace)).value.entries[0]!;
    assert.equal(entry.type, "file");
    if (entry.type === "file") assert.equal((await store.readData(entry.content)).toString(), "last");
    await assert.rejects(new StepCommitCoordinator(store, refs, "bad").commit({ ...step, context: before }), /schema/);
  } finally { refs.close(); competing.close(); }
}));

test("process death inside the SQLite transaction retains the old complete head", async () => fixture(async (store) => {
  let refs = await RefStore.open(store);
  const old = await store.putRecord("Root", { version: 1 });
  const next = await store.putRecord("Root", { version: 2, old });
  await refs.commit(store, "head", null, old); refs.close();
  const moduleUrl = built("versioning.js");
  const child = spawnSync(process.execPath, ["--input-type=module", "-e", `
    import { VersionStore, RefStore } from ${JSON.stringify(moduleUrl)};
    const store = new VersionStore(${JSON.stringify(store.dataDir)});
    const refs = await RefStore.open(store);
    await refs.commit(store, 'head', ${JSON.stringify(old)}, ${JSON.stringify(next)}, p => {
      if (p === 'after-live-ref') process.exit(73);
    });
  `]);
  assert.equal(child.status, 73, child.stderr.toString());
  refs = await RefStore.open(store);
  try {
    assert.deepEqual(refs.head("head"), old);
    await store.validateClosure(refs.head("head") as AgentStateRef);
    await refs.commit(store, "head", old, next);
    assert.deepEqual(refs.head("head"), next);
  } finally { refs.close(); }
}));


test("snapshot file reads overlap under one global limit and retain deterministic trees", async (t) => fixture(async (store, root) => {
  const workspace = resolve(root, "workspace");
  await mkdir(workspace);
  for (let directory = 0; directory < 4; directory++) {
    await mkdir(resolve(workspace, String(directory)));
    for (let file = 0; file < 4; file++) await writeFile(resolve(workspace, String(directory), String(file)), `${directory}:${file}`);
  }
  const put = store.putWorkspaceFile.bind(store);
  let active = 0, peak = 0, reads = 0;
  t.mock.method(store, "putWorkspaceFile", async (path: Buffer, file: FileHandle) => {
    active++; reads++; peak = Math.max(active, peak);
    try { await new Promise(resolve => setImmediate(resolve)); return await put(path, file); }
    finally { active--; }
  });
  const first = await snapshotWorkspace(store, workspace);
  assert.ok(peak > 1, "independent files must overlap");
  assert.ok(peak <= 4, "nested directories share the descriptor/buffer limit");
  const second = await snapshotWorkspace(store, workspace);
  assert.deepEqual(second, first);
  assert.equal(reads, 32, "both snapshots still verify every file's bytes");
  const tree = (await store.readRecord<WorkspaceTree>(first)).value;
  assert.deepEqual(tree.entries.map(entry => Buffer.from(entry.name, "base64url").toString()), ["0", "1", "2", "3"]);
}));

test("a failed snapshot joins started readers before releasing its caller", async (t) => fixture(async (store, root) => {
  const workspace = resolve(root, "workspace"); await mkdir(workspace);
  for (const file of ["bad", "held", "other", "last"]) await writeFile(resolve(workspace, file), file);
  let held!: () => void; const holding = new Promise<void>(resolve => { held = resolve; });
  let fail!: () => void; const failed = new Promise<void>(resolve => { fail = resolve; });
  let release!: () => void; const gate = new Promise<void>(resolve => { release = resolve; });
  let active = 0;
  t.mock.method(store, "putWorkspaceFile", async (path: Buffer) => {
    active++;
    try {
      if (path.toString().endsWith("/bad")) { await holding; fail(); throw new Error("fixture read failure"); }
      held(); await gate;
      throw new Error("joined reader");
    } finally { active--; }
  });
  const pending = snapshotWorkspace(store, workspace);
  let settled = false;
  void pending.then(() => { settled = true; }, () => { settled = true; });
  try {
    await failed; await new Promise(resolve => setImmediate(resolve));
    assert.equal(settled, false, "a failure must not release the workspace lease with live readers");
    assert.ok(active > 0);
  } finally { release(); }
  await assert.rejects(pending, /fixture read failure/);
  assert.equal(active, 0);
}));

test("unchanged workspace snapshots reuse verified bytes but mutations and CAS tampering invalidate reuse", async (t) => fixture(async (store, root) => {
  const workspace = resolve(root, "reuse");
  await mkdir(workspace);
  const path = resolve(workspace, "matrix");
  await writeFile(path, "large-input");
  const writes = t.mock.method(store, "publishWorkspaceObject");
  const first = await snapshotWorkspace(store, workspace);
  assert.equal(writes.mock.callCount(), 1);
  assert.deepEqual(await snapshotWorkspace(store, workspace), first);
  assert.equal(writes.mock.callCount(), 1, "do not copy and republish unchanged large inputs");
  await writeFile(path, "other-input");
  const changed = await snapshotWorkspace(store, workspace);
  assert.notEqual(changed.digest, first.digest);
  assert.equal(writes.mock.callCount(), 2);
  const tree = (await store.readRecord<WorkspaceTree>(changed)).value;
  const entry = tree.entries[0]!;
  assert.equal(entry.type, "file");
  if (entry.type !== "file") throw new Error("file expected");
  await writeFile(store.objectPath(entry.content), "tampered!!!");
  await assert.rejects(snapshotWorkspace(store, workspace), /integrity/);
}));

test("large workspace snapshots hash every block and the partial tail on cache hits", async (t) => fixture(async (store, root) => {
  const path = resolve(root, "large-input");
  const bytes = Buffer.alloc(2 * 1024 * 1024 + 17, 0x61);
  await writeFile(path, bytes);
  const copies = t.mock.method(store, "publishWorkspaceObject");
  const file = await open(path, "r+");
  try {
    const first = await store.putWorkspaceFile(Buffer.from(path), file);
    assert.equal(first.digest, `sha256:${sha256(bytes)}`);
    assert.deepEqual(await store.putWorkspaceFile(Buffer.from(path), file), first);
    assert.equal(copies.mock.callCount(), 1, "unchanged inputs are hashed but not copied again");
  } finally { await file.close(); }
  for (const offset of [0, 1024 * 1024 - 1, 1024 * 1024, 2 * 1024 * 1024, bytes.length - 1]) {
    const changedFile = await open(path, "r+");
    try {
      bytes[offset] = 0x62;
      await changedFile.write(bytes.subarray(offset, offset + 1), 0, 1, offset);
      const changed = await store.putWorkspaceFile(Buffer.from(path), changedFile);
      assert.equal(changed.size, bytes.length);
      assert.equal(changed.digest, `sha256:${sha256(bytes)}`, `missed byte at ${offset}`);
      assert.deepEqual(await store.readData(changed), bytes);
    } finally { await changedFile.close(); }
  }
}));

test("large workspace publication rejects a same-size rewrite between hashing and copying", async (t) => fixture(async (store, root) => {
  const path = resolve(root, "changing-input");
  const bytes = Buffer.alloc(2 * 1024 * 1024 + 17, 0x61);
  await writeFile(path, bytes);
  const publish = store.publishWorkspaceObject.bind(store);
  t.mock.method(store, "publishWorkspaceObject", async (file: FileHandle, ref: DataRef) => {
    await file.write(Buffer.from("b"), 0, 1, 1024 * 1024);
    await publish(file, ref);
  });
  const file = await open(path, "r+");
  try {
    await assert.rejects(store.putWorkspaceFile(Buffer.from(path), file), /Workspace changed during snapshot/);
    const expected: DataRef = { pool: "data", digest: `sha256:${sha256(bytes)}`, size: bytes.length,
      mediaType: "application/octet-stream" };
    assert.equal(existsSync(store.objectPath(expected)), false, "changed bytes must not be published under the original digest");
  } finally { await file.close(); }
}));

test("a same-size in-place rewrite never reuses stale workspace bytes", async () => fixture(async (store, root) => {
  const path = resolve(root, "same-size");
  for (let i = 0; i < 50; i++) {
    const before = `aaaaaaaaa${i % 10}`;
    const after = `bbbbbbbbb${i % 10}`;
    await writeFile(path, before);
    const file = await open(path, "r+");
    try {
      const first = await store.putWorkspaceFile(Buffer.from(path), file);
      assert.equal((await store.readData(first)).toString(), before);
      await file.write(Buffer.from(after), 0, after.length, 0); // same size, in place, one tick
      const second = await store.putWorkspaceFile(Buffer.from(path), file);
      assert.equal((await store.readData(second)).toString(), after, `stale reuse on iteration ${i}`);
    } finally { await file.close(); }
  }
}));

test("unchanged workspace bytes are still reused without republishing", async (t) => fixture(async (store, root) => {
  const path = resolve(root, "reused");
  await writeFile(path, "unchanged-bytes");
  const writes = t.mock.method(store, "publishWorkspaceObject");
  const file = await open(path, "r+");
  try {
    const first = await store.putWorkspaceFile(Buffer.from(path), file);
    const second = await store.putWorkspaceFile(Buffer.from(path), file);
    assert.equal(writes.mock.callCount(), 1, "unchanged bytes must not be copied and republished");
    assert.deepEqual(second, first);
  } finally { await file.close(); }
}));

test("a cache hit does not re-read the stored object on every call", async (t) => fixture(async (store, root) => {
  const path = resolve(root, "verify-once");
  await writeFile(path, "one object verification per store instance");
  const verifications = t.mock.method(store, "verifyRef");
  const file = await open(path, "r+");
  try {
    const first = await store.putWorkspaceFile(Buffer.from(path), file);
    const second = await store.putWorkspaceFile(Buffer.from(path), file);
    const third = await store.putWorkspaceFile(Buffer.from(path), file);
    assert.deepEqual([second, third], [first, first]);
    assert.equal(verifications.mock.callCount(), 1, "the stored object is verified once per store instance, not once per cache hit");
    // The source file is still re-hashed on every hit: a same-size in-place rewrite must still republish.
    const rewritten = "one object verification per store instancE";
    await file.write(Buffer.from(rewritten), 0, rewritten.length, 0);
    const fourth = await store.putWorkspaceFile(Buffer.from(path), file);
    assert.notEqual(fourth.digest, first.digest, "cached object verification must not become the reuse criterion");
  } finally { await file.close(); }
}));

test("a cache hit republishes a stored object that disappeared after its first verification", async () => fixture(async (store, root) => {
  const path = resolve(root, "missing-object");
  const body = "the object is removed while the store keeps its admission";
  await writeFile(path, body);
  const file = await open(path, "r+");
  try {
    const first = await store.putWorkspaceFile(Buffer.from(path), file);
    const second = await store.putWorkspaceFile(Buffer.from(path), file); // admitted after this hit
    assert.deepEqual(second, first);
    await rm(store.objectPath(second));
    assert.equal(existsSync(store.objectPath(second)), false);
    // Losing the object revokes the admission, never the integrity check: reads still fail closed.
    await assert.rejects(store.readData(second), { code: "ENOENT" });
    const third = await store.putWorkspaceFile(Buffer.from(path), file);
    assert.deepEqual(third, first);
    assert.equal(existsSync(store.objectPath(third)), true, "a cache hit must republish a vanished object instead of reusing a dangling ref");
    assert.equal((await store.readData(third)).toString(), body);
  } finally { await file.close(); }
}));

test("a ref commit re-verifies an admitted object that disappeared instead of trusting the admission", async () => fixture(async (store) => {
  const leaf = await store.put("data", "file");
  const root = await store.putRecord("Root", { leaf });
  const refs = await RefStore.open(store);
  try {
    await refs.commit(store, "agent/first", null, root); // admits root and its whole closure
    await rm(store.objectPath(root));
    // Admission is existence evidence for this instance only; once the object is gone, the next
    // commit must verify it again and be rejected instead of returning an empty closure.
    await assert.rejects(store.validateClosureForCommit(root), { code: "ENOENT" });
    await assert.rejects(refs.commit(store, "agent/second", null, root), { code: "ENOENT" });
    assert.equal(refs.head("agent/second"), null);
  } finally { refs.close(); }
}));

test("a stored size is reported without reading the object, and an absent or truncated one is not", async () => fixture(async (store) => {
  const ref = await store.put("data", "1234567890", "text/plain");
  assert.equal(await store.storedSize(ref), 10, "the length the reference carries, from the file's own metadata");
  // `read` refuses bytes whose length disagrees with the reference, so a size preview must not
  // claim them either: the object counts as absent rather than as ten bytes of evidence.
  await writeFile(store.objectPath(ref), "12345");
  assert.equal(await store.storedSize(ref), undefined);
  await rm(store.objectPath(ref), { force: true });
  assert.equal(await store.storedSize(ref), undefined);
}));

test("putJsonRecord matches JSON wire semantics and collects dependencies in one pass", async () => fixture(async (store) => {
  const leaf = await store.put("data", "payload");
  const raw = {
    createdAt: new Date("2026-12-13T00:00:00.000Z"),
    dropped: undefined,
    fn: () => "ignored",
    badNumber: Number.NaN,
    list: [1, undefined, Number.POSITIVE_INFINITY, leaf],
    nested: { ref: leaf, omitted: undefined },
  };
  const expected = await store.putRecord("JsonParity", JSON.parse(JSON.stringify(raw)));
  const fast = await store.putJsonRecord("JsonParity", raw);
  assert.deepEqual(fast, expected);
  const loaded = await store.readRecord(fast, "JsonParity");
  assert.equal(loaded.dependencies.length, 1);
  assert.deepEqual(loaded.dependencies[0], leaf);
}));

test("worker-hashed multi-megabyte workspace snapshots verify every byte and report metrics", async () => fixture(async (store, root) => {
  const workspace = resolve(root, "large-worker");
  await mkdir(workspace);
  const payload = Buffer.alloc(9 * 1024 * 1024 + 37, 0x4b);
  payload[0] = 0x11;
  payload[4 * 1024 * 1024] = 0x22;
  payload[payload.length - 1] = 0x33;
  const filePath = resolve(workspace, "dataset.h5ad");
  await writeFile(filePath, payload);
  let firstMetrics: import("./versioning.js").SnapshotWorkspaceMetrics | undefined;
  const first = await snapshotWorkspace(store, workspace, { onMetrics: (m) => { firstMetrics = m; } });
  assert.equal(firstMetrics?.files, 1);
  assert.equal(firstMetrics?.workerHashedFiles, 1);
  assert.equal(firstMetrics?.bytesHashed, payload.length);
  assert.equal(firstMetrics?.bytesCopied, payload.length);
  let secondMetrics: import("./versioning.js").SnapshotWorkspaceMetrics | undefined;
  const second = await snapshotWorkspace(store, workspace, { onMetrics: (m) => { secondMetrics = m; } });
  assert.deepEqual(second, first);
  assert.equal(secondMetrics?.workerHashedFiles, 1);
  assert.equal(secondMetrics?.reverifiedObjects, 1);
  assert.equal(secondMetrics?.bytesCopied, 0);
  let thirdMetrics: import("./versioning.js").SnapshotWorkspaceMetrics | undefined;
  const third = await snapshotWorkspace(store, workspace, { onMetrics: (m) => { thirdMetrics = m; } });
  assert.deepEqual(third, first);
  assert.equal(thirdMetrics?.workerHashedFiles, 1);
  assert.equal(thirdMetrics?.cacheHits, 1);
  assert.equal(thirdMetrics?.reverifiedObjects, 0);
  assert.equal(thirdMetrics?.bytesCopied, 0);
  const fd = await open(filePath, "r+");
  try {
    await fd.write(Buffer.from([0x99]), 0, 1, 5 * 1024 * 1024);
  } finally { await fd.close(); }
  const mutated = await snapshotWorkspace(store, workspace);
  assert.notEqual(mutated.digest, first.digest);
}));
