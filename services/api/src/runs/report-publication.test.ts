// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0 (the "License");

import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { createTest } from "../../../../test/support/tagged/compat.mjs";
import { CasStore } from "@sciencediscovery/cas";
import { ProvenanceRecorder } from "@sciencediscovery/provenance";
import { createWorkspaceTools } from "@sciencediscovery/workspace";
import { SessionStore } from "../store.js";
import { assertReportCitationContract } from "./report-citations.js";
import { ReportReferenceBuffer } from "./report-references.js";

const { test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64"] });

async function fixture() {
  const parent = resolve(process.cwd(), ".tmp/r");
  await mkdir(parent, { recursive: true });
  const dataDir = await mkdtemp(resolve(parent, "publication-"));
  const store = new SessionStore(dataDir);
  store.setAvailableSkillIds([]);
  await store.load();
  const project = await store.createProject("Publication contract");
  const session = await store.createSession(project.id, "Report", {}, {}, { allowUnconfiguredModel: true });
  const root = store.workspacePath(session.id);
  await mkdir(root, { recursive: true });
  const buffer = new ReportReferenceBuffer();
  const claimLinks: Array<{ artifactId: string; artifactVersion: number; claimIds: string[]; sessionId: string }> = [];
  const recorder = new ProvenanceRecorder(dataDir, store, {
    linkClaimsToReport: (artifactId: string, artifactVersion: number, claimIds: string[], sessionId: string) => {
      claimLinks.push({ artifactId, artifactVersion, claimIds: [...claimIds], sessionId });
    },
    reconcileArtifactVersion: () => undefined,
  } as never);
  let observed = 0;
  let emitted = 0;
  recorder.setArtifactRegisteredHandler(async () => { observed++; });
  const tools = createWorkspaceTools(root, {
    enabledConnectorIds: [], executePython: async () => { throw new Error("unused"); },
    declareArtifact: async input => {
      const result = await recorder.declareWorkspaceArtifact({ ...input, name: input.name ?? input.path,
        sourcePath: input.path, sessionId: session.id, turnId: "main", workspaceRoot: root,
        referenceSnapshot: (turnId, artifactId, bodyAliases) => buffer.snapshot(turnId, artifactId, bodyAliases),
        validateReport: ({ kind, body, references }) => assertReportCitationContract(kind, body, references, true),
      });
      emitted++;
      return result;
    },
  });
  const declare = tools.find(tool => tool.name === "declare_artifact");
  assert.ok(declare);
  return { dataDir, store, project, session, root, buffer, recorder, declare,
    effects: () => ({ observed, emitted }),
    claimLinks: () => claimLinks,
    cleanup: async () => { store.close(); await rm(dataDir, { recursive: true, force: true }); },
  };
}

const reference = { id: "registered-evidence", kind: "evidence" as const, label: "evidence1" };
const sourced = "A finding. [Paper](https://example.org/paper)";

test("failed single publication creates no artifact, emits no publication, and preserves pending claims", async t => {
  const f = await fixture(); t.after(f.cleanup);
  f.buffer.addReference("main", reference); f.buffer.addClaim("main", "claim-1");
  await writeFile(resolve(f.root, "report.md"), sourced);
  const rejected = await f.declare.execute("publish", { path: "report.md" });
  assert.equal(rejected.isError, true);
  assert.equal(JSON.parse(rejected.content[0]?.text ?? "{}").error.code, "ARTIFACT_CITATION_REQUIRED");
  assert.deepEqual(f.store.listArtifacts(f.session.id), []);
  assert.deepEqual(f.effects(), { observed: 0, emitted: 0 });
  assert.deepEqual(f.buffer.snapshot("main").references, [reference]);
  assert.deepEqual(f.buffer.snapshot("main").claimIds, ["claim-1"]);
  assert.equal(await readFile(resolve(f.root, "report.md"), "utf8"), sourced);
});

test("unresolved aliases block publication; repair succeeds and revisions inherit registered references", async t => {
  const f = await fixture(); t.after(f.cleanup);
  f.buffer.addReference("main", reference); f.buffer.addClaim("main", "claim-1");
  await writeFile(resolve(f.root, "report.md"), sourced + " [evidence1] [evidence2]");
  const rejected = await f.declare.execute("bad", { path: "report.md" });
  const error = JSON.parse(rejected.content[0]?.text ?? "{}").error;
  assert.equal(error.code, "ARTIFACT_CITATION_UNRESOLVED");
  assert.deepEqual(error.missingAliases, ["evidence2"]);
  assert.deepEqual(f.store.listArtifacts(f.session.id), []);
  await writeFile(resolve(f.root, "report.md"), sourced + " [evidence1]");
  const success = await f.declare.execute("fixed", { path: "report.md" });
  assert.notEqual(success.isError, true);
  const artifact = f.store.listArtifacts(f.session.id)[0]; assert.ok(artifact);
  assert.deepEqual(f.store.listArtifactVersions(f.session.id, artifact.id)[0]?.references, [reference]);
  assert.deepEqual(f.buffer.snapshot("main").references, [], "a successful publication binds pending entries instead of leaving them pending");
  assert.deepEqual(f.buffer.snapshot("main").claimIds, []);
  assert.deepEqual(f.buffer.snapshot("main", artifact.id).references, [reference], "the same artifact's revisions can still replay its references");
  assert.deepEqual(f.buffer.snapshot("main", artifact.id).claimIds, ["claim-1"]);
  await f.declare.execute("same", { path: "report.md" });
  assert.equal(f.store.listArtifactVersions(f.session.id, artifact.id).length, 1);
  await writeFile(resolve(f.root, "report.md"), sourced + " Revised [evidence1]");
  await f.declare.execute("revision", { path: "report.md" });
  assert.deepEqual(f.store.listArtifactVersions(f.session.id, artifact.id).at(-1)?.references, [reference]);
  assert.equal(f.store.listArtifactVersions(f.session.id, artifact.id).length, 2);
  const independent = await f.declare.execute("independent", { path: "report.md", new_artifact: true });
  assert.equal(independent.isError, true, "a new artifact cannot silently inherit a same-named artifact's citations");
  // A report that cites nothing and a new artifact must not inherit or be
  // linked against artifact-1's reference/claim reservations.
  await writeFile(resolve(f.root, "report.md"), "A finding with no citations.");
  const uncitedNew = await f.declare.execute("uncited-new", { path: "report.md", new_artifact: true });
  assert.notEqual(uncitedNew.isError, true);
  const newArtifact = f.store.listArtifacts(f.session.id).find(item => item.name === "report.md" && item.id !== artifact.id);
  assert.ok(newArtifact);
  assert.equal(f.store.listArtifactVersions(f.session.id, newArtifact.id)[0]?.references?.length ?? 0, 0);
  await writeFile(resolve(f.root, "other.md"), "A finding with no citations.");
  const otherResult = await f.declare.execute("other", { path: "other.md" });
  assert.notEqual(otherResult.isError, true);
  const otherArtifact = f.store.listArtifacts(f.session.id).find(item => item.name === "other.md");
  assert.ok(otherArtifact);
  assert.equal(f.store.listArtifactVersions(f.session.id, otherArtifact.id)[0]?.references?.length ?? 0, 0);
  assert.deepEqual(f.buffer.snapshot("main", artifact.id).references, [reference]);
  assert.deepEqual(f.buffer.snapshot("main", artifact.id).claimIds, ["claim-1"]);
});

test("batch failure is per item and a dataset cannot consume the blocked report's references", async t => {
  const f = await fixture(); t.after(f.cleanup);
  f.buffer.addReference("main", reference); f.buffer.addClaim("main", "claim-1");
  await writeFile(resolve(f.root, "report.md"), sourced);
  await writeFile(resolve(f.root, "data.csv"), "value\n1\n");
  const batch = await f.declare.execute("batch", { paths: ["report.md", "data.csv"] });
  const items = JSON.parse(batch.content[0]?.text ?? "{}").artifacts;
  assert.equal(items[0].ok, false);
  assert.equal(items[0].errorDetails.code, "ARTIFACT_CITATION_REQUIRED");
  assert.equal(items[1].ok, true);
  assert.deepEqual(f.store.listArtifacts(f.session.id).map(item => item.name), ["data.csv"]);
  assert.deepEqual(f.buffer.snapshot("main").references, [reference]);
  const blocked = await f.declare.execute("blocked-batch", { paths: ["report.md"] });
  assert.equal(blocked.isError, true);
  assert.deepEqual(f.effects(), { observed: 1, emitted: 1 });
});

test("catalog failure preserves the reserved reference snapshot for retry", async t => {
  const f = await fixture(); t.after(f.cleanup);
  f.buffer.addReference("main", reference); f.buffer.addClaim("main", "claim-1");
  await writeFile(resolve(f.root, "report.md"), sourced + " [evidence1]");
  const create = f.store.createArtifactVersion.bind(f.store);
  f.store.createArtifactVersion = async () => { throw new Error("catalog unavailable"); };
  await assert.rejects(f.declare.execute("storage-failure", { path: "report.md" }), /catalog unavailable/);
  assert.deepEqual(f.buffer.snapshot("main").references, [reference]);
  assert.deepEqual(f.buffer.snapshot("main").claimIds, ["claim-1"]);
  assert.deepEqual(f.effects(), { observed: 0, emitted: 0 });
  f.store.createArtifactVersion = create;
  assert.notEqual((await f.declare.execute("retry", { path: "report.md" })).isError, true);
  assert.deepEqual(f.buffer.snapshot("main").references, []);
});

test("validation covers immutable published bytes even when the workspace changes during preflight", async t => {
  const f = await fixture(); t.after(f.cleanup);
  const original = sourced + " [evidence1]";
  await writeFile(resolve(f.root, "report.md"), original);
  f.buffer.addReference("main", reference);
  const result = await f.recorder.declareWorkspaceArtifact({ name: "report.md", path: "report.md", sourcePath: "report.md",
    sessionId: f.session.id, workspaceRoot: f.root, turnId: "main",
    referenceSnapshot: (turnId, artifactId, bodyAliases) => f.buffer.snapshot(turnId, artifactId, bodyAliases),
    validateReport: async ({ kind, body, references }) => {
      assert.equal(body, original);
      assertReportCitationContract(kind, body, references, true);
      await writeFile(resolve(f.root, "report.md"), sourced);
    },
  });
  const published = await new CasStore(f.dataDir, "data").read(result.version.content.hash);
  assert.equal(published.toString("utf8"), original);
  assert.equal(await readFile(resolve(f.root, "report.md"), "utf8"), sourced);
});

test("a later artifact in the same run can reserve the same reference and claim again", async t => {
  const f = await fixture(); t.after(f.cleanup);
  f.buffer.addReference("main", reference);
  f.buffer.addClaim("main", "claim-1", ["evidence1"]);
  await writeFile(resolve(f.root, "report.md"), sourced + " [evidence1]");
  assert.notEqual((await f.declare.execute("first", { path: "report.md" })).isError, true);
  const first = f.store.listArtifacts(f.session.id)[0]; assert.ok(first);
  // Re-declaring the same evidence and claim after the first artifact was
  // published must create a fresh reservation for the next artifact.
  f.buffer.addReference("main", reference);
  f.buffer.addClaim("main", "claim-1", ["evidence1"]);
  await writeFile(resolve(f.root, "second.md"), sourced + " [evidence1]");
  const secondResult = await f.declare.execute("second", { path: "second.md" });
  assert.notEqual(secondResult.isError, true);
  const second = f.store.listArtifacts(f.session.id).find(item => item.id !== first.id);
  assert.ok(second);
  assert.deepEqual(f.store.listArtifactVersions(f.session.id, second.id)[0]?.references, [reference]);
  assert.deepEqual(f.claimLinks().at(-1), {
    artifactId: second.id, artifactVersion: 1, claimIds: ["claim-1"], sessionId: f.session.id,
  });
});

test("revisions replay only references and claim links still named by the revised body", async t => {
  const f = await fixture(); t.after(f.cleanup);
  const secondReference = { id: "registered-evidence-2", kind: "evidence" as const, label: "evidence2" };
  f.buffer.addReference("main", reference);
  f.buffer.addReference("main", secondReference);
  f.buffer.addClaim("main", "claim-1", ["evidence1"]);
  f.buffer.addClaim("main", "claim-2", ["evidence2"]);
  await writeFile(resolve(f.root, "report.md"), sourced + " [evidence1] [evidence2]");
  assert.notEqual((await f.declare.execute("first", { path: "report.md" })).isError, true);
  const artifact = f.store.listArtifacts(f.session.id)[0]; assert.ok(artifact);
  const first = f.store.listArtifactVersions(f.session.id, artifact.id)[0]; assert.ok(first);
  assert.deepEqual(first.references?.map(ref => ref.label), ["evidence1", "evidence2"]);
  assert.deepEqual(f.claimLinks().at(-1), {
    artifactId: artifact.id, artifactVersion: 1, claimIds: ["claim-1", "claim-2"], sessionId: f.session.id,
  });
  await writeFile(resolve(f.root, "report.md"), sourced + " Revised [evidence1]");
  assert.notEqual((await f.declare.execute("revision", { path: "report.md" })).isError, true);
  const revised = f.store.listArtifactVersions(f.session.id, artifact.id).at(-1); assert.ok(revised);
  assert.equal(revised.version, 2);
  assert.deepEqual(revised.references?.map(ref => ref.label), ["evidence1"]);
  assert.deepEqual(f.claimLinks().at(-1), {
    artifactId: artifact.id, artifactVersion: 2, claimIds: ["claim-1"], sessionId: f.session.id,
  });
});

test("explicit cross-session revisions retain the base version's reference ownership", async t => {
  const f = await fixture(); t.after(f.cleanup);
  const owned = { ...reference, sessionId: f.session.id };
  f.buffer.addReference("main", owned);
  await writeFile(resolve(f.root, "report.md"), sourced + " [evidence1]");
  await f.declare.execute("first", { path: "report.md" });
  const artifact = f.store.listArtifacts(f.session.id)[0]; assert.ok(artifact);
  const base = f.store.listArtifactVersions(f.session.id, artifact.id)[0]; assert.ok(base);
  const child = await f.store.createSession(f.project.id, "Revision", {}, {}, { allowUnconfiguredModel: true });
  const root = f.store.workspacePath(child.id); await mkdir(root, { recursive: true });
  await writeFile(resolve(root, "report.md"), sourced + " Cross-session revision [evidence1]");
  const result = await f.recorder.declareWorkspaceArtifact({ artifactId: artifact.id, baseVersionId: base.id,
    name: "report.md", path: "report.md", sourcePath: "report.md", sessionId: child.id, workspaceRoot: root,
    referenceSnapshot: () => ({ references: [], claimIds: [], commit() {} }),
    validateReport: ({ kind, body, references }) => assertReportCitationContract(kind, body, references, true),
  });
  assert.equal(result.version.version, 2);
  assert.deepEqual(result.version.references, [owned]);
});
