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
 * T11–T13: the semantic channel.
 *
 * The backend here is a deterministic stand-in, not a model: these cases are about
 * the contract around an embedding service — which vectors may be compared, what
 * happens when the service is down, and how a semantic hit is admitted — not about
 * retrieval quality, which T14 measures against real text.
 */

import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve } from "node:path";

import { createTest } from "../../../test/support/tagged/compat.mjs";
import { cosineSimilarity, SemanticCaseIndex, SemanticRecall, type EmbeddingBackend } from "./research-case-semantic.js";

const { test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64"] });

async function withRoot(run: (root: string) => Promise<void>) {
  const root = await mkdtemp(resolve(tmpdir(), "case-vectors-"));
  try {
    await run(root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

/**
 * A tiny deterministic embedder: each text becomes a bag of character bigrams
 * projected onto a few dimensions. It has the one property the tests need — texts
 * sharing vocabulary land close together — without needing a model on the runner.
 */
class BagEmbedder implements EmbeddingBackend {
  readonly model = "bag-test";
  readonly calls: string[][] = [];
  readonly #dims: number;

  constructor(dims = 16) {
    this.#dims = dims;
  }

  async embed(texts: readonly string[]): Promise<number[][]> {
    this.calls.push([...texts]);
    return texts.map((text) => {
      const vector = new Array<number>(this.#dims).fill(0);
      for (let index = 0; index < text.length - 1; index++) {
        const bigram = text.slice(index, index + 2);
        let hash = 0;
        for (const char of bigram) hash = (hash * 31 + char.codePointAt(0)!) % 100_000;
        vector[hash % this.#dims]! += 1;
      }
      return vector;
    });
  }
}

test("cosine similarity treats parallel vectors as identical and orthogonal as unrelated", () => {
  assert.equal(cosineSimilarity([1, 0, 0], [2, 0, 0]), 1);
  assert.equal(cosineSimilarity([1, 0], [0, 1]), 0);
  assert.equal(cosineSimilarity([1, 2, 3], [1, 2]), 0, "different dimensions are not comparable");
  assert.equal(cosineSimilarity([0, 0], [1, 1]), 0, "a zero vector has no direction");
});

test("a stored vector is only comparable with one from the same model", async () => {
  await withRoot(async (root) => {
    const first = new SemanticCaseIndex(root, "model-a");
    await first.put("project:p1", [{ caseId: "c1", text: "清洗 去重", vector: [1, 0, 0] }]);
    assert.equal((await new SemanticCaseIndex(root, "model-a").known("project:p1")).length, 1);
    // A different model's numbers are not the same space; the file must be ignored
    // rather than mixed into a comparison that would be meaningless.
    assert.deepEqual(await new SemanticCaseIndex(root, "model-b").known("project:p1"), []);
  });
});

test("vectors survive a restart and retire with their scope", async () => {
  await withRoot(async (root) => {
    const index = new SemanticCaseIndex(root, "m");
    await index.put("project:p1", [{ caseId: "c1", text: "a", vector: [1, 0] }]);
    const reopened = new SemanticCaseIndex(root, "m");
    const ranked = await reopened.search("project:p1", [1, 0], 5);
    assert.deepEqual(ranked, [{ caseId: "c1", score: 1 }]);
    await reopened.remove("project:p1");
    assert.deepEqual(await new SemanticCaseIndex(root, "m").search("project:p1", [1, 0], 5), []);
  });
});

test("a corrupt vector file costs a rebuild, not a failure", async () => {
  await withRoot(async (root) => {
    const index = new SemanticCaseIndex(root, "m");
    await index.put("project:p1", [{ caseId: "c1", text: "a", vector: [1, 0] }]);
    const dir = resolve(root, "case-vectors");
    const { readdir } = await import("node:fs/promises");
    for (const file of await readdir(dir)) await writeFile(resolve(dir, file), "{ not json");
    assert.deepEqual(await new SemanticCaseIndex(root, "m").search("project:p1", [1, 0], 5), []);
  });
});

test("the channel ranks by meaning and reports a score per case", async () => {
  await withRoot(async (root) => {
    const backend = new BagEmbedder();
    const semantic = new SemanticRecall(backend, new SemanticCaseIndex(root, backend.model));
    await semantic.remember("project:p1", [
      { caseId: "dedupe", text: "数据清洗 去重 样本" },
      { caseId: "unrelated", text: "蛋白结构预测" },
    ]);
    const found = await semantic.search({ scopeId: "project:p1", text: "清洗 去重", limit: 5 });
    assert.equal(found[0]!.caseId, "dedupe");
    assert.ok(found[0]!.score > found[1]!.score, "the closer case must rank higher");
  });
});

test("a scope's vectors never answer for another scope", async () => {
  await withRoot(async (root) => {
    const backend = new BagEmbedder();
    const semantic = new SemanticRecall(backend, new SemanticCaseIndex(root, backend.model));
    await semantic.remember("project:p1", [{ caseId: "c1", text: "清洗 去重" }]);
    assert.deepEqual(await semantic.search({ scopeId: "snapshot:op-1", text: "清洗", limit: 5 }), []);
    // And forgetting one scope leaves the other.
    await semantic.remember("snapshot:op-1", [{ caseId: "c1", text: "清洗 去重" }]);
    await semantic.forget("project:p1");
    assert.equal((await semantic.search({ scopeId: "snapshot:op-1", text: "清洗", limit: 5 })).length, 1);
  });
});

test("a dead embedding service fails the channel, not the caller", async () => {
  await withRoot(async (root) => {
    const backend: EmbeddingBackend = {
      model: "broken",
      embed: async () => { throw new Error("connection refused"); },
    };
    const semantic = new SemanticRecall(backend, new SemanticCaseIndex(root, "broken"));
    // `remember` propagates so the caller can log it; `search` is what recall uses,
    // and recall's own deadline turns this into a degradation.
    await assert.rejects(semantic.remember("project:p1", [{ caseId: "c1", text: "a" }]), /connection refused/);
    await assert.rejects(semantic.search({ scopeId: "project:p1", text: "a", limit: 5 }), /connection refused/);
  });
});

test("the vector file records its model so a rebuild is explainable", async () => {
  await withRoot(async (root) => {
    const index = new SemanticCaseIndex(root, "bag-test");
    await index.put("project:p1", [{ caseId: "c1", text: "a", vector: [1, 0] }]);
    const { readdir } = await import("node:fs/promises");
    const [file] = await readdir(resolve(root, "case-vectors"));
    const stored = JSON.parse(await readFile(resolve(root, "case-vectors", file!), "utf8")) as { model: string };
    assert.equal(stored.model, "bag-test");
  });
});
