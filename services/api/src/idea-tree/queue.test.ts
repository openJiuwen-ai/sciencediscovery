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

import { createTest } from "../../../../test/support/tagged/compat.mjs";
const { test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64"] });
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";

import { fileURLToPath } from "node:url";

import { SkillCatalog } from "@sciencediscovery/specialist";
import {
  createIdeaTreeAuthorityRegistry,
  type IdeaTreePersistence,
} from "@sciencediscovery/idea-tree";

import { createQueuedRun } from "../runs/index.js";
import { SkillLibraryCatalog } from "../skill-library-catalog.js";
import { SessionStore } from "../store.js";

const repositoryRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../../../..");

async function fixture() {
  const dataDir = await mkdtemp(join(tmpdir(), "sciencediscovery-idea-tree-queue-"));
  const skillCatalog = new SkillCatalog(dataDir, repositoryRoot);
  await skillCatalog.load();
  const skillLibraryCatalog = new SkillLibraryCatalog(dataDir);
  await skillLibraryCatalog.load();
  const store = new SessionStore(dataDir);
  store.setAvailableSkillIds(skillCatalog.ids());
  await store.load();
  await store.createModel({
    apiToken: randomUUID(), baseUrl: "http://127.0.0.1:1/v1", model: "queue-fixture", name: "Queue fixture",
  });
  const project = await store.createProject("Idea Tree queue");
  const session = await store.createSession(project.id, "Queue");
  let resumedExecutor: import("@sciencediscovery/schema").SessionRun["settingsSnapshot"]["ideaTreeExecutor"];
  const calls: string[] = [];
  const unexpected = async (): Promise<never> => { throw new Error("Queueing must not read or mutate tree state"); };
  const persistence: IdeaTreePersistence = {
    key: "queue-test",
    async call<T>(operation: string): Promise<T> {
      calls.push(operation);
      if (operation === "resumeExecutor") return (resumedExecutor ?? null) as T;
      if (operation === "resumeSettings") return null as T;
      return unexpected();
    },
    deleteAll: unexpected,
    listTreeIds: unexpected,
    readTree: unexpected,
    readGraph: unexpected,
  };
  const setResumedExecutor = (executor: typeof resumedExecutor) => { resumedExecutor = executor; };
  return { dataDir, persistence, calls, setResumedExecutor, session, skillCatalog, skillLibraryCatalog, store };
}

test("standard queued runs freeze standard mode without creating Idea Tree state", async (context) => {
  const { dataDir, persistence, calls, session, skillCatalog, skillLibraryCatalog, store } = await fixture();
  context.after(async () => { store.close(); await rm(dataDir, { force: true, recursive: true }); });
  const run = await createQueuedRun(
    store,
    skillCatalog,
    skillLibraryCatalog,
    createIdeaTreeAuthorityRegistry(),
    session.id,
    { content: "ordinary task" },
    persistence,
  );
  assert.equal(run.settingsSnapshot.ideaTreeEnabled, false);
  assert.equal(run.settingsSnapshot.ideaTreeExecutor, undefined);
  assert.deepEqual(calls, [], "ordinary queueing does not contact the tree service");
});

test("both Idea Tree commands queue Lead preparation without legacy tree execution", async (context) => {
  const { dataDir, persistence, calls, session, skillCatalog, skillLibraryCatalog, store } = await fixture();
  context.after(async () => { store.close(); await rm(dataDir, { force: true, recursive: true }); });
  for (const content of ["/idea-tree-team research", "/idea-tree research"]) {
    const run = await createQueuedRun(store, skillCatalog, skillLibraryCatalog,
      createIdeaTreeAuthorityRegistry(), session.id, { content }, persistence);
    assert.equal(run.prompt, content);
    assert.equal(run.settingsSnapshot.ideaTreeEnabled, false);
    assert.ok(run.settingsSnapshot.enabledSkillIds.includes("idea-tree-team"));
  }
  assert.deepEqual(calls, []);
});

test("queued runs persist the workflow profiles they actually resolved", async (context) => {
  const { dataDir, persistence, session, skillCatalog, skillLibraryCatalog, store } = await fixture();
  context.after(async () => { store.close(); await rm(dataDir, { force: true, recursive: true }); });
  const run = await createQueuedRun(store, skillCatalog, skillLibraryCatalog,
    createIdeaTreeAuthorityRegistry(), session.id, { content: "ordinary task" }, persistence);
  const diagnostics = (await store.getSessionRun(session.id, run.id))?.workflowDiagnostics;
  assert.ok(diagnostics);
  assert.equal(diagnostics.profilesAvailable, 4);
  assert.deepEqual(diagnostics.workflowSkills, [{
    skillId: "science-research-team",
    profiles: ["knowledge", "data", "comparative-data", "report"],
  }]);
  assert.ok(diagnostics.missingProfiles.includes("code-engineer"));
  assert.deepEqual(diagnostics.invalidProfiles, []);
  assert.deepEqual(diagnostics.requestedSkillIds, []);

  const requested = await createQueuedRun(store, skillCatalog, skillLibraryCatalog,
    createIdeaTreeAuthorityRegistry(), session.id, {
      content: "run the research team",
      references: [{ id: "science-research-team", kind: "skill", label: "science-research-team" }],
    }, persistence);
  assert.deepEqual((await store.getSessionRun(session.id, requested.id))?.workflowDiagnostics?.requestedSkillIds,
    ["science-research-team"]);

  // The execution path refreshes diagnostics after library recall, so a run
  // created without them (notification wake, resumed run) still records them.
  await store.updateSessionRun(session.id, requested.id, {
    workflowDiagnostics: { ...diagnostics, requestedSkillIds: ["library-only"] },
  });
  assert.deepEqual((await store.getSessionRun(session.id, requested.id))?.workflowDiagnostics?.requestedSkillIds,
    ["library-only"]);
});

test("ordinary follow-ups never recover the old tree executor", async (context) => {
  const { dataDir, persistence, calls, session, skillCatalog, skillLibraryCatalog, store } = await fixture();
  context.after(async () => { store.close(); await rm(dataDir, { force: true, recursive: true }); });
  const first = await createQueuedRun(store, skillCatalog, skillLibraryCatalog,
    createIdeaTreeAuthorityRegistry(), session.id, { content: "ordinary task" }, persistence);
  await store.updateSessionRun(session.id, first.id, {
    settingsSnapshot: { ...first.settingsSnapshot, ideaTreeEnabled: true },
  });
  const followup = await createQueuedRun(store, skillCatalog, skillLibraryCatalog,
    createIdeaTreeAuthorityRegistry(), session.id, { content: "请继续" }, persistence);
  assert.equal(followup.settingsSnapshot.ideaTreeEnabled, false);
  assert.deepEqual(calls, []);
});
