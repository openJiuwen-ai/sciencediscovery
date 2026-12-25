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
 * Native adapters map MMseqs2/Foldseek target ids back to SD mappings.
 * The runner is injected so this file does not need the host binaries.
 */

import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve } from "node:path";

import { CasStore } from "@sciencediscovery/cas";
import { createTest } from "../../../test/support/tagged/compat.mjs";
import { saveResearchCase } from "./research-cases.js";
import {
  createNativeHistoryAdapters,
  extractSequence,
  nativeHistoryVerified,
  parseFoldseek,
  runNativeProcess,
  type NativeHistoryRunner,
} from "./research-history-native.js";
import { HistoryMappingStore, queryResearchHistory } from "./research-history-query.js";
import { SessionStore } from "./store.js";

const { test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64"] });

test("extractSequence reads FASTA and bare amino-acid text", () => {
  assert.equal(extractSequence(">n\nACDE\n"), "ACDE");
  assert.equal(extractSequence("acde"), "ACDE");
  assert.equal(extractSequence("not a sequence!"), undefined);
});

test("parseFoldseek reads alntmscore and maps a pdb target id", () => {
  const hits = parseFoldseek("foldseek-1\t1.000\t1.008E+00\t3.328E-26\t1121\nfoldseek-2.pdb\t0.900\t0.810\t1e-10\t800\n", new Set(["foldseek-1", "foldseek-2"]));
  assert.equal(hits[0]?.id, "foldseek-1");
  assert.equal(hits[0]?.score, 1.008);
  assert.equal(hits[1]?.id, "foldseek-2");
  assert.equal(hits[1]?.score, 0.81);
});

test("native sequence adapter returns a verified mapping hit", async () => {
  const root = await mkdtemp(resolve(tmpdir(), "history-native-"));
  const store = new SessionStore(root); store.setAvailableSkillIds([]); await store.load();
  const cas = new CasStore(root);
  try {
    const project = await store.createProject("native");
    const session = await store.createSession(project.id, "s", {}, {}, { allowUnconfiguredModel: true });
    const queryRef = await cas.put(">query\nACDEFGHIK\n");
    const targetRef = await cas.put(">target\nACDEFGHIL\n");
    const queryVersion = await store.createArtifactVersion({
      sessionId: session.id, kind: "dataset", mediaType: "text/plain", logicalName: "query.fa", content: queryRef,
    });
    const targetVersion = await store.createArtifactVersion({
      sessionId: session.id, kind: "dataset", mediaType: "text/plain", logicalName: "target.fa", content: targetRef,
    });
    const saved = await saveResearchCase(store, cas, session.id, {
      goal: "align", action: "search", outcome: "hit", conditions: "batch A",
      limitations: "one sequence", evidenceVersionIds: [targetVersion.version.id],
    });
    const mappings = new HistoryMappingStore();
    mappings.put({
      scopeId: `project:${project.id}`,
      channel: "sequence",
      generation: 1,
      externalId: "mmseqs-1",
      versionId: targetVersion.version.id,
      sourceId: "src-1",
      caseId: saved.version.content.hash,
      evidenceVersionId: targetVersion.version.id,
      sha256: targetRef.hash,
    });
    const runner: NativeHistoryRunner = {
      async sequence(query, targets) {
        assert.equal(query, "ACDEFGHIK");
        assert.equal(targets["mmseqs-1"], "ACDEFGHIL");
        return [{ id: "mmseqs-1", score: 42 }];
      },
      async structure() { return []; },
    };
    const adapters = createNativeHistoryAdapters({ store, cas, mappings, runner });
    const history = await queryResearchHistory(store, cas, session.id, {
      object: { versionId: queryVersion.version.id }, channels: ["sequence"],
    }, { adapters, mappings, generation: 1 });
    assert.equal(history.channels[0]?.status, "hits");
    assert.equal(history.hits[0]?.caseId, saved.version.content.hash);
    assert.equal(history.hits[0]?.channels[0]?.externalId, "mmseqs-1");
    assert.equal(history.hits[0]?.channels[0]?.basis.value, 42);
  } finally {
    store.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("native structure adapter returns a verified mapping hit", async () => {
  const root = await mkdtemp(resolve(tmpdir(), "history-native-structure-"));
  const store = new SessionStore(root); store.setAvailableSkillIds([]); await store.load();
  const cas = new CasStore(root);
  try {
    const project = await store.createProject("native-structure");
    const session = await store.createSession(project.id, "s", {}, {}, { allowUnconfiguredModel: true });
    const pdb = "ATOM      1  CA  ALA A   1      10.000  12.000  10.000  1.00 20.00           C\nEND\n";
    const queryRef = await cas.put(pdb);
    const targetRef = await cas.put(pdb);
    const queryVersion = await store.createArtifactVersion({
      sessionId: session.id, kind: "dataset", mediaType: "chemical/x-pdb", logicalName: "query.pdb", content: queryRef,
    });
    const targetVersion = await store.createArtifactVersion({
      sessionId: session.id, kind: "dataset", mediaType: "chemical/x-pdb", logicalName: "target.pdb", content: targetRef,
    });
    const saved = await saveResearchCase(store, cas, session.id, {
      goal: "align", action: "search", outcome: "hit", conditions: "batch A",
      limitations: "one structure", evidenceVersionIds: [targetVersion.version.id],
    });
    const mappings = new HistoryMappingStore();
    mappings.put({
      scopeId: `project:${project.id}`,
      channel: "structure",
      generation: 1,
      externalId: "foldseek-1",
      versionId: targetVersion.version.id,
      sourceId: "src-1",
      caseId: saved.version.content.hash,
      evidenceVersionId: targetVersion.version.id,
      sha256: targetRef.hash,
    });
    const runner: NativeHistoryRunner = {
      async sequence() { return []; },
      async structure(query, targets) {
        assert.match(query, /^ATOM /u);
        assert.match(targets["foldseek-1"] ?? "", /^ATOM /u);
        return [{ id: "foldseek-1", score: 1.008 }];
      },
    };
    const adapters = createNativeHistoryAdapters({ store, cas, mappings, runner });
    const history = await queryResearchHistory(store, cas, session.id, {
      object: { versionId: queryVersion.version.id }, channels: ["structure"],
    }, { adapters, mappings, generation: 1 });
    assert.equal(history.channels[0]?.status, "hits");
    assert.equal(history.hits[0]?.caseId, saved.version.content.hash);
    assert.equal(history.hits[0]?.channels[0]?.externalId, "foldseek-1");
    assert.equal(history.hits[0]?.channels[0]?.basis.metric, "alntmscore");
    assert.equal(history.hits[0]?.channels[0]?.basis.value, 1.008);
  } finally {
    store.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("native adapter registration alone does not mark nativeVerified", async () => {
  const root = await mkdtemp(resolve(tmpdir(), "history-native-ready-"));
  const store = new SessionStore(root); store.setAvailableSkillIds([]); await store.load();
  const cas = new CasStore(root);
  try {
    const adapters = createNativeHistoryAdapters({
      store,
      cas,
      mappings: new HistoryMappingStore(),
      runner: { async sequence() { return []; }, async structure() { return []; } },
    });
    assert.equal(adapters.sequence?.native, true);
    assert.equal(adapters.structure?.native, true);
    assert.equal(nativeHistoryVerified(adapters), false);
    adapters.sequence!.nativeReady = true;
    adapters.structure!.nativeReady = true;
    assert.equal(nativeHistoryVerified(adapters), false);
    adapters.sequence!.nativeSearched = true;
    assert.equal(nativeHistoryVerified(adapters), false);
    adapters.structure!.nativeSearched = true;
    assert.equal(nativeHistoryVerified(adapters), true);
  } finally {
    store.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("child stdin close does not crash the parent process", async () => {
  const outcome = await runNativeProcess(
    process.execPath,
    ["-e", "process.exit(1)"],
    5_000,
    "x".repeat(1024 * 1024),
  ).then((result) => result.code, () => 1);
  assert.equal(outcome === 0, false);
});
