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
import { artifactResolver, resolveRoundArtifact } from "./round-artifact.js";
import { RoundCommitLog, type RoundManifestItem } from "./round-commit.js";
import {
  canInheritCompletedRounds,
  versionScopeForRun,
  writeRoundVersion,
  writeScopedRoundVersion,
} from "./round-continue.js";
import { publishRoundManifest, readLastReusableManifest } from "./round-manifest.js";
import type { EvolutionStore } from "./store.js";

function eventItems(record: EvolveEventRecord): RoundManifestItem[] | undefined {
  if (record.event.type !== "round_completed") return undefined;
  const items = record.event.items;
  if (!Array.isArray(items) || !items.length) return undefined;
  return items.map((item) => ({
    itemId: item.itemId,
    inputDigest: item.inputDigest,
    programVersion: item.programVersion,
    modelVersion: item.modelVersion,
    configDigest: item.configDigest,
    randomness: item.randomness,
    status: item.status,
    dependsOn: [...item.dependsOn],
    ...(item.versionId ? { versionId: item.versionId } : {}),
    ...(item.sha256 ? { sha256: item.sha256 } : {}),
    ...(item.caseId ? { caseId: item.caseId } : {}),
    ...(item.artifactSource === "file" ? { artifactSource: "file" as const } : {}),
  }));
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
  if (!commit) {
    apiLog.info("evolve_round_commit_skipped", {
      reason: accepted.accepted ? "missing commit" : accepted.reason,
      runId: run.id,
    });
    return;
  }

  const items = eventItems(record);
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
