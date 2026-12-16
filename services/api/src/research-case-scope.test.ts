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
import { evidenceSignature, recallCases, researchScopeId, saveResearchCase } from "./research-cases.js";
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

/**
 * What an import or a copy actually leaves behind: the same case record, now
 * citing the local version this scope owns, saved while the scope was still
 * writable. Returns the case identity the destination should serve.
 */
async function restoreCase(context: Fixture, sessionId: string, operationId: string, role: ResearchSnapshot["role"],
  content: string) {
  const version = await context.cas.put(content);
  const saved = await context.store.createArtifactVersion({
    sessionId, kind: "dataset", mediaType: "text/csv", logicalName: `samples-${published++}.csv`, content: version,
  });
  // The restore writes the record with its own Session as the citing Session and
  // its own version as the provenance, so two restores of one observation are two
  // distinct records rather than one retried record.
  const record = { format: "sd-research-case-v1", sourceSessionId: sessionId, goal: "清洗", action: "deduplicate",
    outcome: "no change", conditions: "batch A", limitations: "small sample",
    sources: [{ sourceVersionId: saved.version.id, version: 1, sha256: version.hash }] };
  const caseContent = await context.cas.put(JSON.stringify(record, null, 2));
  const published_ = await context.store.createArtifactVersion({
    sessionId, kind: "json", mediaType: "application/json", description: "清洗",
    logicalName: `research-cases/${caseContent.hash}.json`, content: caseContent,
    origin: "server_generated", originMeta: { kind: "sd-research-case-v1" },
    inputArtifactVersionIds: [saved.version.id],
  });
  await inOperation(context, sessionId, operationId, role);
  return { caseId: published_.version.content.hash, versionId: saved.version.id, sha256: version.hash };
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
    const imported = await restoreCase(context, snapshot.id, "import-1", "imported_snapshot", "value\n2");
    assert.equal(researchScopeId(store, snapshot.id), "snapshot:import-1");
    // The snapshot serves the case it imported, resolved to its own version ...
    const importedHits = await recallCases(store, cas, snapshot.id, { query: "清洗" });
    assert.equal(importedHits.total, 1);
    assert.equal(importedHits.hits[0]!.evidence[0]!.versionId, imported.versionId);
    assert.equal(importedHits.hits[0]!.evidence[0]!.sha256, evidence.sha256);
    // ... never the source's case, even though both cite the same bytes ...
    assert.notEqual(imported.caseId, saved.version.content.hash);
    assert.equal((await recallCases(store, cas, source.id, { query: "清洗" })).hits[0]!.evidence[0]!.versionId, evidence.versionId);
    // ... and cannot append to it.
    await assert.rejects(saveResearchCase(store, cas, snapshot.id, caseInput(imported.versionId), "t2"));

    // A writable copy is its own operation, so it starts with nothing to recall.
    const copy = await store.createSession(project.id, "copy", {}, {}, { allowUnconfiguredModel: true });
    await inOperation(context, copy.id, "restore-1", "research_copy");
    assert.equal(researchScopeId(store, copy.id), "snapshot:restore-1");
    assert.equal((await recallCases(store, cas, copy.id, { query: "" })).total, 0);
    assert.notEqual(researchScopeId(store, copy.id), researchScopeId(store, snapshot.id));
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

    const copies: Array<{ sessionId: string; versionId: string; caseId: string }> = [];
    for (const name of ["copy-a", "copy-b"]) {
      const session = await store.createSession(project.id, name, {}, {}, { allowUnconfiguredModel: true });
      // The import remaps identities, so each copy carries the case record and
      // holds the same bytes under a local version of its own.
      const restored = await restoreCase(context, session.id, `restore-${name}`, "research_copy", "value\n4");
      assert.notEqual(restored.versionId, original.versionId);
      assert.equal(restored.sha256, originalSha256);
      copies.push({ sessionId: session.id, versionId: restored.versionId, caseId: restored.caseId });
    }
    const [a, b] = copies as [{ sessionId: string; versionId: string; caseId: string },
      { sessionId: string; versionId: string; caseId: string }];
    assert.notEqual(researchScopeId(store, a.sessionId), researchScopeId(store, b.sessionId));

    // Each copy serves the record its own restore wrote, and neither serves the
    // other's, nor the source's ...
    for (const copy of copies) {
      const result = await recallCases(store, cas, copy.sessionId, { query: "清洗" });
      assert.equal(result.total, 1);
      assert.equal(result.hits[0]!.caseId, copy.caseId);
      assert.equal(result.hits[0]!.evidence[0]!.versionId, copy.versionId);
      assert.equal(result.hits[0]!.evidence[0]!.sha256, originalSha256);
      assert.notEqual(copy.caseId, saved.version.content.hash);
    }
    assert.notEqual(a.caseId, b.caseId);

    // Re-submitting the same observation inside a copy is a new publication, not a
    // retry: the record is rewritten with the copy as its source, so it hashes to
    // a different caseId. Because the artifact name is that hash, it lands beside
    // the record the restore carried rather than replacing it.
    const resubmitted = await saveResearchCase(store, cas, b.sessionId, caseInput(b.versionId));
    assert.notEqual(resubmitted.version.content.hash, b.caseId);
    const resubmittedHits = await recallCases(store, cas, b.sessionId, { query: "清洗" });
    assert.deepEqual(resubmittedHits.hits.map((hit) => hit.caseId).sort(),
      [b.caseId, resubmitted.version.content.hash].sort());
    // The other copy is untouched.
    assert.equal((await recallCases(store, cas, a.sessionId, { query: "清洗" })).total, 1);

    // A plain retry of that second publication is still a no-op.
    const retried = await saveResearchCase(store, cas, b.sessionId, caseInput(b.versionId));
    assert.equal(retried.version.content.hash, resubmitted.version.content.hash);

    // A new observation is recorded in the copy that made it only.
    const changed = await publish(context, b.sessionId, "value\n6");
    const savedChanged = await saveResearchCase(store, cas, b.sessionId, { ...caseInput(changed.versionId), goal: "清洗差异" });
    assert.equal((await recallCases(store, cas, b.sessionId, { query: "清洗差异" })).hits[0]!.caseId, savedChanged.version.content.hash);
    assert.equal((await recallCases(store, cas, a.sessionId, { query: "清洗差异" })).total, 0);

    // Deleting a copy's evidence makes the case citing it unavailable there —
    // exactly once, though the copy holds two other records citing the version
    // that still resolves — and leaves the other copy's records readable.
    const ownedByB = await store.getArtifactVersion(b.sessionId, b.versionId);
    await store.deleteArtifact(project.id, ownedByB!.artifactId);
    assert.equal((await recallCases(store, cas, b.sessionId, { query: "" })).unavailable, 1);
    assert.equal((await recallCases(store, cas, a.sessionId, { query: "" })).unavailable, 0);
    // A case that cites a deleted version must not be saved again from it either.
    await assert.rejects(saveResearchCase(store, cas, b.sessionId, { ...caseInput(b.versionId), goal: "清洗 3" }), /no longer resolves/);
    // The other copy still cites the same bytes from a version it can read.
    assert.equal((await recallCases(store, cas, a.sessionId, { query: "清洗" })).hits[0]!.evidence[0]!.sha256, originalSha256);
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

/**
 * Identity across the three moves a case can make.
 *
 * Import and continuation rewrite the dependency edges, never the record: the
 * case keeps one `caseId` and each environment resolves the evidence to its own
 * local version. Re-submitting the same observation in a copy is a second act —
 * it collides with the record the restore already published — and must stay
 * distinguishable from both.
 */
test("an imported and a copied case keep one caseId while re-submitting is a separate act", async () => {
  const context = await fixture();
  try {
    const { store, cas, project } = context;
    const source = await store.createSession(project.id, "source", {}, {}, { allowUnconfiguredModel: true });
    const evidence = await publish(context, source.id, "value\n7");
    const saved = await saveResearchCase(store, cas, source.id, caseInput(evidence.versionId));

    // Import: the same record, its own local version.
    const snapshot = await store.createSession(project.id, "snapshot", {}, {}, { allowUnconfiguredModel: true });
    const imported = await restoreCase(context, snapshot.id, "import-1", "imported_snapshot", "value\n7");
    const importedHit = (await recallCases(store, cas, snapshot.id, { query: "清洗" })).hits[0]!;
    assert.equal(importedHit.caseId, imported.caseId);
    assert.equal(importedHit.evidence[0]!.versionId, imported.versionId);
    assert.notEqual(importedHit.evidence[0]!.versionId, evidence.versionId);

    // Continuation: same again, under a different operation.
    const copy = await store.createSession(project.id, "copy", {}, {}, { allowUnconfiguredModel: true });
    const copied = await restoreCase(context, copy.id, "restore-1", "research_copy", "value\n7");
    const copiedHit = (await recallCases(store, cas, copy.id, { query: "清洗" })).hits[0]!;
    assert.equal(copiedHit.caseId, copied.caseId);
    assert.equal(copiedHit.evidence[0]!.versionId, copied.versionId);
    assert.notEqual(copiedHit.evidence[0]!.versionId, imported.versionId);

    // Every environment names the same bytes, which is what a cross-scope
    // comparison uses once the caseId is scoped.
    assert.equal(importedHit.evidence[0]!.sha256, evidence.sha256);
    assert.equal(copiedHit.evidence[0]!.sha256, evidence.sha256);
    assert.equal(evidenceSignature(importedHit.evidence), evidenceSignature(copiedHit.evidence));

    // Re-submitting in the copy is a new publication with the copy as its source,
    // so it gets a different caseId and sits beside the record the restore carried.
    const resubmitted = await saveResearchCase(store, cas, copy.id, caseInput(copied.versionId));
    assert.notEqual(resubmitted.version.content.hash, copied.caseId);
    assert.equal((await recallCases(store, cas, copy.id, { query: "" })).total, 2);
    // Both cite the same bytes, which is all the evidence digest is asked to say —
    // and it must not be read as "these are one case".
    const both = await recallCases(store, cas, copy.id, { query: "" });
    assert.equal(new Set(both.hits.map((hit) => hit.evidenceSignature)).size, 1);
    assert.equal(new Set(both.hits.map((hit) => hit.caseId)).size, 2);

    // The source keeps its own record and its own evidence.
    const sourceHit = (await recallCases(store, cas, source.id, { query: "清洗" })).hits[0]!;
    assert.equal(sourceHit.caseId, saved.version.content.hash);
    assert.equal(sourceHit.evidence[0]!.versionId, evidence.versionId);
  } finally {
    await settle(context);
    context.store.close();
    await rm(context.root, { recursive: true, force: true });
  }
});
