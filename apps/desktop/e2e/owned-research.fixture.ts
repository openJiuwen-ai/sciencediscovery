import { createServer, type ServerResponse } from "node:http";
import { randomUUID } from "node:crypto";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { test as base, expect } from "./system-fixture.js";

type OwnedResearch = {
  origin: string; views: Map<string, any>; commands: any[]; streams: Map<string, Set<ServerResponse>>; connections: number; closed: number;
  refusal: boolean; failReads: number; holdOperation?: string; held: number; release: () => void;
  seed: (sessionId: string, projectId: string, modelId: string, status?: string) => Promise<any>;
  update: (id: string, status?: string, insight?: string) => Promise<any>;
  emit: (id: string) => void; disconnect: (id: string) => void;
};

/** Owned downstream protocol service with durable research snapshots. It does
 * not claim scientific inference; real Desktop -> API validation/token/control
 * and SSE forwarding run unchanged against this external HTTP boundary. */
export const test = base.extend<{}, { researchService: OwnedResearch }>({
  researchService: [async ({}, use) => {
    const directory = await mkdtemp(resolve(tmpdir(), "round2-research-protocol-"));
    const views = new Map<string, any>(), owners = new Map<string, string>(), waiters = new Set<() => void>();
    const streams = new Map<string, Set<ServerResponse>>();
    const persist = async (view: any) => { await writeFile(resolve(directory, view.research.id + ".json"), JSON.stringify(view)); return view; };
    const fixture: OwnedResearch = {
      origin: "", views, commands: [], streams, connections: 0, closed: 0, refusal: false, failReads: 0, held: 0,
      release() { fixture.holdOperation = undefined; for (const done of waiters) done(); waiters.clear(); },
      async seed(sessionId, projectId, modelId, status = "running") {
        const id = "research-" + randomUUID(), now = new Date().toISOString();
        const node = { kind: "candidate", id: "ROOT", parentId: null, childrenIds: [], hypothesis: "Owned initial hypothesis", insight: "Owned initial insight", stages: { design: { text: "Owned design", score: 0.4 } }, score: 0.4, status: "done", searchStatus: "open", activeExecutionId: null, artifactRefs: [], attemptCount: 1, completedResultHandle: null, createdAt: now, depth: 0, lastExecutionId: null, priority: 1, pruneReason: null, updatedAt: now };
        const view = { research: { id, objective: "Owned research " + sessionId.slice(0, 6), status, phase: "ideate", round: 1, batch: [], batchCompleted: 0, tokens: 40, usageKnown: true, reason: null, modelId, currentNodeId: null, settings: { maxDepth: 3, maxNodes: 10, maxTokens: 10000 } }, graph: { treeId: id, objective: "Owned protocol research", nodes: [node], edges: [], revision: 1, updatedAt: now } };
        owners.set(id, sessionId); views.set(id, view); await persist(view); return structuredClone(view);
      },
      async update(id, status, insight) { const view = views.get(id); if (status) view.research.status = status; if (insight) { view.graph.nodes[0].insight = insight; view.graph.nodes[0].hypothesis = "Owned updated hypothesis"; view.graph.nodes[0].stages.aggregate = { text: "Owned updated assessment", score: 0.8 }; view.graph.nodes[0].score = 0.8; } view.graph.revision++; view.graph.updatedAt = new Date().toISOString(); await persist(view); return structuredClone(view); },
      emit(id) { const view = views.get(id); for (const stream of streams.get(id) ?? []) stream.write(`data: ${JSON.stringify({ ...view, graph: { ...view.graph, full: true, removed: [] } })}\n\n`); },
      disconnect(id) { for (const stream of streams.get(id) ?? []) stream.destroy(); },
    };
    const server = createServer(async (request, response) => {
      const json = (status: number, body: any) => response.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
      if (request.url === "/health") return json(200, { status: "healthy" });
      if (request.url?.startsWith("/runs/") && request.url.endsWith("/stop")) return json(200, {});
      let raw = ""; for await (const chunk of request) raw += chunk; const input = raw ? JSON.parse(raw) : {}; fixture.commands.push(input);
      if (request.url === "/idea-tree/research/events") {
        const view = views.get(input.researchId); if (!view || owners.get(input.researchId) !== input.sessionId) return json(404, { detail: "Unknown owned research" });
        response.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" }); response.flushHeaders();
        const set = streams.get(input.researchId) ?? new Set(); streams.set(input.researchId, set); set.add(response); fixture.connections++; fixture.emit(input.researchId);
        response.on("close", () => { set.delete(response); fixture.closed++; }); return;
      }
      if (request.url !== "/idea-tree/research/command") return json(404, {});
      if (input.operation === "list") return json(200, { items: [...views.values()].filter(view => owners.get(view.research.id) === input.sessionId).map(view => ({ research: view.research })) });
      if (input.operation === "delete") return json(200, {});
      const view = views.get(input.researchId); if (!view || owners.get(input.researchId) !== input.sessionId) return json(404, { detail: "Unknown owned research" });
      if (input.operation === "get") { if (fixture.failReads > 0) { fixture.failReads--; return json(502, { detail: "Owned read unavailable" }); } return json(200, view); }
      if (fixture.holdOperation === input.operation) { fixture.held++; await new Promise<void>(done => waiters.add(done)); }
      if (fixture.refusal) { fixture.refusal = false; await fixture.update(input.researchId, "interrupted"); fixture.failReads = 1; return json(409, { detail: "Owned control conflict remains visible" }); }
      const status = ({ pause: "paused", continue: "running", end: "ended" } as Record<string, string>)[input.operation];
      if (status) { await fixture.update(input.researchId, status); return json(200, view); }
      return json(400, { detail: "Unsupported owned operation" });
    });
    await new Promise<void>(done => server.listen(0, "127.0.0.1", done)); fixture.origin = `http://127.0.0.1:${(server.address() as any).port}`;
    try { await use(fixture); } finally { fixture.release(); server.closeAllConnections(); await new Promise<void>(done => server.close(() => done())); await rm(directory, { recursive: true, force: true }); }
  }, { scope: "worker" }],
  productEnvironment: [async ({ researchService }, use) => { await use({ SCIENCE_AGENT_EVOLVE_URL: researchService.origin }); }, { scope: "worker" }],
});
export { expect };
