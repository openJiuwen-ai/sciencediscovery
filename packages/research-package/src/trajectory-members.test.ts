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
import { createTest } from "../../../test/support/tagged/compat.mjs";
import { gzipSync, gunzipSync } from "node:zlib";

import {
  RESEARCH_PACKAGE_SCHEMA_UNSUPPORTED_CODE,
  createResearchPackage,
  importResearchPackage,
  inspectResearchPackage,
  jsonBytes,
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
function withSchemaVersion(bytes: Uint8Array, version: 1 | 3): Uint8Array {
  const raw = Buffer.from(gunzipSync(bytes));
  const text = raw.toString("latin1");
  const from = version === 1 ? '"schemaVersion":2' : '"schemaVersion":2';
  const to = `"schemaVersion":${version}`;
  assert.equal(from.length, to.length, "the rewrite must keep the archive offsets");
  const rewritten = text.replace(from, to);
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

  it("catches a member that does not match its inventory checksum", () => {
    const payload = member({ sessionId: "session-1", details: [{ id: "a" }] });
    const bytes = packageWith([payload]);
    // Flip one byte of the member's payload, keeping the archive's lengths intact.
    const raw = Buffer.from(gunzipSync(bytes));
    const index = raw.indexOf(Buffer.from(payload));
    assert.ok(index > 0, "the member payload should be in the archive");
    raw[index + payload.length - 3] ^= 0x01;
    const corrupted = gzipSync(raw, { level: 6 });

    assert.throws(() => importResearchPackage(corrupted), /Package checksum mismatch: trajectory\//u);
  });
});
