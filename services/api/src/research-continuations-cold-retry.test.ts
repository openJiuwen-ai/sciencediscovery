// Fresh operation services over the same files. No child API, network or persistent user data.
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

async function exercise(mode: "map-before-restart" | "map-after-restart" | "failed") {
  assert.match(process.env.NODE_TEST_CONTEXT ?? "", /^child(?:-v8)?$/);
  const root = await fs.mkdtemp(resolve(tmpdir(), "copy-cold-retry-"));
  const original = fs.rename;
  try {
    const sourceId = "S1", request = "cold-retry-fixture-0001";
    const id = createHash("sha256").update(sourceId + ":" + request).digest("hex");
    const directory = resolve(root, "research-continuations");
    const file = resolve(directory, id + ".json");
    const catalog = resolve(root, "fixture-catalog.json");
    const bytes = Buffer.from("two empty sessions");
    const checksum = sha256(bytes);
    const archive = "projects/p/research-packages/" + checksum + "/import";
    const mapping = resolve(root, archive, "receipt.json");
    const projectId = "p", createdAt = "2026-01-01T00:00:00.000Z";
    const importedSessionIds = ["S0", "S1"], copies = ["C0", "C1"];
    const sources = importedSessionIds.map(key => ({ id: key, projectId, researchSnapshot: {
      role: "imported_snapshot", operationId: "import", state: "ready", createdAt, continuationAvailable: true,
      sessionIds: importedSessionIds, packageChecksum: checksum, snapshotChecksum: checksum, storagePath: archive + "/snapshot.sdresearch",
    } }));
    const published = copies.map((key, index) => ({ id: key, projectId, researchSnapshot: {
      role: "research_copy", operationId: id, state: "ready", createdAt, sessionIds: copies,
      sourceSnapshotSessionId: "P" + index, packageChecksum: checksum, snapshotChecksum: "c".repeat(64),
    } }));
    const setMapping = (swap: boolean) => fs.writeFile(mapping, JSON.stringify({
      projectId, importedSessionIds, packageChecksum: checksum, storagePath: archive,
      sessionMapping: swap ? { P0: "S1", P1: "S0" } : { P0: "S0", P1: "S1" },
    }));
    await fs.mkdir(resolve(root, archive), { recursive: true });
    await fs.writeFile(resolve(root, archive, "snapshot.sdresearch"), bytes);
    await setMapping(false);
    await fs.writeFile(catalog, JSON.stringify(sources));
    let restores = 0, failures = 0, commits = 0, block = true;
    const notices: string[] = [];
    fs.rename = new Proxy(original, { apply(fn, self, args) {
      if (restores && typeof args[1] === "string" && resolve(args[1]) === file) {
        if (block) {
          failures++;
          return Promise.reject(Object.assign(new Error("Synthetic commit interruption"), { code: "EIO" }));
        }
        commits++;
      }
      return Reflect.apply(fn, self, args);
    } });
    syncBuiltinESMExports();
    async function open() {
      // Each instance owns its own catalog objects, callbacks and operation maps.
      type Row = (typeof sources)[number] | (typeof published)[number];
      const rows = JSON.parse(await fs.readFile(catalog, "utf8")) as Row[];
      const store = {
        dataDir: root, listProjects: () => [{ id: projectId }], researchSessions: () => rows,
        getSession: (key: string) => rows.find(row => row.id === key),
        researchOperationSessions: (key: string) => rows.filter(row => row.researchSnapshot.operationId === key),
      } as unknown as SessionStore;
      return createContinuationOperations({
        store, memoryGraphClient: {} as never, onRestored: entry => { notices.push(entry); },
      }, async () => {
        restores++;
        if (mode === "failed") throw new Error("Synthetic restore failure");
        // Never infer entry from catalog order. The real mapping keys are
        // package IDs, not the local snapshot ID used for this request.
        rows.push(...[...published].reverse());
        await fs.writeFile(catalog, JSON.stringify(rows));
        return { importedSessionIds: [...copies], sessionMapping: { P0: "C0", P1: "C1" } };
      });
    }
    const ack = await (await open()).startContinuation(sourceId, request);
    assert.equal(ack.id, id);
    assert.equal(ack.state, "copying");
    // Do not poll or restart the original service to repair the pending write.
    for (let i = 0; i < 200; i++) {
      await delay(10);
      if (failures && !(await fs.readdir(directory)).some(name => name.endsWith(".tmp"))) break;
    }
    assert.ok(failures > 0);
    const firstFailures = failures;
    const disk = async () => JSON.parse(await fs.readFile(file, "utf8"));
    assert.deepEqual(await disk(), ack);
    assert.deepEqual(notices, []);
    if (mode === "map-before-restart") await setMapping(true);
    const next = await open();
    await next.recoverContinuations();
    const get = () => next.getContinuation(sourceId, id);
    const post = () => next.startContinuation(sourceId, request);
    if (mode === "map-before-restart") {
      assert.equal(failures, firstFailures, "swapped mapping must block publication before any write");
      assert.deepEqual(await get(), ack);
      await setMapping(false);
      assert.deepEqual(await get(), ack); // still cannot commit
    }
    assert.ok(failures > firstFailures, "second instance must independently encounter the disk failure");
    assert.deepEqual(await disk(), ack);
    assert.deepEqual(notices, []);
    block = false;
    if (mode === "map-after-restart") {
      await setMapping(true);
      assert.deepEqual(await Promise.all([get(), post()]), [ack, ack]);
      assert.equal(commits, 0, "an in-memory pending ready cannot override changed ownership");
      assert.deepEqual(await disk(), ack);
      await setMapping(false);
    }
    const [result, retry, poll] = await Promise.all([get(), post(), get()]);
    assert.equal(result.state, mode === "failed" ? "failed" : "ready");
    assert.equal(result.entrySessionId, mode === "failed" ? undefined : "C0");
    if (mode !== "failed") assert.deepEqual(result.sessionIds, copies);
    assert.deepEqual(retry, result);
    assert.deepEqual(poll, result);
    assert.deepEqual(await disk(), result);
    const third = await open();
    await third.recoverContinuations();
    assert.deepEqual(await third.startContinuation(sourceId, request), result);
    assert.equal(commits, 1);
    assert.equal(restores, 1);
    assert.deepEqual(notices, mode === "failed" ? [] : ["C0"]);
  } finally {
    fs.rename = original;
    syncBuiltinESMExports();
    await fs.rm(root, { recursive: true, force: true });
  }
}

test("lost terminal map: swapped import mapping blocks cold recovery until repaired", () => exercise("map-before-restart"));
test("lost terminal map: concurrent replay rechecks mapping after a second failed commit", () => exercise("map-after-restart"));
test("lost failed terminal: interrupted restore stays failed through two write failures and concurrent replay", () => exercise("failed"));
