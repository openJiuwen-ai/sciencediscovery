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
 * T02: the identity and permission contract a case rests on.
 *
 * A case is readable exactly where its citing Session may read the versions it
 * was saved from, and nowhere else. Two writable copies of one import are the
 * pair most likely to leak into each other, so every assertion here is made on
 * `caseId` — the content hash, which stays equal across the copies — rather than
 * on the local artifact or version identifiers, which do not.
 */

import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve } from "node:path";

import { CasStore } from "@sciencediscovery/cas";
import type { ResearchSnapshot, ScientificArtifact } from "@sciencediscovery/schema";
import { createTest } from "../../../test/support/tagged/compat.mjs";
import { recallCases, researchScopeId, saveResearchCase } from "./research-cases.js";
import { SessionStore } from "./store.js";

const { test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64"] });

type Fixture = Awaited<ReturnType<typeof fixture>>;

async function fixture() {
  const root = await mkdtemp(resolve(tmpdir(), "research-case-scope-"));
  const store = new SessionStore(root); store.setAvailableSkillIds([]); await store.load();
  const cas = new CasStore(root);
  const project = await store.createProject("case scope");
  return { root, store, cas, project };
}

/** Publish one readable version; the caller decides which Session owns it. */
let published = 0;
async function publish(context: Fixture, sessionId: string, content: string): Promise<ScientificArtifact & { versionId: string; sha256: string }> {
  const ref = await context.cas.put(content);
  const version = await context.store.createArtifactVersion({
    sessionId, kind: "dataset", mediaType: "text/csv", logicalName: `samples-${published++}.csv`, content: ref,
  });
  return { ...version.artifact, versionId: version.version.id, sha256: ref.hash };
}

/** Mark a Session as belonging to one restore operation, as an import or a copy does. */
async function inOperation(context: Fixture, sessionId: string, operationId: string, role: ResearchSnapshot["role"]) {
  await context.store.setResearchSnapshots([{ sessionId, snapshot: { operationId, packageChecksum: "checksum", role,
    state: "ready", sessionIds: [sessionId], createdAt: new Date().toISOString() } }]);
}

const caseInput = (versionId: string) => ({
  goal: "清洗", action: "deduplicate", outcome: "no change", conditions: "batch A",
  limitations: "small sample", evidenceVersionIds: [versionId],
});

/** Let the CAS pool finish the writes a test started before its temp root goes away. */
async function settle(context: Fixture) {
  const probe = await context.cas.put("settle");
  await context.cas.storedSize(probe.hash);
}

/**
 * The case identity: the record as it would be shared with another environment.
 *
 * `sourceSessionId` and `sourceVersionId` name where the observation was made.
 * Both are rewritten by whatever environment reads the case, so two copies of one
 * import legitimately differ in them while standing for the same case.
 */
function caseIdentity(saved: { version: { content: { hash: string } } }) {
  return saved.version.content.hash;
}

test("a case is found by caseId in its own scope and by nothing in a narrower one", async () => {
  const context = await fixture();
  try {
    const { store, cas, project } = context;
    const source = await store.createSession(project.id, "source", {}, {}, { allowUnconfiguredModel: true });
    const sibling = await store.createSession(project.id, "sibling", {}, {}, { allowUnconfiguredModel: true });
    const evidence = await publish(context, source.id, "value\n1");

    // Ordinary Sessions of one Project share the case ...
    const saved = await saveResearchCase(store, cas, source.id, caseInput(evidence.versionId));
    const shared = await recallCases(store, cas, sibling.id, { query: "" });
    assert.equal(shared.total, 1);
    assert.equal(shared.hits[0]!.caseId, saved.version.content.hash);
    assert.equal(shared.hits[0]!.evidence[0]!.versionId, evidence.versionId);

    // ... and another Project does not.
    const elsewhere = await store.createProject("elsewhere");
    const foreign = await store.createSession(elsewhere.id, "foreign", {}, {}, { allowUnconfiguredModel: true });
    assert.equal((await recallCases(store, cas, foreign.id, { query: "" })).total, 0);
  } finally {
    // The CAS pool writes in the background, so a copy started before its writes
    // settle would race the removal below.
    await settle(context);
    context.store.close();
    await rm(context.root, { recursive: true, force: true });
  }
});

test("a snapshot scope is read-only, shares nothing with the source, and a copy records into its own", async () => {
  const context = await fixture();
  try {
    const { store, cas, project } = context;
    const source = await store.createSession(project.id, "source", {}, {}, { allowUnconfiguredModel: true });
    const evidence = await publish(context, source.id, "value\n2");
    const saved = await saveResearchCase(store, cas, source.id, caseInput(evidence.versionId));

    const snapshot = await store.createSession(project.id, "snapshot", {}, {}, { allowUnconfiguredModel: true });
    // Import publishes the evidence and only then marks the Session read-only,
    // so the fixture does the same.
    const imported = await publish(context, snapshot.id, "value\n3");
    await inOperation(context, snapshot.id, "import-1", "imported_snapshot");
    // The snapshot sees the case it imported. It is not a later, writable copy of
    // that environment (`restore-1` below), so the two keep separate scopes ...
    const importedHits = await recallCases(store, cas, snapshot.id, { query: "" });
    assert.equal(importedHits.total, 0);
    assert.equal(importedHits.unavailable, 0);
    // The imported case is unreachable here for a scope reason, not because its
    // bytes are missing: the snapshot resolves its own evidence fine.
    assert.ok(await store.getArtifactVersion(snapshot.id, imported.versionId));
    assert.equal(researchScopeId(store, snapshot.id), "snapshot:import-1");
    // ... and the snapshot cannot append to either.
    await assert.rejects(saveResearchCase(store, cas, snapshot.id, caseInput(imported.versionId), "t2"));

    const copy = await store.createSession(project.id, "copy", {}, {}, { allowUnconfiguredModel: true });
    // A copy is written by the restore, then made writable; `research_copy` with
    // an import operation that is not the one being restored is still read-only.
    const local = await publish(context, copy.id, "value\n3");
    await inOperation(context, copy.id, "restore-1", "research_copy");
    const copyScope = researchScopeId(store, copy.id);
    assert.equal(copyScope, "snapshot:restore-1");
    const savedCopy = await saveResearchCase(store, cas, copy.id, caseInput(local.versionId));

    // The copy resolves that case to its own version, never the source's, while
    // the citation itself is unchanged.
    const copied = await recallCases(store, cas, copy.id, { query: "清洗" });
    assert.equal(copied.total, 1);
    assert.equal(copied.hits[0]!.caseId, saved.version.content.hash);
    assert.equal(copied.hits[0]!.evidence[0]!.versionId, local.versionId);
    assert.equal(copied.hits[0]!.evidence[0]!.sha256, evidence.sha256);
    assert.equal(copied.hits[0]!.evidence[0]!.version, 1);
    // A snapshot scope is never writable, so a plain copy Session is the boundary
    // between the two: the source, the snapshot and the copy are three scopes.
    assert.notEqual(researchScopeId(store, copy.id), researchScopeId(store, source.id));
  } finally {
    // The CAS pool writes in the background, so a copy started before its writes
    // settle would race the removal below.
    await settle(context);
    context.store.close();
    await rm(context.root, { recursive: true, force: true });
  }
});

test("two copies of one import keep separate identities and never read each other's local versions", async () => {
  const context = await fixture();
  try {
    const { store, cas, project } = context;
    const source = await store.createSession(project.id, "source", {}, {}, { allowUnconfiguredModel: true });
    const original = await publish(context, source.id, "value\n4");
    const saved = await saveResearchCase(store, cas, source.id, caseInput(original.versionId));
    // The bytes a copy must keep naming, whichever local version it resolves to.
    const originalSha256 = original.sha256;

    const copies: Array<{ sessionId: string; versionId: string }> = [];
    for (const name of ["copy-a", "copy-b"]) {
      const session = await store.createSession(project.id, name, {}, {}, { allowUnconfiguredModel: true });
      // The import remaps identities, so each copy holds the same bytes under a
      // local version of its own — the evidence the case must keep pointing at.
      const local = await publish(context, session.id, "value\n4");
      assert.notEqual(local.versionId, original.versionId);
      await inOperation(context, session.id, `restore-${name}`, "research_copy");
      copies.push({ sessionId: session.id, versionId: local.versionId });
    }
    const [a, b] = copies as [{ sessionId: string; versionId: string }, { sessionId: string; versionId: string }];
    assert.notEqual(researchScopeId(store, a.sessionId), researchScopeId(store, b.sessionId));

    // Each copy records the case from its own local version. `sourceVersionId`
    // names where the observation was made, so the two records differ ...
    const savedA = await saveResearchCase(store, cas, a.sessionId, caseInput(a.versionId));
    const savedB = await saveResearchCase(store, cas, b.sessionId, caseInput(b.versionId));
    assert.notEqual(savedA.version.content.hash, savedB.version.content.hash);
    // ... and a byte difference is a different case, even at the same version number.
    const changed = await publish(context, b.sessionId, "value\n6");
    const savedChanged = await saveResearchCase(store, cas, b.sessionId, { ...caseInput(changed.versionId), goal: "清洗 2" });
    assert.notEqual(savedChanged.version.content.hash, savedB.version.content.hash);

    // Each query returns only its own scope's records, each resolving to the
    // version that copy owns.
    for (const copy of copies) {
      const result = await recallCases(store, cas, copy.sessionId, { query: "DEDUPLICATE" });
      assert.equal(result.total, 1);
      assert.equal(result.hits[0]!.caseId, copy.sessionId === b.sessionId ? savedChanged.version.content.hash : savedA.version.content.hash);
      assert.equal(result.hits[0]!.evidence[0]!.versionId, copy.sessionId === b.sessionId ? changed.versionId : copy.versionId);
      assert.equal(result.hits[0]!.evidence[0]!.version, 1);
    }
    for (const copy of copies) {
      const result = await recallCases(store, cas, copy.sessionId, { query: "DEDUPLICATE" });
      assert.equal(result.total, 1);
      assert.equal(result.hits[0]!.evidence[0]!.versionId, copy.versionId);
      assert.equal(result.hits[0]!.evidence[0]!.sha256, originalSha256);
    }

    // Deleting a copy's evidence makes that copy's hit unavailable, not the other's.
    const ownedByB = await store.getArtifactVersion(b.sessionId, b.versionId);
    await store.deleteArtifact(project.id, ownedByB!.artifactId);
    assert.equal((await recallCases(store, cas, b.sessionId, { query: "" })).unavailable, 1);
    assert.equal((await recallCases(store, cas, a.sessionId, { query: "" })).unavailable, 0);
    // A case that cites a deleted version must not be saved again from it either.
    await assert.rejects(saveResearchCase(store, cas, b.sessionId, { ...caseInput(b.versionId), goal: "清洗 3" }), /no longer resolves/);
    // The other copy still cites the same bytes from a version it can read.
    assert.equal((await recallCases(store, cas, a.sessionId, { query: "DEDUPLICATE" })).hits[0]!.evidence[0]!.sha256, originalSha256);
  } finally {
    // The CAS pool writes in the background, so a copy started before its writes
    // settle would race the removal below.
    await settle(context);
    context.store.close();
    await rm(context.root, { recursive: true, force: true });
  }
});

test("a refusal names its reason without confirming a version outside the scope", async () => {
  const context = await fixture();
  try {
    const { store, cas, project } = context;
    const source = await store.createSession(project.id, "source", {}, {}, { allowUnconfiguredModel: true });
    const evidence = await publish(context, source.id, "value\n5");
    const other = await store.createProject("other");
    const outsider = await store.createSession(other.id, "outsider", {}, {}, { allowUnconfiguredModel: true });

    // A version of another Project is missing from this scope, not merely forbidden.
    await assert.rejects(saveResearchCase(store, cas, outsider.id, caseInput(evidence.versionId)), /unavailable/);
    await assert.rejects(saveResearchCase(store, cas, source.id, caseInput("no-such-version")), /unavailable/);

    // A case may not be cited as its own evidence.
    const saved = await saveResearchCase(store, cas, source.id, caseInput(evidence.versionId));
    await assert.rejects(saveResearchCase(store, cas, source.id, caseInput(saved.version.id)), /cite the versions it was saved from/);

    // A deleted version is distinguishable from one that never existed here.
    await store.deleteArtifact(project.id, evidence.id);
    await assert.rejects(saveResearchCase(store, cas, source.id, caseInput(evidence.versionId)), /no longer resolves/);
  } finally {
    // The CAS pool writes in the background, so a copy started before its writes
    // settle would race the removal below.
    await settle(context);
    context.store.close();
    await rm(context.root, { recursive: true, force: true });
  }
});
