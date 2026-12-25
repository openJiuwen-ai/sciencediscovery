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
 * CDR design memory is stored under the research scope. The last reader
 * leaving a scope removes that scope's files so a later Project cannot
 * inherit leftover notes.
 */

import { readdir, rm } from "node:fs/promises";
import { resolve } from "node:path";

const SAFE_SCOPE = /[^A-Za-z0-9._-]+/gu;

export type DesignMemoryRemoveDir = (path: string) => Promise<void>;

export function evolveDesignMemoryRoot(dataDir: string): string {
  const custom = process.env.SCIENCE_AGENT_EVOLVE_MEMORY_DIR?.trim();
  return custom ? resolve(custom) : resolve(dataDir, "evolve-design-memory");
}

export function evolveDesignMemoryScopeKey(scope: string): string {
  return scope.trim().replace(SAFE_SCOPE, "_").slice(0, 180);
}

export function evolveDesignMemoryScopeDir(dataDir: string, scope: string): string {
  return resolve(evolveDesignMemoryRoot(dataDir), evolveDesignMemoryScopeKey(scope));
}

async function removeScopeDir(path: string): Promise<void> {
  await rm(path, { recursive: true, force: true });
}

export async function cleanupEvolveDesignMemoryScopes(
  dataDir: string,
  scopes: string[],
  removeDir: DesignMemoryRemoveDir = removeScopeDir,
): Promise<void> {
  const failures: string[] = [];
  for (const scope of scopes) {
    if (!scope.trim()) continue;
    try {
      await removeDir(evolveDesignMemoryScopeDir(dataDir, scope));
    } catch (error) {
      failures.push(`${scope}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  if (failures.length) {
    throw new Error(`design memory cleanup failed: ${failures.join("; ")}`);
  }
}

export async function listEvolveDesignMemoryScopes(dataDir: string): Promise<string[]> {
  try {
    return await readdir(evolveDesignMemoryRoot(dataDir));
  } catch {
    return [];
  }
}
