import { createTest } from "../../../test/support/tagged/compat.mjs";
const { test } = createTest(import.meta.url, { tags: ["category:st", "swarm:required", "tier:l2", "model:mock", "os:linux", "arch:amd64", "arch:arm64"] });
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { CasStore } from "@sciencediscovery/cas";
import type { ArtifactCandidate, ArtifactReviewRun, EvidenceLocator, ReviewerAuditTask } from "@sciencediscovery/schema";
import { SessionStore } from "./store.js";
import { PaperService } from "./papers.js";
import { apiFixture, ownedHttp } from "./http.fixture.js";
import { ownedPaperPdf, keepPaperPreviews } from "./real-paper.fixture.js";

test("R2-REV-005 actual PDF extraction bounds issued Deep evidence to 4000 characters, three tables and 32 cells", { timeout: 240_000 }, async context => {
  const pdf = await ownedPaperPdf(context, "bounded");
  type Issued = { id: string; evidenceLevel: string; locator: EvidenceLocator["locator"]; excerpt: string };
  const semantic: Array<{ prompt: string; locators: Issued[] }> = [];
  const forged = "locator:unissued-table-4-row-2-A";
  const model = await ownedHttp(async (request, response) => {
    let raw = ""; for await (const chunk of request) raw += chunk;
    const body = JSON.parse(raw) as { stream?: boolean; messages: Array<{ content: unknown }> };
    const prompt = body.messages.map(row => typeof row.content === "string" ? row.content : JSON.stringify(row.content)).join("\n");
    const match = /Issued evidence locators:\s*(\[[^\n]+\])/u.exec(prompt);
    const locators = match ? JSON.parse(match[1]!) as Issued[] : [];
    if (locators.length) semantic.push({ prompt, locators });
    const output = JSON.stringify(locators.length
      ? { citation: { assessment: "SUPPORTED", status: "COMPLETED", findings: [], locatorIds: [forged], rationale: "The model attempts to use the unissued fourth table cell." } }
      : { title: "Owned bounded review", citation: { assessment: "INCONCLUSIVE", status: "INCONCLUSIVE", findings: [], locatorIds: [], rationale: "No issued evidence in this planning stage." } });
    response.setHeader("content-type", body.stream === false ? "application/json" : "text/event-stream");
    if (body.stream === false) response.end(JSON.stringify({ choices: [{ message: { role: "assistant", content: output }, finish_reason: "stop" }] }));
    else response.end(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { role: "assistant", content: output }, finish_reason: null }] })}\n\ndata: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`);
  }); context.after(model.close);
  const api = await apiFixture(context, { paperPythonPath: pdf.python, paperWorkerPath: pdf.worker });
  const profileResponse = await api.json("/api/models", { name: "Owned bounded reviewer", model: "owned-bounds-review", apiProtocol: "openai-chat-completions", apiVariant: "openai", apiToken: "owned-review-only", proxyPolicy: "none", baseUrl: model.url + "/v1" }, "POST"); assert.equal(profileResponse.status, 201);
  const profile = await profileResponse.json() as { id: string };
  const projectResponse = await api.json("/api/projects", { name: "Actual extracted evidence bounds" }, "POST"); assert.equal(projectResponse.status, 201);
  const project = await projectResponse.json() as { id: string; firstSession: { id: string } }; const sid = project.firstSession.id;
  assert.equal((await api.json(`/api/sessions/${sid}`, { modelId: profile.id }, "PATCH")).status, 200);
  assert.equal((await api.json(`/api/sessions/${sid}/reviewer-specialist/settings`, { level: "deep", automaticReviewEnabled: false })).status, 200);
  await api.stop();
  const store = new SessionStore(api.root); await store.load();
  const workspace = store.workspacePath(sid); await writeFile(resolve(workspace, "owned-source.pdf"), pdf.bytes);
  // The owned download receipt supplies bibliographic identity. The real
  // production import path launches the unchanged Python worker and records
  // every extracted file's actual CAS/provenance; no manifest is fabricated.
  const candidate: ArtifactCandidate = { attribution: "Owned protocol fixture", format: "pdf", id: randomUUID(), kind: "paper", license: "Owned test document", logicalName: "Owned four-table paper.pdf", mimeType: "application/pdf", sourceId: "pubmed", sourceRecordId: "pmid:12345678", sourceUrl: "https://pubmed.ncbi.nlm.nih.gov/12345678/" };
  const paper = await new PaperService(store, pdf.python, pdf.worker).importArtifact({ candidate, path: "owned-source.pdf", sessionId: sid });
  assert.match(paper.extraction.parser, /^pdfplumber-/); assert.equal(paper.extraction.tables.length, 4); assert.ok(paper.extraction.textCharacters > 4000); assert.equal(paper.extraction.pageCount, 5);
  const analysis = dirname(paper.manifestPath); const fulltext = await readFile(resolve(workspace, analysis, paper.extraction.textPath), "utf8"); assert.ok(fulltext.length > 4000); assert.ok(fulltext.indexOf("OWNED_BODY_BEYOND_4000") > 4000);
  let cells = 0;
  for (const table of paper.extraction.tables.slice(0, 3)) { const csv = await readFile(resolve(workspace, analysis, table.csvPath), "utf8"); cells += csv.trim().split(/\r?\n/).slice(1).flatMap(row => row.split(",")).filter(Boolean).length; }
  assert.equal(cells, 36); await keepPaperPreviews(workspace, paper, "bounded");
  const report = "# Owned measured finding\nTable 4 reports a measured activity of 99% [1].\n\n[1] Owned four-table paper. PMID: 12345678\n";
  await writeFile(resolve(workspace, "report.md"), report);
  await store.createArtifactVersion({ sessionId: sid, logicalName: "report.md", sourcePath: "report.md", mediaType: "text/markdown", kind: "markdown", origin: "llm_declared", content: await new CasStore(api.root).put(report) });
  store.close(); await api.start();
  const response = await api.json(`/api/sessions/${sid}/reviewer-specialist/review`, { messageId: randomUUID() }, "POST"); assert.equal(response.status, 202, await response.clone().text()); const task = (await response.json() as { task: ReviewerAuditTask }).task;
  const deadline = Date.now() + 40_000; let terminal: ReviewerAuditTask | undefined;
  while (Date.now() < deadline) { const tasks = await (await api.request(`/api/sessions/${sid}/reviewer-audit-tasks`)).json() as ReviewerAuditTask[]; const current = tasks.find(row => row.id === task.id); if (current && !["queued", "running"].includes(current.status)) { terminal = current; break; } await new Promise(done => setTimeout(done, 30)); }
  assert.equal(terminal?.status, "completed", JSON.stringify(terminal)); assert.ok(semantic.length > 0, "formal Deep reached actual model HTTP with issued extraction locators");
  const reviews = await (await api.request(`/api/sessions/${sid}/artifact-reviews`)).json() as ArtifactReviewRun[]; assert.equal(reviews.length, 1);
  const record = reviews[0]!.sourceAssessments![0]!; assert.equal(record.claim.requiredEvidenceLevel, "E3");
  const body = record.snapshots.find(item => item.sourceType === "paper_fulltext")!; assert.ok(body); assert.equal(body.snapshot.hash, createHash("sha256").update(fulltext.slice(0, 4000)).digest("hex")); assert.equal(body.snapshot.size, 4000);
  const tableSnapshots = new Set(record.snapshots.filter(item => item.evidenceLevel === "E3").map(item => item.id)); const issuedCells = record.locators.filter(item => tableSnapshots.has(item.snapshotId));
  assert.equal(issuedCells.length, 32); assert.deepEqual([...new Set(issuedCells.map(item => item.locator.table))].sort(), ["table-1", "table-2", "table-3"]); assert.ok(!issuedCells.some(item => item.locator.table === "table-3" && item.locator.row === "4"));
  for (const call of semantic) { assert.equal(call.locators.filter(item => item.evidenceLevel === "E3").length, 32); assert.ok(!call.locators.some(item => item.id === forged)); assert.doesNotMatch(JSON.stringify(call.locators), /T4R|T3R4|OWNED_BODY_BEYOND_4000/); assert.deepEqual(call.locators.map(item => item.id), record.locators.map(item => item.id)); }
  assert.equal(record.assessment.assessment, "INCONCLUSIVE"); assert.deepEqual(record.assessment.locatorIds, []); assert.match(record.assessment.rationale, /issued.*locator/i); assert.ok(!reviews[0]!.sourceAssessments!.some(item => item.assessment.assessment === "SUPPORTED"));
  await api.stop(); await api.start(); assert.deepEqual(await (await api.request(`/api/sessions/${sid}/artifact-reviews`)).json(), reviews);
});
