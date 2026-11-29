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
 * #1539 A2: a complete export whose `records.json` would exceed the importer's
 * metadata bound drops the full trajectory, declares the loss, and stays
 * importable instead of producing a file the same build answers 500 for.
 *
 * The trigger is the exact quantity the importer enforces
 * (`RESEARCH_PACKAGE_MAX_METADATA_BYTES`), so the fixture seeds one archived
 * trajectory detail larger than that bound and drives the real builder and the
 * real package codec.
 */

import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve } from "node:path";

import { createTest } from "../../../test/support/tagged/compat.mjs";
const { test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64"] });
import assert from "node:assert/strict";

import {
  RESEARCH_PACKAGE_MAX_METADATA_BYTES, createResearchPackage, importResearchPackage, jsonByteLength,
  type ResearchPackageExportProfile,
} from "@sciencediscovery/research-package";
import type { TrajectoryDetail } from "@sciencediscovery/trajectory";
import { SessionStore } from "./store.js";
import { createResearchSnapshots } from "./research-snapshots.js";
import { writePackageTrajectory, type PackageTrajectory } from "./research-package-trajectory.js";

const MIB = 1024 * 1024;
/** The sentence every surface carries; the size numbers after it vary. */
const DROP_SENTENCE = "完整轨迹已被省略";

async function snapshotsFor(store: SessionStore) {
  return createResearchSnapshots({
    store,
    evolutionStore: {} as never,
    evolveCandidates: {} as never,
    memoryGraphClient: { snapshotRevision: async () => "" } as never,
    memoryGraphEnabled: () => false,
    provenanceRecorder: { cas: { stream: async function* () {}, read: async () => Buffer.alloc(0) } } as never,
  }, async () => true);
}

/** One archived trajectory entry whose only purpose is its detail's byte count. */
function archivedTrajectory(sessionId: string, detailCharacters: number): PackageTrajectory {
  const entry = {
    id: "entry-big", agentId: `main:${sessionId}`, kind: "thinking", label: "assistant.thinking.delta",
    eventType: "assistant.thinking.delta", timestamp: "2026-11-29T00:00:00.000Z",
    runId: "run-1", contextId: "context-1",
  } as never;
  const detail = {
    entry,
    value: { type: "assistant.thinking.delta", packets: [{ event: { delta: "x".repeat(detailCharacters) } }] },
  } as unknown as TrajectoryDetail;
  return {
    index: {
      schemaVersion: 1, sessionId, capturedAt: "2026-11-29T00:00:00.000Z",
      agents: [{ id: `main:${sessionId}`, label: "Main Agent" }],
      entries: [entry], untimedEntries: [], historicalEntries: [], warnings: [],
    },
    details: [detail], runIds: ["run-1"],
  } as unknown as PackageTrajectory;
}

async function seededSession(detailCharacters: number) {
  const root = await mkdtemp(resolve(tmpdir(), "metadata-bound-"));
  const store = new SessionStore(root); store.setAvailableSkillIds([]); await store.load();
  const project = await store.createProject("metadata bound");
  const session = await store.createSession(project.id, "metadata bound", {}, {}, { allowUnconfiguredModel: true });
  await writePackageTrajectory(root, session.id, archivedTrajectory(session.id, detailCharacters));
  return { root, store, project, session, snapshots: await snapshotsFor(store) };
}

test("an over-bound complete export drops the full trajectory and declares it in the package", async () => {
  const f = await seededSession(65 * MIB);
  try {
    const preview = await f.snapshots.previewResearchPackage(f.project.id, f.session.id, "complete", undefined, true, false);
    assert.equal(preview.trajectoryOmittedForSize, true, "the preview names the drop before the file is written");
    assert.equal(preview.exportProfile?.capabilities.fullTrajectory, false);
    assert.ok(preview.omissions.some((item) => item.startsWith(DROP_SENTENCE)),
      `the preview carries the sentence, got: ${JSON.stringify(preview.omissions)}`);
    assert.ok(preview.estimatedBytes < RESEARCH_PACKAGE_MAX_METADATA_BYTES,
      `the estimate describes the dropped package, got ${preview.estimatedBytes} bytes`);

    const input = await f.snapshots.buildResearchPackageInput(f.project.id, f.session.id, "complete",
      undefined, undefined, undefined, true, false);
    assert.equal(input.trajectoryOmittedForSize, true);
    assert.ok(jsonByteLength(input.records) < RESEARCH_PACKAGE_MAX_METADATA_BYTES,
      "records.json is under the bound the importer enforces");
    const records = input.records as {
      sessions: Array<{ trajectory: { details: unknown[]; index: { entries: unknown[] } } }>;
      exportProfile: ResearchPackageExportProfile;
    };
    assert.deepEqual(records.sessions[0]!.trajectory.details, []);
    assert.deepEqual(records.sessions[0]!.trajectory.index.entries, []);
    assert.equal(records.exportProfile.capabilities.fullTrajectory, false);

    // The importer is the judge here: it is the side that refuses an oversized
    // metadata entry, so a package it accepts is the round trip #1539 asked for.
    const imported = importResearchPackage(createResearchPackage(input).bytes);
    const recordsEntry = imported.manifest.inventory.find((entry) => entry.path === "records.json");
    assert.ok((recordsEntry?.sizeBytes ?? Number.POSITIVE_INFINITY) < RESEARCH_PACKAGE_MAX_METADATA_BYTES,
      `the written records.json is ${recordsEntry?.sizeBytes} bytes`);
    assert.equal(imported.manifest.exportProfile?.capabilities.fullTrajectory, false);
    assert.ok(imported.manifest.omissions.some((item) => item.startsWith(DROP_SENTENCE)));
  } finally { await rm(f.root, { recursive: true, force: true }); }
});

test("a package under the bound keeps its trajectory, and the user's own choice is not called a size drop", async () => {
  const f = await seededSession(1_024);
  try {
    const preview = await f.snapshots.previewResearchPackage(f.project.id, f.session.id, "complete", undefined, true, false);
    assert.equal(preview.trajectoryOmittedForSize, undefined);
    assert.equal(preview.exportProfile?.capabilities.fullTrajectory, true);
    assert.ok(!preview.omissions.some((item) => item.startsWith(DROP_SENTENCE)));

    const input = await f.snapshots.buildResearchPackageInput(f.project.id, f.session.id, "complete",
      undefined, undefined, undefined, true, false);
    assert.equal(input.trajectoryOmittedForSize, false);
    const records = input.records as { sessions: Array<{ trajectory: { details: unknown[] } }> };
    assert.equal(records.sessions[0]!.trajectory.details.length, 1,
      "a package that fits keeps the trajectory the user asked for");

    const withoutOption = await f.snapshots.previewResearchPackage(f.project.id, f.session.id, "complete", undefined, false, false);
    assert.equal(withoutOption.trajectoryOmittedForSize, undefined,
      "the size fallback is not a label for the user's own choice");
    assert.equal(withoutOption.exportProfile?.capabilities.fullTrajectory, false);
    assert.ok(!withoutOption.omissions.some((item) => item.startsWith(DROP_SENTENCE)));
  } finally { await rm(f.root, { recursive: true, force: true }); }
});
