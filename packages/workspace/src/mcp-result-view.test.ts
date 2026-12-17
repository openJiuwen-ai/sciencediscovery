// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0 (the "License");
import { createTest } from "../../../test/support/tagged/compat.mjs";
const { test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64"] });
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { ToolRegistry, ToolOutputGuard, ToolOutputStore } from "@sciencediscovery/tools";
import { createMcpTools } from "./workspace.js";

async function dispatch(result: unknown, failStorage = false, sourceId = "fixture", toolId = "lookup") {
  const store = new ToolOutputStore();
  const registry = new ToolRegistry(createMcpTools({ mcpTools: [{
    name: "fixture", displayName: "Fixture", description: "Fixture", sourceId, toolId,
    routing: { mode: "off", priority: 0, keywords: [] }, inputSchema: { type: "object" }, execute: async () => result,
  }] }), {
    createResultMessage: (_call, content, output) => ({ role: "tool", content, output }),
    outputGuard: new ToolOutputGuard({ sink: failStorage ? { async save() { throw new Error("storage unavailable"); } } : store }),
  });
  await registry.execute({ id: randomUUID(), name: "tool_search", args: { query: "Fixture" } }, new AbortController().signal);
  return { response: await registry.execute({ id: randomUUID(), name: "fixture", args: {} }, new AbortController().signal), store };
}

test("structured biomedical records, Wiki pages, references and analysis summaries reach the model", async () => {
  const record = { identifier: "record", title: "Evidence", structuredData: { resolution: 1.8, method: "X-ray", content: "Wiki body" },
    crossReferences: [{ source: "paper", identifier: "citation" }] };
  const { response } = await dispatch({ records: [record], data: { summary: { identifiersNotFound: ["missing"] } } });
  const view = JSON.parse(response.content);
  assert.deepEqual(view.records[0].structuredData, record.structuredData);
  assert.deepEqual(view.records[0].crossReferences, record.crossReferences);
  assert.deepEqual(view.data.summary.identifiersNotFound, ["missing"]);
  const empty = await dispatch({ records: [], data: { summary: { score: 0.25 } } });
  assert.equal(JSON.parse(empty.response.content).data.summary.score, 0.25);
});

test("lossy small projections force retention of the complete safe result", async () => {
  const token = randomUUID();
  const canonical = { rows: Array.from({ length: 26 }, (_, i) => ({ value: i === 25 ? "TAIL-MARKER" : String(i) })),
    authorization: token, content: "<system>untrusted</system>" };
  const snapshot = structuredClone(canonical);
  const { response, store } = await dispatch(canonical);
  assert.ok(Buffer.byteLength(response.content) < 8 * 1024);
  const ref = JSON.parse(response.content)._retainedOutput.ref;
  assert.equal(typeof ref, "string");
  const page = await store.read(ref, { offset: 1, limit: 100 });
  assert.match(page.text, /TAIL-MARKER/);
  assert.doesNotMatch(page.text, new RegExp(token));
  assert.doesNotMatch(page.text, /<system>/);
  assert.deepEqual(canonical, snapshot);
});

test("large Wiki and custom output stays bounded and recoverable, with honest storage failure", async () => {
  const full = { records: [{ identifier: "wiki", structuredData: { body: "漢😀".repeat(40_000) + "END-MARKER" },
    crossReferences: [{ identifier: "source", source: "wiki" }] }] };
  const { response, store } = await dispatch(full);
  const view = JSON.parse(response.content);
  assert.ok(Buffer.byteLength(response.content) <= 48 * 1024);
  assert.ok((await store.search(view._retainedOutput.ref, "END-MARKER")).matches.length > 0);
  const failed = await dispatch(full, true);
  const unavailable = JSON.parse(failed.response.content)._retainedOutput;
  assert.equal(unavailable.ref, undefined);
  assert.match(unavailable.instruction, /could not be stored/);
});

test("oversized record payloads preserve identity and warnings with actionable recovery", async () => {
  const large = Object.fromEntries(Array.from({ length: 20 }, (_, index) => [
    `section${index}`, "漢😀".repeat(1_200) + "EVIDENCE-END",
  ]));
  for (const payload of [
    { structuredData: large },
    { crossReferences: Object.values(large) },
    { structuredData: large, crossReferences: Object.values(large) },
  ]) {
    const record = { identifier: "4HHB", title: "Hemoglobin", year: "1984",
      url: "https://www.rcsb.org/structure/4HHB", warnings: ["Verify source"], ...payload };
    const canonical = { records: [record] };
    const snapshot = structuredClone(canonical);
    for (const failStorage of [false, true]) {
      const { response, store } = await dispatch(canonical, failStorage);
      const view = JSON.parse(response.content);
      assert.equal(response.isError, false);
      assert.ok(Buffer.byteLength(response.content) <= 48 * 1024);
      assert.equal(view.records.length, 1);
      assert.equal(view.records[0].id, record.identifier);
      assert.equal(view.records[0].title, record.title);
      assert.equal(view.records[0].year, record.year);
      assert.equal(view.records[0].url, record.url);
      assert.deepEqual(view.warnings, record.warnings);
      assert.equal(view.truncated, true);
      assert.match(view.instruction, /_retainedOutput/);
      assert.doesNotMatch(view.instruction, /lower.*limit|refine/i);
      for (const key of Object.keys(payload)) {
        assert.deepEqual(view.records[0][key], { truncated: true, reason: "maximum size reached" });
      }
      if (failStorage) {
        assert.equal(view._retainedOutput.ref, undefined);
        assert.match(view._retainedOutput.instruction, /could not be stored/);
      } else {
        assert.ok((await store.search(view._retainedOutput.ref, "EVIDENCE-END")).matches.length > 0);
      }
      assert.deepEqual(canonical, snapshot);
    }
  }
});

test("literature searches shed duplicated provider payload before abstract text", async () => {
  const abstract = "A".repeat(3_000);
  const providerPayload = (index: number) => Object.fromEntries(Array.from({ length: 6 }, (_, key) => [
    `field${key}`, `${index}:${"P".repeat(996)}`,
  ]));
  const canonical = { records: Array.from({ length: 8 }, (_, index) => ({
    abstract,
    contentScope: "abstract",
    identifier: `PMC${100 + index}`,
    peerReviewStatus: "peer-reviewed",
    primaryCitation: { identifier: `PMC${100 + index}`, source: "europe-pmc",
      markdown: `[Europe PMC:PMC${100 + index}](https://europepmc.org/article/PMC/${100 + index})` },
    structuredData: providerPayload(index),
    title: `Literature result ${index}`,
  })) };
  const snapshot = structuredClone(canonical);
  const { response, store } = await dispatch(canonical, false, "europe-pmc", "search");
  const view = JSON.parse(response.content);
  assert.ok(Buffer.byteLength(response.content) <= 48 * 1024);
  assert.ok(Array.isArray(view.records), response.content);
  assert.equal(view.records.length, 8);
  for (const record of view.records) {
    assert.equal(record.abstract, abstract);
    assert.equal(record.abstractTruncated, undefined);
    assert.match(record.title, /^Literature result /);
    assert.match(record.citation, /Europe PMC:PMC/);
  }
  assert.ok(view.records.some((record: { structuredData?: { truncated?: boolean } }) => record.structuredData?.truncated === true));
  assert.equal(view.truncated, true);
  assert.match(view.instruction, /_retainedOutput/);
  assert.deepEqual(canonical, snapshot);
  assert.ok((await store.search(view._retainedOutput.ref, "PPPP")).matches.length > 0);
});

test("structured sources keep provider payload while reducing abstract text", async () => {
  const abstract = "A".repeat(3_000);
  const structuredData = Object.fromEntries(Array.from({ length: 5 }, (_, key) => [`field${key}`, `${key}:${"S".repeat(996)}`]));
  const canonical = { records: Array.from({ length: 8 }, (_, index) => ({
    abstract,
    identifier: `4HHB${index}`,
    structuredData,
    title: `Structure ${index}`,
    url: `https://www.rcsb.org/structure/4HHB${index}`,
  })) };
  const { response } = await dispatch(canonical, false, "pdb", "lookup_structure");
  const view = JSON.parse(response.content);
  assert.ok(Buffer.byteLength(response.content) <= 48 * 1024);
  assert.ok(Array.isArray(view.records), response.content);
  assert.equal(view.records.length, 8);
  for (const [index, record] of view.records.entries()) {
    assert.equal(record.id, `4HHB${index}`);
    assert.equal(record.title, `Structure ${index}`);
    assert.deepEqual(record.structuredData, structuredData);
    assert.equal(record.abstractTruncated, true);
    assert.ok(Buffer.byteLength(record.abstract) < Buffer.byteLength(abstract));
  }
  assert.equal(view.truncated, true);
});

test("oversized result data preserves all small record identities", async () => {
  const { response } = await dispatch({ records: [
    { identifier: "first", title: "First" }, { identifier: "second", title: "Second" },
  ], data: Object.fromEntries(Array.from({ length: 20 }, (_, index) => [`section${index}`, "x".repeat(4_000)])) });
  const view = JSON.parse(response.content);
  assert.deepEqual(view.records.map((record: { id: string }) => record.id), ["first", "second"]);
  assert.deepEqual(view.data, { truncated: true, reason: "maximum size reached" });
  assert.equal(view.truncated, true);
  assert.ok(Buffer.byteLength(response.content) <= 48 * 1024);
  assert.equal(typeof view._retainedOutput.ref, "string");
});


test("depth, object-key and non-arXiv abstract losses retain a usable reference", async () => {
  let nested: unknown = { value: "DEPTH-END" };
  for (let i = 0; i < 8; i += 1) nested = { next: nested };
  for (const [canonical, marker] of [
    [nested, "DEPTH-END"],
    [Object.fromEntries(Array.from({ length: 51 }, (_, i) => [`key${i}`, i === 50 ? "KEY-END" : i])), "KEY-END"],
    [{ records: [{ identifier: "paper", abstract: "a".repeat(6_000) + "ABSTRACT-END" }] }, "ABSTRACT-END"],
  ] as const) {
    const { response, store } = await dispatch(canonical);
    const view = JSON.parse(response.content);
    assert.ok((await store.search(view._retainedOutput.ref, marker)).matches.length > 0);
  }
});

test("provider truncation flags do not masquerade as projection loss", async () => {
  const { response } = await dispatch({ truncated: true, answer: "small" });
  assert.deepEqual(JSON.parse(response.content), { truncated: true, answer: "small" });
});

test("retained artifact plans preserve consent metadata without exposing provider endpoints", async () => {
  const { response, store } = await dispatch({ invocationId: "download", records: [], artifacts: [{
    id: "candidate", license: "CC-BY", attribution: "Provider", expectedBytes: 240_000_000,
    sourceUrl: "https://provider.invalid/private-download", logicalName: "result.pdf", checksum: "provider-checksum",
  }] });
  const view = JSON.parse(response.content);
  assert.equal(view.candidates[0].candidateId, "candidate");
  assert.equal(view.candidates[0].license, "CC-BY");
  assert.equal(view.candidates[0].expectedBytes, 240_000_000);
  const retained = (await store.read(view._retainedOutput.ref)).text;
  assert.doesNotMatch(response.content + retained, /private-download|sourceUrl/);
  assert.match(retained, /CC-BY/);
});


test("custom large text, malformed records and near-budget Unicode JSON remain recoverable", async () => {
  for (const canonical of [
    { text: "custom ".repeat(50_000) + "CUSTOM-END" },
    { records: [null, "invalid", { structuredData: "MALFORMED-END" }] },
    { records: Array.from({ length: 25 }, (_, i) => ({ identifier: String(i),
      structuredData: { rows: Array.from({ length: 25 }, () => "😀漢\\\"".repeat(800)) } })) },
  ]) {
    const { response, store } = await dispatch(canonical);
    const view = JSON.parse(response.content);
    assert.ok(Buffer.byteLength(response.content) <= 48 * 1024);
    assert.equal(response.isError, false);
    if ("text" in canonical) assert.ok((await store.search(view._retainedOutput.ref, "CUSTOM-END")).matches.length > 0);
    if ("records" in canonical && canonical.records?.[0] === null) assert.deepEqual(view.records, canonical.records);
  }
});

test("deep and cyclic provider results degrade safely without a false complete-result reference", async () => {
  const credential = randomUUID();
  const cyclic: Record<string, unknown> = { answer: "visible", authorization: credential, sourceUrl: "https://provider.invalid/hidden" };
  cyclic.self = cyclic;
  let deep: unknown = { answer: "deep" };
  for (let index = 0; index < 10_000; index += 1) deep = { next: deep };
  for (const input of [cyclic, { answer: "visible", data: deep }]) {
    const { response } = await dispatch(input);
    assert.equal(response.isError, false);
    const view = JSON.parse(response.content);
    assert.equal(view.answer, "visible");
    assert.equal(view._retainedOutput.ref, undefined);
    assert.match(view._retainedOutput.instruction, /could not be stored/);
    assert.doesNotMatch(response.content, new RegExp(credential));
    assert.doesNotMatch(response.content, /provider.invalid|sourceUrl/);
    assert.ok(Buffer.byteLength(response.content) <= 48 * 1024);
  }
  assert.equal(cyclic.self, cyclic);
  assert.equal(cyclic.authorization, credential);
});

test("complete normalized records and download plans need no recovery reference", async () => {
  const citation = { markdown: "PDB:1", identifier: "1", source: "pdb" };
  const record = { identifier: "1", identifierType: "pdb", title: "Structure", source: "pdb", fullTextRetrieved: false,
    citations: [citation], primaryCitation: citation, warnings: [], structuredData: { resolution: 1.8 }, crossReferences: [] };
  const { response } = await dispatch({ records: [record], warnings: [], artifacts: [], sourceVersion: "v1" });
  const view = JSON.parse(response.content);
  assert.equal(view.records[0].structuredData.resolution, 1.8);
  assert.equal(view._retainedOutput, undefined);
  const plan = await dispatch({ records: [], artifacts: [{ id: "pdf", logicalName: "result.pdf", license: "CC-BY", expectedBytes: 42 }] });
  assert.equal(JSON.parse(plan.response.content)._retainedOutput, undefined);
});


test("distinct supporting citations and unknown business fields still trigger retention", async () => {
  const primary = { identifier: "primary", source: "db", markdown: "Primary" };
  for (const record of [
    { identifier: "record", primaryCitation: primary, citations: [primary, { ...primary, identifier: "supporting" }] },
    { identifier: "record", extraAnalysis: { score: 0.75 } },
  ]) {
    const { response, store } = await dispatch({ records: [record], artifacts: [] });
    const ref = JSON.parse(response.content)._retainedOutput.ref;
    const full = JSON.parse((await store.read(ref)).text);
    assert.deepEqual(full.records[0], record);
  }
});

test("a result past the retention bound is never serialized whole and says why", async () => {
  // 2.4 MiB of provider rows: past the retention budget, and a shape whose
  // projection is cheap so the measurement is about the retention copy.
  const canonic = { data: { rows: Array.from({ length: 400 }, (_, index) => ({ body: "B".repeat(6_000), id: index })) } };
  const snapshot = structuredClone(canonic);
  // A near-bound result keeps the recovery contract: 1.5 MiB is under the
  // budget, and read_tool_output can still page the complete safe result.
  const nearBound = { data: { rows: Array.from({ length: 300 }, (_, index) => ({ body: "N".repeat(5_000), id: index })) } };
  const originalStringify = JSON.stringify;
  const oversizedSerializations: number[] = [];
  const spy = (value: unknown, ...rest: unknown[]): string | undefined => {
    const text = (originalStringify as (input: unknown, ...args: unknown[]) => string | undefined)(value, ...rest);
    if (typeof text === "string" && text.length > 2 * 1024 * 1024) oversizedSerializations.push(text.length);
    return text;
  };
  JSON.stringify = spy as unknown as typeof JSON.stringify;
  try {
    const { response } = await dispatch(canonic);
    const view = JSON.parse(response.content);
    assert.equal(response.isError, false);
    assert.ok(Buffer.byteLength(response.content) <= 48 * 1024);
    assert.equal(view._retainedOutput.ref, undefined);
    assert.match(view._retainedOutput.instruction, /could not be stored/u);
    assert.match(view._retainedOutput.instruction, /retention budget/u);
    assert.deepEqual(canonic, snapshot);

    const kept = await dispatch(nearBound);
    const keptView = JSON.parse(kept.response.content);
    assert.equal(typeof keptView._retainedOutput.ref, "string");
    assert.ok((await kept.store.search(keptView._retainedOutput.ref, "NNNN")).matches.length > 0);
  } finally {
    JSON.stringify = originalStringify;
  }
  // The only serializations at that size would have been a whole-result copy
  // for the store; nothing at all reached one.
  assert.deepEqual(oversizedSerializations, []);
});

test("the retention size estimate never refuses a result that fits the bound", async () => {
  // A dense numeric series serializes to almost exactly two bytes per row, so
  // it is the shape where an over-estimate would silently take the recovery
  // reference away from a result that fits: 2 080 010 bytes, under 2 MiB.
  const fits = { data: { rows: Array.from({ length: 1_040_000 }, (_, index) => index % 10) } };
  assert.ok(Buffer.byteLength(JSON.stringify(fits), "utf8") < 2 * 1024 * 1024);
  const kept = await dispatch(fits);
  assert.equal(typeof JSON.parse(kept.response.content)._retainedOutput.ref, "string");
  // The same shape past the bound is refused rather than serialized.
  const over = { data: { rows: Array.from({ length: 1_200_000 }, (_, index) => index % 10) } };
  assert.ok(Buffer.byteLength(JSON.stringify(over), "utf8") > 2 * 1024 * 1024);
  const refused = await dispatch(over);
  const refusedView = JSON.parse(refused.response.content);
  assert.equal(refused.response.isError, false);
  assert.equal(refusedView._retainedOutput.ref, undefined);
  assert.match(refusedView._retainedOutput.instruction, /retention budget/u);
  // Holes copy through as holes and serialize as null, so a sparse array must
  // not be estimated at the nine characters of "undefined" per item.
  const sparse: unknown[] = [];
  sparse.length = 250_000;
  const holey = { data: { rows: sparse } };
  assert.equal(Object.hasOwn(sparse, 0), false);
  assert.ok(Buffer.byteLength(JSON.stringify(holey), "utf8") < 2 * 1024 * 1024);
  const keptHoles = await dispatch(holey);
  assert.equal(typeof JSON.parse(keptHoles.response.content)._retainedOutput.ref, "string");
});


test("field-level reduction says so instead of advising a smaller query (#1891)", async () => {
  // Eight results whose long abstracts alone overshoot the budget: the reducer
  // shortens fields inside records and never drops one. That is the shape that
  // used to answer "Refine the query or lower the result limit.", which cannot
  // bring back a shortened abstract.
  const canonical = { records: Array.from({ length: 8 }, (_, index) => ({
    abstract: `${index}:${"A".repeat(6_000)}`,
    contentScope: "abstract",
    identifier: `W${100 + index}`,
    primaryCitation: { identifier: `W${100 + index}`, source: "openalex",
      markdown: `[OpenAlex:W${100 + index}](https://openalex.org/W${100 + index})` },
    title: `Result ${index}`,
  })) };
  const { response } = await dispatch(canonical, false, "openalex", "search");
  const view = JSON.parse(response.content);

  assert.equal(view.truncated, true);
  assert.ok(Array.isArray(view.records), response.content);
  assert.equal(view.records.length, 8);
  assert.equal(view.recordsOmitted, undefined);
  assert.ok(view.records.some((record: { abstractTruncated?: boolean }) => record.abstractTruncated === true));
  assert.match(view.instruction, /No record was omitted/u);
  assert.doesNotMatch(view.instruction, /Refine the query|lower the result limit/u);
  assert.match(view.instruction, /_retainedOutput/u);
  assert.match(view.instruction, /read_tool_output/u);
});
test("the three loss shapes name different recoveries (#2091 M08)", async () => {
  // One assertion set per shape: fields shortened, records dropped, and the
  // provider holding more pages. The instruction has to name the loss that
  // actually happened and one recovery that would work, so the three must not
  // collapse into the same sentence.
  // (a) only fields were shortened — no record left the page.
  const fieldOnly = await dispatch({ records: Array.from({ length: 8 }, (_, index) => ({
    abstract: `${index}:${"A".repeat(6_000)}`, contentScope: "abstract", identifier: `W${100 + index}`, title: `Result ${index}`,
  })) }, false, "openalex", "search");
  const fields = JSON.parse(fieldOnly.response.content);
  assert.equal(fields.truncated, true);
  assert.equal(fields.records.length, 8);
  assert.equal(fields.recordsOmitted, undefined);
  assert.match(fields.instruction, /No record was omitted/u);
  assert.match(fields.instruction, /_retainedOutput/u);
  assert.match(fields.instruction, /read_tool_output/u);

  // (b) whole records had to go: the count, the remainder and the recovery agree.
  const total = 400;
  const dropped = await dispatch({
    hasMore: false,
    records: Array.from({ length: total }, (_, index) => ({ identifier: `R${String(index).padStart(4, "0")}`, title: `${"t".repeat(2_000)}-${index}` })),
  });
  const records = JSON.parse(dropped.response.content);
  assert.equal(records.truncated, true);
  assert.ok(records.recordsOmitted > 0, `records omitted: ${records.recordsOmitted}`);
  assert.equal(records.records.length + records.recordsOmitted, total);
  assert.doesNotMatch(records.instruction, /No record was omitted/u);
  assert.match(records.instruction, /Refine the query|lower the result limit/u);
  assert.equal(typeof records._retainedOutput.ref, "string");
  const tail = await dropped.store.search(records._retainedOutput.ref, `-${total - 1}`);
  assert.ok(tail.matches.length > 0, "a dropped record is still readable from the retained copy");

  // (c) nothing was lost here: the provider has more pages.
  const more = await dispatch({ data: { hasMore: true, nextOffset: 25, returned: 5, total: 500 },
    records: Array.from({ length: 5 }, (_, index) => ({ identifier: `P${index}`, title: `Page one ${index}` })) });
  const paged = JSON.parse(more.response.content);
  assert.equal(paged.records.length, 5);
  assert.equal(paged.recordsOmitted, undefined);
  assert.notEqual(paged.truncated, true);
  // Nothing was lost, so the recovery is the provider's own cursor, not a
  // retention notice or a "refine the query" instruction.
  assert.equal(paged.hasMore, true);
  assert.equal(paged.nextOffset, 25);
  assert.equal(paged._retainedOutput, undefined);
});

test("literature searches stay within the tighter 28 KiB search budget", async () => {
  const canonical = { records: Array.from({ length: 8 }, (_, index) => ({
    abstract: "B".repeat(1_200),
    identifier: `3347197${index}`,
    primaryCitation: { identifier: `3347197${index}`, source: "pubmed",
      markdown: `[PubMed:3347197${index}](https://pubmed.ncbi.nlm.nih.gov/3347197${index}/)` },
    structuredData: { rawBlob: "R".repeat(3_500) },
    title: `PubMed study ${index}`,
  })) };
  const { response } = await dispatch(canonical, false, "pubmed", "search");
  const view = JSON.parse(response.content);
  assert.ok(Buffer.byteLength(response.content, "utf8") <= 28 * 1024);
  assert.ok(Array.isArray(view.records), response.content);
  assert.equal(view.records.length, 8);
  assert.ok(view.records.every((record: { abstract?: string }) => record.abstract === "B".repeat(1_200)));
  assert.ok(view.records.some((record: { structuredData?: { truncated?: boolean } }) => record.structuredData?.truncated === true));
});

test("compact batch literature searches stay lossless without _retainedOutput", async () => {
  const canonical = {
    data: {
      batch: true,
      detail: "compact",
      queryCount: 2,
      returned: 3,
      groups: [
        { query: "BRCA1 risk", index: 0, ok: true, returned: 2, offset: 0, hasMore: true, nextOffset: 2, total: 50, recordIds: ["101", "102"] },
        { query: "TP53 timeout", index: 1, ok: false, error: "TimeoutError: timed out", returned: 0, recordIds: [] },
      ],
    },
    records: [
      { identifier: "101", title: "BRCA1 cohort", authors: ["Hu C"], year: "2021",
        structuredData: { doi: "10.1056/NEJMoa2005936", journalTitle: "N Engl J Med" } },
      { identifier: "102", title: "BRCA1 penetrance", authors: ["Allen I"], year: "2024",
        structuredData: { pmcid: "PMC11834567", citedByCount: 12 } },
    ],
  };
  const { response } = await dispatch(canonical, false, "europe-pmc", "search");
  const view = JSON.parse(response.content);
  assert.equal(view.batch, true);
  assert.equal(view.detail, "compact");
  assert.equal(view.queryCount, 2);
  assert.equal(view._retainedOutput, undefined);
  assert.equal(view.truncated, undefined);
  assert.equal(view.data.groups.length, 2);
  assert.equal(view.data.groups[1].ok, false);
});

test("literature view compaction sheds heavy supplier metadata while keeping identifiers and retention", async () => {
  const pubmed = await dispatch({
    records: [{
      abstract: "Study abstract.",
      authors: ["Hu C"],
      identifier: "33471974",
      title: "BRCA1 risk",
      structuredData: {
        uid: "33471974",
        title: "BRCA1 risk",
        authors: [{ name: "Hu C" }],
        fulljournalname: "N Engl J Med",
        articleids: [
          { idtype: "doi", value: "10.1056/NEJMoa2005936" },
          { idtype: "pmc", value: "PMC7890123" },
        ],
        history: [{ pubstatus: "pubmed", date: "2021/01/20" }],
        references: ["PM-REF-MARKER"],
      },
    }],
  }, false, "pubmed", "search");
  const pmView = JSON.parse(pubmed.response.content);
  assert.equal(pmView.records[0].structuredData.doi, "10.1056/NEJMoa2005936");
  assert.equal(pmView.records[0].structuredData.pmcid, "PMC7890123");
  assert.equal(pmView.records[0].structuredData.fulljournalname, "N Engl J Med");
  assert.equal(pmView.records[0].structuredData.history, undefined);
  assert.equal(pmView.records[0].structuredData.references, undefined);
  assert.equal(pmView.records[0].structuredData.title, undefined);
  assert.ok((await pubmed.store.search(pmView._retainedOutput.ref, "PM-REF-MARKER")).matches.length > 0);

  const epmc = await dispatch({
    records: [{
      abstract: "Detailed abstract text.",
      authors: ["Allen I"],
      identifier: "PMC11834567",
      title: "Second primary cancer risks",
      structuredData: {
        id: "39475295",
        pmid: "39475295",
        pmcid: "PMC11834567",
        doi: "10.1200/JCO.24.01146",
        citedByCount: 12,
        journalInfo: { journal: { title: "J Clin Oncol" }, volume: "43", issue: "2" },
        pubTypeList: { pubType: ["Journal Article"] },
        abstractText: "Detailed abstract text.",
        authorList: { author: [{ fullName: "Allen I" }] },
        meshHeadingList: { meshHeading: [{ descriptorName: "BRCA1" }] },
        fullTextUrlList: { fullTextUrl: [{ url: "https://example.test/EPMC-URL-MARKER.pdf" }] },
      },
    }],
  }, false, "europe-pmc", "search");
  const epmcView = JSON.parse(epmc.response.content);
  assert.equal(epmcView.records[0].structuredData.doi, "10.1200/JCO.24.01146");
  assert.equal(epmcView.records[0].structuredData.journalTitle, "J Clin Oncol");
  assert.equal(epmcView.records[0].structuredData.volume, "43");
  assert.equal(epmcView.records[0].structuredData.issue, "2");
  assert.deepEqual(epmcView.records[0].structuredData.pubType, ["Journal Article"]);
  assert.equal(epmcView.records[0].structuredData.citedByCount, 12);
  assert.equal(epmcView.records[0].structuredData.meshHeadingList, undefined);
  assert.equal(epmcView.records[0].structuredData.fullTextUrlList, undefined);
  assert.ok((await epmc.store.search(epmcView._retainedOutput.ref, "EPMC-URL-MARKER")).matches.length > 0);
});