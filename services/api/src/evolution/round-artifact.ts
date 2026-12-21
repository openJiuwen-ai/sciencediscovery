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
 * The first synthetic stub round writes these files during the run. Publication
 * hashes the bytes on disk; a catalog entry alone is not enough.
 */

import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";

import type { RoundManifestItem } from "./round-commit.js";
import type { ResolveRoundVersion, ResolvedRoundVersion } from "./round-manifest.js";
import { assertValidRunId } from "./store.js";

const VERSION_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;

export const STUB_FIRST_ROUND_ITEMS = ["A", "B"] as const;

export function stubRoundItem(itemId: string): RoundManifestItem {
  return {
    itemId,
    inputDigest: `digest-${itemId}`,
    programVersion: "prog-1",
    modelVersion: "model-1",
    configDigest: "cfg-1",
    randomness: "seed-0",
    status: "completed",
    versionId: `ver-${itemId}`,
    sha256: "",
    dependsOn: [],
  };
}

export function roundArtifactPath(dataDir: string, runId: string, versionId: string): string {
  assertValidRunId(runId);
  if (!VERSION_ID_PATTERN.test(versionId)) {
    throw new Error(`round artifact version id is invalid: ${versionId}`);
  }
  return resolve(dataDir, "evolution", "runs", runId, "round-artifacts", versionId);
}

export function hashRoundArtifact(content: Buffer | string): string {
  return createHash("sha256").update(content).digest("hex");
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
  return { versionId, sha256: hashRoundArtifact(content) };
}

export async function resolveRoundArtifact(
  dataDir: string,
  runId: string,
  versionId: string,
): Promise<ResolvedRoundVersion | undefined> {
  try {
    const content = await readFile(roundArtifactPath(dataDir, runId, versionId));
    return { versionId, sha256: hashRoundArtifact(content) };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

export function artifactResolver(dataDir: string, runId: string, fallback?: ResolveRoundVersion): ResolveRoundVersion {
  return async (versionId) => {
    const local = await resolveRoundArtifact(dataDir, runId, versionId);
    if (local) return local;
    return fallback?.(versionId);
  };
}

export async function materializeStubRoundItems(
  dataDir: string,
  runId: string,
): Promise<RoundManifestItem[]> {
  const items: RoundManifestItem[] = [];
  for (const itemId of STUB_FIRST_ROUND_ITEMS) {
    const written = await writeRoundArtifact(
      dataDir,
      runId,
      `ver-${itemId}`,
      `stub-round:${runId}:${itemId}`,
    );
    items.push({ ...stubRoundItem(itemId), versionId: written.versionId, sha256: written.sha256 });
  }
  return items;
}
