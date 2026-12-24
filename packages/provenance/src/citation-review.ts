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

import { randomUUID } from "node:crypto";

import type {
  ArtifactReviewFinding,
  ArtifactReviewRun,
  ScientificArtifactVersion,
} from "@sciencediscovery/schema";
import { formatExternalUrl } from "@sciencediscovery/schema";

import { normalizeEvidenceAlias } from "./review-policy.js";
import type { CitationSourceProbe, LiteratureCitationCandidate } from "./review-policy.js";

export const SMART_CITATION_REVIEW_INSTRUCTIONS = [
  "Citation review: follow the built-in citation-reviewer protocol.",
  "The supplied source snapshot was returned by governed literature search. Do not call tools or search for other sources.",
  "Work in this strict order: (1) verify paper identity, then (2) check whether the nearby Artifact claim is supported. Use the target reference and source snapshot for identity verification.",
  "After identity verification, compare the target citation's nearby Artifact claim with the verified metadata, abstract, and supplied Evidence Bundle. Check the conclusion, population, intervention or method, outcome, and stated scope; an abstract supports only what it actually says.",
  "Return CITATION_CLAIM_NOT_SUPPORTED only for a clear contradiction or an over-broad claim that the available source information does not support. If abstract and public information are not enough to decide, set Citation status to INCONCLUSIVE without inventing a finding. Do not download full text.",
].join("\n");

export interface CitationStructure {
  /** Code-stripped prose with reference headings/entries removed. */
  prose: string;
  hasReferenceHeading: boolean;
  hasReferenceEntry: boolean;
  numericMarkers: string[];
  numericDefinitions: Set<string>;
  domainLabelMarkers: string[];
  domainDefinitions: Set<string>;
  footnoteMarkers: string[];
  footnoteDefinitions: Set<string>;
  hasDomainLabelMarker: boolean;
  hasAuthorYearMarker: boolean;
  hasSuperscriptMarker: boolean;
  hasInlineSourceLink: boolean;
}

/** Normalize full-width brackets, digits, and Latin letters used in citation markers.
 *  Full-width parentheses are preserved so English `(1)` in equations and figures is
 *  not confused with a citation marker.
 */
export function normalizeCitationBrackets(value: string): string {
  return value
    .replace(/[\uFF10-\uFF19\uFF21-\uFF3A\uFF41-\uFF5A]/gu, (char) => String.fromCharCode(char.charCodeAt(0) - 0xFEE0))
    .replace(/［/gu, "[").replace(/］/gu, "]")
    .replace(/【/gu, "[").replace(/】/gu, "]")
    .replace(/〔/gu, "（").replace(/〕/gu, "）")
    .replace(/．/gu, ".");
}

export function stripCitationCode(value: string): string {
  return value
    .replace(/^(`{3,}|~{3,})[^\n]*\n[\s\S]*?^\1\s*$/gm, "")
    .replace(/(`+)[^\n]*?\1/gu, "");
}

/** Shared reference-section heading matcher, including explanatory parentheses. */
export function isReferenceHeading(line: string): boolean {
  return /^\s*(?:#{1,6}\s*)?(?:\d+(?:\.\d+)*[.)、]?\s*)?(?:references|bibliography|sources|literature cited|works cited|参考文献|引用依据|引用文献|参考资料|参考来源|文献|来源)(?:\s*[（(][^）)]*[）)])?\s*[:：]?\s*$/iu.test(line.trim());
}

function parseReferenceEntry(line: string, inReferenceSection = false): { numericId?: string; footnoteId?: string; domainId?: string } | undefined {
  const trimmed = line.trim();
  if (!trimmed) return undefined;
  const bullet = trimmed.match(/^[-*]\s+(.*)$/u);
  const candidate = bullet ? bullet[1]! : trimmed;
  const footnote = candidate.match(/^\[\^([^\]]+)\]:\s*\S/u);
  if (footnote) return { footnoteId: footnote[1]! };
  const numeric = candidate.match(/^\[(\d+)\]\s*[:：]?\s*\S/u)
    ?? (inReferenceSection ? candidate.match(/^(\d{1,3})(?:\.(?!\d)\s+|[)）、]\s*)\S/u) : undefined);
  if (numeric) return { numericId: numeric[1] ?? numeric[2]! };
  if (inReferenceSection) {
    const domain = candidate.match(/^\[?(L\d{1,4})\]?\s*[:：]\s*\S/iu);
    if (domain) return { domainId: domain[1]!.toUpperCase() };
  }
  return undefined;
}

const DOMAIN_LABEL_ENTRY_PATTERN = /^(?:[-*]\s+)?\[?(L\d{1,4})\]?\s*[:：]\s*\S/iu;
const DOMAIN_LABEL_MARKER_PATTERN = /\[(L\d{1,4})\]|（(L\d{1,4})）|\((L\d{2,4})\)/giu;
const ZERO_PADDED_DOMAIN_LABEL = /^L0\d{1,3}$/u;

function parseDomainEntry(line: string): string | undefined {
  const id = line.trim().match(DOMAIN_LABEL_ENTRY_PATTERN)?.[1];
  return id?.toUpperCase();
}

const SUPERSCRIPT_PATTERN = /<sup>\s*(\d+(?:\s*[-–—,]\s*\d+)*)\s*<\/sup>|((?:[¹²³⁴⁵⁶⁷⁸⁹⁰]+)(?:[⁻⁺–—,\-][¹²³⁴⁵⁶⁷⁸⁹⁰]+)*)/gu;
// A superscript glued to a word is normally a citation (folds¹), while a unit or
// a single-letter variable/exponent (cm², x<sup>2</sup>, R<sup>2</sup>) is not.
const SUPERSCRIPT_UNIT_TOKENS = new Set([
  "m", "km", "dm", "cm", "mm", "um", "µm", "nm", "pm",
  "kg", "g", "mg", "µg", "ug",
  "s", "ms", "µs", "us", "ns", "min", "h", "d", "yr",
  "mol", "mmol", "µmol", "umol", "M", "mM", "µM", "uM",
  "Hz", "kHz", "MHz", "GHz", "Pa", "kPa", "MPa", "GPa",
  "J", "kJ", "MJ", "W", "kW", "MW", "V", "mV", "kV", "A", "mA",
  "K", "N", "kN", "L", "mL", "dL", "ppm", "ppb",
]);
// Word-attached exponents in ordinary scientific prose (Distance², radius²)
// are not citations; matching is case-insensitive for these nouns.
const SUPERSCRIPT_QUANTITY_TOKENS = new Set([
  "distance", "radius", "diameter", "area", "volume", "length", "width", "height",
  "depth", "thickness", "mass", "weight", "speed", "velocity", "acceleration",
  "force", "energy", "power", "pressure", "temperature", "concentration", "density",
  "intensity", "frequency", "wavelength", "angle", "slope", "ratio", "variance",
  "deviation", "error", "coefficient", "score", "count", "size", "rate",
  "time", "sum", "difference", "product", "field", "voltage", "current",
  "resistance", "dose", "flux", "charge", "potential", "gradient", "derivative",
  "integral", "mean", "median", "sample", "population", "signal", "noise",
  "amplitude", "phase", "quantum", "yield", "load", "stress", "strain",
  "moment", "inertia", "momentum", "entropy", "enthalpy", "capacity",
  "conductance", "reactance", "impedance", "activity",
  "loss", "reward", "penalty", "residual", "norm", "covariance", "correlation",
  "probability", "likelihood", "hessian", "jacobian", "laplacian", "operator",
  "matrix", "vector", "tensor", "scalar", "weight", "bias", "kernel", "logit",
  "margin", "threshold", "accuracy", "precision", "recall", "metric",
]);
// A word-attached superscript is normally a citation (folds¹, model¹). Treat
// it as an exponent only in an explicit exponent context such as `² term` or
// `²/`, in addition to the unit and quantity tokens above and signed charges
// such as `cm⁻²` / `Ca²⁺`.
const SUPERSCRIPT_EXPONENT_FOLLOW = /^\s*(?:terms?\b|units?\b|factors?\b|scales?\b|laws?\b|decays?\b|[/^·•*])/iu;

function isSuperscriptCitation(prose: string, match: RegExpExecArray): boolean {
  const before = prose.slice(prose.lastIndexOf("\n", match.index) + 1, match.index);
  if (/[⁻⁺]$/u.test(before)) return false;
  const token = before.match(/([A-Za-z0-9_]+)$/u)?.[1];
  if (!token) return true;
  if (/\d/u.test(token) || token.includes("_")) return false;
  if (token.length === 1) return false;
  if (SUPERSCRIPT_UNIT_TOKENS.has(token) || SUPERSCRIPT_QUANTITY_TOKENS.has(token.toLowerCase())) return false;
  const after = prose.slice(match.index + match[0].length);
  if (/^[⁻⁺]/u.test(after)) return false;
  return !SUPERSCRIPT_EXPONENT_FOLLOW.test(after);
}

const CHINESE_LABEL_CONTEXT = /(?:^|[\s，,、；;：:。！？!?（(]|见|如|参看|参见|参考|结合|按照|参照|对照|对应|和|与|及|或|在|是|为|按|根据|依据|对于|由|从|到|至)\s*(?:(?:[上下左右前后]|上述|下述|前面|后面|以上|以下)\s*)?(?:公式|图|表|式|步骤|方法|第|方案|阶段|部分|章节|附录)\s*[:：]?\s*$/u;

function isChineseLabelReference(before: string): boolean {
  return CHINESE_LABEL_CONTEXT.test(before);
}

function isInlineChineseEnumeration(prose: string, match: RegExpExecArray): boolean {
  const after = prose.slice(match.index + match[0].length);
  return /^\s*[、，,;；]\s*（\s*\d{1,3}\s*）/u.test(after);
}

/**
 * Structural citation detection shared by report publication and the offline
 * citation precheck. It recognizes reference sections/entries, numeric and
 * domain-label markers, footnotes, author-year citations, and citation-position
 * superscripts while ignoring code and numeric data vectors.
 */
export function citationStructure(content: string): CitationStructure {
  const normalized = normalizeCitationBrackets(stripCitationCode(content));
  const lines = normalized.split(/\r?\n/u);
  const bodyLines: string[] = [];
  const numericDefinitions = new Set<string>();
  const domainDefinitions = new Set<string>();
  const footnoteDefinitions = new Set<string>();
  let hasReferenceHeading = false;
  let hasReferenceEntry = false;
  let inReferenceSection = false;
  const collectDefinitions = (line: string, inReferenceSection = false): void => {
    const entry = parseReferenceEntry(line, inReferenceSection);
    if (entry?.numericId) numericDefinitions.add(entry.numericId);
    if (entry?.domainId) domainDefinitions.add(entry.domainId);
    if (entry?.footnoteId) footnoteDefinitions.add(entry.footnoteId);
  };
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (isReferenceHeading(line)) {
      hasReferenceHeading = true;
      inReferenceSection = true;
      continue;
    }
    if (inReferenceSection) {
      if (!line) continue;
      // A non-reference Markdown heading ends the bibliography.
      if (/^#{1,6}\s+\S/u.test(line)) inReferenceSection = false;
      else {
        hasReferenceEntry = true;
        collectDefinitions(line, true);
        continue;
      }
    }
    if (parseReferenceEntry(line)) {
      hasReferenceEntry = true;
      collectDefinitions(line);
      continue;
    }
    bodyLines.push(rawLine);
  }
  const prose = bodyLines.join("\n");
  // Domain labels use the zero-padded L01 citation convention in ASCII
  // parentheses; a non-padded label such as `(L10)` is only a citation when a
  // matching `L10:` definition exists, so ordinary layer names stay readable.
  const bodyDomainDefinitions = new Set<string>();
  for (const rawLine of bodyLines) {
    const id = parseDomainEntry(rawLine);
    if (id) bodyDomainDefinitions.add(id);
  }
  const domainLabelMarkers: string[] = [];
  for (const match of prose.matchAll(DOMAIN_LABEL_MARKER_PATTERN)) {
    const id = (match[1] ?? match[2] ?? match[3] ?? "").toUpperCase();
    if (!id) continue;
    if (match[3] !== undefined && !ZERO_PADDED_DOMAIN_LABEL.test(id)
      && !domainDefinitions.has(id) && !bodyDomainDefinitions.has(id)) continue;
    if (!domainLabelMarkers.includes(id)) domainLabelMarkers.push(id);
  }
  const domainMarkerSet = new Set(domainLabelMarkers);
  if (domainMarkerSet.size > 0) {
    for (const rawLine of bodyLines) {
      const id = parseDomainEntry(rawLine);
      if (id && domainMarkerSet.has(id)) {
        domainDefinitions.add(id);
        hasReferenceEntry = true;
      }
    }
  }
  const numericMarkers = [...prose.matchAll(/(?:\[|（)\s*(\d{1,3}(?:\s*[-–—]\s*\d{1,3})?(?:\s*[,，]\s*\d{1,3})*)\s*(?:\]|）)/gu)]
    .filter((match) => {
      const numbers = match[1]!.split(/\s*[-–—,，]\s*/u);
      // Full-width parentheses are citation markers in Chinese prose, but an
      // ASCII parenthesized number is an equation/figure/step reference.
      if (match[0].startsWith("（")) {
        const before = prose.slice(prose.lastIndexOf("\n", match.index) + 1, match.index);
        if (/[A-Za-z0-9_]$/u.test(before)) return false;
        if (isChineseLabelReference(before)) return false;
        // `（1）...`, `结果如下：（1）...` and `（1）、（2）...` are numbered
        // lists when the marker has no numeric definition, regardless of
        // unrelated reference structure elsewhere in the report.
        const undefinedMarker = numbers.every((number) => !numericDefinitions.has(number));
        const enumerationContext = before.trim() === ""
          || /[。！？；;，,.:：、]\s*$/u.test(before)
          || isInlineChineseEnumeration(prose, match);
        if (undefinedMarker && enumerationContext) return false;
      }
      if (numbers.length < 2) return true;
      // A data vector such as `y_values [1, 4, 9]` or a table row is not a
      // citation marker, while prose `[1, 2]` and `[1, 2, 3]` are.
      const prefix = prose.slice(prose.lastIndexOf("\n", match.index) + 1, match.index);
      return !/(?:[A-Za-z][A-Za-z0-9]*_[A-Za-z0-9_]+|[=:])\s*(?:\|\s*)?$/u.test(prefix);
    })
    .flatMap((match) => match[1]!.split(/\s*[-–—,，]\s*/u));
  const footnoteMarkers = [...prose.matchAll(/\[\^([^\]]+)\]/gu)].map((match) => match[1]!);
  const hasDomainLabelMarker = domainLabelMarkers.length > 0;
  const hasAuthorYearMarker = /[（(]\s*(?!(?:Version|Release|Revision|Copyright|Updated|Published|Since|Year|Figure|Table|Chapter|Section|Model|No\.|January|February|March|April|May|June|July|August|September|October|November|December|Jan|Feb|Mar|Apr|Jun|Jul|Aug|Sep|Sept|Oct|Nov|Dec|Census)\b)[A-Z][A-Za-z'’.-]+(?:\s+(?:et\s+al\.?|and\s+[A-Z][A-Za-z'’.-]+|&\s*[A-Z][A-Za-z'’.-]+))?[,\s，]+(?:19|20)\d{2}[a-z]?(?:\s*[,;，；][^()\n]*)?\s*[）)]/u.test(prose)
    || /\b(?!(?:Published|Updated|Created|Revised|Retrieved|Accessed|Available|Released|Version|Release|Revision|Copyright|Figure|Table|Section|Chapter|Model|Since|Year|No|In|On|At|By|As|The|This|That|These|Those|We|Our|It|Data|Study|Report|January|February|March|April|May|June|July|August|September|October|November|December|Jan|Feb|Mar|Apr|Jun|Jul|Aug|Sep|Sept|Oct|Nov|Dec|Census)\b)[A-Z][A-Za-z'’.-]+(?:\s+(?:et\s+al\.?|and\s+[A-Z][A-Za-z'’.-]+|&\s*[A-Z][A-Za-z'’.-]+))?\s*[（(]\s*(?:19|20)\d{2}[a-z]?\s*[）)]/u.test(prose)
    || /\b[A-Z][A-Za-z'’.-]+\s+et\s+al\.?[,\s]+(?:19|20)\d{2}[a-z]?\b/u.test(prose);
  // Superscript citations may be glued to a word (folds¹); only unit/exponent
  // prefixes such as cm², x<sup>2</sup>, R<sup>2</sup> are excluded.
  const hasSuperscriptMarker = [...prose.matchAll(SUPERSCRIPT_PATTERN)]
    .some((match) => isSuperscriptCitation(prose, match));
  const hasInlineSourceLink = /\[[^\]]+\]\(https?:\/\/[^)]+\)|https?:\/\/\S+/iu.test(prose);
  return {
    prose,
    hasReferenceHeading,
    hasReferenceEntry,
    numericMarkers,
    numericDefinitions,
    domainLabelMarkers,
    domainDefinitions,
    footnoteMarkers,
    footnoteDefinitions,
    hasDomainLabelMarker,
    hasAuthorYearMarker,
    hasSuperscriptMarker,
    hasInlineSourceLink,
  };
}

const MAX_SOURCE_SNAPSHOT_CHARACTERS = 12_000;
// Deep review must prefer a missed finding to a false one. A model may only
// report a claim contradiction after the execution layer has verified that the
// governed source belongs to the cited stable identifier.
const MODEL_ACTIONABLE_CITATION_CODES = new Set([
  "CITATION_CLAIM_NOT_SUPPORTED",
]);

/** Resolve a reference to one public source URL without granting shell or arbitrary code access. */
export function citationSourceUrl(candidate: LiteratureCitationCandidate): string | undefined {
  const direct = candidate.reference.match(/https?:\/\/[^\s<>()\]]+/iu)?.[0];
  if (direct) return direct.replace(/[.,;:]+$/u, "");
  const [kind, value] = candidate.key.split(/:(.+)/u);
  if (!value) return undefined;
  if (kind === "doi") return formatExternalUrl("data_sources.doi.canonical_template", { doi: value });
  if (kind === "pmid") return formatExternalUrl("data_sources.ncbi.pubmed_article_template", { pmid: value });
  if (kind === "pmcid") {
    return formatExternalUrl("data_sources.europe_pmc.pmc_article_template", { identifier: value.toUpperCase() });
  }
  if (kind === "arxiv") return formatExternalUrl("data_sources.arxiv.article_template", { identifier: value });
  if (kind === "ppr") {
    return formatExternalUrl("data_sources.europe_pmc.article_template", {
      identifier: value.toUpperCase(),
      source: "PPR",
    });
  }
  if (kind === "url") return value;
  return undefined;
}

/** Keep provider results bounded before they are passed to a semantic model. */
export function citationSourceSnapshot(url: string, result: unknown): CitationSourceProbe {
  const content = typeof result === "string"
    ? result
    : result && typeof result === "object" && typeof (result as { content?: unknown }).content === "string"
      ? (result as { content: string }).content
      : JSON.stringify(result);
  return {
    content: content.slice(0, MAX_SOURCE_SNAPSHOT_CHARACTERS),
    sourceId: url,
    sourceType: "paper_metadata",
    status: "available",
    url,
  };
}

/** Deep Citation is for narrative Artifacts that make an identifiable literature claim. */
export function hasExplicitLiteratureCitation(content: string): boolean {
  return /\b(?:doi\s*:\s*10\.\d{4,9}\/|pmid\s*:\s*\d{4,9}|pmcid\s*:\s*pmc\d{4,10}|europe[-_\s]?pmc\s*:\s*(?:pmc\d{4,10}|\d{4,9})|arxiv\s*:\s*\d{4}\.\d{4,5}|ppr\d{4,10})/iu.test(content)
    || /(?:\[\d+(?:\s*[,，–-]\s*\d+)*\]|\[\^[^\]]+\]|\bet al\.,?\s*(?:\(|,)?\s*(?:19|20)\d{2}\b)/iu.test(content);
}

interface CitationFindingPayload {
  code?: unknown;
  evidenceAliases?: unknown;
  message?: unknown;
  severity?: unknown;
}

interface CitationStagePayload {
  findings?: unknown;
  status?: unknown;
}

export function parseSmartCitationReview(
  payload: unknown,
  version: ScientificArtifactVersion,
  allowedAliases: Set<string>,
): { findings: ArtifactReviewFinding[]; inconclusive: boolean } {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    throw new Error("Reviewer Specialist citation result is missing");
  }
  const stage = payload as CitationStagePayload;
  const status = typeof stage.status === "string" ? stage.status.toUpperCase() : "";
  if (status !== "COMPLETED" && status !== "INCONCLUSIVE") {
    throw new Error("Reviewer Specialist citation status is invalid");
  }
  if (!Array.isArray(stage.findings)) {
    throw new Error("Reviewer Specialist citation findings must be an array");
  }
  let discardedUnverifiedFinding = false;
  const findings = stage.findings.flatMap((raw): ArtifactReviewFinding[] => {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      throw new Error("Reviewer Specialist citation finding is invalid");
    }
    const finding = raw as CitationFindingPayload;
    const code = typeof finding.code === "string" ? finding.code.trim().toUpperCase() : "";
    const message = typeof finding.message === "string" ? finding.message.trim() : "";
    const severity = finding.severity === "critical"
      ? "critical"
      : finding.severity === "warning" ? "warning" : undefined;
    if (!code.startsWith("CITATION_") || !message || !severity) {
      throw new Error("Reviewer Specialist citation finding is invalid");
    }
    // Identifier resolution is established before the model sees a source
    // snapshot. Do not expose improvised or source-availability findings as
    // Artifact defects: they are operationally inconclusive, not evidence of
    // a bad citation.
    if (!MODEL_ACTIONABLE_CITATION_CODES.has(code)) {
      discardedUnverifiedFinding = true;
      return [];
    }
    const aliases = Array.isArray(finding.evidenceAliases)
      ? [...new Set(finding.evidenceAliases
        .filter((alias): alias is string => typeof alias === "string")
        .map(normalizeEvidenceAlias)
        .filter((alias) => allowedAliases.has(alias)))]
      : [];
    return [{
      code,
      evidenceRefs: [`artifact:${version.id}`, ...aliases.map((alias) => `evidence-alias:${alias}`)],
      id: randomUUID(),
      message: message.slice(0, 1_000),
      severity,
      status: "open",
    }];
  });
  return { findings, inconclusive: status === "INCONCLUSIVE" || discardedUnverifiedFinding };
}

export function reviewerSpecialistRequested(message: string): boolean {
  return /\breviewer[\s_-]*specialist\b/iu.test(message);
}

export function reviewerSpecialistAvailable(enabled: boolean, message: string): boolean {
  return enabled && reviewerSpecialistRequested(message);
}

export function offlineCitationPrecheck(content: Buffer, versionId: string): {
  decision: ArtifactReviewRun["decision"];
  findings: ArtifactReviewFinding[];
} {
  const text = content.toString("utf8");
  const identifiers = [
    /\b10\.\d{4,9}\/[-._;()/:A-Z0-9]+\b/giu,
    /\barxiv\s*:\s*(?:\d{4}\.\d{4,5}(?:v\d+)?|[a-z-]+\/\d{7})(?!\w)/giu,
    /\bpmid\s*:\s*\d{4,9}\b/giu,
    /\bpmc\d{4,10}\b/giu,
    /\beurope[-_\s]?pmc\s*:\s*(?:pmc\d{4,10}|\d{4,9})\b/giu,
    /https?:\/\/[^\s<>()\]]+/giu,
  ].flatMap((pattern) => text.match(pattern) ?? []);
  const structure = citationStructure(text);
  const hasReferenceHeading = structure.hasReferenceHeading;
  const hasReferenceEntry = structure.hasReferenceEntry;
  const definitionNumbers = structure.numericDefinitions;
  const domainDefinitions = structure.domainDefinitions;
  const footnoteDefinitions = structure.footnoteDefinitions;
  const numericMarkers = structure.numericMarkers;
  const domainMarkers = structure.domainLabelMarkers;
  const footnoteMarkers = structure.footnoteMarkers;
  const hasAuthorYearMarker = structure.hasAuthorYearMarker;
  const hasSuperscriptMarker = structure.hasSuperscriptMarker;
  const hasInlineSourceLink = structure.hasInlineSourceLink;
  const hasInlineMarker = numericMarkers.length > 0
    || domainMarkers.length > 0
    || footnoteMarkers.length > 0
    || hasAuthorYearMarker
    || hasSuperscriptMarker
    || hasInlineSourceLink;
  const obviousMissingIdentifier = /\b(?:doi|arxiv|pmid|pmcid)\s*:\s*(?:todo|tbd|missing|n\/?a|\?+)?\s*(?:$|[\n,;])/iu.test(text);
  const hasCitation = identifiers.length > 0
    || hasReferenceHeading
    || hasInlineMarker
    || obviousMissingIdentifier;

  if (!hasCitation) return { decision: "SKIPPED", findings: [] };
  const findings: ArtifactReviewFinding[] = [];
  const missingFootnotes = [...new Set(footnoteMarkers.filter((id) => !footnoteDefinitions.has(id)))];
  const missingDomainReferences = [...new Set(domainMarkers.filter((id) => !domainDefinitions.has(id)))];
  const missingNumericReferences = [...new Set(numericMarkers.filter((id) => !definitionNumbers.has(id)))]
    .filter(() => !hasReferenceHeading && identifiers.length === 0);
  if (obviousMissingIdentifier) {
    findings.push({
      code: "CITATION_IDENTIFIER_MISSING",
      evidenceRefs: [`artifact:${versionId}`],
      id: randomUUID(),
      message: "A citation identifier is marked as missing or unfinished.",
      severity: "warning",
      status: "open",
    });
  }
  if (missingFootnotes.length || missingNumericReferences.length || missingDomainReferences.length
    || (hasReferenceHeading && !hasReferenceEntry)) {
    const missing = [...missingFootnotes, ...missingDomainReferences, ...missingNumericReferences];
    findings.push({
      code: "CITATION_REFERENCE_MISSING",
      evidenceRefs: [`artifact:${versionId}`],
      id: randomUUID(),
      message: missing.length
        ? `Citation marker(s) ${missing.join(", ")} have no matching reference entry.`
        : "The references section is empty.",
      severity: "warning",
      status: "open",
    });
  } else if (identifiers.length && !hasInlineMarker) {
    findings.push({
      code: "CITATION_MARKER_MISSING",
      evidenceRefs: [`artifact:${versionId}`],
      id: randomUUID(),
      message: "The reference list contains a literature source, but the report body has no matching standard citation. Add a numbered marker such as [1] immediately after each supported claim and ensure [1] maps to the same numbered reference entry. [evidenceN] is an internal provenance tag, not a replacement for an academic citation.",
      severity: "warning",
      status: "open",
    });
  }
  return {
    decision: findings.length ? "REVISE_AND_RETRY" : "ACCEPT_AND_PROCEED",
    findings,
  };
}
