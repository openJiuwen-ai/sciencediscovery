// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0 (the "License");

import type { ComposerReference } from "@sciencediscovery/schema";
import { ArtifactPublicationError } from "@sciencediscovery/workspace";

const REPAIR_GUIDANCE = "Use already visible citation tools directly; discover only deferred tools. "
  + "For an existing Paper, uploaded PDF, or WebPage with full text in the graph, call declare_evidence then declare_claim with cites_evidence_aliases. "
  + "For retrieved database records, use declare_claim with cites_dbrecord_aliases. "
  + "Write the matching aliases beside supported claims, retain academic citations, then retry declare_artifact. "
  + "Do not fabricate sources or aliases. If no supported source can be registered, report the blocker; the unpublished file remains in the workspace.";

/** Remove CommonMark fenced examples without confusing longer closing fences. */
function citationProse(body: string): string {
  const lines: string[] = [];
  let fence: { char: string; length: number } | undefined;
  for (const line of body.split("\n")) {
    const marker = /^ {0,3}(`{3,}|~{3,})(.*)$/u.exec(line);
    if (fence) {
      if (marker && marker[1]?.[0] === fence.char && marker[1].length >= fence.length && !marker[2]?.trim()) fence = undefined;
      lines.push("");
    } else if (marker?.[1]) { fence = { char: marker[1][0] ?? "`", length: marker[1].length }; lines.push(""); }
    else lines.push(line.replace(/(`+)[^\n]*?\1/gu, ""));
  }
  return lines.join("\n");
}
const SOURCE_MARKER = /\[[^\]\n]+\]\(https?:\/\/[^\s)]+\)|^\s*\[[^\]\n]+\]:\s*https?:\/\/|\\cite\w*\{[^}]+\}|https?:\/\/(?:dx\.)?doi\.org\/|\b(?:doi|pmid|pmcid)\s*:/imu;
const NUMBERED_MARKER = /\[\d+(?:\s*[-,]\s*\d+)*\]/u;
const BIBLIOGRAPHY_HEADING = /^ {0,3}#{1,6}\s+(?:references|bibliography|参考文献)\s*$/imu;
const PLATFORM_ALIAS = /\[((?:evidence|artifact|sourcefile|dbrecord)\d+)\]/gu;

/** Enforce structural citation integrity, not the semantic sufficiency of evidence. */
export function assertReportCitationContract(kind: string, body: string, references: readonly ComposerReference[], enabled: boolean): void {
  if (!enabled || !["markdown", "latex", "report"].includes(kind)) return;
  // Examples in fenced or inline code are not report citations.
  const prose = citationProse(body);
  const aliases = [...new Set([...prose.matchAll(PLATFORM_ALIAS)].map(match => match[1]).filter((alias): alias is string => alias !== undefined))];
  const missingAliases = aliases.filter(alias => !references.some(reference => reference.label === alias
    && reference.kind === alias.replace(/\d+$/, "") && reference.id.trim().length > 0));
  if (missingAliases.length) {
    throw new ArtifactPublicationError({
      code: "ARTIFACT_CITATION_UNRESOLVED", retryable: true,
      message: "Report publication blocked: platform citation aliases have no matching registered reference.",
      missingAliases, guidance: REPAIR_GUIDANCE,
    });
  }
  const hasSources = SOURCE_MARKER.test(prose) || (BIBLIOGRAPHY_HEADING.test(prose) && NUMBERED_MARKER.test(prose));
  if (hasSources && !aliases.length) {
    throw new ArtifactPublicationError({
      code: "ARTIFACT_CITATION_REQUIRED", retryable: true,
      message: "Report publication blocked: source citations require registered platform aliases in the report body.",
      guidance: REPAIR_GUIDANCE,
    });
  }
  // A valid alias elsewhere must not authorize an unrelated cited paragraph.
  // Bibliographic entries remain separate from scientific assertions.
  const narrative = prose.split(BIBLIOGRAPHY_HEADING)[0] ?? prose;
  const unsupported = narrative.split(/\n\s*\n/u).some(paragraph => {
    const assertions = paragraph.split("\n").filter(line => !/^\s*\[[^\]]+\]:/u.test(line)).join("\n");
    return (SOURCE_MARKER.test(assertions) || (hasSources && NUMBERED_MARKER.test(assertions))) && !new RegExp(PLATFORM_ALIAS.source, "u").test(assertions);
  });
  if (unsupported) throw new ArtifactPublicationError({
    code: "ARTIFACT_CITATION_REQUIRED", retryable: true,
    message: "Report publication blocked: each source-cited paragraph requires its own registered platform alias.",
    guidance: REPAIR_GUIDANCE,
  });
}
