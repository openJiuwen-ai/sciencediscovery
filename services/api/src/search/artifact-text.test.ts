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

import { MAX_ARTIFACT_TEXT_BYTES, readArtifactText, type ArtifactTextReader } from "./artifact-text.js";

/** A store that only streams: `streams` counts the calls, so a test can prove
 *  the body was not read twice. */
function storeOf(chunks: Buffer[], error?: NodeJS.ErrnoException): ArtifactTextReader & { streams: number } {
  const store = {
    streams: 0,
    async *stream() {
      store.streams += 1;
      if (error) throw error;
      for (const chunk of chunks) yield chunk;
    },
  };
  return store;
}

test("a small text artifact is read whole", async () => {
  const store = storeOf([Buffer.from("membrane pressure was stable", "utf8")]);
  const result = await readArtifactText(store, { hash: "h" });
  assert.deepEqual(result, { ok: true, bytesRead: 28, text: "membrane pressure was stable", truncated: false });
  assert.equal(store.streams, 1, "one stream, one read");
});

test("a body over the limit is cut at the limit and says so", async () => {
  const store = storeOf([Buffer.from("0123456789", "utf8")]);
  const result = await readArtifactText(store, { hash: "h" }, { limit: 4 });
  assert.deepEqual(result, { ok: true, bytesRead: 4, text: "0123", truncated: true });
});

test("a cut inside a multi-byte character moves back to the character boundary", async () => {
  // "ab€" is 5 bytes; cutting at 4 leaves the euro sign incomplete.
  const store = storeOf([Buffer.from("ab€", "utf8")]);
  const result = await readArtifactText(store, { hash: "h" }, { limit: 4 });
  assert.deepEqual(result, { ok: true, bytesRead: 4, text: "ab", truncated: true });
  assert.doesNotMatch(result.ok ? result.text : "", /�/u, "no replacement character leaks in");
});

test("a body that is exactly the limit is not truncated", async () => {
  const store = storeOf([Buffer.from("abcd", "utf8")]);
  assert.deepEqual(await readArtifactText(store, { hash: "h" }, { limit: 4 }), { ok: true, bytesRead: 4, text: "abcd", truncated: false });
});

test("one byte more than the limit is truncated", async () => {
  const store = storeOf([Buffer.from("abcde", "utf8")]);
  assert.deepEqual(await readArtifactText(store, { hash: "h" }, { limit: 4 }), { ok: true, bytesRead: 4, text: "abcd", truncated: true });
});

test("bytes that are not UTF-8 are reported, not decoded", async () => {
  const store = storeOf([Buffer.from([0xff, 0xfe, 0x00, 0x41])]);
  assert.deepEqual(await readArtifactText(store, { hash: "h" }), { ok: false, bytesRead: 4, reason: "not_text" });
});

test("an empty body is empty text", async () => {
  assert.deepEqual(await readArtifactText(storeOf([]), { hash: "h" }), { ok: true, bytesRead: 0, text: "", truncated: false });
});

test("a missing object is reported as missing", async () => {
  const error = Object.assign(new Error("CAS object not found"), { code: "ENOENT" });
  assert.deepEqual(await readArtifactText(storeOf([], error), { hash: "h" }), { ok: false, bytesRead: 0, reason: "missing" });
});

test("another store failure is not swallowed", async () => {
  const error = Object.assign(new Error("permission denied"), { code: "EACCES" });
  await assert.rejects(() => readArtifactText(storeOf([], error), { hash: "h" }), /permission denied/u);
});

test("a large body is not buffered past the default limit", async () => {
  const chunk = Buffer.alloc(1024 * 1024, 0x61);
  const store = storeOf([chunk, chunk, chunk]);
  const result = await readArtifactText(store, { hash: "h" });
  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.equal(result.bytesRead, MAX_ARTIFACT_TEXT_BYTES);
  assert.equal(result.text.length, MAX_ARTIFACT_TEXT_BYTES);
  assert.equal(result.truncated, true);
});

test("a limit that is not a positive finite number is refused", async () => {
  // `NaN` would silently report an empty body for every artifact, and
  // `Infinity` would buffer the whole object — both defeat the caller's intent.
  for (const limit of [Number.NaN, Number.POSITIVE_INFINITY, 0, -5, 0.5]) {
    await assert.rejects(
      () => readArtifactText(storeOf([Buffer.from("abc", "utf8")]), { hash: "h" }, { limit }),
      /positive finite number/u,
      `limit ${String(limit)} is refused`,
    );
  }
});

test("a limit above the ceiling is clamped to it", async () => {
  const chunk = Buffer.alloc(1024 * 1024, 0x61);
  const result = await readArtifactText(storeOf([chunk, chunk, chunk]), { hash: "h" }, { limit: MAX_ARTIFACT_TEXT_BYTES * 4 });
  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.equal(result.bytesRead, MAX_ARTIFACT_TEXT_BYTES, "the block ceiling still applies");
  assert.equal(result.text.length, MAX_ARTIFACT_TEXT_BYTES);
  assert.equal(result.truncated, true);
});
