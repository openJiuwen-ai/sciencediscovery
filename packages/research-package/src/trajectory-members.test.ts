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

import assert from "node:assert/strict";
import { createWriteStream } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { Readable } from "node:stream";
import { createTest } from "../../../test/support/tagged/compat.mjs";
import { gzipSync, gunzipSync } from "node:zlib";
import { createHash } from "node:crypto";

import {
  RESEARCH_PACKAGE_SCHEMA_UNSUPPORTED_CODE,
  createResearchPackage,
  estimateResearchPackageBytes,
  importResearchPackage,
  importResearchPackageStreamed,
  inspectResearchPackage,
  jsonBytes,
  researchPackageArchiveBytes,
  writeResearchPackage,
} from "./index.js";

const { describe, it } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "os:windows", "os:macos", "arch:amd64", "arch:arm64"] });

/** A records document of the shape the API writes, minus the trajectory detail. */
function records(sessionIds: readonly string[], padding = 0): unknown {
  return {
    exportLevel: "complete",
    project: { id: "project-1", name: "Project", settingsOverrides: undefined },
    sessions: sessionIds.map((id) => ({
      session: { id, title: `Session ${id}` },
      trajectory: { index: { entries: [], warnings: [] }, details: [], detailsPath: `trajectory/${id}.json` },
      padding: "x".repeat(padding),
    })),
  };
}

function member(value: unknown): Uint8Array {
  return jsonBytes(value);
}

function packageWith(members: readonly Uint8Array[], recordsValue: unknown = records(["session-1"])): Uint8Array {
  return createResearchPackage({
    source: { projectId: "project-1", title: "Project", sessionIds: ["session-1"] },
    packageKind: "evidence",
    records: recordsValue,
    trajectoryMembers: members,
    producerVersion: "test",
  }).bytes;
}

/** Rewrite the schema version inside a package without changing its length. */
function withSchemaVersion(bytes: Uint8Array, version: 1 | 2 | 3): Uint8Array {
  const raw = Buffer.from(gunzipSync(bytes));
  const text = raw.toString("latin1");
  const current = /"schemaVersion":(\d)/u.exec(text);
  assert.ok(current, "the manifest states its schema version");
  const from = current[0];
  const to = `"schemaVersion":${version}`;
  assert.equal(from.length, to.length, "the rewrite must keep the archive offsets");
  const rewritten = text.slice(0, current.index) + to + text.slice(current.index + from.length);
  assert.notEqual(rewritten, text, "the manifest was not rewritten");
  return gzipSync(Buffer.from(rewritten, "latin1"), { level: 6 });
}

describe("a trajectory is a member of its own", () => {
  it("keeps records.json small while the trajectory travels beside it", () => {
    const events = Array.from({ length: 4000 }, (_, index) => ({ id: `event-${index}`, text: "x".repeat(200) }));
    const details = member({ sessionId: "session-1", details: events });
    const bytes = packageWith([details]);

    const inspection = inspectResearchPackage(bytes);
    assert.equal(inspection.manifest.schemaVersion, 2);
    const recordSize = inspection.files.find((entry) => entry.kind === "records")!.sizeBytes;
    const trajectorySize = inspection.files.find((entry) => entry.kind === "trajectory")!.sizeBytes;
    assert.ok(trajectorySize > 800_000, `the member should carry the payload, got ${trajectorySize}`);
    assert.ok(recordSize < 4_096, `records.json should stay small, got ${recordSize}`);
    assert.ok(inspection.files.some((entry) => entry.path.startsWith("trajectory/") && entry.kind === "trajectory"));
  });

  it("round-trips the members unchanged", () => {
    const first = member({ sessionId: "session-1", details: [{ id: "a" }] });
    const second = member({ sessionId: "session-2", details: [{ id: "b" }] });
    const bytes = packageWith([first, second], records(["session-1", "session-2"]));

    const imported = importResearchPackage(bytes);
    assert.equal(imported.trajectoryMembers.size, 2);
    const payloads = [...imported.trajectoryMembers.values()].map((value) => Buffer.from(value).toString("utf8")).sort();
    assert.deepEqual(payloads, [Buffer.from(first).toString("utf8"), Buffer.from(second).toString("utf8")].sort());
    // The records themselves are untouched: the caller rejoins the members it needs.
    assert.equal((imported.records as { sessions: unknown[] }).sessions.length, 2);
  });

  it("lists every member in the inventory with its own checksum", () => {
    const one = member({ sessionId: "session-1", details: [] });
    const inspection = inspectResearchPackage(packageWith([one]));
    const entry = inspection.files.find((item) => item.kind === "trajectory")!;
    assert.match(entry.path, /^trajectory\/[a-f0-9]{64}\.json$/u);
    assert.equal(entry.path, `trajectory/${entry.checksum}.json`);
    assert.equal(entry.sizeBytes, one.byteLength);
  });

  it("still imports a package written with the older layout", () => {
    // No members means the writer keeps the older layout and says so: a package
    // exported without a trajectory stays readable by the build that wrote it.
    const bytes = packageWith([]);
    const imported = importResearchPackage(bytes);
    assert.equal(imported.manifest.schemaVersion, 1);
    assert.equal(imported.trajectoryMembers.size, 0);
    assert.equal((imported.records as { sessions: unknown[] }).sessions.length, 1);
  });

  it("refuses a package from a newer schema version by name and code", () => {
    const bytes = withSchemaVersion(packageWith([member({ sessionId: "session-1", details: [] })]), 3);
    assert.throws(() => importResearchPackage(bytes), (error: Error & { code?: string }) => {
      assert.match(error.message, /Unsupported research package schema version: 3/u);
      assert.equal(error.code, RESEARCH_PACKAGE_SCHEMA_UNSUPPORTED_CODE);
      return true;
    });
  });

  it("refuses a schema-2 package that carries no trajectory member, on both paths", async () => {
    // Relabelled or stripped: a package that says 2 but lists no `trajectory/…`
    // entry has lost the payload its records point at, so it is refused whole.
    const bytes = withSchemaVersion(packageWith([]), 2);
    assert.throws(() => importResearchPackage(bytes), /schema 2 must carry its trajectory members/u);
    const directory = await mkdtemp(resolve(tmpdir(), "trajectory-members-"));
    try {
      await assert.rejects(
        importResearchPackageStreamed(Readable.from([Buffer.from(bytes)]), { objectDirectory: directory }),
        /schema 2 must carry its trajectory members/u,
      );
    } finally { await rm(directory, { recursive: true, force: true }).catch(() => undefined); }
  });

  it("refuses a schema-1 manifest that labels an entry as a trajectory member", () => {
    // The downgrade direction: members are only legal in schema 2, so a build that
    // reads this as schema 1 must not accept a `trajectory/…` entry it cannot use.
    const bytes = withSchemaVersion(packageWith([member({ sessionId: "session-1", details: [{ id: "a" }] })]), 1);
    assert.throws(() => importResearchPackage(bytes), /Invalid research package trajectory entry/u);
    assert.throws(() => inspectResearchPackage(bytes), /Invalid research package trajectory entry/u);
  });

  it("round-trips a package through the streamed writer and the streamed importer", async () => {
    // The API writes with `writeResearchPackage` and imports with the streamed
    // reader; every other case here starts from the buffered writer.
    const payload = member({ sessionId: "session-1", details: [{ id: "one" }] });
    const directory = await mkdtemp(resolve(tmpdir(), "trajectory-members-"));
    try {
      const file = resolve(directory, "package.sdresearch");
      const receipt = await writeResearchPackage({
        source: { projectId: "project-1", title: "Project", sessionIds: ["session-1"] },
        packageKind: "evidence", records: records(["session-1"]), trajectoryMembers: [payload], producerVersion: "test",
      }, createWriteStream(file));
      const written = await readFile(file);
      assert.equal(receipt.packageChecksum, createHash("sha256").update(written).digest("hex"), "the receipt covers the bytes that reached the sink");
      assert.equal(inspectResearchPackage(written).manifest.schemaVersion, 2);
      const imported = await importResearchPackageStreamed(Readable.from([written]), { objectDirectory: resolve(directory, "objects") });
      assert.equal(imported.manifest.schemaVersion, 2);
      assert.equal(imported.trajectoryMembers.size, 1);
      assert.equal(Buffer.from([...imported.trajectoryMembers.values()][0]!).toString("utf8"), Buffer.from(payload).toString("utf8"));
    } finally { await rm(directory, { recursive: true, force: true }).catch(() => undefined); }
  });

  it("refuses to write a member the importer would refuse", () => {
    // Everything outside `objects/` is read whole under 64 MiB, so a member over
    // that bound would make an exported package one this same build cannot import.
    const oversized = new Uint8Array(64 * 1024 * 1024 + 1);
    assert.throws(() => packageWith([oversized]), /over the importer's 67108864-byte metadata bound/u);
  });

  it("refuses an over-bound member in the size predictors, before any header", () => {
    // The preflight sizes the package before the API answers, so the refusal has to
    // happen here too: otherwise the 200 headers go out and the writer throws later.
    const oversized = new Uint8Array(64 * 1024 * 1024 + 1);
    const input = { source: { projectId: "project-1", title: "Project", sessionIds: ["session-1"] },
      packageKind: "evidence" as const, records: records(["session-1"]), trajectoryMembers: [oversized], producerVersion: "test" };
    assert.throws(() => researchPackageArchiveBytes(input), /over the importer's 67108864-byte metadata bound/u);
    assert.throws(() => estimateResearchPackageBytes(input), /over the importer's 67108864-byte metadata bound/u);
  });

  it("counts a member once when the same payload is passed twice", () => {
    const twice = member({ sessionId: "session-1", details: [{ id: "a" }] });
    const one = researchPackageArchiveBytes({ source: { projectId: "project-1", title: "Project", sessionIds: ["session-1"] },
      packageKind: "evidence", records: records(["session-1"]), trajectoryMembers: [twice], producerVersion: "test" });
    const two = researchPackageArchiveBytes({ source: { projectId: "project-1", title: "Project", sessionIds: ["session-1"] },
      packageKind: "evidence", records: records(["session-1"]), trajectoryMembers: [twice, twice], producerVersion: "test" });
    assert.equal(two, one, "the predictor counts the single entry the writer emits");
    const written = createResearchPackage({ source: { projectId: "project-1", title: "Project", sessionIds: ["session-1"] },
      packageKind: "evidence", records: records(["session-1"]), trajectoryMembers: [twice, twice], producerVersion: "test" });
    assert.equal(written.receipt.objectCount, 0, "members are not objects in the receipt");
    assert.equal(inspectResearchPackage(written.bytes).files.filter((entry) => entry.kind === "trajectory").length, 1);
  });

  it("reports the object count of the entries it wrote", () => {
    const written = createResearchPackage({
      source: { projectId: "project-1", title: "Project", sessionIds: ["session-1"] },
      packageKind: "evidence", records: records(["session-1"]), trajectoryMembers: [member({ sessionId: "session-1", details: [{ id: "one" }] })],
      objects: [{ path: sha256Text("object payload"), bytes: Buffer.from("object payload") }], producerVersion: "test",
    });
    assert.equal(written.receipt.objectCount, 1, "one object and one member is one object");
    assert.equal(inspectResearchPackage(written.bytes).objectCount, 1);
  });

  it("round-trips through the streamed importer, the path the API uses", async () => {
    const bytes = packageWith([member({ sessionId: "session-1", details: [{ id: "one" }] }), member({ sessionId: "session-1", details: [{ id: "two" }] })]);
    const directory = await mkdtemp(resolve(tmpdir(), "trajectory-members-"));
    try {
      const imported = await importResearchPackageStreamed(Readable.from([Buffer.from(bytes)]), { objectDirectory: directory });
      assert.equal(imported.manifest.schemaVersion, 2);
      assert.equal(imported.trajectoryMembers.size, 2);
      const payloads = [...imported.trajectoryMembers.values()].map((value) => Buffer.from(value).toString("utf8")).sort();
      assert.deepEqual(payloads, [Buffer.from(member({ sessionId: "session-1", details: [{ id: "one" }] })).toString("utf8"), Buffer.from(member({ sessionId: "session-1", details: [{ id: "two" }] })).toString("utf8")].sort());
    } finally { await rm(directory, { recursive: true, force: true }).catch(() => undefined); }
  });

  it("refuses a newer schema and a corrupted member on the streamed path too", async () => {
    const open = async (bytes: Uint8Array) => {
      const directory = await mkdtemp(resolve(tmpdir(), "trajectory-members-"));
      return { directory, run: () => importResearchPackageStreamed(Readable.from([Buffer.from(bytes)]), { objectDirectory: directory }) };
    };
    const blocked = await open(withSchemaVersion(packageWith([member({ sessionId: "session-1", details: [{ id: "one" }] })]), 3));
    try {
      await assert.rejects(blocked.run(), /Unsupported research package schema version: 3/u);
    } finally { await rm(blocked.directory, { recursive: true, force: true }).catch(() => undefined); }
    const payload = member({ sessionId: "session-1", details: [{ id: "one" }] });
    const raw = Buffer.from(gunzipSync(packageWith([payload])));
    const index = raw.indexOf(Buffer.from(payload));
    assert.ok(index > 0, "the member payload should be in the archive");
    const corruptAt = index + payload.length - 3;
    raw[corruptAt] = (raw[corruptAt] ?? 0) ^ 0x01;
    const corrupted = await open(gzipSync(raw, { level: 6 }));
    try {
      await assert.rejects(corrupted.run(), /Package checksum mismatch: trajectory\//u);
    } finally { await rm(corrupted.directory, { recursive: true, force: true }).catch(() => undefined); }
  });

  it("catches a member that does not match its inventory checksum", () => {
    const payload = member({ sessionId: "session-1", details: [{ id: "a" }] });
    const bytes = packageWith([payload]);
    // Flip one byte of the member's payload, keeping the archive's lengths intact.
    const raw = Buffer.from(gunzipSync(bytes));
    const index = raw.indexOf(Buffer.from(payload));
    assert.ok(index > 0, "the member payload should be in the archive");
    const corruptAt = index + payload.length - 3;
    raw[corruptAt] = (raw[corruptAt] ?? 0) ^ 0x01;
    const corrupted = gzipSync(raw, { level: 6 });

    assert.throws(() => importResearchPackage(corrupted), /Package checksum mismatch: trajectory\//u);
  });
});

/** The address of an object payload, for the receipt case. */
function sha256Text(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}
