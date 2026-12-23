// Copyright (C) 2026 Huawei Technologies Co., Ltd.
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, writeFile } from "node:fs/promises";
import type { ServerResponse } from "node:http";
import type { TestContext } from "node:test";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { CasStore } from "../../packages/cas/src/index.js";
import { builtinMcpSourcePlugins } from "../../packages/mcp-sources/src/plugin.js";
import type { ArtifactCandidate, McpInvocation, McpToolResult } from "../../packages/schema/src/index.js";
import { ownedHttp, sandboxedRunnerFixture } from "../../services/api/src/http.fixture.js";
import { cleanupTempDir } from "../../services/api/src/testing/temp-dir.js";
import { modelToolText } from "../helpers/swarm-model-result.fixture.js";
import { createTest } from "../support/tagged/compat.mjs";
import { swarmArtifactFixture, verifySwarmRuntime } from "./swarm-runtime.fixture.js";

const { test, before } = createTest(import.meta.url, {
  tags: ["category:st", "tier:l2", "os:linux", "arch:amd64", "arch:arm64", "model:mock", "swarm:required", "status:external", "fixture:sdk"],
});
before(verifySwarmRuntime);

const repo = fileURLToPath(new URL("../../", import.meta.url));
const execute = promisify(execFile);
const doi = "10.1101/2025.10.23.123456";
type Source = "pubmed" | "europe-pmc" | "biorxiv" | "medrxiv" | "arxiv";
type Provider = (url: URL, response: ServerResponse) => void;
const sources: Source[] = ["pubmed", "europe-pmc", "biorxiv", "medrxiv", "arxiv"];

function sendJson(response: ServerResponse, body: unknown, status = 200) {
  response.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
}

let gatewayPython: Promise<string> | undefined;
function prepareGateway() {
  return gatewayPython ??= (async () => {
    if (process.env.SCIENCE_ST_GATEWAY_PYTHON) return process.env.SCIENCE_ST_GATEWAY_PYTHON;
    const environment = resolve(repo, "services/gateway/.venv");
    await execute("uv", ["sync", "--project", "services/gateway", "--locked"], {
      cwd: repo, env: { ...process.env, UV_PROJECT_ENVIRONMENT: environment }, timeout: 180_000,
    });
    return resolve(environment, "bin/python");
  })();
}

async function setup(t: TestContext, reply: Provider) {
  const python = await prepareGateway();
  const calls: URL[] = [];
  const upstream = await ownedHttp((request, response) => {
    const url = new URL(request.url!, "http://127.0.0.1");
    calls.push(url);
    reply(url, response);
  });
  t.after(upstream.close);
  const directory = await mkdtemp(resolve(tmpdir(), "owned-swarm-literature-"));
  const configuration = resolve(directory, "sources.json");
  const extensions = resolve(directory, "extensions.json");
  const prior = process.env.SCIENCE_AGENT_EXTENSIONS_CONFIG_PATH;
  t.after(async () => {
    try {
      if (prior === undefined) delete process.env.SCIENCE_AGENT_EXTENSIONS_CONFIG_PATH;
      else process.env.SCIENCE_AGENT_EXTENSIONS_CONFIG_PATH = prior;
    } finally {
      await cleanupTempDir(directory, { label: "swarm-literature-wire dataDir" });
    }
  });
  await writeFile(configuration, JSON.stringify({ data_sources: {
    arxiv: { api_query: `${upstream.url}/arxiv`, article_template: "https://arxiv.org/abs/{identifier}",
      pdf_template: "https://arxiv.org/pdf/{identifier}" },
    ncbi: { eutils_esearch: `${upstream.url}/index`, eutils_esummary: `${upstream.url}/summary`, eutils_elink: `${upstream.url}/links`,
      pubmed_article_template: "https://pubmed.ncbi.nlm.nih.gov/{pmid}/" },
    europe_pmc: { search_api: `${upstream.url}/europe`, pmc_article_template: "https://europepmc.org/articles/{identifier}",
      article_template: "https://europepmc.org/article/{source}/{identifier}" },
    preprints: { details_by_range_template: `${upstream.url}/preprints/{server}/{start}/{end}/{cursor}`,
      details_by_doi_template: `${upstream.url}/preprints/{server}/doi/{doi}`,
      content_template: "https://www.{server}.org/content/{doi}v{version}",
      pdf_template: "https://www.{server}.org/content/{doi}v{version}.full.pdf" },
  } }));
  await writeFile(extensions, JSON.stringify({ mcpServers: { biomed: {
    command: python, args: ["-m", "sciencediscovery_gateway.public_biomed_mcp"], type: "stdio", enabled: true,
    env: { PYTHONPATH: resolve(repo, "services/gateway/src"), SCIENCE_AGENT_EXTERNAL_URLS_PATH: configuration,
      NO_PROXY: "127.0.0.1,localhost" },
  } } }));
  process.env.SCIENCE_AGENT_EXTENSIONS_CONFIG_PATH = extensions;
  // F16 (issue #1690): switching a Session to `always_allow` requires a provider
  // with a proven sandbox, so point the API at a Runner that reports one.
  const runner = await sandboxedRunnerFixture(t);
  const f = await swarmArtifactFixture(t, { runnerUrl: runner.url }, undefined, {
    mcpTransport: undefined,
    disabledConnectorPlugins: builtinMcpSourcePlugins.map(plugin => plugin.manifest.id)
      .filter(id => !sources.some(source => id === `connector.${source}`)),
  });
  const settings = await f.api.json(`/api/sessions/${f.sessionId}/settings`, { enabledConnectorIds: sources, semanticReviewEnabled: false });
  assert.equal(settings.status, 200, await settings.clone().text());
  const approvals = await f.api.json(`/api/sessions/${f.sessionId}`, { approvalMode: "always_allow" }, "PATCH");
  assert.equal(approvals.status, 200, await approvals.clone().text());
  const reload = await f.api.json("/api/mcp/sources/reload", {}, "POST");
  assert.equal(reload.status, 200, await reload.clone().text());
  const invoke = async (source: Source, tool: string, args: Record<string, unknown>, prompt: string) => {
    const id = `owned-literature-${f.modelRequests.length}`;
    f.planned.push({ id, name: `mcp__${source}__${tool}`, arguments: args });
    const run = await f.start(prompt);
    assert.equal((await f.settle(run)).status, "completed");
    assert.equal(f.planned.length, 0);
    const messages = f.modelRequests.at(-1)?.messages as Array<{ role: string; content: string; tool_call_id?: string }>;
    const receipt = messages?.find(row => row.role === "tool" && row.tool_call_id === id);
    assert.ok(receipt, `Missing ${source} ${tool} receipt for ${run.id}`);
    const response = await f.api.request(`/api/sessions/${f.sessionId}/mcp/invocations`);
    assert.equal(response.status, 200);
    const rows = (await response.json() as McpInvocation[]).filter(row => row.turnId === run.id && row.sourceId === source && row.toolId === tool);
    assert.equal(rows.length, 1, JSON.stringify(rows));
    return { output: await modelToolText(receipt.content), audit: rows[0]! };
  };
  const normalized = async (audit: McpInvocation) => {
    assert.ok(audit.normalizedResult);
    return JSON.parse((await new CasStore(f.api.config.dataDir).read(audit.normalizedResult.hash)).toString("utf8")) as McpToolResult;
  };
  const candidates = async () => {
    const response = await f.api.request(`/api/sessions/${f.sessionId}/mcp/artifact-candidates`);
    assert.equal(response.status, 200);
    return await response.json() as Array<{ candidate: ArtifactCandidate; invocationId: string }>;
  };
  return { calls, invoke, normalized, candidates };
}

type VisibleRecord = { id: string; title: string; contentScope: string; citation?: string; peerReviewStatus?: string; url?: string };
function result(output: string) {
  return JSON.parse(output) as {
    records?: VisibleRecord[];
    papers?: VisibleRecord[];
    candidates?: Array<{ candidateId: string; sourceRecordId: string; sourceUrl?: string }>;
    hasMore?: boolean;
    nextOffset?: number | null;
    warnings?: string[];
  };
}

function pubmed(response: ServerResponse, url: URL, id = "210") {
  if (url.pathname === "/index") sendJson(response, { esearchresult: { idlist: [id] } });
  else if (url.pathname === "/summary") sendJson(response, { result: { [id]: { title: "  Calibration standard μ \n", pubdate: "May 2024" } } });
  else sendJson(response, { error: "unexpected owned endpoint" }, 404);
}

test("PubMed metadata reaches Swarm with its primary citation and retains the untrusted audit snapshot", async t => {
  const f = await setup(t, (url, response) => pubmed(response, url));
  const query = 'precision + "calibration μ"';
  const { output, audit } = await f.invoke("pubmed", "search", { query, limit: 1 }, "Read the indexed calibration title and cite its metadata.");
  assert.deepEqual(f.calls.map(url => [url.pathname, url.searchParams.get("term") ?? url.searchParams.get("id")]), [["/index", query], ["/summary", "210"]]);
  const projected = result(output);
  const normalized = await f.normalized(audit);
  assert.equal(normalized.untrusted, true);
  assert.equal(projected.records?.length, 1);
  assert.equal(projected.records[0]?.title, "Calibration standard μ");
  assert.equal(projected.records[0]?.contentScope, "metadata");
  assert.equal(normalized.records[0]?.fullTextRetrieved, false);
  assert.match(output, /https:\/\/pubmed\.ncbi\.nlm\.nih\.gov\/210\//u);
  assert.equal(audit.status, "succeeded");
  assert.equal(audit.resultCount, 1);
  assert.ok(audit.rawResponse && audit.normalizedResult);
});

test("an empty PubMed index returns a successful zero-result Swarm receipt without requesting a summary", async t => {
  const f = await setup(t, (_url, response) => sendJson(response, { esearchresult: { idlist: [] } }));
  const { output, audit } = await f.invoke("pubmed", "search", { query: "unmatched calibration note" }, "Report whether the index contains this measurement.");
  assert.deepEqual(result(output).records, []);
  assert.deepEqual(f.calls.map(url => url.pathname), ["/index"]);
  assert.equal(audit.status, "succeeded");
  assert.equal(audit.resultCount, 0);
  assert.equal(audit.error, undefined);
});

test("a repeated PubMed lookup from another actual Swarm turn uses the public result cache with a distinct invocation receipt", async t => {
  const f = await setup(t, (url, response) => pubmed(response, url, "212"));
  const args = { query: "repeatable calibration reference", limit: 1 };
  const first = await f.invoke("pubmed", "search", args, "Read the calibration reference for the initial study.");
  const second = await f.invoke("pubmed", "search", args, "Read the identical calibration reference for a separate comparison.");
  assert.equal(result(first.output).records?.[0]?.id, "212");
  assert.deepEqual(result(second.output).records, result(first.output).records);
  assert.deepEqual(f.calls.map(url => url.pathname), ["/index", "/summary"]);
  assert.equal(first.audit.cache.hit, false);
  assert.equal(second.audit.cache.hit, true);
  assert.equal(first.audit.cache.key, second.audit.cache.key);
  assert.notEqual(first.audit.id, second.audit.id);
  assert.notEqual(first.audit.turnId, second.audit.turnId);
});

test("a Europe PMC abstract carries its canonical PMCID through Swarm without acquiring full-text status", async t => {
  const f = await setup(t, (_url, response) => {
    sendJson(response, { resultList: { result: [{ id: "113", pmcid: "pmc3141", source: "MED", title: "Paired calibration checks",
      abstractText: "The independent checks were in agreement.", firstPublicationDate: "2025-02-26" }] } });
  });
  const { output, audit } = await f.invoke("europe-pmc", "search", { query: "calibration & precision", limit: 2 }, "Summarize the supplied abstract and preserve its PMCID.");
  const record = result(output).records?.[0];
  assert.equal(record?.id, "PMC3141");
  assert.equal(record?.contentScope, "abstract");
  assert.equal((await f.normalized(audit)).records[0]?.fullTextRetrieved, false);
  assert.match(output, /The independent checks were in agreement\./u);
  assert.deepEqual(f.calls.map(url => url.pathname), ["/europe"]);
  assert.equal(f.calls[0]?.searchParams.get("resultType"), "core");
  assert.equal(f.calls[0]?.searchParams.get("pageSize"), "2");
  assert.equal(audit.status, "succeeded");
});

test("an unlinked PubMed identifier cannot manufacture a PDF candidate in Swarm", async t => {
  const f = await setup(t, (_url, response) => response.writeHead(200, { "content-type": "application/xml" })
    .end("<eLinkResult><LinkSet/></eLinkResult>"));
  const { output, audit } = await f.invoke("pubmed", "prepare_paper_download", { identifier: "9987" }, "Resolve the paper only if there is a linked open-access PDF.");
  assert.match(output, /no linked open-access PMC record/u);
  assert.deepEqual(f.calls.map(url => [url.pathname, url.searchParams.get("id")]), [["/links", "9987"]]);
  assert.equal(audit.status, "failed");
  assert.equal(audit.resultCount, 0);
  assert.equal(audit.normalizedResult, undefined);
  assert.deepEqual(await f.candidates(), []);
});

function preprints(response: ServerResponse) {
  sendJson(response, { messages: [{ status: "ok" }], collection: ["2", "10"].map(version => ({ doi, version,
    title: `Calibration review v${version}`, abstract: "Replication details", date: "2025-10-23" })) });
}

test("bioRxiv prepares the numerically latest advertised revision for Swarm without downloading the article", async t => {
  const f = await setup(t, (_url, response) => preprints(response));
  const { output, audit } = await f.invoke("biorxiv", "prepare_paper_download", { doi }, "Identify the latest version available for the calibration preprint.");
  const candidate = result(output).candidates?.[0];
  assert.equal(candidate?.sourceRecordId, doi);
  assert.equal(candidate?.sourceUrl, undefined);
  const [catalogued] = await f.candidates();
  assert.equal(catalogued?.invocationId, audit.id);
  assert.equal(catalogued?.candidate.id, candidate?.candidateId);
  assert.equal(catalogued?.candidate.sourceUrl, `https://www.biorxiv.org/content/${doi}v10.full.pdf`);
  assert.deepEqual(f.calls.map(url => url.pathname), [`/preprints/biorxiv/doi/${doi}`]);
  assert.equal(audit.status, "succeeded");
  assert.match(output, /has not been downloaded or read/u);
});

test("a missing medRxiv revision yields a distinct failed Swarm audit and leaves an explicit valid revision usable", async t => {
  const f = await setup(t, (_url, response) => preprints(response));
  const absent = await f.invoke("medrxiv", "prepare_paper_download", { doi, version: 4 }, "Check whether revision four of the preprint is available.");
  assert.match(absent.output, /does not provide version 4/u);
  assert.equal(absent.audit.status, "failed");
  const chosen = await f.invoke("medrxiv", "prepare_paper_download", { doi, version: 2 }, "Prepare the independently verified revision two.");
  assert.equal(result(chosen.output).candidates?.[0]?.candidateId, `medrxiv:${doi}:v2:pdf`);
  const catalogued = await f.candidates();
  assert.equal(catalogued.length, 1);
  assert.equal(catalogued[0]?.invocationId, chosen.audit.id);
  assert.equal(catalogued[0]?.candidate.sourceUrl, `https://www.medrxiv.org/content/${doi}v2.full.pdf`);
  assert.equal(chosen.audit.status, "succeeded");
  assert.deepEqual(f.calls.map(url => url.pathname), Array(2).fill(`/preprints/medrxiv/doi/${doi}`));
});

function atom(response: ServerResponse, total: number, entries: string[]) {
  const records = entries.map(id => `<entry><id>http://arxiv.org/abs/${id}</id><title>Optical calibration ${id}</title>`
    + `<summary>Comparing stable reference readings for ${id}.</summary><published>2025-12-01T00:00:00Z</published></entry>`).join("");
  response.writeHead(200, { "content-type": "application/atom+xml" }).end(
    `<feed xmlns="http://www.w3.org/2005/Atom" xmlns:opensearch="http://a9.com/-/spec/opensearch/1.1/"><opensearch:totalResults>${total}</opensearch:totalResults>${records}</feed>`,
  );
}

test("Swarm can follow the arXiv next-offset receipt to an independent final result page", async t => {
  const f = await setup(t, (url, response) => atom(response, 2, [url.searchParams.get("start") === "0" ? "2512.00011v2" : "2512.00012v1"]));
  const first = await f.invoke("arxiv", "search", { query: "optical calibration", offset: 0, limit: 1 }, "Search for the first optical calibration preprint.");
  const page = result(first.output);
  assert.equal(page.hasMore, true);
  assert.equal(page.nextOffset, 1);
  assert.equal(page.papers?.[0]?.id, "2512.00011v2");
  const second = await f.invoke("arxiv", "search", { query: "optical calibration", offset: page.nextOffset, limit: 1 }, "Request the next page of optical calibration preprints.");
  assert.equal(result(second.output).hasMore, false);
  assert.equal(result(second.output).nextOffset, null);
  assert.equal(result(second.output).papers?.[0]?.id, "2512.00012v1");
  assert.deepEqual(f.calls.map(url => [url.pathname, url.searchParams.get("search_query"), url.searchParams.get("start")]),
    [["/arxiv", "all:optical calibration", "0"], ["/arxiv", "all:optical calibration", "1"]]);
  assert.notEqual(first.audit.cache.key, second.audit.cache.key);
});

test("a version-qualified arXiv abstract keeps the submitted version and preprint status at the Swarm boundary", async t => {
  const id = "2512.00021v3";
  const f = await setup(t, (_url, response) => atom(response, 1, [id]));
  const { output, audit } = await f.invoke("arxiv", "get_paper", { identifier: id }, "Read exactly the third submitted abstract.");
  const paper = result(output).papers?.[0];
  assert.deepEqual(f.calls.map(url => [url.pathname, url.searchParams.get("id_list")]), [["/arxiv", id]]);
  assert.equal(paper?.id, id);
  assert.equal(paper?.peerReviewStatus, "preprint");
  assert.equal(paper?.url, `https://arxiv.org/abs/${id}`);
  assert.equal(paper?.contentScope, "abstract");
  assert.match(output, /Comparing stable reference readings/u);
  assert.equal(audit.resultCount, 1);
});

test("an absent arXiv paper gives a Swarm not-found diagnostic distinct from an empty search page", async t => {
  const id = "2512.00099v1";
  const f = await setup(t, (_url, response) => atom(response, 0, []));
  const lookup = await f.invoke("arxiv", "get_paper", { identifier: id }, "Check whether the exact record was released.");
  assert.match(lookup.output, /arXiv record 2512\.00099v1 was not found/u);
  assert.equal(lookup.audit.status, "failed");
  const search = await f.invoke("arxiv", "search", { query: `id:${id}`, limit: 1 }, "Search the index to see whether another result is available.");
  assert.deepEqual(result(search.output).papers, []);
  assert.equal(result(search.output).hasMore, false);
  assert.equal(search.audit.status, "succeeded");
  assert.deepEqual(f.calls.map(url => [url.searchParams.get("id_list"), url.searchParams.get("search_query")]), [[id, null], [null, `id:${id}`]]);
});

test("a Europe PMC record without a PMCID reaches Swarm with the originating index identity and metadata scope", async t => {
  const f = await setup(t, (_url, response) => sendJson(response, { resultList: { result: [
    { id: "821", source: "med", title: " An instrument data note " }, { source: "MED", title: "Candidate without an identifier" },
  ] } }));
  const { output, audit } = await f.invoke("europe-pmc", "search", { query: "instrument data note" }, "Return the original indexed identity of the metadata-only note.");
  assert.equal(result(output).records?.length, 1);
  assert.equal(result(output).records?.[0]?.id, "821");
  assert.equal(result(output).records?.[0]?.url, "https://europepmc.org/article/MED/821");
  assert.equal(result(output).records?.[0]?.contentScope, "metadata");
  assert.doesNotMatch(output, /Candidate without an identifier/u);
  assert.equal(audit.resultCount, 1);
});

test("a bioRxiv empty window remains a successful bounded Swarm search with the requested category", async t => {
  const f = await setup(t, (_url, response) => sendJson(response, { messages: [{ status: "no posts found" }], collection: [] }));
  const { output, audit } = await f.invoke("biorxiv", "search_preprints", { query: "instrument calibration", days: 1, category: "scientific communication" },
    "Search today's preprints for the instruments described in this category.");
  assert.deepEqual(result(output).records, []);
  assert.match(output, /no preprints published/iu);
  assert.equal(audit.status, "succeeded");
  assert.equal(f.calls.length, 1);
  const path = f.calls[0]!.pathname.split("/");
  assert.equal(path[2], "biorxiv");
  assert.equal(path[3], path[4]);
  assert.equal(path[5], "0");
  assert.equal(f.calls[0]?.searchParams.get("category"), "scientific communication");
});

test("a medRxiv HTTP success with a rejected window becomes a failed Swarm audit instead of a zero-result receipt", async t => {
  const f = await setup(t, (_url, response) => sendJson(response, { messages: [{ status: "unsupported category" }], collection: [] }));
  const { output, audit } = await f.invoke("medrxiv", "search_preprints", { query: "calibration", category: "owned rejected category" }, "Check whether the requested bibliography category is accepted.");
  assert.match(output, /medrxiv rejected the preprint request: unsupported category/u);
  assert.equal(audit.status, "failed");
  assert.equal(audit.normalizedResult, undefined);
  assert.equal(f.calls[0]?.searchParams.get("category"), "owned rejected category");
});

test("changing the PubMed limit forces a separate upstream request even within the same Swarm session", async t => {
  const f = await setup(t, (url, response) => {
    if (url.pathname === "/index") sendJson(response, { esearchresult: { idlist: ["101", "102"] } });
    else sendJson(response, { result: { "101": { title: "First calibration record" }, "102": { title: "Second calibration record" } } });
  });
  const query = "instrument calibration evidence";
  const narrow = await f.invoke("pubmed", "search", { query, limit: 1 }, "Return only the strongest indexed observation.");
  const broad = await f.invoke("pubmed", "search", { query, limit: 2 }, "Compare the top two indexed observations.");
  assert.deepEqual(result(narrow.output).records?.map(row => row.id), ["101"]);
  assert.deepEqual(result(broad.output).records?.map(row => row.id), ["101", "102"]);
  assert.deepEqual(f.calls.map(url => [url.pathname, url.searchParams.get("retmax") ?? url.searchParams.get("id")]),
    [["/index", "1"], ["/summary", "101"], ["/index", "2"], ["/summary", "101,102"]]);
  assert.equal(broad.audit.cache.hit, false);
  assert.notEqual(narrow.audit.cache.key, broad.audit.cache.key);
});
