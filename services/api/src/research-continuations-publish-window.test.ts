// Synthetic, isolated catalog. The source archive is immutable in every case.
import { createTest } from "../../../test/support/tagged/compat.mjs";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { createContinuationOperations } from "./research-continuations.js";
import type { SessionStore } from "./store.js";

const { test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64"] });

function gate() {
  let release!: () => void;
  const wait = new Promise<void>(resolve => { release = resolve; });
  return { wait, release };
}

async function exercise(change: "delete-source" | "archive-entry" | "delete-entry" | "import-into-entry") {
  assert.match(process.env.NODE_TEST_CONTEXT ?? "", /^child(?:-v8)?$/);
  const root = await fs.mkdtemp(resolve(tmpdir(), "copy-publish-window-"));
  const rename = fs.rename;
  const reached = gate(), resume = gate();
  try {
    const sourceSessionId = "local-source", entry = "empty-destination", originalId = "package-source";
    const requestId = "publish-window-replay-01", projectId = "owned-project";
    const id = createHash("sha256").update(sourceSessionId + ":" + requestId).digest("hex");
    const checksum = "a".repeat(64), createdAt = "2026-01-01T00:00:00.000Z";
    const dir = resolve(root, "research-continuations");
    const file = resolve(dir, id + ".json");
    const storage = "projects/" + projectId + "/research-packages/" + checksum + "/import";
    const ack = { id, state: "copying", sourceSessionId, createdAt };
    await fs.mkdir(dir);
    await fs.writeFile(file, JSON.stringify(ack));
    await fs.mkdir(resolve(root, storage), { recursive: true });
    await fs.writeFile(resolve(root, storage, "receipt.json"), JSON.stringify({
      projectId, packageChecksum: checksum, storagePath: storage,
      sessionMapping: { [originalId]: sourceSessionId }, importedSessionIds: [sourceSessionId],
    }));
    const source = { id: sourceSessionId, projectId, researchSnapshot: {
      operationId: "import", role: "imported_snapshot", state: "ready", sessionIds: [sourceSessionId], createdAt,
      packageChecksum: checksum, snapshotChecksum: checksum, storagePath: storage + "/snapshot.sdresearch", continuationAvailable: true,
    } };
    const destination = { id: entry, projectId, researchSnapshot: {
      operationId: id, role: "research_copy", state: "ready", sessionIds: [entry], createdAt,
      packageChecksum: checksum, snapshotChecksum: "b".repeat(64), sourceSnapshotSessionId: originalId,
    } };
    type Row = (typeof source | typeof destination) & { archivedAt?: string };
    const rows = new Map<string, Row>([[source.id, source], [entry, destination]]);
    const store = {
      dataDir: root, listProjects: () => [{ id: projectId }], researchSessions: () => [...rows.values()],
      getSession: (key: string) => rows.get(key),
      researchOperationSessions: (key: string) => [...rows.values()].filter(row => row.researchSnapshot.operationId === key),
    } as unknown as SessionStore;
    let duringStartup = true, faults = 0, commits = 0, restores = 0;
    const notifiedOwners: Array<string | undefined> = [];
    const ops = createContinuationOperations({
      store, memoryGraphClient: {} as never,
      onRestored: key => { notifiedOwners.push(rows.get(key)?.researchSnapshot.operationId); },
    }, async () => { restores++; throw new Error("Unexpected second copy"); });
    fs.rename = new Proxy(rename, { apply(fn, self, args) {
      if (typeof args[1] !== "string" || resolve(args[1]) !== file) return Reflect.apply(fn, self, args);
      if (duringStartup) {
        faults++;
        return Promise.reject(Object.assign(new Error("Synthetic first commit failure"), { code: "EIO" }));
      }
      reached.release();
      return resume.wait.then(() => { commits++; return Reflect.apply(fn, self, args); });
    } });
    syncBuiltinESMExports();
    await ops.recoverContinuations();
    assert.ok(faults > 0);
    assert.deepEqual(notifiedOwners, []);
    duringStartup = false;
    const get = () => ops.getContinuation(sourceSessionId, id);
    const work = Promise.all([get(), ops.startContinuation(sourceSessionId, requestId)]);
    try {
      await Promise.race([reached.wait, work.then(() => assert.fail("No repair reached rename"))]);
      assert.deepEqual(JSON.parse(await fs.readFile(file, "utf8")), ack);
      // Model catalog effects of DELETE, archive, or a successful explicit
      // import into an unused, writable copy. Neither file mapping is edited.
      if (change === "delete-source") rows.delete(sourceSessionId);
      if (change === "delete-entry") rows.delete(entry);
      if (change === "archive-entry") rows.get(entry)!.archivedAt = createdAt;
      if (change === "import-into-entry") {
        rows.set(entry, { id: entry, projectId, researchSnapshot: {
          ...source.researchSnapshot, operationId: "second-import", sessionIds: [entry],
          storagePath: storage.replace("/import", "/second-import") + "/snapshot.sdresearch",
        } });
      }
    } finally {
      resume.release();
    }
    const [result, replay] = await work;
    assert.deepEqual(result, { ...ack, state: "ready", entrySessionId: entry, sessionIds: [entry] });
    assert.deepEqual(replay, result);
    assert.deepEqual(await get(), result, "The historical receipt remains readable even after source deletion");
    assert.deepEqual(JSON.parse(await fs.readFile(file, "utf8")), result);
    assert.equal(restores, 0);
    assert.equal(commits, 1);
    const retained = change === "delete-source" || change === "archive-entry";
    assert.deepEqual(notifiedOwners, retained ? [id] : [],
      "A post-commit rebuild must not target a missing session or another import");
  } finally {
    resume.release();
    fs.rename = rename;
    syncBuiltinESMExports();
    await fs.rm(root, { recursive: true, force: true });
  }
}

test("source deletion during repair preserves the historical receipt and existing destination", () => exercise("delete-source"));
test("archiving the destination during repair retains its original owner", () => exercise("archive-entry"));
test("deleting the destination during repair does not schedule a rebuild of a missing session", () => exercise("delete-entry"));
test("an empty destination reused by an import during repair does not receive the old copy's rebuild", () => exercise("import-into-entry"));
