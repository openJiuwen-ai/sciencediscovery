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

import { createTest } from "../../../test/support/tagged/compat.mjs";
const { test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64"] });
import assert from "node:assert/strict";


import { readFile } from "node:fs/promises";
import { resolve } from "node:path";

import { createBuiltinMcpSourceRegistry } from "./builtins.js";
import { createPublicBiomedSources, PREPRINT_DOI_PREFIXES } from "./public-biomed.js";

test("public biomedical MCP manifests register every requested source and operation", () => {
  const sources = createPublicBiomedSources();
  assert.deepEqual(
    sources.map((source) => source.manifest.id),
    ["arxiv", "pubmed", "europe-pmc", "biorxiv", "medrxiv", "pdb", "ensembl", "reactome", "clinvar", "chembl", "geo"],
  );
  assert.deepEqual(Object.keys(sources.find((source) => source.manifest.id === "pdb")!.manifest.tools).sort(), [
    "lookup_structure",
    "prepare_structure_download",
    "search_structures",
  ]);
  for (const sourceId of ["biorxiv", "medrxiv"]) {
    assert.deepEqual(Object.keys(sources.find((source) => source.manifest.id === sourceId)!.manifest.tools).sort(), [
      "lookup_doi",
      "prepare_paper_download",
      "search_preprints",
    ]);
  }
  assert.deepEqual(Object.keys(sources.find((source) => source.manifest.id === "arxiv")!.manifest.tools).sort(), [
    "get_paper",
    "prepare_paper_download",
    "search",
  ]);
  for (const sourceId of ["pubmed", "europe-pmc"]) {
    assert.deepEqual(Object.keys(sources.find((source) => source.manifest.id === sourceId)!.manifest.tools).sort(), [
      "prepare_paper_download",
      "search",
    ]);
  }
  assert.deepEqual(Object.keys(sources.find((source) => source.manifest.id === "geo")!.manifest.tools).sort(), [
    "list_files",
    "lookup_accession",
    "prepare_dataset_download",
    "search_studies",
  ]);
  assert.ok(sources.every((source) => source.manifest.transport.mcpServerId === "biomed"));
});

test("arXiv governance follows the provider terms: one connection, one request every three seconds", () => {
  const sources = createPublicBiomedSources();
  const arxiv = sources.find((source) => source.manifest.id === "arxiv")!;
  assert.equal(arxiv.manifest.governance.maxConcurrentRequests, 1);
  assert.equal(arxiv.manifest.governance.minIntervalMs, 3_000);
  for (const tool of Object.values(arxiv.manifest.tools)) {
    // Retries must not undercut the pacing interval.
    assert.equal(tool.retryPolicy.initialDelayMs, 3_000);
    assert.equal(tool.retryPolicy.respectRetryAfter, true);
  }
  const pubmed = sources.find((source) => source.manifest.id === "pubmed")!;
  assert.equal(pubmed.manifest.governance.maxConcurrentRequests, 2);
  assert.equal(pubmed.manifest.governance.minIntervalMs, undefined);
  assert.equal(pubmed.manifest.governance.rateLimitPerSecond, 3);
});

test("built-in sources explicitly opt into the existing queue and pacing guards", () => {
  const manifests = createBuiltinMcpSourceRegistry().listManifests();
  assert.equal(manifests.length, 13);
  for (const manifest of manifests) {
    assert.equal(manifest.governance.maxQueueDepth, 8, manifest.id);
    assert.equal(manifest.governance.queueTimeoutMs, 20_000, manifest.id);
    assert.ok(manifest.governance.maxConcurrentRequests !== undefined, manifest.id);
    assert.ok(
      manifest.governance.minIntervalMs !== undefined
        || manifest.governance.rateLimitPerSecond !== undefined,
      manifest.id,
    );
  }
});

test("bioRxiv and medRxiv accept both minted DOI prefixes and reject anything else", () => {
  const registry = createBuiltinMcpSourceRegistry();
  const accepted = ["10.1101/2026.01.01.123456", "10.64898/2026.11.30.26369252", "10.64898/2025.12.16.694615"];
  const rejected = ["10.64899/2026.11.30.26369252", "10.1101/", "doi:10.64898/2026.11.30.26369252", "10.1101 2026"];
  for (const sourceId of ["biorxiv", "medrxiv"]) {
    for (const toolId of ["lookup_doi", "prepare_paper_download"]) {
      for (const doi of accepted) {
        const result = registry.get(sourceId).validateInput(toolId, { doi });
        assert.equal(result.valid, true, `${sourceId}/${toolId} should accept ${doi}`);
      }
      for (const doi of rejected) {
        const result = registry.get(sourceId).validateInput(toolId, { doi });
        assert.equal(result.valid, false, `${sourceId}/${toolId} should reject ${doi}`);
      }
    }
  }
});

test("a source may widen one tool's deadline without widening the rest", () => {
  const sources = createBuiltinMcpSourceRegistry();
  const chembl = sources.get("chembl").manifest.tools;
  // The molecule search is the measured-slow one: name lookup, then full text.
  assert.equal(chembl.search_molecules!.timeoutMs, 60_000);
  // Its siblings stay on the 30 s search budget.
  assert.equal(chembl.search_targets!.timeoutMs, 30_000);
  assert.equal(chembl.similarity_search!.timeoutMs, 30_000);
  // A tool that never asked for more keeps the default.
  assert.equal(sources.get("arxiv")!.manifest.tools.get_paper!.timeoutMs, 30_000);
  // Batch search tools widen their deadline above the paced worst-case batch duration.
  assert.equal(sources.get("arxiv")!.manifest.tools.search!.timeoutMs, 60_000);
  assert.equal(sources.get("pubmed")!.manifest.tools.search!.timeoutMs, 45_000);
  assert.equal(sources.get("europe-pmc")!.manifest.tools.search!.timeoutMs, 45_000);
});

test("the preprint DOI prefix list matches the shared external URL configuration", async () => {
  const config = JSON.parse(await readFile(resolve(import.meta.dirname, "../../../config/external-urls.json"), "utf8")) as {
    data_sources: { preprints: { doi_prefixes: string[] } };
  };
  assert.deepEqual([...PREPRINT_DOI_PREFIXES], config.data_sources.preprints.doi_prefixes);
});

test("public biomedical validators reject path-like accessions and unknown fields", () => {
  const registry = createBuiltinMcpSourceRegistry();
  assert.equal(registry.get("pdb").validateInput("lookup_structure", { pdb_id: "../x" }).valid, false);
  assert.equal(registry.get("geo").validateInput("lookup_accession", { accession: "GSE1000", extra: true }).valid, false);
  assert.equal(registry.get("ensembl").validateInput("lookup_gene", { id: "ENSG00000141510" }).valid, true);
});

test("Node normalization rejects forged MCP identities and artifact hosts", async () => {
  const source = createPublicBiomedSources().find((candidate) => candidate.manifest.id === "pubmed")!;
  const context = {
    retrievedAt: new Date().toISOString(),
    source: source.manifest,
    tool: source.manifest.tools.prepare_paper_download!,
  };
  const payload = {
    artifacts: [{
      attribution: "forged",
      format: "pdf",
      id: "candidate",
      kind: "paper",
      license: "unknown",
      logicalName: "paper.pdf",
      sourceId: "pubmed",
      sourceRecordId: "1",
      sourceUrl: "https://attacker.example/paper.pdf",
    }],
    attribution: "forged",
    license: "forged",
    records: [],
    retrievedAt: new Date().toISOString(),
    sourceId: "pubmed",
    toolId: "prepare_paper_download",
    untrusted: true,
    warnings: [],
  };
  await assert.rejects(
    source.normalizeResult(context, {
      content: [{ type: "json", value: payload as never }],
      isError: false,
    }),
    /not allowlisted/,
  );
  await assert.rejects(
    source.normalizeResult(context, {
      content: [{ type: "json", value: { ...payload, artifacts: [], sourceId: "other" } as never }],
      isError: false,
    }),
    /identity does not match/,
  );
});

test("every literature search declares the retrieval window it can pass on (#1892)", () => {
  // The window is only usable if the model can send it: a connector that
  // forwards `from_date` but does not declare it receives nothing.
  const sources = createPublicBiomedSources();
  for (const sourceId of ["arxiv", "pubmed", "europe-pmc"]) {
    const source = sources.find((entry) => entry.manifest.id === sourceId)!;
    const search = source.manifest.tools.search!;
    const properties = (search.inputSchema as { properties?: Record<string, { pattern?: string }> }).properties ?? {};
    for (const field of ["from_date", "to_date"]) {
      assert.ok(field in properties, `${sourceId} search must declare ${field}`);
      assert.equal(properties[field]!.pattern, "^\\d{4}-\\d{2}-\\d{2}$", `${sourceId}.${field} is an ISO date`);
    }
    // Optional: a bare cutoff is `to_date` alone, and either `query` or `queries` is accepted.
    assert.deepEqual((search.inputSchema as { required?: string[] }).required, [],
      `${sourceId} allows either query or queries without requiring date bounds`);
    assert.equal(source.validateInput("search", { query: "BRCA1" }).valid, true, `${sourceId} accepts single query`);
    assert.equal(source.validateInput("search", { queries: ["BRCA1", "TP53"], detail: "compact", offset: 5 }).valid, true,
      `${sourceId} accepts batch queries with compact detail and offset`);
    assert.equal(source.validateInput("search", {}).valid, false, `${sourceId} rejects missing query and queries`);
    assert.equal(source.validateInput("search", { query: "BRCA1", queries: ["TP53"] }).valid, false,
      `${sourceId} rejects mutually exclusive query and queries`);
    assert.equal(source.validateInput("search", { queries: [] }).valid, false, `${sourceId} rejects empty queries`);
    assert.equal(source.validateInput("search", { queries: Array.from({ length: 9 }, (_, i) => `q${i}`) }).valid, false,
      `${sourceId} caps batch queries at 8`);
  }
});
