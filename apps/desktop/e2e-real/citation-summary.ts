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

/** Normalise a DOI for comparison: no resolver prefix, no trailing punctuation, lower case. */
export function normalizeDoi(raw: string): string {
  return raw
    .trim()
    .replace(/^https?:\/\/(?:dx\.)?doi\.org\//iu, "")
    .replace(/^doi:\s*/iu, "")
    .replace(/[.,;:]+$/u, "")
    .toLocaleLowerCase();
}

interface Identifier {
  key: string;
  kind: "doi" | "pmid";
  index: number;
}

interface CitationEntry {
  text: string;
  pair: boolean;
}

const HEADING = /^\s{0,3}#{1,6}\s/u;
const REFERENCES_HEADING = /^\s{0,3}#{1,6}\s+(?:references|bibliography)\b/iu;
const LIST_ITEM = /^\s*(?:[-*+]|\d+[.)]|\[\d+\])\s+/u;
const IDENTIFIER_LINE = /^(?:PMID\b|DOI\b|PubMed\b|https?:\/\/|doi:\s*|10\.\d{4,9}\/)/iu;

/**
 * Break the markdown into blocks that can each describe a single cited work: a list item with its
 * continuation lines, a wrapped reference whose identifier metadata starts a line, or one line of
 * a paragraph. Prose lines are kept apart so two works mentioned in one paragraph are not paired
 * into one; pairing is limited to list items and reference blocks.
 */
function citationEntries(text: string): CitationEntry[] {
  const entries: CitationEntry[] = [];
  let current: CitationEntry | undefined;
  let inReferences = false;
  const flush = () => {
    if (current && current.text.trim()) entries.push(current);
    current = undefined;
  };
  for (const line of text.split(/\r?\n/u)) {
    if (line.trim() === "") {
      flush();
      continue;
    }
    if (HEADING.test(line)) {
      flush();
      inReferences = REFERENCES_HEADING.test(line);
      continue;
    }
    if (LIST_ITEM.test(line)) {
      flush();
      current = { text: line, pair: true };
      continue;
    }
    const indented = /^\s/u.test(line);
    const identifierLead = IDENTIFIER_LINE.test(line.trim());
    if (current && (indented || identifierLead)) {
      current.text += `\n${line}`;
      if (identifierLead) current.pair = true;
      continue;
    }
    flush();
    current = { text: line, pair: inReferences };
  }
  flush();
  return entries;
}

function identifiersIn(entry: string): Identifier[] {
  const found: Identifier[] = [];
  for (const match of entry.matchAll(/\bPMID[:\s]*(\d{6,9})\b/giu)) {
    found.push({ key: `pmid:${match[1]}`, kind: "pmid", index: match.index ?? 0 });
  }
  for (const match of entry.matchAll(/pubmed\.ncbi\.nlm\.nih\.gov\/(\d{6,9})/giu)) {
    found.push({ key: `pmid:${match[1]}`, kind: "pmid", index: match.index ?? 0 });
  }
  for (const match of entry.matchAll(/\b10\.\d{4,9}\/[^\s)\]"'<>]+/gu)) {
    const doi = normalizeDoi(match[0]);
    if (doi) found.push({ key: `doi:${doi}`, kind: "doi", index: match.index ?? 0 });
  }
  const seen = new Set<string>();
  return found
    .sort((left, right) => left.index - right.index)
    .filter((identifier) => {
      if (seen.has(identifier.key)) return false;
      seen.add(identifier.key);
      return true;
    });
}

/**
 * What a literature review cites, counted by work rather than by identifier.
 *
 * A reference entry that names both the PMID and the DOI of the same paper is
 * one work, not two. Identifiers are paired only inside one entry (a list item
 * with its continuation lines, or a paragraph): two works on one line keep two
 * identifiers of each kind and pair in order, while a reference whose PMID and
 * DOI wrap onto separate lines still pairs inside its entry.
 */
export function citationSummary(text: string): { biorxivDois: number; dois: number; pmids: number; total: number } {
  const pmids = new Set<string>();
  const dois = new Set<string>();
  const parent = new Map<string, string>();
  const find = (id: string): string => {
    let root = id;
    while (parent.get(root) !== root) root = parent.get(root)!;
    let current = id;
    while (parent.get(current) !== root) {
      const next = parent.get(current)!;
      parent.set(current, root);
      current = next;
    }
    return root;
  };
  const add = (id: string) => { if (!parent.has(id)) parent.set(id, id); };
  const merge = (left: string, right: string) => {
    const a = find(left);
    const b = find(right);
    if (a !== b) parent.set(b, a);
  };

  for (const entry of citationEntries(text)) {
    const identifiers = identifiersIn(entry.text);
    for (const identifier of identifiers) {
      add(identifier.key);
      if (identifier.kind === "pmid") pmids.add(identifier.key.slice("pmid:".length));
      else dois.add(identifier.key.slice("doi:".length));
    }
    if (!entry.pair) continue;
    const entryPmids = identifiers.filter((identifier) => identifier.kind === "pmid");
    const entryDois = identifiers.filter((identifier) => identifier.kind === "doi");
    if (entryPmids.length === 0 || entryDois.length === 0) continue;
    if (entryPmids.length === entryDois.length) {
      for (const [index, pmid] of entryPmids.entries()) merge(pmid.key, entryDois[index]!.key);
      continue;
    }
    // Unequal counts: match each DOI with its nearest PMID, one-to-one, so a
    // single DOI still attaches to the right paper when an entry names two PMIDs.
    const candidates = entryDois.flatMap((doi) =>
      entryPmids.map((pmid) => ({ doi, pmid, distance: Math.abs(doi.index - pmid.index) })));
    candidates.sort((left, right) => left.distance - right.distance || left.doi.index - right.doi.index);
    const paired = new Set<string>();
    for (const candidate of candidates) {
      if (paired.has(candidate.doi.key) || paired.has(candidate.pmid.key)) continue;
      merge(candidate.pmid.key, candidate.doi.key);
      paired.add(candidate.doi.key);
      paired.add(candidate.pmid.key);
    }
  }

  const works = new Set([...parent.keys()].map(find));
  return {
    biorxivDois: [...dois].filter((doi) => doi.startsWith("10.1101/")).length,
    dois: dois.size,
    pmids: pmids.size,
    total: works.size,
  };
}
