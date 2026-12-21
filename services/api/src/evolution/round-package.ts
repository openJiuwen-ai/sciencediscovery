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
  type PublishedRoundManifest,
} from "./round-manifest.js";
import { evolutionRunDirectory, isValidRunId } from "./store.js";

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

async function readStateFile(dataDir: string, runId: string): Promise<RoundHandover["state"]> {
  try {
    const parsed = JSON.parse(await readFile(resolve(evolutionRunDirectory(dataDir, runId), "last-round-manifest.json"), "utf8")) as Record<string, unknown>;
    if (parsed.format !== ROUND_MANIFEST_STATE_FORMAT) {
      return { format: ROUND_MANIFEST_STATE_FORMAT, committed: [] };
    }
    const committed = Array.isArray(parsed.committed)
      ? parsed.committed.map(asPointer).filter((item): item is { engineRound: number; commitId: string } => Boolean(item))
      : [];
    return {
      format: ROUND_MANIFEST_STATE_FORMAT,
      lastPublished: asPointer(parsed.lastPublished),
      lastReusable: asPointer(parsed.lastReusable),
      committed,
    };
  } catch {
    return { format: ROUND_MANIFEST_STATE_FORMAT, committed: [] };
  }
}

export async function exportRoundHandover(
  dataDir: string,
  runId: string,
  omissions: string[] = [],
): Promise<RoundHandover | undefined> {
  if (!isValidRunId(runId)) return undefined;
  const commits = await new RoundCommitLog(dataDir).read(runId);
  const state = await readStateFile(dataDir, runId);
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
  return { format: ROUND_HANDOVER_FORMAT, runId, commits, state, manifests };
}

function remapCommit(commit: RoundCommit, targetRunId: string): RoundCommit {
  return { ...commit, runId: targetRunId };
}

function remapManifest(manifest: PublishedRoundManifest, targetRunId: string): PublishedRoundManifest {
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
    .filter((item): item is { engineRound: number; commitId: string } => Boolean(item))
    .filter((pointer) => restoredManifests.some((manifest) =>
      manifest.engineRound === pointer.engineRound && manifest.commitId === pointer.commitId));
  for (const pointer of handover.state?.committed ?? []) {
    const parsed = asPointer(pointer);
    if (!parsed) continue;
    if (!committed.some((item) => item.engineRound === parsed.engineRound && item.commitId === parsed.commitId)) {
      omissions.push(`evolve:${sourceRunId}:committed round ${parsed.engineRound}/${parsed.commitId} is missing after import`);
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
  return restoredManifests.length > 0;
}
