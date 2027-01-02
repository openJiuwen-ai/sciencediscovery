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

// Per-identity local research fixture. It speaks the real Streamable HTTP MCP
// protocol and exposes explicit API/sidecar/provider probe routes. No network
// or model calls leave this process.
import { createServer } from "node:http";
import { createRequire } from "node:module";

const require = createRequire(new URL("../services/api/package.json", import.meta.url));
const { Server } = require("@modelcontextprotocol/sdk/server/index.js");
const { StreamableHTTPServerTransport } = require("@modelcontextprotocol/sdk/server/streamableHttp.js");
const { CallToolRequestSchema, ListToolsRequestSchema } = require("@modelcontextprotocol/sdk/types.js");

function makeServer() {
  const server = new Server({ name: "research-mcp-st-fixture", version: "1.0.0" }, { capabilities: { tools: {} } });
  server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: [{
    name: "search",
    description: "Return one deterministic research record for the requested identity.",
    inputSchema: {
      type: "object", additionalProperties: false,
      properties: { identity: { type: "string", minLength: 1 }, marker: { type: "string", minLength: 1 } },
      required: ["identity", "marker"],
    },
  }] }));
  server.setRequestHandler(CallToolRequestSchema, async ({ params }) => {
    if (params.name !== "search") return { isError: true, content: [{ type: "text", text: "Unknown research tool" }] };
    const identity = String(params.arguments?.identity ?? "");
    const marker = String(params.arguments?.marker ?? "");
    const page = {
      page_id: `records/${marker}.md`,
      title: identity,
      summary: `research-fixture:${identity}:${marker}`,
      source_refs: [`fixture:${identity}`],
    };
    const payload = { sources: [page] };
    return { content: [{ type: "text", text: JSON.stringify(payload) }], structuredContent: payload };
  });
  return server;
}

const http = createServer(async (request, response) => {
  try {
    const url = new URL(request.url ?? "/", "http://127.0.0.1");
    if (request.method === "GET" && url.pathname.startsWith("/api/probe/")) {
      const identity = decodeURIComponent(url.pathname.slice("/api/probe/".length));
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ channel: "api", identity, marker: `api-${identity}` }));
      return;
    }
    if (request.method === "GET" && url.pathname.startsWith("/sidecar/probe/")) {
      const identity = decodeURIComponent(url.pathname.slice("/sidecar/probe/".length));
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ channel: "sidecar", identity, marker: `sidecar-${identity}` }));
      return;
    }
    if (request.method === "GET" && url.pathname.startsWith("/provider/probe/")) {
      const identity = decodeURIComponent(url.pathname.slice("/provider/probe/".length));
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ channel: "provider", identity, marker: `provider-${identity}` }));
      return;
    }
    if (url.pathname !== "/mcp") { response.writeHead(404).end(); return; }
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
    const server = makeServer();
    response.on("close", () => { void transport.close(); void server.close(); });
    await server.connect(transport);
    await transport.handleRequest(request, response);
  } catch {
    if (!response.headersSent) response.writeHead(500);
    response.end();
  }
});

http.listen(Number(process.argv[2] ?? 0), "127.0.0.1", () => {
  console.error(JSON.stringify({ port: http.address().port }));
});
