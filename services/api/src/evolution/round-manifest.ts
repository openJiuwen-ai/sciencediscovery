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
 * file is re-checked on retry, even when that leftover cannot be parsed. A
 * committed record whose file is missing or corrupt is reported as damaged and
 * is not rewritten by an ordinary retry. Read, publish and replay all require
 * one accepted ledger record whose runId, engineRound, commitId and endSequence
 * match both the request and the stored manifest. Identity fields are checked
 * against the E01 rules before they are compared. Delete and the final commit
 * share one serial queue for the run directory. The last-published and
 * last-reusable pointers live in one atomically replaced state record, so a
 * failed commit cannot expose one pointer without the other.
 */

import { randomUUID } from "node:crypto";
import { mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { resolve } from "node:path";

import { replaceFile } from "../atomic-file.js";
import {
  ROUND_MANIFEST_FORMAT,
  type RoundCommit,
  type RoundManifest,
  type RoundManifestItem,
  isRoundCommit,
  RoundCommitLog,
} from "./round-commit.js";
import { assertValidRunId, EvolutionStoreError, withEvolutionRunLock } from "./store.js";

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

export type ManifestState = {
  format: typeof ROUND_MANIFEST_STATE_FORMAT;
  lastPublished?: ManifestPointer;
  lastReusable?: ManifestPointer;
  committed: ManifestPointer[];
};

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

type ManifestInspection =
  | { status: "missing" }
  | { status: "corrupt" }
  | { status: "ok"; manifest: PublishedRoundManifest };

async function inspectManifest(path: string): Promise<ManifestInspection> {
  let raw: string;
  try {
    raw = await readFile(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { status: "missing" };
    throw error;
  }
  try {
    const parsed = JSON.parse(raw) as PublishedRoundManifest;
    if (parsed.format !== ROUND_MANIFEST_FORMAT || !Array.isArray(parsed.items) || !isRoundCommit(parsed)) {
      return { status: "corrupt" };
    }
    return { status: "ok", manifest: parsed };
  } catch {
    return { status: "corrupt" };
  }
}

async function readManifest(path: string): Promise<PublishedRoundManifest | undefined> {
  const inspected = await inspectManifest(path);
  if (inspected.status !== "ok") return undefined;
  return inspected.manifest;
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

export async function readRoundManifestState(dataDir: string, runId: string): Promise<ManifestState> {
  return readState(dataDir, runId);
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
  const committed = await legacyCommitted(dataDir, runId, lastPublished, lastReusable);
  return { format: ROUND_MANIFEST_STATE_FORMAT, lastPublished, lastReusable, committed };
}

async function legacyCommitted(
  dataDir: string,
  runId: string,
  lastPublished: ManifestPointer,
  lastReusable: ManifestPointer | undefined,
): Promise<ManifestPointer[]> {
  const committed = new Map<string, ManifestPointer>();
  for (const pointer of [lastPublished, lastReusable]) {
    if (pointer) committed.set(`${pointer.engineRound}:${pointer.commitId}`, pointer);
  }
  for (const commit of await new RoundCommitLog(dataDir).read(runId)) {
    if (commit.engineRound <= lastPublished.engineRound) {
      committed.set(`${commit.engineRound}:${commit.commitId}`, {
        engineRound: commit.engineRound,
        commitId: commit.commitId,
      });
    }
  }
  let names: string[] = [];
  try {
    names = await readdir(resolve(runDirectory(dataDir, runId), "round-manifests"));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  for (const name of names) {
    const match = /^(\d+)-(.+)\.json$/u.exec(name);
    if (!match) continue;
    const engineRound = Number(match[1]);
    const commitId = match[2];
    if (!Number.isInteger(engineRound) || engineRound < 1 || !commitId) continue;
    if (engineRound <= lastPublished.engineRound) {
      committed.set(`${engineRound}:${commitId}`, { engineRound, commitId });
    }
  }
  return [...committed.values()];
}

function isCommitted(state: ManifestState, pointer: ManifestPointer): boolean {
  return state.committed.some((item) => samePointer(item, pointer))
    || samePointer(state.lastPublished, pointer)
    || samePointer(state.lastReusable, pointer);
}

function sameCommit(left: RoundCommit, right: RoundCommit): boolean {
  return isRoundCommit(left) && isRoundCommit(right)
    && left.runId === right.runId
    && left.engineRound === right.engineRound
    && left.commitId === right.commitId
    && left.endSequence === right.endSequence;
}

function identityMatches(manifest: PublishedRoundManifest, commit: RoundCommit): boolean {
  return isRoundCommit(manifest) && isRoundCommit(commit)
    && manifest.runId === commit.runId
    && manifest.engineRound === commit.engineRound
    && manifest.commitId === commit.commitId
    && manifest.endSequence === commit.endSequence;
}

function pointerMatches(manifest: PublishedRoundManifest, runId: string, pointer: ManifestPointer): boolean {
  return manifest.runId === runId
    && manifest.engineRound === pointer.engineRound
    && manifest.commitId === pointer.commitId;
}

async function acceptedCommit(dataDir: string, commit: RoundCommit): Promise<RoundCommit | undefined> {
  return (await new RoundCommitLog(dataDir).read(commit.runId)).find((item) => sameCommit(item, commit));
}

async function acceptedPointer(
  dataDir: string,
  runId: string,
  pointer: ManifestPointer,
): Promise<RoundCommit | undefined> {
  return (await new RoundCommitLog(dataDir).read(runId)).find((item) =>
    item.runId === runId && item.engineRound === pointer.engineRound && item.commitId === pointer.commitId);
}

async function readPointedManifest(
  dataDir: string,
  runId: string,
  pointer: ManifestPointer | undefined,
): Promise<PublishedRoundManifest | undefined> {
  if (!pointer) return undefined;
  const manifest = await readManifest(roundManifestPath(dataDir, runId, pointer.engineRound, pointer.commitId));
  if (!manifest || !pointerMatches(manifest, runId, pointer)) return undefined;
  const accepted = await acceptedPointer(dataDir, runId, pointer);
  if (!accepted || !identityMatches(manifest, accepted)) return undefined;
  return manifest;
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

function nextState(state: ManifestState, commit: RoundCommit, manifest: PublishedRoundManifest): ManifestState {
  const pointer = { engineRound: commit.engineRound, commitId: commit.commitId };
  const committed = state.committed.some((item) => samePointer(item, pointer))
    ? state.committed
    : [...state.committed, pointer];
  const lastPublished = !state.lastPublished || commit.engineRound > state.lastPublished.engineRound
    ? pointer
    : state.lastPublished;
  const lastReusable = reusableItemIds(manifest).length
    && (!state.lastReusable || commit.engineRound > state.lastReusable.engineRound)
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
  options: { lockHeld?: boolean } = {},
): Promise<PublishRoundManifestResult> {
  if (!isRoundCommit(commit)) {
    return { published: false, reason: "round commit is not the accepted ledger record" };
  }
  const accepted = await acceptedCommit(dataDir, commit);
  if (!accepted) {
    return { published: false, reason: "round commit is not the accepted ledger record" };
  }

  const pointer = { engineRound: commit.engineRound, commitId: commit.commitId };
  const path = roundManifestPath(dataDir, commit.runId, commit.engineRound, commit.commitId);
  const preview = await readState(dataDir, commit.runId);
  const resolved = isCommitted(preview, pointer) ? undefined : await resolveManifest(commit, items, resolveVersion);

  const publishLocked = async () => {
    const current = await acceptedCommit(dataDir, commit);
    if (!current) {
      return { published: false, reason: "round commit is not the accepted ledger record" };
    }
    const state = await readState(dataDir, commit.runId);
    const existing = await inspectManifest(path);

    if (isCommitted(state, pointer)) {
      if (existing.status !== "ok" || !identityMatches(existing.manifest, current) || !identityMatches(existing.manifest, commit)) {
        return { published: false, reason: "committed round manifest is missing or corrupt" };
      }
      if (!sameItems(existing.manifest.items, items)) {
        return {
          published: false,
          manifest: existing.manifest,
          reason: "round commit items conflict with the published manifest",
        };
      }
      return { published: true, manifest: existing.manifest };
    }

    if (existing.status === "ok" && identityMatches(existing.manifest, current) && !sameItems(existing.manifest.items, items)) {
      return {
        published: false,
        manifest: existing.manifest,
        reason: "round commit items conflict with the unpublished manifest",
      };
    }

    const manifest = resolved ?? await resolveManifest(commit, items, resolveVersion);
    await writeAtomic(path, manifest);
    await writeAtomic(statePath(dataDir, commit.runId), nextState(state, commit, manifest));
    return { published: true, manifest };
  };
  if (options.lockHeld) return publishLocked();
  return withEvolutionRunLock(dataDir, commit.runId, publishLocked);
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

/** Read one committed round by the identity the user selected. */
export async function readCommittedRoundManifest(
  dataDir: string,
  runId: string,
  engineRound: number,
  commitId: string,
): Promise<PublishedRoundManifest | undefined> {
  if (!Number.isInteger(engineRound) || engineRound < 1 || typeof commitId !== "string" || !commitId) {
    return undefined;
  }
  const state = await readState(dataDir, runId);
  const pointer = state.committed.find((item) => item.engineRound === engineRound && item.commitId === commitId);
  if (!pointer) return undefined;
  return readPointedManifest(dataDir, runId, pointer);
}

/**
 * Whether a ledger commit already has a readable published manifest.
 *
 * A missing pointer means the round was not published. A pointer whose file is
 * missing, unreadable, or bound to a different commit is damaged and must not
 * be treated as unpublished.
 */
export async function inspectRoundPublication(
  dataDir: string,
  runId: string,
  engineRound: number,
  commitId: string,
): Promise<"unpublished" | "published" | "damaged"> {
  const pointer = { engineRound, commitId };
  const state = await readState(dataDir, runId);
  if (!isCommitted(state, pointer)) return "unpublished";
  const existing = await inspectManifest(roundManifestPath(dataDir, runId, engineRound, commitId));
  if (existing.status !== "ok") return "damaged";
  const accepted = await acceptedPointer(dataDir, runId, pointer);
  if (!accepted || !identityMatches(existing.manifest, accepted) || !pointerMatches(existing.manifest, runId, pointer)) {
    return "damaged";
  }
  return "published";
}

export function reusableItemIds(manifest: PublishedRoundManifest | undefined): string[] {
  return manifest?.items.filter((item) => item.reusable).map((item) => item.itemId) ?? [];
}
