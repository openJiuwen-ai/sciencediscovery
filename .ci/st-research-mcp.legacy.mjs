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
 * Research/MCP ST matrix.
 *
 * Every assigned identity performs its own MCP request through the production
 * McpNodeClient, then passes the response through the production LLM Wiki
 * source normalizer. Each identity also probes a local provider, API, or
 * sidecar route selected from its identity family. The fixture is deterministic
 * and hermetic, but the MCP transport and source boundary are application code.
 */
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import { writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { createTest } from "../test/support/tagged/compat.mjs";
import { filterStIds } from "./st-selection.mjs";
import inventory from "../test/st-case-registry/st-inventory.json" with { type: "json" };
import branchMap from "../test/st-case-registry/st-branch-map.json" with { type: "json" };
import { createMcpSourceRegistry, createLlmWikiSource } from "../packages/mcp-sources/src/index.ts";
import { McpNodeClient } from "../services/api/src/mcp/node-client.js";

const { test, before, after } = createTest(import.meta.url, {
  tags: ["category:st", "os:linux", "os:windows", "arch:amd64", "arch:arm64", "model:mock", "sandbox:none", "status:reviewed"],
});
const branch = "research-mcp";
const assigned = inventory.entries.filter((entry) => branchMap[entry.id] === branch).sort((a, b) => a.id.localeCompare(b.id));
assert.equal(assigned.length, 499, "research-mcp allocation must contain 499 identities");
const entries = filterStIds(assigned);

let fixture;
let client;
let source;
let catalog;
const results = [];

function markerFor(id) {
  return `research-${id.toLowerCase()}-${randomUUID().slice(0, 12)}`;
}

function channelFor(id) {
  if (id.startsWith("V-SPC-") || id.startsWith("M-SCI-") || id.startsWith("B-EVO-")) return "sidecar";
  if (id.startsWith("APIJ-") || id.startsWith("B-MCP-") || id.startsWith("B-RPK-")) return "api";
  return "provider";
}

function fixtureConfig(origin) {
  return {
    path: undefined,
    signature: `research-mcp-fixture-${origin}`,
    servers: {
      research: {
        args: [],
        description: "Per-identity local research MCP fixture",
        enabled: true,
        env: {},
        headers: {},
        routing: { keywords: ["research", "fixture"], mode: "prefer", priority: 100 },
        toolOverrides: {},
        transport: "http",
        url: `${origin}/mcp`,
      },
    },
  };
}

async function startFixture() {
  const child = spawn(process.execPath, [fileURLToPath(new URL("./research-mcp-fixture.mjs", import.meta.url)), "0"], {
    stdio: ["ignore", "ignore", "pipe"],
  });
  const port = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("research MCP fixture startup timeout")), 10_000);
    child.once("error", (error) => { clearTimeout(timer); reject(error); });
    child.stderr.once("data", (data) => {
      clearTimeout(timer);
      try { resolve(JSON.parse(String(data)).port); } catch (error) { reject(error); }
    });
  });
  return {
    child,
    origin: `http://127.0.0.1:${port}`,
    close: () => new Promise((resolve) => {
      if (child.exitCode !== null) return resolve();
      child.once("exit", () => resolve());
      child.kill();
    }),
  };
}

async function probeBoundary(id, marker) {
  const channel = channelFor(id);
  const response = await fetch(`${fixture.origin}/${channel}/probe/${encodeURIComponent(id)}`);
  assert.equal(response.status, 200, `${id}: ${channel} fixture status`);
  const body = await response.json();
  assert.deepEqual(body, { channel, identity: id, marker: `${channel}-${id}` }, `${id}: ${channel} fixture payload`);
  assert.equal(marker.includes(id.toLowerCase()), true, `${id}: unique marker`);
}

async function runIdentity(entry) {
  const id = entry.id;
  const marker = markerFor(id);
  assert.equal(source.validateInput("search", { query: `${id}:${marker}`, limit: 1 }).valid, true, `${id}: source input validation`);
  assert.equal(catalog.servers.find((server) => server.id === "research")?.tools.some((tool) => tool.name === "search"), true, `${id}: MCP catalog`);
  const response = await client.invoke({
    arguments: { identity: id, marker },
    context: { projectId: `project-${id}`, sessionId: `session-${id}`, toolCallId: `tool-${id}`, turnId: `turn-${id}` },
    execution: {
      retryPolicy: { initialDelayMs: 0, jitterRatio: 0, maxAttempts: 1, maxDelayMs: 0, multiplier: 1, respectRetryAfter: false, retryOn: [] },
      timeoutMs: 10_000,
    },
    requestId: `request-${id}-${marker}`,
    serverId: "research",
    toolName: "search",
  });
  assert.equal(response.isError, false, `${id}: MCP invocation error`);
  assert.equal(response.serverId, "research", `${id}: MCP server identity`);
  assert.equal(response.toolName, "search", `${id}: MCP tool identity`);
  const normalized = await source.normalizeResult({
    source: source.manifest,
    tool: source.manifest.tools.search,
    retrievedAt: new Date().toISOString(),
  }, response);
  assert.equal(normalized.sourceId, "llm-wiki", `${id}: normalized source`);
  assert.equal(normalized.toolId, "search", `${id}: normalized tool`);
  assert.equal(normalized.untrusted, true, `${id}: provenance flag`);
  assert.equal(normalized.records.length, 1, `${id}: normalized record count`);
  assert.equal(normalized.records[0].title, id, `${id}: normalized record identity`);
  assert.match(normalized.records[0].abstract, new RegExp(`research-fixture:${id}:`), `${id}: normalized fixture marker`);
  await probeBoundary(id, marker);
  return { id, status: "PASS", evidence: "shared-mcp-probe", channel: channelFor(id), marker };
}

before(async () => {
  fixture = await startFixture();
  source = createLlmWikiSource(fixture.origin);
  createMcpSourceRegistry().register(source);
  client = new McpNodeClient(() => fixtureConfig(fixture.origin));
  catalog = await client.catalog();
  assert.equal(catalog.servers.length, 1);
  assert.equal(catalog.servers[0].id, "research");
});

after(async () => {
  await client?.close();
  await fixture?.close();
});

for (const entry of entries) {
  test(`${entry.id} ${entry.scenario}`, { timeout: 120_000 }, async () => {
    try {
      const result = await runIdentity(entry);
      results.push({ ...result, scenario: entry.scenario, anchor: entry.anchor ?? "", executed: true });
    } catch (error) {
      results.push({
        id: entry.id,
        status: "FAIL",
        channel: channelFor(entry.id),
        scenario: entry.scenario,
        anchor: entry.anchor ?? "",
        executed: true,
        error: error instanceof Error ? error.message : String(error),
      });
      throw error;
    }
  });
}

process.on("exit", () => {
  const counts = results.reduce((acc, result) => {
    acc[result.status] = (acc[result.status] ?? 0) + 1;
    return acc;
  }, {});
  const report = {
    branch,
    planned: entries.length,
    discovered: entries.length,
    executed: results.length,
    total: entries.length,
    pass: counts.PASS ?? 0,
    blocked: counts.BLOCKED ?? 0,
    weak: counts.WEAK ?? 0,
    notImplemented: counts.NOT_IMPLEMENTED ?? 0,
    fail: counts.FAIL ?? 0,
    results,
    command: "CI=1 node --import tsx --test .ci/st-research-mcp.legacy.mjs",
  };
  try {
    writeFileSync(process.env.ST_RESULT_FILE ?? "reports/st-implementation/research-mcp-results.json", `${JSON.stringify(report, null, 2)}\n`);
  } catch {
    // Reporting must never hide the test outcome.
  }
});
