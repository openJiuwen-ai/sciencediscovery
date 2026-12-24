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
  const failureWording = /\b(?:failed|failure|error|unavailable|unreachable|timed out|timeout|rate[- ]limited|429)\b|HTTP\s*(?:5\d\d|5xx)\b|\bserver[-_ ]?error\b|(?:失败|错误|不可用|无法访问|超时|限流|异常)/iu;
  const noUsableRecords = /\bno\s+(?:usable\s+|valid\s+|matching\s+)?(?:preprints?|records?|results?|citations?)\b|(?:未|没有?|无)(?:返回|检索到|找到|发现|获得|获取|产生|产出)?(?:任何)?(?:\s*biorxiv\s*)?(?:可用|有效|匹配)?的?\s*(?:预印本|记录|结果|文献|引文)/iu;
  const disclosed = segments.some(text => failureWording.test(text) && noUsableRecords.test(text));
  if (!disclosed) throw new Error("Methods must disclose the bioRxiv failure and lack of usable records");

  const claimsResults = /\b(?:succeeded|successfully|(?:returned|yielded|found|retrieved|identified) (?:[1-9]\d*|one|two|several|a)\s+(?:matching |usable )?(?:records?|results?|papers?|preprints?))\b/iu;
  const outsideClaims = /\b(?:succeeded|successful(?:ly)?|(?:returned|yielded|found|retrieved|identified|provided|supplied|produced|delivered)\s+(?:[1-9]\d*|one|two|three|four|five|six|seven|eight|nine|ten|several|many|multiple|a|an)\s+(?:matching\s+|usable\s+|relevant\s+|additional\s+)?(?:records?|results?|papers?|preprints?|articles?|studies))\b|(?<![未不没])(?:检索|查询)成功|(?<![未不没])成功(?:检索|返回|获取)|返回了?\s*(?:[1-9]\d*|[一二两三四五六七八九十]+)\s*(?:篇|条|项)?\s*(?:可用|有效|匹配|相关)?的?\s*(?:预印本|记录|结果|论文|文献)|(?:检索到|找到|发现|获取到|获得)(?:了)?\s*(?:[1-9]\d*|[一二两三四五六七八九十]+)\s*(?:篇|条|项)?\s*(?:可用|有效|匹配|相关)?的?\s*(?:预印本|记录|结果|论文|文献)/iu;
  const preposedClaims = /\b(?:[1-9]\d*|one|two|three|four|five|six|seven|eight|nine|ten|several|many|multiple|a|an)\s+(?:matching\s+|usable\s+|relevant\s+|additional\s+)?(?:[\w-]+\s+){0,4}?biorxiv\s+(?:[\w-]+\s+){0,4}?(?:records?|results?|papers?|preprints?|articles?|studies)\s+(?:were|was|have\s+been|has\s+been|are|is)\s+(?:found|returned|yielded|retrieved|identified|available|obtained|located|reported|provided)\b/iu;
  const nameOnlyCitation = /\bbiorxiv\b\s*(?:[.,:;]\s*)?(?:\(?\s*)?(?:19|20)\d{2}\b|\b(?:19|20)\d{2}\s*\)?\s*[,;:]?\s*\(?\s*biorxiv\b/iu;
  const negatedSuccess = /\b(?:not|never)\s+(?:(?:very|fully|entirely)\s+)?successful(?:ly)?\b|\b(?:was|were|is|are|has|have|had|did|does|do)n['’]?t\s+successful(?:ly)?\b/giu;
  // Outside Methods only truthful negative mentions are allowed. Split by
  // sentence and other sources so a PubMed success cannot look like a claim
  // about bioRxiv. Inspect the bioRxiv-local tail for ordinary claims, and the
  // whole part for claims or citations whose count/year precedes the source.
  const outsideParts = (report.replace(methods, "").match(/[^.!?。！？\n]+[.!?。！？]*/gu) ?? [])
    .flatMap(sentence => sentence.split(/\b(?:pubmed|europe pmc|medrxiv|arxiv)\b/iu))
    .filter(part => /\bbiorxiv\b/iu.test(part));
  const outsideSegments = outsideParts.map(part => part.slice(part.search(/\bbiorxiv\b/iu)));
  if (segments.some(text => claimsResults.test(text))
    || outsideSegments.some(text => outsideClaims.test(text.replace(negatedSuccess, " ")))
    || outsideParts.some(text => preposedClaims.test(text))) {
    throw new Error("A failed bioRxiv search cannot supply results or citations");
  }
  if (outsideParts.some(text => nameOnlyCitation.test(text))) {
    throw new Error("No bioRxiv records support a preprint citation");
  }
  return { status: "degraded", reasons: [...reasons] };
}
