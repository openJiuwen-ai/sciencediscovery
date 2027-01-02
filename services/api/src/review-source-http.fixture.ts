import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import type { ServerResponse } from "node:http";
import type { McpToolResult, ModelProfile } from "@sciencediscovery/schema";
import { apiFixture, discoverOwnedModelTool, ownedHttp } from "./http.fixture.js";
import { McpNodeClient } from "./mcp/node-client.js";
import { loadExtensionsConfig } from "./mcp/extensions-config.js";

export async function reviewSourceHttpFixture(context: { after(fn: () => Promise<unknown>): void }, options: { createApi?: typeof apiFixture } = {}) {
  const root = await mkdtemp(resolve(tmpdir(), "round2-review-source-"));
  context.after(() => rm(root, { recursive: true, force: true }));
  const tools = ["pubmed", "europe-pmc"].flatMap(source => ["search", "prepare_paper_download"].map(tool => ({ name: `${source}_${tool}`, description: "Owned literature protocol fixture", inputSchema: { type: "object", properties: { query: { type: "string" }, limit: { type: "integer" }, identifier: { type: "string" } } } })));
  const mcpWire: Array<{ source: string; authorization?: string; name: string; arguments: Record<string, unknown> }> = [];
  const mcpEndpoints: Record<string, string> = {};
  for (const source of ["pubmed", "europe-pmc"]) {
    const endpoint = await ownedHttp(async (request, response) => {
      let raw = ""; for await (const chunk of request) raw += chunk;
      const rpc = JSON.parse(raw) as { id: number; params: { name: string; arguments: Record<string, unknown> } };
      mcpWire.push({ source, authorization: request.headers.authorization, ...rpc.params });
      const url = source === "pubmed" ? "https://pubmed.ncbi.nlm.nih.gov/12345678/" : "https://europepmc.org/article/MED/12345678";
      const citation = { identifier: "12345678", identifierType: "pmid", label: "Owned prospective enrollment", markdown: `[PMID:12345678](${url})`, role: "primary-literature" as const, source, url };
      const payload: McpToolResult = {
        attribution: "Owned local protocol fixture", license: "owned fixture", sourceId: source, toolId: "search", retrievedAt: new Date().toISOString(), untrusted: true, warnings: [],
        records: [{ source, identifier: "12345678", identifierType: "pmid", title: "Owned prospective enrollment", abstract: "The study enrolled patients prospectively and assessed feasibility. The observations support feasibility of prospective enrollment.", authors: ["Owned Author"], year: "2026", url, contentScope: "abstract", fullTextRetrieved: false, crossReferences: [], structuredData: {}, citations: [citation], primaryCitation: citation, warnings: [], peerReviewStatus: "peer-reviewed" }],
      };
      response.writeHead(200, { "content-type": "application/json" }); response.end(JSON.stringify({ jsonrpc: "2.0", id: rpc.id, result: { content: [{ type: "text", text: JSON.stringify(payload) }], structuredContent: payload, isError: false } }));
    });
    context.after(endpoint.close); mcpEndpoints[source] = endpoint.url;
  }
  const mcp = await ownedHttp(async (request, response) => {
    if (request.method !== "POST") { response.writeHead(405); response.end(); return; }
    let raw = ""; for await (const chunk of request) raw += chunk;
    const rpc = JSON.parse(raw) as { id?: number; method: string; params?: { protocolVersion?: string; name?: string } };
    if (rpc.id === undefined) { response.writeHead(202); response.end(); return; }
    if (rpc.method === "tools/call") {
      const source = rpc.params?.name?.startsWith("pubmed_") ? "pubmed" : "europe-pmc";
      // Forward the original JSON-RPC bytes. Each owned upstream implements
      // the remote protocol; production McpNodeClient/broker/normalizer run.
      const result = await fetch(mcpEndpoints[source]!, { method: "POST", headers: { "content-type": "application/json", authorization: request.headers.authorization ?? "" }, body: raw });
      response.writeHead(result.status, { "content-type": "application/json" }); response.end(await result.text()); return;
    }
    const result = rpc.method === "initialize" ? { protocolVersion: rpc.params?.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "owned-biomed-proxy", version: "1" } }
      : rpc.method === "tools/list" ? { tools } : {};
    response.writeHead(200, { "content-type": "application/json" }); response.end(JSON.stringify({ jsonrpc: "2.0", id: rpc.id, result }));
  }); context.after(mcp.close);
  const configPath = resolve(root, "extensions.json");
  await writeFile(configPath, JSON.stringify({ mcpServers: { biomed: { type: "http", url: mcp.url + "/mcp", enabled: true, headers: { authorization: "Bearer owned-mcp-current" } } } }));
  const client = new McpNodeClient(() => loadExtensionsConfig(configPath));
  context.after(() => client.close());
  const planned: Array<{ name: string; arguments: Record<string, unknown> }> = [];
  const discoveryAttempts = new WeakSet<object>();
  const modelWire: Array<{ identity: "A" | "B"; semantic: boolean; authorization?: string; body: Record<string, unknown>; locatorIds: string[] }> = [];
  const leadHeld: Array<{ response: ServerResponse; finish(): void }> = [];
  const control = { holdLeadAfterTools: true };
  const modelUrls: Record<string, string> = {};
  for (const identity of ["A", "B"] as const) {
    const endpoint = await ownedHttp(async (request, response) => {
      let raw = ""; for await (const chunk of request) raw += chunk;
      const body = JSON.parse(raw) as Record<string, unknown>;
      const prompt = ((body.messages ?? []) as Array<{ content: unknown }>).map(row => typeof row.content === "string" ? row.content : JSON.stringify(row.content)).join("\n");
      const locators = /Issued evidence locators:\s*(\[[^\n]+\])/u.exec(prompt);
      const locatorIds = locators ? (JSON.parse(locators[1]!) as Array<{ id: string }>).map(row => row.id) : [];
      const semantic = prompt.includes("mandatory built-in") || locatorIds.length > 0;
      modelWire.push({ identity, semantic, authorization: request.headers.authorization, body, locatorIds });
      const output = semantic ? JSON.stringify({ citation: { assessment: locatorIds.length ? "SUPPORTED" : "INCONCLUSIVE", status: locatorIds.length ? "COMPLETED" : "INCONCLUSIVE", findings: [], locatorIds: locatorIds.slice(0, 1), rationale: "The owned abstract supports only the supplied feasibility observation." } }) : "The owned report is ready.";
      const queued = !semantic && body.stream !== false ? planned[0] : undefined;
      const discovery = queued ? discoverOwnedModelTool(body, queued, discoveryAttempts) : undefined;
      const tool = discovery ?? (queued ? planned.shift() : undefined);
      const delta = tool ? { role: "assistant", tool_calls: [{ index: 0, id: randomUUID(), type: "function", function: { name: tool.name, arguments: JSON.stringify(tool.arguments) } }] } : { role: "assistant", content: output };
      const finish = () => {
        if (response.destroyed || response.writableEnded) return;
        response.setHeader("content-type", body.stream === false ? "application/json" : "text/event-stream");
        if (body.stream === false) response.end(JSON.stringify({ choices: [{ message: { role: "assistant", content: "Owned source identity report" }, finish_reason: "stop" }] }));
        else response.end(`data: ${JSON.stringify({ choices: [{ index: 0, delta, finish_reason: null }] })}\n\ndata: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: tool ? "tool_calls" : "stop" }] })}\n\ndata: [DONE]\n\n`);
      };
      if (!semantic && !tool && body.stream !== false && control.holdLeadAfterTools) leadHeld.push({ response, finish }); else finish();
    });
    context.after(endpoint.close); modelUrls[identity] = endpoint.url;
  }
  const api = await (options.createApi ?? apiFixture)(context, {}, { mcpTransport: client });
  const profiles: Record<string, ModelProfile> = {};
  for (const identity of ["A", "B"]) {
    const response = await api.json("/api/models", { name: `Owned source ${identity}`, model: `owned-source-${identity}`, apiProtocol: "openai-chat-completions", apiVariant: "openai", apiToken: `owned-model-${identity}-initial`, proxyPolicy: "none", baseUrl: modelUrls[identity] + "/v1" }, "POST");
    assert.equal(response.status, 201); profiles[identity] = await response.json() as ModelProfile;
  }
  const response = await api.json("/api/projects", { name: "Frozen review HTTP identity" }, "POST"); assert.equal(response.status, 201);
  const project = await response.json() as { id: string; firstSession: { id: string } };
  return { api, project, sessionId: project.firstSession.id, profiles, planned, modelWire, mcpWire, leadHeld, releaseLead() { control.holdLeadAfterTools = false; leadHeld.splice(0).forEach(row => row.finish()); } };
}
