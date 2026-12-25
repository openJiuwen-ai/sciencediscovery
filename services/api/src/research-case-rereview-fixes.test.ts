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
 * Regressions from the 2026-12-17 re-review.
 *
 * The theme is that derived data must follow the truth of the records, in both
 * directions: a deletion wins over a write that was already in flight, a rebuild
 * that finds nothing removes what it used to hold, and a failed vector stays
 * retryable instead of vanishing into a log line.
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
  retireEmbeddingScopes,
  retryEmbeddingScope,
  saveResearchCase,
  type CaseRecallAugmenter,
} from "./research-cases.js";
import { SessionStore } from "./store.js";

const { test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64"] });

async function fixture() {
  const root = await mkdtemp(resolve(tmpdir(), "case-rereview-"));
  const store = new SessionStore(root); store.setAvailableSkillIds([]); await store.load();
  const cas = new CasStore(root);
  const project = await store.createProject("rereview");
  return { root, store, cas, project };
}

let published = 0;
async function publish(context: Awaited<ReturnType<typeof fixture>>, sessionId: string, content: string) {
  const ref = await context.cas.put(content);
  const version = await context.store.createArtifactVersion({
    sessionId, kind: "dataset", mediaType: "text/csv", logicalName: `data-${published++}.csv`, content: ref,
  });
  return { versionId: version.version.id };
}

async function settle(context: Awaited<ReturnType<typeof fixture>>) {
  const probe = await context.cas.put("settle");
  await context.cas.storedSize(probe.hash);
}

const caseInput = (versionId: string, goal: string) => ({
  goal, action: "compare", outcome: "unchanged", conditions: "batch A",
  limitations: "one batch", evidenceVersionIds: [versionId],
});

/** An embedder whose calls block until released, and can be made to fail. */
class ControllableEmbedder implements EmbeddingBackend {
  readonly model = "controllable";
  calls = 0;
  failNext = false;
  #gate: Promise<void> = Promise.resolve();
  #open?: () => void;

  hold(): void {
    this.#gate = new Promise<void>((resolve) => { this.#open = resolve; });
  }

  release(): void {
    this.#open?.();
    this.#open = undefined;
    this.#gate = Promise.resolve();
  }

  async embed(texts: readonly string[]): Promise<number[][]> {
    this.calls++;
    await this.#gate;
    if (this.failNext) throw new Error("model unavailable");
    return texts.map((text) => [text.length, 1]);
  }
}

test("a scope deleted while its embedding is in flight is not written back", async () => {
  const context = await fixture();
  try {
    const { store, cas, project } = context;
    const session = await store.createSession(project.id, "s", {}, {}, { allowUnconfiguredModel: true });
    const evidence = await publish(context, session.id, "value\n1");
    const embedder = new ControllableEmbedder();
    const semantic = new SemanticRecall(embedder, new SemanticCaseIndex(context.root, embedder.model));
    const scopeId = `project:${project.id}`;

    embedder.hold();
    const tools = (await import("./research-cases.js")).researchCaseTools(store, cas, session.id, "run-1", () => {},
      undefined, undefined, undefined, semantic);
    await tools.find((tool) => tool.name === "save_research_case")!.execute("save", caseInput(evidence.versionId, "清洗"));

    // The scope is deleted while the model is still answering.
    retireEmbeddingScopes([scopeId]);
    await semantic.forget(scopeId);
    embedder.release();
    await drainEmbeddingQueue();

    // A fresh reader over the same disk sees nothing for that scope.
    const reopened = new SemanticRecall(embedder, new SemanticCaseIndex(context.root, embedder.model));
    assert.deepEqual(await reopened.known(scopeId), []);
  } finally {
    await settle(context);
    context.store.close();
    await rm(context.root, { recursive: true, force: true });
  }
});

test("a failed vector stays retryable and the retry fills it in", async () => {
  const context = await fixture();
  try {
    const { store, cas, project } = context;
    const session = await store.createSession(project.id, "s", {}, {}, { allowUnconfiguredModel: true });
    const evidence = await publish(context, session.id, "value\n2");
    const embedder = new ControllableEmbedder();
    embedder.failNext = true;
    const semantic = new SemanticRecall(embedder, new SemanticCaseIndex(context.root, embedder.model));
    const scopeId = `project:${project.id}`;

    const tools = (await import("./research-cases.js")).researchCaseTools(store, cas, session.id, "run-1", () => {},
      undefined, undefined, undefined, semantic);
    await tools.find((tool) => tool.name === "save_research_case")!.execute("save", caseInput(evidence.versionId, "清洗"));
    await drainEmbeddingQueue();
    // The save survived, the vector did not.
    assert.equal((await recallCases(store, cas, session.id, { query: "清洗" })).total, 1);
    assert.deepEqual(await semantic.known(scopeId), []);

    // The service recovers and the retry entry point fills the gap without a re-save.
    embedder.failNext = false;
    const retried = await retryEmbeddingScope(semantic, scopeId);
    assert.equal(retried.completed, 1);
    assert.equal(retried.failed, 0);
    assert.equal((await semantic.known(scopeId)).length, 1);

    // Retrying again is a no-op rather than a duplicate.
    const again = await retryEmbeddingScope(semantic, scopeId);
    assert.equal(again.attempted, 0);
    assert.equal((await semantic.known(scopeId)).length, 1);
  } finally {
    await settle(context);
    context.store.close();
    await rm(context.root, { recursive: true, force: true });
  }
});

test("turning the channel on does not demote a case the terms matched more", async () => {
  const context = await fixture();
  try {
    const { store, cas, project } = context;
    const session = await store.createSession(project.id, "s", {}, {}, { allowUnconfiguredModel: true });
    const evidence = await publish(context, session.id, "value\n3");
    const weak = await saveResearchCase(store, cas, session.id, caseInput(evidence.versionId, "aa"));
    const strong = await saveResearchCase(store, cas, session.id, caseInput(evidence.versionId, "aa bb"));

    const off = await recallCases(store, cas, session.id, { query: "aa bb", limit: 1 });
    assert.equal((off.hits[0] as { caseId: string }).caseId, strong.version.content.hash);

    // The channel scores the weaker case highly; term count must still decide.
    const augment: CaseRecallAugmenter = { search: async () => [
      { caseId: weak.version.content.hash, score: 0.99 },
      { caseId: strong.version.content.hash, score: 0.9 },
    ] };
    const on = await recallCases(store, cas, session.id, { query: "aa bb", limit: 1 }, undefined, augment);
    assert.equal((on.hits[0] as { caseId: string }).caseId, strong.version.content.hash,
      "a case found by both channels must not rank below one with fewer terms");
  } finally {
    await settle(context);
    context.store.close();
    await rm(context.root, { recursive: true, force: true });
  }
});

test("a case saved during a build is built by that same operation", async () => {
  const context = await fixture();
  try {
    const backend = new FileCaseIndex(context.root);
    const index = new CaseIndexService(backend);
    // Hold the first entry in `building` so a second save lands mid-pass.
    const originalMark = backend.mark.bind(backend);
    let held = false;
    backend.mark = async (scopeId, caseId, state, error) => {
      if (!held && state === "building" && caseId === "a") {
        held = true;
        await new Promise((resolve) => setTimeout(resolve, 30));
      }
      return originalMark(scopeId, caseId, state, error);
    };

    await index.index([{ scopeId: "project:p1", caseId: "a", evidenceSignature: "s", text: "a" }]);
    await index.index([{ scopeId: "project:p1", caseId: "b", evidenceSignature: "s", text: "b" }]);
    // No third action: both must be ready once the dust settles.
    for (let attempt = 0; attempt < 100; attempt++) {
      const status = await index.scopeStatus("project:p1");
      if (status.counts.ready === 2) break;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    const status = await index.scopeStatus("project:p1");
    assert.equal(status.counts.ready, 2, `ready=${status.counts.ready} pending=${status.counts.pending}`);
    assert.equal(status.counts.pending, 0);
  } finally {
    await settle(context);
    context.store.close();
    await rm(context.root, { recursive: true, force: true });
  }
});

test("a rebuild that finds no cases clears the scope instead of keeping stale entries", async () => {
  const context = await fixture();
  try {
    const { store, cas, project } = context;
    const session = await store.createSession(project.id, "s", {}, {}, { allowUnconfiguredModel: true });
    const index = new CaseIndexService(new FileCaseIndex(context.root));
    const scopeId = `project:${project.id}`;
    // Pre-seed a stale entry as a completed build would leave it.
    await index.rebuild([{ scopeId, caseId: "stale", evidenceSignature: "s", text: "旧条目" }]);
    assert.equal((await index.scopeStatus(scopeId)).counts.ready, 1);

    // No case in this scope resolves, so the rebuild's answer is "nothing".
    const rebuilt = await rebuildResearchCaseIndex(store, cas, session.id, index);
    assert.equal(rebuilt.cases, 0);
    assert.equal((await index.scopeStatus(scopeId)).counts.ready, 0);
  } finally {
    await settle(context);
    context.store.close();
    await rm(context.root, { recursive: true, force: true });
  }
});

test("an index switched off by configuration says so, apart from a broken one", async () => {
  const context = await fixture();
  try {
    const { DisabledCaseIndex } = await import("./research-case-index.js");
    const off = new CaseIndexService(new DisabledCaseIndex("case index disabled by configuration"));
    const status = await off.scopeStatus("project:p1");
    // The surface uses this flag to render nothing at all on a default install.
    assert.equal(status.configuredOff, true);
    const stats = await off.stats();
    assert.equal(stats.configuredOff, true);
  } finally {
    await settle(context);
    context.store.close();
    await rm(context.root, { recursive: true, force: true });
  }
});
