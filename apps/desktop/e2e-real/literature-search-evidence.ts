// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// SPDX-License-Identifier: Apache-2.0

import type { McpAttempt, McpInvocation } from "@sciencediscovery/schema";

type Search = Pick<McpInvocation, "sourceId" | "toolId" | "status" | "resultCount" | "error" | "attempts">;

// Old gateways emitted only the decoder diagnostic. Never accept a generic
// SEMANTIC_ERROR or UPSTREAM_UNAVAILABLE as evidence of an outage.
const legacyDecodeError = "Error executing tool biorxiv_search_preprints: Expecting value: line 1 column 1 (char 0)";

function providerFailure(attempt: McpAttempt, error: Search["error"]): string | undefined {
  const failure = attempt.failure;
  if (!failure) {
    return attempt.status === "semantic-error" && attempt.errorCode === "SEMANTIC_ERROR"
      && attempt.errorMessage === legacyDecodeError && error?.upstreamCode === "SEMANTIC_ERROR"
      && error.message === legacyDecodeError ? "legacy-invalid-json" : undefined;
  }
  if (failure.failureScope === "request") return undefined;
  if (attempt.status === "semantic-error" && failure.kind === "provider" && failure.failureKind === "invalid-json"
    && failure.phase === "response" && failure.toolId === "biorxiv_search_preprints") return "invalid-json";
  if (!failure.endpoint?.trim()) return undefined;
  // A local deadline can also produce TIMEOUT without a provider endpoint.
  if (failure.kind === "transport" && (attempt.status === "transport-error" || attempt.status === "timeout")) {
    return attempt.status;
  }
  if (failure.kind === "http" && failure.statusCode === 429 && attempt.status === "rate-limited") return "rate-limited";
  if (failure.kind === "http" && attempt.status === "server-error"
    && failure.statusCode !== undefined && failure.statusCode >= 500 && failure.statusCode < 600) return "server-error";
  return undefined;
}

export function literatureSearches(invocations: Search[]) {
  function summary(source: string, tool: string) {
    const calls = invocations.filter(call => call.sourceId === source && call.toolId === tool);
    const successes = calls.filter(call => call.status === "succeeded");
    return {
      attempted: calls.length, invocations: successes.length,
      records: successes.reduce((sum, call) => sum + call.resultCount, 0),
    };
  }
  return { biorxiv: summary("biorxiv", "search_preprints"), pubmed: summary("pubmed", "search") };
}

export function verifyLiteratureSearches(invocations: Search[], methods: string, report: string) {
  const { pubmed, biorxiv } = literatureSearches(invocations);
  if (!(pubmed.records > 0)) throw new Error("PubMed search must return records");
  if (!biorxiv.attempted) throw new Error("Missing bioRxiv search_preprints invocation");
  if (biorxiv.records === 0 && /\b10\.(?:1101|64898)\/|biorxiv\.org\//iu.test(report)) {
    throw new Error("No bioRxiv records support a preprint citation");
  }
  if (biorxiv.invocations) return { status: "succeeded" };

  const reasons = new Set<string>();
  for (const call of invocations.filter(row => row.sourceId === "biorxiv" && row.toolId === "search_preprints")) {
    if (call.status !== "failed" || call.resultCount !== 0 || !call.attempts?.length
      || !["UPSTREAM_UNAVAILABLE", "RATE_LIMITED", "TIMEOUT"].includes(call.error?.code ?? "")) {
      throw new Error("Missing evidence of a bioRxiv provider failure");
    }
    for (const attempt of call.attempts) {
      const reason = providerFailure(attempt, call.error);
      if (!reason) throw new Error("Unclassified bioRxiv failure or invalid request");
      reasons.add(reason);
    }
  }

  // Keep the disclosure local to the source. An unrelated outage elsewhere
  // in Methods cannot explain an unsuccessful bioRxiv search.
  const segments = methods.split(/\n\s*\n|\b(?:pubmed|europe pmc|medrxiv|arxiv)\b/iu)
    .flatMap(part => {
      const source = part.search(/\bbiorxiv\b/iu);
      return source < 0 ? [] : [part.slice(source)];
    });
  const disclosed = segments.some(text => {
    return /\b(?:failed|failure|error|unavailable|unreachable|timed out|timeout|rate[- ]limited|429)\b/iu.test(text)
      && /\bno (?:usable |valid |matching )?(?:preprints?|records?|results?|citations?)\b/iu.test(text);
  });
  if (!disclosed) throw new Error("Methods must disclose the bioRxiv failure and lack of usable records");

  const claimsResults = /\b(?:succeeded|successfully|(?:returned|yielded|found|retrieved|identified) (?:[1-9]\d*|one|two|several|a)\s+(?:matching |usable )?(?:records?|results?|papers?|preprints?))\b/iu;
  if (/\bbiorxiv\b/iu.test(report.replace(methods, ""))
    || segments.some(text => claimsResults.test(text))) {
    throw new Error("A failed bioRxiv search cannot supply results or citations");
  }
  return { status: "degraded", reasons: [...reasons] };
}
