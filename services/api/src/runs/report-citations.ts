// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0 (the "License");

import type { ComposerReference, MemoryGraphMatchResponse, MemoryGraphNodeLabel } from "@sciencediscovery/schema";
import { ArtifactPublicationError } from "@sciencediscovery/workspace";

const REPAIR_GUIDANCE = "Use already visible citation tools directly; discover only deferred tools. "
  + "For an existing Paper, uploaded PDF, or WebPage with full text in the graph, call declare_evidence then declare_claim with cites_evidence_aliases. "
  + "For retrieved database records, use declare_claim with cites_dbrecord_aliases. "
  + "Write the matching aliases beside supported claims, retain academic citations, then retry declare_artifact. "
  + "Do not fabricate sources or aliases. If no supported source can be registered, report the blocker; the unpublished file remains in the workspace.";

const PLATFORM_ALIAS = /[[（【]((?:evidence|artifact|sourcefile|dbrecord)\d+)[\]）】]/gu;

function reportProse(body: string): string {
  // Examples in fenced or inline code are not report citations.
  return body.replace(/^(`{3,}|~{3,})[^\n]*\n[\s\S]*?^\1\s*$/gm, "").replace(/(`+)[^\n]*?\1/gu, "");
}

/**
 * Citation-like structure that must not become publishable merely because a
 * report carries no URL/DOI/`\cite` literal. Mirrors the structural detector
 * used by the offline Reviewer (packages/provenance/src/citation-review.ts)
 * while ignoring code examples and numeric data vectors.
 */
function reportHasCitationStructure(prose: string): boolean {
  const referenceHeading = /^(?:#{1,6}\s*)?(?:references|bibliography|sources|literature cited|works cited|参考文献|引用依据|引用文献|参考资料|参考来源|文献|来源)\s*[:：]?\s*$/iu;
  const referenceEntry = /^\s*(?:[-*]\s*)?(?:\[\d+\]\s+\S|\[\^[^\]]+\]:\s*\S|\d{1,3}(?:\.(?!\d)|[)）、])\s+\S|L\d{1,4}\s*[:：]\s*\S)/iu;
  const lines = prose.split(/\r?\n/u);
  const bodyLines: string[] = [];
  let hasReferenceBlock = false;
  let inReferenceSection = false;
  for (const line of lines) {
    if (referenceHeading.test(line.trim())) {
      hasReferenceBlock = true;
      inReferenceSection = true;
      continue;
    }
    if (referenceEntry.test(line)) {
      hasReferenceBlock = true;
      inReferenceSection = true;
      continue;
    }
    if (inReferenceSection) {
      if (line.trim()) continue;
      inReferenceSection = false;
    }
    bodyLines.push(line);
  }
  const text = bodyLines.join("\n");
  // Single numbers and ranges are citation markers; comma-separated numeric
  // lists remain data vectors. Restrict bare parenthesized markers to 1-3
  // digits so ordinary years such as (2024) do not count.
  const numericMarkers = [...text.matchAll(/[\[【（(]\s*(\d{1,3}(?:\s*[-–—]\s*\d{1,3})?)\s*[\]】）)]/gu)]
    .filter((match) => {
      const numbers = match[1]!.split(/\s*[-–—]\s*/u);
      if (numbers.length < 2) return true;
      const prefix = text.slice(text.lastIndexOf("\n", match.index) + 1, match.index);
      return !/(?:[A-Za-z][A-Za-z0-9]*_[A-Za-z0-9_]+|[=:])\s*(?:\|\s*)?$/u.test(prefix);
    });
  const hasDomainLabelMarker = /[\[【（(]\s*L\d{1,4}\s*[\]】）)]/iu.test(text);
  const hasFootnoteMarker = /\[\^[^\]]+\]/u.test(text);
  const hasAuthorYearMarker = /\(\s*(?!(?:Version|Release|Revision|Copyright|Updated|Since|Year|Figure|Table|Chapter|Section|Model|No\.)\b)[A-Z][A-Za-z'’.-]+(?:\s+(?:et\s+al\.?|and\s+[A-Z][A-Za-z'’.-]+|&\s*[A-Z][A-Za-z'’.-]+))?[,\s]+(?:19|20)\d{2}[a-z]?(?:\s*[,;][^()\n]*)?\s*\)|\b[A-Z][A-Za-z'’.-]+\s+et\s+al\.?\s*\(\s*(?:19|20)\d{2}[a-z]?\s*\)|\b[A-Z][A-Za-z'’.-]+\s+(?:and|&)\s+[A-Z][A-Za-z'’.-]+\s*\(\s*(?:19|20)\d{2}[a-z]?\s*\)|\b[A-Z][A-Za-z'’.-]+\s+et\s+al\.?[,\s]+(?:19|20)\d{2}[a-z]?\b/u.test(text);
  // A superscript citation follows punctuation or whitespace; a marker glued
  // to a letter/digit is an exponent/unit (cm², x<sup>2</sup>).
  const hasSuperscriptMarker = new RegExp(
    `(?:^|[\\s.,;:!?。；：！？)）\\]])(?:<sup>\\s*\\d+(?:\\s*[-–—,]\\s*\\d+)*\\s*<\\/sup>|[¹²³⁴⁵⁶⁷⁸⁹⁰]+)`,
    "u",
  ).test(text);
  return hasReferenceBlock
    || numericMarkers.length > 0
    || hasDomainLabelMarker
    || hasFootnoteMarker
    || hasAuthorYearMarker
    || hasSuperscriptMarker;
}

/** Enforce structural citation integrity, not the semantic sufficiency of evidence. */
export function assertReportCitationContract(kind: string, body: string, references: readonly ComposerReference[], enabled: boolean): void {
  if (!enabled || !["markdown", "latex", "report"].includes(kind)) return;
  const prose = reportProse(body);
  const aliases = [...new Set([...prose.matchAll(PLATFORM_ALIAS)].map(match => match[1]!))];
  const missingAliases = aliases.filter(alias => !references.some(reference => reference.label === alias
    && reference.kind === alias.replace(/\d+$/, "") && reference.id.trim().length > 0));
  if (missingAliases.length) {
    throw new ArtifactPublicationError({
      code: "ARTIFACT_CITATION_UNRESOLVED", retryable: true,
      message: "Report publication blocked: platform citation aliases have no matching registered reference.",
      missingAliases, guidance: REPAIR_GUIDANCE,
    });
  }
  const hasSources = /\[[^\]\n]+\]\(https?:\/\/[^\s)]+\)|^\s*\[[^\]\n]+\]:\s*https?:\/\/|\\cite\w*\{[^}]+\}|https?:\/\/(?:dx\.)?doi\.org\//mu.test(prose);
  if ((hasSources || reportHasCitationStructure(prose)) && !aliases.length) {
    throw new ArtifactPublicationError({
      code: "ARTIFACT_CITATION_REQUIRED", retryable: true,
      message: "Report publication blocked: source citations require registered platform aliases in the report body.",
      guidance: REPAIR_GUIDANCE,
    });
  }
}

/** The graph read used by the delivery-time citation check. */
export interface ReportCitationGraph {
  byNodeType(nodeTypes: MemoryGraphNodeLabel[], sessionId?: string): Promise<Pick<MemoryGraphMatchResponse, "hits">>;
}

/**
 * Report references that match neither a successfully read WebPage/Paper/DbRecord
 * in the cited Session's graph nor an equivalent identifier (DOI, arXiv, PMC, PMID).
 *
 * This is a warning, not a publication gate: canonical DOI/publisher links can
 * legitimately differ from the URL that was fetched, so an unmatched reference
 * is flagged for the agent to fix rather than blocked.
 */
export async function unverifiedReportCitations(input: {
  body: string;
  references: readonly ComposerReference[];
  sessionId: string;
  graph: ReportCitationGraph | null | undefined;
}): Promise<string[]> {
  if (!input.graph) return [];
  const urls = reportCitationUrls(input.body);
  if (!urls.length) return [];
  const sessions = [...new Set([
    input.sessionId,
    ...input.references.map(reference => reference.sessionId).filter((value): value is string => Boolean(value)),
  ])];
  const verified = new Set<string>();
  let checked = false;
  for (const sessionId of sessions) {
    try {
      const result = await input.graph.byNodeType(["WebPage", "Paper", "DbRecord"], sessionId);
      checked = true;
      for (const hit of result.hits) addVerifiedCitationKeys(hit.extra, verified);
    } catch {
      // Best effort: a graph read failure must not block publication.
    }
  }
  if (!checked) return [];
  return urls.filter(url => !matchesVerifiedCitation(citationKeys(url), verified));
}

function matchesVerifiedCitation(keys: string[], verified: Set<string>): boolean {
  for (const key of keys) {
    if (verified.has(key)) return true;
    if (key.startsWith("doi:")) {
      for (const candidate of verified) {
        // The same DOI may carry a URL path suffix (`.../full`, `/pdf`).
        if (candidate.startsWith(`${key}/`) || key.startsWith(`${candidate}/`)) return true;
      }
    }
  }
  return false;
}

/** External URLs cited by the report body, excluding code examples. */
export function reportCitationUrls(body: string): string[] {
  const prose = reportProse(body);
  const found = new Set<string>();
  const add = (raw: string | undefined): void => {
    if (!raw) return;
    const cleaned = cleanCitationUrl(raw);
    if (cleaned) found.add(cleaned);
  };
  for (const match of prose.matchAll(/\]\((https?:\/\/[^\s)]+)(?:\s+["'][^"']*["'])?\)/gu)) add(match[1]);
  for (const match of prose.matchAll(/^\s*\[[^\]\n]+\]:\s*(https?:\/\/\S+)/gmu)) add(match[1]);
  for (const match of prose.matchAll(/https?:\/\/[^\s<>"']+/gu)) add(match[0]);
  return [...found];
}

function cleanCitationUrl(raw: string): string {
  let value = raw.trim();
  while (/[.,;:!?，。；：、]$/u.test(value)) value = value.slice(0, -1);
  for (;;) {
    const last = value.at(-1);
    if (last !== ")" && last !== "）") break;
    const opens = (value.match(/[(]/gu)?.length ?? 0) + (value.match(/[（]/gu)?.length ?? 0);
    const closes = (value.match(/[)]/gu)?.length ?? 0) + (value.match(/[）]/gu)?.length ?? 0);
    if (closes <= opens) break;
    value = value.slice(0, -1);
  }
  return value;
}

function addVerifiedCitationKeys(extra: Record<string, unknown> | undefined, verified: Set<string>): void {
  if (!extra) return;
  for (const field of ["url", "link", "identifier"] as const) {
    const value = extra[field];
    if (typeof value === "string" && value.trim()) {
      for (const key of citationKeys(value)) verified.add(key);
    }
  }
  const sourceRefs = extra.source_refs;
  if (Array.isArray(sourceRefs)) {
    for (const ref of sourceRefs) {
      if (typeof ref === "string") for (const key of citationKeys(ref)) verified.add(key);
    }
  }
  const identifier = typeof extra.identifier === "string" ? extra.identifier.trim() : "";
  const type = typeof extra.identifier_type === "string" ? extra.identifier_type.toLowerCase().replace(/[^a-z]/gu, "") : "";
  if (!identifier || !type) return;
  if (type === "doi") verified.add(`doi:${identifier.toLowerCase()}`);
  else if (type === "pmid" || type === "pubmed") verified.add(`pmid:${identifier}`);
  else if (type === "pmcid" || type === "pmc") verified.add(`pmc:${identifier.toLowerCase()}`);
  else if (type === "arxiv") verified.add(`arxiv:${identifier.toLowerCase()}`);
  else verified.add(`${type}:${identifier.toLowerCase()}`);
}

/** Normalized identity keys for a report URL: DOI, arXiv, PMC, PMID, and host/path. */
function citationKeys(raw: string): string[] {
  const keys = new Set<string>();
  let value = raw.trim();
  try { value = decodeURIComponent(value); } catch { /* keep the raw value */ }
  for (const match of value.matchAll(/(10\.\d{4,9}\/[^\s"'<>，。；]+)/gu)) {
    const found = match[1];
    if (!found) continue;
    const doi = found.replace(/[.,;:!?，。；：、)\]]+$/u, "").toLowerCase();
    if (doi) keys.add(`doi:${doi}`);
  }
  for (const match of value.matchAll(/arxiv\.org\/(?:abs|pdf|html)\/(\d{4}\.\d{4,5})(?:v\d+)?/giu)) {
    if (match[1]) keys.add(`arxiv:${match[1]}`);
  }
  for (const match of value.matchAll(/(PMC\d+)/giu)) {
    if (match[1]) keys.add(`pmc:${match[1].toLowerCase()}`);
  }
  for (const match of value.matchAll(/pubmed\.ncbi\.nlm\.nih\.gov\/(\d+)/giu)) {
    if (match[1]) keys.add(`pmid:${match[1]}`);
  }
  try {
    const url = new URL(value);
    const host = url.hostname.toLowerCase().replace(/^www\./u, "");
    let path = url.pathname;
    try { path = decodeURIComponent(path); } catch { /* keep the encoded path */ }
    const normalizedPath = path.replace(/\/+$/u, "").toLowerCase();
    keys.add(`url:${host}${normalizedPath}`);
    // A rendered page and its raw Markdown/PDF source often share a long stem
    // (TUNING_GUIDE_ArduCopter.html vs .../TUNING_GUIDE_ArduCopter.md).
    const stem = normalizedPath.split("/").at(-1)?.replace(/\.[a-z0-9]{1,8}$/u, "") ?? "";
    if (stem.length >= 12 && /[a-z]/u.test(stem) && !["index", "readme", "default"].includes(stem)) {
      keys.add(`stem:${stem}`);
    }
  } catch {
    // A bare identifier (DOI, PMID) is still covered by the keys above.
  }
  return [...keys];
}
