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
 * After this instance isolates a receipt for a temporary startup read fault,
 * a later poll or same-request retry may finish a fully published copy once
 * the file is readable again. Ordinary copying, unpublished, damaged, active,
 * or identity-mismatched records stay unchanged.
 */

import { createTest } from "../../../test/support/tagged/compat.mjs";
const { test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64"] });
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs, { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { ResearchContinuationOperation } from "@sciencediscovery/schema";

import { createContinuationOperations } from "./research-continuations.js";
import type { SessionStore } from "./store.js";

const sourceSessionId = "fixture-source";
const requestId = "readable-retry-request-01";
const createdAt = "2026-12-23T00:00:00.000Z";
const publishedCopyId = "published-copy";
const unpublishedCopyId = "unpublished-copy";

function operationIdFor(sourceId: string, request: string) {
  return createHash("sha256").update(`${sourceId}:${request}`).digest("hex");
}

async function withBusyFile(file: string, action: () => Promise<void>) {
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

async function withFailingRename(action: (failNext: () => void) => Promise<void>) {
  assert.match(process.env.NODE_TEST_CONTEXT ?? "", /^child(?:-v8)?$/, "requires node --test in a child process");
  const original = fs.rename;
  let fail = false;
  try {
    fs.rename = new Proxy(original, {
      apply(target, receiver, args) {
        if (fail) {
          fail = false;
          return Promise.reject(Object.assign(new Error("Synthetic receipt write failure"), { code: "EIO" }));
        }
        return Reflect.apply(target, receiver, args);
      },
    });
    syncBuiltinESMExports();
    await action(() => { fail = true; });
  } finally {
    fs.rename = original;
    syncBuiltinESMExports();
  }
}

interface FixtureCopy {
  id: string;
  state: "importing" | "ready";
  sourceSnapshotSessionId?: string;
  projectId?: string;
  sessionIds?: string[];
  conversationBranch?: { sourceSessionId: string; sourceMessageId: string };
  packageChecksum?: string;
  snapshotChecksum?: string;
}

async function withFixture(
  copy: FixtureCopy | FixtureCopy[] | undefined,
  body: (ctx: {
    file: string;
    operationId: string;
    ops: ReturnType<typeof createContinuationOperations>;
    restored: string[];
    discarded: string[];
    restoreCalls: number[];
    snapshotState: () => string | undefined;
    root: string;
  }) => Promise<void>,
  extras: {
    sourceOriginalId?: string;
    sourceMessageId?: string;
    archive?: {
      packageOriginalId?: string;
      importedSessionIds?: string[];
      sessionMapping?: Record<string, string>;
      packageChecksum?: string;
      projectId?: string;
      damaged?: boolean;
    };
    sourceSessionIds?: string[];
    extraSources?: Array<{ id: string }>;
    storagePath?: string;
    sourceKind?: "imported_snapshot" | "research_copy" | "ordinary";
  } = {},
) {
  const root = await mkdtemp(resolve(tmpdir(), "continuation-readable-"));
  const dir = resolve(root, "research-continuations");
  await mkdir(dir, { recursive: true });
  const operationId = operationIdFor(sourceSessionId, requestId);
  const file = resolve(dir, `${operationId}.json`);
  await writeFile(file, JSON.stringify({
    id: operationId, sourceSessionId, state: "copying", createdAt,
    ...(extras.sourceMessageId ? { sourceMessageId: extras.sourceMessageId } : {}),
  }));
  const sourceChecksum = "c".repeat(64);
  const sourceStorage = extras.storagePath
    ?? (extras.archive
      ? `projects/p1/research-packages/${sourceChecksum}/source-import/snapshot.sdresearch`
      : "snapshots/source.bin");
  if (extras.archive) {
    const archiveDir = resolve(root, "projects", "p1", "research-packages", sourceChecksum, "source-import");
    await mkdir(archiveDir, { recursive: true });
    await writeFile(resolve(archiveDir, "snapshot.sdresearch"), "fixture-snapshot");
    await writeFile(resolve(archiveDir, "receipt.json"), extras.archive.damaged
      ? "{not-json"
      : JSON.stringify({
        projectId: extras.archive.projectId ?? "p1",
        packageChecksum: extras.archive.packageChecksum ?? sourceChecksum,
        sessionMapping: extras.archive.sessionMapping
          ?? { [extras.archive.packageOriginalId ?? "pkg-source"]: sourceSessionId },
        importedSessionIds: extras.archive.importedSessionIds ?? extras.sourceSessionIds ?? [sourceSessionId],
      }));
  }
  const discarded: string[] = [];
  const restoreCalls: number[] = [];
  const restored: string[] = [];
  const copies = copy === undefined ? [] : Array.isArray(copy) ? copy : [copy];
  const sourceKind = extras.sourceKind ?? "imported_snapshot";
  const sourceRole = sourceKind === "research_copy" ? "research_copy" as const : "imported_snapshot" as const;
  const sourceOperationId = sourceKind === "research_copy" ? "source-copy" : "source-import";
  const catalog: Array<{
    id: string;
    projectId: string;
    conversationBranch?: {
      sourceSessionId: string;
      sourceMessageId: string;
      inheritedMessageId: string;
      createdAt: string;
      omissions: string[];
    };
    researchSnapshot?: {
      operationId: string;
      role: "imported_snapshot" | "research_copy";
      state: "importing" | "ready" | "failed";
      createdAt: string;
      sessionIds: string[];
      continuationAvailable?: boolean;
      storagePath?: string;
      snapshotChecksum?: string;
      packageChecksum?: string;
      sourceSnapshotSessionId?: string;
    };
  }> = [
    sourceKind === "ordinary"
      ? { id: sourceSessionId, projectId: "p1" }
      : {
        id: sourceSessionId,
        projectId: "p1",
        researchSnapshot: {
          operationId: sourceOperationId,
          role: sourceRole,
          state: "ready" as const,
          createdAt,
          sessionIds: extras.sourceSessionIds ?? [sourceSessionId],
          continuationAvailable: true,
          storagePath: sourceStorage,
          snapshotChecksum: sourceChecksum,
          packageChecksum: sourceChecksum,
          ...(extras.sourceOriginalId ? { sourceSnapshotSessionId: extras.sourceOriginalId } : {}),
        },
      },
    ...(extras.extraSources ?? []).map((item) => ({
      id: item.id,
      projectId: "p1",
      researchSnapshot: {
        operationId: sourceOperationId,
        role: sourceRole,
        state: "ready" as const,
        createdAt,
        sessionIds: extras.sourceSessionIds ?? [sourceSessionId],
      },
    })),
    ...copies.map((item) => ({
      id: item.id,
      projectId: item.projectId ?? "p1",
      ...(item.conversationBranch ? {
        conversationBranch: {
          ...item.conversationBranch,
          inheritedMessageId: "inherited-" + item.id,
          createdAt,
          omissions: [],
        },
      } : {}),
      researchSnapshot: {
        operationId,
        role: "research_copy" as const,
        state: item.state,
        createdAt,
        sessionIds: item.sessionIds ?? copies.map((entry) => entry.id),
        sourceSnapshotSessionId: item.sourceSnapshotSessionId ?? sourceSessionId,
        packageChecksum: item.packageChecksum ?? sourceChecksum,
        snapshotChecksum: item.snapshotChecksum ?? "d".repeat(64),
      },
    })),
  ];
  const store = {
    dataDir: root,
    getSession: (id: string) => catalog.find((session) => session.id === id),
    researchOperationSessions: (id: string) => catalog.filter((session) => session.researchSnapshot?.operationId === id),
    listProjects: () => [{ id: "p1" }],
    researchSessions: (projectId: string) => catalog.filter((session) => session.projectId === projectId && session.researchSnapshot?.role === "research_copy"),
    setResearchSnapshots: async (rows: Array<{ sessionId: string; snapshot: { state: "importing" | "failed" | "ready" } }>) => {
      for (const row of rows) {
        const session = catalog.find((item) => item.id === row.sessionId);
        if (session?.researchSnapshot) session.researchSnapshot.state = row.snapshot.state;
      }
    },
    discardResearchCopies: async (id: string) => { discarded.push(id); },
  } as unknown as SessionStore;
  const ops = createContinuationOperations({
    store,
    memoryGraphClient: { discardSnapshot: async () => undefined } as never,
    onRestored: (sessionId) => { restored.push(sessionId); },
  }, async () => {
    restoreCalls.push(restoreCalls.length + 1);
    throw new Error("readable fixture must not restore a second copy");
  });
  try {
    await body({
      file,
      operationId,
      ops,
      restored,
      discarded,
      restoreCalls,
      snapshotState: () => catalog.find((session) => session.researchSnapshot?.operationId === operationId)?.researchSnapshot?.state,
      root,
    });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

async function isolateBusyStartup(ops: ReturnType<typeof createContinuationOperations>, file: string) {
  await withBusyFile(file, async () => {
    await ops.recoverContinuations();
  });
}

test("after a busy startup isolate, polling a readable published copy returns the entry", async () => {
  await withFixture(
    { id: publishedCopyId, state: "ready" },
    async ({ file, operationId, ops, restored, discarded, restoreCalls, snapshotState }) => {
      await isolateBusyStartup(ops, file);
      const recovered = await ops.getContinuation(sourceSessionId, operationId);
      assert.equal(recovered.state, "ready");
      assert.equal(recovered.entrySessionId, publishedCopyId);
      assert.deepEqual(recovered.sessionIds, [publishedCopyId]);
      const persisted = JSON.parse(await readFile(file, "utf8")) as ResearchContinuationOperation;
      assert.equal(persisted.state, "ready");
      assert.equal(persisted.entrySessionId, publishedCopyId);
      assert.deepEqual(restored, [publishedCopyId]);
      assert.equal(snapshotState(), "ready");
      assert.deepEqual(discarded, []);
      assert.deepEqual(restoreCalls, []);
    },
  );
});

test("same-request retry after a readable published isolate does not restore again", async () => {
  await withFixture(
    { id: publishedCopyId, state: "ready" },
    async ({ file, operationId, ops, restored, restoreCalls }) => {
      await isolateBusyStartup(ops, file);
      const replayed = await ops.startContinuation(sourceSessionId, requestId);
      assert.equal(replayed.id, operationId);
      assert.equal(replayed.state, "ready");
      assert.equal(replayed.entrySessionId, publishedCopyId);
      assert.deepEqual(restoreCalls, []);
      assert.deepEqual(restored, [publishedCopyId]);
    },
  );
});

test("concurrent polls of a readable published isolate notify only once", async () => {
  await withFixture(
    { id: publishedCopyId, state: "ready" },
    async ({ file, operationId, ops, restored }) => {
      await isolateBusyStartup(ops, file);
      const [first, second] = await Promise.all([
        ops.getContinuation(sourceSessionId, operationId),
        ops.getContinuation(sourceSessionId, operationId),
      ]);
      assert.equal(first.entrySessionId, publishedCopyId);
      assert.equal(second.entrySessionId, publishedCopyId);
      assert.deepEqual(restored, [publishedCopyId]);
    },
  );
});

test("a failed receipt write after a readable published isolate can be retried", async () => {
  await withFixture(
    { id: publishedCopyId, state: "ready" },
    async ({ file, operationId, ops, restored }) => {
      await isolateBusyStartup(ops, file);
      await withFailingRename(async (failNext) => {
        failNext();
        const pending = await ops.getContinuation(sourceSessionId, operationId);
        assert.equal(pending.state, "copying");
        assert.equal((JSON.parse(await readFile(file, "utf8")) as ResearchContinuationOperation).state, "copying");
        assert.deepEqual(restored, []);
      });
      const recovered = await ops.getContinuation(sourceSessionId, operationId);
      assert.equal(recovered.state, "ready");
      assert.equal(recovered.entrySessionId, publishedCopyId);
      assert.deepEqual(restored, [publishedCopyId]);
    },
  );
});

test("an unpublished copy isolated at startup stays copying after the receipt is readable", async () => {
  await withFixture(
    { id: unpublishedCopyId, state: "importing" },
    async ({ file, operationId, ops, restored, discarded, snapshotState }) => {
      await isolateBusyStartup(ops, file);
      const hanging = await ops.getContinuation(sourceSessionId, operationId);
      assert.equal(hanging.state, "copying");
      assert.equal(hanging.entrySessionId, undefined);
      assert.equal(snapshotState(), "importing");
      assert.deepEqual(discarded, []);
      assert.deepEqual(restored, []);
    },
  );
});

test("a published copying receipt that was not isolated at startup is not marked ready", async () => {
  await withFixture(
    { id: publishedCopyId, state: "ready" },
    async ({ file, operationId, ops, restored }) => {
      const hanging = await ops.getContinuation(sourceSessionId, operationId);
      assert.equal(hanging.state, "copying");
      assert.equal((JSON.parse(await readFile(file, "utf8")) as ResearchContinuationOperation).state, "copying");
      assert.deepEqual(restored, []);
    },
  );
});

test("a damaged receipt isolated at startup is not rewritten as success", async () => {
  await withFixture(
    { id: publishedCopyId, state: "ready" },
    async ({ file, operationId, ops, restored }) => {
      await writeFile(file, `{"id":"${operationId}"`);
      await ops.recoverContinuations();
      await assert.rejects(() => ops.getContinuation(sourceSessionId, operationId), (error: unknown) => {
        assert.equal((error as Error).message, "Continuation receipt is unreadable");
        return true;
      });
      assert.equal(await readFile(file, "utf8"), `{"id":"${operationId}"`);
      assert.deepEqual(restored, []);
    },
  );
});

test("a published copy whose source does not match the isolated receipt is not recovered", async () => {
  await withFixture(
    { id: publishedCopyId, state: "ready", sourceSnapshotSessionId: "other-source" },
    async ({ file, operationId, ops, restored }) => {
      await isolateBusyStartup(ops, file);
      const hanging = await ops.getContinuation(sourceSessionId, operationId);
      assert.equal(hanging.state, "copying");
      assert.deepEqual(restored, []);
    },
  );
});

test("a ready copy that declares a missing member is not published", async () => {
  await withFixture(
    { id: publishedCopyId, state: "ready", sessionIds: [publishedCopyId, "missing-copy"] },
    async ({ file, operationId, ops, restored }) => {
      await isolateBusyStartup(ops, file);
      const hanging = await ops.getContinuation(sourceSessionId, operationId);
      assert.equal(hanging.state, "copying");
      assert.equal((JSON.parse(await readFile(file, "utf8")) as ResearchContinuationOperation).state, "copying");
      assert.deepEqual(restored, []);
    },
  );
});

test("a same-operation copy from another project and source is not published", async () => {
  await withFixture(
    { id: publishedCopyId, state: "ready", projectId: "p2", sourceSnapshotSessionId: "other-source" },
    async ({ file, operationId, ops, restored }) => {
      await isolateBusyStartup(ops, file);
      const hanging = await ops.getContinuation(sourceSessionId, operationId);
      assert.equal(hanging.state, "copying");
      assert.deepEqual(restored, []);
    },
  );
});

test("a complete two-member copy uses the matching source entry even when catalog order is reversed", async () => {
  await withFixture(
    [
      { id: "copy-B", state: "ready", sourceSnapshotSessionId: "source-B", sessionIds: [publishedCopyId, "copy-B"] },
      { id: publishedCopyId, state: "ready", sourceSnapshotSessionId: sourceSessionId, sessionIds: [publishedCopyId, "copy-B"] },
    ],
    async ({ file, operationId, ops, restored }) => {
      await isolateBusyStartup(ops, file);
      const recovered = await ops.getContinuation(sourceSessionId, operationId);
      assert.equal(recovered.state, "ready");
      assert.equal(recovered.entrySessionId, publishedCopyId);
      assert.deepEqual(recovered.sessionIds, [publishedCopyId, "copy-B"]);
      assert.deepEqual(restored, [publishedCopyId]);
    },
    { sourceSessionIds: [sourceSessionId, "source-B"], extraSources: [{ id: "source-B" }] },
  );
});

test("an ordinary import that declares only one source member is not published from two copies", async () => {
  await withFixture(
    [
      { id: publishedCopyId, state: "ready", sourceSnapshotSessionId: sourceSessionId, sessionIds: [publishedCopyId, "copy-B"] },
      { id: "copy-B", state: "ready", sourceSnapshotSessionId: "pkg-other", sessionIds: [publishedCopyId, "copy-B"] },
    ],
    async ({ file, operationId, ops, restored }) => {
      await isolateBusyStartup(ops, file);
      const hanging = await ops.getContinuation(sourceSessionId, operationId);
      assert.equal(hanging.state, "copying");
      assert.deepEqual(restored, []);
    },
  );
});

test("a remapped published copy is recovered from the source archive mapping", async () => {
  await withFixture(
    { id: publishedCopyId, state: "ready", sourceSnapshotSessionId: "pkg-source" },
    async ({ file, operationId, ops, restored }) => {
      await isolateBusyStartup(ops, file);
      const recovered = await ops.getContinuation(sourceSessionId, operationId);
      assert.equal(recovered.state, "ready");
      assert.equal(recovered.entrySessionId, publishedCopyId);
      assert.deepEqual(restored, [publishedCopyId]);
    },
    { archive: { packageOriginalId: "pkg-source" } },
  );
});

test("a real remapped import recovers from the source archive mapping", async () => {
  await withFixture(
    { id: publishedCopyId, state: "ready", sourceSnapshotSessionId: "pkg-source", packageChecksum: "c".repeat(64), snapshotChecksum: "d".repeat(64) },
    async ({ file, operationId, ops, restored }) => {
      await isolateBusyStartup(ops, file);
      const recovered = await ops.getContinuation(sourceSessionId, operationId);
      assert.equal(recovered.state, "ready");
      assert.equal(recovered.entrySessionId, publishedCopyId);
      assert.deepEqual(restored, [publishedCopyId]);
    },
    { archive: { packageOriginalId: "pkg-source", importedSessionIds: [sourceSessionId] } },
  );
});

test("a remapped copy from the wrong package checksum is not published", async () => {
  await withFixture(
    { id: publishedCopyId, state: "ready", sourceSnapshotSessionId: "pkg-source", packageChecksum: "e".repeat(64) },
    async ({ file, operationId, ops, restored }) => {
      await isolateBusyStartup(ops, file);
      const hanging = await ops.getContinuation(sourceSessionId, operationId);
      assert.equal(hanging.state, "copying");
      assert.deepEqual(restored, []);
    },
    { archive: { packageOriginalId: "pkg-source", importedSessionIds: [sourceSessionId] } },
  );
});

test("a second receipt read that disappears does not recreate the isolated operation", async () => {
  await withFixture(
    { id: publishedCopyId, state: "ready" },
    async ({ file, operationId, ops, restoreCalls, discarded }) => {
      await isolateBusyStartup(ops, file);
      const original = await readFile(file, "utf8");
      assert.match(process.env.NODE_TEST_CONTEXT ?? "", /^child(?:-v8)?$/, "requires node --test in a child process");
      const reader = fs.readFile;
      let reads = 0;
      try {
        fs.readFile = new Proxy(reader, {
          apply(target, receiver, args) {
            const name = args[0] instanceof URL ? fileURLToPath(args[0]) : args[0];
            if (typeof name === "string" && resolve(name) === file) {
              reads += 1;
              if (reads > 1) return Promise.reject(Object.assign(new Error(`ENOENT: ${file}`), { code: "ENOENT" }));
            }
            return Reflect.apply(target, receiver, args);
          },
        });
        syncBuiltinESMExports();
        await assert.rejects(() => ops.getContinuation(sourceSessionId, operationId), (error: unknown) => {
          assert.equal((error as { statusCode?: number }).statusCode === 404, false);
          assert.equal((error as NodeJS.ErrnoException).code === "ENOENT", false);
          assert.equal((error as Error).message, "Continuation receipt could not be read");
          assert.equal((error as Error).message.includes(file), false);
          return true;
        });
        await assert.rejects(() => ops.startContinuation(sourceSessionId, requestId), (error: unknown) => {
          assert.equal((error as NodeJS.ErrnoException).code === "ENOENT", false);
          return true;
        });
      } finally {
        fs.readFile = reader;
        syncBuiltinESMExports();
      }
      assert.equal(await readFile(file, "utf8"), original);
      assert.deepEqual(restoreCalls, []);
      assert.deepEqual(discarded, []);
      const recovered = await ops.getContinuation(sourceSessionId, operationId);
      assert.equal(recovered.state, "ready");
    },
  );
});

test("an isolated receipt EIO is sanitized and does not leak the path", async () => {
  await withFixture(
    { id: publishedCopyId, state: "ready" },
    async ({ file, operationId, ops }) => {
      await isolateBusyStartup(ops, file);
      assert.match(process.env.NODE_TEST_CONTEXT ?? "", /^child(?:-v8)?$/, "requires node --test in a child process");
      const reader = fs.readFile;
      try {
        fs.readFile = new Proxy(reader, {
          apply(target, receiver, args) {
            const name = args[0] instanceof URL ? fileURLToPath(args[0]) : args[0];
            if (typeof name === "string" && resolve(name) === file) {
              return Promise.reject(Object.assign(new Error(`EIO: i/o error, open '${file}'`), { code: "EIO" }));
            }
            return Reflect.apply(target, receiver, args);
          },
        });
        syncBuiltinESMExports();
        await assert.rejects(() => ops.getContinuation(sourceSessionId, operationId), (error: unknown) => {
          assert.equal((error as NodeJS.ErrnoException).code, "EIO");
          assert.equal((error as Error).message, "Continuation receipt could not be read");
          assert.equal((error as Error).message.includes(file), false);
          return true;
        });
      } finally {
        fs.readFile = reader;
        syncBuiltinESMExports();
      }
    },
  );
});

test("an unpublished isolated group without getSession stays copying", async () => {
  await withFixture(
    { id: unpublishedCopyId, state: "importing" },
    async ({ file, operationId, ops, restored }) => {
      await isolateBusyStartup(ops, file);
      const hanging = await ops.getContinuation(sourceSessionId, operationId);
      assert.equal(hanging.state, "copying");
      assert.deepEqual(restored, []);
    },
  );
});

const twoMemberArchive = {
  sourceSessionIds: [sourceSessionId, "source-B"],
  extraSources: [{ id: "source-B" }],
  archive: {
    sessionMapping: { P1: sourceSessionId, P2: "source-B" },
    importedSessionIds: [sourceSessionId, "source-B"],
  },
};

test("two remapped members recover in declared order when the catalog is reversed", async () => {
  await withFixture(
    [
      { id: "copy-B", state: "ready", sourceSnapshotSessionId: "P2", sessionIds: [publishedCopyId, "copy-B"] },
      { id: publishedCopyId, state: "ready", sourceSnapshotSessionId: "P1", sessionIds: [publishedCopyId, "copy-B"] },
    ],
    async ({ file, operationId, ops, restored }) => {
      await isolateBusyStartup(ops, file);
      const recovered = await ops.getContinuation(sourceSessionId, operationId);
      assert.equal(recovered.state, "ready");
      assert.equal(recovered.entrySessionId, publishedCopyId);
      assert.deepEqual(recovered.sessionIds, [publishedCopyId, "copy-B"]);
      assert.deepEqual(restored, [publishedCopyId]);
    },
    twoMemberArchive,
  );
});

test("two remapped copies that reuse the same package source are not published", async () => {
  await withFixture(
    [
      { id: publishedCopyId, state: "ready", sourceSnapshotSessionId: "P1", sessionIds: [publishedCopyId, "copy-B"] },
      { id: "copy-B", state: "ready", sourceSnapshotSessionId: "P1", sessionIds: [publishedCopyId, "copy-B"] },
    ],
    async ({ file, operationId, ops, restored }) => {
      await isolateBusyStartup(ops, file);
      const hanging = await ops.getContinuation(sourceSessionId, operationId);
      assert.equal(hanging.state, "copying");
      assert.deepEqual(restored, []);
    },
    twoMemberArchive,
  );
});

test("a remapped archive that points a member outside the source set is not published", async () => {
  await withFixture(
    [
      { id: publishedCopyId, state: "ready", sourceSnapshotSessionId: "P1", sessionIds: [publishedCopyId, "copy-B"] },
      { id: "copy-B", state: "ready", sourceSnapshotSessionId: "P2", sessionIds: [publishedCopyId, "copy-B"] },
    ],
    async ({ file, operationId, ops, restored }) => {
      await isolateBusyStartup(ops, file);
      const hanging = await ops.getContinuation(sourceSessionId, operationId);
      assert.equal(hanging.state, "copying");
      assert.deepEqual(restored, []);
    },
    {
      ...twoMemberArchive,
      archive: {
        sessionMapping: { P1: sourceSessionId, P2: "foreign-session" },
        importedSessionIds: [sourceSessionId, "source-B"],
      },
    },
  );
});

test("a remapped archive whose package checksum changed is not published", async () => {
  await withFixture(
    [
      { id: publishedCopyId, state: "ready", sourceSnapshotSessionId: "P1", sessionIds: [publishedCopyId, "copy-B"] },
      { id: "copy-B", state: "ready", sourceSnapshotSessionId: "P2", sessionIds: [publishedCopyId, "copy-B"] },
    ],
    async ({ file, operationId, ops, restored }) => {
      await isolateBusyStartup(ops, file);
      const hanging = await ops.getContinuation(sourceSessionId, operationId);
      assert.equal(hanging.state, "copying");
      assert.deepEqual(restored, []);
    },
    {
      ...twoMemberArchive,
      archive: {
        ...twoMemberArchive.archive,
        packageChecksum: "f".repeat(64),
      },
    },
  );
});

test("a source with two members is not published from a single remaining copy", async () => {
  await withFixture(
    { id: publishedCopyId, state: "ready", sourceSnapshotSessionId: "P1", sessionIds: [publishedCopyId] },
    async ({ file, operationId, ops, restored }) => {
      await isolateBusyStartup(ops, file);
      const hanging = await ops.getContinuation(sourceSessionId, operationId);
      assert.equal(hanging.state, "copying");
      assert.deepEqual(restored, []);
    },
    twoMemberArchive,
  );
});

test("a damaged source archive stays copying and can be retried", async () => {
  await withFixture(
    { id: publishedCopyId, state: "ready", sourceSnapshotSessionId: "pkg-source" },
    async ({ file, operationId, ops, restored, discarded, snapshotState, root }) => {
      await isolateBusyStartup(ops, file);
      const hanging = await ops.getContinuation(sourceSessionId, operationId);
      assert.equal(hanging.state, "copying");
      assert.equal((JSON.parse(await readFile(file, "utf8")) as ResearchContinuationOperation).state, "copying");
      assert.equal(snapshotState(), "ready");
      assert.deepEqual(discarded, []);
      assert.deepEqual(restored, []);
      await writeFile(resolve(root, "projects", "p1", "research-packages", "c".repeat(64), "source-import", "receipt.json"), JSON.stringify({
        projectId: "p1",
        packageChecksum: "c".repeat(64),
        sessionMapping: { "pkg-source": sourceSessionId },
        importedSessionIds: [sourceSessionId],
      }));
      const recovered = await ops.getContinuation(sourceSessionId, operationId);
      assert.equal(recovered.state, "ready");
      assert.deepEqual(restored, [publishedCopyId]);
    },
    { archive: { damaged: true, packageOriginalId: "pkg-source" } },
  );
});

test("a remapped archive whose members are swapped against declared order is not published", async () => {
  await withFixture(
    [
      { id: publishedCopyId, state: "ready", sourceSnapshotSessionId: "P1", sessionIds: [publishedCopyId, "copy-B"] },
      { id: "copy-B", state: "ready", sourceSnapshotSessionId: "P2", sessionIds: [publishedCopyId, "copy-B"] },
    ],
    async ({ file, operationId, ops, restored }) => {
      await isolateBusyStartup(ops, file);
      const hanging = await ops.getContinuation(sourceSessionId, operationId);
      assert.equal(hanging.state, "copying");
      assert.deepEqual(restored, []);
    },
    {
      ...twoMemberArchive,
      archive: {
        sessionMapping: { P1: "source-B", P2: sourceSessionId },
        importedSessionIds: [sourceSessionId, "source-B"],
      },
    },
  );
});

test("a remapped source archive outside the controlled package directory is not published", async () => {
  await withFixture(
    { id: publishedCopyId, state: "ready", sourceSnapshotSessionId: "pkg-source" },
    async ({ file, operationId, ops, restored }) => {
      await isolateBusyStartup(ops, file);
      const hanging = await ops.getContinuation(sourceSessionId, operationId);
      assert.equal(hanging.state, "copying");
      assert.deepEqual(restored, []);
    },
    {
      archive: { packageOriginalId: "pkg-source" },
      storagePath: process.platform === "win32"
        ? "D:/outside-research-packages/snapshot.sdresearch"
        : "../outside-research-packages/snapshot.sdresearch",
    },
  );
});

test("a published branch copy from an ordinary session is recovered", async () => {
  await withFixture(
    {
      id: publishedCopyId,
      state: "ready",
      conversationBranch: { sourceSessionId, sourceMessageId: "assistant-1" },
    },
    async ({ file, operationId, ops, restored }) => {
      await isolateBusyStartup(ops, file);
      const recovered = await ops.getContinuation(sourceSessionId, operationId);
      assert.equal(recovered.state, "ready");
      assert.equal(recovered.entrySessionId, publishedCopyId);
      assert.deepEqual(recovered.sessionIds, [publishedCopyId]);
      assert.deepEqual(restored, [publishedCopyId]);
    },
    { sourceMessageId: "assistant-1", sourceKind: "ordinary" },
  );
});

test("a branch from one member of a writable multi-member copy is recovered as a single copy", async () => {
  await withFixture(
    {
      id: publishedCopyId,
      state: "ready",
      conversationBranch: { sourceSessionId, sourceMessageId: "assistant-1" },
    },
    async ({ file, operationId, ops, restored }) => {
      await isolateBusyStartup(ops, file);
      const recovered = await ops.getContinuation(sourceSessionId, operationId);
      assert.equal(recovered.state, "ready");
      assert.equal(recovered.entrySessionId, publishedCopyId);
      assert.deepEqual(recovered.sessionIds, [publishedCopyId]);
      assert.deepEqual(restored, [publishedCopyId]);
    },
    {
      sourceMessageId: "assistant-1",
      sourceKind: "research_copy",
      sourceSessionIds: ["source-A", sourceSessionId],
      extraSources: [{ id: "source-A" }],
    },
  );
});

test("a branch receipt without matching source message metadata is not published", async () => {
  await withFixture(
    { id: publishedCopyId, state: "ready" },
    async ({ file, operationId, ops, restored }) => {
      await isolateBusyStartup(ops, file);
      const hanging = await ops.getContinuation(sourceSessionId, operationId);
      assert.equal(hanging.state, "copying");
      assert.deepEqual(restored, []);
    },
    { sourceMessageId: "assistant-1", sourceKind: "ordinary" },
  );
});

test("a branch group with more than one published copy is not recovered", async () => {
  await withFixture(
    [
      {
        id: publishedCopyId,
        state: "ready",
        sessionIds: [publishedCopyId, "copy-B"],
        conversationBranch: { sourceSessionId, sourceMessageId: "assistant-1" },
      },
      {
        id: "copy-B",
        state: "ready",
        sessionIds: [publishedCopyId, "copy-B"],
        conversationBranch: { sourceSessionId, sourceMessageId: "assistant-1" },
      },
    ],
    async ({ file, operationId, ops, restored }) => {
      await isolateBusyStartup(ops, file);
      const hanging = await ops.getContinuation(sourceSessionId, operationId);
      assert.equal(hanging.state, "copying");
      assert.deepEqual(restored, []);
    },
    { sourceMessageId: "assistant-1", sourceKind: "ordinary" },
  );
});

test("a branch copy whose source session or message does not match is not published", async () => {
  await withFixture(
    {
      id: publishedCopyId,
      state: "ready",
      sourceSnapshotSessionId: "other-source",
      conversationBranch: { sourceSessionId: "other-source", sourceMessageId: "assistant-1" },
    },
    async ({ file, operationId, ops, restored }) => {
      await isolateBusyStartup(ops, file);
      const hanging = await ops.getContinuation(sourceSessionId, operationId);
      assert.equal(hanging.state, "copying");
      assert.deepEqual(restored, []);
    },
    { sourceMessageId: "assistant-1", sourceKind: "research_copy" },
  );
});
