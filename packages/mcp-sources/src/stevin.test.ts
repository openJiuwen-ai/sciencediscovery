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

import { toolGraphSpec, type JsonValue, type McpRawResult } from "@sciencediscovery/schema";
import { createBuiltinMcpSourceRegistry } from "./builtins.js";
import { createStevinSource } from "./stevin.js";

const source = createStevinSource("http://127.0.0.1:8920/mcp");
const tools = source.manifest.tools;
function normalize(toolId: string, payload: JsonValue, textOnly = false) {
  const raw: McpRawResult = textOnly
    ? { content: [{ type: "text", text: JSON.stringify(payload) }], isError: false }
    : { content: [], structuredContent: payload, isError: false };
  return source.normalizeResult({ source: source.manifest, tool: tools[toolId]!, retrievedAt: "2026-11-30T00:00:00Z" }, raw);
}

const PAGE_URL = "http://127.0.0.1:8765/?board=number-theory&page=2";
const LEAN = "import Mathlib\n\nnamespace Page\n\ntheorem claim_add_zero : ∀ n : ℕ, n + 0 = n := by sorry\n\nend Page\n";
function row(ref: string, overrides: Record<string, JsonValue> = {}): Record<string, JsonValue> {
  return {
    id: `stevin:number-theory/2/${ref}`, type: "stevin.row", board: "number-theory", page: "2", ref,
    claimId: `c-tx-${ref}`, kind: "claim", text: "For every natural number $n$, $n + 0 = n$.",
    marks: ["open"], smallPrint: "no evidence yet", complete: true, writtenBy: "program:sciencediscovery",
    statement: null, signer: null, verbs: ["formalise", "prove"], running: [], failed: null, seq: 41, url: PAGE_URL,
    ...overrides,
  };
}
const proved = row("c1", {
  marks: ["proved"], writtenBy: "mathematician", signer: "A. Mathematician",
  statement: { id: "st-1", theorem: "claim_add_zero", lean: LEAN, readback: "For every natural number \\(n\\), \\(n + 0 = n\\).", signed: true },
});

test("the manifest says what Stevin is: local, off by default, never cached, paid for by its own key", () => {
  const manifest = source.manifest;
  assert.equal(manifest.id, "stevin");
  assert.equal(manifest.enabledByDefault, false);
  assert.equal(manifest.cache.enabled, false);
  assert.equal(manifest.governance.dataClassification, "private");
  assert.deepEqual(manifest.governance.networkHosts, ["127.0.0.1"]);
  assert.equal(manifest.transport.mcpServerId, "stevin");
  assert.match(manifest.description, /own model key and daily limit/);
  assert.match(manifest.prompt.caveats.join(" "), /tell the user before starting/);
  // A board the person did not open is Stevin's refusal to relay, not something the Agent can change.
  assert.match(manifest.prompt.caveats.join(" "), /opened to programs in Stevin's settings.*relay its sentence/);
  assert.match(manifest.prompt.citationPolicy, /cites_dbrecord_aliases.*stevin:<board>\/<page>\/<ref>/);
  assert.deepEqual(Object.keys(tools), [
    "stevin_status", "page_list", "page_create", "page_read", "row_write", "row_request", "row_read", "row_adopt",
    "job_stop", "page_changes", "page_export", "formalise", "mathlib_search", "lean_compile", "row_offer_proof",
    "archive_recheck",
  ]);
});

test("a tool that writes or starts work asks by its own name, runs once and is never parallel or cached", () => {
  const reads = ["stevin_status", "page_list", "page_read", "row_read", "page_changes", "mathlib_search"];
  for (const [id, tool] of Object.entries(tools)) {
    // The broker lets an MCP tool ask only for the connector permission.
    assert.equal(tool.permission.action, "connector", id);
    assert.ok(tool.permission.resourceTemplate.startsWith(`stevin:${id}`), id);
    assert.equal(tool.mcpToolName, id);
    assert.equal(tool.idempotent, reads.includes(id), id);
    assert.equal(tool.retryPolicy.maxAttempts, reads.includes(id) ? 3 : 1, id);
    assert.equal(tool.cachePolicy?.enabled ?? false, id === "mathlib_search", id);
    assert.equal((tool.inputSchema as { additionalProperties: unknown }).additionalProperties, false, id);
  }
  // A standing grant for one verb is not one for another: proof search can run for hours.
  assert.equal(tools.row_request!.permission.resourceTemplate, "stevin:row_request.{verb}");
  assert.match(tools.row_request!.permission.summaryTemplate, /own model key and daily limit/);
  assert.match(tools.formalise!.permission.summaryTemplate, /own model key and daily limit/);
});

test("only the tools a task starts with are routed by keyword; the rest are found by name", () => {
  const routed = Object.values(tools).filter((tool) => tool.routing.mode === "prefer").map((tool) => tool.id);
  assert.deepEqual(routed, ["stevin_status", "page_list", "page_read"]);
  for (const tool of Object.values(tools)) {
    if (!routed.includes(tool.id)) assert.deepEqual(tool.routing, { keywords: [], mode: "off", priority: 0 }, tool.id);
    else assert.ok(tool.routing.keywords.includes("stevin") && tool.routing.keywords.includes("mathlib"), tool.id);
  }
});

test("every timeout is above the longest wait Stevin accepts for that tool", () => {
  for (const [id, tool] of Object.entries(tools)) {
    const wait = (tool.inputSchema.properties as Record<string, { maximum?: number }>).wait_s?.maximum ?? 0;
    assert.ok(tool.timeoutMs >= (wait + 15) * 1_000, `${id}: ${tool.timeoutMs} ms for a wait of ${wait} s`);
    assert.ok(tool.timeoutMs <= 60_000, id);
  }
});

test("only the two reading tools enter the memory graph, as database records", () => {
  for (const id of Object.keys(tools)) {
    const spec = toolGraphSpec(`mcp__stevin__${id}`);
    if (id === "page_read" || id === "row_read") assert.deepEqual(spec, { type: "search", product: "db_record" }, id);
    else assert.equal(spec, undefined, id);
  }
});

test("input is checked against Stevin's own bounds before anything is sent", () => {
  const valid = (id: string, input: unknown) => source.validateInput(id, input).valid;
  assert.deepEqual(source.validateInput("page_read", { board: "number-theory", page: "2" }),
    { valid: true, input: { board: "number-theory", page: "2" } });
  for (const name of ["", "-x", "a/b", "../x", "a b", "a".repeat(65), "x?y", 7]) {
    assert.equal(valid("page_read", { board: name, page: "2" }), false, String(name));
    assert.equal(valid("row_read", { board: "b", page: "1", row: name }), false, String(name));
  }
  assert.equal(valid("page_read", { board: "b" }), false);
  assert.equal(valid("page_read", { board: "b", page: "1", url: "http://evil.test" }), false);
  assert.equal(valid("page_read", "board"), false);
  assert.equal(valid("no_such_tool", {}), false);
  assert.equal(valid("row_write", { board: "b", page: "1", kind: "claim", text: "x" }), true);
  assert.equal(valid("row_write", { board: "b", page: "1", kind: "theorem", text: "x" }), false);
  assert.equal(valid("row_write", { board: "b", page: "1", kind: "claim", text: "" }), false);
  assert.equal(valid("row_write", { board: "b", page: "1", kind: "claim", text: "x".repeat(4001) }), false);
  assert.equal(valid("row_write", { board: "b", page: "1", kind: "note", text: "x", about: ["c1", "../c2"] }), false);
  assert.equal(valid("row_request", { board: "b", page: "1", row: "c1", verb: "sign" }), false);
  assert.equal(valid("row_request", { board: "b", page: "1", row: "c1", verb: "prove" }), true);
  assert.equal(valid("page_changes", { board: "b", page: "1", since: 12, wait_s: 10 }), true);
  assert.equal(valid("page_changes", { board: "b", page: "1", since: -1 }), false);
  assert.equal(valid("page_changes", { board: "b", page: "1", since: 1.5 }), false);
  assert.equal(valid("page_changes", { board: "b", page: "1", wait_s: 11 }), false);
  assert.equal(valid("mathlib_search", { query: "add zero", mode: "pattern", limit: 30 }), true);
  assert.equal(valid("mathlib_search", { query: "add zero", limit: 31 }), false);
  assert.equal(valid("mathlib_search", { query: "add zero", mode: "regex" }), false);
});

test("a tool that is asked again by job needs the job or what starts the work", () => {
  const valid = (id: string, input: unknown) => source.validateInput(id, input).valid;
  assert.equal(valid("page_export", {}), false);
  assert.equal(valid("page_export", { board: "b" }), false);
  assert.equal(valid("page_export", { board: "b", page: "1", what: ["archive", "claims"] }), true);
  assert.equal(valid("page_export", { board: "b", page: "1", what: ["pdf"] }), false);
  assert.equal(valid("page_export", { job: "export-1-ab", wait_s: 40 }), true);
  assert.equal(valid("page_export", { job: "export-1-ab", wait_s: 41 }), false);
  assert.equal(valid("lean_compile", {}), false);
  assert.equal(valid("lean_compile", { source: LEAN, names: ["claim_add_zero"], timeout_s: 300 }), true);
  assert.equal(valid("lean_compile", { source: LEAN, timeout_s: 301 }), false);
  assert.equal(valid("lean_compile", { job: "compile-1-ab" }), true);
  assert.equal(valid("archive_recheck", {}), false);
  assert.equal(valid("archive_recheck", { export: "ex-1796050733874-d66aba" }), true);
  assert.equal(valid("archive_recheck", { export: "../archive" }), false);
  assert.equal(valid("archive_recheck", { board: "b", page: "1" }), true);
});

test("a page's rows become records cited by Stevin's own id, with the mark, signer and statement", async () => {
  const result = await normalize("page_read", {
    board: "number-theory", page: "2", seq: 41, url: PAGE_URL, kind: "research", rows: [proved, row("q1", { kind: "question" })],
  });
  assert.deepEqual(result.data, { board: "number-theory", page: "2", seq: 41, url: PAGE_URL, kind: "research" });
  assert.equal(result.sourceId, "stevin");
  assert.equal(result.untrusted, true);
  assert.equal(result.artifacts, undefined);
  const [record, question] = result.records;
  // A database record is cited as "<source>:<identifier>", which is the row's id.
  assert.equal(`${record!.source}:${record!.identifier}`, "stevin:number-theory/2/c1");
  assert.equal(record!.identifierType, "stevin-row");
  assert.equal(record!.url, PAGE_URL);
  assert.equal(record!.title, "Stevin number-theory/2/c1 (claim): For every natural number $n$, $n + 0 = n$.");
  assert.equal(record!.abstract, "[proved; statement signed by A. Mathematician; read at seq 41] For every natural number $n$, $n + 0 = n$.");
  assert.equal(record!.contentScope, "structured-record");
  assert.equal(record!.fullTextRetrieved, false);
  assert.equal(record!.primaryCitation.markdown, `[stevin:number-theory/2/c1](${PAGE_URL})`);
  assert.equal(record!.primaryCitation.sourceVersion, "seq:41");
  assert.equal(record!.primaryCitation.identifier, record!.identifier);
  const data = record!.structuredData as Record<string, JsonValue>;
  assert.equal(data.id, "stevin:number-theory/2/c1");
  assert.deepEqual(data.marks, ["proved"]);
  assert.equal(data.signer, "A. Mathematician");
  assert.equal((data.statement as Record<string, JsonValue>).lean, LEAN);
  assert.equal(data.seq, 41);
  // The sentence and the address live in the record's own fields, once.
  assert.equal(data.text, undefined);
  assert.equal(data.url, undefined);
  assert.equal(question!.identifier, "number-theory/2/q1");
  assert.match(question!.abstract!, /^\[open; read at seq 41\]/);
});

test("an empty page is a page with no records, not an error", async () => {
  const result = await normalize("page_read", { board: "b", page: "1", seq: 0, url: PAGE_URL, kind: "research", rows: [] }, true);
  assert.deepEqual(result.records, []);
  assert.equal((result.data as Record<string, JsonValue>).seq, 0);
});

test("one row in full keeps its certificate and the environment that graded it", async () => {
  const certificate = {
    id: "ct-1", statementId: "st-1", accepted: true, axioms: ["propext"], solutionSha: "ab12",
    env: { toolchain: "leanprover/lean4:v4.35.0", mathlib: "56a0058" },
  };
  const result = await normalize("row_read", { ...proved, certificate, signature: { signer: "A. Mathematician", ts: 1 }, answers: [] });
  assert.equal(result.records.length, 1);
  assert.equal(result.data, undefined);
  const data = result.records[0]!.structuredData as Record<string, JsonValue>;
  assert.deepEqual(data.certificate, certificate);
  assert.equal(result.records[0]!.identifier, "number-theory/2/c1");
});

test("a row a tool wrote, adopted or sent to the Formaliser comes back as a record beside the job", async () => {
  const written = await normalize("row_write", { row: row("c2"), seq: 42 });
  assert.equal(written.records[0]!.identifier, "number-theory/2/c2");
  assert.deepEqual(written.data, { seq: 42 });
  const job = { id: "rq-1", verb: "formalise", row: "stevin:number-theory/2/c3", ref: "c3" };
  // Without a page, formalise writes on a new page of its own and says which, with its address.
  const made = { board: "number-theory", page: "2", url: PAGE_URL };
  const formalised = await normalize("formalise", { ...made, row: row("c3"), job, seq: 44, next: "page_changes" });
  assert.equal(formalised.records[0]!.identifier, "number-theory/2/c3");
  assert.deepEqual(formalised.data, { ...made, job, seq: 44, next: "page_changes" });
  const adopted = await normalize("row_adopt", { row: row("c4", { writtenBy: "genius" }), seq: 45 });
  assert.equal((adopted.records[0]!.structuredData as Record<string, JsonValue>).writtenBy, "genius");
});

test("changes keep their events and give a record of every row touched", async () => {
  const events = [{ seq: 43, ts: 1, type: "progress", ref: "c1", text: "looking for this in Mathlib" }];
  const result = await normalize("page_changes", { board: "number-theory", page: "2", since: 42, seq: 43, more: false, events, rows: [row("c1", { seq: 43 })] });
  assert.equal(result.records.length, 1);
  assert.deepEqual(result.data, { board: "number-theory", page: "2", since: 42, seq: 43, more: false, events });
  const quiet = await normalize("page_changes", { board: "number-theory", page: "2", since: 43, seq: 43, more: false, events: [], rows: [] });
  assert.deepEqual(quiet.records, []);
});

test("answers without rows are passed through as data", async () => {
  const status = { commit: "8e46127301ce", kernel: { available: true }, money: { dailyUsd: 10, spentTodayUsd: 0.01 }, hold: null };
  assert.deepEqual((await normalize("stevin_status", status)).data, status);
  const requested = { job: { id: "rq-2", verb: "prove", row: "stevin:number-theory/2/c1", ref: "c1" }, seq: 50 };
  const result = await normalize("row_request", requested);
  assert.deepEqual(result.data, requested);
  assert.deepEqual(result.records, []);
  const compiled = { job: "compile-1-ab", status: "done", ok: false, messages: [{ severity: "error", line: 3, col: 2, text: "unsolved goals" }] };
  assert.deepEqual((await normalize("lean_compile", compiled)).data, compiled);
});

test("a finished export offers its files as artifact candidates on the configured address only", async () => {
  const sha = "84eab0b9b341c7e4b2491dcc2c129078dc3317907753934cf68debde49df8fcf";
  // The export's key is in each file's address and is the only permission to fetch it.
  const key = "J9DQzMU5VVmIpZG6w0YT7ZAb54kmVn-_";
  const file = (name: string, what: string, mimeType: string, bytes: number) => ({
    what, name, status: "ready", mimeType, bytes, sha256: sha, url: `http://127.0.0.1:8920/files/${key}/${name}`,
  });
  const payload = {
    job: "export-1796050733874-45a052", status: "done", export: "ex-1796050733874-d66aba", board: "number-theory", page: "2",
    files: [file("archive.zip", "archive", "application/zip", 196255), file("claims.md", "claims", "text/markdown", 4085),
      { what: "report", name: "report.zip", status: "failed", error: "no LaTeX on this machine" }],
  };
  const result = await normalize("page_export", payload);
  assert.deepEqual(result.records, []);
  assert.deepEqual(result.data, payload);
  assert.deepEqual(result.artifacts?.map((candidate) => candidate.id), ["ex-1796050733874-d66aba/archive.zip", "ex-1796050733874-d66aba/claims.md"]);
  const archive = result.artifacts![0]!;
  assert.equal(archive.kind, "archive");
  assert.equal(archive.format, "zip");
  assert.equal(archive.logicalName, "stevin-number-theory-2-archive.zip");
  assert.deepEqual(archive.checksum, { algorithm: "sha256", value: sha });
  assert.equal(archive.expectedBytes, 196255);
  assert.equal(archive.sourceId, "stevin");
  assert.equal(archive.sourceRecordId, "number-theory/2");
  assert.ok(source.manifest.governance.networkHosts.includes(new URL(archive.sourceUrl).hostname));
  assert.equal(archive.sourceUrl, `http://127.0.0.1:8920/files/${key}/archive.zip`);
  // The download needs no credential, so nothing is left to warn about but a file that failed.
  assert.deepEqual(result.warnings, ["report.zip: no LaTeX on this machine"]);

  for (const url of [`http://evil.test/files/${key}/archive.zip`, `http://127.0.0.1:9999/files/${key}/archive.zip`,
    `http://127.0.0.1:8920/files/${key}/../../archive.zip`, `http://127.0.0.1:8920/files/${key}/archive.zip?token=x`,
    `http://127.0.0.1:8920/files/${key}/claims.md`, `http://127.0.0.1:8920/files/${key.slice(1)}/archive.zip`,
    `http://127.0.0.1:8920/files/${key.slice(0, -1)}!/archive.zip`, `http://127.0.0.1:8920/files/${key}/archive.zip/x`,
    "http://127.0.0.1:8920/mcp/archive.zip"]) {
    await assert.rejects(normalize("page_export", { ...payload, files: [{ ...file("archive.zip", "archive", "application/zip", 1), url }] }), /export file/, url);
  }
  await assert.rejects(normalize("page_export", { ...payload, files: [{ ...file("archive.zip", "archive", "application/zip", 1), sha256: "abc" }] }), /export file/);
  await assert.rejects(normalize("page_export", { ...payload, files: [file("shell.sh", "archive", "text/plain", 1)] }), /export file/);
});

test("an export that still runs has a job to ask again with and nothing to download", async () => {
  const result = await normalize("page_export", { job: "export-1-ab", status: "running" });
  assert.equal(result.artifacts, undefined);
  assert.deepEqual(result.warnings, []);
  assert.deepEqual(result.data, { job: "export-1-ab", status: "running" });
});

test("a row whose identity or address is not Stevin's is refused", async () => {
  const page = (rows: JsonValue[]) => normalize("page_read", { board: "number-theory", page: "2", seq: 1, url: PAGE_URL, kind: "research", rows });
  await assert.rejects(page([row("c1", { id: "stevin:other/2/c1" })]), /does not match/);
  await assert.rejects(page([row("c1", { type: "paper" })]), /Invalid Stevin row/);
  await assert.rejects(page([row("c1", { board: "../etc" })]), /Invalid Stevin row/);
  await assert.rejects(page([row("c1", { url: "javascript:alert(1)" })]), /url/);
  await assert.rejects(page([row("c1", { url: "http://user:secret@127.0.0.1:8765/" })]), /url/);
  await assert.rejects(page(["c1"]), /Invalid Stevin row/);
  await assert.rejects(normalize("page_read", { board: "number-theory", page: "2" }), /rows/);
  await assert.rejects(normalize("row_write", { seq: 3 }), /Invalid Stevin row/);
  await assert.rejects(normalize("stevin_status", "ok"), /Invalid Stevin response/);
  await assert.rejects(source.normalizeResult(
    { source: source.manifest, tool: tools.page_read!, retrievedAt: "2026-11-30T00:00:00Z" },
    { content: [{ type: "text", text: "Stevin: no such page" }], isError: true }), /Invalid Stevin response/);
});

test("the address is an MCP endpoint without credentials, and an invalid one leaves only Stevin out", () => {
  for (const url of ["file:///tmp/mcp", "http://user:secret@127.0.0.1:8920/mcp", "http://127.0.0.1:8920/mcp?token=x", "http://127.0.0.1:8920/mcp#x", "not a url"]) {
    assert.throws(() => createStevinSource(url), Error, url);
  }
  assert.deepEqual(createStevinSource("https://stevin.example/mcp").manifest.governance.networkHosts, ["stevin.example"]);
  process.env.SCIENCE_AGENT_STEVIN_URL = "http://127.0.0.1:8920/mcp?token=x";
  try {
    const registry = createBuiltinMcpSourceRegistry();
    assert.equal(registry.has("stevin"), false);
    assert.ok(registry.get("uniprot"));
    assert.ok(registry.has("llm-wiki"));
  } finally {
    delete process.env.SCIENCE_AGENT_STEVIN_URL;
  }
  assert.ok(createBuiltinMcpSourceRegistry().has("stevin"));
});

test("the stevin-mathematics Skill records exactly the tools this source offers", async () => {
  // The Skill's source-tools is what its update procedure checks for drift;
  // a tool added here and not there would change unseen.
  const skill = await readFile(new URL("../../../skills/stevin-mathematics/SKILL.md", import.meta.url), "utf8");
  const line = skill.match(/^  source-tools: (.+)$/mu);
  assert.ok(line, "stevin-mathematics records source-tools");
  assert.deepEqual(line[1]!.trim().split(/\s+/u).sort(), Object.keys(source.manifest.tools).sort());
});
