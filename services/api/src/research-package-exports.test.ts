// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0 (the "License");
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable, type Writable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { createTest } from "../../../test/support/tagged/compat.mjs";
import { ResearchPackageExports, type ResearchPackageExportOptions } from "./research-package-exports.js";
const { test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64"] });

/** The streaming contract: the task hands a destination, the packager writes into it. */
const bytesCreated = (bytes: readonly number[]) => async (_input: ResearchPackageExportOptions, destination: Writable): Promise<void> => {
  await pipeline(Readable.from([Buffer.from(bytes)]), destination);
};

const options: ResearchPackageExportOptions = {
  projectId: "project", sessionId: "session", level: "complete", includeFullTrajectory: true,
  includeFullMemoryGraph: true, revision: "r1",
};

test("background exports serialize creation, persist downloads across restart and enforce project scope", async () => {
  const root = await mkdtemp(join(tmpdir(), "research-exports-"));
  let active = 0, peak = 0, calls = 0;
  const create = async (input: ResearchPackageExportOptions, destination: Writable) => {
    assert.deepEqual(input, options);
    active++; peak = Math.max(peak, active); calls++;
    await new Promise<void>((resolve) => setImmediate(resolve)); active--;
    await pipeline(Readable.from([Buffer.from([1, 2, 3])]), destination);
  };
  const exports = new ResearchPackageExports(root, async () => "r1", create);
  try {
    const first = await exports.start(options, "研究证据.sdresearch");
    const second = await exports.start(options, "研究证据2.sdresearch");
    await exports.close();
    assert.equal(calls, 2); assert.equal(peak, 1);
    assert.equal((await exports.get(first.id, "project"))?.status, "completed");
    assert.equal((await exports.get(second.id, "project"))?.status, "completed");
    assert.equal(await exports.get(first.id, "other-project"), undefined);
    assert.equal(await exports.download(first.id, "other-project"), undefined);
    const restored = new ResearchPackageExports(root, async () => "r1", create);
    const file = await restored.download(first.id, "project");
    assert.equal(file?.filename, "研究证据.sdresearch");
    assert.deepEqual([...await readFile(file!.path)], [1, 2, 3]);
    assert.equal(calls, 2, "restart serves the original package without rebuilding it");
    await restored.close();
  } finally { await exports.close(); await rm(root, { recursive: true, force: true }); }
});

test("prunes expired tasks and rejects expired downloads while the process stays running", async () => {
  const root = await mkdtemp(join(tmpdir(), "research-exports-"));
  let now = Date.now();
  const exports = new ResearchPackageExports(root, async () => "r1", bytesCreated([1]), () => now);
  try {
    const first = await exports.start(options, "first.sdresearch");
    const second = await exports.start(options, "second.sdresearch");
    await exports.close();
    const firstFile = await exports.download(first.id, "project");
    const secondFile = await exports.download(second.id, "project");
    assert.ok(firstFile);
    assert.ok(secondFile);

    now += 24 * 60 * 60 * 1000 + 1;
    assert.equal(await exports.get(first.id, "project"), undefined);
    assert.equal(await exports.download(second.id, "project"), undefined);
    await assert.rejects(() => readFile(join(root, `${first.id}.json`)), { code: "ENOENT" });
    await assert.rejects(() => readFile(firstFile.path), { code: "ENOENT" });
    await assert.rejects(() => readFile(join(root, `${second.id}.json`)), { code: "ENOENT" });
    await assert.rejects(() => readFile(secondFile.path), { code: "ENOENT" });
  } finally { await exports.close(); await rm(root, { recursive: true, force: true }); }
});

test("revision changes fail the affected export without publishing a stale download or blocking later tasks", async () => {
  const root = await mkdtemp(join(tmpdir(), "research-exports-"));
  let revision = "r2", creates = 0;
  const exports = new ResearchPackageExports(root, async () => revision, async (_input, destination) => {
    creates++; revision = "r3"; await pipeline(Readable.from([Buffer.from([1])]), destination);
  });
  try {
    const stale = await exports.start(options, "stale.sdresearch");
    await exports.close();
    assert.equal((await exports.get(stale.id, "project"))?.status, "failed");
    assert.equal(creates, 0);
    const changed = await exports.start({ ...options, revision: "r2" }, "changed.sdresearch");
    await exports.close();
    assert.equal((await exports.get(changed.id, "project"))?.status, "failed");
    assert.equal(await exports.download(changed.id, "project"), undefined);
    const fresh = await exports.start({ ...options, revision: "r3" }, "fresh.sdresearch");
    await exports.close();
    assert.equal((await exports.get(fresh.id, "project"))?.status, "completed");
    assert.equal(creates, 2);
  } finally { await exports.close(); await rm(root, { recursive: true, force: true }); }
});

test("hasActiveExport blocks a Session while its own or a project-wide export is queued or running", async () => {
  const root = await mkdtemp(join(tmpdir(), "research-exports-"));
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const started = Promise.withResolvers<void>();
  const exports = new ResearchPackageExports(root, async () => "r1", async (_input, destination) => {
    started.resolve();
    await gate;
    await pipeline(Readable.from([Buffer.from([1])]), destination);
  });
  try {
    await exports.start(options, "busy.sdresearch");
    await started.promise;
    assert.equal(await exports.hasActiveExport("project", "session"), true);
    assert.equal(await exports.hasActiveExport("project", "another-session"), false);
    assert.equal(await exports.hasActiveExport("another-project", "session"), false);
    release();
    await exports.close();
    assert.equal(await exports.hasActiveExport("project", "session"), false);
  } finally { release(); await exports.close(); await rm(root, { recursive: true, force: true }); }
});

test("restart reports interrupted exports as failed rather than leaving them permanently running", async () => {
  const root = await mkdtemp(join(tmpdir(), "research-exports-"));
  const id = "12345678-1234-1234-1234-123456789abc";
  try {
    const now = new Date().toISOString();
    await writeFile(join(root, `${id}.json`), JSON.stringify({ id, projectId: "project", filename: "test.sdresearch", status: "running", createdAt: now, updatedAt: now }));
    const exports = new ResearchPackageExports(root, async () => "r1", async () => assert.fail("must not silently restart interrupted work"));
    assert.equal((await exports.get(id, "project"))?.status, "failed");
    assert.equal(await exports.download(id, "project"), undefined);
    await exports.close();
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("a running export publishes the compressed bytes it has written", async () => {
  // #2174: the client can only draw a determinate bar if the task reports where
  // the writer is. The count is live state sampled from the archive stream.
  const root = await mkdtemp(join(tmpdir(), "research-exports-"));
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  let firstChunk!: () => void;
  const wroteFirst = new Promise<void>((resolve) => { firstChunk = resolve; });
  const create = async (_input: ResearchPackageExportOptions, destination: Writable) => {
    destination.write(Buffer.from([1, 2, 3]), () => firstChunk());
    await gate;
    await pipeline(Readable.from([Buffer.from([4, 5])]), destination);
  };
  const exports = new ResearchPackageExports(root, async () => "r1", create);
  try {
    const task = await exports.start(options, "progress.sdresearch");
    await wroteFirst;
    let status = await exports.get(task.id, "project");
    // The sampler runs every 100 ms; give the tick that observes the write time
    // to happen without making the case depend on a fixed sleep.
    for (let attempt = 0; attempt < 200 && status?.bytesWritten !== 3; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 10));
      status = await exports.get(task.id, "project");
    }
    assert.equal(status?.status, "running");
    assert.equal(status?.bytesWritten, 3, "the poll says how much of the archive exists");
    release();
    await exports.close();
    const done = await exports.get(task.id, "project");
    assert.equal(done?.status, "completed");
    assert.equal(done?.bytesWritten, 5);
  } finally { release?.(); await exports.close(); await rm(root, { recursive: true, force: true }); }
});

test("a completed export keeps its archive size across a restart so its status record keeps the same shape", async () => {
  // #2419: the first status the client sees after completion carries the final
  // byte count, so a restarted process must answer the same shape instead of
  // losing the field for an archive that is still on disk.
  const root = await mkdtemp(join(tmpdir(), "research-exports-"));
  const archive = [1, 2, 3, 4, 5, 6, 7];
  const exports = new ResearchPackageExports(root, async () => "r1", bytesCreated(archive));
  try {
    const task = await exports.start(options, "kept.sdresearch");
    await exports.close();
    assert.equal((await exports.get(task.id, "project"))?.bytesWritten, archive.length);
    const restored = new ResearchPackageExports(root, async () => "r1", bytesCreated(archive));
    try {
      const status = await restored.get(task.id, "project");
      assert.equal(status?.status, "completed");
      assert.equal(status?.bytesWritten, archive.length, "a completed export keeps the downloaded archive size across a restart");
      assert.equal((await restored.download(task.id, "project"))?.filename, "kept.sdresearch");
    } finally { await restored.close(); }
  } finally { await exports.close(); await rm(root, { recursive: true, force: true }); }
});

test("a restart that loses a completed archive reports failed without a stale byte count", async () => {
  // #2421 review: the loader must clear the size, not leave a number for an
  // archive the failed row can no longer download.
  const root = await mkdtemp(join(tmpdir(), "research-exports-"));
  const archive = [1, 2, 3, 4, 5, 6, 7];
  const exports = new ResearchPackageExports(root, async () => "r1", bytesCreated(archive));
  try {
    const task = await exports.start(options, "missing.sdresearch");
    await exports.close();
    assert.equal((await exports.get(task.id, "project"))?.bytesWritten, archive.length);
    await rm(join(root, `${task.id}.sdresearch`), { force: true });
    const restored = new ResearchPackageExports(root, async () => "r1", bytesCreated(archive));
    try {
      const status = await restored.get(task.id, "project");
      assert.equal(status?.status, "failed");
      assert.ok(!("bytesWritten" in (status ?? {})), "a failed record does not report a size for a missing archive");
    } finally { await restored.close(); }
  } finally { await exports.close(); await rm(root, { recursive: true, force: true }); }
});

test("a running or canceled export persists no byte count, so a restart cannot resurrect progress", async () => {
  const root = await mkdtemp(join(tmpdir(), "research-exports-"));
  const crashed = await mkdtemp(join(tmpdir(), "research-exports-crashed-"));
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const create = async (_input: ResearchPackageExportOptions, destination: Writable) => {
    await gate;
    await pipeline(Readable.from([Buffer.from([1, 2, 3])]), destination);
  };
  const exports = new ResearchPackageExports(root, async () => "r1", create);
  try {
    const task = await exports.start(options, "in-flight.sdresearch");
    let persisted: Record<string, unknown> | undefined;
    for (let attempt = 0; attempt < 200; attempt += 1) {
      try {
        persisted = JSON.parse(await readFile(join(root, `${task.id}.json`), "utf8")) as Record<string, unknown>;
        if (persisted.status === "running") break;
      } catch { /* the task metadata is being renamed into place */ }
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.ok(persisted, "the running task's metadata is readable");
    assert.equal(persisted.status, "running");
    assert.ok(!("bytesWritten" in persisted), "in-flight progress is live state and stays off disk");
    // Simulate a crash from that persisted running record: the restart reports it
    // failed, and the writer's in-memory progress does not come back.
    await writeFile(join(crashed, `${task.id}.json`), JSON.stringify(persisted));
    const afterCrash = new ResearchPackageExports(crashed, async () => "r1", async () => assert.fail("must not restart interrupted work"));
    try {
      const failed = await afterCrash.get(task.id, "project");
      assert.equal(failed?.status, "failed");
      assert.ok(!("bytesWritten" in (failed ?? {})), "a restart does not resurrect progress for an interrupted export");
    } finally { await afterCrash.close(); }

    assert.equal((await exports.cancel(task.id, "project"))?.status, "canceled");
    release();
    await exports.close();
    const canceled = JSON.parse(await readFile(join(root, `${task.id}.json`), "utf8")) as Record<string, unknown>;
    assert.equal(canceled.status, "canceled");
    assert.ok(!("bytesWritten" in canceled), "a canceled export writes no byte count");
    const restored = new ResearchPackageExports(root, async () => "r1", async () => assert.fail("must not rebuild a canceled export"));
    try {
      const status = await restored.get(task.id, "project");
      assert.equal(status?.status, "canceled");
      assert.ok(!("bytesWritten" in (status ?? {})), "a restart does not resurrect progress for a canceled export");
    } finally { await restored.close(); }
  } finally { release?.(); await exports.close(); await rm(root, { recursive: true, force: true }); await rm(crashed, { recursive: true, force: true }); }
});

test("cancel removes a queued export without packaging and leaves completed exports untouched", async () => {
  const root = await mkdtemp(join(tmpdir(), "research-exports-"));
  let creates = 0;
  const create = async (_input: ResearchPackageExportOptions, destination: Writable) => {
    creates++;
    await pipeline(Readable.from([Buffer.from([1])]), destination);
  };
  const exports = new ResearchPackageExports(root, async () => "r1", create);
  try {
    const first = await exports.start(options, "first.sdresearch");
    const second = await exports.start(options, "second.sdresearch");
    assert.equal((await exports.cancel(second.id, "project"))?.status, "canceled");
    await exports.close();
    assert.equal((await exports.get(first.id, "project"))?.status, "completed");
    assert.equal((await exports.get(second.id, "project"))?.status, "canceled");
    assert.equal(creates, 1, "the cancelled queued task must never package");
    assert.equal(await exports.download(second.id, "project"), undefined);
  } finally { await exports.close(); await rm(root, { recursive: true, force: true }); }
});

test("cancel during packaging drops the produced archive", async () => {
  const root = await mkdtemp(join(tmpdir(), "research-exports-"));
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const create = async (_input: ResearchPackageExportOptions, destination: Writable) => {
    await gate;
    await pipeline(Readable.from([Buffer.from([1])]), destination);
  };
  const exports = new ResearchPackageExports(root, async () => "r1", create);
  try {
    const task = await exports.start(options, "task.sdresearch");
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal((await exports.cancel(task.id, "project"))?.status, "canceled");
    release();
    await exports.close();
    assert.equal((await exports.get(task.id, "project"))?.status, "canceled");
    assert.equal(await exports.download(task.id, "project"), undefined);
    await assert.rejects(() => readFile(join(root, `${task.id}.sdresearch`)), { code: "ENOENT" },
      "a cancelled export leaves no partial archive");
  } finally { release?.(); await exports.close(); await rm(root, { recursive: true, force: true }); }
});

test("cancel returns a finished task unchanged so a late cancel cannot undo a package", async () => {
  const root = await mkdtemp(join(tmpdir(), "research-exports-"));
  const exports = new ResearchPackageExports(root, async () => "r1", bytesCreated([7]));
  try {
    const task = await exports.start(options, "done.sdresearch");
    await exports.close();
    assert.equal((await exports.get(task.id, "project"))?.status, "completed");
    // The renderer offers cancel on a click that raced completion; the answer
    // must stay "completed" so the UI keeps the saved package.
    assert.equal((await exports.cancel(task.id, "project"))?.status, "completed");
    const file = await exports.download(task.id, "project");
    assert.ok(file, "a late cancel must not remove the finished archive");
    assert.deepEqual([...await readFile(file.path)], [7]);
  } finally { await exports.close(); await rm(root, { recursive: true, force: true }); }
});

test("a write failure leaves no partial archive behind", async () => {
  // The streaming writer appends to the task's own file, so a failure halfway is a
  // truncated download unless the task removes it (#1152 stage 2).
  const root = await mkdtemp(join(tmpdir(), "research-exports-"));
  const exports = new ResearchPackageExports(root, async () => "r1", async (_input, destination) => {
    await pipeline(Readable.from([Buffer.from([1, 2, 3])]), destination);
    throw new Error("磁盘空间不足");
  });
  try {
    const task = await exports.start(options, "broken.sdresearch");
    await exports.close();
    assert.equal((await exports.get(task.id, "project"))?.status, "failed");
    assert.equal(await exports.download(task.id, "project"), undefined);
    await assert.rejects(() => readFile(join(root, `${task.id}.sdresearch`)), { code: "ENOENT" },
      "a failed export must not leave a truncated archive");
  } finally { await exports.close(); await rm(root, { recursive: true, force: true }); }
});

test("cancel of an unknown task is not found", async () => {
  const root = await mkdtemp(join(tmpdir(), "research-exports-"));
  const exports = new ResearchPackageExports(root, async () => "r1", bytesCreated([1]));
  try {
    assert.equal(await exports.cancel("12345678-1234-1234-1234-123456789abc", "project"), undefined);
  } finally { await exports.close(); await rm(root, { recursive: true, force: true }); }
});

test("an export task reuses the revision observed while sizing and only re-walks after writing", async () => {
  // #1365: the HTTP route has just sized the same selection, so walking the whole
  // session tree again before packaging is repetition. The post-write walk stays,
  // because it is what refuses an archive the evidence moved under.
  const root = await mkdtemp(join(tmpdir(), "research-exports-"));
  let reads = 0;
  const exports = new ResearchPackageExports(root, async () => { reads++; return "r1"; }, bytesCreated([1]));
  try {
    const task = await exports.start({ ...options, revision: "r1", observedRevision: "r1" }, "observed.sdresearch");
    await exports.close();
    assert.equal((await exports.get(task.id, "project"))?.status, "completed");
    assert.equal(reads, 1, "one post-write walk, with the sizing walk reused as the preflight");
  } finally { await exports.close(); await rm(root, { recursive: true, force: true }); }
});
