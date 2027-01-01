import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir, stat, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import type { ServerResponse } from "node:http";
import { CasStore } from "@sciencediscovery/cas";
import type { PaperAcquisition, ReviewerAuditTask, ArtifactReviewRun } from "@sciencediscovery/schema";
import { SessionStore } from "./store.js";
import { apiFixture, discoverOwnedModelTool, ownedHttp } from "./http.fixture.js";

export async function deepReviewFixture(context: { after(fn: () => Promise<unknown>): void }, options: { graph?: boolean; assessment?: "SUPPORTED" | "INCONCLUSIVE"; forgedLocator?: boolean; completeDeliverables?: boolean; declaredJsonOnly?: boolean; paperIdentifier?: string; mutateLiveText?: string } = {}) {
  const modelControl = { status: 200, holdSemantic: false, holdSemanticVersionId: "", holdLead: false, holdLeadAfterTools: false, abortedSemantic: 0,
    leadTools: [] as Array<{ prompt: string; name: string; arguments: Record<string, unknown> }> };
  const pending: Array<{ semantic: boolean; response: ServerResponse; finish(): void }> = [];
  const leadDiscoveryAttempts = new WeakSet<object>();
  const modelCalls: Array<{ authorization?: string; body: Record<string, unknown>; locatorIds: string[] }> = [];
  const model = await ownedHttp(async (request, response) => {
    let input = ""; for await (const chunk of request) input += chunk;
    const body = JSON.parse(input) as Record<string, unknown>;
    const prompt = ((body.messages ?? []) as Array<{ content?: unknown }>).map(row => typeof row.content === "string" ? row.content : JSON.stringify(row.content)).join("\n");
    const locators = /Issued evidence locators:\s*(\[[^\n]+\])/u.exec(prompt);
    const ids = locators ? (JSON.parse(locators[1]!) as Array<{ id: string }>).map(row => row.id) : [];
    modelCalls.push({ authorization: request.headers.authorization, body, locatorIds: ids });
    if (ids.length && modelControl.status !== 200) {
      response.writeHead(modelControl.status, { "content-type": "application/json" });
      response.end('{"error":{"message":"owned review upstream unavailable"}}'); return;
    }
    const output = ids.length ? JSON.stringify({ citation: { assessment: options.assessment ?? "SUPPORTED", status: "COMPLETED", findings: [], locatorIds: options.forgedLocator ? ["not-an-issued-owned-locator"] : ids.slice(0, 1), rationale: "Owned protocol fixture compares only the supplied evidence." } }) : JSON.stringify({ title: "Owned review", citation: { assessment: "INCONCLUSIVE", status: "INCONCLUSIVE", findings: [], locatorIds: [], rationale: "No issued evidence." } });
    const offered = (body.tools ?? []) as Array<{ function: { name: string } }>;
    const lead = !ids.length && body.stream !== false && offered.length > 0;
    // JiuwenSwarm may ask this provider to name a Session while another
    // Session is publishing. Only the intended Lead turn consumes its tools.
    const toolIndex = lead ? modelControl.leadTools.findIndex(tool => prompt.includes(tool.prompt)) : -1;
    const matchedTool = toolIndex < 0 ? undefined : modelControl.leadTools[toolIndex];
    const discovery = matchedTool ? discoverOwnedModelTool(body, matchedTool, leadDiscoveryAttempts) : undefined;
    const tool = discovery ?? (matchedTool && offered.some(spec => spec.function.name === matchedTool.name)
      ? modelControl.leadTools.splice(toolIndex, 1)[0] : undefined);
    const delta = tool ? { role: "assistant", tool_calls: [{ index: 0, id: randomUUID(), type: "function", function: { name: tool.name, arguments: JSON.stringify(tool.arguments) } }] } : { role: "assistant", content: output };
    const finish = () => {
      if (response.destroyed || response.writableEnded) return;
      response.setHeader("content-type", body.stream === false ? "application/json" : "text/event-stream");
      if (body.stream === false) response.end(JSON.stringify({ id: "owned-review", object: "chat.completion", model: "owned-review-model", choices: [{ index: 0, message: { role: "assistant", content: output }, finish_reason: "stop" }] }));
      else response.end(`data: ${JSON.stringify({ id: "owned-review", object: "chat.completion.chunk", model: "owned-review-model", choices: [{ index: 0, delta, finish_reason: null }] })}\n\ndata: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: tool ? "tool_calls" : "stop" }] })}\n\ndata: [DONE]\n\n`);
    };
    if (body.stream !== false && (ids.length
      ? modelControl.holdSemantic || Boolean(modelControl.holdSemanticVersionId && prompt.includes(modelControl.holdSemanticVersionId))
      : lead && (modelControl.holdLead || (modelControl.holdLeadAfterTools && !tool)))) {
      pending.push({ semantic: ids.length > 0, response, finish });
      response.on("close", () => { if (ids.length && !response.writableEnded) modelControl.abortedSemantic++; });
    } else finish();
  }); context.after(model.close);
  const provenance = new Map<string, { hash: string; version: number }>();
  const graph = await ownedHttp(async (request, response) => {
    let input = ""; for await (const chunk of request) input += chunk;
    response.setHeader("content-type", "application/json");
    if (request.url === "/trace/provenance") {
      const { node_id: nodeId } = JSON.parse(input) as { node_id: string }; const version = provenance.get(nodeId);
      if (version) { response.end(JSON.stringify({ broken: false, truncated: false, start_node: { id: `${nodeId}#v${version.version}`, label: "Artifact", content_hash: version.hash, excerpt: "owned registered report" }, chain: [{ hop: 1, is_terminal: true, via_edge: "produced_for", node: { id: "owned-goal", label: "ResearchGoal", excerpt: "Produce the declared reports" } }] })); return; }
    }
    response.end(request.url === "/health" ? '{"status":"healthy","backend":"local"}' : '{"nodes":[],"edges":[],"total":0,"truncated":false,"reason":"not_mirrored","chain":[]}');
  }); context.after(graph.close);
  const api = await apiFixture(context, { memoryGraph: { url: graph.url, internalToken: "owned-graph-token" } });
  await api.stop();
  const store = new SessionStore(api.root); await store.load();
  const profile = await store.createModel({ name: "owned review HTTP protocol", model: "owned-review-model", apiProtocol: "openai-chat-completions", apiVariant: "openai", apiToken: "owned-review-token", baseUrl: `${model.url}/v1` });
  await store.replaceGlobalSettings({ modelId: profile.id });
  if (options.graph) await store.updateMemoryGraphSettings({ enabled: true, backend: "local" });
  const project = await store.createProject("owned Deep review");
  const session = await store.createSession(project.id, "owned Deep", {}, {}, { allowUnconfiguredModel: true });
  await store.updateSessionReviewerSpecialistSettings(session.id, { level: "deep", automaticReviewEnabled: false });
  const fulltext = "The study enrolled patients prospectively and assessed feasibility. The observations support feasibility of prospective enrollment.";
  const data = new CasStore(api.root, "data"); const source = await data.put(fulltext);
  const paperId = randomUUID(); const fulltextPath = `papers/${paperId}/analysis/fulltext.md`;
  const liveTextPath = resolve(store.workspacePath(session.id), fulltextPath);
  await mkdir(dirname(liveTextPath), { recursive: true }); await writeFile(liveTextPath, fulltext);
  await store.recordWorkspaceFileRevision(session.id, { path: fulltextPath, contentHash: source.hash, size: source.size, mode: "write", modifiedAt: (await stat(liveTextPath)).mtime.toISOString(), origin: "tool", originMeta: { paperId } });
  const acquisition: PaperAcquisition = {
    id: paperId, connectorId: "pubmed", identifier: options.paperIdentifier ?? "pmid:12345678", createdAt: new Date().toISOString(), sessionId: session.id,
    title: "Owned prospective enrollment", license: "owned fixture", status: "succeeded", sourceUrl: "https://pubmed.ncbi.nlm.nih.gov/12345678/",
    manifestPath: `papers/${paperId}/analysis/manifest.json`, manifest: await data.put('{}'), pdf: await data.put('%PDF-owned-fixture'), pdfPath: `papers/${paperId}/source.pdf`,
    extraction: { generatedAt: new Date().toISOString(), inputSha256: source.hash, images: [], limits: {}, pageCount: 1, pages: [], parser: "owned previously extracted source", pdfBytes: 18, schemaVersion: 1, tables: [], textCharacters: fulltext.length, textPath: "fulltext.md", warnings: [] },
  };
  await store.appendPaperAcquisition(acquisition);
  if (options.mutateLiveText) await writeFile(liveTextPath, options.mutateLiveText);
  let parentRunId: string | undefined;
  if (options.completeDeliverables) {
    const run = await store.createSessionRun({ sessionId: session.id, prompt: "Produce the declared reports", settingsSnapshot: store.resolveRuntimeSettings(session.id).effective });
    await store.updateSessionRun(session.id, run.id, { status: "completed", finishedAt: new Date().toISOString() }); parentRunId = run.id;
    const subagent = await store.createSubagent(session.id, run.id, { description: "owned report deliverables", prompt: "Write the declared report files", brief: { goal: "Produce the declared reports", constraints: ["Use only owned fixture evidence"], collaborationRules: ["Return both declared reports to the parent run"], outputRequirements: ["report-a.md", "report-b.md"] } });
    await store.updateSubagent({ ...subagent, status: "completed", finishedAt: new Date().toISOString() });
  }
  const versions = [];
  if (options.declaredJsonOnly) {
    const created = await store.createArtifactVersion({
      sessionId: session.id,
      logicalName: "deliverable.json",
      sourcePath: "deliverable.json",
      mediaType: "application/json",
      kind: "json",
      origin: "llm_declared",
      content: await new CasStore(api.root).put(JSON.stringify({ summary: "ready", rows: [1, 2] })),
    });
    versions.push(created);
    provenance.set(created.artifact.id, { hash: created.version.content.hash, version: created.version.version });
  } else {
    for (const name of ["report-a.md", "report-b.md"]) {
      for (const revision of [1, 2]) versions.push(await store.createArtifactVersion({ sessionId: session.id, logicalName: name, sourcePath: name, ...(parentRunId ? { turnId: parentRunId } : {}), mediaType: "text/markdown", kind: "markdown", origin: "llm_declared", content: await new CasStore(api.root).put(`# ${name}\nThe study assessed feasibility of prospective enrollment [1].\n\n[1] Owned study. PMID: 12345678\n\nRevision ${revision}.\n`) }));
      const latest = versions.at(-1)!; provenance.set(latest.artifact.id, { hash: latest.version.content.hash, version: latest.version.version });
    }
  }
  store.close(); await api.start();
  const tasks = async () => (await (await api.request(`/api/sessions/${session.id}/reviewer-audit-tasks`)).json()) as ReviewerAuditTask[];
  const reviews = async () => (await (await api.request(`/api/sessions/${session.id}/artifact-reviews`)).json()) as ArtifactReviewRun[];
  const review = async (messageId = randomUUID()) => {
    const response = await api.json(`/api/sessions/${session.id}/reviewer-specialist/review`, { messageId }, "POST");
    assert.equal(response.status, 202, await response.clone().text()); const { task } = await response.json() as { task: ReviewerAuditTask };
    return { task, messageId };
  };
  const settle = async (task: ReviewerAuditTask, timeoutMs = 20_000) => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) { const current = (await tasks()).find(row => row.id === task.id); if (current && !["queued", "running"].includes(current.status)) { return current; } await new Promise(done => setTimeout(done, 30)); }
    throw new Error(`Deep review did not settle: ${JSON.stringify(await tasks())}`);
  };
  return { api, project, session, profile, versions, modelCalls, modelControl, pending, release(semantic: boolean) { for (const item of pending.filter(row => row.semantic === semantic)) item.finish(); }, tasks, reviews, review, settle, acquisition, source, modelUrl: model.url };
}
