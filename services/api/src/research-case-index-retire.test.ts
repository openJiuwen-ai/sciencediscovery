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
 * T06: a scope's derived index retires with its last reader.
 *
 * The scope outlives any one Session, so retiring on the first deletion would
 * throw away an index the remaining Sessions still use — and retiring too late
 * would leave an index behind for a Project that no longer exists. These cases
 * pin both directions.
 */

import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve } from "node:path";

import { CasStore } from "@sciencediscovery/cas";
import type { ResearchSnapshot } from "@sciencediscovery/schema";
import { createTest } from "../../../test/support/tagged/compat.mjs";
import { CaseIndexService, FileCaseIndex } from "./research-case-index.js";
import { SessionStore } from "./store.js";

const { test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64"] });

async function fixture() {
  const root = await mkdtemp(resolve(tmpdir(), "case-index-retire-"));
  const store = new SessionStore(root); store.setAvailableSkillIds([]); await store.load();
  const cas = new CasStore(root);
  const retired: string[][] = [];
  const index = new CaseIndexService(new FileCaseIndex(root));
  store.deletions.subscribe((scopes) => { retired.push([...scopes]); return index.retire(scopes); });
  return { root, store, cas, index, retired };
}

/**
 * Let the CAS pool finish its background writes, then the delete's own reclaim,
 * before the temp root goes away; otherwise the cleanup races both.
 */
async function settle(context: Awaited<ReturnType<typeof fixture>>) {
  const probe = await context.cas.put("settle");
  await context.cas.storedSize(probe.hash);
  await new Promise((resolve) => setTimeout(resolve, 50));
}

async function inOperation(store: SessionStore, sessionId: string, operationId: string, role: ResearchSnapshot["role"]) {
  await store.setResearchSnapshots([{ sessionId, snapshot: { operationId, packageChecksum: "c", role,
    state: "ready", sessionIds: [sessionId], createdAt: new Date().toISOString() } }]);
}

test("deleting one Session of a Project leaves the shared index alone until the last", async () => {
  const context = await fixture();
  try {
    const { store, index, retired } = context;
    const project = await store.createProject("shared");
    const first = await store.createSession(project.id, "first", {}, {}, { allowUnconfiguredModel: true });
    const second = await store.createSession(project.id, "second", {}, {}, { allowUnconfiguredModel: true });
    await index.index([{ scopeId: `project:${project.id}`, caseId: "c42", evidenceSignature: "s", text: "清洗" }]);

    // The first deletion reports nothing to retire: a reader remains.
    await store.deleteSession(first.id, first.id);
    assert.deepEqual(retired, []);
    assert.equal(await index.backend.state(`project:${project.id}`, "c42"), "ready");

    // The last one retires the scope and its entries.
    await store.deleteSession(second.id, second.id);
    assert.deepEqual(retired, [[`project:${project.id}`]]);
    assert.equal(await index.backend.state(`project:${project.id}`, "c42"), undefined);
  } finally {
    await settle(context);
    context.store.close();
    await rm(context.root, { recursive: true, force: true });
  }
});

test("each restore operation is its own scope, so deleting one copy spares the other", async () => {
  const context = await fixture();
  try {
    const { store, index, retired } = context;
    const project = await store.createProject("copies");
    const copyA = await store.createSession(project.id, "copy-a", {}, {}, { allowUnconfiguredModel: true });
    const copyB = await store.createSession(project.id, "copy-b", {}, {}, { allowUnconfiguredModel: true });
    await inOperation(store, copyA.id, "op-a", "research_copy");
    await inOperation(store, copyB.id, "op-b", "research_copy");
    await index.index([{ scopeId: "snapshot:op-a", caseId: "c42", evidenceSignature: "s", text: "清洗" }]);
    await index.index([{ scopeId: "snapshot:op-b", caseId: "c42", evidenceSignature: "s", text: "清洗" }]);

    await store.deleteSession(copyA.id, copyA.id);
    assert.deepEqual(retired, [["snapshot:op-a"]]);
    assert.equal(await index.backend.state("snapshot:op-a", "c42"), undefined);
    // The other copy keeps its entry for the same caseId.
    assert.equal(await index.backend.state("snapshot:op-b", "c42"), "ready");
  } finally {
    await settle(context);
    context.store.close();
    await rm(context.root, { recursive: true, force: true });
  }
});

test("deleting a Project retires its scope without asking the index whether it may", async () => {
  const context = await fixture();
  try {
    const { store, index, retired } = context;
    const project = await store.createProject("doomed");
    const session = await store.createSession(project.id, "only", {}, {}, { allowUnconfiguredModel: true });
    await index.index([{ scopeId: `project:${project.id}`, caseId: "c42", evidenceSignature: "s", text: "清洗" }]);

    // A backend failure cannot block or undo the deletion.
    index.backend.remove = async () => { throw new Error("index unreachable"); };
    await store.deleteProject(project.id, project.id);
    assert.equal(store.getProject(project.id), undefined);
    assert.deepEqual(retired, [[`project:${project.id}`]]);
    assert.equal(index.unavailable, "index unreachable");
    void session;
  } finally {
    await settle(context);
    context.store.close();
    await rm(context.root, { recursive: true, force: true });
  }
});

