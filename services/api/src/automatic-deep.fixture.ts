import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir, stat, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { CasStore } from "@sciencediscovery/cas";
import type { ReviewerAuditTask, ScientificArtifact, ScientificArtifactVersion, SessionRun } from "@sciencediscovery/schema";
import { SessionStore } from "./store.js";
import { deepReviewFixture } from "./deep-review.fixture.js";
import { waitFor } from "./native-artifact.fixture.js";

export async function automaticDeepFixture(context: { after(fn: () => Promise<unknown>): void }, secondLevel: "quick" | "deep" = "deep", options: Pick<Parameters<typeof deepReviewFixture>[1] & {}, "createApi"> = {}) {
  const f = await deepReviewFixture(context, options);
  await f.api.stop(); const store = new SessionStore(f.api.root); await store.load();
  let otherId: string;
  try {
    await store.updateSessionReviewerSpecialistSettings(f.session.id, { automaticReviewEnabled: true, level: "deep" });
    const other = await store.createSession(f.project.id, "owned second automatic review", {}, {}, { allowUnconfiguredModel: true }); otherId = other.id;
    await store.updateSessionReviewerSpecialistSettings(other.id, { automaticReviewEnabled: true, level: secondLevel });
    const paperId = randomUUID(), textPath = `papers/${paperId}/analysis/fulltext.md`, path = resolve(store.workspacePath(other.id), textPath);
    await mkdir(dirname(path), { recursive: true }); await writeFile(path, await new CasStore(f.api.root, "data").read(f.source.hash));
    await store.recordWorkspaceFileRevision(other.id, { path: textPath, contentHash: f.source.hash, size: f.source.size, mode: "write", modifiedAt: (await stat(path)).mtime.toISOString(), origin: "tool", originMeta: { paperId } });
    await store.appendPaperAcquisition({ ...f.acquisition, id: paperId, sessionId: other.id, manifestPath: `papers/${paperId}/analysis/manifest.json`, pdfPath: `papers/${paperId}/source.pdf` });
  } finally { store.close(); }
  await f.api.start();
  const tasks = async (sessionId: string) => await (await f.api.request(`/api/sessions/${sessionId}/reviewer-audit-tasks`)).json() as ReviewerAuditTask[];
  const readRun = async (sessionId: string, id: string) => await (await f.api.request(`/api/sessions/${sessionId}/runs/${id}`)).json() as SessionRun;
  const publish = async (sessionId: string, name: string, holdFinal = false) => {
    const sourceName = `input-${randomUUID()}.md`;
    const report = `# ${name}\nThe study assessed feasibility of prospective enrollment in the ${name} analysis.\n\nOwned study. PMID: 12345678\n`;
    const form = new FormData(); form.append("files", new Blob([report], { type: "text/markdown" }), sourceName);
    const upload = await f.api.request(`/api/sessions/${sessionId}/workspace/upload?conflict=rename`, { method: "POST", body: form }); assert.equal(upload.status, 201, await upload.clone().text()); const path = (await upload.json() as { uploaded: Array<{ path: string }> }).uploaded[0]!.path;
    const prompt = `Publish the owned ${name} report.`;
    f.modelControl.leadTools.push({ prompt, name: "declare_artifact", arguments: { path, name, force_new_version: true } });
    f.modelControl.holdLeadAfterTools = holdFinal;
    const started = await f.api.json(`/api/sessions/${sessionId}/runs`, { content: prompt }, "POST"); assert.equal(started.status, 201); const run = await started.json() as SessionRun;
    const artifacts = await waitFor(async () => await (await f.api.request(`/api/sessions/${sessionId}/artifacts`)).json() as ScientificArtifact[], rows => rows.some(row => row.logicalName === name));
    const artifact = artifacts.find(row => row.logicalName === name)!;
    const versions = await waitFor(async () => await (await f.api.request(`/api/sessions/${sessionId}/artifacts/${artifact.id}/versions`)).json() as ScientificArtifactVersion[], rows => rows.some(row => row.turnId === run.id));
    const version = versions.find(row => row.turnId === run.id)!;
    if (!holdFinal) assert.equal((await waitFor(() => readRun(sessionId, run.id), row => !["queued", "running"].includes(row.status))).status, "completed");
    const task = (await waitFor(() => tasks(sessionId), rows => rows.some(row => row.sourceRunId === run.id))).find(row => row.sourceRunId === run.id)!;
    return { run, artifact, version, task };
  };
  assert.ok(otherId, "Expected the fixture to create a sibling session");
  return { ...f, otherId, allTasks: tasks, readRun, publish, semanticCalls: () => f.modelCalls.filter(row => row.locatorIds.length > 0) };
}
