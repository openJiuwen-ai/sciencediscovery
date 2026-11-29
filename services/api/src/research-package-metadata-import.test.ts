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
import { gunzipSync, gzipSync } from "node:zlib";
import { createTest } from "../../../test/support/tagged/compat.mjs";
const { test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64"] });
import { createResearchPackage, importResearchPackageStreamed } from "@sciencediscovery/research-package";
import {
  RESEARCH_PACKAGE_METADATA_TOO_LARGE_CODE,
  researchPackageRefusal,
} from "./http/research-package-refusal.js";

const IMPORT_PATH = "/api/projects/p/research-package/import";
/** The importer's own 64 MiB metadata bound. Spelled here rather than imported so
 *  this test compiles on `main`: the exported constant arrives with the export-side
 *  PR (#1579), and a regression pin must be able to run without it. */
const METADATA_BOUND = 64 * 1024 * 1024;
const TAR_BLOCK = 512;

async function* one(bytes: Uint8Array): AsyncIterable<Uint8Array> {
  yield bytes;
}

/** The archive's entries, in order, so one of them can be grown past the bound. */
function tarEntries(raw: Uint8Array): Array<{ path: string; bytes: Buffer }> {
  const entries: Array<{ path: string; bytes: Buffer }> = [];
  let offset = 0;
  while (offset + TAR_BLOCK <= raw.byteLength) {
    const header = Buffer.from(raw.subarray(offset, offset + TAR_BLOCK));
    if (header.every((byte) => byte === 0)) break;
    const path = header.subarray(0, 100).toString("utf8").replace(/\0.*$/u, "");
    const size = Number.parseInt(header.subarray(124, 136).toString("ascii").replace(/\0.*$/u, "").trim(), 8);
    assert.ok(Number.isSafeInteger(size) && size >= 0, `unreadable tar header for ${path}`);
    entries.push({ path, bytes: Buffer.from(raw.subarray(offset + TAR_BLOCK, offset + TAR_BLOCK + size)) });
    offset += TAR_BLOCK + Math.ceil(size / TAR_BLOCK) * TAR_BLOCK;
  }
  return entries;
}

/** The same tar layout the writer produces: header, payload, block padding, then
 *  two zero blocks. Rebuilt here because the writer is exactly what must not take
 *  part in this fixture once the export bound exists. */
function tarArchive(entries: ReadonlyArray<{ path: string; bytes: Buffer }>): Buffer {
  const parts: Buffer[] = [];
  for (const entry of entries) {
    const header = Buffer.alloc(TAR_BLOCK);
    header.write(entry.path, 0, "utf8");
    const octal = (offset: number, length: number, value: number) => {
      header.write((value.toString(8).padStart(length - 1, "0") + "\0").slice(-length), offset, length, "ascii");
    };
    octal(100, 8, 0o644); octal(108, 8, 0); octal(116, 8, 0);
    octal(124, 12, entry.bytes.byteLength); octal(136, 12, 0);
    header.fill(0x20, 148, 156); header[156] = 0;
    header.write("ustar\0", 257, "ascii"); header.write("00", 263, "ascii");
    let checksum = 0;
    for (const byte of header) checksum += byte;
    octal(148, 8, checksum);
    parts.push(header, entry.bytes);
    const padding = (TAR_BLOCK - (entry.bytes.byteLength % TAR_BLOCK)) % TAR_BLOCK;
    if (padding) parts.push(Buffer.alloc(padding));
  }
  parts.push(Buffer.alloc(TAR_BLOCK * 2));
  return gzipSync(Buffer.concat(parts), { level: 6 });
}

/** A package the importer must refuse: a real one from the writer, with its
 *  `records.json` grown past the bound. It is built this way so the fixture does
 *  not go through a writer that carries the same bound - once the export side
 *  refuses an over-bound package, asking it to produce one would fail here
 *  instead of exercising the importer. The manifest is left as the writer made it:
 *  the importer stops on the entry size, before the inventory is checked. */
function overBoundPackage(): Uint8Array {
  const { bytes } = createResearchPackage({
    source: { projectId: "p", title: "over" },
    records: { sessions: [] },
  });
  const entries = tarEntries(gunzipSync(bytes));
  const records = entries.find((entry) => entry.path === "records.json");
  assert.ok(records, "the writer must emit records.json");
  records.bytes = Buffer.from(`{"sessions":[{"blob":"${"a".repeat(METADATA_BOUND + 1)}"}]}`);
  assert.ok(records.bytes.byteLength > METADATA_BOUND);
  // The fixture writes its own headers now, so it has to say so when it stops
  // reproducing the writer's entry set: a path past the 100-byte name field would be
  // truncated here and then read as "the importer refuses a good package" instead.
  const archive = tarArchive(entries);
  assert.deepEqual(
    tarEntries(gunzipSync(archive)).map((entry) => entry.path),
    entries.map((entry) => entry.path),
    "the fixture reproduces the writer's entry set",
  );
  return archive;
}

async function objectDirectory(): Promise<string> {
  return await mkdtemp(resolve(tmpdir(), "rp-metadata-"));
}

test("a package whose records.json is over the bound answers 4xx, not 500", async () => {
  // The reported case (#1539): a complete export with the full trajectory writes a
  // records.json the same build cannot read back. The streamed importer is the
  // reader the inspect/import routes use, and the refusal has to be a 4xx.
  const bytes = overBoundPackage();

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
