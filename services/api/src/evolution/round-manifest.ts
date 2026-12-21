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
 * E02: publish one complete round manifest after the ledger has accepted it.
 *
 * A succeeded run is not enough. Each completed item is reusable only when its
 * fixed version id and hash still resolve. Version resolution may overlap, but
 * the final commit for one run is serial. A round file becomes immutable only
 * after the combined pointer state names it as committed. An unpublished leftover
 * file is re-checked on retry. The last-published and last-reusable pointers live
 * in one atomically replaced state record, so a failed commit cannot expose one
 * pointer without the other.
 */

import { randomUUID } from "node:crypto";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { resolve } from "node:path";

import { replaceFile } from "../atomic-file.js";
import {
  ROUND_MANIFEST_FORMAT,
  type RoundCommit,
  type RoundManifest,
  type RoundManifestItem,
  RoundCommitLog,
} from "./round-commit.js";
import { assertValidRunId, EvolutionStoreError } from "./store.js";

export const ROUND_MANIFEST_STATE_FORMAT = "sd-evolve-round-state-v1";

export type ResolvedRoundVersion = {
  versionId: string;
  sha256: string;
};

export type RoundManifestItemRecord = RoundManifestItem & {
  reusable: boolean;
  reason?: string;
};

export type PublishedRoundManifest = Omit<RoundManifest, "items"> & {
  items: RoundManifestItemRecord[];
  missing: Array<{ itemId: string; reason: string }>;
};

export type PublishRoundManifestResult = {
  published: boolean;
  manifest?: PublishedRoundManifest;
  reason?: string;
};

export type ResolveRoundVersion = (versionId: string) => Promise<ResolvedRoundVersion | undefined>;

type ManifestPointer = {
  engineRound: number;
  commitId: string;
};

type ManifestState = {
  format: typeof ROUND_MANIFEST_STATE_FORMAT;
  lastPublished?: ManifestPointer;
  lastReusable?: ManifestPointer;
  committed: ManifestPointer[];
};

/** Serialises the final manifest commit that shares one run directory. */
class RunPublishLocks {
  private readonly tails = new Map<string, Promise<unknown>>();

  run<T>(key: string, task: () => Promise<T>): Promise<T> {
    const previous = this.tails.get(key) ?? Promise.resolve();
    const next = previous.then(task, task);
    this.tails.set(key, next.catch(() => undefined));
    return next;
  }
}

const PUBLISH_LOCKS = new RunPublishLocks();

function runDirectory(dataDir: string, runId: string): string {
  assertValidRunId(runId);
  return resolve(dataDir, "evolution", "runs", runId);
}

function statePath(dataDir: string, runId: string): string {
  return resolve(runDirectory(dataDir, runId), "last-round-manifest.json");
}

function legacyReusablePath(dataDir: string, runId: string): string {
  return resolve(runDirectory(dataDir, runId), "last-reusable-round-manifest.json");
}

function roundManifestPath(dataDir: string, runId: string, engineRound: number, commitId: string): string {
  return resolve(runDirectory(dataDir, runId), "round-manifests", `${engineRound}-${commitId}.json`);
}

async function writeAtomic(target: string, body: unknown): Promise<void> {
  const directory = resolve(target, "..");
  await mkdir(directory, { recursive: true });
  const temporary = resolve(directory, `.manifest-${process.pid}-${randomUUID()}.tmp`);
  await writeFile(temporary, `${JSON.stringify(body, null, 2)}\n`, "utf8");
  try {
    await replaceFile(temporary, target);
  } catch (error) {
    await rm(temporary, { force: true });
    throw error;
  }
}

async function readManifest(path: string): Promise<PublishedRoundManifest | undefined> {
  let raw: string;
  try {
    raw = await readFile(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
  let parsed: PublishedRoundManifest;
  try {
    parsed = JSON.parse(raw) as PublishedRoundManifest;
  } catch {
    throw new EvolutionStoreError(`Corrupt evolve round manifest: ${path}`);
  }
  if (parsed.format !== ROUND_MANIFEST_FORMAT || !Array.isArray(parsed.items)) {
    throw new EvolutionStoreError(`Corrupt evolve round manifest: ${path}`);
  }
  return parsed;
}

function asPointer(value: unknown): ManifestPointer | undefined {
  if (!value || typeof value !== "object") return undefined;
  const pointer = value as { engineRound?: number; commitId?: string };
  if (typeof pointer.engineRound !== "number" || typeof pointer.commitId !== "string") return undefined;
  return { engineRound: pointer.engineRound, commitId: pointer.commitId };
}

function samePointer(left: ManifestPointer | undefined, right: ManifestPointer): boolean {
  return Boolean(left && left.engineRound === right.engineRound && left.commitId === right.commitId);
}

async function readLegacyPointer(path: string, runId: string): Promise<ManifestPointer | undefined> {
  let raw: string;
  try {
    raw = await readFile(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
  try {
    return asPointer(JSON.parse(raw));
  } catch {
    throw new EvolutionStoreError(`Corrupt evolve round manifest pointer: ${runId}`);
  }
}

async function readState(dataDir: string, runId: string): Promise<ManifestState> {
  let raw: string;
  try {
    raw = await readFile(statePath(dataDir, runId), "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return { format: ROUND_MANIFEST_STATE_FORMAT, committed: [] };
    }
    throw error;
  }
  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(raw) as Record<string, unknown>;
  } catch {
    throw new EvolutionStoreError(`Corrupt evolve round manifest pointer: ${runId}`);
  }
  if (parsed.format === ROUND_MANIFEST_STATE_FORMAT) {
    const committed = Array.isArray(parsed.committed)
      ? parsed.committed.map(asPointer).filter((item): item is ManifestPointer => Boolean(item))
      : [];
    return {
      format: ROUND_MANIFEST_STATE_FORMAT,
      lastPublished: asPointer(parsed.lastPublished),
      lastReusable: asPointer(parsed.lastReusable),
      committed,
    };
  }
  const lastPublished = asPointer(parsed);
  if (!lastPublished) throw new EvolutionStoreError(`Corrupt evolve round manifest pointer: ${runId}`);
  const lastReusable = await readLegacyPointer(legacyReusablePath(dataDir, runId), runId);
  const committed = [lastPublished, lastReusable].filter((item): item is ManifestPointer => Boolean(item));
  return { format: ROUND_MANIFEST_STATE_FORMAT, lastPublished, lastReusable, committed };
}

function isCommitted(state: ManifestState, pointer: ManifestPointer): boolean {
  return state.committed.some((item) => samePointer(item, pointer))
    || samePointer(state.lastPublished, pointer)
    || samePointer(state.lastReusable, pointer);
}

async function readPointedManifest(
  dataDir: string,
  runId: string,
  pointer: ManifestPointer | undefined,
): Promise<PublishedRoundManifest | undefined> {
  if (!pointer) return undefined;
  return readManifest(roundManifestPath(dataDir, runId, pointer.engineRound, pointer.commitId));
}

function resolvedMatches(item: RoundManifestItem, resolved: ResolvedRoundVersion | undefined): boolean {
  return Boolean(resolved && item.versionId && item.sha256
    && resolved.versionId === item.versionId && resolved.sha256 === item.sha256);
}

function itemIdentity(item: RoundManifestItem): string {
  return JSON.stringify({
    itemId: item.itemId,
    inputDigest: item.inputDigest,
    programVersion: item.programVersion,
    modelVersion: item.modelVersion,
    configDigest: item.configDigest,
    randomness: item.randomness,
    status: item.status,
    versionId: item.versionId ?? null,
    sha256: item.sha256 ?? null,
    dependsOn: item.dependsOn,
    caseId: item.caseId ?? null,
  });
}

function sameItems(left: RoundManifestItem[], right: RoundManifestItem[]): boolean {
  return left.length === right.length && left.every((item, index) => itemIdentity(item) === itemIdentity(right[index]!));
}

async function resolveManifest(
  commit: RoundCommit,
  items: RoundManifestItem[],
  resolveVersion: ResolveRoundVersion,
): Promise<PublishedRoundManifest> {
  const records: RoundManifestItemRecord[] = [];
  const missing: Array<{ itemId: string; reason: string }> = [];
  for (const item of items) {
    if (item.status !== "completed") {
      records.push({ ...item, reusable: false, reason: "item is not completed" });
      missing.push({ itemId: item.itemId, reason: "item is not completed" });
      continue;
    }
    if (!item.versionId || !item.sha256) {
      records.push({ ...item, reusable: false, reason: "completed item has no fixed version" });
      missing.push({ itemId: item.itemId, reason: "completed item has no fixed version" });
      continue;
    }
    const resolved = await resolveVersion(item.versionId);
    if (!resolvedMatches(item, resolved)) {
      records.push({ ...item, reusable: false, reason: "published result is missing or the version or hash does not match" });
      missing.push({ itemId: item.itemId, reason: "published result is missing or the version or hash does not match" });
      continue;
    }
    records.push({ ...item, reusable: true });
  }
  return {
    format: ROUND_MANIFEST_FORMAT,
    runId: commit.runId,
    engineRound: commit.engineRound,
    commitId: commit.commitId,
    endSequence: commit.endSequence,
    items: records,
    missing,
  };
}

function nextState(state: ManifestState, manifest: PublishedRoundManifest): ManifestState {
  const pointer = { engineRound: manifest.engineRound, commitId: manifest.commitId };
  const committed = state.committed.some((item) => samePointer(item, pointer))
    ? state.committed
    : [...state.committed, pointer];
  const lastPublished = !state.lastPublished || manifest.engineRound > state.lastPublished.engineRound
    ? pointer
    : state.lastPublished;
  const lastReusable = reusableItemIds(manifest).length
    && (!state.lastReusable || manifest.engineRound > state.lastReusable.engineRound)
    ? pointer
    : state.lastReusable;
  return { format: ROUND_MANIFEST_STATE_FORMAT, lastPublished, lastReusable, committed };
}

/**
 * Check every item, then publish one complete manifest for an accepted commit.
 *
 * Completed items whose version id or hash does not match stay on the manifest
 * as not reusable. The round file is written first. Both pointers move together
 * in one state replacement, and only a committed round file is immutable.
 */
export async function publishRoundManifest(
  dataDir: string,
  commit: RoundCommit,
  items: RoundManifestItem[],
  resolveVersion: ResolveRoundVersion,
): Promise<PublishRoundManifestResult> {
  const ledger = await new RoundCommitLog(dataDir).read(commit.runId);
  const accepted = ledger.find((item) => item.engineRound === commit.engineRound && item.commitId === commit.commitId);
  if (!accepted || accepted.endSequence !== commit.endSequence) {
    return { published: false, reason: "round commit is not the accepted ledger record" };
  }

  const resolved = await resolveManifest(commit, items, resolveVersion);
  return PUBLISH_LOCKS.run(runDirectory(dataDir, commit.runId), async () => {
    const pointer = { engineRound: commit.engineRound, commitId: commit.commitId };
    const path = roundManifestPath(dataDir, commit.runId, commit.engineRound, commit.commitId);
    const state = await readState(dataDir, commit.runId);
    const existing = await readManifest(path);

    if (existing && isCommitted(state, pointer)) {
      if (!sameItems(existing.items, items)) {
        return {
          published: false,
          manifest: existing,
          reason: "round commit items conflict with the published manifest",
        };
      }
      await writeAtomic(statePath(dataDir, commit.runId), nextState(state, existing));
      return { published: true, manifest: existing };
    }

    await writeAtomic(path, resolved);
    await writeAtomic(statePath(dataDir, commit.runId), nextState(state, resolved));
    return { published: true, manifest: resolved };
  });
}

export async function readLastCompleteManifest(
  dataDir: string,
  runId: string,
): Promise<PublishedRoundManifest | undefined> {
  const state = await readState(dataDir, runId);
  return readPointedManifest(dataDir, runId, state.lastPublished);
}

export async function readLastReusableManifest(
  dataDir: string,
  runId: string,
): Promise<PublishedRoundManifest | undefined> {
  const state = await readState(dataDir, runId);
  return readPointedManifest(dataDir, runId, state.lastReusable);
}

export function reusableItemIds(manifest: PublishedRoundManifest | undefined): string[] {
  return manifest?.items.filter((item) => item.reusable).map((item) => item.itemId) ?? [];
}
