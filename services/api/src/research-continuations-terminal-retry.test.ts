// Only fixture-owned files and an in-memory session catalog. Run in a Node test subprocess.
import { createTest } from "../../../test/support/tagged/compat.mjs";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { sha256 } from "@sciencediscovery/research-package";
import { createContinuationOperations } from "./research-continuations.js";
import type { SessionStore } from "./store.js";

const { test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64"] });

async function exercise(phase: "live-ready" | "live-failed" | "startup-failed") {
  assert.match(process.env.NODE_TEST_CONTEXT ?? "", /^child(?:-v8)?$/);
  const root = await fs.mkdtemp(resolve(tmpdir(), "copy-terminal-retry-"));
  const rename = fs.rename;
  try {
    const ready = phase === "live-ready", startup = phase === "startup-failed";
    const request = "owned-copy-terminal-retry", sourceSessionId = "snapshot", entry = "destination";
    const id = createHash("sha256").update(sourceSessionId + ":" + request).digest("hex");
    const dir = resolve(root, "research-continuations");
    const file = resolve(dir, id + ".json");
    const bytes = Buffer.from("empty session");
    const checksum = sha256(bytes);
    const projectId = "p1", createdAt = "2026-01-01T00:00:00.000Z";
    await fs.mkdir(dir);
    await fs.writeFile(resolve(root, "empty.bin"), bytes);
    const source = { id: sourceSessionId, projectId, researchSnapshot: {
      operationId: "import", role: "imported_snapshot", state: "ready", sessionIds: [sourceSessionId],
      storagePath: "empty.bin", snapshotChecksum: checksum, packageChecksum: checksum, continuationAvailable: true, createdAt,
    } };
    const copy = { id: entry, projectId, researchSnapshot: {
      operationId: id, role: "research_copy", state: ready ? "ready" : "importing", sessionIds: [entry],
      sourceSnapshotSessionId: sourceSessionId, packageChecksum: checksum, snapshotChecksum: "d".repeat(64), createdAt,
    } };
    let present = startup, armed = startup, blocked = true;
    let failures = 0, commits = 0, restores = 0, cleaned = 0, discards = 0;
    const notices: string[] = [];
    const catalog = () => present ? [source, copy] : [source];
    const store = {
      dataDir: root, listProjects: () => [{ id: projectId }], researchSessions: catalog,
      getSession: (key: string) => catalog().find(row => row.id === key),
      researchOperationSessions: (key: string) => catalog().filter(row => row.researchSnapshot.operationId === key),
      setResearchSnapshots: async (rows: Array<{ sessionId: string; snapshot: { state: string } }>) => {
        for (const row of rows) if (row.sessionId === entry) copy.researchSnapshot.state = row.snapshot.state;
      },
      discardResearchCopies: async () => { cleaned++; present = false; },
    } as unknown as SessionStore;
    const create = () => createContinuationOperations({
      store,
      memoryGraphClient: { discardSnapshot: async () => { discards++; } } as never,
      onRestored: key => { notices.push(key); throw new Error("Synthetic callback failure"); },
    }, async () => {
      restores++;
      present = armed = true;
      if (!ready) throw new Error("Synthetic restore failure");
      return { importedSessionIds: [entry], sessionMapping: { [sourceSessionId]: entry } };
    });
    fs.rename = new Proxy(rename, { apply(fn, self, args) {
      if (armed && typeof args[1] === "string" && resolve(args[1]) === file) {
        if (blocked) {
          failures++;
          return Promise.reject(Object.assign(new Error("private-write-marker " + file), { code: "EIO" }));
        }
        commits++;
      }
      return Reflect.apply(fn, self, args);
    } });
    syncBuiltinESMExports();
    const ops = create();
    const poll = () => ops.getContinuation(sourceSessionId, id);
    const post = () => ops.startContinuation(sourceSessionId, request);
    if (startup) {
      const other = "f".repeat(64);
      for (const key of [id, other]) await fs.writeFile(resolve(dir, key + ".json"),
        JSON.stringify({ id: key, sourceSessionId, createdAt, state: "copying" }));
      await ops.recoverContinuations();
      assert.equal((await ops.getContinuation(sourceSessionId, other)).state, "failed");
    } else {
      assert.equal((await post()).state, "copying");
    }
    // Wait for both the original failed write and a separate failed retry.
    for (let i = 0; i < 150 && failures < 2; i++) {
      await delay(10);
      assert.equal((await poll()).state, "copying");
    }
    assert.ok(failures >= 2);
    assert.equal((await post()).state, "copying");
    assert.deepEqual(notices, []);
    assert.equal(commits, 0);
    assert.deepEqual((await fs.readdir(dir)).filter(name => name.endsWith(".tmp")), []);
    const raw = await fs.readFile(file, "utf8");
    assert.equal(JSON.parse(raw).state, "copying");
    assert.ok(!raw.includes("private-write-marker"));
    blocked = false;

    // A missing or replaced acknowledgement during repair is never authority
    // to execute the operation again or write a terminal for another request.
    await fs.unlink(file);
    await assert.rejects(post, (error: Error) => !error.message.includes(file) && !error.message.includes("private-write-marker"));
    const changed = JSON.stringify({ ...JSON.parse(raw), sourceMessageId: "another-message" });
    await fs.writeFile(file, changed);
    await assert.rejects(poll);
    assert.equal(await fs.readFile(file, "utf8"), changed);
    await fs.writeFile(file, raw);
    if (ready) {
      copy.researchSnapshot.sourceSnapshotSessionId = "wrong-source";
      assert.equal((await poll()).state, "copying");
      copy.researchSnapshot.sourceSnapshotSessionId = sourceSessionId;
    }
    assert.equal(commits, 0);
    const [first, second, third] = await Promise.all([poll(), post(), poll()]);
    assert.equal(first.state, ready ? "ready" : "failed");
    assert.equal(first.entrySessionId, ready ? entry : undefined);
    assert.deepEqual(second, first);
    assert.deepEqual(third, first);
    assert.equal(commits, 1);
    assert.deepEqual(JSON.parse(await fs.readFile(file, "utf8")), first);
    assert.ok(!JSON.stringify(first).includes("private-write-marker"));
    const next = create();
    await next.recoverContinuations();
    assert.deepEqual(await next.startContinuation(sourceSessionId, request), first);
    assert.equal(commits, 1);
    assert.equal(restores, startup ? 0 : 1);
    assert.equal(cleaned, ready ? 0 : 1);
    assert.equal(discards, cleaned);
    assert.deepEqual(notices, ready ? [entry] : []);
  } finally {
    fs.rename = rename;
    syncBuiltinESMExports();
    await fs.rm(root, { recursive: true, force: true });
  }
}

test("live ready retries validate the source, notify once and tolerate a throwing observer", () => exercise("live-ready"));
test("live failure retries preserve the terminal without restoring or compensating twice", () => exercise("live-failed"));
test("one interrupted copy's failed commit leaves its startup neighbour and later retry usable", () => exercise("startup-failed"));
