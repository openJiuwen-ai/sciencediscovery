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

test("the store's untyped mime is not a binary verdict, so code and logs stay searchable", () => {
  // `artifactMediaType` returns application/octet-stream for every extension
  // outside its map — `.py`, `.log`, `.yml` and most config formats — so treating
  // it as binary would hide the ordinary way a session creates a script.
  for (const name of ["analysis.py", "run.log", "config.yml", "query.sql", "setup.toml", "chart.xml", "data.jsonl"]) {
    assert.deepEqual(
      artifactSearchability({ bytes: 4_000, mime: "application/octet-stream", name }),
      { searchable: true },
      `${name} is text despite the untyped mime`,
    );
  }
});

test("a structured type is text even when it is not text/*", () => {
  assert.deepEqual(artifactSearchability({ bytes: 900, mime: "application/json", name: "result.json" }), { searchable: true });
  assert.deepEqual(artifactSearchability({ bytes: 900, mime: "application/vnd.api+json", name: "result" }), { searchable: true });
  assert.deepEqual(artifactSearchability({ bytes: 900, mime: "image/svg+xml", name: "plot.svg" }), { searchable: true });
});

test("a media type with parameters is read by its type, not rejected for the parameter", () => {
  assert.deepEqual(
    artifactSearchability({ bytes: 900, mime: "image/svg+xml; charset=utf-8", name: "plot" }),
    { searchable: true },
    "a parameter must not turn a text type into a binary family match",
  );
  assert.deepEqual(artifactSearchability({ bytes: 900, mime: "application/json; charset=utf-8", name: "result" }), { searchable: true });
  assert.deepEqual(artifactSearchability({ bytes: 900, mime: "text/plain; charset=utf-8", name: "notes" }), { searchable: true });
});

test("the repository's structural formats are text", () => {
  for (const entry of [
    { mime: "chemical/x-cif", name: "structure" },
    { mime: "chemical/x-pdb", name: "protein" },
    { name: "crystal.cif" },
    { name: "ligand.sdf" },
    { name: "frame.xyz" },
  ]) {
    assert.deepEqual(artifactSearchability({ bytes: 2_000, ...entry }), { searchable: true }, `${entry.name} is text`);
  }
});

test("an image, archive, document or font is binary whatever its size", () => {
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
    { searchable: false, reason: "not_text" },
    "an untyped mime with no extension to fall back on stays unread",
  );
});

test("an explicit text or binary type outranks the extension", () => {
  assert.deepEqual(
    artifactSearchability({ bytes: 500, mime: "font/woff2", name: "readme.md" }),
    { searchable: false, reason: "binary" },
    "the explicit binary type wins over a text extension",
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
