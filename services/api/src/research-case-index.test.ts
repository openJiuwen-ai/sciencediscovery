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
 * T04: the switchable index.
 *
 * Two properties carry the design and both are asserted here. The index is
 * derived data — dropping a scope, corrupting a file, or switching the service
 * off must never lose a case — and it is scoped — two scopes holding the same
 * caseId must not answer for each other.
 */

import assert from "node:assert/strict";
import { mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve } from "node:path";

import { createTest } from "../../../test/support/tagged/compat.mjs";
import { CaseIndexService, DisabledCaseIndex, FileCaseIndex } from "./research-case-index.js";

const { test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64"] });

const entry = (scopeId: string, caseId: string, text: string, evidenceSignature = "sig") =>
  ({ scopeId, caseId, text, evidenceSignature });

/**
 * Put entries in the state a finished build leaves them.
 *
 * `put` now records work to do, which is what the lifecycle tests exercise. The
 * tests below are about answering and isolation, so they start from a built
 * index the way a completed build would leave it.
 */
async function built(index: FileCaseIndex, entries: ReturnType<typeof entry>[]): Promise<void> {
  await index.rebuild(entries);
}

async function withRoot(run: (root: string) => Promise<void>) {
  const root = await mkdtemp(resolve(tmpdir(), "case-index-"));
  try {
    await run(root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

test("an index answers within one scope and never across scopes", async () => {
  await withRoot(async (root) => {
    const index = new FileCaseIndex(root);
    // The same case id in two scopes: one import, two copies, one observation.
    await built(index, [entry("project:p1", "case-a", "清洗 deduplicate")]);
    await built(index, [entry("snapshot:op1", "case-a", "清洗 deduplicate")]);
    await built(index, [entry("snapshot:op2", "case-a", "完全不同")]);

    const first = await index.search({ scopeId: "project:p1", terms: ["清洗"], limit: 10 });
    assert.deepEqual(first.map((hit) => hit.caseId), ["case-a"]);
    const other = await index.search({ scopeId: "snapshot:op2", terms: ["清洗"], limit: 10 });
    assert.deepEqual(other, [], "a scope must not be answered from another scope's entry");
    assert.deepEqual(await index.search({ scopeId: "snapshot:nothing", terms: ["清洗"], limit: 10 }), []);

    // Removing one scope leaves the others alone.
    await index.remove("snapshot:op1");
    assert.deepEqual(await index.search({ scopeId: "snapshot:op1", terms: ["清洗"], limit: 10 }), []);
    assert.equal((await index.search({ scopeId: "project:p1", terms: ["清洗"], limit: 10 })).length, 1);
  });
});

test("hits keep the keyword path's ordering and report the terms that matched", async () => {
  await withRoot(async (root) => {
    const index = new FileCaseIndex(root);
    await built(index, [
      entry("project:p1", "one", "清洗"),
      entry("project:p1", "two", "清洗 deduplicate"),
      entry("project:p1", "three", "unrelated"),
    ]);
    const hits = await index.search({ scopeId: "project:p1", terms: ["清洗", "deduplicate"], limit: 5 });
    assert.deepEqual(hits, [
      { caseId: "two", matches: ["清洗", "deduplicate"] },
      { caseId: "one", matches: ["清洗"] },
    ]);
    // An empty query lists the scope rather than matching nothing.
    assert.equal((await index.search({ scopeId: "project:p1", terms: [], limit: 5 })).length, 3);
    // The page is bounded.
    assert.equal((await index.search({ scopeId: "project:p1", terms: [], limit: 2 })).length, 2);
  });
});

test("an index survives a restart, and a rebuild replaces it rather than adding to it", async () => {
  await withRoot(async (root) => {
    const first = new FileCaseIndex(root);
    await built(first, [entry("project:p1", "kept", "清洗")]);
    // A fresh instance over the same root reads what the first one wrote.
    const reopened = new FileCaseIndex(root);
    const loaded = await reopened.search({ scopeId: "project:p1", terms: ["清洗"], limit: 5 });
    assert.deepEqual(loaded.map((hit) => hit.caseId), ["kept"]);

    // Rebuilding from the cases is the only supported way back, so it must clear
    // what an older build left behind.
    await reopened.rebuild([entry("project:p1", "rebuilt", "清洗")]);
    assert.deepEqual((await reopened.search({ scopeId: "project:p1", terms: ["清洗"], limit: 5 }))
      .map((hit) => hit.caseId), ["rebuilt"]);
    assert.equal(await reopened.state("project:p1", "kept"), undefined);
    assert.equal(await reopened.state("project:p1", "rebuilt"), "ready");
  });
});

test("a corrupt index file costs a rebuild, never the cases it described", async () => {
  await withRoot(async (root) => {
    const index = new FileCaseIndex(root);
    await built(index, [entry("project:p1", "case-a", "清洗")]);
    // Corrupt every stored scope file behind the index's back.
    const dir = resolve(root, "case-index");
    for (const file of await readdir(dir)) await writeFile(resolve(dir, file), "{ not json");

    const reopened = new FileCaseIndex(root);
    assert.deepEqual(await reopened.search({ scopeId: "project:p1", terms: ["清洗"], limit: 5 }), []);
    // And it recovers by rebuilding rather than staying broken.
    await reopened.rebuild([entry("project:p1", "case-a", "清洗")]);
    assert.equal(await reopened.state("project:p1", "case-a"), "ready");
  });
});

test("a switched-off index reports why and answers nothing, without failing a caller", async () => {
  const service = new CaseIndexService(new DisabledCaseIndex("switched off"));
  assert.equal(service.enabled, false);
  assert.equal(await service.search({ scopeId: "project:p1", terms: ["清洗"], limit: 5 }), undefined);
  assert.equal(service.unavailable, "switched off");
  const stats = await service.stats();
  assert.equal(stats.enabled, false);
  assert.equal(stats.unavailable, "switched off");
  // Writes are accepted and dropped, so a caller needs no branch of its own.
  await service.index([entry("project:p1", "case-a", "清洗")]);
  await service.forget("project:p1");
});

test("a backend that throws degrades the service instead of failing the request", async () => {
  const broken = new FileCaseIndex("unused");
  // Every write and read fails, as a full disk or a revoked mount would.
  broken.put = async () => { throw new Error("disk full"); };
  broken.search = async () => { throw new Error("disk full"); };
  broken.stats = async () => { throw new Error("disk full"); };
  const service = new CaseIndexService(broken);

  await service.index([entry("project:p1", "case-a", "清洗")]);
  assert.equal(service.unavailable, "disk full");
  // Recall treats this as "no narrowing", which falls back to reading the cases.
  assert.equal(await service.search({ scopeId: "project:p1", terms: ["清洗"], limit: 5 }), undefined);
  const stats = await service.stats();
  assert.equal(stats.unavailable, "disk full");

  // Once the backend answers again the degradation clears.
  broken.put = async () => {};
  await service.index([entry("project:p1", "case-a", "清洗")]);
  assert.equal(service.unavailable, undefined);
});

test("a save becomes ready on its own, and the status reports each step", async () => {
  await withRoot(async (root) => {
    // Without the automatic build, an entry stays queued exactly as a save leaves it.
    const queued = new CaseIndexService(new FileCaseIndex(root), { automaticBuild: false });
    await queued.index([entry("project:p1", "case-a", "清洗")]);
    const waiting = await queued.scopeStatus("project:p1");
    assert.deepEqual(waiting.counts, { pending: 1, building: 0, ready: 0, failed: 0 });
    // A pending entry is not an answer, and not an error either.
    assert.deepEqual(await queued.search({ scopeId: "project:p1", terms: ["清洗"], limit: 5 }), []);

    // The retry entry point is what finishes it.
    const retried = await queued.retry("project:p1");
    assert.equal(retried.ready, 1);
    assert.equal(retried.failed, 0);
    const done = await queued.scopeStatus("project:p1");
    assert.deepEqual(done.counts, { pending: 0, building: 0, ready: 1, failed: 0 });
    const readyHits = await queued.search({ scopeId: "project:p1", terms: ["清洗"], limit: 5 });
    assert.ok(readyHits);
    assert.equal(readyHits.length, 1);
  });
});

test("a build that fails leaves a retryable entry with its reason", async () => {
  await withRoot(async (root) => {
    const backend = new FileCaseIndex(root);
    const service = new CaseIndexService(backend, { automaticBuild: false });
    await service.index([entry("project:p1", "case-a", "清洗")]);

    // The step that moves an entry to ready is where a real backend would embed
    // text or call a service; failing there must not lose the entry.
    const original = backend.mark.bind(backend);
    let broken = true;
    backend.mark = async (scopeId, caseId, state, error) => {
      if (broken && state === "ready") throw new Error("embedder unavailable");
      return original(scopeId, caseId, state, error);
    };
    const failedAttempt = await service.retry("project:p1");
    assert.equal(failedAttempt.unavailable, "embedder unavailable");
    // The entry is still there and still not ready, so recall ignores it and a
    // later retry can pick it up.
    const status = await service.scopeStatus("project:p1");
    assert.equal(status.counts.ready, 0);
    assert.equal(status.counts.failed, 1);
    // The reason travels with the entry, which is what the status surface shows.
    assert.equal(status.entries[0]!.error, "embedder unavailable");

    // With the fault gone the same entry reaches ready.
    broken = false;
    const recovered = await service.retry("project:p1");
    assert.equal(recovered.failed, 0);
    assert.equal((await backend.scopeStatus("project:p1")).counts.ready, 1);
  });
});

test("status and retry answer a switched-off index without pretending it worked", async () => {
  const service = new CaseIndexService(new DisabledCaseIndex("off"));
  const status = await service.scopeStatus("project:p1");
  assert.deepEqual(status.counts, { pending: 0, building: 0, ready: 0, failed: 0 });
  assert.equal(status.unavailable, "off");
  const retried = await service.retry("project:p1");
  assert.equal(retried.attempted, 0);
  assert.equal(retried.unavailable, "off");
});
