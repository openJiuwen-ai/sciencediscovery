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
 * P06: mapping lifecycle for sequence and structure history.
 *
 * These tests use synthetic mappings only. They do not prove that native
 * MMseqs2 or Foldseek channels are available.
 */

import { createTest } from "../../../test/support/tagged/compat.mjs";
const { test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64"] });
import assert from "node:assert/strict";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { resolve } from "node:path";
import fs from "node:fs/promises";

import { PersistentHistoryMappingStore } from "./research-history-mapping.js";
import type { HistoryMapping } from "./research-history-query.js";

function temporaryDataDir(name: string): string {
  return resolve(process.cwd(), ".tmp", `${name}-${Date.now()}-${process.pid}`);
}

function mapping(overrides: Partial<HistoryMapping> = {}): HistoryMapping {
  return {
    scopeId: "project:p1",
    channel: "sequence",
    generation: 1,
    externalId: "mmseqs-1",
    versionId: "ver-local",
    sourceId: "source-a",
    caseId: "case-1",
    evidenceVersionId: "ver-evidence",
    sha256: "hash-evidence",
    ...overrides,
  };
}

test("import keeps only locally verified evidence", async () => {
  const dataDir = temporaryDataDir("history-mapping-import");
  const store = new PersistentHistoryMappingStore(dataDir);
  try {
    await store.load();
    const result = await store.importLocal("project:copy", [
      mapping({ scopeId: "project:source", versionId: "ver-foreign", evidenceVersionId: "ver-foreign-ev" }),
      mapping({ scopeId: "project:source" }),
    ], {
      versionIds: new Set(["ver-local", "ver-evidence"]),
      hashes: new Map([["ver-evidence", "hash-evidence"]]),
    });
    assert.equal(result.imported, 1);
    assert.equal(result.omitted.length, 1);
    assert.equal(store.find("project:copy", "sequence", "mmseqs-1").length, 1);
    assert.equal(store.find("project:source", "sequence", "mmseqs-1").length, 0);
  } finally {
    await rm(dataDir, { force: true, recursive: true });
  }
});

test("deleting one source leaves the other source mapping", async () => {
  const dataDir = temporaryDataDir("history-mapping-source");
  const store = new PersistentHistoryMappingStore(dataDir);
  try {
    await store.load();
    assert.equal((await store.commit(mapping({ sourceId: "source-a" }))).accepted, true);
    assert.equal((await store.commit(mapping({ sourceId: "source-b", caseId: "case-2" }))).accepted, true);
    assert.equal(await store.removeSource("project:p1", "source-a"), 1);
    const remaining = store.find("project:p1", "sequence", "mmseqs-1");
    assert.equal(remaining.length, 1);
    assert.equal(remaining[0]?.sourceId, "source-b");
  } finally {
    await rm(dataDir, { force: true, recursive: true });
  }
});

test("a late commit cannot revive a retired generation", async () => {
  const dataDir = temporaryDataDir("history-mapping-late");
  const store = new PersistentHistoryMappingStore(dataDir);
  try {
    await store.load();
    assert.equal((await store.commit(mapping())).accepted, true);
    const next = await store.retireScope("project:p1");
    assert.equal(next, 2);
    assert.equal(store.find("project:p1", "sequence", "mmseqs-1").length, 0);
    const late = await store.commit(mapping({ generation: 1 }));
    assert.equal(late.accepted, false);
    assert.equal(store.find("project:p1", "sequence", "mmseqs-1").length, 0);
    const current = await store.commit(mapping({ generation: 2, externalId: "mmseqs-2" }));
    assert.equal(current.accepted, true);
    assert.equal(store.find("project:p1", "sequence", "mmseqs-2").length, 1);
  } finally {
    await rm(dataDir, { force: true, recursive: true });
  }
});

test("project and snapshot scopes stay partitioned after reload", async () => {
  const dataDir = temporaryDataDir("history-mapping-scope");
  const store = new PersistentHistoryMappingStore(dataDir);
  try {
    await store.load();
    assert.equal((await store.commit(mapping({ scopeId: "project:p1" }))).accepted, true);
    assert.equal((await store.commit(mapping({
      scopeId: "snapshot:op1",
      channel: "structure",
      externalId: "foldseek-1",
    }))).accepted, true);
    const reopened = new PersistentHistoryMappingStore(dataDir);
    await reopened.load();
    assert.equal(reopened.find("project:p1", "sequence", "mmseqs-1").length, 1);
    assert.equal(reopened.find("project:p1", "structure", "foldseek-1").length, 0);
    assert.equal(reopened.find("snapshot:op1", "structure", "foldseek-1").length, 1);
    assert.equal(reopened.find("snapshot:op1", "sequence", "mmseqs-1").length, 0);
  } finally {
    await rm(dataDir, { force: true, recursive: true });
  }
});

test("deleting one source leaves the other channel mapping", async () => {
  const dataDir = temporaryDataDir("history-mapping-channel");
  const store = new PersistentHistoryMappingStore(dataDir);
  try {
    await store.load();
    assert.equal((await store.commit(mapping({ sourceId: "source-a" }))).accepted, true);
    assert.equal((await store.commit(mapping({
      channel: "structure",
      externalId: "foldseek-1",
      sourceId: "source-b",
    }))).accepted, true);
    assert.equal(await store.removeSource("project:p1", "source-a"), 1);
    assert.equal(store.find("project:p1", "sequence", "mmseqs-1").length, 0);
    assert.equal(store.find("project:p1", "structure", "foldseek-1").length, 1);
  } finally {
    await rm(dataDir, { force: true, recursive: true });
  }
});

test("a damaged mapping file is not replaced by an empty table", async () => {
  const dataDir = temporaryDataDir("history-mapping-damaged");
  const mappingFile = resolve(dataDir, "research-history", "mappings.json");
  try {
    await mkdir(resolve(dataDir, "research-history"), { recursive: true });
    await writeFile(mappingFile, "{", "utf8");
    const store = new PersistentHistoryMappingStore(dataDir);
    await assert.rejects(() => store.load(), /damaged|JSON|Unexpected/);
    await assert.rejects(() => store.commit(mapping()));
    assert.equal(await readFile(mappingFile, "utf8"), "{");
  } finally {
    await rm(dataDir, { force: true, recursive: true });
  }
});

test("a failed persist keeps the last readable mapping", async () => {
  const dataDir = temporaryDataDir("history-mapping-persist");
  const mappingFile = resolve(dataDir, "research-history", "mappings.json");
  const store = new PersistentHistoryMappingStore(dataDir);
  try {
    await store.load();
    assert.equal((await store.commit(mapping())).accepted, true);
    const saved = await readFile(mappingFile, "utf8");
    await rm(mappingFile, { force: true });
    await mkdir(mappingFile);
    await assert.rejects(() => store.commit(mapping({ sourceId: "source-b", caseId: "case-2" })));
    assert.equal(store.find("project:p1", "sequence", "mmseqs-1").length, 1);
    assert.equal(store.find("project:p1", "sequence", "mmseqs-1")[0]?.sourceId, "source-a");
    await rm(mappingFile, { force: true, recursive: true });
    await writeFile(mappingFile, saved, "utf8");
    const reopened = new PersistentHistoryMappingStore(dataDir);
    await reopened.load();
    assert.equal(reopened.find("project:p1", "sequence", "mmseqs-1").length, 1);
    assert.equal(reopened.find("project:p1", "sequence", "mmseqs-1")[0]?.sourceId, "source-a");
  } finally {
    await rm(dataDir, { force: true, recursive: true });
  }
});

test("retire before the first mapping blocks a delayed commit after restart", async () => {
  const dataDir = temporaryDataDir("history-mapping-retire-empty");
  const store = new PersistentHistoryMappingStore(dataDir);
  try {
    await store.load();
    const pending = mapping({ generation: store.generation("project:p1") });
    await store.retireScope("project:p1");
    const reopened = new PersistentHistoryMappingStore(dataDir);
    await reopened.load();
    assert.equal((await reopened.commit(pending)).accepted, false);
    assert.equal(reopened.snapshot("project:p1").length, 0);
  } finally {
    await rm(dataDir, { force: true, recursive: true });
  }
});

test("a removed source cannot be revived by a late commit, but a new save can", async () => {
  const dataDir = temporaryDataDir("history-mapping-source-epoch");
  const store = new PersistentHistoryMappingStore(dataDir);
  try {
    await store.load();
    assert.equal((await store.commit(mapping({ sourceId: "source-a" }))).accepted, true);
    assert.equal((await store.commit(mapping({ sourceId: "source-b", caseId: "case-2" }))).accepted, true);
    const delayed = mapping({ sourceId: "source-a" });
    assert.equal(await store.removeSource("project:p1", "source-a"), 1);
    const reopened = new PersistentHistoryMappingStore(dataDir);
    await reopened.load();
    assert.equal((await reopened.commit(delayed)).accepted, false);
    assert.deepEqual(reopened.snapshot("project:p1").map((row) => row.sourceId), ["source-b"]);
    const renewed = await reopened.commit(mapping({
      sourceId: "source-a",
      sourceEpoch: reopened.sourceEpoch("project:p1", "source-a"),
    }));
    assert.equal(renewed.accepted, true);
    assert.deepEqual(reopened.snapshot("project:p1").map((row) => row.sourceId).sort(), ["source-a", "source-b"]);
  } finally {
    await rm(dataDir, { force: true, recursive: true });
  }
});

test("a damaged reload keeps the last snapshot and refuses later writes", async () => {
  const dataDir = temporaryDataDir("history-mapping-reload-damaged");
  const mappingFile = resolve(dataDir, "research-history", "mappings.json");
  const store = new PersistentHistoryMappingStore(dataDir);
  try {
    await store.load();
    assert.equal((await store.commit(mapping())).accepted, true);
    await writeFile(mappingFile, "{", "utf8");
    await assert.rejects(() => store.load());
    await assert.rejects(() => store.commit(mapping({ sourceId: "source-b", scopeId: "project:b" })));
    assert.equal(await readFile(mappingFile, "utf8"), "{");
    assert.equal(store.find("project:p1", "sequence", "mmseqs-1").length, 1);
  } finally {
    await rm(dataDir, { force: true, recursive: true });
  }
});

test("snapshot copies cannot mutate a later durable commit", async () => {
  const dataDir = temporaryDataDir("history-mapping-snapshot-copy");
  const store = new PersistentHistoryMappingStore(dataDir);
  try {
    await store.load();
    assert.equal((await store.commit(mapping())).accepted, true);
    const row = store.snapshot("project:p1")[0]!;
    row.caseId = "changed";
    assert.equal((await store.commit(mapping({ sourceId: "source-b", scopeId: "project:b" }))).accepted, true);
    const reopened = new PersistentHistoryMappingStore(dataDir);
    await reopened.load();
    assert.equal(reopened.snapshot("project:p1")[0]?.caseId, "case-1");
  } finally {
    await rm(dataDir, { force: true, recursive: true });
  }
});

test("a reload during source removal cannot reinstate deleted rows", async () => {
  const dataDir = temporaryDataDir("history-mapping-reload-during-remove");
  const mappingFile = resolve(dataDir, "research-history", "mappings.json");
  const store = new PersistentHistoryMappingStore(dataDir);
  const rename = fs.rename;
  try {
    await store.load();
    assert.equal((await store.commit(mapping())).accepted, true);
    let release!: () => void;
    let ready!: () => void;
    const wait = new Promise<void>((resolveWait) => { release = resolveWait; });
    const reached = new Promise<void>((resolveReady) => { ready = resolveReady; });
    fs.rename = (async (from, to) => {
      if (to === mappingFile) {
        ready();
        await wait;
      }
      return rename(from, to);
    }) as typeof fs.rename;
    syncBuiltinESMExports();
    const removal = store.removeSource("project:p1", "source-a");
    await Promise.race([reached, removal.then(() => { throw new Error("rename not intercepted"); })]);
    const reading = store.load();
    await Promise.race([reading, new Promise((resolveWait) => setTimeout(resolveWait, 120))]);
    release();
    fs.rename = rename;
    syncBuiltinESMExports();
    await Promise.all([removal, reading]);
    assert.equal(store.snapshot("project:p1").length, 0);
    const disk = new PersistentHistoryMappingStore(dataDir);
    await disk.load();
    assert.equal(disk.snapshot("project:p1").length, 0);
    assert.equal((await store.commit(mapping({ sourceId: "source-b", scopeId: "project:b" }))).accepted, true);
    const after = new PersistentHistoryMappingStore(dataDir);
    await after.load();
    assert.equal(after.snapshot("project:p1").length, 0);
  } finally {
    fs.rename = rename;
    syncBuiltinESMExports();
    await rm(dataDir, { force: true, recursive: true });
  }
});

test("import does not restamp a late generation onto the current index", async () => {
  const dataDir = temporaryDataDir("history-mapping-import-late");
  const store = new PersistentHistoryMappingStore(dataDir);
  try {
    await store.load();
    await store.retireScope("project:p1");
    const imported = await store.importLocal("project:p1", [mapping({ generation: 1 })], {
      versionIds: new Set(["ver-local", "ver-evidence"]),
      hashes: new Map([["ver-evidence", "hash-evidence"]]),
    });
    assert.equal(imported.imported, 0);
    assert.equal(store.snapshot("project:p1").length, 0);
    const current = await store.importLocal("project:p1", [mapping({ generation: store.generation("project:p1") })], {
      versionIds: new Set(["ver-local", "ver-evidence"]),
      hashes: new Map([["ver-evidence", "hash-evidence"]]),
    });
    assert.equal(current.imported, 1);
  } finally {
    await rm(dataDir, { force: true, recursive: true });
  }
});

test("a source deleted during an earlier import batch cannot be written back", async () => {
  const dataDir = temporaryDataDir("history-mapping-batch-delete");
  const store = new PersistentHistoryMappingStore(dataDir);
  const path = resolve(dataDir, "research-history", "mappings.json");
  const rename = fs.rename;
  try {
    await store.load();
    assert.equal((await store.commit(mapping({ sourceId: "source-b", caseId: "case-b" }))).accepted, true);
    let release: (() => void) | undefined;
    let ready: (() => void) | undefined;
    const wait = new Promise<void>((resolveWait) => { release = resolveWait; });
    const reached = new Promise<void>((resolveReady) => { ready = resolveReady; });
    fs.rename = (async (from, to) => {
      if (to === path) {
        ready?.();
        await wait;
      }
      return rename(from, to);
    }) as typeof fs.rename;
    syncBuiltinESMExports();
    const local = {
      versionIds: new Set(["ver-local", "ver-evidence"]),
      hashes: new Map([["ver-evidence", "hash-evidence"]]),
    };
    const unversioned = (sourceId: string, caseId: string): HistoryMapping => {
      const row = mapping({ sourceId, caseId });
      delete (row as { generation?: number }).generation;
      return row;
    };
    const batch = store.importLocal("project:p1", [
      unversioned("source-x", "case-x"),
      unversioned("source-y", "case-y"),
      unversioned("source-b", "case-b"),
    ], local);
    await Promise.race([reached, batch.then(() => { throw new Error("rename not intercepted"); })]);
    const removal = store.removeSource("project:p1", "source-b");
    release?.();
    fs.rename = rename;
    syncBuiltinESMExports();
    await Promise.all([batch, removal]);
    const reopened = new PersistentHistoryMappingStore(dataDir);
    await reopened.load();
    assert.deepEqual(reopened.snapshot("project:p1").map((row) => row.sourceId).sort(), ["source-x", "source-y"]);
    const renewed = await reopened.importLocal("project:p1", [
      unversioned("source-b", "case-b"),
    ], local);
    assert.equal(renewed.imported, 1);
  } finally {
    fs.rename = rename;
    syncBuiltinESMExports();
    await rm(dataDir, { force: true, recursive: true });
  }
});
