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
  MemoryGraphByEdgeResult,
  MemoryGraphNode,
  MemoryGraphTraceResult,
  ScientificArtifactVersion,
} from "@sciencediscovery/schema";

import { normalizeEvidenceAlias } from "./review-policy.js";

export interface MemoryGraphReviewPort {
  byEdgeType(edgeTypes: Array<"extracts">, sessionId?: string): Promise<MemoryGraphByEdgeResult>;
}

export const SMART_COMPUTATION_REVIEW_INSTRUCTIONS = [
  "Computation review: load and follow computation-reviewer before citation review.",
  "Use only the supplied locked Artifact and Evidence Bundle. Do not call MCP literature tools, web_search, or web_fetch.",
  "For every quantitative claim carrying [evidenceN], compare the value, unit, population, condition, and interpretation with the supplied Evidence Bundle.",
  "Report only material unsupported or contradictory claims; do not infer missing source content.",
].join("\n");

interface ComputationFindingPayload {
  code?: unknown;
  evidenceAliases?: unknown;
  message?: unknown;
  severity?: unknown;
}

interface ComputationStagePayload {
  findings?: unknown;
  status?: unknown;
}

export function parseSmartComputationReview(
  payload: unknown,
  version: ScientificArtifactVersion,
  allowedAliases: Set<string>,
): { findings: ArtifactReviewFinding[]; inconclusive: boolean } {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    throw new Error("Reviewer Specialist computation result is missing");
  }
  const stage = payload as ComputationStagePayload;
  const status = typeof stage.status === "string" ? stage.status.toUpperCase() : "";
  if (status !== "COMPLETED" && status !== "INCONCLUSIVE") {
    throw new Error("Reviewer Specialist computation status is invalid");
  }
  if (!Array.isArray(stage.findings)) {
    throw new Error("Reviewer Specialist computation findings must be an array");
  }
  const findings = stage.findings.map((raw): ArtifactReviewFinding => {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      throw new Error("Reviewer Specialist computation finding is invalid");
    }
    const finding = raw as ComputationFindingPayload;
    const code = typeof finding.code === "string" ? finding.code.trim().toUpperCase() : "";
    const message = typeof finding.message === "string" ? finding.message.trim() : "";
    const severity = finding.severity === "critical"
      ? "critical"
      : finding.severity === "warning" ? "warning" : undefined;
    if (!code.startsWith("COMPUTATION_") || !message || !severity) {
      throw new Error("Reviewer Specialist computation finding is invalid");
    }
    const aliases = Array.isArray(finding.evidenceAliases)
      ? [...new Set(finding.evidenceAliases
        .filter((alias): alias is string => typeof alias === "string")
        .map(normalizeEvidenceAlias)
        .filter((alias) => allowedAliases.has(alias)))]
      : [];
    return {
      code,
      evidenceRefs: [`artifact:${version.id}`, ...aliases.map((alias) => `evidence-alias:${alias}`)],
      id: randomUUID(),
      message: message.slice(0, 1_000),
      severity,
      status: "open",
    };
  });
  return { findings, inconclusive: status === "INCONCLUSIVE" };
}

export interface ArtifactProvenanceReference {
  artifactId: string;
  artifactVersion: number;
  provenanceRef: string;
}

export type TraceArtifactProvenance = (
  reference: ArtifactProvenanceReference,
  signal?: AbortSignal,
) => Promise<MemoryGraphTraceResult>;

export interface QuickComputationReviewResult {
  findings: ArtifactReviewFinding[];
  /** A graph outage limits this check; it is never evidence of an Artifact defect. */
  inconclusive?: boolean;
  provenanceRef: string;
}

export interface EvidenceReferenceTraceResult {
  evidence?: {
    content?: string;
    evidenceType?: string;
    locator?: string;
    strength?: string;
  };
  evidenceFound: boolean;
  /** The document the Evidence was extracted from. A literature Paper, an
   *  uploaded PDF SourceFile, and a WebPage all extract Evidence; each fills
   *  the fields it has. Kept under `paper` because the Deep review prompt and
   *  the citation-review skill read it there. */
  paper?: {
    abstract?: string;
    authors?: string[];
    identifier?: string;
    identifierType?: string;
    link?: string;
    source?: string;
    title?: string;
    year?: string;
  };
  /** Whether the Evidence has an `extracts` edge from a source document,
   *  whatever kind it is. A web/news Evidence is not a broken chain. */
  sourceLinked: boolean;
  reason?: string;
  truncated?: boolean;
}

export type TraceEvidenceReference = (
  reference: { alias: string; evidenceId: string },
  signal?: AbortSignal,
) => Promise<EvidenceReferenceTraceResult>;

const QUICK_PROVENANCE_TIMEOUT_MS = 5_000;

export function artifactProvenanceReference(
  version: ScientificArtifactVersion,
): ArtifactProvenanceReference {
  return {
    artifactId: version.artifactId,
    artifactVersion: version.version,
    provenanceRef: `${version.artifactId}#v${version.version}`,
  };
}

function finding(
  version: ScientificArtifactVersion,
  provenanceRef: string,
  code: string,
  message: string,
  severity: ArtifactReviewFinding["severity"],
): ArtifactReviewFinding {
  return {
    code,
    evidenceRefs: [`artifact:${version.id}`, `provenance:${provenanceRef}`],
    id: randomUUID(),
    message,
    severity,
    status: "open",
  };
}

function unavailable(reason?: string): boolean {
  return reason === "memory_graph_disabled"
    || reason === "memory_graph_unreachable"
    || reason === "network_error"
    // The service answered but refused this installation's internal token.
    // That is still a limitation of the check, never evidence that the
    // Artifact has no provenance marker: without it the reason reaches the
    // !startNode branch and a credential mismatch becomes a critical finding.
    || reason === "memory_graph_unauthorized"
    // A budget refusal (HTTP 503 memory_graph_query_limit) means the graph was
    // too busy to answer, not that the Artifact has no provenance node. Without
    // this the reason reaches the !startNode branch below and the review emits
    // a critical MARKER_MISSING finding against a healthy graph.
    || reason === "memory_graph_query_limit";
}

function artifactNodeVersion(nodeId: string, artifactId: string): number | undefined {
  if (nodeId === artifactId) return undefined;
  const prefix = `${artifactId}#v`;
  if (!nodeId.startsWith(prefix)) return undefined;
  const version = Number(nodeId.slice(prefix.length));
  return Number.isInteger(version) && version > 0 ? version : undefined;
}

async function traceWithCancellation(
  trace: TraceArtifactProvenance,
  reference: ArtifactProvenanceReference,
  signal?: AbortSignal,
): Promise<MemoryGraphTraceResult> {
  if (signal?.aborted) throw new DOMException("Review cancelled", "AbortError");
  return new Promise<MemoryGraphTraceResult>((resolve, reject) => {
    let settled = false;
    let timeout: ReturnType<typeof setTimeout>;
    const cleanup = () => {
      clearTimeout(timeout);
      signal?.removeEventListener("abort", abort);
    };
    const finishResolve = (result: MemoryGraphTraceResult) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(result);
    };
    const finishReject = (error: unknown) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(error);
    };
    const abort = () => finishReject(new DOMException("Review cancelled", "AbortError"));
    timeout = setTimeout(
      () => finishReject(new Error("provenance query timed out")),
      QUICK_PROVENANCE_TIMEOUT_MS,
    );
    signal?.addEventListener("abort", abort, { once: true });
    void trace(reference, signal).then(finishResolve, finishReject);
  });
}

export async function quickComputationReview(
  version: ScientificArtifactVersion,
  trace: TraceArtifactProvenance | undefined,
  signal?: AbortSignal,
): Promise<QuickComputationReviewResult> {
  const reference = artifactProvenanceReference(version);
  if (signal?.aborted) throw new DOMException("Review cancelled", "AbortError");
  if (!trace) {
    return {
      findings: [],
      inconclusive: true,
      provenanceRef: reference.provenanceRef,
    };
  }

  let result: MemoryGraphTraceResult;
  try {
    result = await traceWithCancellation(trace, reference, signal);
  } catch (error) {
    if (error instanceof DOMException && error.name === "AbortError") throw error;
    return {
      findings: [],
      inconclusive: true,
      provenanceRef: reference.provenanceRef,
    };
  }
  if (signal?.aborted) throw new DOMException("Review cancelled", "AbortError");
  if (unavailable(result.reason)) {
    return {
      findings: [],
      inconclusive: true,
      provenanceRef: reference.provenanceRef,
    };
  }
  if (!result.startNode) {
    if (result.reason === "artifact_version_not_found") {
      return {
        findings: [finding(
          version,
          reference.provenanceRef,
          "COMPUTATION_RESULT_VERSION_MISMATCH",
          "The requested Artifact version is not present in the provenance graph.",
          "critical",
        )],
        provenanceRef: reference.provenanceRef,
      };
    }
    return {
      findings: [finding(
        version,
        reference.provenanceRef,
        "COMPUTATION_PROVENANCE_MARKER_MISSING",
        "The Artifact version has no matching provenance graph node.",
        "critical",
      )],
      provenanceRef: reference.provenanceRef,
    };
  }
  const startId = result.startNode.id;
  const reportedVersion = typeof result.startNode.version === "number"
    && Number.isInteger(result.startNode.version)
    && result.startNode.version > 0
    ? result.startNode.version
    : undefined;
  const idVersion = artifactNodeVersion(startId, version.artifactId);
  const sameArtifactLineage = startId === version.artifactId || idVersion !== undefined;
  // Only bind the reported version to the locked Artifact id: a startNode
  // from another Artifact must stay a marker/lineage failure even if its
  // version number happens to match the locked version.
  const resolvedVersion = sameArtifactLineage ? (idVersion ?? reportedVersion) : undefined;
  if (result.startNode.label !== "Artifact"
    || !sameArtifactLineage) {
    return {
      findings: [finding(
        version,
        reference.provenanceRef,
        "COMPUTATION_PROVENANCE_MARKER_INVALID",
        "The provenance reference resolved to a different graph node.",
        "critical",
      )],
      provenanceRef: reference.provenanceRef,
    };
  }
  // The graph must resolve the exact Artifact version the review locked
  // (legacy bare-id v1 nodes remain the single-version compatibility case).
  // A wrong/older version is a version mismatch, never a broken-chain verdict.
  const resolvedExactVersion = resolvedVersion === version.version
    || (resolvedVersion === undefined && startId === version.artifactId && version.version === 1);
  if (!resolvedExactVersion) {
    return {
      findings: [finding(
        version,
        reference.provenanceRef,
        "COMPUTATION_RESULT_VERSION_MISMATCH",
        `The provenance graph resolved a different Artifact version${resolvedVersion !== undefined ? ` (v${resolvedVersion})` : ""}.`,
        "critical",
      )],
      provenanceRef: reference.provenanceRef,
    };
  }
  if (result.startNode.contentHash
    && result.startNode.contentHash !== version.content.hash) {
    return {
      findings: [finding(
        version,
        reference.provenanceRef,
        "COMPUTATION_RESULT_VERSION_MISMATCH",
        "The provenance graph points to a different Artifact content version.",
        "critical",
      )],
      provenanceRef: reference.provenanceRef,
    };
  }
  if (result.truncated) {
    return {
      findings: [finding(
        version,
        reference.provenanceRef,
        "COMPUTATION_PROVENANCE_CHAIN_INCOMPLETE",
        `The Artifact provenance chain was truncated before reaching its origin${result.reason ? `: ${result.reason}` : "."}`,
        "warning",
      )],
      provenanceRef: reference.provenanceRef,
    };
  }
  if (result.broken) {
    return {
      findings: [finding(
        version,
        reference.provenanceRef,
        "COMPUTATION_PROVENANCE_CHAIN_INCOMPLETE",
        `The Artifact provenance chain is incomplete${result.reason ? `: ${result.reason}` : "."}`,
        "critical",
      )],
      provenanceRef: reference.provenanceRef,
    };
  }
  return { findings: [], provenanceRef: reference.provenanceRef };
}

function evidenceFinding(
  code: string,
  message: string,
  versionId: string,
  evidenceId?: string,
): ArtifactReviewFinding {
  return {
    code,
    evidenceRefs: [
      `artifact:${versionId}`,
      ...(evidenceId ? [`evidence:${evidenceId}`] : []),
    ],
    id: randomUUID(),
    message,
    severity: "warning",
    status: "open",
  };
}

export function evidenceAliases(content: Buffer): string[] {
  return [...new Set(
    [...content.toString("utf8").matchAll(/\[((?:ev|evidence)\d+)\]/giu)]
      .map((match) => match[1]!.toLowerCase()),
  )];
}

/** Exclude Markdown structure and copied source text before local claim checks. */
function narrativeLines(content: string): string[] {
  const lines: string[] = [];
  let inCodeFence = false;
  let inFrontMatter = false;
  for (const rawLine of content.split(/\r?\n/gu)) {
    const line = rawLine.trim();
    if (line === "```") {
      inCodeFence = !inCodeFence;
      continue;
    }
    if (line === "---" && !lines.length) {
      inFrontMatter = !inFrontMatter;
      continue;
    }
    if (!line || inCodeFence || inFrontMatter) continue;
    // Headings and block quotes describe document structure or copied source
    // material; they are not authored numeric assertions in this Artifact.
    if (/^#{1,6}\s/u.test(line) || /^>\s?/u.test(line) || /^\|?\s*:?-{3,}/u.test(line)) continue;
    lines.push(line);
  }
  return lines;
}

/**
 * A numeric statement with an ordinary paper citation still needs an explicit
 * Evidence mapping before Computation can validate its data provenance. This
 * is intentionally a local completeness check: it never asks the model to
 * infer evidence from a bibliography entry.
 */
export function quickNumericEvidenceCoverageReview(
  content: Buffer,
  version: ScientificArtifactVersion,
): ArtifactReviewFinding[] {
  const findings: ArtifactReviewFinding[] = [];
  // A publication year or section number is not a data claim. A bare decimal
  // therefore needs quantitative language; percentages, units and counts are
  // unambiguous enough to stand alone.
  const explicitMeasurement = /\b\d+(?:\.\d+)?\s*(?:%|‰|mg\/?L|ng\/?mL|years?|months?|days?|patients?|cases?)/iu;
  const contextualDecimal = /\b\d+\.\d+\b/iu;
  const quantitativeContext = /\b(?:mean|median|average|rate|frequency|prevalence|incidence|ratio|hazard|odds|fold)\b|(?:均值|中位数|平均|频率|比例|发生率|患病率|风险比|比值|倍)/iu;
  const literatureMarker = /(?:\[(?!(?:ev|evidence)\d+\])\d+(?:\s*[,，]\s*\d+)*\]|【\d+(?:\s*[,，]\s*\d+)*】|\[\^[^\]]+\]|\b[A-Z][A-Za-z'’-]+\s+et al\.,?\s*(?:\(|,)?\s*(?:19|20)\d{2}\b|[\p{Script=Han}A-Za-z][\p{Script=Han}A-Za-z .'-]{0,40}等\s*[（(]\s*(?:19|20)\d{2}|\bPMID\s*[:：]\s*\d{4,9}\b)/u;
  const evidenceMarker = /\[(?:ev|evidence)\d+\]/iu;
  const bibliographyEntry = /^\s*(?:\[\d+\]|\d+[.)、])\s+/u;
  const unavailableMeasurement = /(?:not\s+(?:extractable|available|reported)|(?:cannot|unable\s+to)\s+(?:extract|obtain)|unavailable|无法(?:提取|获取)|未(?:提取|获取|报告)|不可(?:提取|获得))/iu;
  const artifactAliases = new Set(
    (version.references ?? [])
      .filter((reference) => reference.kind === "artifact")
      .map((reference) => reference.label.toLowerCase()),
  );

  for (const line of narrativeLines(content.toString("utf8"))) {
    if (bibliographyEntry.test(line)) continue;
    for (const rawSentence of line.split(/(?<=[.!?。！？])\s+/gu)) {
      const sentence = rawSentence.trim();
      if (unavailableMeasurement.test(sentence)) continue;
      const citation = sentence.match(literatureMarker)?.[0];
      const isNumericClaim = explicitMeasurement.test(sentence)
        || (contextualDecimal.test(sentence) && quantitativeContext.test(sentence));
      if (evidenceMarker.test(sentence) || !isNumericClaim) continue;
      const aliases = [...sentence.matchAll(/\[([a-z][\w-]*)\]/giu)]
        .map((match) => match[1]!.toLowerCase());
      if (aliases.some((alias) => artifactAliases.has(alias))) continue;
      const unresolvedArtifactAlias = aliases.find((alias) => /^artifact\d*$/iu.test(alias));
      if (unresolvedArtifactAlias) {
        findings.push(evidenceFinding(
          "COMPUTATION_NUMERIC_CLAIM_PROVENANCE_UNRESOLVED",
          `Numeric claim ${JSON.stringify(sentence.slice(0, 500))} cites [${unresolvedArtifactAlias}], but this Artifact version has no matching generated-data reference. Link the claim to the produced Artifact before treating the value as traceable.`,
          version.id,
        ));
        continue;
      }
      findings.push(evidenceFinding(
        citation ? "COMPUTATION_NUMERIC_CLAIM_EVIDENCE_MISSING" : "COMPUTATION_NUMERIC_CLAIM_UNSUPPORTED",
        citation
          ? `Numeric claim ${JSON.stringify(sentence.slice(0, 500))} cites ${citation} but has no [evidenceN] Evidence or [artifactN] Artifact mapping. Add a version-linked Evidence reference (for a literature source) or an Artifact reference (for a generated-data file) via declare_claim so its data provenance can be checked.`
          : `Numeric claim ${JSON.stringify(sentence.slice(0, 500))} has no literature citation, [evidenceN] Evidence mapping, or [artifactN] generated-data Artifact. Add a traceable source via declare_claim before treating the value as supported.`,
        version.id,
      ));
    }
  }
  return findings;
}

/** Quick graph-integrity check for report Evidence chips; no semantic judgment. */
export async function quickEvidenceReferenceReview(
  content: Buffer,
  version: ScientificArtifactVersion,
  traceEvidenceReference?: TraceEvidenceReference,
  signal?: AbortSignal,
): Promise<{ findings: ArtifactReviewFinding[]; evidenceIds: string[] }> {
  const aliases = evidenceAliases(content);
  if (!aliases.length) return { evidenceIds: [], findings: [] };
  const references = new Map(
    (version.references ?? []).map((reference) => [reference.label.toLowerCase(), reference]),
  );
  const findings: ArtifactReviewFinding[] = [];
  const evidenceIds: string[] = [];

  for (const alias of aliases) {
    if (signal?.aborted) throw new DOMException("Review cancelled", "AbortError");
    const reference = references.get(alias);
    if (!reference || reference.kind !== "evidence") {
      findings.push(evidenceFinding(
        "CITATION_EVIDENCE_ALIAS_UNRESOLVED",
        `Evidence marker [${alias}] has no matching Evidence reference on this Artifact version.`,
        version.id,
      ));
      continue;
    }
    evidenceIds.push(reference.id);
    if (!traceEvidenceReference) {
      findings.push(evidenceFinding(
        "CITATION_EVIDENCE_QUERY_FAILED",
        `Evidence marker [${alias}] could not be checked because the graph query is unavailable.`,
        version.id,
        reference.id,
      ));
      continue;
    }
    let trace: EvidenceReferenceTraceResult;
    try {
      trace = await traceEvidenceReference({ alias, evidenceId: reference.id }, signal);
    } catch (error) {
      if (signal?.aborted || (error instanceof DOMException && error.name === "AbortError")) throw error;
      findings.push(evidenceFinding(
        "CITATION_EVIDENCE_QUERY_FAILED",
        `Evidence marker [${alias}] could not be checked: ${error instanceof Error ? error.message : "graph query failed"}.`,
        version.id,
        reference.id,
      ));
      continue;
    }
    if (trace.reason || trace.truncated) {
      findings.push(evidenceFinding(
        "CITATION_EVIDENCE_QUERY_FAILED",
        `Evidence marker [${alias}] could not be checked reliably: ${trace.reason ?? "graph result was truncated"}.`,
        version.id,
        reference.id,
      ));
    } else if (!trace.evidenceFound) {
      findings.push(evidenceFinding(
        "CITATION_EVIDENCE_NODE_MISSING",
        `Evidence marker [${alias}] points to an Evidence node that does not exist.`,
        version.id,
        reference.id,
      ));
    } else if (!trace.sourceLinked) {
      findings.push(evidenceFinding(
        "CITATION_EVIDENCE_CHAIN_BROKEN",
        `Evidence marker [${alias}] is not linked to the document it was extracted from (a Paper, an uploaded PDF, or a web page).`,
        version.id,
        reference.id,
      ));
    }
  }

  return { evidenceIds: [...new Set(evidenceIds)], findings };
}

export function createEvidenceReferenceTracer(
  memoryGraphClient: MemoryGraphReviewPort | null | undefined,
  sessionId: string,
  /** Live toggle check; returns disabled when off. Defaults to "on" so the
   *  contract holds for callers that haven't been wired to the store toggle. */
  isEnabled: () => boolean = () => true,
): TraceEvidenceReference {
  let extractedFromQuery: Promise<MemoryGraphByEdgeResult> | undefined;
  return async ({ evidenceId }, signal) => {
    if (signal?.aborted) throw new DOMException("Review cancelled", "AbortError");
    if (!memoryGraphClient || !isEnabled()) {
      return { evidenceFound: false, sourceLinked: false, reason: "memory_graph_disabled" };
    }
    try {
      extractedFromQuery ??= memoryGraphClient.byEdgeType(["extracts"], sessionId);
      const graph = await extractedFromQuery;
      if (graph.reason) {
        return { evidenceFound: false, sourceLinked: false, reason: graph.reason, truncated: graph.truncated };
      }
      // The Evidence node is one endpoint of the extracts edge, so it
      // appears in the by-edge-type result's nodes with its full `extra`
      // (the edge serializer returns both endpoints). No separate node fetch
      // is needed — one request carries evidence + the document it came from.
      const evidence = graph.nodes.find((node) => node.id === evidenceId);
      if (!evidence) return { evidenceFound: false, sourceLinked: false };
      // extracts runs source → Evidence, so the document this Evidence was
      // extracted from is the edge's source — the inverse of the old
      // extracted_from direction. That source is a Paper for a literature
      // result, a PDF SourceFile for an upload, and a WebPage for a web/news
      // result: all three are a complete chain, so read the label instead of
      // assuming a Paper.
      const edge = graph.edges.find((candidate) => candidate.type === "extracts" && candidate.target === evidenceId);
      const source = edge ? graph.nodes.find((node) => node.id === edge.source) : undefined;
      const evidenceExtra = evidence.extra ?? {};
      return {
        evidence: {
          ...(typeof evidenceExtra.content === "string" ? { content: evidenceExtra.content } : {}),
          ...(typeof evidenceExtra.evidence_type === "string" ? { evidenceType: evidenceExtra.evidence_type } : {}),
          ...(typeof evidenceExtra.locator === "string" ? { locator: evidenceExtra.locator } : {}),
          ...(typeof evidenceExtra.strength === "string" ? { strength: evidenceExtra.strength } : {}),
        },
        evidenceFound: true,
        ...(source ? { paper: sourceDocumentMetadata(source) } : {}),
        sourceLinked: source !== undefined,
        truncated: graph.truncated,
      };
    } catch {
      return { evidenceFound: true, sourceLinked: false, reason: "memory_graph_unreachable" };
    }
  };
}

/** The source document's metadata, in the shape the Deep review prompt reads
 *  as `paper`. Only the fields the node carries are filled: a web page has no
 *  authors or year, and an uploaded PDF has no abstract. */
function sourceDocumentMetadata(node: MemoryGraphNode): NonNullable<EvidenceReferenceTraceResult["paper"]> {
  const extra = node.extra ?? {};
  if (node.label === "WebPage") {
    // web_search carries a url only; llm-wiki carries the wiki path as an
    // identifier. Either one is the page's stable key.
    const link = typeof extra.url === "string" ? extra.url : undefined;
    const identifier = typeof extra.identifier === "string" ? extra.identifier : link;
    return {
      ...(link ? { link } : {}),
      ...(identifier ? { identifier } : {}),
      ...(typeof extra.identifier_type === "string"
        ? { identifierType: extra.identifier_type }
        : link ? { identifierType: "url" } : {}),
      ...(typeof extra.title === "string" ? { title: extra.title } : {}),
    };
  }
  if (node.label === "SourceFile") {
    return {
      ...(typeof extra.name === "string" ? { title: extra.name } : {}),
      ...(typeof extra.file_id === "string" ? { identifier: extra.file_id } : {}),
      identifierType: "file",
    };
  }
  const authors = Array.isArray(extra.authors)
    ? extra.authors.filter((author): author is string => typeof author === "string")
    : undefined;
  return {
    ...(typeof extra.abstract === "string" ? { abstract: extra.abstract } : {}),
    ...(authors ? { authors } : {}),
    ...(typeof extra.identifier === "string" ? { identifier: extra.identifier } : {}),
    ...(typeof extra.identifierType === "string"
      ? { identifierType: extra.identifierType }
      : typeof extra.identifier_type === "string" ? { identifierType: extra.identifier_type } : {}),
    ...(typeof extra.link === "string" ? { link: extra.link } : {}),
    ...(typeof extra.source === "string" ? { source: extra.source } : {}),
    ...(typeof extra.title === "string" ? { title: extra.title } : {}),
    ...(typeof extra.year === "string" || typeof extra.year === "number"
      ? { year: String(extra.year) }
      : {}),
  };
}
