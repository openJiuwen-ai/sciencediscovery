// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0 (the "License");

import { createTest } from "../../../../test/support/tagged/compat.mjs";
const { test } = createTest(import.meta.url, {
  tags: ["category:st", "os:linux", "arch:amd64", "arch:arm64", "model:mock"],
});
import assert from "node:assert/strict";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { reviewerLog } from "@sciencediscovery/provenance";
import { createReviewAgentOptions, type CreateReviewAgentOptionsInput } from "@sciencediscovery/specialist";
import type { RuntimeSkill, WorkspaceAgentOptions } from "@sciencediscovery/workspace";

// The Reviewer writes a local trace on every probe; keep that out of the checkout.
reviewerLog.setLogDir(join(tmpdir(), "sciencediscovery-reviewer-source-probe-st-logs"));

const skills = [
  { content: "CITATION REVIEW SKILL BODY", hash: "citation-v1", id: "citation-reviewer", revision: 3 },
  { content: "COMPUTATION REVIEW SKILL BODY", hash: "computation-v1", id: "computation-reviewer", revision: 4 },
] as unknown as RuntimeSkill[];

const DEFAULT_REFERENCE = "Smith J, Doe A, et al. A precise scientific title. Journal of Results. 2024;12(3):34-56.";

type McpTool = NonNullable<WorkspaceAgentOptions["mcpTools"]>[number];

function reviewAgent(mcpTools: McpTool[]) {
  return createReviewAgentOptions({
    executeSubagent: async () => ({ finalMessages: [] }),
    modelIdentity: "model-1",
    runIdleTimeoutMs: 1_000,
    skills,
    workspace: {
      enabledConnectorIds: ["pubmed", "europe-pmc"],
      mcpTools,
      workspaceRoot: "/workspace",
    } as unknown as WorkspaceAgentOptions,
  });
}

function searchTool(
  sourceId: string,
  search: (query: string, signal: AbortSignal | undefined) => Promise<unknown>,
): McpTool {
  return {
    description: `${sourceId} literature search`,
    displayName: sourceId,
    inputSchema: {},
    name: `${sourceId}_search`,
    routing: { keywords: [], mode: "off", priority: 0 },
    sourceId,
    toolId: "search",
    async execute(_toolCallId, input, signal) {
      const query = typeof (input as { query?: unknown }).query === "string"
        ? (input as { query: string }).query
        : "";
      return await search(query, signal);
    },
  };
}

function citationRequest(key: string): {
  artifactLogicalName: string;
  artifactVersionId: string;
  checkpointId: string;
  citation: { key: string; label: string; reference: string };
  prompt: string;
  sessionId: string;
  stage: "citation";
} {
  return {
    artifactLogicalName: "report.md",
    artifactVersionId: "version-1",
    checkpointId: "checkpoint-1",
    citation: { key, label: "[1]", reference: DEFAULT_REFERENCE },
    prompt: "Return the requested JSON object.",
    sessionId: "session-1",
    stage: "citation",
  };
}

/**
 * A real governed-source endpoint that accepts the connection and never
 * answers. Only the product's own deadline can end the request, so the test
 * fails if the probe silently shortcuts or reuses an aborted signal.
 */
async function hangingSource(context: { after(fn: () => Promise<void>): void }): Promise<string> {
  const server: Server = createServer((request: IncomingMessage, response: ServerResponse) => {
    request.resume();
    // Intentionally never write a response.
    void response;
  });
  await new Promise<void>((done, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => done());
  });
  context.after(async () => {
    server.closeAllConnections();
    await new Promise<void>((done) => server.close(() => done()));
  });
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}/search`;
}

test("a backing source that hangs is abandoned at the probe deadline and the next source answers", { timeout: 30_000 }, async (context) => {
  const url = await hangingSource(context);
  const attempted: string[] = [];
  const options = reviewAgent([
    searchTool("pubmed", async (_query, signal) => {
      attempted.push("pubmed");
      // A real HTTP request to the hanging endpoint, bounded only by the
      // product's own AbortSignal.timeout passed through the source tool.
      await fetch(url, { signal });
      return { records: [] };
    }),
    searchTool("europe-pmc", async () => {
      attempted.push("europe-pmc");
      return {
        records: [{
          identifier: "12345678",
          title: "Verified after the hang",
          url: "https://europepmc.org/article/MED/12345678",
        }],
      };
    }),
  ]);

  const startedAt = Date.now();
  const probe = await options.probeCitation!(citationRequest("pmid:12345678"));
  const elapsed = Date.now() - startedAt;

  assert.equal(probe.status, "available");
  assert.equal(probe.sourceId, "pmid:12345678");
  assert.match(probe.content ?? "", /Verified after the hang/u);
  assert.deepEqual(attempted, ["pubmed", "europe-pmc"], "the hanging source must yield to the next source");
  assert.ok(elapsed >= 11_000,
    `the hanging source must receive the full product deadline, not a test shortcut: ${elapsed}ms`);
});

test("a source that hangs with no fallback records an unavailable probe instead of rejecting the review", { timeout: 30_000 }, async (context) => {
  const url = await hangingSource(context);
  const options = reviewAgent([
    searchTool("pubmed", async (_query, signal) => {
      await fetch(url, { signal });
      return { records: [] };
    }),
  ]);

  const probe = await options.probeCitation!(citationRequest("pmid:12345678"));

  // review-checkpoint turns this into an INCONCLUSIVE source assessment; the
  // probe itself must answer, so the review is not discarded on an outage.
  assert.equal(probe.status, "unavailable");
  assert.match(probe.message ?? "", /No governed literature search/u);
});
