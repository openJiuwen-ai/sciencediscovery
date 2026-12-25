// Synthetic operation only. Run in a separate Node test subprocess.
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

async function checkFinalWrite(phase: "live" | "startup") {
  assert.match(process.env.NODE_TEST_CONTEXT ?? "", /^child(?:-v8)?$/);
  const root = await fs.mkdtemp(resolve(tmpdir(), "copy-final-write-"));
  const originalRename = fs.rename;
  try {
    const sourceId = "imported-empty", originalId = "original-empty", entry = "only-copy";
    const requestId = "fixture-final-write-0001";
    const id = createHash("sha256").update(sourceId + ":" + requestId).digest("hex");
    const dir = resolve(root, "research-continuations");
    const file = resolve(dir, id + ".json");
    const bytes = Buffer.from("synthetic empty session");
    const checksum = sha256(bytes);
    const archive = "projects/p1/research-packages/" + checksum + "/source-import";
    await fs.mkdir(resolve(root, archive), { recursive: true });
    await fs.writeFile(resolve(root, archive, "snapshot.sdresearch"), bytes);
    await fs.writeFile(resolve(root, archive, "receipt.json"), JSON.stringify({
      projectId: "p1", packageChecksum: checksum, storagePath: archive,
      sessionMapping: { [originalId]: sourceId }, importedSessionIds: [sourceId],
    }));
    const createdAt = "2026-12-01T00:00:00.000Z";
    const source = { id: sourceId, projectId: "p1", researchSnapshot: {
      role: "imported_snapshot", operationId: "source-import", state: "ready", createdAt,
      sessionIds: [sourceId], continuationAvailable: true, storagePath: archive + "/snapshot.sdresearch",
      snapshotChecksum: checksum, packageChecksum: checksum,
    } };
    const copy = { id: entry, projectId: "p1", researchSnapshot: {
      role: "research_copy", operationId: id, state: "ready", createdAt, sessionIds: [entry],
      sourceSnapshotSessionId: originalId, packageChecksum: checksum, snapshotChecksum: "c".repeat(64),
    } };
    let published = phase === "startup", injected = 0, restores = 0;
    const notices: string[] = [];
    const sessions = () => published ? [source, copy] : [source];
    const store = {
      dataDir: root, listProjects: () => [{ id: "p1" }], researchSessions: sessions,
      getSession: (key: string) => sessions().find(row => row.id === key),
      researchOperationSessions: (key: string) => sessions().filter(row => row.researchSnapshot.operationId === key),
    } as unknown as SessionStore;
    const create = () => createContinuationOperations({
      store, memoryGraphClient: {} as never, onRestored: key => { notices.push(key); },
    }, async (_project, _session, _bytes, options) => {
      restores++;
      assert.equal(options.operationId, id);
      assert.equal(options.sourceSessionId, sourceId);
      published = true;
      return { importedSessionIds: [entry], sessionMapping: { [originalId]: entry } };
    });
    if (phase === "startup") {
      await fs.mkdir(dir);
      await fs.writeFile(file, JSON.stringify({ id, sourceSessionId: sourceId, state: "copying", createdAt }));
    }
    // Do not fail the initial acknowledgement, reads, other operations or any
    // other path. Only the first terminal commit sees a one-shot disk error.
    fs.rename = new Proxy(originalRename, { apply(fn, self, args) {
      if (published && !injected && typeof args[1] === "string" && resolve(args[1]) === file) {
        injected++;
        return Promise.reject(Object.assign(new Error("Synthetic final write failure"), { code: "EIO" }));
      }
      return Reflect.apply(fn, self, args);
    } });
    syncBuiltinESMExports();
    const ops = create();
    if (phase === "live") {
      const initial = await ops.startContinuation(sourceId, requestId);
      assert.equal(initial.id, id);
      assert.equal(initial.state, "copying");
    } else {
      // A single operation's file commit must not reject the API readiness chain.
      await ops.recoverContinuations();
    }
    for (let n = 0; n < 100 && !injected; n++) await delay(20);
    assert.equal(injected, 1);
    assert.equal(published, true);
    // A normal status poll must be able to settle without another API restart.
    let result = await ops.getContinuation(sourceId, id);
    for (let n = 0; n < 100 && result.state === "copying"; n++) {
      await delay(20);
      result = await ops.getContinuation(sourceId, id);
    }
    assert.equal(result.state, "ready", phase + ": published copy stuck after a single failed final rename");
    assert.equal(result.entrySessionId, entry);
    assert.deepEqual(result.sessionIds, [entry]);
    assert.deepEqual(JSON.parse(await fs.readFile(file, "utf8")), result);
    assert.deepEqual(await ops.startContinuation(sourceId, requestId), result);
    const restarted = create();
    await restarted.recoverContinuations();
    assert.deepEqual(await restarted.startContinuation(sourceId, requestId), result);
    assert.equal(restores, phase === "live" ? 1 : 0);
    assert.deepEqual(notices, [entry]);
  } finally {
    fs.rename = originalRename;
    syncBuiltinESMExports();
    await fs.rm(root, { recursive: true, force: true });
  }
}

test("live publication survives a failed final rename without an API restart", () => checkFinalWrite("live"));
test("a failed final rename during startup does not fail readiness or duplicate notification", () => checkFinalWrite("startup"));
