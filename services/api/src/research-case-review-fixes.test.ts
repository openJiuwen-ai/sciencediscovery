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
 * Regressions from the 2026-12-17 review (R01–R05).
 *
 * Each case here reproduces a defect the review found and pins the behaviour that
 * replaced it. They are grouped in one file because they share a shape: a derived
 * index must never be the reason a promise about cases fails.
 */

import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve } from "node:path";

import { CasStore } from "@sciencediscovery/cas";
import { createTest } from "../../../test/support/tagged/compat.mjs";
import { CaseIndexService, FileCaseIndex } from "./research-case-index.js";
import { SemanticCaseIndex, SemanticRecall, type EmbeddingBackend } from "./research-case-semantic.js";
import {
  drainEmbeddingQueue,
  recallCases,
  rebuildResearchCaseIndex,
  researchCaseTools,
  researchScopeId,
  saveResearchCase,
  type CaseRecallAugmenter,
} from "./research-cases.js";
import { SessionStore } from "./store.js";
import { TurnObservations } from "./turn-observations.js";

const { test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64"] });

async function fixture() {
  const root = await mkdtemp(resolve(tmpdir(), "case-review-"));
  const store = new SessionStore(root); store.setAvailableSkillIds([]); await store.load();
  const cas = new CasStore(root);
  const project = await store.createProject("review");
  return { root, store, cas, project };
}

let published = 0;
async function publish(context: Awaited<ReturnType<typeof fixture>>, sessionId: string, content: string) {
  const ref = await context.cas.put(content);
  const version = await context.store.createArtifactVersion({
    sessionId, kind: "dataset", mediaType: "text/csv", logicalName: `data-${published++}.csv`, content: ref,
  });
  return { versionId: version.version.id, artifactId: version.artifact.id };
}

async function settle(context: Awaited<ReturnType<typeof fixture>>) {
  const probe = await context.cas.put("settle");
  await context.cas.storedSize(probe.hash);
}

const caseInput = (versionId: string, goal: string) => ({
  goal, action: "compare", outcome: "unchanged", conditions: "batch A",
  limitations: "one batch", evidenceVersionIds: [versionId],
});

/** An embedder that records how long a call took and can be made to hang. */
class SlowEmbedder implements EmbeddingBackend {
  readonly model = "slow";
  calls = 0;
  #release?: () => void;

  async embed(texts: readonly string[]): Promise<number[][]> {
    this.calls++;
    if (this.#release) await new Promise<void>((resolve) => { this.#release = resolve; });
    return texts.map((text) => [text.length, 1]);
  }

  /** Make the next calls block until `release()`. */
  hang(): void {
    this.#release = () => {};
  }

  release(): void {
    this.#release?.();
    this.#release = undefined;
  }

  get hanging(): boolean {
    return this.#release !== undefined;
  }
}

test("a restored scope can be searched without being re-saved (R01)", async () => {
  const context = await fixture();
  try {
    const { store, cas, project } = context;
    const session = await store.createSession(project.id, "s", {}, {}, { allowUnconfiguredModel: true });
    const evidence = await publish(context, session.id, "value\n1");
    const saved = await saveResearchCase(store, cas, session.id, caseInput(evidence.versionId, "清洗 去重"));
    const scopeId = researchScopeId(store, session.id)!;

    // A fresh index over the same data, as an import would leave it: the case is
    // there, the index is not.
    const index = new CaseIndexService(new FileCaseIndex(context.root));
    assert.equal((await index.scopeStatus(scopeId)).counts.ready, 0);

    const rebuilt = await rebuildResearchCaseIndex(store, cas, session.id, index);
    assert.equal(rebuilt.cases, 1);
    assert.equal((await index.scopeStatus(scopeId)).counts.ready, 1);
    const recalled = await recallCases(store, cas, session.id, { query: "清洗" }, index);
    assert.equal((recalled.hits[0] as { caseId: string }).caseId, saved.version.content.hash);
  } finally {
    await settle(context);
    context.store.close();
    await rm(context.root, { recursive: true, force: true });
  }
});

test("a rebuild replaces a stale entry rather than duplicating it (R01)", async () => {
  const context = await fixture();
  try {
    const { store, cas, project } = context;
    const session = await store.createSession(project.id, "s", {}, {}, { allowUnconfiguredModel: true });
    const evidence = await publish(context, session.id, "value\n2");
    await saveResearchCase(store, cas, session.id, caseInput(evidence.versionId, "清洗"));
    const index = new CaseIndexService(new FileCaseIndex(context.root));
    await index.index([{ scopeId: researchScopeId(store, session.id)!, caseId: "stale", evidenceSignature: "s",
      text: "旧条目" }]);
    await rebuildResearchCaseIndex(store, cas, session.id, index);
    const status = await index.scopeStatus(researchScopeId(store, session.id)!);
    assert.equal(status.entries.some((entry) => entry.caseId === "stale"), false);
    assert.equal(status.counts.ready, 1);
  } finally {
    await settle(context);
    context.store.close();
    await rm(context.root, { recursive: true, force: true });
  }
});

test("a save returns without waiting for the embedding service (R02)", async () => {
  const context = await fixture();
  try {
    const { store, cas, project } = context;
    const session = await store.createSession(project.id, "s", {}, {}, { allowUnconfiguredModel: true });
    const evidence = await publish(context, session.id, "value\n3");
    const embedder = new SlowEmbedder();
    embedder.hang();
    const semantic = new SemanticRecall(embedder, new SemanticCaseIndex(context.root, embedder.model));
    const tools = researchCaseTools(store, cas, session.id, "run-1", () => {}, undefined, undefined, undefined, semantic);

    let saveReturned = false;
    const saving = tools.find((tool) => tool.name === "save_research_case")!
      .execute("save", caseInput(evidence.versionId, "清洗"))
      .then((result) => {
        saveReturned = true;
        return result;
      });
    await saving;
    // The embedding call is still pending: save returned before release().
    assert.equal(saveReturned, true);
    assert.equal(embedder.hanging, true, "save returned while the embedder was still hanging");
    for (let attempt = 0; attempt < 20 && embedder.calls === 0; attempt += 1) await Promise.resolve();
    assert.equal(embedder.calls, 1, "the embedding was queued, not skipped");
    assert.equal(embedder.hanging, true);
    // And the case is already findable by keyword.
    assert.equal((await recallCases(store, cas, session.id, { query: "清洗" })).total, 1);

    embedder.release();
    await drainEmbeddingQueue();
    assert.equal((await semantic.search({ scopeId: researchScopeId(store, session.id)!, text: "清洗", limit: 5 })).length, 1);
  } finally {
    await settle(context);
    context.store.close();
    await rm(context.root, { recursive: true, force: true });
  }
});

test("an observation recorded under an explicit turn is the one a save binds (R03)", async () => {
  const context = await fixture();
  try {
    const { store, cas, project } = context;
    const session = await store.createSession(project.id, "s", {}, {}, { allowUnconfiguredModel: true });
    const evidence = await publish(context, session.id, "value\n4");
    const observations = new TurnObservations(context.root);
    const scopeId = researchScopeId(store, session.id)!;
    const tools = researchCaseTools(store, cas, session.id, "run-1", () => {}, undefined, observations);

    await tools.find((tool) => tool.name === "observe_turn")!
      .execute("observe", { summary: "去重后样本减少", turnId: "custom-turn" });
    await tools.find((tool) => tool.name === "save_research_case")!
      .execute("save", caseInput(evidence.versionId, "清洗"));

    const bound = await observations.list(scopeId, { caseId: (await recallCases(store, cas, session.id, { query: "" }))
      .hits.map((hit) => (hit as { caseId: string }).caseId)[0]! });
    assert.equal(bound.length, 1, "the explicitly named turn must be the one bound");
    assert.equal(bound[0]!.turnId, "custom-turn");
    assert.deepEqual(await observations.list(scopeId, { unboundOnly: true }), []);
  } finally {
    await settle(context);
    context.store.close();
    await rm(context.root, { recursive: true, force: true });
  }
});

test("semantic-only hits keep the channel's order, not the record order (R05)", async () => {
  const context = await fixture();
  try {
    const { store, cas, project } = context;
    const session = await store.createSession(project.id, "s", {}, {}, { allowUnconfiguredModel: true });
    const evidence = await publish(context, session.id, "value\n5");
    const weak = await saveResearchCase(store, cas, session.id, caseInput(evidence.versionId, "弱相关"));
    const strong = await saveResearchCase(store, cas, session.id, caseInput(evidence.versionId, "强相关"));

    // Deliberately reversed insertion order: the channel says `strong` is closer.
    const augment: CaseRecallAugmenter = { search: async () => [
      { caseId: weak.version.content.hash, score: 0.51 },
      { caseId: strong.version.content.hash, score: 0.99 },
    ] };
    const hits = (await recallCases(store, cas, session.id, { query: "清洗", limit: 1 }, undefined, augment))
      .hits as Array<{ caseId: string; matchType: string; semanticScore?: number }>;
    assert.equal(hits.length, 1);
    assert.equal(hits[0]!.caseId, strong.version.content.hash, "a 0.99 hit must outrank a 0.51 one");
    assert.equal(hits[0]!.matchType, "semantic");
    assert.equal(hits[0]!.semanticScore, 0.99);
  } finally {
    await settle(context);
    context.store.close();
    await rm(context.root, { recursive: true, force: true });
  }
});

test("an interrupted build is retried after a restart instead of staying stuck (R05)", async () => {
  const context = await fixture();
  try {
    const backend = new FileCaseIndex(context.root);
    const index = new CaseIndexService(backend, { automaticBuild: false });
    await index.index([{ scopeId: "project:p1", caseId: "c1", evidenceSignature: "s", text: "清洗" }]);
    // Simulate a process that died mid-build: the entry is persisted as `building`.
    await backend.mark("project:p1", "c1", "building");

    const reopened = new CaseIndexService(new FileCaseIndex(context.root));
    const result = await reopened.retry("project:p1");
    assert.equal(result.ready, 1);
    assert.equal(result.failed, 0);
    assert.equal(result.attempted, 1, "the attempt count must describe the pass, not the remainder");
  } finally {
    await settle(context);
    context.store.close();
    await rm(context.root, { recursive: true, force: true });
  }
});

test("concurrent first reads of one scope both see its vectors (R05)", async () => {
  const context = await fixture();
  try {
    const backend: EmbeddingBackend = { model: "fixed", embed: async (texts) => texts.map(() => [1, 0]) };
    const first = new SemanticRecall(backend, new SemanticCaseIndex(context.root, backend.model));
    await first.remember("project:p1", [{ caseId: "c1", text: "清洗" }]);

    // A fresh index over the same root: both queries arrive before the file is read.
    const reopened = new SemanticRecall(backend, new SemanticCaseIndex(context.root, backend.model));
    const [left, right] = await Promise.all([
      reopened.search({ scopeId: "project:p1", text: "清洗", limit: 5 }),
      reopened.search({ scopeId: "project:p1", text: "清洗", limit: 5 }),
    ]);
    assert.equal(left.length, 1);
    assert.equal(right.length, 1, "the second concurrent read must not see an empty scope");
  } finally {
    await settle(context);
    context.store.close();
    await rm(context.root, { recursive: true, force: true });
  }
});
