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

/**
 * Continuation receipts are named by operation id. A swapped, truncated, or
 * otherwise unreadable file must not be answered as another operation, must
 * not overwrite a neighbour, and must not stop recovery of a valid sibling.
 * Cleanup runs only when that operation actually left an unpublished copy.
 * A listed receipt that cannot be trusted is isolated by filename and does
 * not fail the whole recovery.
 */

import { createTest } from "../../../test/support/tagged/compat.mjs";
const { test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64"] });
import assert from "node:assert/strict";
import fs, { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { ResearchContinuationOperation } from "@sciencediscovery/schema";

import { createContinuationOperations } from "./research-continuations.js";
import { SessionStoreHttpError, type SessionStore } from "./store.js";

const idA = "a".repeat(64);
const idB = "b".repeat(64);
const idC = "c".repeat(64);

function receipt(
  id: string,
  sourceSessionId: string,
  state: ResearchContinuationOperation["state"] = "copying",
  entrySessionId?: string,
  sessionIds?: string[],
): ResearchContinuationOperation {
  return {
    id,
    sourceSessionId,
    state,
    createdAt: "2026-12-23T00:00:00.000Z",
    ...(entrySessionId ? { entrySessionId } : {}),
    ...(sessionIds ? { sessionIds } : entrySessionId ? { sessionIds: [entrySessionId] } : {}),
  };
}

async function withOps(
  sessions: Array<{ id: string; operationId: string; state: "importing" | "failed" | "ready" }>,
  body: (ctx: {
    dir: string;
    ops: ReturnType<typeof createContinuationOperations>;
    discarded: string[];
    snapshotStates: () => Record<string, string>;
  }) => Promise<void>,
) {
  const root = await mkdtemp(resolve(tmpdir(), "continuation-receipt-"));
  const dir = resolve(root, "research-continuations");
  await mkdir(dir, { recursive: true });
  const discarded: string[] = [];
  const catalog = sessions.map((session) => ({
    id: session.id,
    projectId: "p1",
    researchSnapshot: {
      operationId: session.operationId,
      role: "research_copy" as const,
      state: session.state,
      createdAt: "2026-12-23T00:00:00.000Z",
      sessionIds: [session.id],
    },
  }));
  const store = {
    dataDir: root,
    researchOperationSessions: (operationId: string) => catalog.filter((session) => session.researchSnapshot.operationId === operationId),
    listProjects: () => [{ id: "p1" }],
    researchSessions: (projectId: string) => catalog.filter((session) => session.projectId === projectId),
    setResearchSnapshots: async (rows: Array<{ sessionId: string; snapshot: { state: string } }>) => {
      for (const row of rows) {
        const session = catalog.find((item) => item.id === row.sessionId);
        if (session) session.researchSnapshot.state = row.snapshot.state as "importing" | "failed" | "ready";
      }
    },
    discardResearchCopies: async (operationId: string) => { discarded.push(operationId); },
  } as unknown as SessionStore;
  const ops = createContinuationOperations({
    store,
    memoryGraphClient: { discardSnapshot: async () => undefined } as never,
  }, async () => ({ importedSessionIds: [], sessionMapping: {} }));
  try {
    await body({
      dir,
      ops,
      discarded,
      snapshotStates: () => Object.fromEntries(catalog.map((session) => [session.id, session.researchSnapshot.state])),
    });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

async function writeReceipt(dir: string, fileId: string, value: unknown) {
  await writeFile(resolve(dir, `${fileId}.json`), typeof value === "string" ? value : JSON.stringify(value));
}

async function busyReceipt(file: string, action: () => Promise<void>) {
  assert.match(process.env.NODE_TEST_CONTEXT ?? "", /^child(?:-v8)?$/, "requires node --test in a child process");
  const original = fs.readFile;
  try {
    fs.readFile = new Proxy(original, {
      apply(target, receiver, args) {
        const name = args[0] instanceof URL ? fileURLToPath(args[0]) : args[0];
        if (typeof name === "string" && resolve(name) === file) {
          return Promise.reject(Object.assign(new Error("Synthetic busy receipt"), { code: "EBUSY" }));
        }
        return Reflect.apply(target, receiver, args);
      },
    });
    syncBuiltinESMExports();
    await action();
  } finally {
    fs.readFile = original;
    syncBuiltinESMExports();
  }
}

test("a valid receipt still returns the requested operation", async () => {
  await withOps([], async ({ dir, ops }) => {
    await writeReceipt(dir, idA, receipt(idA, "session-A", "ready", "copy-A"));
    const got = await ops.getContinuation("session-A", idA);
    assert.equal(got.id, idA);
    assert.equal(got.sourceSessionId, "session-A");
    assert.equal(got.state, "ready");
    assert.equal(got.entrySessionId, "copy-A");
  });
});

test("an older ready receipt without sessionIds still returns its entry", async () => {
  await withOps([], async ({ dir, ops }) => {
    await writeReceipt(dir, idA, {
      id: idA, sourceSessionId: "session-A", state: "ready",
      createdAt: "2026-12-23T00:00:00.000Z", entrySessionId: "copy-A",
    });
    const got = await ops.getContinuation("session-A", idA);
    assert.equal(got.entrySessionId, "copy-A");
    assert.equal(got.sessionIds, undefined);
  });
});

test("a ready receipt without an entry session is not treated as success", async () => {
  await withOps([], async ({ dir, ops }) => {
    await writeReceipt(dir, idA, receipt(idA, "session-A", "ready"));
    await assert.rejects(() => ops.getContinuation("session-A", idA), (error: unknown) => {
      assert.equal((error as SessionStoreHttpError).statusCode === 404, false);
      assert.equal((error as Error).message, "Continuation receipt is unreadable");
      return true;
    });
  });
});

test("a ready receipt whose entry is outside sessionIds is rejected", async () => {
  await withOps([], async ({ dir, ops }) => {
    await writeReceipt(dir, idA, receipt(idA, "session-A", "ready", "copy-A", ["copy-B"]));
    await assert.rejects(() => ops.getContinuation("session-A", idA), (error: unknown) => {
      assert.equal((error as SessionStoreHttpError).statusCode === 404, false);
      assert.equal((error as Error).message, "Continuation receipt is unreadable");
      return true;
    });
  });
});

test("a ready receipt with a non-array sessionIds list is rejected", async () => {
  await withOps([], async ({ dir, ops }) => {
    await writeReceipt(dir, idA, {
      id: idA, sourceSessionId: "session-A", state: "ready",
      createdAt: "2026-12-23T00:00:00.000Z", entrySessionId: "copy-A", sessionIds: "copy-A",
    });
    await assert.rejects(() => ops.getContinuation("session-A", idA), (error: unknown) => {
      assert.equal((error as SessionStoreHttpError).statusCode === 404, false);
      assert.equal((error as Error).message, "Continuation receipt is unreadable");
      return true;
    });
  });
});

test("a missing receipt stays a 404", async () => {
  await withOps([], async ({ ops }) => {
    await assert.rejects(() => ops.getContinuation("session-A", idA), (error: unknown) => {
      assert.equal(error instanceof SessionStoreHttpError, true);
      assert.equal((error as SessionStoreHttpError).statusCode, 404);
      assert.equal((error as NodeJS.ErrnoException).code, "ENOENT");
      return true;
    });
  });
});

test("swapped receipt content is not returned as the requested operation", async () => {
  await withOps([], async ({ dir, ops }) => {
    await writeReceipt(dir, idA, receipt(idB, "session-A"));
    await writeReceipt(dir, idB, receipt(idB, "session-B", "ready", "copy-B"));
    await assert.rejects(() => ops.getContinuation("session-A", idA), (error: unknown) => {
      assert.equal((error as SessionStoreHttpError).statusCode === 404, false, "corruption is not absence");
      return true;
    });
    const kept = await ops.getContinuation("session-B", idB);
    assert.equal(kept.id, idB);
    assert.equal(kept.state, "ready");
  });
});

test("a truncated receipt is not treated as missing", async () => {
  await withOps([], async ({ dir, ops }) => {
    await writeReceipt(dir, idA, `{"id":"${idA}"`);
    await assert.rejects(() => ops.getContinuation("session-A", idA), (error: unknown) => {
      assert.equal((error as SessionStoreHttpError).statusCode === 404, false, "a truncated file is not absence");
      assert.equal((error as NodeJS.ErrnoException).code === "ENOENT", false);
      assert.equal(error instanceof SyntaxError, false);
      assert.equal((error as Error).message.includes(idA), false);
      return true;
    });
  });
});

test("recovery of a swapped receipt does not overwrite the other valid record", async () => {
  await withOps([], async ({ dir, ops }) => {
    await writeReceipt(dir, idA, receipt(idB, "session-A"));
    await writeReceipt(dir, idB, receipt(idB, "session-B", "ready", "copy-B"));
    await ops.recoverContinuations();
    const kept = JSON.parse(await readFile(resolve(dir, `${idB}.json`), "utf8")) as ResearchContinuationOperation;
    assert.equal(kept.id, idB);
    assert.equal(kept.state, "ready", "the unrelated ready receipt stays ready");
    const swapped = JSON.parse(await readFile(resolve(dir, `${idA}.json`), "utf8")) as ResearchContinuationOperation;
    assert.equal(swapped.id, idB, "the damaged file is left untouched");
  });
});

test("recovery of an interrupted copy with no restored sessions does not discard copies", async () => {
  await withOps([], async ({ dir, ops, discarded }) => {
    await writeReceipt(dir, idA, `{"id":"${idA}"`);
    await writeReceipt(dir, idB, receipt(idB, "session-B", "copying"));
    await ops.recoverContinuations();
    const recovered = JSON.parse(await readFile(resolve(dir, `${idB}.json`), "utf8")) as ResearchContinuationOperation;
    assert.equal(recovered.id, idB);
    assert.equal(recovered.state, "failed", "the valid interrupted copy is still recovered");
    const damaged = await readFile(resolve(dir, `${idA}.json`), "utf8");
    assert.equal(damaged, `{"id":"${idA}"`, "the truncated file is not rewritten as success or absence");
    assert.deepEqual(discarded, [], "no unpublished copy means nothing to clean");
  });
});

test("recovery of an unpublished copy discards only that operation", async () => {
  await withOps(
    [{ id: "copy-B", operationId: idB, state: "importing" }],
    async ({ dir, ops, discarded }) => {
      await writeReceipt(dir, idA, `{"id":"${idA}"`);
      await writeReceipt(dir, idB, receipt(idB, "session-B", "copying"));
      await ops.recoverContinuations();
      const recovered = JSON.parse(await readFile(resolve(dir, `${idB}.json`), "utf8")) as ResearchContinuationOperation;
      assert.equal(recovered.state, "failed");
      assert.deepEqual(discarded, [idB], "only the unpublished copy of the readable operation is cleaned");
    },
  );
});

test("a swapped listed receipt protects the filename operation and leaves the neighbour copy recoverable", async () => {
  await withOps(
    [
      { id: "copy-A", operationId: idA, state: "importing" },
      { id: "copy-B", operationId: idB, state: "importing" },
    ],
    async ({ dir, ops, snapshotStates }) => {
      await writeReceipt(dir, idA, receipt(idB, "session-A"));
      await writeReceipt(dir, idB, receipt(idB, "session-B", "copying"));
      await ops.recoverContinuations();
      const swapped = JSON.parse(await readFile(resolve(dir, `${idA}.json`), "utf8")) as ResearchContinuationOperation;
      assert.equal(swapped.id, idB);
      assert.deepEqual(snapshotStates(), { "copy-A": "importing", "copy-B": "failed" });
    },
  );
});

test("a damaged listed receipt protects its importing copy while orphan sessions are still swept", async () => {
  await withOps(
    [
      { id: "copy-A", operationId: idA, state: "importing" },
      { id: "copy-C", operationId: idC, state: "importing" },
    ],
    async ({ dir, ops, snapshotStates }) => {
      await writeReceipt(dir, idA, `{"id":"${idA}"`);
      await ops.recoverContinuations();
      assert.deepEqual(snapshotStates(), { "copy-A": "importing", "copy-C": "failed" });
      assert.equal(await readFile(resolve(dir, `${idA}.json`), "utf8"), `{"id":"${idA}"`);
    },
  );
});

test("persistent busy recovery stays isolated and still recovers a readable neighbour", async () => {
  await withOps(
    [
      { id: "copy-A", operationId: idA, state: "importing" },
      { id: "copy-B", operationId: idB, state: "importing" },
    ],
    async ({ dir, ops, snapshotStates }) => {
      const busyFile = resolve(dir, `${idA}.json`);
      await writeReceipt(dir, idA, receipt(idA, "session-A", "copying"));
      await writeReceipt(dir, idB, receipt(idB, "session-B", "copying"));
      await busyReceipt(busyFile, async () => {
        await ops.recoverContinuations();
        await assert.rejects(() => ops.getContinuation("session-A", idA), (error: unknown) => {
          assert.equal((error as SessionStoreHttpError).statusCode === 404, false);
          assert.equal((error as NodeJS.ErrnoException).code, "EBUSY");
          assert.equal((error as Error).message, "Continuation receipt could not be read");
          return true;
        });
      });
      const neighbour = JSON.parse(await readFile(resolve(dir, `${idB}.json`), "utf8")) as ResearchContinuationOperation;
      assert.equal(neighbour.state, "failed");
      assert.deepEqual(snapshotStates(), { "copy-A": "importing", "copy-B": "failed" });
      assert.equal((await ops.getContinuation("session-A", idA)).state, "copying");
    },
  );
});
