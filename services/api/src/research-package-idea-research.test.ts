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
 * Regression coverage for #1542: a complete export silently dropped a Session's
 * Idea Tree research and declared nothing.
 *
 * These cases assert the package content and the restore, not a one-off manual
 * export: the complete profile carries the research engine's `get` answer and the
 * import writes it back through the engine under remapped ids, while the two
 * honest fallbacks are covered too — an engine that cannot be read at export time
 * and a package whose carried research (or pre-fix run marker) cannot be restored.
 */

import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve } from "node:path";

import { CasStore } from "@sciencediscovery/cas";
import { createResearchPackage, estimateResearchPackageBytes, researchPackageArchiveBytes } from "@sciencediscovery/research-package";
import { createTest } from "../../../test/support/tagged/compat.mjs";
import { createResearchSnapshots, IDEA_RESEARCH_ACTIVE_OMISSION, IDEA_RESEARCH_EXPORT_OMISSION, IDEA_RESEARCH_IMPORT_OMISSION, type PackageIdeaResearch, type PackageIdeaResearchItem } from "./research-snapshots.js";
import { SessionStore } from "./store.js";

const { test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64"] });
const date = "2026-10-20T10:00:00.000Z";

/** One research as the engine answers `get`: metadata plus the whole tree. */
function researchView(id = "research-source"): PackageIdeaResearchItem {
  const root = {
    id: "ROOT", parentId: null, hypothesis: "No cobalt. Compare catalyst directions.", kind: "direction" as const,
    depth: 0, status: "done" as const, score: null, insight: null, insightRecords: [], stages: {}, childrenIds: ["c1"],
    searchStatus: "active" as const, priority: 0, createdAt: date, updatedAt: date, activeExecutionId: null,
    artifactRefs: [], attemptCount: 0, completedResultHandle: null, lastExecutionId: null, pruneReason: null,
  };
  const candidate = {
    ...root, id: "c1", parentId: "ROOT", hypothesis: "Candidate one", kind: "candidate" as const, depth: 1,
    score: 8, insight: "candidate insight", childrenIds: [],
    stages: { activity: { text: "Independent assessment", score: 8 } },
  };
  return {
    research: {
      id, status: "completed", objective: "No cobalt. Compare catalyst directions.", phase: "complete", round: 2,
      batch: [], batchCompleted: 0, tokens: 100, usageKnown: true, reason: null, modelId: "model-test", currentNodeId: null,
      settings: { maxRounds: 3, candidatesPerRound: 1, maxSearchRounds: 10, maxNodes: 100, maxDepth: 5,
        maxActiveDirections: 3, pruneMinAssessments: 3, pruneScoreGap: 2.5, maxTokens: null },
      template: { id: "scientific-hypothesis-general/v1", label: "Scientific hypothesis", assessors: [] },
      activities: [], materials: "Supplied material",
    },
    graph: { treeId: id, objective: "No cobalt. Compare catalyst directions.", revision: 3, updatedAt: date,
      nodes: [root, candidate], edges: [{ source: "ROOT", target: "c1", type: "child", ordinal: 0 }] },
  };
}

/** The preview sizing object the service builds per request (research-snapshots.ts). */
function sizing() {
  return {
    objectSizes: new Map<string, number>(), trajectoryMemberBytes: [] as number[], unpinnedObjectBytes: [] as number[],
    hashes: new Set<string>(), refs: new Map(),
    jsonSizes: new WeakMap<object, number>(), casVisited: new WeakSet<object>(), refsVisited: new WeakSet<object>(),
    workspaceListings: new Map(),
  };
}

/** A stateful stand-in for the engine's command router. */
class FakeIdeaResearch {
  failList = false;
  failRevisions = false;
  failGet = false;
  failRestore = false;
  enforceImportBounds = false;
  readonly imports: Array<{ sessionId: string; view: PackageIdeaResearchItem }> = [];
  readonly gets: Array<{ sessionId: string; researchId: string; includeMaterials: boolean }> = [];
  readonly cleanups: string[] = [];
  private readonly scopes = new Map<string, Map<string, PackageIdeaResearchItem>>();
  private readonly stamps = new Map<string, number>();
  private readonly active = new Set<string>();
  private clock = 0;

  seed(sessionId: string, view = researchView()): void {
    this.scope(sessionId).set(view.research.id, view);
    this.touch(sessionId, view.research.id);
  }
  update(sessionId: string, view: PackageIdeaResearchItem): void {
    this.scope(sessionId).set(view.research.id, view);
    this.touch(sessionId, view.research.id);
  }
  setActive(sessionId: string, researchId: string, active: boolean): void {
    const key = `${sessionId}:${researchId}`;
    if (active) this.active.add(key); else this.active.delete(key);
  }
  save(sessionId: string, view: PackageIdeaResearchItem): void {
    this.update(sessionId, view);
    this.touch(sessionId, view.research.id);
  }
  clear(sessionId: string): void {
    this.scopes.delete(sessionId);
    for (const key of this.active) if (key.startsWith(`${sessionId}:`)) this.active.delete(key);
  }
  views(sessionId: string): PackageIdeaResearchItem[] { return [...this.scope(sessionId).values()]; }
  private touch(sessionId: string, researchId: string): void {
    this.stamps.set(`${sessionId}:${researchId}`, ++this.clock);
  }
  private withoutMaterials(view: PackageIdeaResearchItem): PackageIdeaResearchItem {
    const { materials: _materials, ...research } = view.research;
    void _materials;
    return { ...view, research };
  }
  private scope(sessionId: string): Map<string, PackageIdeaResearchItem> {
    const existing = this.scopes.get(sessionId);
    if (existing) return existing;
    const created = new Map<string, PackageIdeaResearchItem>();
    this.scopes.set(sessionId, created);
    return created;
  }
  async command(sessionId: string, operation: string, input: Record<string, unknown> = {}): Promise<unknown> {
    if (operation === "list") {
      if (this.failList) throw new Error("Evolve is not initialized. Select Init Evolve.");
      return { items: this.views(sessionId).map((view) => this.withoutMaterials(view)) };
    }
    if (operation === "revisions") {
      if (this.failRevisions) throw new Error("Evolve is not initialized. Select Init Evolve.");
      return { items: this.views(sessionId).map((view) => ({
        id: view.research.id,
        active: this.active.has(`${sessionId}:${view.research.id}`),
        size: JSON.stringify(view).length,
        mtimeNs: String(this.stamps.get(`${sessionId}:${view.research.id}`) ?? 0),
      })) };
    }
    if (operation === "get") {
      if (this.failGet) throw new Error("Research is temporarily unavailable");
      const view = this.scope(sessionId).get(String(input.researchId));
      if (!view) throw new Error("Research not found");
      const includeMaterials = input.includeMaterials === true;
      this.gets.push({ sessionId, researchId: view.research.id, includeMaterials });
      return includeMaterials ? view : this.withoutMaterials(view);
    }
    throw new Error(`unexpected research operation: ${operation}`);
  }
  async restore(sessionId: string, snapshot: Record<string, unknown>): Promise<unknown> {
    if (this.failRestore) throw new Error("engine rejected the snapshot");
    const view = snapshot as unknown as PackageIdeaResearchItem;
    if (this.enforceImportBounds) {
      if (view.research.objective.length > 16000) throw new Error("Research objective exceeds 16000 characters");
      if ((view.research.materials ?? "").length > 32000) throw new Error("Research materials exceed 32000 characters");
    }
    this.scope(sessionId).set(view.research.id, view);
    this.touch(sessionId, view.research.id);
    this.imports.push({ sessionId, view });
    return this.withoutMaterials(view);
  }
  async cleanup(_projectId: string, sessionId: string): Promise<void> {
    this.cleanups.push(sessionId);
    this.scopes.delete(sessionId);
  }
  async events(): Promise<never> { throw new Error("not used"); }
  async summary(): Promise<never> { throw new Error("not used"); }
  close(): void { /* no process state */ }
}

async function fixture() {
  const root = await mkdtemp(resolve(tmpdir(), "idea-research-package-"));
  const store = new SessionStore(root); store.setAvailableSkillIds([]); await store.load();
  const cas = new CasStore(root);
  const project = await store.createProject("idea research source");
  const session = await store.createSession(project.id, "source", {}, {}, { allowUnconfiguredModel: true });
  const run = await store.createSessionRun({ sessionId: session.id, prompt: "launch the idea tree",
    settingsSnapshot: { ...store.resolveRuntimeSettings(session.id).effective, ideaTreeEnabled: true } });
  const finishedAt = new Date().toISOString();
  await store.updateSessionRunStatus(session.id, run.id, "completed", { startedAt: finishedAt, finishedAt });
  const engine = new FakeIdeaResearch();
  engine.seed(session.id);
  const snapshots = createResearchSnapshots({
    store,
    evolutionStore: { listRuns: async () => [], readEvents: async () => [] } as never,
    evolveCandidates: {} as never,
    memoryGraphClient: { snapshotRevision: async () => "" } as never,
    memoryGraphEnabled: () => false,
    provenanceRecorder: { cas: {
      exists: (hash: string) => cas.exists(hash),
      read: (hash: string) => cas.read(hash),
      storedSize: (hash: string) => cas.storedSize(hash),
      stream: async function* (hash: string) { yield* cas.stream(hash); },
      put: (bytes: Uint8Array) => cas.put(Buffer.from(bytes)),
    } } as never,
    ideaResearch: engine as never,
  }, async () => false);
  return { root, store, project, session, engine, snapshots };
}

function exportedBytes(input: Awaited<ReturnType<ReturnType<typeof createResearchSnapshots>["buildResearchPackageInput"]>>): Buffer {
  return Buffer.from(createResearchPackage({
    source: input.source, records: input.records, objects: input.objects, omissions: input.omissions,
    readme: input.readme, exportProfile: input.exportProfile,
  }).bytes);
}

async function importInto(store: SessionStore, snapshots: ReturnType<typeof createResearchSnapshots>, bytes: Buffer) {
  const project = await store.createProject("idea research destination");
  const session = await store.createSession(project.id, "destination", {}, {}, { allowUnconfiguredModel: true });
  const receipt = await snapshots.persistImportedResearchPackage(project.id, session.id, bytes) as {
    importedSessionIds: string[]; omissions: string[];
  };
  return { project, session, receipt };
}

test("a complete package carries the research and the import restores it with remapped ids", async () => {
  const f = await fixture();
  try {
    const complete = await f.snapshots.buildResearchPackageInput(f.project.id, f.session.id, "complete");
    const carried = (complete.records as { ideaResearch?: PackageIdeaResearch }).ideaResearch;
    assert.equal(carried?.sessions.length, 1, "the complete package carries the Session's research section");
    assert.equal(carried?.sessions[0]?.items.length, 1, "one research is carried");
    const item = carried!.sessions[0]!.items[0]!;
    assert.equal(item.research.id, "research-source");
    assert.equal(item.research.status, "completed");
    assert.equal(item.graph.nodes.find((node) => node.id === "c1")?.score, 8, "the candidate score is carried");
    assert.deepEqual(item.graph.nodes.find((node) => node.id === "c1")?.stages,
      { activity: { text: "Independent assessment", score: 8 } }, "the assessment is carried");
    assert.equal(item.research.materials, "Supplied material", "the supplied source materials are carried");
    assert.ok(f.engine.gets.some((row) => row.includeMaterials),
      "the exporter asks the engine for materials; the list view alone hides them");
    assert.ok(!(complete.omissions ?? []).includes(IDEA_RESEARCH_EXPORT_OMISSION),
      "a carried research is not declared omitted");

    const necessary = await f.snapshots.buildResearchPackageInput(f.project.id, f.session.id, "necessary");
    assert.equal((necessary.records as { ideaResearch?: unknown }).ideaResearch, undefined,
      "only the complete profile carries research");

    const { session, receipt } = await importInto(f.store, f.snapshots, exportedBytes(complete));
    assert.deepEqual(receipt.importedSessionIds, [session.id]);
    assert.ok(!receipt.omissions.includes(IDEA_RESEARCH_IMPORT_OMISSION), "the carried research was restored, not omitted");
    const restored = f.engine.views(session.id);
    assert.equal(restored.length, 1, "the engine received the research for the restored Session");
    assert.notEqual(restored[0]!.research.id, "research-source", "the research id is remapped");
    assert.equal(restored[0]!.research.status, "completed");
    const candidate = restored[0]!.graph.nodes.find((node) => node.id === "c1");
    assert.equal(candidate?.score, 8);
    assert.deepEqual(candidate?.stages, { activity: { text: "Independent assessment", score: 8 } });
    assert.equal(restored[0]!.research.materials, "Supplied material", "the restored research keeps its source materials");
    assert.equal(f.engine.imports[0]!.view.graph.treeId, restored[0]!.research.id,
      "the carried tree id follows the remapped research id");
  } finally {
    f.store.close();
    await rm(f.root, { recursive: true, force: true }).catch(() => undefined);
  }
});

test("a research change invalidates the cached complete preview and matches a fresh build", async () => {
  const f = await fixture();
  try {
    const first = await f.snapshots.previewResearchPackage(f.project.id, f.session.id, "complete");
    f.engine.update(f.session.id, researchView("research-extra"));
    const second = await f.snapshots.previewResearchPackage(f.project.id, f.session.id, "complete");
    assert.notEqual(second.revision, first.revision,
      "the research stat read is part of the preview revision, so the cache cannot serve the old estimate");
    assert.ok(second.estimatedBytes > first.estimatedBytes,
      `the preview grew with the research: ${first.estimatedBytes} -> ${second.estimatedBytes}`);

    // The same complete profile built without the preview cache must agree with
    // the invalidated preview, including the archive size the 413/507 gates use.
    const preview = sizing();
    const input = await f.snapshots.buildResearchPackageInput(f.project.id, f.session.id, "complete",
      undefined, undefined, preview as never, true, true);
    assert.equal(second.estimatedBytes,
      estimateResearchPackageBytes(input, preview.objectSizes, 0, preview.unpinnedObjectBytes, preview.trajectoryMemberBytes),
      "the cached and fresh estimates agree after the research change");
    assert.equal(second.archiveBytes,
      researchPackageArchiveBytes(input, preview.objectSizes, 0, preview.unpinnedObjectBytes, preview.trajectoryMemberBytes),
      "the export preflight sees the same archive size as a fresh build");
  } finally {
    f.store.close();
    await rm(f.root, { recursive: true, force: true }).catch(() => undefined);
  }
});

test("a necessary preview stays stable and exportable while a research is running", async () => {
  const f = await fixture();
  try {
    const running = researchView();
    running.research.status = "running";
    f.engine.update(f.session.id, running);
    f.engine.setActive(f.session.id, running.research.id, true);
    const first = await f.snapshots.previewResearchPackage(f.project.id, f.session.id, "necessary");
    // A running research saves its checkpoint repeatedly; those saves must not
    // move the revision the five dialog profiles share.
    f.engine.save(f.session.id, { ...running, research: { ...running.research, round: 3, tokens: 200 } });
    const second = await f.snapshots.previewResearchPackage(f.project.id, f.session.id, "necessary");
    assert.equal(second.revision, first.revision, "an active research's checkpoint saves do not move the revision");
    const necessary = await f.snapshots.buildResearchPackageInput(f.project.id, f.session.id, "necessary");
    assert.ok(necessary, "necessary export still completes while research runs");
  } finally {
    f.store.close();
    await rm(f.root, { recursive: true, force: true }).catch(() => undefined);
  }
});

test("a complete export skips a running research, declares it, and carries it after it settles", async () => {
  const f = await fixture();
  try {
    // The fixture's research-source is settled; add a second research that is
    // still writing. Only the settled one may be fetched with `get`.
    const running = researchView("research-running");
    running.research.status = "running";
    f.engine.update(f.session.id, running);
    f.engine.setActive(f.session.id, running.research.id, true);
    const active = await f.snapshots.buildResearchPackageInput(f.project.id, f.session.id, "complete");
    const activeCarried = (active.records as { ideaResearch?: PackageIdeaResearch }).ideaResearch;
    assert.deepEqual(activeCarried?.sessions[0]?.items.map((item) => item.research.id), ["research-source"],
      "the settled research is carried while the still-writing tree is not");
    assert.ok(!f.engine.gets.some((row) => row.researchId === "research-running"),
      "an active research is not built again just to be discarded");
    assert.ok(f.engine.gets.some((row) => row.researchId === "research-source"),
      "a settled research is fetched for its tree");
    assert.ok((active.omissions ?? []).includes(IDEA_RESEARCH_ACTIVE_OMISSION), "the manifest says why it is absent");
    const activePreview = await f.snapshots.previewResearchPackage(f.project.id, f.session.id, "complete");
    assert.ok(activePreview.omissions.includes(IDEA_RESEARCH_ACTIVE_OMISSION), "the preview says the same");

    // It settles without changing the id; the active marker becomes full stats,
    // so the revision moves and the next export carries the finished tree.
    const settled = { ...running, research: { ...running.research, status: "completed" as const } };
    f.engine.setActive(f.session.id, running.research.id, false);
    f.engine.save(f.session.id, settled);
    const afterPreview = await f.snapshots.previewResearchPackage(f.project.id, f.session.id, "complete");
    assert.notEqual(afterPreview.revision, activePreview.revision, "settling moves the revision");
    const finished = await f.snapshots.buildResearchPackageInput(f.project.id, f.session.id, "complete");
    const finishedCarried = (finished.records as { ideaResearch?: PackageIdeaResearch }).ideaResearch;
    assert.deepEqual(finishedCarried?.sessions[0]?.items.map((item) => item.research.id).sort(),
      ["research-running", "research-source"], "both settled researches are carried");
    assert.ok(!(finished.omissions ?? []).includes(IDEA_RESEARCH_ACTIVE_OMISSION));
  } finally {
    f.store.close();
    await rm(f.root, { recursive: true, force: true }).catch(() => undefined);
  }
});

test("a persisted running or pausing research that is no longer active is skipped", async () => {
  const f = await fixture();
  try {
    // `revisions` reports no live run, but the persisted record still says it is
    // writing. Shipping that tree would freeze a half-written state, so the
    // status guard must skip it and the omission must say why.
    for (const [researchId, status] of [["research-orphan-running", "running"], ["research-orphan-pausing", "pausing"]] as const) {
      const orphan = researchView(researchId);
      orphan.research.status = status;
      f.engine.update(f.session.id, orphan);
    }
    const complete = await f.snapshots.buildResearchPackageInput(f.project.id, f.session.id, "complete");
    const carried = (complete.records as { ideaResearch?: PackageIdeaResearch }).ideaResearch;
    assert.deepEqual(carried?.sessions[0]?.items.map((item) => item.research.id), ["research-source"],
      "only the settled research is carried");
    assert.ok((complete.omissions ?? []).includes(IDEA_RESEARCH_ACTIVE_OMISSION),
      "the persisted running/pausing orphan is declared as active, not silently dropped");
    assert.ok(f.engine.gets.some((row) => row.researchId === "research-orphan-running"));
    assert.ok(f.engine.gets.some((row) => row.researchId === "research-orphan-pausing"));
  } finally {
    f.store.close();
    await rm(f.root, { recursive: true, force: true }).catch(() => undefined);
  }
});

test("a failed get during an export is declared and marks the read as partial", async () => {
  const f = await fixture();
  try {
    f.engine.failGet = true;
    const previewState = sizing() as unknown as { researchUnreadable?: boolean };
    const complete = await f.snapshots.buildResearchPackageInput(f.project.id, f.session.id, "complete",
      undefined, undefined, previewState as never);
    assert.ok((complete.omissions ?? []).includes(IDEA_RESEARCH_EXPORT_OMISSION),
      "the export path declares the unreadable research instead of dropping it");
    assert.equal((complete.records as { ideaResearch?: unknown }).ideaResearch, undefined,
      "a failed get does not write a partial research section");
    assert.equal(previewState.researchUnreadable, true,
      "the export marks the read as partial so the preview cache will not publish it");

    f.engine.failGet = false;
    const recovered = await f.snapshots.previewResearchPackage(f.project.id, f.session.id, "complete");
    assert.ok(!recovered.omissions.includes(IDEA_RESEARCH_EXPORT_OMISSION),
      "a recovered read is not hidden by a cached partial preview");
  } finally {
    f.store.close();
    await rm(f.root, { recursive: true, force: true }).catch(() => undefined);
  }
});

test("engine recovery moves the revision even when the Session has no research", async () => {
  const f = await fixture();
  try {
    f.engine.clear(f.session.id);
    f.engine.failList = true;
    f.engine.failRevisions = true;
    const unreadable = await f.snapshots.previewResearchPackage(f.project.id, f.session.id, "complete");
    assert.ok(unreadable.omissions.includes(IDEA_RESEARCH_EXPORT_OMISSION),
      "an unreadable engine cannot confirm that the Session has no research");

    // Same Session, still no research, but the engine is readable now.
    f.engine.failList = false;
    f.engine.failRevisions = false;
    const readable = await f.snapshots.previewResearchPackage(f.project.id, f.session.id, "complete");
    assert.notEqual(readable.revision, unreadable.revision,
      "reachability is part of the digest, so recovery invalidates the cached preview");
    assert.ok(!readable.omissions.includes(IDEA_RESEARCH_EXPORT_OMISSION),
      "the recovered preview no longer declares a loss that was never there");
  } finally {
    f.store.close();
    await rm(f.root, { recursive: true, force: true }).catch(() => undefined);
  }
});

test("a transient list failure is not cached under the unchanged revision", async () => {
  const f = await fixture();
  try {
    // `revisions` still answers, so the revision is stable; `get` is the
    // transient that failed. A cached partial preview would keep the omission.
    f.engine.failGet = true;
    const first = await f.snapshots.previewResearchPackage(f.project.id, f.session.id, "complete");
    assert.ok(first.omissions.includes(IDEA_RESEARCH_EXPORT_OMISSION), "the failed read is declared for this request");
    f.engine.failGet = false;
    const second = await f.snapshots.previewResearchPackage(f.project.id, f.session.id, "complete");
    assert.equal(second.revision, first.revision, "the research files did not change");
    assert.ok(!second.omissions.includes(IDEA_RESEARCH_EXPORT_OMISSION),
      "the recovered read must not be hidden by a cached false omission");
  } finally {
    f.store.close();
    await rm(f.root, { recursive: true, force: true }).catch(() => undefined);
  }
});

test("an unreadable engine adds the export-side omission and still produces the package", async () => {
  const f = await fixture();
  try {
    f.engine.failRevisions = true;
    const complete = await f.snapshots.buildResearchPackageInput(f.project.id, f.session.id, "complete");
    assert.ok((complete.omissions ?? []).includes(IDEA_RESEARCH_EXPORT_OMISSION),
      "the manifest says the research was not carried instead of dropping it silently");
    assert.equal((complete.records as { ideaResearch?: unknown }).ideaResearch, undefined);
    const preview = await f.snapshots.previewResearchPackage(f.project.id, f.session.id, "complete");
    assert.ok(preview.omissions.includes(IDEA_RESEARCH_EXPORT_OMISSION), "the export preview says the same");
  } finally {
    f.store.close();
    await rm(f.root, { recursive: true, force: true }).catch(() => undefined);
  }
});

test("a carried research the engine refuses is an import omission, not a failed import", async () => {
  const f = await fixture();
  try {
    const complete = await f.snapshots.buildResearchPackageInput(f.project.id, f.session.id, "complete");
    f.engine.failRestore = true;
    const { session, receipt } = await importInto(f.store, f.snapshots, exportedBytes(complete));
    assert.deepEqual(receipt.importedSessionIds, [session.id], "the Sessions are still imported");
    assert.ok(receipt.omissions.some((line) => line.includes("Idea Tree research") && line.includes("not restored")),
      "the receipt names the research that could not be restored");
  } finally {
    f.store.close();
    await rm(f.root, { recursive: true, force: true }).catch(() => undefined);
  }
});

test("an over-bound carried research becomes a per-research import omission, not a failed import", async () => {
  const f = await fixture();
  try {
    const complete = await f.snapshots.buildResearchPackageInput(f.project.id, f.session.id, "complete");
    const records = structuredClone(complete.records) as {
      ideaResearch: { sessions: Array<{ items: Array<{ research: { materials?: string } }> }> };
    };
    records.ideaResearch.sessions[0]!.items[0]!.research.materials = "m".repeat(32001);
    const bytes = Buffer.from(createResearchPackage({
      source: complete.source, records, objects: complete.objects, omissions: complete.omissions,
      readme: complete.readme, exportProfile: complete.exportProfile,
    }).bytes);
    f.engine.enforceImportBounds = true;
    const { session, receipt } = await importInto(f.store, f.snapshots, bytes);
    assert.deepEqual(receipt.importedSessionIds, [session.id], "the package still imports");
    assert.ok(receipt.omissions.some((line) => line.includes("Idea Tree research") && line.includes("32000")),
      "the engine's bound refusal is reported per research");
    assert.deepEqual(f.engine.views(session.id), [], "the over-bound research is not stored");
  } finally {
    f.store.close();
    await rm(f.root, { recursive: true, force: true }).catch(() => undefined);
  }
});

test("a pre-fix package whose runs prove Idea Tree ran declares the missing research", async () => {
  const f = await fixture();
  try {
    const complete = await f.snapshots.buildResearchPackageInput(f.project.id, f.session.id, "complete");
    const records = structuredClone(complete.records) as { ideaResearch?: unknown };
    delete records.ideaResearch;
    const legacy = Buffer.from(createResearchPackage({
      source: complete.source, records, objects: complete.objects, omissions: complete.omissions,
      readme: complete.readme, exportProfile: complete.exportProfile,
    }).bytes);
    const { receipt } = await importInto(f.store, f.snapshots, legacy);
    assert.ok(receipt.omissions.includes(IDEA_RESEARCH_IMPORT_OMISSION),
      "a pre-fix package with an Idea Tree run is not silent about the lost research");
  } finally {
    f.store.close();
    await rm(f.root, { recursive: true, force: true }).catch(() => undefined);
  }
});

test("a failed import cleans up the research it already restored", async () => {
  const f = await fixture();
  try {
    const complete = await f.snapshots.buildResearchPackageInput(f.project.id, f.session.id, "complete");
    const project = await f.store.createProject("idea research rollback");
    const session = await f.store.createSession(project.id, "rollback", {}, {}, { allowUnconfiguredModel: true });
    // The second write is the final "ready" publication; fail it after the engine
    // has already saved the research, so only the cleanup can remove that record.
    const original = f.store.setResearchSnapshots.bind(f.store);
    let writes = 0;
    f.store.setResearchSnapshots = async (...args: Parameters<typeof original>) => {
      writes += 1;
      if (writes === 2) throw new Error("publish failed");
      return await original(...args);
    };
    await assert.rejects(f.snapshots.persistImportedResearchPackage(project.id, session.id, exportedBytes(complete)),
      /publish failed/);
    assert.deepEqual(f.engine.cleanups, [session.id], "the restored research is removed with the failed import");
    assert.deepEqual(f.engine.views(session.id), []);
  } finally {
    f.store.close();
    await rm(f.root, { recursive: true, force: true }).catch(() => undefined);
  }
});

test("a continuation copy keeps the research materials", async () => {
  const f = await fixture();
  try {
    const complete = await f.snapshots.buildResearchPackageInput(f.project.id, f.session.id, "complete");
    const { session } = await importInto(f.store, f.snapshots, exportedBytes(complete));
    const operation = await f.snapshots.startContinuation(session.id, "materials-continuation-1");
    let current = operation;
    for (let attempt = 0; attempt < 200 && !["ready", "failed"].includes(current.state); attempt++) {
      await new Promise((done) => setTimeout(done, 20));
      current = await f.snapshots.getContinuation(session.id, operation.id);
    }
    assert.equal(current.state, "ready", current.error ?? "continuation did not finish");
    const copied = f.engine.views(current.entrySessionId!);
    assert.equal(copied.length, 1, "the writable copy carries the research");
    assert.equal(copied[0]!.research.materials, "Supplied material", "the copy keeps the source materials");
  } finally {
    f.store.close();
    await rm(f.root, { recursive: true, force: true }).catch(() => undefined);
  }
});

test("a Session without research gets no omission line at export or import", async () => {
  const f = await fixture();
  try {
    f.engine.clear(f.session.id);
    const complete = await f.snapshots.buildResearchPackageInput(f.project.id, f.session.id, "complete");
    assert.ok(!(complete.omissions ?? []).includes(IDEA_RESEARCH_EXPORT_OMISSION), "nothing was lost, so nothing is declared");
    const carried = (complete.records as { ideaResearch?: PackageIdeaResearch }).ideaResearch;
    assert.equal(carried?.sessions.length, 1, "a readable engine records that it looked");
    assert.deepEqual(carried?.sessions[0]?.items, [], "the entry is present but empty");
    const { receipt } = await importInto(f.store, f.snapshots, exportedBytes(complete));
    assert.ok(!receipt.omissions.includes(IDEA_RESEARCH_IMPORT_OMISSION),
      "a present-but-empty section must not turn a run marker into a false omission");
  } finally {
    f.store.close();
    await rm(f.root, { recursive: true, force: true }).catch(() => undefined);
  }
});
