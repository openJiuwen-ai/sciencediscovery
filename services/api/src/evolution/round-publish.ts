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
 * Publish one compute round after the orchestrator has stored its event.
 *
 * Whole-run success is not a substitute. The ledger accepts only
 * `round_completed`. Each completed item is reusable only when the local
 * artifact file still hashes to the declared digest.
 */

import type { EvolveEventRecord, EvolveRun } from "@sciencediscovery/schema";

import { apiLog } from "../logging.js";
import {
  artifactResolver,
  decodeRoundArtifactBytes,
  hashRoundArtifact,
  readRoundArtifactBytes,
  diagnosticRoundVersionId,
  resolveRoundArtifact,
  writeRoundArtifact,
} from "./round-artifact.js";
import { RoundCommitLog, type RoundManifestItem } from "./round-commit.js";
import {
  canInheritCompletedRounds,
  versionScopeForRun,
  writeRoundVersion,
  writeScopedRoundVersion,
} from "./round-continue.js";
import { publishRoundManifest, readLastReusableManifest } from "./round-manifest.js";
import type { EvolutionStore } from "./store.js";

const DIAGNOSTIC_CONTENT_LIMIT = 4096;
const DIAGNOSTIC_ITEM_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,32}$/;

/** Ordinary diagnostic text. A path, a control character, or an empty value is not content. */
export function ordinaryDiagnosticContent(value: unknown): string | undefined {
  if (typeof value !== "string" || value.length < 1 || value.length > DIAGNOSTIC_CONTENT_LIMIT) return undefined;
  if (/[\u0000-\u001f\\/]/.test(value)) return undefined;
  return value;
}

function diagnosticPersistEnabled(run: EvolveRun): boolean {
  return process.env.SCIENCEDISCOVERY_STUB_DIAGNOSTIC === "1" && run.goal.engine === "stub";
}

function eventSuppliesContent(record: EvolveEventRecord): boolean {
  return record.event.type === "round_completed"
    && (record.event.items ?? []).some((item) => Object.prototype.hasOwnProperty.call(item, "content"));
}

function eventItems(record: EvolveEventRecord): RoundManifestItem[] | undefined {
  if (record.event.type !== "round_completed") return undefined;
  const items = record.event.items;
  if (!Array.isArray(items) || !items.length) return undefined;
  return items.map((item) => {
    // Content is verified and written by this process. A version id that
    // arrived with it is not a path SD will open.
    const supplied = Object.prototype.hasOwnProperty.call(item, "content");
    return {
      itemId: item.itemId,
      inputDigest: item.inputDigest,
      programVersion: item.programVersion,
      modelVersion: item.modelVersion,
      configDigest: item.configDigest,
      randomness: item.randomness,
      status: item.status,
      dependsOn: [...item.dependsOn],
      ...(!supplied && item.versionId ? { versionId: item.versionId } : {}),
      ...(!supplied && item.sha256 ? { sha256: item.sha256 } : {}),
      ...(item.caseId ? { caseId: item.caseId } : {}),
      ...(!supplied && item.artifactSource === "file" ? { artifactSource: "file" as const } : {}),
    };
  });
}

type PlannedDiagnosticItem = {
  item: RoundManifestItem;
  /** Bytes that may be written only after every item in the round is safe. */
  write?: { versionId: string; content: string; sha256: string };
};

function withoutPlannedFile(item: RoundManifestItem): RoundManifestItem {
  const rest: RoundManifestItem = {
    itemId: item.itemId,
    inputDigest: item.inputDigest,
    programVersion: item.programVersion,
    modelVersion: item.modelVersion,
    configDigest: item.configDigest,
    randomness: item.randomness,
    status: item.status,
    dependsOn: [...item.dependsOn],
    ...(item.caseId ? { caseId: item.caseId } : {}),
  };
  return rest;
}

/**
 * Rehash diagnostic text and choose this round's own version id.
 *
 * Nothing is written here. A rejected round, a digest mismatch, or a file that
 * already holds different bytes must not reach `writeRoundArtifact`.
 */
function planDiagnosticItems(
  runId: string,
  engineRound: number,
  commitId: string,
  record: EvolveEventRecord,
): PlannedDiagnosticItem[] | undefined {
  if (record.event.type !== "round_completed") return undefined;
  const items = record.event.items;
  if (!Array.isArray(items) || !items.length) return undefined;
  const planned: PlannedDiagnosticItem[] = [];
  for (const item of items) {
    const base: RoundManifestItem = {
      itemId: item.itemId,
      inputDigest: item.inputDigest,
      programVersion: item.programVersion,
      modelVersion: item.modelVersion,
      configDigest: item.configDigest,
      randomness: item.randomness,
      status: item.status,
      dependsOn: [...item.dependsOn],
      ...(item.caseId ? { caseId: item.caseId } : {}),
    };
    const supplied = Object.prototype.hasOwnProperty.call(item, "content");
    const content = ordinaryDiagnosticContent(item.content);
    if (!supplied) {
      planned.push({
        item: {
          ...base,
          ...(item.versionId ? { versionId: item.versionId } : {}),
          ...(item.sha256 ? { sha256: item.sha256 } : {}),
          ...(item.artifactSource === "file" ? { artifactSource: "file" as const } : {}),
        },
      });
      continue;
    }
    if (!content || item.status !== "completed" || !DIAGNOSTIC_ITEM_ID.test(item.itemId)) {
      planned.push({ item: base });
      continue;
    }
    const actual = hashRoundArtifact(content);
    const versionId = diagnosticRoundVersionId(runId, engineRound, commitId, item.itemId);
    if (item.sha256 !== undefined && item.sha256 !== actual) {
      planned.push({ item: { ...base, versionId, sha256: item.sha256 } });
      continue;
    }
    planned.push({
      item: { ...base, versionId, sha256: actual, artifactSource: "file" },
      write: { versionId, content, sha256: actual },
    });
  }
  return planned;
}

/** True when any supplied item cannot be stored, so the round must not write. */
function diagnosticPlanBlocked(record: EvolveEventRecord, planned: PlannedDiagnosticItem[]): boolean {
  if (record.event.type !== "round_completed") return true;
  const items = record.event.items ?? [];
  if (planned.length !== items.length) return true;
  return planned.some((entry, index) => {
    const source = items[index];
    if (!source) return true;
    const supplied = Object.prototype.hasOwnProperty.call(source, "content");
    return supplied && !entry.write;
  });
}

async function existingWriteMatches(
  dataDir: string,
  runId: string,
  write: { versionId: string; content: string; sha256: string },
): Promise<"absent" | "same" | "different"> {
  const bytes = await readRoundArtifactBytes(dataDir, runId, write.versionId);
  if (!bytes) return "absent";
  const decoded = decodeRoundArtifactBytes(bytes);
  if (decoded === write.content && hashRoundArtifact(bytes) === write.sha256) return "same";
  return "different";
}

/**
 * Write a fully checked round. Existing different bytes are left untouched,
 * and a round that fails the check writes nothing.
 */
async function materializeDiagnosticItems(
  dataDir: string,
  runId: string,
  engineRound: number,
  commitId: string,
  record: EvolveEventRecord,
): Promise<RoundManifestItem[] | undefined> {
  const planned = planDiagnosticItems(runId, engineRound, commitId, record);
  if (!planned) return undefined;
  const blocked = diagnosticPlanBlocked(record, planned)
    || (await Promise.all(planned.map(async (entry) => (
      entry.write ? await existingWriteMatches(dataDir, runId, entry.write) : "same"
    )))).some((state) => state === "different");
  if (blocked) {
    return planned.map((entry) => (entry.write ? withoutPlannedFile(entry.item) : entry.item));
  }
  for (const entry of planned) {
    if (!entry.write) continue;
    if (await existingWriteMatches(dataDir, runId, entry.write) === "same") continue;
    await writeRoundArtifact(dataDir, runId, entry.write.versionId, entry.write.content);
    if (await existingWriteMatches(dataDir, runId, entry.write) !== "same") {
      return planned.map((item) => (item.write ? withoutPlannedFile(item.item) : item.item));
    }
  }
  return planned.map((entry) => entry.item);
}

export async function publishComputeRound(
  store: EvolutionStore,
  run: EvolveRun,
  record: EvolveEventRecord,
): Promise<void> {
  if (record.event.type !== "round_completed") return;
  if (!canInheritCompletedRounds(run.goal)) return;

  const dataDir = store.dataDir;
  const accepted = await new RoundCommitLog(dataDir).acceptRecord(run.id, record);
  const commit = accepted.commit;
  // A duplicate or conflicting commit still carries the earlier record. Writing
  // before this return is what replaced a published file the manifest then refused.
  if (!accepted.accepted || !commit) {
    apiLog.info("evolve_round_commit_skipped", {
      reason: accepted.accepted ? "missing commit" : accepted.reason,
      runId: run.id,
    });
    return;
  }

  const items = diagnosticPersistEnabled(run) && eventSuppliesContent(record)
    ? await materializeDiagnosticItems(dataDir, run.id, commit.engineRound, commit.commitId, record)
    : eventItems(record);
  if (!items) {
    apiLog.info("evolve_round_publish_skipped", { reason: "round_completed has no items", runId: run.id });
    return;
  }

  const resolveVersion = artifactResolver(dataDir, run.id);
  const sourcedItems = [];
  for (const item of items) {
    const local = item.versionId ? await resolveRoundArtifact(dataDir, run.id, item.versionId) : undefined;
    sourcedItems.push(local ? { ...item, artifactSource: "file" as const } : item);
    if (item.status !== "completed" || !item.versionId || !item.sha256) continue;
    const resolved = await resolveVersion(item.versionId);
    if (resolved && resolved.versionId === item.versionId && resolved.sha256 === item.sha256) {
      const scopeId = versionScopeForRun(run);
      if (scopeId) {
        await writeScopedRoundVersion(dataDir, scopeId, resolved);
      } else {
        await writeRoundVersion(dataDir, resolved);
      }
    }
  }

  const published = await publishRoundManifest(dataDir, commit, sourcedItems, resolveVersion);
  if (!published.published) {
    apiLog.info("evolve_round_publish_skipped", {
      reason: published.reason ?? "manifest was not published",
      runId: run.id,
    });
    return;
  }
  const reusable = await readLastReusableManifest(dataDir, run.id);
  apiLog.info("evolve_round_published", {
    commitId: commit.commitId,
    engineRound: commit.engineRound,
    reusable: Boolean(reusable),
    runId: run.id,
  });
}
