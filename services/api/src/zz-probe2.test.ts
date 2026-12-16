import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve } from "node:path";

import { CasStore } from "@sciencediscovery/cas";
import { recallCases, saveResearchCase } from "./research-cases.js";
import { SessionStore } from "./store.js";

const root = await mkdtemp(resolve(tmpdir(), "case-dbg2-"));
const store = new SessionStore(root); store.setAvailableSkillIds([]); await store.load();
const cas = new CasStore(root);
const project = await store.createProject("p");
const source = await store.createSession(project.id, "source", {}, {}, { allowUnconfiguredModel: true });
const v1 = await store.createArtifactVersion({ sessionId: source.id, kind: "dataset", mediaType: "text/csv",
  logicalName: "a.csv", content: await cas.put("value\n1") });
const card = { goal: "清洗", action: "deduplicate", outcome: "no change", conditions: "batch A",
  limitations: "small sample", evidenceVersionIds: [v1.version.id] };
const saved = await saveResearchCase(store, cas, source.id, card);
console.log("A source caseId ", saved.version.content.hash.slice(0, 10), "artifact", saved.artifact.name);

const copy = await store.createSession(project.id, "copy", {}, {}, { allowUnconfiguredModel: true });
const localRef = await cas.put("value\n1");
const localArtifact = await store.createArtifactVersion({ sessionId: copy.id, kind: "dataset", mediaType: "text/csv",
  logicalName: "b.csv", content: localRef });
await store.setResearchSnapshots([{ sessionId: copy.id, snapshot: { operationId: "restore-1", packageChecksum: "c",
  role: "research_copy", state: "ready", sessionIds: [copy.id], createdAt: new Date().toISOString() } }]);

// (1) Fresh save inside the copy, from the copy's own version.
const first = await saveResearchCase(store, cas, copy.id, { ...card, evidenceVersionIds: [localArtifact.version.id] });
console.log("B first save   ", first.version.content.hash.slice(0, 10), "artifact", first.artifact.name);

// (2) Exactly the same call again -> retry.
const retry = await saveResearchCase(store, cas, copy.id, { ...card, evidenceVersionIds: [localArtifact.version.id] });
console.log("C retry        ", retry.version.content.hash.slice(0, 10), "same artifact", retry.artifact.name === first.artifact.name);

const hits = await recallCases(store, cas, copy.id, { query: "清洗" });
console.log("copy hits", hits.total, hits.hits.map((h) => h.caseId.slice(0, 10)));
store.close();
await rm(root, { recursive: true, force: true });
