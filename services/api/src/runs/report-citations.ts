// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0 (the "License");

/** A repair reminder, not a publication blocker or a claim that sources are graph-ready. */
export function reportCitationOmissionInstruction(kind: string, body: string, referenceCount: number, citationChainEnabled = true): string | undefined {
  if (!citationChainEnabled || !["markdown", "latex", "report"].includes(kind) || referenceCount > 0) return undefined;
  if (/\[(?:evidence|artifact|sourcefile|dbrecord)\d+\]/u.test(body)) return undefined;
  const hasSources = /\[[^\]\n]+\]\(https?:\/\/[^\s)]+\)|^\s*\[[^\]\n]+\]:\s*https?:\/\/|\\cite\w*\{[^}]+\}|https?:\/\/(?:dx\.)?doi\.org\//mu.test(body);
  if (!hasSources) return undefined;
  return "This report contains source citations but this version has no platform citation references. "
    + "Ordinary Markdown or academic citations do not replace the platform citation chain. "
    + "For claims supported by retrieved sources, discover declare_evidence and declare_claim only if their schemas are not already visible. "
    + "For a Paper, uploaded PDF, or WebPage with full text already stored in the graph, call declare_evidence with its existing source reference, then declare_claim with cites_evidence_aliases. "
    + "For retrieved database records, use declare_claim with cites_dbrecord_aliases instead. "
    + "Write the returned aliases beside the supported claims and call declare_artifact again for this output. "
    + "Retain the academic citations. Do not fabricate source nodes or evidence; if the source cannot be registered, explain that limitation rather than repeatedly republishing unchanged content.";
}
