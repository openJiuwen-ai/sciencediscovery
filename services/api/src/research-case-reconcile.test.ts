// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0 (the "License");

/**
 * R07: a new process can rebuild missing vectors from the cases on disk.
 *
 * The failure list does not survive a restart. Reconciliation reads the cases,
 * compares them with the vectors stored for the current model, and queues only
 * the difference. A second pass embeds nothing. A deletion that lands while the
 * cases are still being read must not be undone by the result.
 */

import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve } from "node:path";

import { CasStore } from "@sciencediscovery/cas";
import { createTest } from "../../../test/support/tagged/compat.mjs";
import { SemanticCaseIndex, SemanticRecall, type EmbeddingBackend } from "./research-case-semantic.js";
import {
  drainEmbeddingQueue,
  reconcileResearchCaseScope,
  retireEmbeddingScopes,
  saveResearchCase,
} from "./research-cases.js";
import { SessionStore } from "./store.js";

const { test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64"] });

async function fixture() {
  const root = await mkdtemp(resolve(tmpdir(), "case-reconcile-"));
  const store = new SessionStore(root);
  store.setAvailableSkillIds([]);
  await store.load();
  const cas = new CasStore(root);
  const project = await store.createProject("reconcile");
  const session = await store.createSession(project.id, "s", {}, {}, { allowUnconfiguredModel: true });
  return { root, store, cas, project, session };
}

class CountingEmbedder implements EmbeddingBackend {
  readonly model: string;
  calls = 0;
  fail = false;
  #release: () => void = () => {};
  #gate: Promise<void> = Promise.resolve();

  constructor(model: string) {
    this.model = model;
  }

  hold(): void {
    this.#gate = new Promise<void>((resolveGate) => { this.#release = resolveGate; });
  }

  release(): void {
    this.#release();
    this.#gate = Promise.resolve();
  }

  async embed(texts: readonly string[]): Promise<number[][]> {
    this.calls += 1;
    await this.#gate;
    if (this.fail) throw new Error("model unavailable");
    return texts.map(() => [1, 0]);
  }
}

const caseInput = (versionId: string) => ({
  goal: "清洗", action: "compare", outcome: "unchanged", conditions: "batch A",
  limitations: "one batch", evidenceVersionIds: [versionId],
});

test("a restart backfills a missing vector once, and a second pass does not embed again", async () => {
  const context = await fixture();
  try {
    const { store, cas, project, session, root } = context;
    const ref = await cas.put("value\n1");
    const evidence = await store.createArtifactVersion({
      sessionId: session.id, kind: "dataset", mediaType: "text/csv", logicalName: "data.csv", content: ref,
    });
    await saveResearchCase(store, cas, session.id, caseInput(evidence.version.id));

    const first = new CountingEmbedder("model-a");
    first.fail = true;
    const failed = new SemanticRecall(first, new SemanticCaseIndex(root, first.model));
    const scopeId = `project:${project.id}`;
    await assert.rejects(failed.remember(scopeId, [{ caseId: "ignored", text: "清洗" }]), /model unavailable/);

    // A new process: new objects over the same directory, and no failure list.
    const restarted = new CountingEmbedder("model-a");
    const semantic = new SemanticRecall(restarted, new SemanticCaseIndex(root, restarted.model));
    const once = await reconcileResearchCaseScope(store, cas, session.id, semantic);
    await drainEmbeddingQueue();
    assert.equal(once.embedded, 1);
    assert.equal((await semantic.known(scopeId)).length, 1);
    assert.equal(restarted.calls, 1);

    const again = await reconcileResearchCaseScope(store, cas, session.id, semantic);
    await drainEmbeddingQueue();
    assert.equal(again.embedded, 0);
    assert.equal(restarted.calls, 1);
    assert.equal((await semantic.known(scopeId)).length, 1);
  } finally {
    context.store.close();
    await rm(context.root, { recursive: true, force: true });
  }
});

test("a different model treats stored vectors as missing and writes its own", async () => {
  const context = await fixture();
  try {
    const { store, cas, project, session, root } = context;
    const ref = await cas.put("value\n2");
    const evidence = await store.createArtifactVersion({
      sessionId: session.id, kind: "dataset", mediaType: "text/csv", logicalName: "data.csv", content: ref,
    });
    await saveResearchCase(store, cas, session.id, caseInput(evidence.version.id));
    const scopeId = `project:${project.id}`;
    await new SemanticCaseIndex(root, "model-a").put(scopeId, [{ caseId: "stale-model", text: "old", vector: [0, 1] }]);

    const embedder = new CountingEmbedder("model-b");
    const semantic = new SemanticRecall(embedder, new SemanticCaseIndex(root, embedder.model));
    assert.deepEqual(await semantic.known(scopeId), []);
    await reconcileResearchCaseScope(store, cas, session.id, semantic);
    await drainEmbeddingQueue();
    assert.equal(embedder.calls, 1);
    assert.equal((await semantic.known(scopeId)).length, 1);

    const directory = await readdir(resolve(root, "case-vectors"));
    const stored = JSON.parse(await readFile(resolve(root, "case-vectors", directory[0]!), "utf8")) as { model: string };
    assert.equal(stored.model, "model-b");

    await reconcileResearchCaseScope(store, cas, session.id, semantic);
    await drainEmbeddingQueue();
    assert.equal(embedder.calls, 1);
  } finally {
    context.store.close();
    await rm(context.root, { recursive: true, force: true });
  }
});

test("a reconcile still reading evidence does not write after the project is deleted", async () => {
  const context = await fixture();
  try {
    const { store, cas, project, session, root } = context;
    const ref = await cas.put("value\n3");
    const evidence = await store.createArtifactVersion({
      sessionId: session.id, kind: "dataset", mediaType: "text/csv", logicalName: "data.csv", content: ref,
    });
    const saved = await saveResearchCase(store, cas, session.id, caseInput(evidence.version.id));
    const scopeId = `project:${project.id}`;
    const embedder = new CountingEmbedder("model-a");
    const semantic = new SemanticRecall(embedder, new SemanticCaseIndex(root, embedder.model));
    store.deletions.subscribe((scopes) => {
      retireEmbeddingScopes(scopes);
      return Promise.all(scopes.map((scope) => semantic.forget(scope))).then(() => undefined);
    });

    let release: () => void = () => {};
    const entered = new Promise<void>((resolveEntered) => {
      const read = cas.storedSize.bind(cas);
      cas.storedSize = async (key) => {
        const size = await read(key);
        if (key === saved.version.content.hash) {
          resolveEntered();
          await new Promise<void>((resolveRelease) => { release = resolveRelease; });
        }
        return size;
      };
    });
    const reconciling = reconcileResearchCaseScope(store, cas, session.id, semantic);
    await Promise.race([entered, reconciling.then(() => { throw new Error("missing read gate"); })]);
    const deletion = store.deleteProject(project.id, project.id);
    release();
    await Promise.all([reconciling, deletion]);
    await store.whenDeletionsSettle();
    await drainEmbeddingQueue();
    assert.equal((await new SemanticCaseIndex(root, embedder.model).known(scopeId)).length, 0);
  } finally {
    context.store.close();
    await rm(context.root, { recursive: true, force: true });
  }
});
