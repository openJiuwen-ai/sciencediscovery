import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve } from "node:path";

import { CasStore } from "@sciencediscovery/cas";
import { recallCases, saveResearchCase } from "./research-cases.js";
import { SessionStore } from "./store.js";

const root = await mkdtemp(resolve(tmpdir(), "case-dbg3-"));
const store = new SessionStore(root); store.setAvailableSkillIds([]); await store.load();
const cas = new CasStore(root);
const project = await store.createProject("p");
const copy = await store.createSession(project.id, "copy", {}, {}, { allowUnconfiguredModel: true });
const ref = await cas.put("value\n1");
const local = await store.createArtifactVersion({ sessionId: copy.id, kind: "dataset", mediaType: "text/csv",
  logicalName: "b.csv", content: ref });
await store.setResearchSnapshots([{ sessionId: copy.id, snapshot: { operationId: "restore-1", packageChecksum: "c",
  role: "research_copy", state: "ready", sessionIds: [copy.id], createdAt: new Date().toISOString() } }]);

// What a restore would have written: sourceSessionId = copy, sourceVersionId = local version.
const record = { format: "sd-research-case-v1", sourceSessionId: copy.id, goal: "清洗", action: "deduplicate",
  outcome: "no change", conditions: "batch A", limitations: "small sample",
  sources: [{ sourceVersionId: local.version.id, version: 1, sha256: ref.hash }] };
const restoredContent = await cas.put(JSON.stringify(record, null, 2));
const restored = await store.createArtifactVersion({ sessionId: copy.id, kind: "json",
  mediaType: "application/json", logicalName: `research-cases/${restoredContent.hash}.json`, content: restoredContent,
  origin: "server_generated", originMeta: { kind: "sd-research-case-v1" }, inputArtifactVersionIds: [local.version.id] });
console.log("restored caseId", restored.version.content.hash.slice(0, 10));

const card = { goal: "清洗", action: "deduplicate", outcome: "no change", conditions: "batch A",
  limitations: "small sample", evidenceVersionIds: [local.version.id] };
const again = await saveResearchCase(store, cas, copy.id, card);
console.log("resubmit caseId", again.version.content.hash.slice(0, 10),
  "identical:", again.version.content.hash === restored.version.content.hash);

const savedText = (await cas.read(again.version.content.hash)).toString("utf8");
console.log("saved record:", savedText.replace(/\s+/g, " ").slice(0, 260));
const hits = await recallCases(store, cas, copy.id, { query: "清洗" });
console.log("hits", hits.total, hits.hits.map((h) => h.caseId.slice(0, 10)));
store.close();
await rm(root, { recursive: true, force: true });
