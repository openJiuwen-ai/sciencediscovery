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
 * Design memory retires with the last reader of a research scope, and the
 * on-disk directory name stays valid on Windows.
 */

import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve } from "node:path";

import type { ResearchSnapshot } from "@sciencediscovery/schema";
import { createTest } from "../../../../test/support/tagged/compat.mjs";
import { SessionStore } from "../store.js";
import {
  cleanupEvolveDesignMemoryScopes,
  evolveDesignMemoryScopeDir,
  listEvolveDesignMemoryScopes,
} from "./design-memory-cleanup.js";

const { test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64"] });

async function inOperation(store: SessionStore, sessionId: string, operationId: string, role: ResearchSnapshot["role"]) {
  await store.setResearchSnapshots([{ sessionId, snapshot: { operationId, packageChecksum: "c", role,
    state: "ready", sessionIds: [sessionId], createdAt: new Date().toISOString() } }]);
}

async function seedScope(dataDir: string, scope: string): Promise<string> {
  const dir = evolveDesignMemoryScopeDir(dataDir, scope);
  await mkdir(dir, { recursive: true });
  await writeFile(resolve(dir, "notes.jsonl"), "{}\n");
  return dir;
}

test("scope directories replace characters that Windows cannot create", async () => {
  const root = await mkdtemp(resolve(tmpdir(), "design-memory-scope-"));
  try {
    const dir = evolveDesignMemoryScopeDir(root, "project:a");
    assert.equal(dir.endsWith("project_a"), true);
    await mkdir(dir, { recursive: true });
    assert.deepEqual(await listEvolveDesignMemoryScopes(root), ["project_a"]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("cleanup uses the configured memory directory", async () => {
  const root = await mkdtemp(resolve(tmpdir(), "design-memory-custom-"));
  const custom = resolve(root, "custom-memory");
  const previous = process.env.SCIENCE_AGENT_EVOLVE_MEMORY_DIR;
  process.env.SCIENCE_AGENT_EVOLVE_MEMORY_DIR = custom;
  try {
    await seedScope(root, "project:keep");
    await seedScope(root, "project:drop");
    await cleanupEvolveDesignMemoryScopes(root, ["project:drop"]);
    assert.deepEqual((await listEvolveDesignMemoryScopes(root)).sort(), ["project_keep"]);
  } finally {
    if (previous === undefined) delete process.env.SCIENCE_AGENT_EVOLVE_MEMORY_DIR;
    else process.env.SCIENCE_AGENT_EVOLVE_MEMORY_DIR = previous;
    await rm(root, { recursive: true, force: true });
  }
});

test("cleanup continues after one scope directory fails", async () => {
  const root = await mkdtemp(resolve(tmpdir(), "design-memory-partial-"));
  try {
    await seedScope(root, "project:a");
    await seedScope(root, "project:b");
    await seedScope(root, "project:c");
    const attempted: string[] = [];
    await assert.rejects(
      () => cleanupEvolveDesignMemoryScopes(root, ["project:a", "project:b", "project:c"], async (path) => {
        attempted.push(path);
        if (attempted.length === 1) {
          const error = new Error("busy") as NodeJS.ErrnoException;
          error.code = "EBUSY";
          throw error;
        }
        await rm(path, { recursive: true, force: true });
      }),
      /design memory cleanup failed/,
    );
    assert.equal(attempted.length, 3);
    assert.deepEqual((await listEvolveDesignMemoryScopes(root)).sort(), ["project_a"]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("deleting one session of a shared snapshot keeps the other session's memory", async () => {
  const root = await mkdtemp(resolve(tmpdir(), "design-memory-retire-"));
  const store = new SessionStore(root); store.setAvailableSkillIds([]); await store.load();
  store.deletions.subscribe((scopes) => cleanupEvolveDesignMemoryScopes(root, [...scopes]));
  try {
    const project = await store.createProject("shared-snapshot");
    const first = await store.createSession(project.id, "first", {}, {}, { allowUnconfiguredModel: true });
    const second = await store.createSession(project.id, "second", {}, {}, { allowUnconfiguredModel: true });
    await inOperation(store, first.id, "op-shared", "research_copy");
    await inOperation(store, second.id, "op-shared", "research_copy");
    await seedScope(root, "snapshot:op-shared");

    await store.deleteSession(first.id, first.id);
    assert.deepEqual(await listEvolveDesignMemoryScopes(root), ["snapshot_op-shared"]);

    await store.deleteSession(second.id, second.id);
    assert.deepEqual(await listEvolveDesignMemoryScopes(root), []);
  } finally {
    store.close();
    await rm(root, { recursive: true, force: true });
  }
});
