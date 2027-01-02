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
 * #1539 C-b: the API side of the trajectory members.
 *
 * C-a taught the package format to carry `trajectory/…` members. Until the API
 * passes them, `records.json` still holds the whole trajectory: 701,240,776 B for
 * one Session, refused by the importer's 64 MiB metadata bound. These cases cover
 * the two halves that make the format matter — the export moves the details out
 * and keeps only the pointers, the import puts them back before anything
 * validates or restores them — plus the legacy layout, which still has to import.
 */

import assert from "node:assert/strict";
import { createWriteStream } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve } from "node:path";

import { CasStore } from "@sciencediscovery/cas";
import { importResearchPackage, jsonByteLength, RESEARCH_PACKAGE_MAX_ENTRIES, RESEARCH_PACKAGE_MAX_MAX_BYTES, sha256, writeResearchPackage, type ImportedResearchPackage } from "@sciencediscovery/research-package";
import type { SessionRunEvent } from "@sciencediscovery/schema";
import { createTest } from "../../../test/support/tagged/compat.mjs";
import { rejoinTrajectoryMembers, splitTrajectoryMembers, TRAJECTORY_MEMBER_BYTES } from "./research-package-members.js";
import { readPackageTrajectory } from "./research-package-trajectory.js";
import { createResearchSnapshots } from "./research-snapshots.js";
import { SessionStore } from "./store.js";

const { test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64"] });
const CHUNK = "x".repeat(2048);
const CHUNKS = 40;

type PackageRecords = { sessions: Array<{ trajectory: { details: unknown[]; detailsPaths?: string[]; index: { entries: unknown[]; untimedEntries?: unknown[] } } }> };

async function fixture() {
  const root = await mkdtemp(resolve(tmpdir(), "trajectory-members-"));
  const store = new SessionStore(root); store.setAvailableSkillIds([]); await store.load();
  const cas = new CasStore(root);
  const project = await store.createProject("trajectory members");
  const session = await store.createSession(project.id, "members", {}, {}, { allowUnconfiguredModel: true });
  const run = await store.createSessionRun({
    sessionId: session.id, prompt: "record a long run", settingsSnapshot: store.resolveRuntimeSettings(session.id).effective,
  });
  // `tool.output` is kept by the trajectory walk (chat projections of deltas are
  // not a second timeline), so each append becomes one visible entry with a real
  // payload — the shape that used to end up inside `records.json`.
  for (let index = 0; index < CHUNKS; index++) {
    await store.appendSessionRunEvent(session.id, run.id, { chunk: `${index}:${CHUNK}`, toolCallId: "call-1", type: "tool.output" } as SessionRunEvent["event"]);
  }
  const finishedAt = new Date().toISOString();
  await store.updateSessionRunStatus(session.id, run.id, "completed", { startedAt: finishedAt, finishedAt });
  const snapshots = createResearchSnapshots({
    store,
    evolutionStore: {} as never,
    evolveCandidates: {} as never,
    memoryGraphClient: { snapshotRevision: async () => "" } as never,
    memoryGraphEnabled: () => false,
    provenanceRecorder: { cas: {
      exists: (hash: string) => cas.exists(hash),
      read: (hash: string) => cas.read(hash),
      storedSize: async (hash: string) => await cas.storedSize(hash),
      stream: async function* (hash: string) { yield* cas.stream(hash); },
    } } as never,
  }, async () => true);
  return { root, store, project, session, snapshots };
}

test("the split shards one Session's details so no member can pass the metadata bound", () => {
  // The budget is 16 MiB in production; the case uses 1 KiB so the shards are
  // visible without writing 16 MiB. What matters is the contract: no shard over
  // the budget, the pointers keep the order, and the rejoin reproduces the array
  // exactly — including the boundary where one element alone exceeds the budget.
  const details = Array.from({ length: 9 }, (_, index) => ({ entry: { id: `e${index}` }, value: { chunk: "y".repeat(300) } }));
  const records = [{ trajectory: { index: { entries: [] }, details, runIds: [] } }] as never;
  const split = splitTrajectoryMembers(records, 1000);
  const paths = (split.records[0] as { trajectory: { detailsPaths: string[] } }).trajectory.detailsPaths;
  assert.ok(paths.length >= 3, `nine 300-byte details cannot fit in one 1 KiB member: ${paths.length}`);
  assert.deepEqual([...new Set(paths)], paths, "no shard is repeated");
  for (const member of split.members) assert.ok(member.byteLength <= 1000, `member ${member.byteLength} B never passes the 1 KiB budget`);
  const rejoined = rejoinTrajectoryMembers({ sessions: split.records }, new Map(split.members.map((member) => [`trajectory/${sha256(member)}.json`, member]))) as { sessions: Array<{ trajectory: { details: unknown[] } }> };
  assert.deepEqual(rejoined.sessions[0]!.trajectory.details, details, "shards are joined back in order, byte for byte");

  // Every member is one more entry, and the reader caps entries at 100,000. Even a
  // package filled to the 8 GiB export ceiling with nothing but 16 MiB members is
  // ~512 entries, so the shard size cannot be what pushes a package over that cap.
  const worstCaseMembers = Math.ceil(RESEARCH_PACKAGE_MAX_MAX_BYTES / TRAJECTORY_MEMBER_BYTES);
  assert.equal(worstCaseMembers, 512, "8 GiB at 16 MiB a member");
  assert.ok(worstCaseMembers * 8 < RESEARCH_PACKAGE_MAX_ENTRIES,
    `${worstCaseMembers} members leaves the ${RESEARCH_PACKAGE_MAX_ENTRIES}-entry cap untouched`);
});

test("an element larger than the budget becomes its own member and still rejoins", () => {
  const details = [{ entry: { id: "small" }, value: {} }, { entry: { id: "huge" }, value: { chunk: "z".repeat(4000) } }];
  const records = [{ trajectory: { index: { entries: [] }, details, runIds: [] } }] as never;
  const split = splitTrajectoryMembers(records, 1000);
  const paths = (split.records[0] as { trajectory: { detailsPaths: string[] } }).trajectory.detailsPaths;
  assert.equal(paths.length, 2, "the oversized element cannot share a member");
  assert.ok(split.members.some((member) => member.byteLength > 1000), "one member is over the budget, by itself");
  const rejoined = rejoinTrajectoryMembers({ sessions: split.records },
    new Map(split.members.map((member) => [`trajectory/${sha256(member)}.json`, member]))) as { sessions: Array<{ trajectory: { details: unknown[] } }> };
  assert.deepEqual(rejoined.sessions[0]!.trajectory.details, details);
});

test("a shard of many small details rejoins without spreading them into one call", () => {
  // Above the engine's spread limit, measured on this Node: 125,000 arguments
  // still succeed and 128,000 throw, so 200,000 makes a `push(...shard)`
  // regression fail here instead of passing quietly (#1539 review, F12).
  const details = Array.from({ length: 200_000 }, (_, index) => ({ entry: { id: `e${index}` }, value: {} }));
  const records = [{ trajectory: { index: { entries: [] }, details, runIds: [] } }] as never;
  const split = splitTrajectoryMembers(records);
  const rejoined = rejoinTrajectoryMembers({ sessions: split.records },
    new Map(split.members.map((member) => [`trajectory/${sha256(member)}.json`, member]))) as { sessions: Array<{ trajectory: { details: unknown[] } }> };
  assert.equal(rejoined.sessions[0]!.trajectory.details.length, details.length);
});

test("a record without a details array is refused as a package, not as a crash", () => {
  const records = { sessions: [{ trajectory: { index: { entries: [] }, detailsPaths: ["trajectory/x.json"], runIds: [] } }] };
  assert.throws(() => rejoinTrajectoryMembers(records, new Map()),
    (error: Error) => /Invalid research package trajectory/.test(error.message));
});

test("a complete export writes the trajectory as a member and leaves a pointer in records.json", async () => {
  const f = await fixture();
  try {
    const input = await f.snapshots.buildResearchPackageInput(f.project.id, f.session.id, "complete", undefined, undefined, undefined, true, false);
    const records = input.records as PackageRecords;
    const trajectory = records.sessions[0]!.trajectory;
    const entries = [...trajectory.index.entries, ...(trajectory.index.untimedEntries ?? [])];
    assert.ok(entries.length > 0, "the fixture records a trajectory the export has to carry");
    assert.equal(trajectory.details.length, 0, "details no longer travel inside records.json");
    const paths = trajectory.detailsPaths ?? [];
    assert.ok(paths.length > 0, "the record keeps the pointers to its members");
    const members = input.trajectoryMembers ?? [];
    assert.equal(members.length, paths.length, "one member per pointer");
    let carried = 0;
    for (const [index, member] of members.entries()) {
      assert.equal(paths[index], `trajectory/${sha256(member)}.json`, "each member is addressed by its own checksum");
      carried += (JSON.parse(Buffer.from(member).toString("utf8")) as unknown[]).length;
    }
    assert.equal(carried, entries.length, "the members carry the details, entry for entry");
    const payload = members.reduce((total, member) => total + member.byteLength, 0);
    assert.ok(jsonByteLength(input.records) < payload,
      `records.json (${jsonByteLength(input.records)} B) stays smaller than the payload it points at (${payload} B)`);
  } finally { await rm(f.root, { recursive: true, force: true }).catch(() => undefined); }
});

test("export, then import, restores the full trajectory of a schema-2 package", async () => {
  const f = await fixture();
  try {
    const input = await f.snapshots.buildResearchPackageInput(f.project.id, f.session.id, "complete", undefined, undefined, undefined, true, false);
    const file = resolve(f.root, "members.sdresearch");
    await writeResearchPackage(input, createWriteStream(file));
    const imported = importResearchPackage(await readFile(file));
    assert.equal(imported.manifest.schemaVersion, 2);
    const records = imported.records as PackageRecords;
    assert.equal(records.sessions[0]!.trajectory.details.length, 0, "the imported records still carry the pointers, not the details");
    assert.equal(imported.trajectoryMembers.size, records.sessions[0]!.trajectory.detailsPaths!.length);

    const receipt = await f.snapshots.persistImportedResearchPackage(f.project.id, undefined, { imported });
    assert.equal(receipt.continuationAvailable, true, receipt.omissions.join("; "));
    const restored = await readPackageTrajectory(f.store.dataDir, receipt.importedSessionIds[0]!);
    const source = (input.records as PackageRecords).sessions[0]!.trajectory;
    assert.ok(restored, "the restore wrote the trajectory it read back from the members");
    assert.equal(restored.details.length, source.index.entries.length + (source.index.untimedEntries ?? []).length,
      "every entry came back with its detail");
  } finally { await rm(f.root, { recursive: true, force: true }).catch(() => undefined); }
});

test("a package in the legacy layout still imports", async () => {
  const f = await fixture();
  try {
    const input = await f.snapshots.buildResearchPackageInput(f.project.id, f.session.id, "complete", undefined, undefined, undefined, true, false);
    const records = input.records as PackageRecords;
    const members = input.trajectoryMembers ?? [];
    const inline = members.flatMap((member) => JSON.parse(Buffer.from(member).toString("utf8")) as unknown[]);
    // Rebuild the old shape: details inline, no members. The writer then stamps
    // schema 1, exactly like a package produced by main before C-a.
    const legacy = {
      ...input,
      trajectoryMembers: undefined,
      records: { ...(input.records as Record<string, unknown>), sessions: records.sessions.map((session) => ({
        ...session, trajectory: { ...session.trajectory, details: inline, detailsPaths: undefined },
      })) },
    };
    assert.ok(jsonByteLength(legacy.records) > jsonByteLength(input.records), "the legacy layout is the bigger records.json");
    const file = resolve(f.root, "legacy.sdresearch");
    await writeResearchPackage(legacy, createWriteStream(file));
    const imported = importResearchPackage(await readFile(file));
    assert.equal(imported.manifest.schemaVersion, 1);
    assert.equal(imported.trajectoryMembers.size, 0);

    const receipt = await f.snapshots.persistImportedResearchPackage(f.project.id, undefined, { imported });
    const restored = await readPackageTrajectory(f.store.dataDir, receipt.importedSessionIds[0]!);
    assert.ok(restored && restored.details.length > 0, "a legacy package still restores its trajectory");
  } finally { await rm(f.root, { recursive: true, force: true }).catch(() => undefined); }
});

test("a record that points at a member the package does not carry is refused, not restored truncated", async () => {
  const f = await fixture();
  try {
    const input = await f.snapshots.buildResearchPackageInput(f.project.id, f.session.id, "complete", undefined, undefined, undefined, true, false);
    const file = resolve(f.root, "missing-member.sdresearch");
    await writeResearchPackage(input, createWriteStream(file));
    const imported = importResearchPackage(await readFile(file));
    const truncated: ImportedResearchPackage = { ...imported, trajectoryMembers: new Map() };
    await assert.rejects(
      () => f.snapshots.persistImportedResearchPackage(f.project.id, undefined, { imported: truncated }),
      (error: Error) => /Invalid research package trajectory/.test(error.message),
    );
  } finally { await rm(f.root, { recursive: true, force: true }).catch(() => undefined); }
});
test("the local copy's manifest describes the records.json written next to it", async () => {
  // #1539 F3: the copy is rewritten to the joined inline layout, so its manifest's
  // records entry has to be measured over the bytes written here, not the shipped
  // entry measured over the split pointers.
  const f = await fixture();
  try {
    const input = await f.snapshots.buildResearchPackageInput(f.project.id, f.session.id, "complete", undefined, undefined, undefined, true, false);
    const file = resolve(f.root, "copy.sdresearch");
    await writeResearchPackage(input, createWriteStream(file));
    const imported = importResearchPackage(await readFile(file));
    const receipt = await f.snapshots.persistImportedResearchPackage(f.project.id, undefined, { imported }) as { storagePath: string };
    const directory = resolve(f.store.dataDir, receipt.storagePath);
    const manifest = JSON.parse(await readFile(resolve(directory, "manifest.json"), "utf8")) as {
      schemaVersion: number; inventory: Array<{ kind: string; path: string; sizeBytes: number; checksum: string }>;
    };
    const records = await readFile(resolve(directory, "records.json"));
    const entry = manifest.inventory.find((item) => item.kind === "records");
    assert.ok(entry, "the copy still lists its records file");
    assert.equal(manifest.schemaVersion, 1, "the copy is a schema-1 package");
    assert.ok(!manifest.inventory.some((item) => item.kind === "trajectory"), "the joined copy lists no members");
    assert.equal(entry.sizeBytes, records.byteLength, "the entry was measured over the bytes written");
    assert.equal(entry.checksum, sha256(records));
    const parsed = JSON.parse(records.toString("utf8")) as PackageRecords;
    assert.ok(parsed.sessions[0]!.trajectory.details.length > 0, "the copy carries the joined details");
    assert.equal(parsed.sessions[0]!.trajectory.detailsPaths, undefined, "the copy carries no pointers");
  } finally { await rm(f.root, { recursive: true, force: true }).catch(() => undefined); }
});