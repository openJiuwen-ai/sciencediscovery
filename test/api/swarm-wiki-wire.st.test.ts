// Copyright (C) 2026 Huawei Technologies Co., Ltd.
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { mkdtemp, writeFile } from "node:fs/promises";
import type { ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import type { TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { CasStore } from "../../packages/cas/src/index.js";
import { builtinMcpSourcePlugins } from "../../packages/mcp-sources/src/plugin.js";
import type { McpInvocation, McpToolResult } from "../../packages/schema/src/index.js";
import { ownedHttp } from "../../services/api/src/http.fixture.js";
import { nativeArtifactFixture } from "../../services/api/src/native-artifact.fixture.js";
import { cleanupTempDir } from "../../services/api/src/testing/temp-dir.js";
import { agentArtifactFixture } from "../helpers/agent-artifact-fixture.js";
import { modelToolText } from "../helpers/swarm-model-result.fixture.js";
import { createTest } from "../support/tagged/compat.mjs";
import { currentTest } from "../support/tagged/context.mjs";
import { prepareResearchPython } from "./research-python-runtime.mjs";

import { verifySwarmRuntime } from "../support/tagged/swarm.mjs";

const { test } = createTest(import.meta.url, { runtimeCaseTags: true,
  tags: ["category:st", "tier:l2", "os:linux", "arch:amd64", "arch:arm64", "model:mock", "status:external"],
});

const repo = fileURLToPath(new URL("../../", import.meta.url));
const wikiToken = "owned-wiki-retrieval-token";
type WikiTool = "search" | "get_page" | "get_pages";
type Call = { method: string; url: string; authorization?: string; input: unknown };
type Output = { records?: Array<{ id: string; title: string; url: string; contentScope: string; citation: string; structuredData?: unknown }>; data?: Record<string, unknown> };
type OfferedTool = { function: { name: string; parameters: unknown } };

function responseJson(response: ServerResponse, value: unknown, status = 200) {
  response.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(value));
}

async function body<T>(response: Response, status = 200): Promise<T> {
  assert.equal(response.status, status, await response.clone().text());
  return await response.json() as T;
}

async function setup(t: TestContext, reply: (call: Call, response: ServerResponse) => void) {
  const python = await prepareResearchPython("gateway", process.env.SCIENCE_ST_GATEWAY_PYTHON);
  const calls: Call[] = [];
  const readinessCalls: Call[] = [];
  const upstream = await ownedHttp(async (request, response) => {
    let raw = "";
    for await (const chunk of request) raw += chunk;
    const call = { method: request.method!, url: request.url!, authorization: request.headers.authorization, input: raw ? JSON.parse(raw) as unknown : undefined };
    if (call.authorization !== `Bearer ${wikiToken}`) return responseJson(response, { error: "Owned wiki requires its own token" }, 401);
    // Source readiness is a real, authenticated search, independent of the
    // scenario's page/error response. Do not count it as an Agent tool call.
    const input = call.input as Record<string, unknown> | undefined;
    if (call.method === "POST" && call.url === "/api/v1/query/structured"
      && input?.question === "health" && input.top_k === 1 && input.mode === "hybrid") {
      readinessCalls.push(call);
      return responseJson(response, { sources: [] });
    }
    calls.push(call);
    reply(call, response);
  });
  t.after(upstream.close);
  const dir = await mkdtemp(resolve(tmpdir(), "owned-swarm-wiki-"));
  const extensions = resolve(dir, "extensions.json");
  await writeFile(extensions, JSON.stringify({ mcpServers: { "llm-wiki": {
    command: python, args: ["-m", "sciencediscovery_gateway.llm_wiki_mcp"], type: "stdio", enabled: true,
    env: { PYTHONPATH: resolve(repo, "services/gateway/src"), SCIENCE_AGENT_LLM_WIKI_URL: upstream.url, SCIENCE_AGENT_LLM_WIKI_TOKEN: wikiToken,
      NO_PROXY: "127.0.0.1,localhost" },
  } } }));
  const changed = { SCIENCE_AGENT_EXTENSIONS_CONFIG_PATH: extensions, SCIENCE_AGENT_LLM_WIKI_URL: upstream.url };
  const before = Object.fromEntries(Object.keys(changed).map(key => [key, process.env[key]]));
  t.after(async () => {
    try {
      for (const [key, value] of Object.entries(before)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    } finally {
      await cleanupTempDir(dir, { label: "swarm-wiki-wire dataDir" });
    }
  });
  Object.assign(process.env, changed);
  const selectedAgent = currentTest()?.entry.backend;
  if (!selectedAgent) await verifySwarmRuntime();
  const makeFixture = selectedAgent ? agentArtifactFixture : nativeArtifactFixture;
  const f = await makeFixture(t, {}, undefined, {
    mcpTransport: undefined,
    disabledConnectorPlugins: builtinMcpSourcePlugins.map(plugin => plugin.manifest.id).filter(id => id !== "connector.llm-wiki"),
  });
  const scope = `/api/sessions/${f.sessionId}`;
  const select = (ids: string[]) => f.api.json(`${scope}/settings`, { enabledConnectorIds: ids, semanticReviewEnabled: false }).then(response => body(response));
  await select(["llm-wiki"]);
  await body(await f.api.json(scope, { approvalMode: "always_allow" }, "PATCH"));
  await body(await f.api.json("/api/mcp/sources/reload", {}, "POST"));
  const turn = async (tool: WikiTool, args: Record<string, unknown>, prompt: string) => {
    const id = `owned-wiki-${f.modelRequests.length}`;
    // Promotion is scoped to one API run, so the run that calls a deferred tool
    // must discover it first: `discover: true` makes this fixture emit the same
    // `tool_search select:<name>` turn `discoverOwnedModelTool` does, before the
    // planned call, without consuming the suite's planned queue.
    f.planned.push({ id, name: `mcp__llm-wiki__${tool}`, arguments: args, discover: true });
    const run = await f.settle(await f.start(prompt));
    assert.equal(run.status, "completed", JSON.stringify(run));
    const messages = f.modelRequests.at(-1)?.messages as Array<{ role: string; content: string; tool_call_id?: string }>;
    const result = messages.find(row => row.role === "tool" && row.tool_call_id === id);
    assert.ok(result);
    const invocations = await body<McpInvocation[]>(await f.api.request(`${scope}/mcp/invocations`));
    const receipts = invocations.filter(row => row.turnId === run.id && row.sourceId === "llm-wiki" && row.toolId === tool);
    return { output: await modelToolText(result.content), receipts };
  };
  const call = async (tool: WikiTool, args: Record<string, unknown>, prompt: string) => {
    const result = await turn(tool, args, prompt);
    assert.equal(result.receipts.length, 1);
    return { output: result.output, receipt: result.receipts[0]! };
  };
  const normalized = async (receipt: McpInvocation): Promise<McpToolResult> => {
    assert.ok(receipt.normalizedResult);
    return JSON.parse((await new CasStore(f.api.root).read(receipt.normalizedResult.hash)).toString("utf8")) as McpToolResult;
  };
  const offer = (index: number) => f.modelRequests[index]?.tools as OfferedTool[];
  const discover = async (query: string, prompt = "Discover the schema for the selected Wiki operation.") => {
    const index = f.modelRequests.length;
    const id = `owned-wiki-discovery-${index}`;
    f.planned.push({ id, name: "tool_search", arguments: { query } });
    const run = await f.settle(await f.start(prompt));
    assert.equal(run.status, "completed", run.error ?? "");
    const messages = f.modelRequests.at(-1)?.messages as Array<{ role: string; content: string; tool_call_id?: string }>;
    const receipt = messages.find(message => message.role === "tool" && message.tool_call_id === id);
    assert.ok(receipt);
    return { output: await modelToolText(receipt.content), offered: offer(index) };
  };
  return { ...f, call, calls, readinessCalls, discover, normalized, offer, select, turn };
}

test("Swarm Wiki search trims the query and retrieves indexed sources without claiming full documents", { tags: ["agent:required"] }, async t => {
  const f = await setup(t, (_call, response) => responseJson(response, { sources: [{ page_id: "lab\\方 法.md", title: "Calibration index", summary: "Summary only", source_refs: ["manual:101"] }] }));
  const hit = await f.call("search", { query: "  calibration α  " }, "Find the calibration summary in the Wiki.");
  assert.ok(f.readinessCalls.length > 0, "the real authenticated readiness probe must run");
  assert.deepEqual(f.calls.map(row => [row.method, row.url, row.input]), [["POST", "/api/v1/query/structured", { question: "calibration α", top_k: 5, mode: "hybrid" }]]);
  const visible = JSON.parse(hit.output) as Output;
  assert.equal(visible.records?.[0]?.id, "lab/方 法.md");
  assert.equal(visible.records?.[0]?.contentScope, "curated-record");
  const raw = await f.normalized(hit.receipt);
  assert.equal(raw.untrusted, true);
  assert.equal(raw.records?.[0]?.fullTextRetrieved, false);
  assert.deepEqual(raw.records?.[0]?.crossReferences, [{ identifier: "manual:101", source: "wiki-source-reference" }]);
  assert.doesNotMatch(hit.output, /owned-wiki-retrieval-token/u);
});

test("an actual Wiki page lookup keeps its normalized Unicode ID and protects bracket and parenthesis citation boundaries", { tags: ["agent:required"] }, async t => {
  const f = await setup(t, (_call, response) => responseJson(response, { path: "lab\\[体积] (draft).md", content: "Controlled extracted observation", sources: ["manual:102"] }));
  const hit = await f.call("get_page", { path: "lab\\[体积] (draft).md" }, "Read the calibration note by its indexed path.");
  const page = (JSON.parse(hit.output) as Output).records?.[0];
  assert.ok(page);
  assert.equal(f.calls[0]?.method, "GET");
  assert.equal(decodeURIComponent(f.calls[0]!.url), "/api/v1/wiki/lab/[体积] (draft).md");
  assert.equal(page.id, "lab/[体积] (draft).md");
  assert.match(page.citation, /\[LLM Wiki:lab\/\\\[体积\\\] \(draft\)\.md\]\(http:/u);
  assert.ok(page.url.endsWith("/lab/%5B%E4%BD%93%E7%A7%AF%5D%20%28draft%29.md"));
  assert.match(JSON.stringify(page.structuredData), /Controlled extracted observation/u);
});

test("a Wiki batch distinguishes missing pages from budget omissions in Swarm's model receipt", { tags: ["agent:required"] }, async t => {
  const f = await setup(t, (_call, response) => responseJson(response, {
    pages: [{ path: "lab\\available.md", content: "Retained observation", sources: [] }],
    missing: ["lab\\missing.md"], truncated_by_budget: false,
  }));
  const hit = await f.call("get_pages", { paths: ["lab\\available.md", "lab/missing.md", "lab/budget-later.md"], max_tokens: 100 }, "Read a bounded set of Wiki pages for comparison.");
  assert.deepEqual(f.calls[0]?.input, { paths: ["lab/available.md", "lab/missing.md", "lab/budget-later.md"], max_tokens: 100, token_budget_enabled: true });
  const visible = JSON.parse(hit.output) as Output;
  assert.deepEqual(visible.records?.map(record => record.id), ["lab/available.md"]);
  assert.deepEqual(visible.data?.missing, ["lab\\missing.md"]);
  assert.deepEqual(visible.data?.omitted_paths, ["lab/budget-later.md"]);
  assert.equal(visible.data?.truncated_by_budget, true);
});

test("a changed private Wiki page is fetched again on a later Swarm turn with its own durable citation version", { tags: ["agent:required"] }, async t => {
  let content = "Measured baseline at 0.12";
  const f = await setup(t, (_call, response) => responseJson(response, { path: "lab/status.md", content, sources: [] }));
  const first = await f.call("get_page", { path: "lab/status.md" }, "Read the initial Wiki reading.");
  content = "Corrected baseline at 0.18";
  const second = await f.call("get_page", { path: "lab/status.md" }, "Read the corrected Wiki reading.");
  const old = (await f.normalized(first.receipt)).records?.[0]?.primaryCitation?.sourceVersion;
  const next = (await f.normalized(second.receipt)).records?.[0]?.primaryCitation?.sourceVersion;
  assert.ok(old && next);
  assert.notEqual(old, next);
  assert.notEqual(first.receipt.id, second.receipt.id);
  assert.equal(f.calls.length, 2);
  assert.match(first.output, /Measured baseline at 0\.12/u);
  assert.match(second.output, /Corrected baseline at 0\.18/u);
  assert.doesNotMatch(second.output, /Measured baseline at 0\.12/u);
});

test("an oversized Wiki response fails one Swarm lookup and normal UTF-8 bytes remain readable on retry", { tags: ["agent:required"] }, async t => {
  let large = true;
  const f = await setup(t, (_call, response) => {
    if (!large) return responseJson(response, { path: "lab/measurement.md", content: "恢复后的数据", sources: [] });
    response.writeHead(200, { "content-type": "application/json" });
    response.end(Buffer.alloc(2_000_001, 32));
  });
  const failure = await f.call("get_page", { path: "lab/measurement.md" }, "Read the Wiki page while the upstream exceeds its byte budget.");
  assert.match(failure.output, /RESPONSE_TOO_LARGE|exceeds 2 MB/u);
  assert.ok(failure.receipt.error);
  assert.equal(failure.receipt.normalizedResult, undefined);
  large = false;
  const recovered = await f.call("get_page", { path: "lab/measurement.md" }, "Read the corrected bounded Wiki page.");
  assert.match(recovered.output, /恢复后的数据/u);
  assert.ok(recovered.receipt.normalizedResult);
  assert.notEqual(recovered.receipt.id, failure.receipt.id);
});

test("invalid Wiki source metadata prevents Swarm receiving a partially normalized batch and valid metadata can retry", { tags: ["agent:required"] }, async t => {
  let bad = true;
  const f = await setup(t, (_call, response) => responseJson(response, { pages: [
    { path: "lab/first.md", content: "First controlled result", sources: ["manual:103"] },
    { path: "lab/second.md", content: "Second controlled result", sources: bad ? [{ label: "invalid reference" }] : ["manual:104"] },
  ], missing: [] }));
  const paths = ["lab/first.md", "lab/second.md"];
  const failure = await f.call("get_pages", { paths }, "Read a Wiki batch whose source references need correction.");
  assert.ok(failure.receipt.error);
  assert.equal(failure.receipt.normalizedResult, undefined);
  assert.doesNotMatch(failure.output, /First controlled result/u);
  bad = false;
  const recovered = await f.call("get_pages", { paths }, "Read both Wiki records once their references are valid.");
  const result = await f.normalized(recovered.receipt);
  assert.deepEqual(result.records?.map(record => record.crossReferences?.[0]?.identifier), ["manual:103", "manual:104"]);
  assert.deepEqual(result.data, { missing: [], omitted_paths: [], truncated_by_budget: false });
});

test("an empty Wiki index is returned to Swarm as a successful attributed lookup", { tags: ["agent:required"] }, async t => {
  const f = await setup(t, (_call, response) => responseJson(response, { sources: [] }));
  const hit = await f.call("search", { query: "unindexed calibration", limit: 2 }, "Check whether the calibration is already indexed.");
  assert.equal(f.calls.length, 1);
  assert.deepEqual(f.calls[0]?.input, { question: "unindexed calibration", top_k: 2, mode: "hybrid" });
  assert.equal(hit.receipt.error, undefined);
  assert.deepEqual((JSON.parse(hit.output) as Output).records, []);
  const result = await f.normalized(hit.receipt);
  assert.deepEqual(result.records, []);
  assert.equal(result.sourceId, "llm-wiki");
  assert.equal(result.untrusted, true);
});

test("a Wiki search identity can be passed back from one live Swarm turn to retrieve the selected page on the next", { tags: ["agent:required"] }, async t => {
  const f = await setup(t, (call, response) => {
    if (call.method === "POST") return responseJson(response, {
      sources: [{ page_id: "lab\\spectral setup.md", title: "Spectral setup", summary: "Index summary only" }],
    });
    responseJson(response, { path: "lab/spectral setup.md", content: "Set the sample interval to 24 seconds.", sources: ["manual:341"] });
  });
  const index = await f.call("search", { query: "spectral setup" }, "Find the page that describes spectral setup.");
  const id = (JSON.parse(index.output) as Output).records?.[0]?.id;
  assert.equal(id, "lab/spectral setup.md");
  assert.doesNotMatch(index.output, /24 seconds/u);
  const page = await f.call("get_page", { path: id }, "Read the indexed spectral setup page for the exact sample interval.");
  assert.deepEqual(f.calls.map(row => [row.method, row.url]), [
    ["POST", "/api/v1/query/structured"],
    ["GET", "/api/v1/wiki/lab/spectral%20setup.md"],
  ]);
  assert.match(page.output, /24 seconds/u);
  assert.equal((JSON.parse(page.output) as Output).records?.[0]?.id, id);
  assert.notEqual(page.receipt.turnId, index.receipt.turnId);
  assert.deepEqual((await f.normalized(page.receipt)).records?.[0]?.crossReferences, [{ identifier: "manual:341", source: "wiki-source-reference" }]);
});

test("Wiki batches clear a stale provider budget flag when all pages are accounted for", { tags: ["agent:required"] }, async t => {
  const f = await setup(t, (_call, response) => responseJson(response, {
    pages: [{ path: "lab\\observed.md", content: "Recorded calibration." }],
    missing: ["lab\\unindexed.md"],
    truncated_by_budget: true,
  }));
  const hit = await f.call("get_pages", { paths: ["lab/observed.md", "lab/unindexed.md"] }, "Read the known calibration and identify any unindexed page.");
  assert.deepEqual(f.calls[0]?.input, { paths: ["lab/observed.md", "lab/unindexed.md"], max_tokens: 8000, token_budget_enabled: true });
  const visible = JSON.parse(hit.output) as Output;
  assert.deepEqual(visible.records?.map(record => record.id), ["lab/observed.md"]);
  assert.deepEqual(visible.data, { missing: ["lab\\unindexed.md"], omitted_paths: [], truncated_by_budget: false });
  assert.equal(hit.receipt.error, undefined);
});

test("a Wiki page removed between Swarm turns yields an error receipt instead of returning a cached citation", { tags: ["agent:required"] }, async t => {
  let exists = true;
  const f = await setup(t, (_call, response) => {
    if (!exists) return responseJson(response, { detail: "Calibration note was withdrawn" }, 404);
    responseJson(response, { path: "lab/withdrawn.md", content: "Obsolete calibration result" });
  });
  const first = await f.call("get_page", { path: "lab/withdrawn.md" }, "Look up the current calibration result.");
  assert.match(first.output, /Obsolete calibration result/u);
  exists = false;
  const second = await f.call("get_page", { path: "lab/withdrawn.md" }, "Check whether the previous page is still published.");
  assert.equal(f.calls.length, 2);
  assert.match(second.output, /404|Not Found/u);
  assert.doesNotMatch(second.output, /Obsolete calibration result/u);
  assert.ok(second.receipt.error);
  assert.equal(second.receipt.normalizedResult, undefined);
  assert.match(JSON.stringify(await f.normalized(first.receipt)), /Obsolete calibration result/u);
});

test("a whitespace-only Wiki query reaches Swarm as an input diagnosis without opening an upstream request", { tags: ["agent:required"] }, async t => {
  const f = await setup(t, (_call, response) => responseJson(response, { sources: [] }));
  const empty = await f.turn("search", { query: "  \t " }, "Check whether a blank query can be submitted.");
  assert.match(empty.output, /Invalid LLM Wiki search arguments/u);
  assert.deepEqual(empty.receipts, []);
  assert.deepEqual(f.calls, []);
  const corrected = await f.call("search", { query: "calibration record" }, "Run the corrected calibration query.");
  assert.equal(corrected.receipt.error, undefined);
  assert.equal(f.calls.length, 1);
  assert.deepEqual((await f.normalized(corrected.receipt)).records, []);
});

test("removing the only deferred source withdraws Wiki discovery from the next Swarm turn and re-enabling restores it", { tags: ["agent:required"] }, async t => {
  const f = await setup(t, (_call, response) => responseJson(response, { sources: [] }));
  const before = await f.discover("select:mcp__llm-wiki__search");
  assert.ok(before.offered.some(row => row.function.name === "tool_search"));
  await f.select([]);
  const index = f.modelRequests.length;
  const detached = await f.settle(await f.start("Continue the calibration without an external source."));
  assert.equal(detached.status, "completed");
  const detachedOffer = f.offer(index);
  assert.ok(detachedOffer.every(row => !row.function.name.startsWith("mcp__llm-wiki__")), "the withdrawn source offers no Wiki tool");
  // tool_search stays bound while the executor-owned deferred tools remain.
  assert.ok(detachedOffer.some(row => row.function.name === "tool_search"));
  await f.select(["llm-wiki"]);
  const restored = await f.discover("select:mcp__llm-wiki__search");
  if (currentTest()?.entry.backend === "hyperbot") {
    assert.match(before.output, /\bmcp__llm-wiki__search\b/u);
    assert.equal(restored.output, before.output);
    assert.deepEqual(restored.offered, before.offered);
  } else {
    assert.deepEqual(JSON.parse(restored.output), JSON.parse(before.output));
  }
  assert.deepEqual(f.calls, []);
});

test("Swarm offers Wiki deferred schemas before its first call and explicit tool search returns each selected schema once", { tags: ["swarm:required"] }, async t => {
  const f = await setup(t, (_call, response) => responseJson(response, { sources: [] }));
  const getPage = "mcp__llm-wiki__get_page";
  const searchWiki = "mcp__llm-wiki__search";
  const result = await f.discover(`select:${getPage},${getPage},unknown-discovery-tool,${searchWiki}`);
  const offered = result.offered.map(row => row.function);
  assert.ok(offered.some(row => row.name === "tool_search"));
  assert.deepEqual(new Set(offered.filter(row => row.name.startsWith("mcp__llm-wiki__")).map(row => row.name)),
    new Set([getPage, "mcp__llm-wiki__get_pages", searchWiki]));
  // Any unmatched `select:` name switches the payload from a bare schema array
  // to the partial-match object; the selected schemas still come back once each.
  const selected = JSON.parse(result.output) as {
    tools: Array<{ name: string; parameters: unknown }>;
    alreadyVisibleToolNames: string[];
    unmatchedQueryTerms: string[];
    unmatchedToolNames: string[];
    guidance: string;
  };
  assert.deepEqual(new Set(selected.tools.map(row => row.name)), new Set([getPage, searchWiki]));
  assert.equal(selected.tools.length, 2);
  assert.deepEqual(new Set(selected.alreadyVisibleToolNames), new Set([getPage, searchWiki]));
  assert.deepEqual(selected.unmatchedQueryTerms, []);
  assert.deepEqual(selected.unmatchedToolNames, ["unknown-discovery-tool"]);
  assert.match(selected.guidance, /Already visible tools can be called directly/u);
  for (const row of selected.tools) assert.deepEqual(row.parameters, offered.find(tool => tool.name === row.name)?.parameters);
  assert.deepEqual(f.calls, []);
});

test("a malformed deferred-tool search expression is treated as literal text and a later Wiki discovery still succeeds", { tags: ["swarm:required"] }, async t => {
  const f = await setup(t, (_call, response) => responseJson(response, { sources: [] }));
  const discoveryPrompt = "Find the available tool schemas for this operation.";
  const unmatched = await f.discover("[(", discoveryPrompt);
  assert.match(unmatched.output, /No tools found matching:/u);
  assert.ok(unmatched.output.includes("[("));
  const corrected = await f.discover("__GET_PAGE\\b", discoveryPrompt);
  // Without a wiki routing keyword the schema is not promoted up front, so a
  // pure regex match still returns the bare array of discovered schemas.
  const selected = JSON.parse(corrected.output) as Array<{ name: string }>;
  assert.deepEqual(selected.map(row => row.name), ["mcp__llm-wiki__get_page"]);
  assert.deepEqual(f.calls, []);
});

test("a scoped Swarm tool search ranks the batch Wiki schema ahead of the single-page reader and the next turn can use the result", { tags: ["swarm:required"] }, async t => {
  const f = await setup(t, (_call, response) => responseJson(response, {
    pages: [{ path: "lab/review.md", content: "The variance check passed." }], missing: [],
  }));
  // A neutral prompt keeps the wiki tools unpromoted, so the scoped search has
  // to rank them among the executor-owned `get_` tools the catalog also holds.
  const result = await f.discover("+GET_ token budget", "Find the available tool schemas for this operation.");
  const ranked = JSON.parse(result.output) as Array<{ name: string }>;
  // Measured catalog order: the batch schema wins on "token budget", then the
  // zero-score `get_` tools (workspace provenance and executor-owned jobs)
  // keep their catalog order around the single-page reader.
  assert.deepEqual(ranked.map(row => row.name),
    ["mcp__llm-wiki__get_pages", "get_file_provenance", "mcp__llm-wiki__get_page", "cron_get_job", "heartbeat_get_job"]);
  assert.equal(f.calls.length, 0);
  const batch = await f.call("get_pages", { paths: ["lab/review.md"] }, "Use the discovered batch schema to read the variance review.");
  assert.match(batch.output, /The variance check passed/u);
  assert.deepEqual(f.calls.map(row => row.url), ["/api/v1/wiki/pages/batch"]);
});
