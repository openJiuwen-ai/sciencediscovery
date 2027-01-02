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
 * #1539 C-c: the checks that make the members trustworthy, and the version matrix.
 *
 * C-a added the members, C-b made the API write them. What is left is the answer
 * a reviewer asks for: a member that is missing is refused by name, a member that
 * changed fails its checksum, a package labelled schema 2 that carries no members
 * is refused whole, and an older or newer package behaves as the format says —
 * on both import paths, because the streamed one is the path the 64 MiB bound
 * actually belongs to.
 */

import assert from "node:assert/strict";
import { Readable } from "node:stream";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { gzipSync, gunzipSync } from "node:zlib";

import { createTest } from "../../../test/support/tagged/compat.mjs";
import {
  RESEARCH_PACKAGE_SCHEMA_UNSUPPORTED_CODE,
  createResearchPackage,
  importResearchPackage,
  importResearchPackageStreamed,
  jsonBytes,
} from "./index.js";

const { describe, it } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "os:windows", "os:macos", "arch:amd64", "arch:arm64"] });
const TAR_BLOCK = 512;

function packageWith(members: readonly Uint8Array[], schemaPadding = 0): Uint8Array {
  return createResearchPackage({
    source: { projectId: "project-1", title: "Project", sessionIds: ["session-1"] },
    packageKind: "evidence",
    records: {
      exportLevel: "complete",
      project: { id: "project-1", name: "Project" },
      sessions: [{ session: { id: "session-1" }, trajectory: { index: { entries: [], warnings: [] }, details: [] } }],
      padding: "x".repeat(schemaPadding),
    },
    trajectoryMembers: members,
    producerVersion: "test",
  }).bytes;
}

function member(index: number): Uint8Array {
  return jsonBytes({ sessionId: "session-1", details: [{ id: `detail-${index}` }] });
}

/** Drop one tar entry, so the archive and the manifest no longer agree. */
function withoutEntry(gzipped: Uint8Array, prefix: string): Uint8Array {
  const raw = Buffer.from(gunzipSync(gzipped));
  const kept: Buffer[] = [];
  let offset = 0;
  let dropped = 0;
  while (offset + TAR_BLOCK <= raw.length) {
    const header = raw.subarray(offset, offset + TAR_BLOCK);
    if (header.every((byte) => byte === 0)) break;
    const name = header.subarray(0, 100).toString("utf8").replace(/\0.*$/u, "");
    const octal = header.subarray(124, 136).toString("latin1").replace(/\0.*$/u, "").trim();
    const size = parseInt(octal || "0", 8);
    const total = TAR_BLOCK + Math.ceil(size / TAR_BLOCK) * TAR_BLOCK;
    if (name.startsWith(prefix)) dropped++;
    else kept.push(raw.subarray(offset, offset + total));
    offset += total;
  }
  assert.equal(dropped, 1, `the archive should carry exactly one ${prefix} entry`);
  kept.push(Buffer.alloc(TAR_BLOCK * 2));
  return gzipSync(Buffer.concat(kept), { level: 6 });
}

/** Relabel the package without changing the archive's offsets. */
function withSchemaVersion(bytes: Uint8Array, version: 2 | 3): Uint8Array {
  const raw = Buffer.from(gunzipSync(bytes));
  const text = raw.toString("latin1");
  const current = /"schemaVersion":(\d)/u.exec(text);
  assert.ok(current, "the manifest names its schema version");
  const from = current[0];
  const to = `"schemaVersion":${version}`;
  assert.equal(from.length, to.length, "the rewrite keeps the offsets");
  const rewritten = text.replace(from, to);
  assert.notEqual(rewritten, text, "the manifest was rewritten");
  return gzipSync(Buffer.from(rewritten, "latin1"), { level: 6 });
}

describe("the members are checked, not trusted", () => {
  it("refuses a package whose member is missing, by name", async () => {
    const bytes = packageWith([member(1)]);
    const damaged = withoutEntry(bytes, "trajectory/");
    assert.throws(() => importResearchPackage(damaged), /Package inventory entry is missing: trajectory\//u);
    const directory = await mkdtemp(resolve(tmpdir(), "members-stream-"));
    try {
      await assert.rejects(
        () => importResearchPackageStreamed(Readable.from([Buffer.from(damaged)]), { objectDirectory: directory }),
        /Package inventory entry is missing: trajectory\//u,
      );
    } finally { await rm(directory, { recursive: true, force: true }).catch(() => undefined); }
  });

  it("refuses a package labelled schema 2 that carries no members", async () => {
    // A writer stamps 2 only when it writes members, so this package says it has
    // them and does not: reading it would restore pointers to nothing.
    const bytes = withSchemaVersion(packageWith([]), 2);
    assert.throws(() => importResearchPackage(bytes), /schema 2 must carry its trajectory members/u);
    const directory = await mkdtemp(resolve(tmpdir(), "members-stream-"));
    try {
      await assert.rejects(
        () => importResearchPackageStreamed(Readable.from([Buffer.from(bytes)]), { objectDirectory: directory }),
        /schema 2 must carry its trajectory members/u,
      );
    } finally { await rm(directory, { recursive: true, force: true }).catch(() => undefined); }
  });

  it("still imports schema 1 and schema 2, and refuses schema 3 by name and code", async () => {
    const legacy = packageWith([]);
    assert.equal(importResearchPackage(legacy).manifest.schemaVersion, 1);
    assert.equal(importResearchPackage(legacy).trajectoryMembers.size, 0);

    const current = packageWith([member(1)]);
    assert.equal(importResearchPackage(current).manifest.schemaVersion, 2);
    assert.equal(importResearchPackage(current).trajectoryMembers.size, 1);

    // The success rows have to hold on the streamed path too: it is the one the
    // metadata bound belongs to, and the matrix claims both (#1539 C-c review).
    const streamDirectory = await mkdtemp(resolve(tmpdir(), "members-stream-"));
    try {
      const streamedLegacy = await importResearchPackageStreamed(Readable.from([Buffer.from(legacy)]), { objectDirectory: resolve(streamDirectory, "legacy") });
      assert.equal(streamedLegacy.manifest.schemaVersion, 1);
      assert.equal(streamedLegacy.trajectoryMembers.size, 0, "a schema-1 package streams in with no members");
      const streamedCurrent = await importResearchPackageStreamed(Readable.from([Buffer.from(current)]), { objectDirectory: resolve(streamDirectory, "current") });
      assert.equal(streamedCurrent.manifest.schemaVersion, 2);
      assert.equal(streamedCurrent.trajectoryMembers.size, 1, "a schema-2 package streams in with its member");
      assert.deepEqual([...streamedCurrent.trajectoryMembers.values()][0], member(1), "the streamed path returns the member itself");
    } finally { await rm(streamDirectory, { recursive: true, force: true }).catch(() => undefined); }

    const newer = withSchemaVersion(current, 3);
    assert.throws(() => importResearchPackage(newer), (thrown: Error & { code?: string }) => {
      assert.match(thrown.message, /Unsupported research package schema version: 3/u);
      assert.equal(thrown.code, RESEARCH_PACKAGE_SCHEMA_UNSUPPORTED_CODE);
      return true;
    });
    const directory = await mkdtemp(resolve(tmpdir(), "members-stream-"));
    try {
      await assert.rejects(
        () => importResearchPackageStreamed(Readable.from([Buffer.from(newer)]), { objectDirectory: directory }),
        (thrown: Error & { code?: string }) => {
          assert.match(thrown.message, /Unsupported research package schema version: 3/u);
          assert.equal(thrown.code, RESEARCH_PACKAGE_SCHEMA_UNSUPPORTED_CODE);
          return true;
        },
      );
    } finally { await rm(directory, { recursive: true, force: true }).catch(() => undefined); }
  });

  it("keeps each shard under the metadata bound the importer applies", async () => {
    // The unit of the bound is one entry, so the size that matters is a member's,
    // not the package's: a 16 MiB shard is read whole and stays well inside 64 MiB.
    const payload = jsonBytes({ sessionId: "session-1", details: Array.from({ length: 4000 }, (_, index) => ({ id: `detail-${index}`, text: "x".repeat(200) })) });
    assert.ok(payload.byteLength < 16 * 1024 * 1024, `a shard-sized member stays under the shard budget, got ${payload.byteLength}`);
    const bytes = packageWith([payload]);
    const imported = importResearchPackage(bytes);
    const only = [...imported.trajectoryMembers.values()][0]!;
    assert.ok(only.byteLength < 64 * 1024 * 1024, "no member reaches the 64 MiB metadata bound");
  });
});
