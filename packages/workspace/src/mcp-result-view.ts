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

import { neutralizeUntrustedTags } from "@sciencediscovery/tools";

/** MCP providers return canonical records for audit, citation and later
 * governed downloads. Models need a smaller, bounded view of those records;
 * the complete provider result remains available in the invocation ledger. */

export const MCP_MODEL_RESULT_MAX_BYTES = 48 * 1024;
// Reserve room for the registry's full-result reference and recovery instruction.
const MCP_VIEW_BUDGET = MCP_MODEL_RESULT_MAX_BYTES - 1_024;
const LITERATURE_SEARCH_VIEW_BUDGET = 28 * 1024 - 1_024;
// The retained copy exists so read_tool_output can page the complete safe
// result back in, and it costs a whole second copy of the provider result on
// every lossy call: a full JSON serialization plus the stored text. Measured on
// a 754 KiB Europe PMC page that is 2.8 ms; on a 29.5 MiB MCP reply it is 59 ms
// and 29.5 MiB written for a 48 KiB view. Every governed provider page is under
// 1 MiB, so retaining stays the default and 2 MiB is enough headroom; past it
// the projection keeps the honest "could not be stored" notice instead of
// duplicating a result no read_tool_output page could use anyway.
const MCP_RETENTION_MAX_BYTES = 2 * 1024 * 1024;
interface ProjectionState { lossy: boolean }
const MCP_MODEL_STRING_MAX_BYTES = 4 * 1024;
const MCP_MODEL_ARRAY_MAX_ITEMS = 25;
const MCP_MODEL_OBJECT_MAX_ENTRIES = 50;
const MAX_SAFE_MCP_DEPTH = 128;
const REDACTED_MCP_KEY = /^(?:authorization|api[_-]?key|apiToken|authToken|access[_-]?token|refresh[_-]?token|runnerToken|bearerToken|token|password|passphrase|clientSecret|secretKey|secret|credential|cookie|set-cookie|private[_-]?key)$/iu;
const RECORD_PRESENTATION_KEYS = new Set(["citations", "identifierType", "source", "fullTextRetrieved"]);
const RESULT_ENVELOPE_KEYS = new Set(["records", "data", "warnings", "sourceId", "toolId", "invocationId", "attribution", "license", "retrievedAt", "untrusted", "sourceVersion", "artifacts"]);
const CANDIDATE_KEYS = new Set(["id", "logicalName", "kind", "format", "mimeType", "sourceId", "sourceRecordId", "license", "attribution", "expectedBytes"]);
// Literature connectors copy the provider's raw entry into structuredData,
// repeating the title and abstract. Spending budget on that duplicate while
// shortening the abstract loses the content models actually cite, so these
// sources shed the duplicate payload first. Structured sources keep the generic
// order because there structuredData is the result itself.
const LITERATURE_SOURCE_IDS = new Set(["arxiv", "pubmed", "europe-pmc", "biorxiv", "medrxiv"]);
const LITERATURE_OMITTED_STRUCTURED_KEYS = new Set([
  "title", "abstract", "abstractText", "authors", "authorString", "authorList", "authorIdList", "affiliation",
  "history", "references", "meshHeadingList", "chemicalList", "grantsList", "keywordList",
  "fullTextUrlList", "fullTextIdList", "commentCorrectionList", "subsetList", "dataLinksTagsList",
  "tmAccessionTypeList", "jatsxml", "articleids", "journalInfo", "pubTypeList",
]);
// A view can be truncated because records were dropped, because a payload was
// cut, or because fields *inside* records were shortened. Only the first two
// can be recovered by asking for less; the third cannot, and telling the model
// to refine the query for it is advice that recovers nothing (#1891).
const FIELD_ONLY_INSTRUCTION = "No record was omitted; long fields (author lists, abstracts) were shortened to fit the model-view budget.";
const FIELD_ONLY_RECOVERY = " The complete result is in _retainedOutput; read it with read_tool_output.";

type JsonObject = Record<string, unknown>;

function object(value: unknown): JsonObject | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as JsonObject
    : undefined;
}

function utf8Bytes(value: unknown): number {
  return Buffer.byteLength(JSON.stringify(value), "utf8");
}

function truncateUtf8(value: string, maxBytes: number): { text: string; truncated: boolean } {
  if (Buffer.byteLength(value, "utf8") <= maxBytes) return { text: value, truncated: false };
  const characters = Array.from(value);
  let low = 0;
  let high = characters.length;
  while (low < high) {
    const middle = Math.ceil((low + high) / 2);
    if (Buffer.byteLength(characters.slice(0, middle).join(""), "utf8") <= Math.max(0, maxBytes - 3)) low = middle;
    else high = middle - 1;
  }
  return { text: `${characters.slice(0, low).join("")}...`, truncated: true };
}

function uniqueStrings(...groups: unknown[]): string[] {
  return [...new Set(groups.flatMap((group) => Array.isArray(group) ? group : [])
    .filter((value): value is string => typeof value === "string" && value.trim().length > 0))];
}

function citationText(record: JsonObject): string | undefined {
  const citation = object(record.primaryCitation);
  if (typeof citation?.markdown === "string") return citation.markdown;
  if (typeof citation?.label === "string") return citation.label;
  return undefined;
}

function compactLiteratureStructuredData(value: unknown, state: ProjectionState): unknown {
  const raw = object(value);
  if (!raw || !Object.keys(raw).some((key) => LITERATURE_OMITTED_STRUCTURED_KEYS.has(key))) {
    return compactUnknown(value, state);
  }
  state.lossy = true;
  const compacted: JsonObject = {};
  for (const [key, item] of Object.entries(raw)) {
    if (!LITERATURE_OMITTED_STRUCTURED_KEYS.has(key)) compacted[key] = item;
  }
  if (Array.isArray(raw.articleids)) {
    for (const entry of raw.articleids) {
      const idObj = object(entry);
      if (!idObj || typeof idObj.value !== "string" || !idObj.value) continue;
      if (idObj.idtype === "doi" && compacted.doi === undefined) compacted.doi = idObj.value;
      if (idObj.idtype === "pmc" && compacted.pmcid === undefined) compacted.pmcid = idObj.value;
    }
  }
  const journalInfo = object(raw.journalInfo);
  const journal = object(journalInfo?.journal);
  if (compacted.journalTitle === undefined && typeof journal?.title === "string" && journal.title) {
    compacted.journalTitle = journal.title;
  }
  if (compacted.volume === undefined && compacted.journalVolume === undefined && journalInfo?.volume !== undefined) {
    compacted.volume = journalInfo.volume;
  }
  if (compacted.issue === undefined && journalInfo?.issue !== undefined) {
    compacted.issue = journalInfo.issue;
  }
  const pubTypeList = object(raw.pubTypeList);
  if (compacted.pubType === undefined && pubTypeList?.pubType !== undefined) {
    compacted.pubType = pubTypeList.pubType;
  }
  return compactUnknown(compacted, state);
}

function compactRecord(
  record: JsonObject,
  state: ProjectionState,
  abstractMaxBytes = MCP_MODEL_STRING_MAX_BYTES,
  compactLiteraturePayload = false,
): JsonObject {
  const rawAuthors = Array.isArray(record.authors)
    ? record.authors.filter((author): author is string => typeof author === "string")
    : [];
  const authors = rawAuthors.slice(0, 8).map((author) => truncateUtf8(author, 160).text);
  const abstract = typeof record.abstract === "string"
    ? truncateUtf8(record.abstract, abstractMaxBytes)
    : undefined;
  const preserved = new Set(["identifier", "title", "authors", "abstract", "year", "url", "primaryCitation", "contentScope", "peerReviewStatus", "structuredData", "crossReferences", "warnings"]);
  if (Object.keys(record).some(key => !preserved.has(key) && !RECORD_PRESENTATION_KEYS.has(key)) || (Array.isArray(record.authors) && record.authors.length !== rawAuthors.length)
    || (record.authors !== undefined && !Array.isArray(record.authors)) || rawAuthors.length > 8
    || rawAuthors.some(author => Buffer.byteLength(author) > 160)
    || (typeof record.title === "string" && Buffer.byteLength(record.title) > 1_000)
    || abstract?.truncated) state.lossy = true;
  // Repeated primary-citation metadata is presentation-only. Distinct
  // supporting citations remain recoverable even when the preview is small.
  if (Array.isArray(record.citations) && record.citations.some(citation => {
    const entry = object(citation);
    const primary = object(record.primaryCitation);
    return !entry || !primary || entry.identifier !== primary.identifier || entry.source !== primary.source
      || entry.url !== primary.url || citationText({ primaryCitation: entry }) !== citationText(record);
  })) state.lossy = true;
  return {
    ...(record.structuredData !== undefined
      ? {
        structuredData: compactLiteraturePayload
          ? compactLiteratureStructuredData(record.structuredData, state)
          : compactUnknown(record.structuredData, state),
      }
      : {}),
    ...(record.crossReferences !== undefined ? { crossReferences: compactUnknown(record.crossReferences, state) } : {}),
    id: record.identifier,
    title: typeof record.title === "string" ? truncateUtf8(record.title, 1_000).text : record.title,
    ...(authors.length ? { authors, authorCount: rawAuthors.length,
      ...(authors.length < rawAuthors.length ? { authorsTruncated: true } : {}) } : {}),
    ...(record.year !== undefined ? { year: record.year } : {}),
    ...(record.url !== undefined ? { url: record.url } : {}),
    ...(citationText(record) ? { citation: citationText(record) } : {}),
    ...(record.contentScope !== undefined ? { contentScope: record.contentScope } : {}),
    ...(record.peerReviewStatus !== undefined ? { peerReviewStatus: record.peerReviewStatus } : {}),
    ...(abstract ? { abstract: abstract.text, ...(abstract.truncated ? { abstractTruncated: true } : {}) } : {}),
  };
}

function searchMetadata(result: JsonObject): JsonObject {
  const data = object(result.data);
  if (!data) return {};
  const keys = ["query", "batch", "detail", "queryCount", "returned", "total", "offset", "hasMore", "nextOffset", "sortBy", "sortOrder"];
  return Object.fromEntries(keys.filter((key) => data[key] !== undefined).map((key) => [key, data[key]]));
}

function artifactView(result: JsonObject, sourceId: string, toolId: string, state: ProjectionState): JsonObject | undefined {
  if (!Array.isArray(result.artifacts) || result.artifacts.length === 0) return undefined;
  const candidates = result.artifacts.map(object);
  if (!candidates.every((candidate): candidate is JsonObject => candidate !== undefined)) return undefined;
  if (candidates.length > MCP_MODEL_ARRAY_MAX_ITEMS
    || candidates.some(candidate => Object.keys(candidate).some(key => !CANDIDATE_KEYS.has(key)))
    || (Array.isArray(result.records) && result.records.length > 0)
    || result.data !== undefined
    || Object.keys(result).some(key => key !== "artifacts" && !RESULT_ENVELOPE_KEYS.has(key))) state.lossy = true;
  const view: JsonObject = {
    sourceId,
    toolId,
    ...(typeof result.invocationId === "string" ? { invocationId: result.invocationId } : {}),
    warnings: uniqueStrings(result.warnings),
    candidates: candidates.slice(0, MCP_MODEL_ARRAY_MAX_ITEMS).map((candidate) => ({
      candidateId: candidate.id,
      logicalName: candidate.logicalName,
      kind: candidate.kind,
      format: candidate.format,
      mimeType: candidate.mimeType,
      sourceId: candidate.sourceId,
      sourceRecordId: candidate.sourceRecordId,
      // Preserve the terms and estimated cost needed before download consent.
      license: candidate.license,
      attribution: candidate.attribution,
      ...(candidate.expectedBytes !== undefined ? { expectedBytes: candidate.expectedBytes } : {}),
    })),
    ...(candidates.length > MCP_MODEL_ARRAY_MAX_ITEMS
      ? { candidatesOmitted: candidates.length - MCP_MODEL_ARRAY_MAX_ITEMS, truncated: true } : {}),
    instruction: "Use artifact_download with invocationId and candidateId to download a selected candidate. A candidate has not been downloaded or read yet.",
  };
  if (utf8Bytes(view) <= MCP_VIEW_BUDGET) return view;
  state.lossy = true;
  return {
    sourceId, toolId,
    ...(typeof result.invocationId === "string" ? { invocationId: result.invocationId } : {}),
    truncated: true,
    instruction: "Artifact candidates exceeded the model-view budget. Request fewer candidates.",
  };
}

function fitEvidenceView(
  view: JsonObject,
  recordsKey: "papers" | "records",
  state: ProjectionState,
  duplicatePayloadFirst = false,
  budgetBytes = MCP_VIEW_BUDGET,
): JsonObject {
  const records = view[recordsKey] as JsonObject[];
  let omitted = 0;
  let payloadTruncated = false;
  const payloadMarker = { truncated: true, reason: "maximum size reached" };
  const reduceLargestPayload = (keys: readonly string[]): boolean => {
    const largestPayload = [
      ...records.flatMap(record => keys.map(key => ({ owner: record, key }))),
      ...(keys.includes("data") ? [{ owner: view, key: "data" }] : []),
    ].filter(({ owner, key }) => owner[key] !== undefined && owner[key] !== payloadMarker)
      .map(candidate => ({ ...candidate, bytes: utf8Bytes(candidate.owner[candidate.key]) }))
      .filter(candidate => candidate.bytes > utf8Bytes(payloadMarker))
      .toSorted((left, right) => right.bytes - left.bytes)[0];
    if (!largestPayload) return false;
    largestPayload.owner[largestPayload.key] = payloadMarker;
    payloadTruncated = true;
    return true;
  };
  while (utf8Bytes(view) > budgetBytes - 256) {
    state.lossy = true;
    if (duplicatePayloadFirst && reduceLargestPayload(["structuredData"])) continue;
    const withAbstract = records
      .filter((record) => typeof record.abstract === "string" && Buffer.byteLength(record.abstract, "utf8") > 256)
      .toSorted((left, right) => Buffer.byteLength(String(right.abstract), "utf8") - Buffer.byteLength(String(left.abstract), "utf8"))[0];
    if (withAbstract) {
      const current = String(withAbstract.abstract);
      const shortened = truncateUtf8(current.replace(/\.\.\.$/, ""), Math.max(256, Math.floor(Buffer.byteLength(current, "utf8") / 2)));
      withAbstract.abstract = shortened.text;
      withAbstract.abstractTruncated = true;
      continue;
    }
    const withAuthors = records.findLast((record) => Array.isArray(record.authors) && record.authors.length > 1);
    if (withAuthors) {
      (withAuthors.authors as unknown[]).pop();
      withAuthors.authorsTruncated = true;
      continue;
    }
    // Reduce business payloads before sacrificing record identity. Per-field
    // limits alone cannot bound a wide structured document or reference list.
    if (reduceLargestPayload(["structuredData", "crossReferences", "data"])) continue;
    if (records.length > 1) {
      records.pop();
      omitted += 1;
      continue;
    }
    break;
  }
  if (omitted) {
    view.recordsOmitted = omitted;
    view.truncated = true;
  }
  const recordsTruncated = records.some((record) => record.abstractTruncated === true || record.authorsTruncated === true);
  if (recordsTruncated || payloadTruncated) view.truncated = true;
  if (view.truncated === true) {
    const detail = view.sourceId === "arxiv" ? " Use get_paper with an arXiv identifier when a full abstract is needed." : "";
    if (payloadTruncated) {
      view.instruction = "Some evidence was omitted to fit the model-view budget. See _retainedOutput for recovery availability and instructions."
        + (view.hasMore === true ? " Use nextOffset to request the next result page." : "");
    } else if (omitted) {
      view.instruction = view.hasMore === true
        ? `Use nextOffset to request the next result page.${detail}`
        : `Refine the query or lower the result limit.${detail}`;
    } else {
      // Every record is still here and only fields inside them were shortened.
      // Record-level advice ("refine the query or lower the limit") cannot
      // recover a shortened author list, so this case names what actually
      // happened; the recovery path is appended once the retained copy is known
      // (#1891).
      view.instruction = FIELD_ONLY_INSTRUCTION;
      if (view.hasMore === true) view.instruction += " Use nextOffset to request the next result page.";
    }
  }
  if (utf8Bytes(view) <= budgetBytes) return view;
  return {
    sourceId: view.sourceId,
    toolId: view.toolId,
    ...(view.invocationId ? { invocationId: view.invocationId } : {}),
    truncated: true,
    instruction: "The MCP result exceeded the model-view budget. Refine the request or lower its result limit.",
  };
}

function evidenceView(result: JsonObject, sourceId: string, toolId: string, state: ProjectionState): JsonObject | undefined {
  if (!Array.isArray(result.records)) return undefined;
  const data = object(result.data);
  // Generic MCP broker envelopes also carry an empty records array. Their
  // actionable content lives in data and must not be mistaken for an empty
  // literature/search result.
  if (result.records.length === 0 && data?.returned === undefined
    && (data?.content !== undefined || data?.structuredContent !== undefined)) return undefined;
  const recordObjects = result.records.map(object);
  if (!recordObjects.every((record): record is JsonObject => record !== undefined)) return undefined;
  const recordsKey = sourceId === "arxiv" ? "papers" : "records";
  const recordWarnings = recordObjects.flatMap((record) => record.warnings ?? []);
  const view: JsonObject = {
    sourceId,
    toolId,
    ...(typeof result.invocationId === "string" ? { invocationId: result.invocationId } : {}),
    ...searchMetadata(result),
    returned: object(result.data)?.returned ?? recordObjects.length,
    warnings: uniqueStrings(result.warnings, recordWarnings),
    ...(result.data !== undefined ? { data: compactUnknown(result.data, state) } : {}),
    [recordsKey]: recordObjects.map((record) => compactRecord(
      record,
      state,
      sourceId === "arxiv" && toolId === "get_paper" ? 24_000 : undefined,
      LITERATURE_SOURCE_IDS.has(sourceId),
    )),
  };
  if (view.hasMore === true && !view.instruction) {
    view.instruction = "Use nextOffset to request the next result page.";
  }
  if (Object.keys(result).some(key => !RESULT_ENVELOPE_KEYS.has(key))) state.lossy = true;
  const isLiteratureSearch = LITERATURE_SOURCE_IDS.has(sourceId) && toolId.includes("search");
  return fitEvidenceView(view, recordsKey, state, LITERATURE_SOURCE_IDS.has(sourceId), isLiteratureSearch ? LITERATURE_SEARCH_VIEW_BUDGET : MCP_VIEW_BUDGET);
}

function compactUnknown(value: unknown, state: ProjectionState, depth = 0): unknown {
  if (typeof value === "string") {
    const compacted = truncateUtf8(value, MCP_MODEL_STRING_MAX_BYTES);
    if (compacted.truncated) state.lossy = true;
    return compacted.truncated ? { text: compacted.text, truncated: true } : value;
  }
  if (value === null || typeof value !== "object") return value;
  if (depth >= 6) { state.lossy = true; return { truncated: true, reason: "maximum depth reached" }; }
  if (Array.isArray(value)) {
    const items = value.slice(0, MCP_MODEL_ARRAY_MAX_ITEMS).map((item) => compactUnknown(item, state, depth + 1));
    if (value.length > items.length) state.lossy = true;
    return value.length > items.length ? [...items, { omittedItems: value.length - items.length, truncated: true }] : items;
  }
  const entries = Object.entries(value as JsonObject);
  const compacted = Object.fromEntries(entries.slice(0, MCP_MODEL_OBJECT_MAX_ENTRIES)
    .map(([key, item]) => [key, compactUnknown(item, state, depth + 1)]));
  if (entries.length > MCP_MODEL_OBJECT_MAX_ENTRIES) {
    state.lossy = true;
    compacted._projection = { omittedFields: entries.length - MCP_MODEL_OBJECT_MAX_ENTRIES, truncated: true };
  }
  return compacted;
}

/** Project an MCP result for model consumption while leaving the full result
 * untouched for details, CAS, audit and governed follow-up operations. */
export function mcpModelResultView(result: unknown, sourceId: string, toolId: string): { view: JsonObject; lossy: boolean; retainedContent?: string } {
  const safety = { incomplete: false, ancestors: new WeakSet<object>() };
  const safe = safeMcpValue(result, safety, 0);
  const state: ProjectionState = { lossy: safety.incomplete };
  const view = projectResult(safe, sourceId, toolId, state);
  // Serialize only when real business information was omitted. A depth/cycle
  // marker is not a complete result and must never receive a recovery ref.
  const retention = state.lossy && !safety.incomplete ? mcpRetainedContent(safe) : {};
  // Field-level reduction is the one truncated shape whose full content is
  // recoverable from the retained copy, so name that path here — but only when
  // a copy was actually stored, rather than promising a ref that is not there.
  if (typeof view.instruction === "string"
    && view.instruction.startsWith(FIELD_ONLY_INSTRUCTION)
    && retention.content !== undefined) {
    view.instruction = view.instruction.replace(FIELD_ONLY_INSTRUCTION, FIELD_ONLY_INSTRUCTION + FIELD_ONLY_RECOVERY);
  }
  if (state.lossy && retention.content === undefined) {
    view._retainedOutput = { instruction: retention.tooLarge
      ? `Content was omitted; the full result could not be stored for re-reading because it is larger than the ${MCP_RETENTION_MAX_BYTES / (1024 * 1024)} MiB retention budget. Re-run with a narrower request or explicit pagination.`
      : "Content was omitted; the full result could not be stored because the provider result cannot be safely serialized. Re-run with a narrower request or explicit pagination." };
  }
  return { view, lossy: state.lossy, ...(retention.content !== undefined ? { retainedContent: retention.content } : {}) };
}

function projectResult(result: unknown, sourceId: string, toolId: string, state: ProjectionState): JsonObject {
  const canonical = object(result);
  const artifacts = canonical ? artifactView(canonical, sourceId, toolId, state) : undefined;
  if (artifacts) return artifacts;
  const evidence = canonical ? evidenceView(canonical, sourceId, toolId, state) : undefined;
  if (evidence) return evidence;
  const compacted = compactUnknown(result, state);
  if (utf8Bytes(compacted) <= MCP_VIEW_BUDGET) return object(compacted) ?? { result: compacted };
  state.lossy = true;
  let preview = truncateUtf8(JSON.stringify(compacted), MCP_VIEW_BUDGET - 1_024).text;
  let fallback: JsonObject = {
    sourceId,
    toolId,
    truncated: true,
    preview,
    instruction: "The MCP result exceeded the model-view budget. Refine the request or lower its result limit.",
  };
  while (utf8Bytes(fallback) > MCP_VIEW_BUDGET && Buffer.byteLength(preview, "utf8") > 256) {
    preview = truncateUtf8(preview.replace(/\.\.\.$/, ""), Math.floor(Buffer.byteLength(preview, "utf8") / 2)).text;
    fallback = { ...fallback, preview };
  }
  return fallback;
}

/** Copy through a finite safety boundary before projecting. Credential and URL
 * policies apply to both views; cycles and excessive depth cannot fail a call. */
function safeMcpValue(value: unknown, state: { incomplete: boolean; ancestors: WeakSet<object> }, depth: number): unknown {
  if (typeof value === "string") return neutralizeUntrustedTags(value);
  if (value === null || typeof value === "boolean") return value;
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value !== "object") { state.incomplete = true; return "[unsupported value]"; }
  if (depth >= MAX_SAFE_MCP_DEPTH) { state.incomplete = true; return "[max-depth]"; }
  if (state.ancestors.has(value)) { state.incomplete = true; return "[circular]"; }
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value.toISOString();
  state.ancestors.add(value);
  try {
    if (Array.isArray(value)) return value.map(item => safeMcpValue(item, state, depth + 1));
    return Object.fromEntries(Object.entries(value).filter(([key, item]) => key !== "sourceUrl" && item !== undefined)
      .map(([key, item]) => [key, REDACTED_MCP_KEY.test(key) ? "[redacted]" : safeMcpValue(item, state, depth + 1)]));
  } finally { state.ancestors.delete(value); }
}

/** A retention failure cannot replace a successfully projected result with an error. */
function mcpRetainedContent(result: unknown): { content?: string; tooLarge?: boolean } {
  // The size is checked before serializing, so a result far past the bound
  // costs one allocation-free walk instead of a whole JSON string that is then
  // thrown away. Measured on a 29.5 MiB MCP reply: 41 ms and nothing stored with
  // the gate, against 101 ms and a 29.5 MiB string without it.
  if (exceedsUtf8Budget(result, MCP_RETENTION_MAX_BYTES)) return { tooLarge: true };
  try {
    const content = JSON.stringify(result);
    // Escaping can push a tree that fitted the estimate over the bound; the
    // exact text decides, so an oversized one is never handed to the store.
    if (content === undefined || Buffer.byteLength(content, "utf8") > MCP_RETENTION_MAX_BYTES) return { tooLarge: true };
    return { content };
  } catch { return { tooLarge: false }; }
}

/** Serialized-size walk with early exit, over the already-safe copy (acyclic,
 * depth-bounded), so it never needs recursion or a visited set.
 *
 * Every charge is a lower bound on what JSON adds: under-estimating only sends
 * an oversized tree through the exact check below, while over-estimating would
 * refuse a result that fits and take its recovery reference away. */
function exceedsUtf8Budget(value: unknown, budget: number): boolean {
  let remaining = budget;
  const pending: unknown[] = [value];
  while (pending.length > 0) {
    const node = pending.pop();
    // A hole in an array copies through as `undefined` and serializes as `null`.
    if (typeof node === "string") remaining -= Buffer.byteLength(node, "utf8") + 2;
    else if (node === null) remaining -= 4;
    else if (Array.isArray(node)) {
      remaining -= 2 + Math.max(0, node.length - 1);
      for (const item of node) pending.push(item);
    } else if (typeof node === "object") {
      const entries = Object.entries(node as JsonObject);
      remaining -= 2 + Math.max(0, entries.length - 1);
      for (const [key, item] of entries) {
        remaining -= key.length + 3;
        pending.push(item);
      }
    } else remaining -= node === undefined ? 4 : String(node).length;
    if (remaining < 0) return true;
  }
  return false;
}
