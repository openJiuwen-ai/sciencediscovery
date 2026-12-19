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

import {
  DEFAULT_MCP_RATE_LIMIT_QUEUE,
  DEFAULT_MCP_READ_RETRY_POLICY,
  type ArtifactCandidate,
  type JsonValue,
  type McpRecord,
  type McpRetryPolicy,
  type McpSourceAdapter,
  type McpSourceManifest,
  type McpToolManifest,
  type ValidationIssue,
  type ValidationResult,
} from "@sciencediscovery/schema";

type JsonObject = Record<string, JsonValue>;

// Stevin's own rule for the name of a board, a page and a row.
const NAME = "^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$";
const EXPORT = "^ex-[0-9]+-[0-9a-f]+$";
// An exported file's address, /files/<key>/<name>: the key is the export's own, and the only permission to fetch its files.
const FILE_PATH = /^\/files\/[A-Za-z0-9_-]{32}\/([^/]+)$/;
const board = { type: "string", pattern: NAME, description: "The board's name: letters, digits, . _ -, starting with a letter or a digit." };
const page = { type: "string", pattern: NAME, description: "The page of the board, as page_list or page_create names it (\"1\")." };
const row = { type: "string", pattern: NAME, description: "The row's identifier on its page (c3, d1, q2), from a record's structuredData.ref." };
const sentence = { type: "string", minLength: 1, maxLength: 4000 };
const lean = { type: "string", minLength: 1, maxLength: 200_000 };
const job = { type: "string", minLength: 1, maxLength: 120, description: "A job this tool returned earlier: asks again for its result instead of starting work." };
const jobWait = { type: "number", minimum: 0, maximum: 40, description: "Seconds to wait for the job before answering that it runs (default 20)." };

// Work that runs Stevin's agents is paid for by the Stevin installation.
const SPENDS = "It runs Stevin's own agents on the Stevin installation's model key and counts against its daily limit.";
// What the person opens to programs in Stevin's settings bounds every tool.
const OPEN_BOARDS = "Only the boards the person opened to programs in Stevin's settings can be reached; any other board is answered as one that does not exist.";

interface ToolDefinition {
  /** Cached only when the answer depends on nothing but the input. */
  cacheSeconds?: number;
  description: string;
  displayName: string;
  kind: McpToolManifest["kind"];
  /** Alternatives of which the input must satisfy one: each is a list of properties that must all be present. */
  needsOneOf?: string[][];
  properties: Record<string, Record<string, unknown>>;
  required: string[];
  /** Appended to `stevin:<tool>` so that one standing grant does not cover a different kind of work. */
  resourceSuffix?: string;
  resultType: McpToolManifest["resultType"];
  /** Where the answer carries rows: every row becomes a record. */
  rows?: "page" | "row" | "self";
  summary: string;
  timeoutMs: number;
  /** Writes on a page or starts work: one attempt, never in parallel, never cached. */
  writes: boolean;
}

const definitions: Record<string, ToolDefinition> = {
  stevin_status: {
    displayName: "Status",
    description: "What this Stevin is and whether it can work now: its kernel (Lean toolchain, Mathlib revision), what consent turns off, what it opens to programs (consent.mcp: allBoards, newBoards, how many boards are open, and where the person changes it), money spent against the daily limit, and a hold. A hold stops all paid work until the person lifts it on Stevin's page; no tool lifts it, and no tool opens a board.",
    kind: "lookup", writes: false, resultType: "structured-data", timeoutMs: 30_000,
    properties: {}, required: [], summary: "Read Stevin's status",
  },
  page_list: {
    displayName: "Boards and pages",
    description: `Without board: the boards open to programs. With board: that board's pages. ${OPEN_BOARDS}`,
    kind: "lookup", writes: false, resultType: "structured-data", timeoutMs: 30_000,
    properties: { board }, required: [], summary: "List Stevin's boards and pages",
  },
  page_create: {
    displayName: "New page",
    description: "Makes a new page on a board open to programs and returns its url, the address the person opens in a browser to read statements back and sign them. A board that does not exist yet is made by its first page only when the person allows programs new boards in Stevin's settings.",
    kind: "analysis", writes: true, resultType: "structured-data", timeoutMs: 30_000,
    properties: { board }, required: ["board"], summary: "Create a page on Stevin's board {board}",
  },
  page_read: {
    displayName: "Read a page",
    description: "The rows of a page, each as a record: its text, kind, marks (proved, refuted, known, open; computed by Stevin, never set by a tool), the Lean statement with its read-back, who signed it, which verbs it takes and what runs on it. data.seq is the point of the page's record it was read at.",
    kind: "lookup", writes: false, resultType: "evidence-records", rows: "page", timeoutMs: 30_000,
    properties: { board, page }, required: ["board", "page"], summary: "Read the rows of Stevin's page {board}/{page}",
  },
  row_write: {
    displayName: "Write a row",
    description: "Writes a claim, definition, assumption, question or note on a page as typed text, in ordinary mathematical prose (LaTeX between $…$ is kept as written); one statement per row. The row says it was written by this program. A question is answered by Stevin unasked, which spends Stevin's daily limit; a note steers the agents that work on the rows it is about.",
    kind: "analysis", writes: true, resultType: "evidence-records", rows: "row", timeoutMs: 30_000,
    properties: {
      board, page,
      kind: { type: "string", enum: ["claim", "definition", "assumption", "question", "note"] },
      text: { ...sentence, description: "The row's sentence, at most 4000 characters." },
      defines: { type: "string", maxLength: 200, description: "Only with kind definition: the notion it defines, by name." },
      fixes: { type: "array", maxItems: 20, items: { type: "string", maxLength: 200 }, description: "Only with kind assumption: the objects it fixes, as written (n, G)." },
      about: { type: "array", maxItems: 50, items: { type: "string", pattern: NAME }, description: "Only with kind note: the rows it is about, by ref." },
    },
    required: ["board", "page", "kind", "text"], summary: "Write a {kind} on Stevin's page {board}/{page}; a question is answered on Stevin's own model key and daily limit",
  },
  row_request: {
    displayName: "Ask for work on a row",
    description: `Starts work on a row and returns its job at once. Verbs: formalise (a Lean statement with its read-back, for the person to sign), prove (proof search; refused until the person has signed the statement on Stevin's page), ideas, literature, attack, test, compute. A record's verbs says which a row takes. Follow the job with page_changes from the returned seq, then row_read. ${SPENDS}`,
    kind: "analysis", writes: true, resultType: "structured-data", timeoutMs: 30_000, resourceSuffix: ".{verb}",
    properties: {
      board, page, row,
      verb: { type: "string", enum: ["formalise", "prove", "ideas", "literature", "attack", "test", "compute"] },
    },
    required: ["board", "page", "row", "verb"],
    summary: "Start Stevin's {verb} on row {row} of {board}/{page}, on Stevin's own model key and daily limit",
  },
  row_read: {
    displayName: "Read a row",
    description: "One row in full, as a record: the statement and what the Formaliser could not express (gap), the signature, the proof search, the certificate (accepted, its steps, the axioms when the check listed them, the solution's hash, the environment that graded it), the breakdown, answers with their labelled steps, evidence, citations, jobs and what they cost.",
    kind: "lookup", writes: false, resultType: "evidence-records", rows: "self", timeoutMs: 30_000,
    properties: { board, page, row }, required: ["board", "page", "row"], summary: "Read row {row} of Stevin's page {board}/{page}",
  },
  row_adopt: {
    displayName: "Adopt a step",
    description: "A step or a further idea of an answer on a row becomes a row of its own, in the answer's words. reply is the answer's id and item the step's (s1, s2, …; fa, fb, … for further ideas), both from row_read's answers.",
    kind: "analysis", writes: true, resultType: "evidence-records", rows: "row", timeoutMs: 30_000,
    properties: {
      board, page, row,
      reply: { type: "string", minLength: 1, maxLength: 120 },
      item: { type: "string", minLength: 1, maxLength: 40 },
    },
    required: ["board", "page", "row", "reply", "item"], summary: "Adopt step {item} of an answer as a row on Stevin's page {board}/{page}",
  },
  job_stop: {
    displayName: "Stop a job",
    description: "Stops a job: one row_request or row_offer_proof returned (board and page say where), or one of Stevin's own (a compile, an export, a re-check).",
    kind: "analysis", writes: true, resultType: "structured-data", timeoutMs: 30_000,
    properties: { job: { type: "string", minLength: 1, maxLength: 120 }, board, page },
    required: ["job"], summary: "Stop Stevin's job {job}",
  },
  page_changes: {
    displayName: "What changed",
    description: "What happened on a page after the point since of its record: data.events, and a record of every row touched. With wait_s (at most 10) the answer waits that long for news and comes back empty if there is none; it never waits for a job to end. Ask again from the returned data.seq.",
    kind: "lookup", writes: false, resultType: "evidence-records", rows: "page", timeoutMs: 30_000,
    properties: {
      board, page,
      since: { type: "integer", minimum: 0, description: "A seq an earlier read returned; 0 for everything." },
      wait_s: { type: "number", minimum: 0, maximum: 10, description: "Seconds to wait for news (default 0)." },
    },
    required: ["board", "page"], summary: "Read what changed on Stevin's page {board}/{page}",
  },
  page_export: {
    displayName: "Export a page",
    description: "The page as files, never inline: archive (the record, the signed statements and accepted proofs as Lean files, a manifest; re-checkable without Stevin), claims (the claims as Markdown), report (LaTeX and PDF; slower). Give board and page, or the job of an earlier call while its status is running. A finished export lists its files as artifact candidates with size and SHA-256, for artifact_download; each file's address holds the export's own key and is kept for a day while its board stays open to programs. The same export asked again while it runs is the same job; past Stevin's bound the request is refused, naming the running job to ask again with.",
    kind: "artifact-plan", writes: true, resultType: "artifact-plan", timeoutMs: 60_000,
    needsOneOf: [["job"], ["board", "page"]],
    properties: {
      board, page,
      what: { type: "array", minItems: 1, maxItems: 3, items: { type: "string", enum: ["archive", "claims", "report"] }, description: "Default: archive and claims." },
      job, wait_s: jobWait,
    },
    required: [], summary: "Export a Stevin page as files",
  },
  formalise: {
    displayName: "Formalise a sentence",
    description: `A sentence in ordinary mathematics is written as a row and Stevin's Formaliser is asked for its Lean statement. Without page, the row goes on a new page of its own, on the board named or on "scratch"; data.board, data.page and data.url say which page and its address for the person. Returns the row as a record and data.job; page_changes says when the job has ended, and row_read then has the statement, its read-back and what could not be expressed. It is a statement, not a proof, and it is unsigned. ${SPENDS}`,
    kind: "analysis", writes: true, resultType: "evidence-records", rows: "row", timeoutMs: 30_000,
    properties: {
      text: { ...sentence, description: "One claim, definition or assumption, at most 4000 characters." },
      kind: { type: "string", enum: ["claim", "definition", "assumption"] },
      defines: { type: "string", maxLength: 200 },
      board, page,
    },
    required: ["text"], summary: "Have Stevin formalise a sentence, on Stevin's own model key and daily limit",
  },
  mathlib_search: {
    displayName: "Search Mathlib",
    description: "Declarations of the Mathlib this Stevin's kernel uses. mode: name (an exact name, and those nearest to it), words (English words or pieces of a name; the default), pattern (a type pattern in Loogle's syntax, such as `_ + 0 = _`), meaning (a sentence). Every hit exists in the pinned Mathlib.",
    kind: "search", writes: false, resultType: "structured-data", timeoutMs: 60_000, cacheSeconds: 600,
    properties: {
      query: { type: "string", minLength: 1, maxLength: 500 },
      mode: { type: "string", enum: ["name", "words", "pattern", "meaning"] },
      limit: { type: "integer", minimum: 1, maximum: 30 },
    },
    required: ["query"], summary: "Search the Mathlib of Stevin's kernel",
  },
  lean_compile: {
    displayName: "Compile Lean",
    description: "Compiles a whole Lean file (import Mathlib …) on the pinned Mathlib, confined and without network: messages with line and column (an unsolved goal's state is in its error's text) and, for names, the axioms those theorems depend on. It sets no mark and proves nothing to Stevin: a proof for a row goes through row_offer_proof. Give source, or the job of an earlier call while its status is running. The same text asked again while it compiles is the same job; past Stevin's bound the request is refused, naming the running job to ask again with.",
    kind: "analysis", writes: true, resultType: "analysis-result", timeoutMs: 60_000,
    needsOneOf: [["job"], ["source"]],
    properties: {
      source: { ...lean, description: "A whole Lean file (import Mathlib …)." },
      names: { type: "array", maxItems: 50, items: { type: "string", maxLength: 200 } },
      timeout_s: { type: "number", minimum: 1, maximum: 300, description: "The compile's own clock in seconds (default 120)." },
      job, wait_s: jobWait,
    },
    required: [], summary: "Compile Lean text on Stevin's kernel",
  },
  row_offer_proof: {
    displayName: "Offer a proof",
    description: "Offers a whole Lean file as a proof of a row's signed statement: the statement as signed (row_read's statement.lean) with its proof in place of sorry. Stevin asks its kernel for the full certificate check against the frozen statement and writes the result; nothing said about the proof is taken. Refused until the person has signed the statement on Stevin's page, and while Stevin's own prover or another offer is at work on the row. The verdict is the row's certificate and marks, read with row_read once page_changes shows a certificate event; after an accepted proof Stevin writes the readable breakdown itself, on its own daily limit.",
    kind: "analysis", writes: true, resultType: "structured-data", timeoutMs: 30_000,
    properties: { board, page, row, lean: { ...lean, description: "The whole Lean file." } },
    required: ["board", "page", "row", "lean"], summary: "Offer a Lean proof for row {row} of Stevin's page {board}/{page}; once accepted, Stevin writes its breakdown on Stevin's own model key and daily limit",
  },
  archive_recheck: {
    displayName: "Re-check an archive",
    description: "Runs the certificate check again on a page's archive, without Stevin's server or its record. Give board and page (a fresh archive is made), an export page_export made, or the job of an earlier call. It takes minutes: ask again with job while status is running. One runs at a time: the same page or export asked again is the same job, and another is refused with the running job's id.",
    kind: "analysis", writes: true, resultType: "analysis-result", timeoutMs: 60_000,
    needsOneOf: [["job"], ["export"], ["board", "page"]],
    properties: {
      board, page,
      export: { type: "string", pattern: EXPORT, description: "An export id page_export returned." },
      job, wait_s: jobWait,
    },
    required: [], summary: "Re-check the archive of a Stevin page on Stevin's kernel",
  },
};

const ENTRY_PRIORITY: Record<string, number> = { stevin_status: 82, page_list: 81, page_read: 80 };

const ONE_ATTEMPT: McpRetryPolicy = {
  initialDelayMs: 0, jitterRatio: 0, maxAttempts: 1, maxDelayMs: 0, multiplier: 1, respectRetryAfter: false, retryOn: [],
};

// What Stevin names the three files of an export, and what they are here.
const EXPORT_FILES: Record<string, { format: string; kind: ArtifactCandidate["kind"] }> = {
  "archive.zip": { format: "zip", kind: "archive" },
  "claims.md": { format: "markdown", kind: "dataset" },
  "report.zip": { format: "zip", kind: "archive" },
};

function isObject(value: unknown): value is JsonObject {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isName(value: unknown): value is string {
  return typeof value === "string" && new RegExp(NAME).test(value);
}

function checkProperty(path: string, schema: Record<string, unknown>, value: unknown, issues: ValidationIssue[]): void {
  const fail = (message: string) => { issues.push({ message, path }); };
  if (schema.type === "string") {
    if (typeof value !== "string") return fail("must be a string");
    if (typeof schema.minLength === "number" && value.length < schema.minLength) fail("is too short");
    if (typeof schema.maxLength === "number" && value.length > schema.maxLength) fail("is too long");
    if (typeof schema.pattern === "string" && !new RegExp(schema.pattern).test(value)) fail("has an invalid format");
    if (Array.isArray(schema.enum) && !schema.enum.includes(value)) fail(`must be one of ${schema.enum.join(", ")}`);
    return;
  }
  if (schema.type === "integer" || schema.type === "number") {
    if (typeof value !== "number" || !Number.isFinite(value) || (schema.type === "integer" && !Number.isInteger(value))) {
      return fail(schema.type === "integer" ? "must be an integer" : "must be a number");
    }
    if (typeof schema.minimum === "number" && value < schema.minimum) fail("is too small");
    if (typeof schema.maximum === "number" && value > schema.maximum) fail("is too large");
    return;
  }
  if (!Array.isArray(value)) return fail("must be an array");
  if (typeof schema.minItems === "number" && value.length < schema.minItems) fail("has too few items");
  if (typeof schema.maxItems === "number" && value.length > schema.maxItems) fail("has too many items");
  for (const [index, item] of value.entries()) checkProperty(`${path}[${index}]`, schema.items as Record<string, unknown>, item, issues);
}

function httpUrl(value: unknown): URL | undefined {
  if (typeof value !== "string") return undefined;
  try {
    const url = new URL(value);
    return ["http:", "https:"].includes(url.protocol) && !url.username && !url.password ? url : undefined;
  } catch { return undefined; }
}

/**
 * Stevin, a Lean-checked mathematics workspace, through the bundled stdio
 * bridge to its own MCP server.
 *
 * A row of a page is a record. Its identifier is `<board>/<page>/<ref>`, so
 * that `<source>:<identifier>`, the form a database record is cited in, is
 * Stevin's own id of the row, `stevin:<board>/<page>/<ref>`.
 */
export function createStevinSource(
  endpointUrl = process.env.SCIENCE_AGENT_STEVIN_URL || "http://127.0.0.1:8620/mcp",
): McpSourceAdapter {
  const endpoint = new URL(endpointUrl);
  if (!["http:", "https:"].includes(endpoint.protocol) || endpoint.username || endpoint.password
    || endpoint.search || endpoint.hash) {
    throw new Error("Stevin URL must be the HTTP(S) address of its MCP endpoint, without credentials or a query");
  }
  const attribution = "Stevin workspace on this installation; a mark is computed by Stevin and a proved row was accepted by its Lean kernel.";
  const license = "Owner-managed; the pages belong to the person who runs Stevin";
  const manifest: McpSourceManifest = {
    id: "stevin", displayName: "Stevin",
    description: "A local Stevin workspace for mathematics: pages of claims with Lean statements a person signs, proofs checked by a Lean kernel, Mathlib search and Lean compilation. It keeps its pages, starts work that can run for hours, and pays for that work with its own model key and daily limit.",
    enabledByDefault: false,
    // A page changes under every read, and most tools write or start work.
    cache: { enabled: false, scope: "session", ttlSeconds: 0 },
    governance: {
      attribution, dataClassification: "private", license,
      networkHosts: [endpoint.hostname], termsUrl: endpoint.origin,
      maxConcurrentRequests: 4,
      maxQueueDepth: DEFAULT_MCP_RATE_LIMIT_QUEUE.maxQueueDepth,
      queueTimeoutMs: DEFAULT_MCP_RATE_LIMIT_QUEUE.queueTimeoutMs,
      maxResponseBytes: 5_000_000, minIntervalMs: 0, rateLimitGroup: "stevin",
    },
    // No existing kind names mathematics, and no other source can stand in for this one.
    kinds: [], publisher: "Local Stevin installation", schemaVersion: "1", version: "1.0.0",
    transport: { type: "mcp", mcpServerId: "stevin" },
    prompt: {
      summary: "Stevin is the user's local mathematics workspace; only its Lean kernel marks a row proved, and only the person signs a statement, on the row's url.",
      citationPolicy: "Cite a row in declare_claim's cites_dbrecord_aliases by its id, stevin:<board>/<page>/<ref>. An open row supports nothing; a refuted row supports the negated claim.",
      caveats: [
        "Formalising, proving and the other verbs on a row spend the Stevin installation's own model key and daily limit, and so do a question written with row_write, which Stevin answers unasked, and a proof offered with row_offer_proof, whose breakdown Stevin writes once it is accepted: tell the user before starting them, and that a signature is theirs to give on Stevin's page.",
        "Only the boards the person opened to programs in Stevin's settings can be reached. When Stevin answers that MCP is off or that a board is not open, relay its sentence: only the person changes that, in Stevin's settings.",
      ],
    },
    tools: Object.fromEntries(Object.entries(definitions).map(([id, definition]) => [id, {
      id, mcpToolName: id, displayName: definition.displayName, description: definition.description,
      kind: definition.kind, idempotent: !definition.writes, resultType: definition.resultType,
      inputSchema: { type: "object", additionalProperties: false, properties: definition.properties, required: definition.required },
      permission: { action: "connector", resourceTemplate: `stevin:${id}${definition.resourceSuffix ?? ""}`, summaryTemplate: definition.summary },
      ...(definition.cacheSeconds ? { cachePolicy: { enabled: true, ttlSeconds: definition.cacheSeconds } } : {}),
      retryPolicy: definition.writes ? { ...ONE_ATTEMPT, retryOn: [] }
        : { ...DEFAULT_MCP_READ_RETRY_POLICY, retryOn: [...DEFAULT_MCP_READ_RETRY_POLICY.retryOn] },
      // Every routed tool costs a line of the system prompt, and three are
      // promoted before the first model call: the tools a task starts with are
      // routed, the others are found by name through tool_search.
      routing: ENTRY_PRIORITY[id] !== undefined
        ? { keywords: ["stevin", "mathlib", "lean 4", "lean4", "theorem", "formalise", "formalize", "定理", "形式化"], mode: "prefer", priority: ENTRY_PRIORITY[id] }
        : { keywords: [], mode: "off", priority: 0 },
      timeoutMs: definition.timeoutMs,
    } satisfies McpToolManifest])),
  };

  function rowRecord(value: JsonValue | undefined): McpRecord {
    if (!isObject(value) || value.type !== "stevin.row" || !isName(value.board) || !isName(value.page) || !isName(value.ref)) {
      throw new Error("Invalid Stevin row");
    }
    const identifier = `${value.board}/${value.page}/${value.ref}`;
    if (value.id !== `stevin:${identifier}`) throw new Error("Stevin row id does not match its board, page and ref");
    const url = httpUrl(value.url)?.href;
    if (!url) throw new Error("Invalid Stevin row url");
    const { text: rawText, type: _type, url: _url, ...data } = value;
    const text = typeof rawText === "string" ? rawText : "";
    const kind = typeof value.kind === "string" ? value.kind : "row";
    const marks = Array.isArray(value.marks) ? value.marks.filter((mark): mark is string => typeof mark === "string") : [];
    const seq = typeof value.seq === "number" ? value.seq : undefined;
    const signer = typeof value.signer === "string" && value.signer ? value.signer : undefined;
    // What Stevin said of the row comes first and is dated by seq: a graph
    // node keeps the first description it was given, and a mark can change.
    const standing = [
      marks.join(", ") || "no mark",
      signer ? `statement signed by ${signer}` : isObject(value.statement) ? "statement not signed" : undefined,
      seq !== undefined ? `read at seq ${seq}` : undefined,
    ].filter(Boolean).join("; ");
    const citation = {
      identifier, identifierType: "stevin-row", label: `Stevin ${identifier}`,
      markdown: `[stevin:${identifier}](${url})`,
      role: "database-record" as const, source: manifest.id, url,
      ...(seq !== undefined ? { sourceVersion: `seq:${seq}` } : {}),
    };
    return {
      identifier, identifierType: "stevin-row", source: manifest.id, url,
      title: `Stevin ${identifier} (${kind})${text ? `: ${text.length > 120 ? `${text.slice(0, 117)}...` : text}` : ""}`,
      abstract: `[${standing}] ${text}`.trim(),
      citations: [citation], primaryCitation: citation,
      contentScope: "structured-record", fullTextRetrieved: false, peerReviewStatus: "not-applicable",
      structuredData: data, crossReferences: [], warnings: [],
    };
  }

  function exportCandidates(payload: JsonObject): { artifacts: ArtifactCandidate[]; warnings: string[] } {
    const artifacts: ArtifactCandidate[] = [];
    const warnings: string[] = [];
    const files = Array.isArray(payload.files) ? payload.files : [];
    const exportId = typeof payload.export === "string" && new RegExp(EXPORT).test(payload.export) ? payload.export : undefined;
    for (const file of files) {
      if (!isObject(file) || typeof file.name !== "string") throw new Error("Invalid Stevin export file");
      if (file.status !== "ready") {
        warnings.push(`${file.name}: ${typeof file.error === "string" ? file.error : `status ${String(file.status)}`}`);
        continue;
      }
      const known = EXPORT_FILES[file.name];
      const url = httpUrl(file.url);
      // A file is taken only from the address this source is configured for.
      if (!known || !exportId || !isName(payload.board) || !isName(payload.page)
        || !url || url.origin !== endpoint.origin || url.search || url.hash
        || FILE_PATH.exec(url.pathname)?.[1] !== file.name
        || typeof file.sha256 !== "string" || !/^[0-9a-f]{64}$/.test(file.sha256)
        || typeof file.bytes !== "number" || !Number.isInteger(file.bytes) || file.bytes < 0) {
        throw new Error(`Invalid Stevin export file: ${file.name}`);
      }
      artifacts.push({
        id: `${exportId}/${file.name}`, kind: known.kind, format: known.format,
        logicalName: `stevin-${payload.board}-${payload.page}-${file.name}`,
        ...(typeof file.mimeType === "string" ? { mimeType: file.mimeType } : {}),
        checksum: { algorithm: "sha256", value: file.sha256 }, expectedBytes: file.bytes,
        attribution, license, sourceId: manifest.id,
        sourceRecordId: `${payload.board}/${payload.page}`, sourceUrl: url.href,
      });
    }
    return { artifacts, warnings };
  }

  return {
    manifest,
    validateInput(toolId, input): ValidationResult {
      const definition = definitions[toolId];
      if (!definition) return { valid: false, issues: [{ path: "toolId", message: `Unknown tool: ${toolId}` }] };
      if (!isObject(input)) return { valid: false, issues: [{ path: "", message: "input must be an object" }] };
      const issues: ValidationIssue[] = [];
      for (const name of definition.required) {
        if (input[name] === undefined) issues.push({ path: name, message: "is required" });
      }
      for (const [name, value] of Object.entries(input)) {
        const property = definition.properties[name];
        if (!property) issues.push({ path: name, message: "is not allowed" });
        else checkProperty(name, property, value, issues);
      }
      if (definition.needsOneOf && !definition.needsOneOf.some((names) => names.every((name) => input[name] !== undefined))) {
        issues.push({ path: "", message: `give ${definition.needsOneOf.map((names) => names.join(" and ")).join(", or ")}` });
      }
      return issues.length ? { valid: false, issues } : { valid: true, input: structuredClone(input) };
    },
    async normalizeResult(context, raw) {
      const definition = definitions[context.tool.id];
      const text = raw.content.find((block) => block.type === "text");
      let payload: unknown = raw.structuredContent;
      if (payload === undefined && text?.type === "text") {
        try { payload = JSON.parse(text.text); } catch { /* not Stevin's answer: refused below */ }
      }
      if (raw.isError || !definition || !isObject(payload)) throw new Error("Invalid Stevin response");
      let records: McpRecord[] = [];
      let data: JsonObject | undefined = payload;
      if (definition.rows === "self") {
        records = [rowRecord(payload)];
        data = undefined;
      } else if (definition.rows === "row") {
        const { row: written, ...rest } = payload;
        records = [rowRecord(written)];
        data = rest;
      } else if (definition.rows === "page") {
        const { rows, ...rest } = payload;
        if (!Array.isArray(rows)) throw new Error("Stevin response must contain rows");
        records = rows.map(rowRecord);
        data = rest;
      }
      const exported = context.tool.id === "page_export" ? exportCandidates(payload) : { artifacts: [], warnings: [] };
      return {
        records,
        ...(data !== undefined ? { data } : {}),
        ...(exported.artifacts.length ? { artifacts: exported.artifacts } : {}),
        attribution, license,
        retrievedAt: context.retrievedAt, sourceId: manifest.id, toolId: context.tool.id,
        untrusted: true, warnings: exported.warnings,
      };
    },
  };
}
