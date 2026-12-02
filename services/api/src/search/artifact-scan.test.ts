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

import { createTest } from "../../../../test/support/tagged/compat.mjs";
const { test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64"] });
import assert from "node:assert/strict";

import { scanArtifacts, type ArtifactScanCandidate } from "./artifact-scan.js";

/** A store whose bodies are looked up by hash; `reads` records what the scan
 *  actually opened, and a hash listed in `broken` throws like a corrupt object. */
function casOf(bodies: Record<string, string | Buffer>, broken: string[] = []) {
  const reads: string[] = [];
  return {
    reads,
    async *stream(hash: string) {
      reads.push(hash);
      if (broken.includes(hash)) throw Object.assign(new Error("hash mismatch"), { code: "EIO" });
      const body = bodies[hash];
      if (body === undefined) {
        throw Object.assign(new Error("CAS object not found"), { code: "ENOENT" });
      }
      yield Buffer.isBuffer(body) ? body : Buffer.from(body, "utf8");
    },
  };
}

function candidate(id: string, name: string, overrides: Partial<ArtifactScanCandidate> = {}): ArtifactScanCandidate {
  return { bytes: 100, hash: `hash-${id}`, id, name, ...overrides };
}

test("a name hit is reported without reading the body", async () => {
  const cas = casOf({ "hash-a": "never read" });
  const result = await scanArtifacts(cas, [candidate("a", "membrane-runs.csv")], "membrane");
  assert.deepEqual(result.hits, [{ id: "a", matched: "name" }]);
  assert.equal(cas.reads.length, 0, "the body stays closed");
  assert.equal(result.read, 0);
});

test("name hits come first even when a content hit was earlier in the candidate list", async () => {
  // The result list relies on this order, so it is pinned rather than incidental.
  const cas = casOf({ "hash-content": "the needle lives here", "hash-name": "unread" });
  const result = await scanArtifacts(cas, [
    candidate("content", "notes.md"),
    candidate("name", "needle-summary.md"),
  ], "needle");
  assert.deepEqual(result.hits.map((hit) => [hit.id, hit.matched]), [["name", "name"], ["content", "content"]]);
  assert.deepEqual(cas.reads, ["hash-content"]);
});

test("a content hit carries the line it was found on", async () => {
  const cas = casOf({ "hash-b": "first line\nmembrane pressure rose 8%\nlast line" });
  const result = await scanArtifacts(cas, [candidate("b", "notes.md")], "pressure");
  assert.deepEqual(result.hits, [{ id: "b", matched: "content", snippet: "membrane pressure rose 8%" }]);
  assert.deepEqual(cas.reads, ["hash-b"]);
});

test("one artifact that matches by name and by content is reported once, as a name hit", async () => {
  const cas = casOf({ "hash-c": "the membrane pressure is in here" });
  const result = await scanArtifacts(cas, [candidate("c", "membrane-summary.md")], "membrane");
  assert.deepEqual(result.hits, [{ id: "c", matched: "name" }]);
  assert.equal(cas.reads.length, 0);
});

test("binary and oversized artifacts are counted as skipped, not read", async () => {
  const cas = casOf({ "hash-img": "x", "hash-big": "y" });
  const result = await scanArtifacts(cas, [
    candidate("img", "plot.png"),
    candidate("big", "all.md", { bytes: 4 * 1024 * 1024 }),
  ], "needle");
  assert.deepEqual(result.hits, []);
  assert.equal(cas.reads.length, 0);
  assert.equal(result.skipped.binary, 1);
  assert.equal(result.skipped.too_large, 1);
});

test("a zero-byte artifact costs nothing and does not stop the scan", async () => {
  const cas = casOf({ "hash-empty": "", "hash-real": "a needle here" });
  const result = await scanArtifacts(cas, [
    candidate("empty", "empty.md", { bytes: 0 }),
    candidate("real", "real.md"),
  ], "needle");
  assert.deepEqual(result.hits.map((hit) => hit.id), ["real"]);
  assert.equal(result.skipped.empty, 1);
  assert.equal(result.chargedBytes, 13, "only the real body's 13 bytes are charged");
  assert.equal(result.read, 1);
  assert.equal(result.truncated, false);
});

test("a missing object is counted, charged nothing, and the scan continues", async () => {
  const result = await scanArtifacts(casOf({ "hash-real": "a needle here" }), [
    candidate("gone", "gone.md"),
    candidate("real", "real.md"),
  ], "needle");
  assert.deepEqual(result.hits.map((hit) => hit.id), ["real"]);
  assert.equal(result.skipped.missing, 1);
  assert.equal(result.read, 1, "the miss is not counted as a body read");
  assert.equal(result.chargedBytes, 13);
});

test("an unreadable object does not sink the query", async () => {
  const cas = casOf({ "hash-real": "a needle here" }, ["hash-broken"]);
  const result = await scanArtifacts(cas, [
    candidate("broken", "broken.md"),
    candidate("real", "real.md"),
  ], "needle");
  assert.deepEqual(result.hits.map((hit) => hit.id), ["real"]);
  assert.equal(result.skipped.unreadable, 1);
});

test("a body read only in part is reported as truncated and counted as capped", async () => {
  const body = `${"x".repeat(200)}needle-tail${"y".repeat(200)}`;
  const cas = casOf({ "hash-big": body });
  const result = await scanArtifacts(cas, [candidate("big", "big.md", { bytes: body.length })], "needle-tail", { maxBytes: 100 });
  assert.deepEqual(result.hits, []);
  assert.equal(result.truncated, true, "a miss past the cut must not read as a complete answer");
  assert.equal(result.skipped.capped, 1);
  assert.equal(result.chargedBytes, 100, "charged the bytes actually read");
});

test("the artifact budget stops the scan and says so", async () => {
  const cas = casOf({ "hash-1": "needle one", "hash-2": "needle two", "hash-3": "needle three" });
  const result = await scanArtifacts(cas, [
    candidate("1", "one.md"),
    candidate("2", "two.md"),
    candidate("3", "three.md"),
  ], "needle", { maxArtifacts: 2 });
  assert.equal(result.read, 2);
  assert.equal(result.truncated, true);
  assert.equal(result.skipped.budget, 1);
  assert.deepEqual(result.hits.map((hit) => hit.id), ["1", "2"]);
});

test("the byte budget charges what was read, not the catalog row", async () => {
  const cas = casOf({ "hash-1": "needle one", "hash-2": "needle two", "hash-3": "needle three" });
  const result = await scanArtifacts(cas, [
    candidate("1", "one.md", { bytes: 1000 }),
    candidate("2", "two.md", { bytes: 1000 }),
    candidate("3", "three.md", { bytes: 1000 }),
  ], "needle", { maxBytes: 25 });
  assert.deepEqual(result.hits.map((hit) => hit.id), ["1", "2"]);
  assert.equal(result.chargedBytes, 25, "two 10-byte bodies and a 5-byte window, not the catalog rows");
  assert.equal(result.truncated, true);
  assert.equal(result.skipped.capped, 1);
});

test("a budget that is not a non-negative finite number is refused", async () => {
  for (const options of [{ maxBytes: Number.NaN }, { maxArtifacts: Number.POSITIVE_INFINITY }, { maxBytes: -1 }]) {
    await assert.rejects(
      () => scanArtifacts(casOf({ "hash-a": "needle" }), [candidate("a", "a.md")], "needle", options),
      /non-negative finite number/u,
    );
  }
});

test("a repeated id is scanned once", async () => {
  const cas = casOf({ "hash-a": "needle" });
  const result = await scanArtifacts(cas, [candidate("a", "one.md"), candidate("a", "one.md")], "needle");
  assert.equal(result.hits.length, 1);
  assert.equal(cas.reads.length, 1);
});

test("a body that is not UTF-8 is counted as not text", async () => {
  const result = await scanArtifacts(casOf({ "hash-bin": Buffer.from([0xff, 0x00, 0xfe]) }), [candidate("bin", "data.txt")], "needle");
  assert.deepEqual(result.hits, []);
  assert.equal(result.skipped.not_text, 1);
});

test("an empty query matches every candidate by name", async () => {
  const cas = casOf({ "hash-a": "x" });
  const result = await scanArtifacts(cas, [candidate("a", "one.md"), candidate("b", "two.md")], "  ");
  assert.deepEqual(result.hits.map((hit) => hit.matched), ["name", "name"]);
  assert.equal(cas.reads.length, 0);
});
