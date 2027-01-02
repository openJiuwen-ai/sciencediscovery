// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0 (the "License");

import assert from "node:assert/strict";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { reviewerLog, type ReviewAgentRequest } from "@sciencediscovery/provenance";
import type { RuntimeSkill, WorkspaceAgentOptions } from "@sciencediscovery/workspace";
import { createTest } from "../../../test/support/tagged/compat.mjs";
import {
  createReviewAgentOptions,
  type CreateReviewAgentOptionsInput,
} from "./review-agent.js";

const { test } = createTest(import.meta.url, {
  tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64"],
});

// The Reviewer writes a local trace on every event; keep that out of the repo.
reviewerLog.setLogDir(join(tmpdir(), "sciencediscovery-reviewer-ut-logs"));

type ExecuteSubagentRequest = Parameters<CreateReviewAgentOptionsInput["executeSubagent"]>[0];
type McpTool = NonNullable<WorkspaceAgentOptions["mcpTools"]>[number];

const DEFAULT_REFERENCE = "Smith J, Doe A, et al. A precise scientific title. Journal of Results. 2024;12(3):34-56.";

const skills = [
  {
    content: "CITATION REVIEW SKILL BODY",
    hash: "citation-v1",
    id: "citation-reviewer",
    revision: 3,
  },
  {
    content: "COMPUTATION REVIEW SKILL BODY",
    hash: "computation-v1",
    id: "computation-reviewer",
    revision: 4,
  },
] as unknown as RuntimeSkill[];

const base = {
  executeSubagent: async () => ({ finalMessages: [] }),
  modelIdentity: "model-1",
  runIdleTimeoutMs: 1_000,
  skills,
};

function testWorkspace(overrides: Record<string, unknown> = {}): WorkspaceAgentOptions {
  return { enabledConnectorIds: [], workspaceRoot: "/workspace", ...overrides } as unknown as WorkspaceAgentOptions;
}

function reviewAgent(input: {
  executeSubagent?: CreateReviewAgentOptionsInput["executeSubagent"];
  workspace?: WorkspaceAgentOptions;
} = {}) {
  return createReviewAgentOptions({
    executeSubagent: input.executeSubagent ?? (async () => ({ finalMessages: [] })),
    modelIdentity: "model-1",
    runIdleTimeoutMs: 1_000,
    skills,
    workspace: input.workspace ?? testWorkspace(),
  });
}

function reviewRequest(overrides: Partial<ReviewAgentRequest> = {}): ReviewAgentRequest {
  return {
    artifactLogicalName: "report.md",
    artifactVersionId: "version-1",
    checkpointId: "checkpoint-1",
    citation: {
      key: "pmid:12345678",
      label: "[1]",
      reference: DEFAULT_REFERENCE,
    },
    prompt: "Return the requested JSON object.",
    sessionId: "session-1",
    stage: "citation",
    ...overrides,
  };
}

function citationRequest(key: string, reference = DEFAULT_REFERENCE): ReviewAgentRequest {
  return reviewRequest({ citation: { key, label: "[1]", reference } });
}

function searchTool(
  sourceId: string,
  search: (query: string, input: Record<string, unknown>, signal: AbortSignal | undefined) => Promise<unknown>,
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
      return search(query, input as Record<string, unknown>, signal);
    },
  };
}

function missingSearchTool(sourceId: string, calls: Array<{ query: string; sourceId: string }>): McpTool {
  return searchTool(sourceId, async (query) => {
    calls.push({ query, sourceId });
    return { records: [] };
  });
}

test("review agent fails closed when semantic review skills are missing", () => {
  assert.throws(() => createReviewAgentOptions({ ...base, workspace: testWorkspace(), skills: [] }), /semantic skills are unavailable/);
});

test("review agent publishes the selected skill hashes in its semantic options", () => {
  const options = createReviewAgentOptions({
    ...base,
    skills: [{ id: "citation-reviewer", hash: "citation-v1" }, { id: "computation-reviewer", hash: "computation-v1" }] as never,
    workspace: testWorkspace(),
  });
  assert.equal(options.citationSkillHash, "citation-v1");
  assert.equal(options.computationSkillHash, "computation-v1");
  assert.equal(options.modelIdentity, "model-1");
});

test("probeCitation queries PubMed with a UID field and accepts only the exact identifier", async () => {
  const calls: Array<{ limit: unknown; query: string; sourceId: string }> = [];
  const options = reviewAgent({
    workspace: testWorkspace({
      mcpTools: [searchTool("pubmed", async (query, input) => {
        calls.push({ limit: input.limit, query, sourceId: "pubmed" });
        return {
          records: [
            // A substring of the requested PMID must not count as that paper.
            { identifier: "112345678", title: "Nearby identifier", url: "https://pubmed.ncbi.nlm.nih.gov/112345678/" },
            { identifier: "12345678", title: "Exact record", url: "https://pubmed.ncbi.nlm.nih.gov/12345678/", year: "2024" },
          ],
        };
      })],
    }),
  });

  const probe = await options.probeCitation!(citationRequest("pmid:12345678"));

  assert.equal(probe.status, "available");
  assert.equal(probe.sourceId, "pmid:12345678");
  assert.equal(probe.sourceType, "paper_metadata");
  assert.equal(probe.url, "https://pubmed.ncbi.nlm.nih.gov/12345678/");
  assert.deepEqual(calls, [{ limit: 3, query: "12345678[uid]", sourceId: "pubmed" }]);
  assert.match(probe.content ?? "", /"identifier":"12345678"/u);
  assert.doesNotMatch(probe.content ?? "", /112345678/u);
});

test("probeCitation advances to Europe PMC with an EXT_ID query after a PubMed miss", async () => {
  const calls: Array<{ query: string; sourceId: string }> = [];
  const options = reviewAgent({
    workspace: testWorkspace({
      mcpTools: [
        searchTool("pubmed", async (query) => {
          calls.push({ query, sourceId: "pubmed" });
          return { records: [{ identifier: "123456789", title: "Not this paper" }] };
        }),
        searchTool("europe-pmc", async (query) => {
          calls.push({ query, sourceId: "europe-pmc" });
          return { records: [{ identifier: "12345678", title: "Europe PMC exact", url: "https://europepmc.org/article/MED/12345678" }] };
        }),
      ],
    }),
  });

  const probe = await options.probeCitation!(citationRequest("pmid:12345678"));

  assert.equal(probe.status, "available");
  assert.match(probe.content ?? "", /"title":"Europe PMC exact"/u);
  assert.doesNotMatch(probe.content ?? "", /Not this paper/u);
  assert.deepEqual(calls, [
    { query: "12345678[uid]", sourceId: "pubmed" },
    { query: "EXT_ID:12345678", sourceId: "europe-pmc" },
  ]);
});

test("probeCitation routes each identifier class to its permitted sources and queries", async () => {
  const reference800 = DEFAULT_REFERENCE.slice(0, 800);
  const cases = [
    { key: "pmid:12345678", queries: ["12345678[uid]", "EXT_ID:12345678"], sources: ["pubmed", "europe-pmc"] },
    { key: "pmcid:PMC7654321", queries: ["PMCID:PMC7654321", reference800], sources: ["europe-pmc", "pubmed"] },
    { key: "ppr:PPR7654321", queries: [reference800, reference800], sources: ["europe-pmc", "pubmed"] },
    { key: "arxiv:2401.12345", queries: [reference800], sources: ["arxiv"] },
    { key: "doi:10.1000/xyz123", queries: ["DOI:10.1000/xyz123", "DOI:10.1000/xyz123", "DOI:10.1000/xyz123"], sources: ["europe-pmc", "pubmed", "arxiv"] },
    { key: "reference:Smith 2024", queries: [reference800, reference800, reference800], sources: ["europe-pmc", "pubmed", "arxiv"] },
  ];

  for (const item of cases) {
    const calls: Array<{ query: string; sourceId: string }> = [];
    const options = reviewAgent({
      workspace: testWorkspace({
        mcpTools: ["pubmed", "europe-pmc", "arxiv"].map((sourceId) => missingSearchTool(sourceId, calls)),
      }),
    });

    const probe = await options.probeCitation!(citationRequest(item.key));

    assert.equal(probe.status, "unavailable", item.key);
    assert.deepEqual(calls.map((call) => call.sourceId), item.sources, item.key);
    assert.deepEqual(calls.map((call) => call.query), item.queries, item.key);
  }
});

test("probeCitation bounds an unbounded bibliography reference to 800 characters", async () => {
  const reference = `Smith J. ${"Long bibliography tail. ".repeat(100)}`;
  const calls: Array<{ query: string; sourceId: string }> = [];
  const options = reviewAgent({
    workspace: testWorkspace({ mcpTools: [missingSearchTool("arxiv", calls)] }),
  });

  await options.probeCitation!(citationRequest("arxiv:2401.12345", reference));

  assert.equal(calls.length, 1);
  assert.equal(calls[0]?.query, reference.slice(0, 800));
  assert.equal(calls[0]?.query.length, 800);
});

test("probeCitation falls back to a web search that contains the exact identifier", async () => {
  const webQueries: string[] = [];
  const options = reviewAgent({
    workspace: testWorkspace({
      mcpTools: [searchTool("pubmed", async () => ({ records: [] }))],
      webSearch: async (_toolCallId: string, query: string) => {
        webQueries.push(query);
        return { results: [{ title: "PubMed record", url: "https://pubmed.ncbi.nlm.nih.gov/12345678/" }] };
      },
    }),
  });

  const probe = await options.probeCitation!(citationRequest("pmid:12345678"));

  assert.equal(probe.status, "available");
  assert.equal(probe.sourceId, "pmid:12345678");
  assert.equal(probe.sourceType, "paper_metadata");
  assert.equal(probe.url, undefined);
  assert.match(probe.content ?? "", /pubmed\.ncbi\.nlm\.nih\.gov\/12345678\//u);
  assert.deepEqual(webQueries, [DEFAULT_REFERENCE.slice(0, 800)]);
});

test("probeCitation rejects a web result that only contains the identifier as a substring", async () => {
  const options = reviewAgent({
    workspace: testWorkspace({
      webSearch: async () => ({ url: "https://pubmed.ncbi.nlm.nih.gov/123456780/" }),
    }),
  });

  const probe = await options.probeCitation!(citationRequest("pmid:12345678"));

  assert.equal(probe.status, "unavailable");
  assert.match(probe.message ?? "", /No governed literature search/u);
});

test("probeCitation abandons a source after 12 seconds and continues to the next one", async () => {
  const originalTimeout = AbortSignal.timeout;
  const requestedTimeouts: number[] = [];
  let timeouts = 0;
  AbortSignal.timeout = (milliseconds: number) => {
    requestedTimeouts.push(milliseconds);
    timeouts += 1;
    // Only the pending literature lookup times out; the next source gets a
    // live signal so the assertion proves the fallback, not a reused abort.
    return timeouts === 1
      ? AbortSignal.abort(new DOMException("The operation was aborted due to timeout", "TimeoutError"))
      : new AbortController().signal;
  };

  const attempted: string[] = [];
  try {
    const options = reviewAgent({
      workspace: testWorkspace({
        mcpTools: [
          searchTool("pubmed", async (_query, _input, signal) => {
            attempted.push("pubmed");
            assert.equal(signal?.aborted, true);
            throw signal?.reason;
          }),
          searchTool("europe-pmc", async (query) => {
            attempted.push("europe-pmc");
            return { records: [{ identifier: "12345678", title: "From the next source", url: "https://europepmc.org/article/MED/12345678" }] };
          }),
        ],
      }),
    });

    const probe = await options.probeCitation!(citationRequest("pmid:12345678"));

    assert.equal(probe.status, "available");
    assert.match(probe.content ?? "", /From the next source/u);
    assert.deepEqual(attempted, ["pubmed", "europe-pmc"]);
    assert.deepEqual(requestedTimeouts, [12_000, 12_000]);
  } finally {
    AbortSignal.timeout = originalTimeout;
  }
});

test("execute injects the selected skill and runs a tool-free, single-turn subagent", async () => {
  const requests: ExecuteSubagentRequest[] = [];
  const options = reviewAgent({
    executeSubagent: async (request) => {
      requests.push(request);
      return { finalMessages: [{ role: "assistant", content: '  {"verified":true}  ' }] as never };
    },
    workspace: testWorkspace({
      declareClaim: async () => ({}) as never,
      declareEvidence: async () => ({}) as never,
      executePython: async () => ({ stdout: "should not run" }) as never,
      executeShell: async () => ({ stdout: "should not run" }) as never,
      history: [{ role: "user", content: "old turn" }] as never,
      mcpTools: [searchTool("pubmed", async () => ({ records: [] }))],
      reviewCheckpoint: async () => ({}) as never,
      runSubagent: async () => ({}) as never,
      skills: [skills[0]!],
      webFetch: async () => ({}),
      webSearch: async () => ({}),
    }),
  });

  const output = await options.execute(reviewRequest());

  assert.equal(output, '{"verified":true}');
  assert.equal(requests.length, 1);
  const request = requests[0]!;
  assert.match(
    request.prompt,
    /<reviewer-skill id="citation-reviewer" revision="3">\n\nCITATION REVIEW SKILL BODY\n\n<\/reviewer-skill>/u,
  );
  assert.ok(request.prompt.includes("Do not attempt to load a skill or invoke a tool."));
  assert.ok(request.prompt.endsWith("Return the requested JSON object."));
  assert.equal(request.runContract, request.prompt);
  assert.equal(request.runIdleTimeoutMs, 1_000);
  assert.equal(request.profile.kind, "subagent");
  assert.equal(request.profile.budget.maxModelTurns, 1);
  assert.equal(request.profile.budget.runTimeoutMs, 120_000);
  assert.equal(request.profile.resources.presetId, "reviewer-specialist-citation");
  assert.deepEqual(request.profile.toolPolicy.allowedToolNames, []);
  for (const tool of [
    "task",
    "run_python",
    "run_r",
    "run_shell",
    "write_file",
    "review_checkpoint",
    "declare_claim",
    "declare_evidence",
  ]) {
    assert.ok(request.profile.toolPolicy.deniedToolNames.includes(tool), tool);
  }
  assert.deepEqual(request.workspace.mcpTools, []);
  assert.equal(request.workspace.memoryGraphEnabled, false);
  assert.deepEqual(request.workspace.history, []);
  assert.deepEqual(request.workspace.skills, []);
  assert.equal(request.workspace.queryGraph, undefined);
  assert.equal(request.workspace.runSubagent, undefined);
  assert.equal(request.workspace.declareClaim, undefined);
  assert.equal(request.workspace.declareEvidence, undefined);
  assert.equal(request.workspace.reviewCheckpoint, undefined);
  assert.equal(request.workspace.executeScientific, undefined);
  assert.equal(request.workspace.webFetch, undefined);
  assert.equal(request.workspace.webSearch, undefined);
  assert.equal(request.workspace.specialist, undefined);
  assert.equal(request.workspace.subagent?.name, "Reviewer Specialist");
  assert.deepEqual(request.workspace.toolPolicy, {
    allowed: [],
    disallowed: request.profile.toolPolicy.deniedToolNames,
  });
  await assert.rejects(
    (request.workspace.executePython as unknown as (code: string) => Promise<unknown>)("print(1)"),
    /cannot execute code/u,
  );
  await assert.rejects(
    (request.workspace.executeShell as unknown as (code: string) => Promise<unknown>)("echo hi"),
    /cannot execute code/u,
  );
});

test("execute switches to the computation skill for the computation stage", async () => {
  const requests: ExecuteSubagentRequest[] = [];
  const options = reviewAgent({
    executeSubagent: async (request) => {
      requests.push(request);
      return { finalMessages: [{ role: "assistant", content: "{}" }] as never };
    },
  });

  assert.equal(await options.execute(reviewRequest({ stage: "computation" })), "{}");

  const request = requests[0]!;
  assert.match(
    request.prompt,
    /<reviewer-skill id="computation-reviewer" revision="4">\n\nCOMPUTATION REVIEW SKILL BODY\n\n<\/reviewer-skill>/u,
  );
  assert.doesNotMatch(request.prompt, /CITATION REVIEW SKILL BODY/u);
  assert.equal(request.profile.resources.presetId, "reviewer-specialist-computation");
  assert.equal(request.profile.budget.maxModelTurns, 1);
});

test("execute fails when the subagent returns no assistant text", async () => {
  const options = reviewAgent({
    executeSubagent: async () => ({ finalMessages: [{ role: "user", content: "input only" }] as never }),
  });

  await assert.rejects(options.execute(reviewRequest()), /Reviewer Specialist returned no assistant result/u);
});

test("execute refuses to start once its signal is already aborted", async () => {
  let calls = 0;
  const options = reviewAgent({
    executeSubagent: async () => {
      calls += 1;
      return { finalMessages: [] };
    },
  });
  const controller = new AbortController();
  controller.abort();

  await assert.rejects(
    options.execute(reviewRequest(), controller.signal),
    (error: Error) => error.name === "AbortError",
  );
  assert.equal(calls, 0);
});

test("batched metadata uses exact fields and isolates out-of-order hits from missing references", async () => {
  const calls: string[] = [];
  const pubmed = searchTool("pubmed", async (query, input) => {
    calls.push(query);
    assert.equal(input.limit, 3);
    return { records: [{ identifier: "22222222" }, { identifier: "11111111" }, { identifier: "333333330" }] };
  });
  const agent = reviewAgent({ workspace: testWorkspace({ mcpTools: [pubmed] }) });
  const keys = ["pmid:11111111", "pmid:22222222", "pmid:33333333", "doi:10.1000/example", "pmcid:pmc4567"];
  const results = await agent.probeCitationBatch!(keys.map((key) => citationRequest(key)));
  assert.deepEqual(calls, ["11111111[uid] OR 22222222[uid] OR 33333333[uid]"]);
  assert.deepEqual([...results.keys()], keys.slice(0, 2));
  assert.deepEqual(JSON.parse(results.get("pmid:22222222")!.content!), { records: [{ identifier: "22222222" }] });
});

test("Europe PMC batches exact IDs when PubMed is unavailable and respects cancellation", async () => {
  const calls: string[] = [];
  const europe = searchTool("europe-pmc", async (query) => {
    calls.push(query);
    return { records: [] };
  });
  const agent = reviewAgent({ workspace: testWorkspace({ mcpTools: [europe] }) });
  const requests = [citationRequest("pmid:11111111"), citationRequest("pmcid:pmc12345")];
  await agent.probeCitationBatch!(requests);
  await assert.rejects(agent.probeCitationBatch!(requests, AbortSignal.abort()), { name: "AbortError" });
  assert.deepEqual(calls, ["EXT_ID:11111111 OR PMCID:PMC12345"]);
});
