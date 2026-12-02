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

import { MAX_SEARCHABLE_ARTIFACT_BYTES, artifactSearchability } from "./searchability.js";

test("a small text artifact is searched", () => {
  assert.deepEqual(artifactSearchability({ bytes: 1_024, name: "notes.md" }), { searchable: true });
  assert.deepEqual(artifactSearchability({ bytes: 1_024, mime: "text/plain", name: "notes.md" }), { searchable: true });
});

test("a code artifact is searched: the extension carries the type", () => {
  assert.deepEqual(artifactSearchability({ bytes: 4_000, name: "analysis.py" }), { searchable: true });
  assert.deepEqual(artifactSearchability({ bytes: 4_000, mime: "text/x-python", name: "analysis.py" }), { searchable: true });
  assert.deepEqual(artifactSearchability({ bytes: 4_000, name: "metrics.json" }), { searchable: true });
});

test("a structured type is text even when it is not text/*", () => {
  assert.deepEqual(artifactSearchability({ bytes: 900, mime: "application/json", name: "result.json" }), { searchable: true });
  assert.deepEqual(artifactSearchability({ bytes: 900, mime: "application/vnd.api+json", name: "result" }), { searchable: true });
  assert.deepEqual(artifactSearchability({ bytes: 900, mime: "image/svg+xml", name: "plot.svg" }), { searchable: true });
});

test("an image, archive or document is binary whatever its size", () => {
  assert.deepEqual(artifactSearchability({ bytes: 2_000, name: "plot.png" }), { searchable: false, reason: "binary" });
  assert.deepEqual(
    artifactSearchability({ bytes: 2_000, mime: "application/pdf", name: "paper.pdf" }),
    { searchable: false, reason: "binary" },
  );
  assert.deepEqual(artifactSearchability({ bytes: 2_000, name: "bundle.zip" }), { searchable: false, reason: "binary" });
  assert.deepEqual(artifactSearchability({ bytes: 2_000, name: "book.xlsx" }), { searchable: false, reason: "binary" });
  assert.deepEqual(
    artifactSearchability({ bytes: 1_000, mime: "font/woff2", name: "font" }),
    { searchable: false, reason: "binary" },
    "a font type is binary even without an extension to read",
  );
});

test("a binary over the size cap still reports the type, not the size", () => {
  // The type decides first: the body is not text, so its length is not the point.
  assert.deepEqual(
    artifactSearchability({ bytes: MAX_SEARCHABLE_ARTIFACT_BYTES * 3, name: "scan.png" }),
    { searchable: false, reason: "binary" },
  );
});

test("a text artifact over the size cap is found by name only", () => {
  assert.deepEqual(
    artifactSearchability({ bytes: MAX_SEARCHABLE_ARTIFACT_BYTES + 1, name: "log.md" }),
    { searchable: false, reason: "too_large" },
  );
  assert.deepEqual(
    artifactSearchability({ bytes: MAX_SEARCHABLE_ARTIFACT_BYTES, name: "log.md" }),
    { searchable: true },
    "exactly at the cap is still read",
  );
});

test("a name and type that say nothing are not guessed at", () => {
  assert.deepEqual(artifactSearchability({ bytes: 500, name: "blob.dat" }), { searchable: false, reason: "not_text" });
  assert.deepEqual(artifactSearchability({ bytes: 500, name: "no-extension" }), { searchable: false, reason: "not_text" });
  assert.deepEqual(
    artifactSearchability({ bytes: 500, mime: "application/octet-stream", name: "payload" }),
    { searchable: false, reason: "binary" },
    "an unknown binary type outranks a guessy extension",
  );
});

test("the extension is a fallback, so an unhelpful type does not hide a text file", () => {
  assert.deepEqual(
    artifactSearchability({ bytes: 500, mime: "application/octet-stream", name: "readme.md" }),
    { searchable: false, reason: "binary" },
    "the explicit binary type wins over the extension",
  );
  assert.deepEqual(
    artifactSearchability({ bytes: 500, mime: "application/x-custom-thing", name: "readme.md" }),
    { searchable: true },
    "an unrecognised type falls through to the extension",
  );
});

test("a dot file or a trailing dot has no extension to read", () => {
  assert.deepEqual(artifactSearchability({ bytes: 10, name: ".env" }), { searchable: false, reason: "not_text" });
  assert.deepEqual(artifactSearchability({ bytes: 10, name: "notes." }), { searchable: false, reason: "not_text" });
});
