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
 * Empty lookup lists recent notes. Time order and content-hash order are
 * independent, so a hash sort would hide the newest records behind older ids.
 */

import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve } from "node:path";

import { CasStore } from "@sciencediscovery/cas";
import { createTest } from "../../../test/support/tagged/compat.mjs";
import { recallCases, saveResearchCase } from "./research-cases.js";
import { SessionStore } from "./store.js";

const { test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64"] });

type Fixture = Awaited<ReturnType<typeof fixture>>;
type SavedNote = { caseId: string; versionId: string; createdAt: string; goal: string };

async function fixture() {
  const root = await mkdtemp(resolve(tmpdir(), "research-case-recent-"));
  const store = new SessionStore(root); store.setAvailableSkillIds([]); await store.load();
  const cas = new CasStore(root);
  const project = await store.createProject("recent notes");
  return { root, store, cas, project };
}

let published = 0;
async function publish(context: Fixture, sessionId: string, content: string) {
  const ref = await context.cas.put(content);
  const version = await context.store.createArtifactVersion({
    sessionId, kind: "dataset", mediaType: "text/plain", logicalName: `note-${published++}.txt`, content: ref,
  });
  return version.version.id;
}

async function settle(context: Fixture) {
  const probe = await context.cas.put("settle");
  await context.cas.storedSize(probe.hash);
}

// Override only the fixture's view of note creation times. No timer or random
// relationship between the generated IDs and the order of publication is needed.
function assignTimes(store: SessionStore, notes: SavedNote[], equal = false) {
  const stamps = new Map<string, string>();
  notes.forEach((note, rank) => {
    note.createdAt = new Date(Date.UTC(2026, 11, 24, 12, 0, equal ? 0 : rank)).toISOString();
    stamps.set(note.versionId, note.createdAt);
  });
  const read = store.listArtifactVersions.bind(store);
  store.listArtifactVersions = (session, artifact) => read(session, artifact).map((version) => ({
    ...version, createdAt: stamps.get(version.id) ?? version.createdAt,
  }));
}

function noteInput(versionId: string, goal: string, conditions = "batch A") {
  return {
    goal, action: "read the listing", outcome: "counted", conditions,
    limitations: "top level only", evidenceVersionIds: [versionId],
  };
}

async function saveNote(context: Fixture, sessionId: string, evidenceVersionId: string, goal: string, conditions = "batch A") {
  const saved = await saveResearchCase(context.store, context.cas, sessionId, noteInput(evidenceVersionId, goal, conditions));
  return {
    caseId: saved.version.content.hash,
    versionId: saved.version.id,
    createdAt: saved.version.createdAt,
    goal,
  } satisfies SavedNote;
}

function newestFirst(notes: SavedNote[]) {
  return [...notes].sort((left, right) => right.createdAt.localeCompare(left.createdAt) || left.caseId.localeCompare(right.caseId));
}

function hashOrder(notes: SavedNote[]) {
  return [...notes].sort((left, right) => left.caseId.localeCompare(right.caseId));
}

function hitIds(result: { hits: unknown[] }) {
  return result.hits.map((hit) => (hit as { caseId: string }).caseId);
}

test("an empty or blank query lists visible notes newest first before the limit", async () => {
  const context = await fixture();
  try {
    const { store, cas, project } = context;
    const session = await store.createSession(project.id, "notes", {}, {}, { allowUnconfiguredModel: true });
    const evidence = await publish(context, session.id, "invoice lines\n");
    const notes: SavedNote[] = [];
    for (let index = 1; index <= 8; index++) {
      notes.push(await saveNote(context, session.id, evidence, `ledger note ${index}`, index === 8 ? "batch B" : "batch A"));
    }
    assignTimes(store, hashOrder(notes));
    const recent = newestFirst(notes);
    const hashed = hashOrder(notes);
    assert.notDeepEqual(recent.map((note) => note.caseId), hashed.map((note) => note.caseId),
      "the sample must keep time order and hash order apart");
    assert.notDeepEqual(recent.slice(0, 5).map((note) => note.caseId), hashed.slice(0, 5).map((note) => note.caseId));

    const empty = await recallCases(store, cas, session.id, { query: "" });
    assert.equal(empty.total, 8);
    assert.equal(empty.unavailable, 0);
    assert.deepEqual(hitIds(empty), recent.slice(0, 5).map((note) => note.caseId));
    assert.equal((empty.hits[0] as { goal: string }).goal, recent[0]!.goal);

    const blank = await recallCases(store, cas, session.id, { query: "   ", limit: 3 });
    assert.deepEqual(hitIds(blank), recent.slice(0, 3).map((note) => note.caseId));
    assert.deepEqual(hitIds(await recallCases(store, cas, session.id, { query: "" })), hitIds(empty));

    const elsewhere = await store.createProject("elsewhere");
    const foreign = await store.createSession(elsewhere.id, "foreign", {}, {}, { allowUnconfiguredModel: true });
    assert.equal((await recallCases(store, cas, foreign.id, { query: "" })).total, 0);

    const filtered = await recallCases(store, cas, session.id, { query: "", conditions: "batch A", limit: 10 });
    assert.equal(filtered.total, 7);
    assert.deepEqual(hitIds(filtered), newestFirst(notes.filter((note) => note.goal !== "ledger note 8")).map((note) => note.caseId));
    const keyword = await recallCases(store, cas, session.id, { query: "ledger" });
    assert.equal(keyword.total, 8);
    assert.deepEqual(hitIds(keyword), hashed.slice(0, 5).map((note) => note.caseId));
    assert.ok(keyword.hits.every((hit) => ((hit as { matches: string[] }).matches ?? []).includes("ledger")));
  } finally {
    await settle(context);
    context.store.close();
    await rm(context.root, { recursive: true, force: true });
  }
});

test("notes saved at the same time keep a stable caseId order", async () => {
  const context = await fixture();
  try {
    const { store, cas, project } = context;
    const session = await store.createSession(project.id, "notes", {}, {}, { allowUnconfiguredModel: true });
    const evidence = await publish(context, session.id, "invoice lines\n");
    const first = await saveNote(context, session.id, evidence, "same instant A");
    const second = await saveNote(context, session.id, evidence, "same instant B");
    assignTimes(store, [first, second], true);
    const expected = [first, second].sort((left, right) => left.caseId.localeCompare(right.caseId)).map((note) => note.caseId);
    const once = await recallCases(store, cas, session.id, { query: "", limit: 10 });
    const twice = await recallCases(store, cas, session.id, { query: "\t", limit: 10 });
    assert.deepEqual(hitIds(once), expected);
    assert.deepEqual(hitIds(twice), expected);
  } finally {
    await settle(context);
    context.store.close();
    await rm(context.root, { recursive: true, force: true });
  }
});
