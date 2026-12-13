// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0 (the "License");

import { CasStore } from "@sciencediscovery/cas";
import { blockedWebContentReason } from "@sciencediscovery/data-source";
import type { MemoryGraphClient } from "@sciencediscovery/memory";
import type { DeclareEvidenceInput, DeclareResult, MemoryGraphMatchResponse } from "@sciencediscovery/schema";

type EvidenceClient = Pick<MemoryGraphClient, "getWebPageContentHash" | "declareEvidence">;

/** Validates recorded bytes, including legacy pages marked full-content before challenge detection. */
export class WebPageEvidenceGate {
  private readonly cas: CasStore;
  constructor(dataDir: string) { this.cas = new CasStore(dataDir, "data"); }

  private async contentReason(hash: string | null): Promise<string | undefined> {
    if (!hash) return "content_unavailable";
    try {
      const text = (await this.cas.read(hash)).toString("utf8");
      return text.trim() ? blockedWebContentReason(text) : "content_unavailable";
    } catch { return "content_unavailable"; }
  }

  async declare(input: DeclareEvidenceInput, sessionId: string, client: EvidenceClient): Promise<DeclareResult> {
    // Keep the sidecar's source-kind/malformed-input validation authoritative.
    if (input.sourceWebpageLink && !input.sourcePaperLink && !input.sourceFileId) {
      const raw = input.sourceWebpageLink.trim();
      let normalized = raw;
      try {
        const url = new URL(raw);
        if (url.protocol === "http:") url.protocol = "https:";
        url.hostname = url.hostname.replace(/\.$/u, "");
        normalized = `${url.origin}${url.pathname.replace(/\/+$/u, "")}`.toLowerCase();
      } catch { /* llm-wiki identifiers are opaque, not URLs */ }
      const id = /^https?:\/\//iu.test(normalized) ? `url:${normalized}` : normalized;
      let source = await client.getWebPageContentHash(sessionId, id);
      if (!source.contentHash && raw !== normalized && !source.reason) {
        const fallback = await client.getWebPageContentHash(sessionId, /^https?:\/\//iu.test(raw) ? `url:${raw}` : raw);
        if (fallback.found !== false || source.found !== true) source = fallback;
      }
      if (source.found === false && !source.reason) return { status: "error", code: "source_webpage_not_found",
        message: `No WebPage with URL or identifier ${raw} was found in this session.`,
        instruction: "Use query_graph to find the stored WebPage URL or identifier, or cite an existing Paper/PDF." };
      const reason = await this.contentReason(source.contentHash);
      if (source.reason || reason) return { status: "error", code: "source_webpage_content_unavailable",
        message: `WebPage has no verified usable body (${source.reason ?? reason}).`,
        instruction: "Retrieve an accessible source page with actual source text, or use an existing Paper/PDF. Do not cite an access challenge as evidence." };
    }
    return client.declareEvidence(input, sessionId);
  }

  async annotate(result: MemoryGraphMatchResponse): Promise<MemoryGraphMatchResponse> {
    const hits = await Promise.all(result.hits.map(async hit => {
      if (hit.label !== "WebPage" || hit.extra.has_full_content !== true) return hit;
      const hash = typeof hit.extra.content_hash === "string" ? hit.extra.content_hash : null;
      const reason = await this.contentReason(hash);
      return reason ? { ...hit, extra: { ...hit.extra, has_full_content: false, content_unavailable_reason: reason } } : hit;
    }));
    return { ...result, hits };
  }
}
