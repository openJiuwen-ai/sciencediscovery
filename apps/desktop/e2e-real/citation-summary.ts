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

/**
 * What a literature review cites, counted by work rather than by identifier.
 *
 * A reference entry that names both the PMID and the DOI of the same paper is
 * one work, not two. Identifiers that occur on the same line belong to the
 * same entry and are merged, so the count follows the distinct papers the
 * review cites.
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

  for (const line of text.split(/\r?\n/u)) {
    const identifiers: string[] = [];
    for (const match of line.matchAll(/\bPMID[:\s]*(\d{6,9})\b/giu)) {
      pmids.add(match[1]!);
      identifiers.push(`pmid:${match[1]}`);
    }
    for (const match of line.matchAll(/pubmed\.ncbi\.nlm\.nih\.gov\/(\d{6,9})/giu)) {
      pmids.add(match[1]!);
      identifiers.push(`pmid:${match[1]}`);
    }
    for (const match of line.matchAll(/\b10\.\d{4,9}\/[^\s)\]"'<>]+/gu)) {
      const doi = normalizeDoi(match[0]);
      if (!doi) continue;
      dois.add(doi);
      identifiers.push(`doi:${doi}`);
    }
    for (const id of identifiers) add(id);
    for (const id of identifiers.slice(1)) merge(identifiers[0]!, id);
  }

  const works = new Set([...parent.keys()].map(find));
  return {
    biorxivDois: [...dois].filter((doi) => doi.startsWith("10.1101/")).length,
    dois: dois.size,
    pmids: pmids.size,
    total: works.size,
  };
}
