// Copyright (C) 2026 Huawei Technologies Co., Ltd
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { createTest } from "../../../test/support/tagged/compat.mjs";
import { Type } from "typebox";
import { DeferredToolCatalog, deferredToolsPromptSection, routingHintsPromptSection, runToolSearchDetailed, TOOL_SEARCH_NAME, TOOL_SEARCH_SPEC } from "./deferred-tools.js";
import type { ToolSpec } from "./registry.js";

const { test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64"] });

const spec = (name: string, description: string): ToolSpec => ({
  name, description, parameters: Type.Object({ query: Type.String({ minLength: 1 }) }),
});
const papers = spec("mcp__pubmed__search", "Search biomedical literature by author or title.");
const europe = spec("mcp__europepmc__search", "Search Europe PMC scientific publications.");
const readiness = spec("mcp_readiness", "Inspect configured MCP sources.");

// These are the actual multiword forms that missed in the recorded experiment.
for (const query of ["literature search MCP PubMed Europe PMC", "literature search pubmed europepmc uniprot", "search literature connector MCP"]) {
  test(`keyword discovery handles the recorded query: ${query}`, () => {
    const results = new DeferredToolCatalog([readiness, papers, europe]).search(query);
    assert.ok(results.some(tool => tool.name === papers.name));
    assert.notEqual(results[0]?.name, readiness.name, "A generic MCP diagnostic must not outrank the literature capability");
  });
}

test("keyword coverage outranks generic name hits and ignores repeated terms and case", () => {
  const partial = spec("literature_search", "General lookup.");
  const relevant = spec("lookup", "Find literature and search PubMed biomedical records.");
  const catalog = new DeferredToolCatalog([partial, relevant]);
  assert.equal(catalog.search("literature PubMed search")[0]?.name, relevant.name);
  assert.deepEqual(catalog.search("PUBMED literature search PubMed"), catalog.search("literature PubMed search"));
  assert.deepEqual(catalog.search("search literature PubMed"), catalog.search("literature PubMed search"));
});

test("keyword search matches Chinese terms across names and descriptions", () => {
  const relevant = spec("文献检索", "按作者搜索蛋白质研究论文");
  assert.deepEqual(new DeferredToolCatalog([readiness, relevant]).search("蛋白质 作者 文献"), [relevant]);
});

test("prefix search requires the literal name prefix and ranks remaining keywords independently", () => {
  const unrelated = spec("mcp__slack__history", "Read channel history.");
  const send = spec("mcp__slack__send", "Send a channel message.");
  const outside = spec("send_message", "Send a slack channel message.");
  const results = new DeferredToolCatalog([unrelated, send, outside]).search("+mcp__slack message send");
  assert.deepEqual(results, [send, unrelated]);
  assert.deepEqual(new DeferredToolCatalog([papers]).search("+missing search"), []);
});

test("legacy regex queries and malformed regex literal fallback remain supported", () => {
  const literal = spec("broken", "Contains the literal [unclosed marker.");
  const catalog = new DeferredToolCatalog([papers, readiness, literal]);
  assert.deepEqual(catalog.search("pubmed.*search"), [papers]);
  assert.deepEqual(catalog.search("pubmed|readiness"), [papers, readiness]);
  assert.deepEqual(catalog.search("[unclosed"), [literal]);
});

test("keyword results remain capped while explicit selection preserves every requested schema", () => {
  const tools = Array.from({ length: 8 }, (_, index) => spec(`paper_${index}`, "Search a scientific paper."));
  const catalog = new DeferredToolCatalog(tools);
  assert.equal(catalog.search("scientific search").length, 5);
  assert.deepEqual(catalog.search(`select:${tools.map(tool => tool.name).join(",")}`), tools);
  assert.deepEqual(catalog.search("select:paper_1,missing,paper_1"), [tools[1]]);
  assert.deepEqual(catalog.search("  "), []);
});

test("no-match recovery preserves promotion state and allows a corrected exact search", () => {
  const state = { catalog: new DeferredToolCatalog([papers, europe]), promoted: new Set([europe.name]) };
  const missing = runToolSearchDetailed(state, "select:unavailable_connector");
  assert.match(missing.content, /No tools found/);
  assert.match(missing.content, /already visible tools do not need discovery/);
  assert.match(missing.content, /select:<exact listed name>/);
  assert.match(missing.content, /do not keep broadening or rephrasing/);
  assert.match(missing.content, /cannot repair provider authentication/);
  assert.match(missing.content, /task's source requirements/);
  assert.equal(missing.details.recovery?.code, "NO_DEFERRED_TOOL_MATCH");
  assert.deepEqual([...state.promoted], [europe.name]);
  const found = runToolSearchDetailed(state, `select:${papers.name}`);
  assert.deepEqual(JSON.parse(found.content), [papers]);
  assert.equal(found.details.recovery, undefined);
  assert.deepEqual([...state.promoted], [europe.name, papers.name]);
});

test("discovery guidance distinguishes schema lookup from provider failure recovery", () => {
  assert.match(TOOL_SEARCH_SPEC.description, /Tools already visible do not need discovery/);
  assert.match(TOOL_SEARCH_SPEC.description, /Matches are lexical candidates/);
  assert.match(TOOL_SEARCH_SPEC.description, /do not start a research workflow or repair configuration/);
  assert.match(TOOL_SEARCH_SPEC.description, /authentication, rate-limit or network errors/);
  assert.match(TOOL_SEARCH_SPEC.description, /do not repeat unchanged failures/);
  assert.match(TOOL_SEARCH_SPEC.description, /requirements; otherwise report the blocker/);
});

test("specific missing sources do not promote workflows that match only generic words", () => {
  const tools = [
    spec("create_idea_research", "Create a literature research workflow with search."),
    spec("get_idea_research", "Inspect a research workflow."),
    spec("query_graph", "Search previously recorded evidence."),
  ];
  const state = { catalog: new DeferredToolCatalog(tools), promoted: new Set<string>() };
  const missing = runToolSearchDetailed(state, "literature search pubmed europepmc uniprot");
  assert.deepEqual(missing.details.matchedToolNames, []);
  assert.deepEqual([...state.promoted], []);
  assert.deepEqual(state.catalog.search("search for pubmed or uniprot"), []);
  assert.match(missing.content, /pubmed, europepmc, uniprot/);
  assert.equal(missing.details.recovery?.code, "NO_DEFERRED_TOOL_MATCH");
  // Generic lookup is still supported when no specific capability was requested.
  assert.equal(JSON.parse(runToolSearchDetailed(state, "search").content).length, 2);
  const repeated = runToolSearchDetailed(state, "search");
  assert.equal(repeated.details.recovery?.code, "NO_NEW_DEFERRED_TOOLS");
  assert.match(repeated.content, /All lexical matches are already visible/);
  assert.doesNotMatch(repeated.content, /"parameters"/);
});

test("partial matches deliver missing source feedback in model-facing content on the first search", () => {
  const state = { catalog: new DeferredToolCatalog([papers, readiness]), promoted: new Set<string>() };
  const found = runToolSearchDetailed(state, "literature search pubmed europepmc uniprot");
  const payload = JSON.parse(found.content);
  assert.deepEqual(payload.tools, [papers]);
  assert.deepEqual(payload.unmatchedQueryTerms, ["europepmc", "uniprot"]);
  assert.match(payload.guidance, /partial match/);
  assert.deepEqual(found.details.promotedToolNames, [papers.name]);
  const repeated = runToolSearchDetailed(state, "pubmed uniprot search");
  assert.equal(repeated.details.recovery?.code, "NO_NEW_DEFERRED_TOOLS");
  assert.match(repeated.content, /Terms absent.*uniprot/);
});

test("English matching respects word boundaries and identifier fragments", () => {
  const catalog = new DeferredToolCatalog([
    spec("get_idea_research", "Inspect workflows."),
    spec("webSearch", "Find public pages."),
    spec("mcp__pubmed__search", "Read biomedical records."),
  ]);
  assert.deepEqual(catalog.search("search").map(tool => tool.name), ["webSearch", "mcp__pubmed__search"]);
  assert.deepEqual(catalog.search("PubMed").map(tool => tool.name), ["mcp__pubmed__search"]);
});

test("mixed discovery returns new schemas without replaying already visible ones", () => {
  const state = { catalog: new DeferredToolCatalog([papers, europe]), promoted: new Set([papers.name]) };
  const found = runToolSearchDetailed(state, "search");
  assert.deepEqual(JSON.parse(found.content), [europe]);
  assert.deepEqual(found.details.matchedToolNames, [papers.name, europe.name]);
  assert.deepEqual(found.details.promotedToolNames, [europe.name]);
  assert.deepEqual(found.details.alreadyVisibleToolNames, [papers.name]);
  assert.equal(found.details.recovery, undefined);
  assert.equal(state.promoted.size, 2);
});

test("explicit selection reloads full schemas without claiming a new promotion", () => {
  const state = { catalog: new DeferredToolCatalog([papers, europe]), promoted: new Set([papers.name]) };
  const reloaded = runToolSearchDetailed(state, `select:${papers.name},${europe.name}`);
  assert.deepEqual(JSON.parse(reloaded.content), [papers, europe]);
  assert.deepEqual(reloaded.details.promotedToolNames, [europe.name]);
  assert.deepEqual(reloaded.details.alreadyVisibleToolNames, [papers.name]);
  const again = runToolSearchDetailed(state, `select:${papers.name},${europe.name}`);
  assert.deepEqual(JSON.parse(again.content), [papers, europe]);
  assert.deepEqual(again.details.promotedToolNames, []);
  assert.equal(again.details.recovery, undefined);
});

for (const query of ["+mcp search", "pubmed|europepmc"]) {
  test(`nonproductive ${query} discovery reports no new tools while exact loading stays available`, () => {
    const state = { catalog: new DeferredToolCatalog([papers, europe]), promoted: new Set([papers.name, europe.name]) };
    const result = runToolSearchDetailed(state, query);
    assert.equal(result.details.recovery?.code, "NO_NEW_DEFERRED_TOOLS");
    assert.equal(result.details.unmatchedQueryTerms, undefined, "Regex syntax and prefix controls must not be reported as unmatched keywords");
    assert.doesNotMatch(result.content, /"parameters"/);
    assert.deepEqual(JSON.parse(runToolSearchDetailed(state, `select:${papers.name}`).content), [papers]);
  });
}

test("repeated discovery does not block finding a different capability or leak between runs", () => {
  const state = { catalog: new DeferredToolCatalog([papers, readiness]), promoted: new Set([papers.name]) };
  assert.equal(runToolSearchDetailed(state, "pubmed").details.recovery?.code, "NO_NEW_DEFERRED_TOOLS");
  assert.deepEqual(JSON.parse(runToolSearchDetailed(state, "configured sources").content), [readiness]);
  const fresh = { catalog: state.catalog, promoted: new Set<string>() };
  assert.deepEqual(JSON.parse(runToolSearchDetailed(fresh, "pubmed").content), [papers]);
});

test("exact queries distinguish visible, deferred and missing names without granting handlers", () => {
  const state = { catalog: new DeferredToolCatalog([papers]), promoted: new Set<string>() };
  const found = runToolSearchDetailed(state, `select:free_search,fetch_webpage,${papers.name},missing`, new Set(["free_search", "fetch_webpage"]));
  const payload = JSON.parse(found.content);
  assert.deepEqual(payload.tools, [papers]);
  assert.deepEqual(payload.alreadyVisibleToolNames, ["free_search", "fetch_webpage"]);
  assert.deepEqual(payload.unmatchedToolNames, ["missing"]);
  assert.deepEqual(found.details.promotedToolNames, [papers.name]);
  const visible = runToolSearchDetailed(state, "select:free_search,fetch_webpage", new Set(["free_search", "fetch_webpage"]));
  assert.equal(visible.details.recovery, undefined);
  assert.deepEqual(JSON.parse(visible.content).tools, []);
  assert.match(visible.content, /called directly/);
  const mixedMissing = runToolSearchDetailed({ catalog: state.catalog, promoted: new Set<string>() }, `select:${papers.name},missing`);
  assert.deepEqual(JSON.parse(mixedMissing.content).unmatchedToolNames, ["missing"]);
});

test("keyword, prefix, and regex queries report already-visible tools and exclude tool_search", () => {
  const visible = new Set(["web_search", "web_fetch", "run_shell", TOOL_SEARCH_NAME]);
  for (const query of ["web_search", "+web", "web.*search"]) {
    const state = { catalog: new DeferredToolCatalog([papers]), promoted: new Set<string>() };
    const result = runToolSearchDetailed(state, query, visible);
    const payload = JSON.parse(result.content);
    assert.deepEqual(payload.tools, [], query);
    assert.ok(payload.alreadyVisibleToolNames.includes("web_search"), query);
    assert.equal(result.details.recovery, undefined, query);
    assert.match(payload.guidance, /called directly/, query);
    assert.deepEqual(payload.unmatchedQueryTerms, [], query);
  }
  const searchSelf = runToolSearchDetailed({ catalog: new DeferredToolCatalog([papers]), promoted: new Set<string>() }, TOOL_SEARCH_NAME, visible);
  assert.equal(searchSelf.details.recovery?.code, "NO_DEFERRED_TOOL_MATCH");
  assert.equal(searchSelf.details.alreadyVisibleToolNames, undefined);
  assert.match(searchSelf.content, /mcp_readiness/);
});

test("mixed keyword queries return deferred schemas, note visible matches, and keep missing terms", () => {
  const state = { catalog: new DeferredToolCatalog([papers]), promoted: new Set<string>() };
  const result = runToolSearchDetailed(state, "web_search pubmed uniprot", new Set(["web_search"]));
  const payload = JSON.parse(result.content);
  assert.deepEqual(payload.tools, [papers]);
  assert.deepEqual(payload.alreadyVisibleToolNames, ["web_search"]);
  assert.deepEqual(payload.unmatchedQueryTerms, ["uniprot"]);
  assert.deepEqual(result.details.promotedToolNames, [papers.name]);
});

test("visible tool descriptions participate in keyword and regex matching", () => {
  const readFile = spec("read_file", "Read text, PDF, and DOCX files from the workspace.");
  for (const query of ["pdf", "pdf|docx"]) {
    const state = { catalog: new DeferredToolCatalog([papers]), promoted: new Set<string>() };
    const result = runToolSearchDetailed(state, query, new Set([readFile.name, TOOL_SEARCH_NAME]), [readFile]);
    const payload = JSON.parse(result.content);
    assert.deepEqual(payload.tools, [], query);
    assert.deepEqual(payload.alreadyVisibleToolNames, ["read_file"], query);
    assert.deepEqual(payload.unmatchedQueryTerms, [], query);
    assert.equal(result.details.recovery, undefined, query);
    assert.match(payload.guidance, /called directly/, query);
  }
  const mixed = runToolSearchDetailed(
    { catalog: new DeferredToolCatalog([papers]), promoted: new Set<string>() },
    "pdf uniprot",
    new Set([readFile.name]),
    [readFile],
  );
  const mixedPayload = JSON.parse(mixed.content);
  assert.deepEqual(mixedPayload.alreadyVisibleToolNames, ["read_file"]);
  assert.deepEqual(mixedPayload.unmatchedQueryTerms, ["uniprot"]);
});

test("deferred catalog stays names-only and routing hints use backend-neutral wording", () => {
  const state = { catalog: new DeferredToolCatalog([papers, europe]), promoted: new Set([europe.name]) };
  assert.equal(
    deferredToolsPromptSection(state),
    `<available-deferred-tools>\n${papers.name}\n</available-deferred-tools>`,
  );
  const hints = routingHintsPromptSection([
    { name: papers.name, label: "PubMed", description: papers.description, parameters: Type.Object({ query: Type.String({ minLength: 1 }) }), execute: async () => ({ content: [] }), routing: { mode: "prefer", keywords: ["PubMed"], priority: 2 } },
    { name: "timer_create", label: "Timer", description: "Create a reminder timer.", parameters: Type.Object({}), execute: async () => ({ content: [] }), routing: { mode: "prefer", keywords: ["reminder"], priority: 1 } },
  ], new Set(["timer_create"]));
  assert.doesNotMatch(hints, /prefer that MCP tool/);
  assert.match(hints, /prefer the `mcp__pubmed__search` tool\./);
  assert.match(hints, /if not already visible, use `tool_search` to fetch `timer_create`, then prefer that tool\./);
});

test("MCP hints identify operations without prescribing a direct call", () => {
  const tool = {
    name: papers.name, label: "PubMed", description: papers.description,
    mcp: { sourceId: "pubmed", toolId: "search" },
    parameters: Type.Object({}), execute: async () => ({ content: [] }),
    routing: { mode: "prefer" as const, keywords: ["PubMed"], priority: 2 },
  };
  const visible = routingHintsPromptSection([tool], new Set());
  assert.match(visible, /Preferred operation for PubMed: pubmed\.search\./u);
  assert.doesNotMatch(visible, /tool_search|prefer the .* tool/u);
  assert.match(routingHintsPromptSection([tool], new Set([tool.name])), /pubmed\.search .*mcp__pubmed__search via tool_search/u);
  const eligible = { ...tool, mcp: { ...tool.mcp, ptcEligible: true } };
  const shell = { ...tool, name: "run_shell", mcp: undefined, routing: undefined };
  assert.doesNotMatch(routingHintsPromptSection([eligible], new Set()), /PTC/u);
  assert.doesNotMatch(routingHintsPromptSection([shell, tool], new Set()), /PTC/u);
  for (const deferred of [new Set<string>(), new Set([tool.name])]) {
    const prompt = routingHintsPromptSection([shell, eligible], deferred);
    assert.match(prompt, /one lookup call MCP directly.*multiple IDs.*sd_tools\.batch_call/u);
    assert.match(prompt, /pubmed\.search.*\[PTC\]/u);
    assert.equal(prompt.includes("via tool_search"), deferred.size > 0);
  }
});
