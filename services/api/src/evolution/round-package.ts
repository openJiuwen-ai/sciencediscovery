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
 * E04: carry committed round manifests through a research package.
 *
 * Export copies the ledger, the committed manifests and the pointer state.
 * Import remaps every runId onto the local restored run. Missing files and
 * older packages without a handover stay explainable. Restored manifests are
 * history until a writable copy revalidates local versions; a snapshot still
 * cannot start a continuation.
 */

import { randomUUID } from "node:crypto";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { resolve } from "node:path";

import { replaceFile } from "../atomic-file.js";
import {
  ROUND_COMMIT_FORMAT,
  ROUND_MANIFEST_FORMAT,
  type RoundCommit,
  isRoundCommit,
  RoundCommitLog,
} from "./round-commit.js";
import {
  ROUND_MANIFEST_STATE_FORMAT,
  readCommittedRoundManifest,
  readRoundManifestState,
  type PublishedRoundManifest,
} from "./round-manifest.js";
import { collectManifestArtifacts, restoreRunArtifacts, type RoundArtifactRecord } from "./round-artifact.js";
import { ensureScopedRoundVersionCatalog } from "./round-continue.js";
import { evolutionRunDirectory, isValidRunId, type EvolutionStore } from "./store.js";

export const ROUND_HANDOVER_FORMAT = "sd-evolve-round-handover-v1";

export type RoundHandover = {
  format: typeof ROUND_HANDOVER_FORMAT;
  runId: string;
  commits: RoundCommit[];
  state: {
    format: typeof ROUND_MANIFEST_STATE_FORMAT;
    lastPublished?: { engineRound: number; commitId: string };
    lastReusable?: { engineRound: number; commitId: string };
    committed: Array<{ engineRound: number; commitId: string }>;
  };
  manifests: PublishedRoundManifest[];
  artifacts?: RoundArtifactRecord[];
};

async function writeAtomic(target: string, body: unknown): Promise<void> {
  const directory = resolve(target, "..");
  await mkdir(directory, { recursive: true });
  const temporary = resolve(directory, `.handover-${process.pid}-${randomUUID()}.tmp`);
  await writeFile(temporary, `${JSON.stringify(body, null, 2)}\n`, "utf8");
  try {
    await replaceFile(temporary, target);
  } catch (error) {
    await rm(temporary, { force: true });
    throw error;
  }
}

function asPointer(value: unknown): { engineRound: number; commitId: string } | undefined {
  if (!value || typeof value !== "object") return undefined;
  const pointer = value as { engineRound?: unknown; commitId?: unknown };
  if (!Number.isInteger(pointer.engineRound) || Number(pointer.engineRound) < 1 || typeof pointer.commitId !== "string") {
    return undefined;
  }
  return { engineRound: Number(pointer.engineRound), commitId: pointer.commitId };
}

export async function exportRoundHandover(
  dataDir: string,
  runId: string,
  omissions: string[] = [],
  store?: EvolutionStore,
): Promise<RoundHandover | undefined> {
  if (!isValidRunId(runId)) return undefined;
  const commits = await new RoundCommitLog(dataDir).read(runId);
  let state: RoundHandover["state"];
  try {
    state = await readRoundManifestState(dataDir, runId);
  } catch (error) {
    omissions.push(`evolve:${runId}:round manifest state is damaged: ${error instanceof Error ? error.message : "unreadable"}`);
    return undefined;
  }
  if (!commits.length && !state.committed.length) return undefined;
  const manifests: PublishedRoundManifest[] = [];
  for (const pointer of state.committed) {
    const manifest = await readCommittedRoundManifest(dataDir, runId, pointer.engineRound, pointer.commitId);
    if (!manifest) {
      omissions.push(`evolve:${runId}:committed round ${pointer.engineRound}/${pointer.commitId} is missing or unreadable`);
      continue;
    }
    manifests.push(manifest);
  }
  const versionIds = manifests.flatMap((manifest) =>
    manifest.items.map((item) => item.versionId).filter((versionId): versionId is string => Boolean(versionId)));
  const artifacts = store ? await collectManifestArtifacts(store, runId, versionIds) : [];
  return {
    format: ROUND_HANDOVER_FORMAT,
    runId,
    commits,
    state,
    manifests,
    ...(artifacts.length ? { artifacts } : {}),
  };
}

function remapCommit(commit: RoundCommit, targetRunId: string): RoundCommit {
  return { ...commit, runId: targetRunId };
}

function validManifestItems(manifest: PublishedRoundManifest): boolean {
  return Array.isArray(manifest.items) && manifest.items.every((item) =>
    item && typeof item.itemId === "string" && Array.isArray(item.dependsOn));
}

export function inspectRoundHandover(sourceRunId: string, payload: unknown): string | undefined {
  if (payload === undefined || payload === null) return undefined;
  if (!payload || typeof payload !== "object") return "round handover is not an object";
  const handover = payload as Partial<RoundHandover>;
  if (handover.format !== ROUND_HANDOVER_FORMAT) return "round handover format is unsupported";
  if (handover.runId !== sourceRunId) return "round handover belongs to another run";
  if (!Array.isArray(handover.commits) || !handover.commits.length) return "round handover has no accepted commit";
  if (handover.commits.some((commit) => !isRoundCommit(commit) || commit.runId !== sourceRunId)) {
    return "round handover commit belongs to another run";
  }
  if (handover.manifests !== undefined && !Array.isArray(handover.manifests)) return "round handover manifests are invalid";
  for (const manifest of handover.manifests ?? []) {
    if (!manifest || !validManifestItems(manifest)) return "round manifest items are incomplete";
  }
  if (handover.artifacts !== undefined) {
    if (!Array.isArray(handover.artifacts)) return "round handover artifacts are invalid";
    for (const artifact of handover.artifacts) {
      if (!artifact || typeof artifact.versionId !== "string" || typeof artifact.sha256 !== "string" || typeof artifact.content !== "string") {
        return "round handover artifacts are invalid";
      }
    }
  }
  return undefined;
}

function remapManifest(manifest: PublishedRoundManifest, targetRunId: string): PublishedRoundManifest {
  if (!validManifestItems(manifest)) {
    throw new Error("round manifest items are incomplete");
  }
  return {
    ...manifest,
    runId: targetRunId,
    items: manifest.items.map((item) => ({ ...item, dependsOn: [...item.dependsOn] })),
  };
}

export async function restoreRoundHandover(
  dataDir: string,
  targetRunId: string,
  sourceRunId: string,
  payload: unknown,
  omissions: string[],
): Promise<boolean> {
  if (payload === undefined || payload === null) {
    omissions.push(`evolve:${sourceRunId}:package has no round manifest; history view only`);
    return false;
  }
  if (!payload || typeof payload !== "object") {
    omissions.push(`evolve:${sourceRunId}:round handover is not an object`);
    return false;
  }
  const handover = payload as Partial<RoundHandover>;
  if (handover.format !== ROUND_HANDOVER_FORMAT) {
    omissions.push(`evolve:${sourceRunId}:round handover format is unsupported`);
    return false;
  }
  if (handover.runId !== sourceRunId) {
    omissions.push(`evolve:${sourceRunId}:round handover belongs to another run`);
    return false;
  }
  const commits = Array.isArray(handover.commits) ? handover.commits.filter(isRoundCommit) : [];
  if (!commits.length) {
    omissions.push(`evolve:${sourceRunId}:round handover has no accepted commit`);
    return false;
  }
  if (commits.some((commit) => commit.runId !== sourceRunId)) {
    omissions.push(`evolve:${sourceRunId}:round handover commit belongs to another run`);
    return false;
  }
  const remappedCommits = commits.map((commit) => remapCommit(commit, targetRunId));
  const manifests = Array.isArray(handover.manifests) ? handover.manifests : [];
  const restoredManifests: PublishedRoundManifest[] = [];
  for (const manifest of manifests) {
    if (!manifest || manifest.format !== ROUND_MANIFEST_FORMAT || !isRoundCommit(manifest)) {
      omissions.push(`evolve:${sourceRunId}:round manifest is incomplete`);
      continue;
    }
    if (manifest.runId !== sourceRunId) {
      omissions.push(`evolve:${sourceRunId}:round manifest belongs to another run`);
      continue;
    }
    const accepted = remappedCommits.find((commit) =>
      commit.engineRound === manifest.engineRound
      && commit.commitId === manifest.commitId
      && commit.endSequence === manifest.endSequence);
    if (!accepted) {
      omissions.push(`evolve:${sourceRunId}:round ${manifest.engineRound}/${manifest.commitId} has no matching local commit`);
      continue;
    }
    restoredManifests.push(remapManifest(manifest, targetRunId));
  }

  const committed = (handover.state?.committed ?? [])
    .map(asPointer)
    .filter((item): item is { engineRound: number; commitId: string } => Boolean(item));
  for (const pointer of committed) {
    if (!restoredManifests.some((manifest) =>
      manifest.engineRound === pointer.engineRound && manifest.commitId === pointer.commitId)) {
      omissions.push(`evolve:${sourceRunId}:committed round ${pointer.engineRound}/${pointer.commitId} is missing after import`);
    }
  }

  const runDirectory = evolutionRunDirectory(dataDir, targetRunId);
  await writeAtomic(resolve(runDirectory, "round-commits.json"), {
    format: ROUND_COMMIT_FORMAT,
    commits: remappedCommits,
  });
  for (const manifest of restoredManifests) {
    await writeAtomic(
      resolve(runDirectory, "round-manifests", `${manifest.engineRound}-${manifest.commitId}.json`),
      manifest,
    );
  }
  const lastPublished = asPointer(handover.state?.lastPublished);
  const lastReusable = asPointer(handover.state?.lastReusable);
  await writeAtomic(resolve(runDirectory, "last-round-manifest.json"), {
    format: ROUND_MANIFEST_STATE_FORMAT,
    ...(lastPublished && committed.some((item) => item.engineRound === lastPublished.engineRound && item.commitId === lastPublished.commitId)
      ? { lastPublished }
      : {}),
    ...(lastReusable && committed.some((item) => item.engineRound === lastReusable.engineRound && item.commitId === lastReusable.commitId)
      ? { lastReusable }
      : {}),
    committed,
  });
  await restoreRunArtifacts(dataDir, targetRunId, Array.isArray(handover.artifacts) ? handover.artifacts : undefined);
  return restoredManifests.length > 0;
}

export async function isolateRestoredScopeVersions(dataDir: string, researchScopeId: string | undefined): Promise<void> {
  if (!researchScopeId) return;
  await ensureScopedRoundVersionCatalog(dataDir, researchScopeId);
}
