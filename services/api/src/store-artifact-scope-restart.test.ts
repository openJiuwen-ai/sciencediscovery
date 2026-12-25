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

import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve } from "node:path";

import { createTest } from "../../../test/support/tagged/compat.mjs";
import { SessionStore } from "./store.js";

const { test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64"] });

test("reopening the catalog disambiguates artifact names only within a research scope", async (context) => {
  const root = await mkdtemp(resolve(tmpdir(), "artifact-scope-restart-"));
  let store = new SessionStore(root);
  context.after(async () => {
    store.close();
    await rm(root, { recursive: true, force: true });
  });
  await store.load();
  const project = await store.createProject("Artifact names");
  const create = async (title: string) =>
    (await store.createSession(project.id, title, {}, {}, { allowUnconfiguredModel: true })).id;
  const ordinary = await create("Ordinary");
  const other = await create("Other ordinary");
  const source = await create("Snapshot");
  const copy = await create("Copy");
  const peer = await create("Second session in copy");
  const separate = await create("Independent copy");
  const logicalName = "results/verified.csv";
  const write = async (sessionId: string, hash: string) => store.createArtifactVersion({
    sessionId, logicalName, kind: "dataset", mediaType: "text/csv", origin: "user_upload",
    forceNewArtifact: true, content: { hash: hash.repeat(64), size: 4 },
  });
  const snapshot = await write(source, "a");
  const mark = async (operationId: string, role: "imported_snapshot" | "research_copy", sessionIds: string[]) => {
    const info = { operationId, role, sessionIds, state: "ready" as const,
      packageChecksum: "a".repeat(64), createdAt: new Date().toISOString() };
    await store.setResearchSnapshots(sessionIds.map(sessionId => ({ sessionId, snapshot: info })));
  };
  await mark("source", "imported_snapshot", [source]);
  await mark("copy-a", "research_copy", [copy, peer]);
  await mark("copy-b", "research_copy", [separate]);
  const first = await write(copy, "b");
  const duplicate = await write(peer, "c");
  const independent = await write(separate, "d");
  const normal = await write(ordinary, "e");
  const normalDuplicate = await write(other, "f");

  for (let pass = 0; pass < 2; pass++) {
    store.close();
    store = new SessionStore(root);
    await store.load();
    for (const row of [snapshot, first, independent, normal, duplicate, normalDuplicate]) {
      const owner = row.artifact.createdInSessionId;
      const expected = row === duplicate || row === normalDuplicate
        ? `${logicalName} (s-${owner.slice(0, 8)})` : logicalName;
      const artifact = store.getArtifactByName(owner, expected);
      assert.equal(artifact?.id, row.artifact.id, `load ${pass + 1}: ${owner} must resolve its own artifact`);
      assert.equal(artifact?.name, expected);
      assert.equal(artifact?.logicalName, expected);
      assert.equal(store.getArtifactVersion(owner, row.version.id)?.artifactId, row.artifact.id);
    }
    assert.equal(store.getArtifactByName(peer, logicalName)?.id, first.artifact.id);
    assert.equal(store.getArtifactByName(other, logicalName)?.id, normal.artifact.id);
    assert.equal(store.getArtifactByName(separate, `${logicalName} (s-${peer.slice(0, 8)})`), undefined);
  }
});
