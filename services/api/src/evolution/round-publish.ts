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
  diagnosticRoundVersionId,
  hashRoundArtifact,
  readRoundArtifactBytes,
  recordRoundArtifactIndex,
  resolveRoundArtifact,
  writeRoundArtifact,
} from "./round-artifact.js";
import {
  isRoundCommit,
  RoundCommitLog,
  roundEventDigest,
  type RoundCommit,
  type RoundManifestItem,
} from "./round-commit.js";
import {
  canInheritCompletedRounds,
  versionScopeForRun,
  writeRoundVersion,
  writeScopedRoundVersion,
} from "./round-continue.js";
import { inspectRoundPublication, publishRoundManifest, readLastReusableManifest } from "./round-manifest.js";
import { withEvolutionRunLock, type EvolutionStore } from "./store.js";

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
type MaterializedRound = {
  items: RoundManifestItem[];
  /** An existing file has different bytes. Nothing in this round was written. */
  conflict: boolean;
};

async function materializeDiagnosticItems(
  dataDir: string,
  runId: string,
  engineRound: number,
  commitId: string,
  record: EvolveEventRecord,
): Promise<MaterializedRound | undefined> {
  const planned = planDiagnosticItems(runId, engineRound, commitId, record);
  if (!planned) return undefined;
  const states = await Promise.all(planned.map(async (entry) => (
    entry.write ? await existingWriteMatches(dataDir, runId, entry.write) : "same" as const
  )));
  const conflict = states.some((state) => state === "different");
  const blocked = diagnosticPlanBlocked(record, planned) || conflict;
  if (blocked) {
    return {
      items: planned.map((entry) => (entry.write ? withoutPlannedFile(entry.item) : entry.item)),
      conflict,
    };
  }
  for (const entry of planned) {
    if (!entry.write) continue;
    if (await existingWriteMatches(dataDir, runId, entry.write) === "same") {
      await recordRoundArtifactIndex(dataDir, runId, entry.write.versionId, entry.write.sha256);
      continue;
    }
    await writeRoundArtifact(dataDir, runId, entry.write.versionId, entry.write.content);
    if (await existingWriteMatches(dataDir, runId, entry.write) !== "same") {
      return {
        items: planned.map((item) => (item.write ? withoutPlannedFile(item.item) : item.item)),
        conflict: true,
      };
    }
  }
  return { items: planned.map((entry) => entry.item), conflict: false };
}

async function readTrustedRoundEvent(
  store: EvolutionStore,
  runId: string,
  commit: RoundCommit,
): Promise<EvolveEventRecord | undefined> {
  const found = (await store.readEvents(runId)).find((record) => record.sequence === commit.endSequence);
  if (!found || found.event.type !== "round_completed") return undefined;
  if (commit.runId !== runId) return undefined;
  if (found.event.engineRound !== commit.engineRound || found.event.commitId !== commit.commitId) return undefined;
  if (!commit.eventDigest || roundEventDigest(found.event) !== commit.eventDigest) return undefined;
  return found;
}

/** Unpublished recovery needs the ledger identity and the digest stored at accept time. */
function recoveryAllowed(commit: RoundCommit, runId: string): boolean {
  return isRoundCommit(commit)
    && commit.runId === runId
    && typeof commit.eventDigest === "string"
    && /^[a-f0-9]{64}$/.test(commit.eventDigest);
}

function sameStoredEvent(left: EvolveEventRecord, right: EvolveEventRecord): boolean {
  return left.sequence === right.sequence && roundEventDigest(left.event) === roundEventDigest(right.event);
}

/**
 * First publication and a direct retry of the stored event.
 *
 * Both take the same run queue as deletion and boot recovery. The run is read
 * again under that queue before the ledger or any result file is written, and
 * this function does not acquire the queue when the caller already holds it.
 */
export async function publishComputeRound(
  store: EvolutionStore,
  run: EvolveRun,
  record: EvolveEventRecord,
  options: { lockHeld?: boolean } = {},
): Promise<boolean> {
  if (record.event.type !== "round_completed") return false;
  if (!canInheritCompletedRounds(run.goal)) return false;
  const publish = () => publishComputeRoundLocked(store, run, record);
  if (options.lockHeld) return publish();
  return withEvolutionRunLock(store.dataDir, run.id, publish);
}

async function publishComputeRoundLocked(
  store: EvolutionStore,
  run: EvolveRun,
  record: EvolveEventRecord,
): Promise<boolean> {
  const live = await store.readRun(run.id);
  if (!live) {
    apiLog.info("evolve_round_publish_skipped", { reason: "run no longer exists", runId: run.id });
    return false;
  }

  const dataDir = store.dataDir;
  const accepted = await new RoundCommitLog(dataDir).acceptRecord(live.id, record);
  const commit = accepted.commit;
  if (!commit) {
    apiLog.info("evolve_round_commit_skipped", {
      reason: accepted.accepted ? "missing commit" : accepted.reason,
      runId: live.id,
    });
    return false;
  }

  // A rejected event must not write. The one exception is the local event the
  // ledger already accepted, and only while that round is still unpublished.
  let source = record;
  const resuming = !accepted.accepted;
  if (resuming) {
    if (!recoveryAllowed(commit, live.id)) {
      apiLog.info("evolve_round_commit_skipped", { reason: "round commit is not recoverable", runId: live.id });
      return false;
    }
    const trusted = await readTrustedRoundEvent(store, live.id, commit);
    if (!trusted || !sameStoredEvent(record, trusted)) {
      apiLog.info("evolve_round_commit_skipped", { reason: accepted.reason, runId: live.id });
      return false;
    }
    const publication = await inspectRoundPublication(dataDir, live.id, commit.engineRound, commit.commitId);
    if (publication !== "unpublished") {
      apiLog.info("evolve_round_recover_skipped", { publication, runId: live.id, commitId: commit.commitId });
      return false;
    }
    source = trusted;
  }

  if (!await store.readRun(live.id)) return false;
  return writeAcceptedRound(store, live, commit, source, resuming, true);
}

async function writeAcceptedRound(
  store: EvolutionStore,
  run: EvolveRun,
  commit: RoundCommit,
  source: EvolveEventRecord,
  resuming: boolean,
  lockHeld: boolean,
): Promise<boolean> {
  if (!await store.readRun(run.id)) return false;
  const dataDir = store.dataDir;
  const persistContent = eventSuppliesContent(source) && (resuming || diagnosticPersistEnabled(run));
  const materialized = persistContent
    ? await materializeDiagnosticItems(dataDir, run.id, commit.engineRound, commit.commitId, source)
    : undefined;
  if (persistContent && !materialized) {
    apiLog.info("evolve_round_publish_skipped", { reason: "round_completed has no items", runId: run.id });
    return false;
  }
  if (resuming && materialized?.conflict) {
    apiLog.info("evolve_round_recover_refused", { reason: "existing bytes differ", runId: run.id });
    return false;
  }
  const items = materialized ? materialized.items : eventItems(source);
  if (!items) {
    apiLog.info("evolve_round_publish_skipped", { reason: "round_completed has no items", runId: run.id });
    return false;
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

  if (!await store.readRun(run.id)) return false;
  const published = await publishRoundManifest(dataDir, commit, sourcedItems, resolveVersion, { lockHeld });
  if (!published.published) {
    apiLog.info("evolve_round_publish_skipped", {
      reason: published.reason ?? "manifest was not published",
      runId: run.id,
    });
    return false;
  }
  const reusable = await readLastReusableManifest(dataDir, run.id);
  apiLog.info("evolve_round_published", {
    commitId: commit.commitId,
    engineRound: commit.engineRound,
    reusable: Boolean(reusable),
    runId: run.id,
  });
  return true;
}

/**
 * Finish ledger commits whose manifest was never published.
 *
 * Called from the boot recovery entry. Each round is read back from the local
 * log; a foreign or rewritten event is not a source.
 */
export async function recoverUnpublishedRounds(store: EvolutionStore): Promise<number> {
  const runs = await store.listRuns();
  let recovered = 0;
  for (const run of runs) {
    if (!canInheritCompletedRounds(run.goal)) continue;
    try {
      recovered += await withEvolutionRunLock(store.dataDir, run.id, async () => {
        const live = await store.readRun(run.id);
        if (!live) return 0;
        const ledger = new RoundCommitLog(store.dataDir);
        let filled = 0;
        for (const commit of await ledger.read(run.id)) {
          if (!recoveryAllowed(commit, run.id)) continue;
          const publication = await inspectRoundPublication(
            store.dataDir, run.id, commit.engineRound, commit.commitId,
          );
          if (publication !== "unpublished") continue;
          const trusted = await readTrustedRoundEvent(store, run.id, commit);
          if (!trusted) continue;
          const stillThere = (await ledger.read(run.id)).some((item) =>
            item.runId === commit.runId
            && item.engineRound === commit.engineRound
            && item.commitId === commit.commitId
            && item.endSequence === commit.endSequence
            && item.eventDigest === commit.eventDigest);
          if (!stillThere || !await store.readRun(run.id)) continue;
          const wrote = await publishComputeRound(store, live, trusted, { lockHeld: true });
          if (wrote) filled += 1;
        }
        return filled;
      });
    } catch (error) {
      apiLog.warn("evolve_round_recover_failed", {
        reason: error instanceof Error ? error.message : String(error),
        runId: run.id,
      });
    }
  }
  return recovered;
}
