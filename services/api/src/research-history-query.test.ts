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
 * P03: history lookup by object version, not by text.
 *
 * Mock adapters prove the contract. They do not prove that MMseqs2 or Foldseek
 * are wired. Text recall and its augmenter stay on their own path.
 */

import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve } from "node:path";

import { CasStore } from "@sciencediscovery/cas";
import { createTest } from "../../../test/support/tagged/compat.mjs";
import { recallCases, saveResearchCase, type CaseRecallAugmenter } from "./research-cases.js";
import {
  HistoryMappingStore,
  parseHistoryQuery,
  queryResearchHistory,
  type HistoryChannelAdapter,
} from "./research-history-query.js";
import { SessionStore, SessionStoreHttpError } from "./store.js";

const { test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64"] });

async function fixture() {
  const root = await mkdtemp(resolve(tmpdir(), "history-query-"));
  const store = new SessionStore(root); store.setAvailableSkillIds([]); await store.load();
  const cas = new CasStore(root);
  const project = await store.createProject("history");
  return { root, store, cas, project };
}

let published = 0;
async function publish(context: Awaited<ReturnType<typeof fixture>>, sessionId: string, content: string) {
  const ref = await context.cas.put(content);
  const version = await context.store.createArtifactVersion({
    sessionId, kind: "dataset", mediaType: "text/plain", logicalName: `seq-${published++}.fa`, content: ref,
  });
  return { versionId: version.version.id, artifactId: version.artifact.id, sha256: ref.hash };
}

test("a history query needs an object version and rejects paths or a client scope", () => {
  assert.throws(() => parseHistoryQuery({ query: "kinase" }), SessionStoreHttpError);
  assert.throws(() => parseHistoryQuery({
    object: { versionId: "ver-1" }, channels: ["sequence"], path: "/tmp/query.fa",
  }), SessionStoreHttpError);
  assert.throws(() => parseHistoryQuery({
    object: { versionId: "/data/query.fa" }, channels: ["sequence"],
  }), SessionStoreHttpError);
  assert.throws(() => parseHistoryQuery({
    object: { versionId: "ver-1" }, channels: ["sequence"], scopeId: "project:other",
  }), SessionStoreHttpError);
  const parsed = parseHistoryQuery({ object: { versionId: "ver-1", locator: "chainA" }, channels: ["sequence"] });
  assert.equal(parsed.object.versionId, "ver-1");
  assert.deepEqual(parsed.channels, ["sequence"]);
});

test("history lookup works without text and keeps the text augmenter on recall", async () => {
  const context = await fixture();
  try {
    const { store, cas, project } = context;
    const session = await store.createSession(project.id, "s", {}, {}, { allowUnconfiguredModel: true });
    const evidence = await publish(context, session.id, ">seq\nACDE");
    const saved = await saveResearchCase(store, cas, session.id, {
      goal: "align kinase", action: "search", outcome: "hit", conditions: "batch A",
      limitations: "one sequence", evidenceVersionIds: [evidence.versionId],
    });

    const mappings = new HistoryMappingStore();
    mappings.put({
      scopeId: `project:${project.id}`,
      channel: "sequence",
      generation: 1,
      externalId: "mmseqs-1",
      versionId: evidence.versionId,
      sourceId: "src-1",
      caseId: saved.version.content.hash,
      evidenceVersionId: evidence.versionId,
      sha256: evidence.sha256,
    });
    const sequence: HistoryChannelAdapter = {
      async search() {
        return [{
          channel: "sequence", externalId: "mmseqs-1", objectId: evidence.versionId, generation: 1,
          basis: { metric: "bits", value: 42, unit: "bit" },
        }];
      },
    };

    const history = await queryResearchHistory(store, cas, session.id, {
      object: { versionId: evidence.versionId }, channels: ["sequence", "structure"],
    }, { adapters: { sequence }, mappings, generation: 1 });
    assert.equal(history.channels.find((item) => item.channel === "sequence")?.status, "hits");
    assert.equal(history.channels.find((item) => item.channel === "structure")?.status, "closed");
    assert.equal(history.hits.length, 1);
    assert.equal(history.hits[0]?.caseId, saved.version.content.hash);
    assert.equal(history.hits[0]?.channels[0]?.basis.metric, "bits");

    let augmentCalls = 0;
    const augment: CaseRecallAugmenter = {
      async search(query) {
        augmentCalls += 1;
        assert.equal(query.text, "kinase");
        return [];
      },
    };
    const recalled = await recallCases(store, cas, session.id, { query: "kinase" }, undefined, augment);
    assert.equal(augmentCalls, 1);
    assert.ok(recalled.hits.length >= 1);
  } finally {
    await rm(context.root, { force: true, recursive: true });
  }
});

test("unmapped, stale-generation and unverifiable hits are rejected", async () => {
  const context = await fixture();
  try {
    const { store, cas, project } = context;
    const session = await store.createSession(project.id, "s", {}, {}, { allowUnconfiguredModel: true });
    const evidence = await publish(context, session.id, ">seq\nACDE");
    const saved = await saveResearchCase(store, cas, session.id, {
      goal: "align kinase", action: "search", outcome: "hit", conditions: "batch A",
      limitations: "one sequence", evidenceVersionIds: [evidence.versionId],
    });
    const mappings = new HistoryMappingStore();
    mappings.put({
      scopeId: `project:${project.id}`,
      channel: "sequence",
      generation: 1,
      externalId: "mmseqs-ok",
      versionId: evidence.versionId,
      sourceId: "src-1",
      caseId: saved.version.content.hash,
      evidenceVersionId: evidence.versionId,
      sha256: evidence.sha256,
    });
    mappings.put({
      scopeId: `project:${project.id}`,
      channel: "sequence",
      generation: 1,
      externalId: "mmseqs-bad-hash",
      versionId: evidence.versionId,
      sourceId: "src-2",
      caseId: saved.version.content.hash,
      evidenceVersionId: evidence.versionId,
      sha256: "0".repeat(64),
    });

    const sequence: HistoryChannelAdapter = {
      async search() {
        return [
          { channel: "sequence", externalId: "missing", objectId: "x", generation: 1,
            basis: { metric: "bits", value: 1, unit: "bit" } },
          { channel: "sequence", externalId: "mmseqs-ok", objectId: evidence.versionId, generation: 0,
            basis: { metric: "bits", value: 9, unit: "bit" } },
          { channel: "sequence", externalId: "mmseqs-bad-hash", objectId: evidence.versionId, generation: 1,
            basis: { metric: "bits", value: 8, unit: "bit" } },
          { channel: "sequence", externalId: "mmseqs-ok", objectId: evidence.versionId, generation: 1,
            basis: { metric: "bits", value: 42, unit: "bit" } },
        ];
      },
    };

    const history = await queryResearchHistory(store, cas, session.id, {
      object: { versionId: evidence.versionId }, channels: ["sequence"], limit: 10,
    }, { adapters: { sequence }, mappings, generation: 1 });
    assert.equal(history.hits.length, 1);
    assert.equal(history.channels[0]?.rejected, 3);
    assert.equal(history.channels[0]?.status, "hits");
  } finally {
    await rm(context.root, { force: true, recursive: true });
  }
});

test("one channel failure does not hide the other channel", async () => {
  const context = await fixture();
  try {
    const { store, cas, project } = context;
    const session = await store.createSession(project.id, "s", {}, {}, { allowUnconfiguredModel: true });
    const evidence = await publish(context, session.id, ">seq\nACDE");
    const saved = await saveResearchCase(store, cas, session.id, {
      goal: "fold", action: "search", outcome: "hit", conditions: "batch A",
      limitations: "one structure", evidenceVersionIds: [evidence.versionId],
    });
    const mappings = new HistoryMappingStore();
    mappings.put({
      scopeId: `project:${project.id}`,
      channel: "structure",
      generation: 1,
      externalId: "foldseek-1",
      versionId: evidence.versionId,
      locator: "chainA",
      sourceId: "src-s",
      caseId: saved.version.content.hash,
      evidenceVersionId: evidence.versionId,
      sha256: evidence.sha256,
    });
    const sequence: HistoryChannelAdapter = {
      async search() { throw new Error("mmseqs offline"); },
    };
    const structure: HistoryChannelAdapter = {
      async search() {
        return [{
          channel: "structure", externalId: "foldseek-1", objectId: evidence.versionId,
          subObjectId: "chainA", generation: 1,
          basis: { metric: "tm", value: 0.8, unit: "tm-score" },
        }];
      },
    };

    const history = await queryResearchHistory(store, cas, session.id, {
      object: { versionId: evidence.versionId, locator: "chainA" }, channels: ["sequence", "structure"],
    }, { adapters: { sequence, structure }, mappings, generation: 1 });
    assert.equal(history.channels.find((item) => item.channel === "sequence")?.status, "unavailable");
    assert.equal(history.channels.find((item) => item.channel === "structure")?.status, "hits");
    assert.equal(history.hits[0]?.channels[0]?.subObjectId, "chainA");
  } finally {
    await rm(context.root, { force: true, recursive: true });
  }
});

test("querying A can return a consistently mapped historical B", async () => {
  const context = await fixture();
  try {
    const { store, cas, project } = context;
    const session = await store.createSession(project.id, "s", {}, {}, { allowUnconfiguredModel: true });
    const queryObject = await publish(context, session.id, ">seq\nACDE");
    const historical = await publish(context, session.id, ">seq\nFGHI");
    const saved = await saveResearchCase(store, cas, session.id, {
      goal: "align kinase", action: "search", outcome: "hit", conditions: "batch B",
      limitations: "one sequence", evidenceVersionIds: [historical.versionId],
    });
    const mappings = new HistoryMappingStore();
    mappings.put({
      scopeId: `project:${project.id}`,
      channel: "sequence",
      generation: 1,
      externalId: "mmseqs-b",
      versionId: historical.versionId,
      sourceId: "src-b",
      caseId: saved.version.content.hash,
      evidenceVersionId: historical.versionId,
      sha256: historical.sha256,
    });
    const sequence: HistoryChannelAdapter = {
      async search() {
        return [{
          channel: "sequence", externalId: "mmseqs-b", objectId: historical.versionId, generation: 1,
          basis: { metric: "bits", value: 30, unit: "bit" },
        }];
      },
    };
    const history = await queryResearchHistory(store, cas, session.id, {
      object: { versionId: queryObject.versionId }, channels: ["sequence"],
    }, { adapters: { sequence }, mappings, generation: 1 });
    assert.equal(history.hits.length, 1);
    assert.equal(history.hits[0]?.caseId, saved.version.content.hash);
    assert.equal(history.hits[0]?.citations[0]?.versionId, historical.versionId);
  } finally {
    await rm(context.root, { force: true, recursive: true });
  }
});

test("a mapping that pairs one object's evidence with another case is rejected", async () => {
  const context = await fixture();
  try {
    const { store, cas, project } = context;
    const session = await store.createSession(project.id, "s", {}, {}, { allowUnconfiguredModel: true });
    const evidence = await publish(context, session.id, ">seq\nACDE");
    const other = await publish(context, session.id, ">seq\nFGHI");
    const otherCase = await saveResearchCase(store, cas, session.id, {
      goal: "other", action: "search", outcome: "hit", conditions: "batch B",
      limitations: "one sequence", evidenceVersionIds: [other.versionId],
    });
    const mappings = new HistoryMappingStore();
    mappings.put({
      scopeId: `project:${project.id}`,
      channel: "sequence",
      generation: 1,
      externalId: "mmseqs-mismatch",
      versionId: evidence.versionId,
      sourceId: "src-mismatch",
      caseId: otherCase.version.content.hash,
      evidenceVersionId: evidence.versionId,
      sha256: evidence.sha256,
    });
    const sequence: HistoryChannelAdapter = {
      async search() {
        return [{
          channel: "sequence", externalId: "mmseqs-mismatch", objectId: evidence.versionId, generation: 1,
          basis: { metric: "bits", value: 12, unit: "bit" },
        }];
      },
    };
    const history = await queryResearchHistory(store, cas, session.id, {
      object: { versionId: evidence.versionId }, channels: ["sequence"],
    }, { adapters: { sequence }, mappings, generation: 1 });
    assert.equal(history.hits.length, 0);
    assert.equal(history.channels[0]?.status, "empty");
  } finally {
    await rm(context.root, { force: true, recursive: true });
  }
});

test("a mapping locator that disagrees with the hit sub-object is rejected", async () => {
  const context = await fixture();
  try {
    const { store, cas, project } = context;
    const session = await store.createSession(project.id, "s", {}, {}, { allowUnconfiguredModel: true });
    const evidence = await publish(context, session.id, ">seq\nACDE");
    const saved = await saveResearchCase(store, cas, session.id, {
      goal: "fold", action: "search", outcome: "hit", conditions: "batch A",
      limitations: "one structure", evidenceVersionIds: [evidence.versionId],
    });
    const mappings = new HistoryMappingStore();
    mappings.put({
      scopeId: `project:${project.id}`,
      channel: "structure",
      generation: 1,
      externalId: "foldseek-part",
      versionId: evidence.versionId,
      locator: "part1",
      sourceId: "src-part",
      caseId: saved.version.content.hash,
      evidenceVersionId: evidence.versionId,
      sha256: evidence.sha256,
    });
    const structure: HistoryChannelAdapter = {
      async search() {
        return [{
          channel: "structure", externalId: "foldseek-part", objectId: evidence.versionId,
          subObjectId: "part2", generation: 1,
          basis: { metric: "tm", value: 0.7, unit: "tm-score" },
        }];
      },
    };
    const history = await queryResearchHistory(store, cas, session.id, {
      object: { versionId: evidence.versionId }, channels: ["structure"],
    }, { adapters: { structure }, mappings, generation: 1 });
    assert.equal(history.hits.length, 0);
    assert.equal(history.channels[0]?.status, "empty");
  } finally {
    await rm(context.root, { force: true, recursive: true });
  }
});

test("one source can keep two matching sub-object locators", async () => {
  const context = await fixture();
  try {
    const { store, cas, project } = context;
    const session = await store.createSession(project.id, "s", {}, {}, { allowUnconfiguredModel: true });
    const evidence = await publish(context, session.id, ">seq\nACDE");
    const saved = await saveResearchCase(store, cas, session.id, {
      goal: "fold", action: "search", outcome: "hit", conditions: "batch A",
      limitations: "two parts", evidenceVersionIds: [evidence.versionId],
    });
    const mappings = new HistoryMappingStore();
    for (const locator of ["p1", "p2"]) {
      mappings.put({
        scopeId: `project:${project.id}`,
        channel: "structure",
        generation: 1,
        externalId: "foldseek-parts",
        versionId: evidence.versionId,
        locator,
        sourceId: "src-parts",
        caseId: saved.version.content.hash,
        evidenceVersionId: evidence.versionId,
        sha256: evidence.sha256,
      });
    }
    const structure: HistoryChannelAdapter = {
      async search() {
        return ["p1", "p2"].map((subObjectId) => ({
          channel: "structure" as const, externalId: "foldseek-parts", objectId: evidence.versionId,
          subObjectId, generation: 1, basis: { metric: "tm", value: 0.8, unit: "tm-score" },
        }));
      },
    };
    const history = await queryResearchHistory(store, cas, session.id, {
      object: { versionId: evidence.versionId }, channels: ["structure"], limit: 1,
    }, { adapters: { structure }, mappings, generation: 1 });
    assert.equal(history.hits.length, 1);
    assert.deepEqual(history.hits[0]?.channels.map((item) => item.subObjectId), ["p1", "p2"]);
  } finally {
    await rm(context.root, { force: true, recursive: true });
  }
});

test("evidence deleted while a later case is verified is omitted from the response", async () => {
  const context = await fixture();
  try {
    const { store, cas, project } = context;
    const session = await store.createSession(project.id, "s", {}, {}, { allowUnconfiguredModel: true });
    const queryObject = await publish(context, session.id, ">seq\nQUERY");
    const hitObject = await publish(context, session.id, ">seq\nHIT");
    const evidence = await publish(context, session.id, ">seq\nEVIDENCE");
    const first = await saveResearchCase(store, cas, session.id, {
      goal: "first", action: "search", outcome: "hit", conditions: "batch A",
      limitations: "paired evidence", evidenceVersionIds: [hitObject.versionId, evidence.versionId],
    });
    const second = await saveResearchCase(store, cas, session.id, {
      goal: "second", action: "search", outcome: "hit", conditions: "batch B",
      limitations: "hit only", evidenceVersionIds: [hitObject.versionId],
    });
    const mappings = new HistoryMappingStore();
    mappings.put({
      scopeId: `project:${project.id}`,
      channel: "sequence",
      generation: 1,
      externalId: "mmseqs-first",
      versionId: hitObject.versionId,
      sourceId: "src-first",
      caseId: first.version.content.hash,
      evidenceVersionId: evidence.versionId,
      sha256: evidence.sha256,
    });
    mappings.put({
      scopeId: `project:${project.id}`,
      channel: "sequence",
      generation: 1,
      externalId: "mmseqs-second",
      versionId: hitObject.versionId,
      sourceId: "src-second",
      caseId: second.version.content.hash,
      evidenceVersionId: hitObject.versionId,
      sha256: hitObject.sha256,
    });
    const sequence: HistoryChannelAdapter = {
      async search() {
        return [
          { channel: "sequence", externalId: "mmseqs-first", objectId: hitObject.versionId, generation: 1,
            basis: { metric: "bits", value: 20, unit: "bit" } },
          { channel: "sequence", externalId: "mmseqs-second", objectId: hitObject.versionId, generation: 1,
            basis: { metric: "bits", value: 18, unit: "bit" } },
        ];
      },
    };
    const read = cas.read.bind(cas);
    let removed = false;
    cas.read = async (hash, ...args) => {
      if (hash === second.version.content.hash && !removed) {
        await store.deleteArtifact(project.id, evidence.artifactId);
        removed = true;
      }
      return read(hash, ...args);
    };
    const history = await queryResearchHistory(store, cas, session.id, {
      object: { versionId: queryObject.versionId }, channels: ["sequence"],
    }, { adapters: { sequence }, mappings, generation: 1 });
    assert.equal(removed, true);
    assert.equal(history.hits.length, 1);
    assert.equal(history.hits[0]?.caseId, second.version.content.hash);
  } finally {
    await rm(context.root, { force: true, recursive: true });
  }
});

test("a mapping error after one verified hit leaves the channel and summary empty", async () => {
  const context = await fixture();
  try {
    const { store, cas, project } = context;
    const session = await store.createSession(project.id, "s", {}, {}, { allowUnconfiguredModel: true });
    const evidence = await publish(context, session.id, ">seq\nACDE");
    const saved = await saveResearchCase(store, cas, session.id, {
      goal: "align kinase", action: "search", outcome: "hit", conditions: "batch A",
      limitations: "one sequence", evidenceVersionIds: [evidence.versionId],
    });
    const mappings = new HistoryMappingStore();
    mappings.put({
      scopeId: `project:${project.id}`,
      channel: "sequence",
      generation: 1,
      externalId: "mmseqs-ok",
      versionId: evidence.versionId,
      sourceId: "src-ok",
      caseId: saved.version.content.hash,
      evidenceVersionId: evidence.versionId,
      sha256: evidence.sha256,
    });
    const original = mappings.find.bind(mappings);
    mappings.find = (scopeId, channel, externalId) => {
      if (externalId === "mmseqs-error") throw new Error("injected mapping read error");
      return original(scopeId, channel, externalId);
    };
    const sequence: HistoryChannelAdapter = {
      async search() {
        return [
          { channel: "sequence", externalId: "mmseqs-ok", objectId: evidence.versionId, generation: 1,
            basis: { metric: "bits", value: 20, unit: "bit" } },
          { channel: "sequence", externalId: "mmseqs-error", objectId: evidence.versionId, generation: 1,
            basis: { metric: "bits", value: 1, unit: "bit" } },
        ];
      },
    };
    const history = await queryResearchHistory(store, cas, session.id, {
      object: { versionId: evidence.versionId }, channels: ["sequence"],
    }, { adapters: { sequence }, mappings, generation: 1 });
    assert.equal(history.channels[0]?.status, "unavailable");
    assert.equal(history.channels[0]?.hits.length, 0);
    assert.equal(history.hits.length, 0);
  } finally {
    await rm(context.root, { force: true, recursive: true });
  }
});

test("a case deleted during verification is omitted from the response", async () => {
  const context = await fixture();
  try {
    const { store, cas, project } = context;
    const session = await store.createSession(project.id, "s", {}, {}, { allowUnconfiguredModel: true });
    const evidence = await publish(context, session.id, ">seq\nACDE");
    const saved = await saveResearchCase(store, cas, session.id, {
      goal: "align kinase", action: "search", outcome: "hit", conditions: "batch A",
      limitations: "one sequence", evidenceVersionIds: [evidence.versionId],
    });
    const mappings = new HistoryMappingStore();
    mappings.put({
      scopeId: `project:${project.id}`,
      channel: "sequence",
      generation: 1,
      externalId: "mmseqs-del",
      versionId: evidence.versionId,
      sourceId: "src-del",
      caseId: saved.version.content.hash,
      evidenceVersionId: evidence.versionId,
      sha256: evidence.sha256,
    });
    const sequence: HistoryChannelAdapter = {
      async search() {
        return [{
          channel: "sequence", externalId: "mmseqs-del", objectId: evidence.versionId, generation: 1,
          basis: { metric: "bits", value: 20, unit: "bit" },
        }];
      },
    };
    const read = cas.read.bind(cas);
    let reads = 0;
    cas.read = async (hash, ...args) => {
      const bytes = await read(hash, ...args);
      if (hash === saved.version.content.hash && ++reads === 2) {
        await store.deleteArtifact(project.id, saved.artifact.id);
      }
      return bytes;
    };
    const history = await queryResearchHistory(store, cas, session.id, {
      object: { versionId: evidence.versionId }, channels: ["sequence"],
    }, { adapters: { sequence }, mappings, generation: 1 });
    assert.equal(reads, 2);
    assert.equal(history.hits.length, 0);
  } finally {
    await rm(context.root, { force: true, recursive: true });
  }
});

test("a deleted first case can be replaced by another valid case under the limit", async () => {
  const context = await fixture();
  try {
    const { store, cas, project } = context;
    const session = await store.createSession(project.id, "s", {}, {}, { allowUnconfiguredModel: true });
    const evidence = await publish(context, session.id, ">seq\nACDE");
    const first = await saveResearchCase(store, cas, session.id, {
      goal: "first", action: "search", outcome: "hit", conditions: "batch A",
      limitations: "one sequence", evidenceVersionIds: [evidence.versionId],
    });
    const second = await saveResearchCase(store, cas, session.id, {
      goal: "second", action: "search", outcome: "hit", conditions: "batch B",
      limitations: "one sequence", evidenceVersionIds: [evidence.versionId],
    });
    const mappings = new HistoryMappingStore();
    for (const [sourceId, caseId] of [["src-first", first.version.content.hash], ["src-second", second.version.content.hash]] as const) {
      mappings.put({
        scopeId: `project:${project.id}`,
        channel: "sequence",
        generation: 1,
        externalId: "mmseqs-shared",
        versionId: evidence.versionId,
        sourceId,
        caseId,
        evidenceVersionId: evidence.versionId,
        sha256: evidence.sha256,
      });
    }
    const sequence: HistoryChannelAdapter = {
      async search() {
        return [{
          channel: "sequence", externalId: "mmseqs-shared", objectId: evidence.versionId, generation: 1,
          basis: { metric: "bits", value: 20, unit: "bit" },
        }];
      },
    };
    const read = cas.read.bind(cas);
    let reads = 0;
    cas.read = async (hash, ...args) => {
      const bytes = await read(hash, ...args);
      if (hash === first.version.content.hash && ++reads === 2) {
        await store.deleteArtifact(project.id, first.artifact.id);
      }
      return bytes;
    };
    const history = await queryResearchHistory(store, cas, session.id, {
      object: { versionId: evidence.versionId }, channels: ["sequence"], limit: 1,
    }, { adapters: { sequence }, mappings, generation: 1 });
    assert.equal(reads, 2);
    assert.deepEqual(history.hits.map((item) => item.caseId), [second.version.content.hash]);
  } finally {
    await rm(context.root, { force: true, recursive: true });
  }
});

test("a history hit does not change compute completion", async () => {
  const context = await fixture();
  try {
    const { store, cas, project } = context;
    const session = await store.createSession(project.id, "s", {}, {}, { allowUnconfiguredModel: true });
    const evidence = await publish(context, session.id, ">seq\nACDE");
    const history = await queryResearchHistory(store, cas, session.id, {
      object: { versionId: evidence.versionId }, channels: ["sequence"],
    });
    assert.equal("completed" in history, false);
    assert.equal("computeStatus" in history, false);
    assert.equal(history.channels[0]?.status, "closed");
    assert.equal(history.channels[0]?.called, false);
  } finally {
    await rm(context.root, { force: true, recursive: true });
  }
});

test("preview channels report called from dispatch, not from the error text", async () => {
  const context = await fixture();
  try {
    const { store, cas, project } = context;
    const session = await store.createSession(project.id, "s", {}, {}, { allowUnconfiguredModel: true });
    const evidence = await publish(context, session.id, ">seq\nACDE");
    const calls = { sequence: 0, structure: 0, closedThrow: 0, timeout: 0 };

    const closed = await queryResearchHistory(store, cas, session.id, {
      object: { versionId: evidence.versionId }, channels: ["sequence", "structure"],
    });
    assert.equal(closed.channels.find((item) => item.channel === "sequence")?.called, false);
    assert.equal(closed.channels.find((item) => item.channel === "sequence")?.status, "closed");
    assert.equal(closed.channels.find((item) => item.channel === "structure")?.called, false);
    assert.equal(closed.channels.find((item) => item.channel === "structure")?.status, "closed");

    const empty: HistoryChannelAdapter = {
      async search() {
        calls.sequence += 1;
        return [];
      },
    };
    const emptyHistory = await queryResearchHistory(store, cas, session.id, {
      object: { versionId: evidence.versionId }, channels: ["sequence"],
    }, { adapters: { sequence: empty }, generation: 1 });
    assert.equal(calls.sequence, 1);
    assert.equal(emptyHistory.channels[0]?.called, true);
    assert.equal(emptyHistory.channels[0]?.status, "empty");
    assert.equal(emptyHistory.hits.length, 0);

    const closedThrow: HistoryChannelAdapter = {
      async search() {
        calls.closedThrow += 1;
        throw new Error("channel closed");
      },
    };
    const thrown = await queryResearchHistory(store, cas, session.id, {
      object: { versionId: evidence.versionId }, channels: ["structure"],
    }, { adapters: { structure: closedThrow }, generation: 1 });
    assert.equal(calls.closedThrow, 1);
    assert.equal(thrown.channels[0]?.called, true);
    assert.equal(thrown.channels[0]?.status, "unavailable");
    assert.equal(thrown.channels[0]?.reason, "channel closed");
    assert.equal(thrown.hits.length, 0);

    const timeout: HistoryChannelAdapter = {
      async search() {
        calls.timeout += 1;
        return await new Promise(() => undefined);
      },
    };
    const timedOut = await queryResearchHistory(store, cas, session.id, {
      object: { versionId: evidence.versionId }, channels: ["sequence"],
    }, { adapters: { sequence: timeout }, generation: 1 });
    assert.equal(calls.timeout, 1);
    assert.equal(timedOut.channels[0]?.called, true);
    assert.equal(timedOut.channels[0]?.status, "unavailable");
    assert.equal(timedOut.channels[0]?.reason, "history channel timed out");

    let blockedCalls = 0;
    const blocked: HistoryChannelAdapter = {
      async search() {
        blockedCalls += 1;
        return [];
      },
    };
    await assert.rejects(
      () => queryResearchHistory(store, cas, session.id, {
        object: { versionId: "missing-version" }, channels: ["sequence"],
      }, { adapters: { sequence: blocked }, generation: 1 }),
      (error: unknown) => error instanceof SessionStoreHttpError && error.statusCode === 404,
    );
    assert.equal(blockedCalls, 0);
  } finally {
    await rm(context.root, { force: true, recursive: true });
  }
});
