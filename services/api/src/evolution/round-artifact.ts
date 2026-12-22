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
 * Local files for one compute-round item.
 *
 * Version ids include the source run. Publication and reuse hash the bytes on
 * disk. A catalog entry alone is not enough for a file-backed version.
 */

import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { resolve } from "node:path";

import { replaceFile } from "../atomic-file.js";

import type { RoundManifestItem } from "./round-commit.js";
import {
  readCommittedRoundManifest,
  readRoundManifestState,
  type ResolveRoundVersion,
  type ResolvedRoundVersion,
} from "./round-manifest.js";
import { assertValidRunId, type EvolutionStore } from "./store.js";

const VERSION_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const ARTIFACT_INDEX_FORMAT = "sd-evolve-round-artifacts-v1";

/** Serialises index read-modify-write for one run. Never acquired around the run lock. */
class ArtifactIndexLocks {
  private readonly tails = new Map<string, Promise<unknown>>();

  run<T>(key: string, task: () => Promise<T>): Promise<T> {
    const previous = this.tails.get(key) ?? Promise.resolve();
    const next = previous.then(task, task);
    this.tails.set(key, next.catch(() => undefined));
    return next;
  }
}

const ARTIFACT_INDEX_LOCKS = new ArtifactIndexLocks();

export const STUB_FIRST_ROUND_ITEMS = ["A", "B"] as const;

export type RoundArtifactRecord = {
  versionId: string;
  sha256: string;
  content: string;
};

type ArtifactIndex = {
  format: typeof ARTIFACT_INDEX_FORMAT;
  versions: Record<string, string>;
};

export function stubRoundVersionId(runId: string, itemId: string): string {
  return `ver-${runId}-${itemId}`;
}

/**
 * Version file for one diagnostic item.
 *
 * The first round keeps `ver-<runId>-<itemId>` so manifests already published
 * with that id stay readable. A later round gets its own id and must not reuse
 * the earlier file.
 */
export function diagnosticRoundVersionId(
  runId: string,
  engineRound: number,
  commitId: string,
  itemId: string,
): string {
  if (engineRound === 1) return stubRoundVersionId(runId, itemId);
  return `ver-${createHash("sha256").update(JSON.stringify({
    runId,
    engineRound,
    commitId,
    itemId,
  })).digest("hex")}`;
}

export function stubRoundItem(runId: string, itemId: string): RoundManifestItem {
  return {
    itemId,
    inputDigest: `digest-${itemId}`,
    programVersion: "prog-1",
    modelVersion: "model-1",
    configDigest: "cfg-1",
    randomness: "seed-0",
    status: "completed",
    versionId: stubRoundVersionId(runId, itemId),
    sha256: "",
    dependsOn: [],
    artifactSource: "file",
  };
}

export function roundArtifactPath(dataDir: string, runId: string, versionId: string): string {
  assertValidRunId(runId);
  if (!VERSION_ID_PATTERN.test(versionId)) {
    throw new Error(`round artifact version id is invalid: ${versionId}`);
  }
  return resolve(dataDir, "evolution", "runs", runId, "round-artifacts", versionId);
}

function artifactIndexPath(dataDir: string, runId: string): string {
  assertValidRunId(runId);
  return resolve(dataDir, "evolution", "runs", runId, "round-artifacts", "index.json");
}

export function hashRoundArtifact(content: Buffer | string): string {
  return createHash("sha256").update(content).digest("hex");
}

async function readArtifactIndex(dataDir: string, runId: string): Promise<ArtifactIndex> {
  try {
    const parsed = JSON.parse(await readFile(artifactIndexPath(dataDir, runId), "utf8")) as ArtifactIndex;
    if (parsed.format !== ARTIFACT_INDEX_FORMAT || !parsed.versions || typeof parsed.versions !== "object") {
      return { format: ARTIFACT_INDEX_FORMAT, versions: {} };
    }
    return parsed;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return { format: ARTIFACT_INDEX_FORMAT, versions: {} };
    }
    throw error;
  }
}

async function writeArtifactIndex(dataDir: string, runId: string, versions: Record<string, string>): Promise<void> {
  const directory = resolve(dataDir, "evolution", "runs", runId, "round-artifacts");
  await mkdir(directory, { recursive: true });
  const target = artifactIndexPath(dataDir, runId);
  const temporary = resolve(directory, `.index-${process.pid}-${randomUUID()}.tmp`);
  const body = `${JSON.stringify({
    format: ARTIFACT_INDEX_FORMAT,
    versions,
  } satisfies ArtifactIndex, null, 2)}\n`;
  await writeFile(temporary, body, "utf8");
  try {
    await replaceFile(temporary, target);
  } catch (error) {
    await rm(temporary, { force: true });
    throw error;
  }
}

/** Record an existing file in the index. Matching bytes are not written again. */
export async function recordRoundArtifactIndex(
  dataDir: string,
  runId: string,
  versionId: string,
  sha256: string,
): Promise<void> {
  const directory = resolve(dataDir, "evolution", "runs", runId, "round-artifacts");
  await ARTIFACT_INDEX_LOCKS.run(directory, async () => {
    const index = await readArtifactIndex(dataDir, runId);
    if (index.versions[versionId] === sha256) return;
    index.versions[versionId] = sha256;
    await writeArtifactIndex(dataDir, runId, index.versions);
  });
}

export async function writeRoundArtifact(
  dataDir: string,
  runId: string,
  versionId: string,
  content: string,
): Promise<ResolvedRoundVersion> {
  const path = roundArtifactPath(dataDir, runId, versionId);
  await mkdir(resolve(path, ".."), { recursive: true });
  await writeFile(path, content, "utf8");
  const sha256 = hashRoundArtifact(content);
  const directory = resolve(dataDir, "evolution", "runs", runId, "round-artifacts");
  await ARTIFACT_INDEX_LOCKS.run(directory, async () => {
    const index = await readArtifactIndex(dataDir, runId);
    index.versions[versionId] = sha256;
    await writeArtifactIndex(dataDir, runId, index.versions);
  });
  return { versionId, sha256 };
}

export async function readRoundArtifactBytes(
  dataDir: string,
  runId: string,
  versionId: string,
): Promise<Buffer | undefined> {
  try {
    return await readFile(roundArtifactPath(dataDir, runId, versionId));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

/** Decode artifact bytes only when they are valid UTF-8. Replacement characters
 *  must not hide a damaged file that still happens to match a previous digest. */
export function decodeRoundArtifactBytes(bytes: Buffer): string | undefined {
  const content = bytes.toString("utf8");
  return Buffer.from(content, "utf8").equals(bytes) ? content : undefined;
}

export async function readRoundArtifactContent(
  dataDir: string,
  runId: string,
  versionId: string,
): Promise<string | undefined> {
  const bytes = await readRoundArtifactBytes(dataDir, runId, versionId);
  return bytes === undefined ? undefined : decodeRoundArtifactBytes(bytes);
}

export async function resolveRoundArtifact(
  dataDir: string,
  runId: string,
  versionId: string,
): Promise<ResolvedRoundVersion | undefined> {
  const bytes = await readRoundArtifactBytes(dataDir, runId, versionId);
  if (!bytes || decodeRoundArtifactBytes(bytes) === undefined) return undefined;
  return { versionId, sha256: hashRoundArtifact(bytes) };
}

export async function versionIsFileBacked(dataDir: string, runId: string, versionId: string): Promise<boolean> {
  const index = await readArtifactIndex(dataDir, runId);
  if (index.versions[versionId]) return true;
  return Boolean(await resolveRoundArtifact(dataDir, runId, versionId));
}

async function committedVersionIsFileBacked(dataDir: string, runId: string, versionId: string): Promise<boolean> {
  try {
    const state = await readRoundManifestState(dataDir, runId);
    for (const pointer of state.committed) {
      const manifest = await readCommittedRoundManifest(dataDir, runId, pointer.engineRound, pointer.commitId);
      if (manifest?.items.some((item) => item.versionId === versionId && item.artifactSource === "file")) {
        return true;
      }
    }
  } catch {
    return false;
  }
  return false;
}

export function artifactResolver(dataDir: string, runId: string, fallback?: ResolveRoundVersion): ResolveRoundVersion {
  return async (versionId) => {
    const local = await resolveRoundArtifact(dataDir, runId, versionId);
    if (local) return local;
    if (await versionIsFileBacked(dataDir, runId, versionId)) return undefined;
    if (await committedVersionIsFileBacked(dataDir, runId, versionId)) return undefined;
    return fallback?.(versionId);
  };
}

export async function runLineage(store: EvolutionStore, runId: string): Promise<string[]> {
  const ids: string[] = [];
  const seen = new Set<string>();
  let current: string | undefined = runId;
  while (current && !seen.has(current)) {
    seen.add(current);
    ids.push(current);
    const run = await store.readRun(current);
    current = run?.resumedFromRunId;
  }
  return ids;
}

export async function readLineageArtifactContent(
  store: EvolutionStore,
  runId: string,
  versionId: string,
): Promise<string | undefined> {
  for (const id of await runLineage(store, runId)) {
    const content = await readRoundArtifactContent(store.dataDir, id, versionId);
    if (content !== undefined) return content;
  }
  return undefined;
}

export function lineageArtifactResolver(
  store: EvolutionStore,
  runId: string,
  fallback?: ResolveRoundVersion,
): ResolveRoundVersion {
  return async (versionId) => {
    const dataDir = store.dataDir;
    let fileBacked = false;
    for (const id of await runLineage(store, runId)) {
      const local = await resolveRoundArtifact(dataDir, id, versionId);
      if (local) return local;
      if (await versionIsFileBacked(dataDir, id, versionId)) fileBacked = true;
      if (await committedVersionIsFileBacked(dataDir, id, versionId)) fileBacked = true;
    }
    if (fileBacked) return undefined;
    return fallback?.(versionId);
  };
}

export async function materializeStubRoundItems(
  dataDir: string,
  runId: string,
): Promise<RoundManifestItem[]> {
  const items: RoundManifestItem[] = [];
  for (const itemId of STUB_FIRST_ROUND_ITEMS) {
    const versionId = stubRoundVersionId(runId, itemId);
    const written = await writeRoundArtifact(
      dataDir,
      runId,
      versionId,
      `stub-round:${runId}:${itemId}`,
    );
    items.push({ ...stubRoundItem(runId, itemId), versionId: written.versionId, sha256: written.sha256 });
  }
  return items;
}

export async function collectManifestArtifacts(
  store: EvolutionStore,
  runId: string,
  versionIds: string[],
): Promise<RoundArtifactRecord[]> {
  const records: RoundArtifactRecord[] = [];
  const seen = new Set<string>();
  for (const versionId of versionIds) {
    if (!versionId || seen.has(versionId) || !VERSION_ID_PATTERN.test(versionId)) continue;
    seen.add(versionId);
    for (const id of await runLineage(store, runId)) {
      const bytes = await readRoundArtifactBytes(store.dataDir, id, versionId);
      if (!bytes) continue;
      const content = decodeRoundArtifactBytes(bytes);
      if (content === undefined) break;
      records.push({ versionId, sha256: hashRoundArtifact(bytes), content });
      break;
    }
  }
  return records;
}

export async function restoreRunArtifacts(
  dataDir: string,
  runId: string,
  artifacts: RoundArtifactRecord[] | undefined,
): Promise<void> {
  if (!artifacts?.length) return;
  for (const artifact of artifacts) {
    if (!VERSION_ID_PATTERN.test(artifact.versionId) || typeof artifact.content !== "string") continue;
    const written = await writeRoundArtifact(dataDir, runId, artifact.versionId, artifact.content);
    if (artifact.sha256 && artifact.sha256 !== written.sha256) {
      throw new Error(`restored artifact hash does not match: ${artifact.versionId}`);
    }
  }
}
