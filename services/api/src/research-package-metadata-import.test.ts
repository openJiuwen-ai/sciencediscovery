// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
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
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { createTest } from "../../../test/support/tagged/compat.mjs";
const { test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64"] });
import { createResearchPackage, importResearchPackageStreamed, jsonByteLength } from "@sciencediscovery/research-package";
import {
  RESEARCH_PACKAGE_METADATA_TOO_LARGE_CODE,
  researchPackageRefusal,
} from "./http/research-package-refusal.js";

const IMPORT_PATH = "/api/projects/p/research-package/import";
/** The importer's own 64 MiB metadata bound. Spelled here rather than imported so
 *  this test compiles on `main`: the exported constant arrives with the export-side
 *  PR (#1573), and a regression pin must be able to run without it. */
const METADATA_BOUND = 64 * 1024 * 1024;

async function* one(bytes: Uint8Array): AsyncIterable<Uint8Array> {
  yield bytes;
}

async function objectDirectory(): Promise<string> {
  return await mkdtemp(resolve(tmpdir(), "rp-metadata-"));
}

test("a package whose records.json is over the bound answers 4xx, not 500", async () => {
  // The reported case (#1539): a complete export with the full trajectory writes a
  // records.json the same build cannot read back. The streamed importer is the
  // reader the inspect/import routes use, and the refusal has to be a 4xx.
  const records = { sessions: [{ blob: "a".repeat(METADATA_BOUND + 1) }] };
  assert.ok(jsonByteLength(records) > METADATA_BOUND);
  const { bytes } = createResearchPackage({ source: { projectId: "p", title: "over" }, records });

  const dir = await objectDirectory();
  try {
    let caught: unknown;
    await importResearchPackageStreamed(one(bytes), { objectDirectory: dir }).catch((error: unknown) => {
      caught = error;
    });
    assert.ok(caught instanceof Error, "the streamed importer must refuse an over-bound records entry");
    assert.match(caught.message, /metadata entry is too large/u);

    // This is the mapper the inspect and import routes run every error through
    // (services/api/src/http/index.ts), so its verdict is the status the client sees.
    const refusal = researchPackageRefusal(caught, IMPORT_PATH);
    assert.ok(refusal, "the refusal must be classified, or the route answers 500");
    assert.equal(refusal.status, 413);
    // Pinned through the constant, so the import side follows #1579's rename to
    // `RESEARCH_PACKAGE_METADATA_TOO_LARGE` instead of breaking on it.
    assert.equal(refusal.code, RESEARCH_PACKAGE_METADATA_TOO_LARGE_CODE);
    assert.ok(refusal.status < 500, "an unimportable input is the caller's, not the server's");
  } finally {
    await rm(dir, { force: true, recursive: true });
  }
});

test("a package inside the bound still imports, and nothing else becomes a 4xx", async () => {
  const records = { sessions: [{ blob: "a".repeat(4096) }] };
  const { bytes } = createResearchPackage({ source: { projectId: "p", title: "ok" }, records });

  const dir = await objectDirectory();
  try {
    const imported = await importResearchPackageStreamed(one(bytes), { objectDirectory: dir });
    assert.ok(imported.receipt.importedRecordBytes > 0);
    assert.ok(imported.receipt.importedRecordBytes < METADATA_BOUND);
    // The control for the mapping: an error this refusal does not name stays a 500.
    assert.equal(researchPackageRefusal(new Error("something else broke"), IMPORT_PATH), undefined);
  } finally {
    await rm(dir, { force: true, recursive: true });
  }
});
