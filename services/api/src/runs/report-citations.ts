// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0 (the "License");

import type { ComposerReference } from "@sciencediscovery/schema";
import { ArtifactPublicationError } from "@sciencediscovery/workspace";

const REPAIR_GUIDANCE = "Use already visible citation tools directly; discover only deferred tools. "
  + "For an existing Paper, uploaded PDF, or WebPage with full text in the graph, call declare_evidence then declare_claim with cites_evidence_aliases. "
  + "For retrieved database records, use declare_claim with cites_dbrecord_aliases. "
  + "Write the matching aliases beside supported claims, retain academic citations, then retry declare_artifact. "
  + "Do not fabricate sources or aliases. If no supported source can be registered, report the blocker; the unpublished file remains in the workspace.";

/** Enforce structural citation integrity, not the semantic sufficiency of evidence. */
export function assertReportCitationContract(kind: string, body: string, references: readonly ComposerReference[], enabled: boolean): void {
  if (!enabled || !["markdown", "latex", "report"].includes(kind)) return;
  // Examples in fenced or inline code are not report citations.
  const prose = body.replace(/^(`{3,}|~{3,})[^\n]*\n[\s\S]*?^\1\s*$/gm, "").replace(/(`+)[^\n]*?\1/gu, "");
  const aliases = [...new Set([...prose.matchAll(/\[((?:evidence|artifact|sourcefile|dbrecord)\d+)\]/g)].map(match => match[0].slice(1, -1)))];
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
  if (hasSources && !aliases.length) {
    throw new ArtifactPublicationError({
      code: "ARTIFACT_CITATION_REQUIRED", retryable: true,
      message: "Report publication blocked: source citations require registered platform aliases in the report body.",
      guidance: REPAIR_GUIDANCE,
    });
  }
}
