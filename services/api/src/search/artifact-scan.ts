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

/** Across the whole query, how many bytes of artifact bodies are read. */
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
  /** The store failed on this object (integrity, IO); the scan continued. */
  unreadable: number;
  /** A zero-byte body: nothing to match, nothing to charge. */
  empty: number;
  /** Candidates the artifact or byte budget did not reach. */
  budget: number;
  /** Bodies read only in part because the remaining byte budget ran out. A hit
   *  inside the part that was read is still reported; a miss may be incomplete. */
  capped: number;
};

export type ArtifactScanResult = {
  /** Name hits in candidate order, then content hits in candidate order — the
   *  same precedence the result list relies on. */
  hits: ArtifactScanHit[];
  /** How many bodies were read successfully. */
  read: number;
  /** Bytes actually read, not an estimate from the catalog. */
  chargedBytes: number;
  /** True when a budget stopped the scan early, or a body was read only in part. */
  truncated: boolean;
  skipped: ArtifactScanSkipped;
};

function budget(value: number | undefined, fallback: number, name: string): number {
  if (value === undefined) return fallback;
  if (!Number.isFinite(value) || value < 0) {
    throw new RangeError(`${name} must be a non-negative finite number`);
  }
  return Math.trunc(value);
}

/**
 * Match a query against artifact candidates: name first, then body content.
 *
 * A candidate whose name carries the query is a hit and its body is never read
 * — the point of name-first order is both relevance and cost. Everything else
 * is measured against `artifactSearchability` and, when it is text, read through
 * `readArtifactText` under two budgets: at most `maxArtifacts` bodies and at most
 * `maxBytes` of them.
 *
 * The budget is charged what was actually read: `readArtifactText` reports
 * `bytesRead`, so an empty body, a missing object or a failed read costs
 * nothing, and a body shorter than its catalog row is charged its real length.
 * A body the remaining budget cuts short sets `truncated` and counts under
 * `capped`, because a miss inside the part that was read may be incomplete.
 *
 * One artifact appears at most once, and its name hit wins. An empty query
 * matches every candidate by name, which is what the workbench's search does
 * with an empty box.
 */
export async function scanArtifacts(
  cas: ArtifactTextReader,
  candidates: readonly ArtifactScanCandidate[],
  query: string,
  options: { maxArtifacts?: number; maxBytes?: number } = {},
): Promise<ArtifactScanResult> {
  const needle = query.trim().toLocaleLowerCase();
  const maxArtifacts = budget(options.maxArtifacts, MAX_SCAN_ARTIFACTS, "maxArtifacts");
  const maxBytes = budget(options.maxBytes, MAX_SCAN_BYTES, "maxBytes");
  const hits: ArtifactScanHit[] = [];
  const skipped: ArtifactScanSkipped = {
    binary: 0, not_text: 0, too_large: 0, missing: 0, unreadable: 0, empty: 0, budget: 0, capped: 0,
  };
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
    if (candidate.bytes <= 0) {
      // Nothing to read and nothing that could match; do not spend budget on it.
      skipped.empty += 1;
      continue;
    }
    const limit = Math.min(MAX_ARTIFACT_TEXT_BYTES, maxBytes - chargedBytes, candidate.bytes);
    let body;
    try {
      body = await readArtifactText(cas, { hash: candidate.hash }, { limit });
    } catch {
      // One corrupt or unreadable object must not sink a query that has other
      // artifacts to answer with.
      skipped.unreadable += 1;
      continue;
    }
    if (!body.ok) {
      if (body.reason === "missing") skipped.missing += 1;
      else skipped.not_text += 1;
      continue;
    }
    read += 1;
    chargedBytes += body.bytesRead;
    if (body.truncated) {
      truncated = true;
      skipped.capped += 1;
    }
    const snippet = snippetFor(body.text, query);
    if (snippet) hits.push({ id: candidate.id, matched: "content", snippet });
  }

  return { hits, read, chargedBytes, truncated, skipped };
}
