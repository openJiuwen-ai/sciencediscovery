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

import { artifactSearchability } from "./searchability.js";
import { MAX_ARTIFACT_TEXT_BYTES, readArtifactText, type ArtifactTextReader } from "./artifact-text.js";
import { snippetFor } from "./snippet.js";

/** How many artifact bodies one query reads. A name hit costs nothing, so this
 *  bounds only the content scan — the part that touches the store. */
export const MAX_SCAN_ARTIFACTS = 200;

/** Across the whole query, how many bytes of artifact bodies are read. Charged
 *  per artifact from its recorded size, so one large file cannot starve the rest
 *  of the scan more than its own size. */
export const MAX_SCAN_BYTES = 16 * 1024 * 1024;

/** One artifact, as the scan needs it: the latest version's content hash, the
 *  size the catalog recorded, and the type the store reported. */
export type ArtifactScanCandidate = {
  id: string;
  name: string;
  mime?: string;
  bytes: number;
  hash: string;
};

export type ArtifactScanHit = {
  id: string;
  matched: "name" | "content";
  /** Present only for a content hit: the line the query was found on. */
  snippet?: string;
};

export type ArtifactScanSkipped = {
  binary: number;
  not_text: number;
  too_large: number;
  missing: number;
  /** Candidates the artifact or byte budget did not reach. */
  budget: number;
};

export type ArtifactScanResult = {
  /** Name hits in candidate order, then content hits in candidate order — the
   *  same precedence the result list relies on. */
  hits: ArtifactScanHit[];
  /** How many bodies were read. */
  read: number;
  chargedBytes: number;
  /** True when a budget stopped the scan before every candidate was considered. */
  truncated: boolean;
  skipped: ArtifactScanSkipped;
};

/**
 * Match a query against artifact candidates: name first, then body content.
 *
 * A candidate whose name carries the query is a hit and its body is never read
 * — the point of name-first order is both relevance and cost. Everything else
 * is measured against `artifactSearchability` and, when it is text, read through
 * `readArtifactText` under two budgets: at most `maxArtifacts` bodies and at most
 * `maxBytes` of them. A budget that stops the scan is reported as `truncated`
 * rather than silently shrinking the result.
 *
 * One artifact appears at most once, and its name hit wins: a query that matches
 * both the filename and a sentence inside the file is reported once, as a name
 * hit. An empty query matches every candidate by name, which is what the
 * workbench's search does with an empty box.
 */
export async function scanArtifacts(
  cas: ArtifactTextReader,
  candidates: readonly ArtifactScanCandidate[],
  query: string,
  options: { maxArtifacts?: number; maxBytes?: number } = {},
): Promise<ArtifactScanResult> {
  const needle = query.trim().toLocaleLowerCase();
  const maxArtifacts = Math.max(0, Math.trunc(options.maxArtifacts ?? MAX_SCAN_ARTIFACTS));
  const maxBytes = Math.max(0, Math.trunc(options.maxBytes ?? MAX_SCAN_BYTES));
  const hits: ArtifactScanHit[] = [];
  const skipped: ArtifactScanSkipped = { binary: 0, not_text: 0, too_large: 0, missing: 0, budget: 0 };
  const seen = new Set<string>();
  const pending: ArtifactScanCandidate[] = [];
  let read = 0;
  let chargedBytes = 0;
  let truncated = false;

  for (const candidate of candidates) {
    if (seen.has(candidate.id)) continue;
    seen.add(candidate.id);
    if (!needle || candidate.name.toLocaleLowerCase().includes(needle)) {
      hits.push({ id: candidate.id, matched: "name" });
      continue;
    }
    pending.push(candidate);
  }

  for (const candidate of pending) {
    if (read >= maxArtifacts || chargedBytes >= maxBytes) {
      truncated = true;
      skipped.budget += 1;
      continue;
    }
    const searchability = artifactSearchability(candidate);
    if (!searchability.searchable) {
      if (searchability.reason === "binary") skipped.binary += 1;
      else if (searchability.reason === "too_large") skipped.too_large += 1;
      else skipped.not_text += 1;
      continue;
    }
    const limit = Math.min(MAX_ARTIFACT_TEXT_BYTES, maxBytes - chargedBytes);
    const charge = candidate.bytes > 0 ? Math.min(limit, candidate.bytes) : limit;
    read += 1;
    chargedBytes += charge;
    const body = await readArtifactText(cas, { hash: candidate.hash }, { limit });
    if (!body.ok) {
      if (body.reason === "missing") skipped.missing += 1;
      else skipped.not_text += 1;
      continue;
    }
    const snippet = snippetFor(body.text, query);
    if (snippet) hits.push({ id: candidate.id, matched: "content", snippet });
  }

  return { hits, read, chargedBytes, truncated, skipped };
}
