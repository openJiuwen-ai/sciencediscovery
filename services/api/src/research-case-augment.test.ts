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
 * T07: a second retrieval channel, and what recall does when it is not there.
 *
 * Two properties matter and neither is negotiable. The augmented channel may
 * *add* a case the words missed — that is why it exists — but it may never remove
 * one, because a case the terms found is a fact about the record. And it may never
 * fail a recall: a slow or broken channel narrows the answer and says so, since
 * "nothing found" and "could not look" lead a researcher to different conclusions.
 */

import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve } from "node:path";

import { CasStore } from "@sciencediscovery/cas";
import { createTest } from "../../../test/support/tagged/compat.mjs";
import { AUGMENT_TIMEOUT_MS, recallCases, saveResearchCase, type CaseRecallAugmenter } from "./research-cases.js";
import { SessionStore } from "./store.js";

const { test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64"] });

type Hit = { caseId: string; matchType?: string; matches: string[] };

async function fixture() {
  const root = await mkdtemp(resolve(tmpdir(), "case-augment-"));
  const store = new SessionStore(root); store.setAvailableSkillIds([]); await store.load();
  const cas = new CasStore(root);
  const project = await store.createProject("augment");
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

/** A case whose wording deliberately does not contain the query's terms. */
const caseInput = (versionId: string, goal: string) => ({
  goal, action: "compare", outcome: "unchanged", conditions: "batch A",
  limitations: "one batch", evidenceVersionIds: [versionId],
});

test("a semantic hit is added, labelled, and ranked below a literal one", async () => {
  const context = await fixture();
  try {
    const { store, cas, project } = context;
    const session = await store.createSession(project.id, "s", {}, {}, { allowUnconfiguredModel: true });
    const evidence = await publish(context, session.id, "value\n1");
    const literal = await saveResearchCase(store, cas, session.id, caseInput(evidence.versionId, "清洗 去重"));
    const paraphrase = await saveResearchCase(store, cas, session.id, caseInput(evidence.versionId, "样本量下降"));
    const unrelated = await saveResearchCase(store, cas, session.id, caseInput(evidence.versionId, "完全无关的主题"));

    // The channel claims the paraphrase strongly and the unrelated case weakly;
    // only the paraphrase clears the floor and comes back.
    const augment: CaseRecallAugmenter = {
      search: async () => [{ caseId: paraphrase.version.content.hash, score: 0.82 },
        { caseId: unrelated.version.content.hash, score: 0.1 }],
    };
    const result = await recallCases(store, cas, session.id, { query: "清洗" }, undefined, augment);
    const hits = result.hits as Hit[];
    // Both the literal hit and the semantic one are present.
    assert.deepEqual(hits.map((hit) => hit.caseId).sort(),
      [literal.version.content.hash, paraphrase.version.content.hash].sort());
    const byCase = new Map(hits.map((hit) => [hit.caseId, hit]));
    assert.equal(byCase.get(literal.version.content.hash)!.matchType, "text");
    assert.equal(byCase.get(paraphrase.version.content.hash)!.matchType, "semantic");
    // A literal hit outranks a semantic-only one even with fewer terms.
    assert.equal(hits[0]!.caseId, literal.version.content.hash);
    // The channel cannot add a case the record does not support.
    assert.ok(!byCase.has(unrelated.version.content.hash));
  } finally {
    await settle(context);
    context.store.close();
    await rm(context.root, { recursive: true, force: true });
  }
});

test("a case found by both channels says so", async () => {
  const context = await fixture();
  try {
    const { store, cas, project } = context;
    const session = await store.createSession(project.id, "s", {}, {}, { allowUnconfiguredModel: true });
    const evidence = await publish(context, session.id, "value\n2");
    const saved = await saveResearchCase(store, cas, session.id, caseInput(evidence.versionId, "清洗 去重"));
    const augment: CaseRecallAugmenter = { search: async () => [{ caseId: saved.version.content.hash, score: 0.9 }] };
    const hits = (await recallCases(store, cas, session.id, { query: "清洗" }, undefined, augment)).hits as Hit[];
    assert.equal(hits[0]!.matchType, "text+semantic");
  } finally {
    await settle(context);
    context.store.close();
    await rm(context.root, { recursive: true, force: true });
  }
});

test("a broken channel degrades the answer instead of failing it", async () => {
  const context = await fixture();
  try {
    const { store, cas, project } = context;
    const session = await store.createSession(project.id, "s", {}, {}, { allowUnconfiguredModel: true });
    const evidence = await publish(context, session.id, "value\n3");
    await saveResearchCase(store, cas, session.id, caseInput(evidence.versionId, "清洗 去重"));

    const augment: CaseRecallAugmenter = { search: async () => { throw new Error("protea unreachable"); } };
    const result = await recallCases(store, cas, session.id, { query: "清洗" }, undefined, augment);
    // The text path answers in full; the reason is reported so the reader knows
    // the search was narrower than it could have been.
    assert.equal(result.total, 1);
    assert.equal(result.degraded, "protea unreachable");
  } finally {
    await settle(context);
    context.store.close();
    await rm(context.root, { recursive: true, force: true });
  }
});

test("a channel that never answers is given up on, not waited for", async () => {
  const context = await fixture();
  try {
    const { store, cas, project } = context;
    const session = await store.createSession(project.id, "s", {}, {}, { allowUnconfiguredModel: true });
    const evidence = await publish(context, session.id, "value\n4");
    await saveResearchCase(store, cas, session.id, caseInput(evidence.versionId, "清洗 去重"));

    const augment: CaseRecallAugmenter = { search: () => new Promise(() => {}) };
    const started = Date.now();
    const result = await recallCases(store, cas, session.id, { query: "清洗" }, undefined, augment);
    const elapsed = Date.now() - started;
    assert.equal(result.total, 1);
    assert.match(result.degraded ?? "", /timed out/);
    // The deadline is a bound, not a suggestion: recall returns near it, not after.
    assert.ok(elapsed < AUGMENT_TIMEOUT_MS * 3, `recall took ${elapsed}ms with a hung channel`);
  } finally {
    await settle(context);
    context.store.close();
    await rm(context.root, { recursive: true, force: true });
  }
});

test("a channel that scores nothing above the floor cannot add anything", async () => {
  const context = await fixture();
  try {
    const { store, cas, project } = context;
    const session = await store.createSession(project.id, "s", {}, {}, { allowUnconfiguredModel: true });
    const evidence = await publish(context, session.id, "value\n6");
    const paraphrase = await saveResearchCase(store, cas, session.id, caseInput(evidence.versionId, "样本量下降"));

    // Weak, unscored and missing scores are all refused: a candidate recall cannot
    // weigh is one it must not present as a match.
    for (const found of [[{ caseId: paraphrase.version.content.hash, score: 0.2 }],
      [{ caseId: paraphrase.version.content.hash }]]) {
      const augment: CaseRecallAugmenter = { search: async () => found };
      const result = await recallCases(store, cas, session.id, { query: "清洗" }, undefined, augment);
      assert.equal(result.total, 0, `admitted ${JSON.stringify(found)}`);
    }
  } finally {
    await settle(context);
    context.store.close();
    await rm(context.root, { recursive: true, force: true });
  }
});

test("no channel at all leaves recall exactly as it was", async () => {  const context = await fixture();
  try {
    const { store, cas, project } = context;
    const session = await store.createSession(project.id, "s", {}, {}, { allowUnconfiguredModel: true });
    const evidence = await publish(context, session.id, "value\n5");
    await saveResearchCase(store, cas, session.id, caseInput(evidence.versionId, "清洗 去重"));
    const result = await recallCases(store, cas, session.id, { query: "清洗" });
    assert.equal(result.total, 1);
    assert.equal(result.degraded, undefined);
    assert.equal((result.hits as Hit[])[0]!.matchType, "text");
  } finally {
    await settle(context);
    context.store.close();
    await rm(context.root, { recursive: true, force: true });
  }
});
