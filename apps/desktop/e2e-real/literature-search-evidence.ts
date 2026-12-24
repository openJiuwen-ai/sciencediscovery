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
  const resultCount = "(?:[1-9]\\d*|one|two|three|four|five|six|seven|eight|nine|ten|several|many|multiple|a|an)";
  const resultNoun = "(?:records?|results?|papers?|preprints?|articles?|studies)";
  const countPhrase = new RegExp(`\\b${resultCount}\\s+(?:(?!(?:no|not|zero|without|failed|returned|yielded|found)\\b)[\\w-]+\\s+){0,3}?${resultNoun}\\b`, "iu");
  const activeResultClaim = new RegExp(`\\b(?:returned|yielded|found|retrieved|identified|provided|supplied|produced|delivered|located|obtained|reported|recorded|gave|got)\\s+(?:a\\s+total\\s+of\\s+|up\\s+to\\s+)?${countPhrase.source}`, "iu");
  const passiveResultClaim = new RegExp(`${countPhrase.source}(?:\\s+(?!(?:not|no|never|without|were|was|have|has|are|is|been|being)\\b)[\\w-]+){0,5}?\\s+\\b(?:were|was|have\\s+been|has\\s+been|are|is|being)\\s+(?:found|returned|yielded|retrieved|identified|available|obtained|located|reported|provided|supplied|produced|delivered|recorded)\\b`, "iu");
  const outsideClaims = /\b(?:succeeded|succeed(?:s)?|successful(?:ly)?|success)\b|(?<![未不没])(?:检索|查询)成功|(?<![未不没])成功(?:检索|返回|获取)|返回了?\s*(?:[1-9]\d*|[一二两三四五六七八九十]+)\s*(?:篇|条|项)?\s*(?:可用|有效|匹配|相关)?的?\s*(?:预印本|记录|结果|论文|文献)|(?:检索到|找到|发现|获取到|获得)(?:了)?\s*(?:[1-9]\d*|[一二两三四五六七八九十]+)\s*(?:篇|条|项)?\s*(?:可用|有效|匹配|相关)?的?\s*(?:预印本|记录|结果|论文|文献)/iu;
  const nameOnlyCitation = /\bbiorxiv\b\s*(?:[.,:;]\s*)?(?:\(?\s*)?(?:19|20)\d{2}\b/iu;
  const leadingYearCitation = /\b(?:19|20)\d{2}\s*\)?\s*[,;:]?\s*\(?\s*biorxiv\b/iu;
  const negatedSuccess = /\b(?:not|never|without)\s+(?:(?:very|fully|entirely)\s+)?(?:a\s+)?(?:successful(?:ly)?|succeed|success)\b|\b(?:was|were|is|are|has|have|had|did|does|do)n['’]?t\s+(?:successful(?:ly)?|succeed|success)\b|\bno\s+(?:success|successful)\b|(?:未|没有?|不|未能|并未|无法)\s*(?:(?:检索|查询)(?:到|成功|返回|获取)?|(?:成功|返回|获取)|(?:找到|发现|获得|产生|产出))/giu;
  const stripNegatedSuccess = (text: string) => text.replace(negatedSuccess, " ");
  const negativeClause = (text: string) => stripNegatedSuccess(text) !== text
    || failureWording.test(text) || noUsableRecords.test(text);
  const claimsOutsideResults = (text: string) => {
    const positive = stripNegatedSuccess(text);
    return outsideClaims.test(positive) || activeResultClaim.test(positive) || passiveResultClaim.test(positive);
  };
  const yearBeforeSourceCitation = (text: string) => {
    const match = leadingYearCitation.exec(text);
    if (!match || negativeClause(text)) return false;
    const before = text.slice(0, match.index).trim();
    return before === "" || /[,;:]\s*$/u.test(before) || /\bet\s+al\.?\s*[,;:]?\s*$/iu.test(before)
      || /\b(?:paper|preprint|review|study|article|reference)\s*[,;:]?\s*$/iu.test(before);
  };
  const hasCitation = (text: string) => !negativeClause(text)
    && (nameOnlyCitation.test(text) || yearBeforeSourceCitation(text));

  // Outside Methods only truthful negative mentions are allowed. Attribute each
  // sentence/clause to its source (including anaphoric follow-ups) and inspect
  // the whole bioRxiv clause so claims are caught regardless of word order,
  // while a PubMed success cannot be mistaken for a bioRxiv claim.
  const outsideClauses: { source: string; text: string }[] = [];
  let previousSource: string | undefined;
  for (const sentence of report.replace(methods, "").match(/[^.!?。！？\n]+[.!?。！？]*/gu) ?? []) {
    if (/^\s*#{1,6}\s/u.test(sentence)) {
      previousSource = undefined;
      continue;
    }
    let inheritedSource: string | undefined;
    let sentenceSource: string | undefined;
    const clauses = sentence.split(/[;；]|,?\s+\b(?:and|but|whereas|while|although|though|however)\b\s+/iu).filter(Boolean);
    for (const clause of clauses) {
      const matches = [...clause.matchAll(/\b(?:pubmed|europe pmc|medrxiv|arxiv|biorxiv)\b/giu)];
      if (!matches.length) {
        const source = inheritedSource ?? (previousSource === "biorxiv"
          && /^\s*(?:it|they|this|that|the\s+(?:search|query|provider|api|service|source|attempt|call|tool))\b/iu.test(clause)
          ? "biorxiv" : undefined);
        if (source) {
          outsideClauses.push({ source, text: clause });
          sentenceSource = source;
        }
        continue;
      }
      for (let i = 0; i < matches.length; i += 1) {
        const start = i === 0 ? 0 : (matches[i].index ?? 0);
        const end = i + 1 < matches.length ? (matches[i + 1].index ?? clause.length) : clause.length;
        const source = matches[i][0].toLowerCase();
        outsideClauses.push({ source, text: clause.slice(start, end) });
        inheritedSource = source;
        sentenceSource = source;
      }
    }
    previousSource = sentenceSource;
  }
  const outsideBioRxiv = outsideClauses.filter(clause => clause.source === "biorxiv").map(clause => clause.text);
  if (segments.some(text => claimsResults.test(text))
    || outsideBioRxiv.some(text => claimsOutsideResults(text))) {
    throw new Error("A failed bioRxiv search cannot supply results or citations");
  }
  if (outsideBioRxiv.some(text => hasCitation(text))) {
    throw new Error("No bioRxiv records support a preprint citation");
  }
  return { status: "degraded", reasons: [...reasons] };
}
