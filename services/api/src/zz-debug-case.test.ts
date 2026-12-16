import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve } from "node:path";

import { CasStore } from "@sciencediscovery/cas";
import { recallCases, researchScopeId, saveResearchCase } from "./research-cases.js";
import { SessionStore } from "./store.js";

const root = await mkdtemp(resolve(tmpdir(), "case-dbg-"));
const store = new SessionStore(root); store.setAvailableSkillIds([]); await store.load();
const cas = new CasStore(root);
const project = await store.createProject("p");
const source = await store.createSession(project.id, "source", {}, {}, { allowUnconfiguredModel: true });
const version = await store.createArtifactVersion({ sessionId: source.id, kind: "dataset", mediaType: "text/csv",
  logicalName: "a.csv", content: await cas.put("value\n1") });
const card = { goal: "清洗", action: "deduplicate", outcome: "no change", conditions: "batch A",
  limitations: "small sample", evidenceVersionIds: [version.version.id] };
console.log("source save", (await saveResearchCase(store, cas, source.id, card)).version.content.hash.slice(0, 8));

const snapshot = await store.createSession(project.id, "snapshot", {}, {}, { allowUnconfiguredModel: true });
const imported = await store.createArtifactVersion({ sessionId: snapshot.id, kind: "dataset", mediaType: "text/csv",
  logicalName: "b.csv", content: await cas.put("value\n1") });
await store.setResearchSnapshots([{ sessionId: snapshot.id, snapshot: { operationId: "import-1", packageChecksum: "c",
  role: "imported_snapshot", state: "ready", sessionIds: [snapshot.id], createdAt: new Date().toISOString() } }]);
console.log("snapshot scope", researchScopeId(store, snapshot.id));
const got = await recallCases(store, cas, snapshot.id, { query: "" });
console.log("snapshot hits", got.total, "unavailable", got.unavailable);
console.log("snapshot resolve own evidence", (await store.getArtifactVersion(snapshot.id, imported.version.id))?.id?.slice(0, 8));

const copy = await store.createSession(project.id, "copy", {}, {}, { allowUnconfiguredModel: true });
const local = await store.createArtifactVersion({ sessionId: copy.id, kind: "dataset", mediaType: "text/csv",
  logicalName: "c.csv", content: await cas.put("value\n1") });
await store.setResearchSnapshots([{ sessionId: copy.id, snapshot: { operationId: "restore-1", packageChecksum: "c",
  role: "research_copy", state: "ready", sessionIds: [copy.id], createdAt: new Date().toISOString() } }]);
console.log("copy scope", researchScopeId(store, copy.id));
console.log("copy own version", (await store.getArtifactVersion(copy.id, local.version.id))?.id?.slice(0, 8));
const copied = await saveResearchCase(store, cas, copy.id, { ...card, evidenceVersionIds: [local.version.id] });
console.log("copy save", copied.version.content.hash.slice(0, 8));
const found = await recallCases(store, cas, copy.id, { query: "清洗" });
console.log("copy hits", found.total, JSON.stringify(found.hits.map((h) => ({ id: h.caseId.slice(0, 8), ev: h.evidence.map((e) => e.versionId.slice(0, 8)) }))));
store.close();
await rm(root, { recursive: true, force: true });
