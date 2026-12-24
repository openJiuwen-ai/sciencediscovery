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
  const failureWording = /\b(?:failed|(?<!heart\s+)failure|error|unavailable|unreachable|unsuccessful|not\s+successful|timed out|timeout|rate[- ]limited|429)\b|HTTP\s*(?:5\d\d|5xx)\b|\bserver[-_ ]?error\b|(?:失败|错误|故障|不可用|无法访问|超时|限流|异常|未成功|没有成功)/iu;
  const noUsableRecords = /\b(?:no|zero|0)\s+(?:biorxiv\s+)?(?:usable\s+|valid\s+|matching\s+|[\d\u2013-]+\s+)?(?:preprints?|records?|results?|citations?|evidence)\b|(?:未|没有?|无)(?:返回|检索到|找到|发现|获得|获取|产生|产出)?(?:任何)?(?:\s*biorxiv\s*)?(?:可用|有效|匹配)?的?\s*(?:预印本|记录|结果|文献|引文|引用|证据)|(?:零|0)\s*(?:条|篇)?(?:预印本|记录|结果)/iu;
  const disclosed = segments.some(text => failureWording.test(text) && noUsableRecords.test(text));
  if (!disclosed) throw new Error("Methods must disclose the bioRxiv failure and lack of usable records");

  const resultCount = "(?:[1-9]\\d*|one|two|three|four|five|six|seven|eight|nine|ten|several|many|multiple|a|an)";
  const resultNoun = "(?:records?|results?|papers?|preprints?|articles?|studies)";
  const countPhrase = new RegExp(`\\b${resultCount}\\s+(?:(?!(?:no|not|zero|without|failed|returned|yielded|found)\\b)[\\w-]+\\s+){0,3}?${resultNoun}\\b`, "iu");
  const activeResultClaim = new RegExp(`\\b(?:returned|yielded|found|retrieved|identified|provided|supplied|produced|delivered|located|obtained|reported|recorded|gave|got)\\s+(?:a\\s+total\\s+of\\s+|up\\s+to\\s+)?${countPhrase.source}`, "iu");
  const passiveResultClaim = new RegExp(`${countPhrase.source}(?:\\s+(?!(?:not|no|never|without|were|was|have|has|are|is|been|being)\\b)[\\w-]+){0,5}?\\s+\\b(?:were|was|have\\s+been|has\\s+been|are|is|being)\\s+(?:found|returned|yielded|retrieved|identified|available|obtained|located|reported|provided|supplied|produced|delivered|recorded)\\b`, "iu");
  const chineseCount = "(?:[1-9]\\d*|[一二两三四五六七八九十百千几数多]+)";
  const chineseMeasure = "(?:\\s*(?:篇|条|项))?";
  const chineseResultNoun = "(?:预印本|论文|记录|结果|文献|文章)";
  const chineseResultVerb = "(?:检索获取到|检索获得|检索得到|查询获取到|查询获得|查询得到|检索到|查询到|查到|找到|发现|获取到|获得|检出|返回|产出|产生|搜到)";
  // Bounded verb set also allows bare 获取/检索/查询 in Chinese attributive/focus claims.
  const chineseAttributiveVerb = `(?:${chineseResultVerb}|获取|检索|查询)`;
  const chineseSourceToken = "(?:bioRxiv|PubMed|Europe PMC|medRxiv|arXiv)(?:\\s*[上中里])?";
  const chineseSourceSeparator = "(?:\\s*(?:和|与|及|以及|、)\\s*)";
  const chineseCoordinatedSource = `${chineseSourceToken}(?:${chineseSourceSeparator}${chineseSourceToken})*`;
  const chineseConnector = "(?:通过|经由|从|在|由|经|于)";
  const chineseOriginConnector = "来自";
  const chineseAdverb = "(?:已经|已|均|都|曾|可|成功|顺利|共同|分别|一起|共|总共|一共)";
  const chineseAdverbs = `(?:${chineseAdverb}\\s*)*`;
  const chinesePassive = `${chineseAdverbs}(?:是\\s*)?(?:被\\s*)?${chineseAdverbs}(?:${chineseConnector}\\s*)?(?:被\\s*)?(?:${chineseCoordinatedSource}\\s*)?(?:所\\s*)?${chineseAdverbs}(?:被\\s*)?${chineseAdverbs}(?:所\\s*)?`;
  const chineseVerbPrefix = `${chineseAdverbs}(?:${chineseConnector}\\s*)?(?:被\\s*)?(?:${chineseCoordinatedSource}\\s*)?${chineseAdverbs}`;
  const chineseClaimGuard = "(?<!(?:没有|并未|并非|不是|没|无|未)\\s?)";
  const chineseCountFirstClaim = new RegExp(
    `${chineseClaimGuard}${chineseCount}${chineseMeasure}\\s*(?:的\\s*)?(?:${chineseCoordinatedSource}\\s*)?(?:的\\s*)?${chineseResultNoun}\\s*${chinesePassive}${chineseResultVerb}`,
    "iu",
  );
  // Bounded Chinese 是...的 focus construction, e.g. 两篇论文是在 bioRxiv 检索到的。
  // The mandatory source token (including bounded coordinated lists) keeps the match scoped to source attribution.
  const chineseFocusClaim = new RegExp(
    `${chineseClaimGuard}${chineseCount}${chineseMeasure}\\s*(?:的\\s*)?(?:${chineseCoordinatedSource}\\s*)?(?:的\\s*)?${chineseResultNoun}\\s*${chineseAdverbs}(?<!不)(?<!非)是\\s*${chineseAdverbs}(?:被\\s*)?(?:(?:${chineseOriginConnector}|自|${chineseConnector})\\s*)?(?:被\\s*)?${chineseCoordinatedSource}\\s*${chineseAdverbs}(?:被\\s*)?(?:所\\s*)?${chineseAttributiveVerb}(?:了|过)?\\s*的`,
    "iu",
  );
  // Bounded count-first attributive claims where source/result verb precedes the noun,
  // e.g. 两篇从 bioRxiv 获取的预印本被检索到 and 两篇自 bioRxiv 获取的预印本被检索到。
  const chineseAttributiveClaim = new RegExp(
    `${chineseClaimGuard}${chineseCount}${chineseMeasure}\\s*(?:的\\s*)?(?:(?:${chineseAdverbs}(?:被\\s*)?${chineseOriginConnector}\\s*(?:被\\s*)?${chineseCoordinatedSource})|(?:${chineseAdverbs}(?:被\\s*)?(?:(?:自|${chineseConnector})\\s*)?(?:被\\s*)?${chineseCoordinatedSource}\\s*${chineseAdverbs}(?:所\\s*)?${chineseAttributiveVerb}(?:了|过)?)|(?:${chineseAdverbs}(?:所\\s*)?${chineseAttributiveVerb}(?:了|过)?\\s*(?:自|${chineseConnector})\\s*${chineseCoordinatedSource}))\\s*的\\s*${chineseResultNoun}\\s*${chinesePassive}${chineseResultVerb}`,
    "iu",
  );
  // Bounded Chinese source-first attributive result claims,
  // e.g. 从 bioRxiv 检索到的两篇论文被引用 and 由 bioRxiv 返回的两篇论文。
  const chineseSourceFirstClaim = new RegExp(
    `${chineseClaimGuard}${chineseAdverbs}(?:被\\s*)?(?:(?:${chineseOriginConnector}|${chineseConnector})\\s*)?(?:被\\s*)?${chineseCoordinatedSource}\\s*${chineseAdverbs}(?:被\\s*)?(?:所\\s*)?${chineseAttributiveVerb}(?:了|过)?\\s*的\\s*${chineseCount}${chineseMeasure}\\s*${chineseResultNoun}`,
    "iu",
  );
  // Bounded Chinese 是...的 focus predicate with 来自 attribution,
  // e.g. 两篇论文是来自 bioRxiv 的 and 两篇论文都是来自 bioRxiv 的。
  const chineseFocusOriginClaim = new RegExp(
    `${chineseClaimGuard}${chineseCount}${chineseMeasure}\\s*(?:的\\s*)?(?:${chineseCoordinatedSource}\\s*)?(?:的\\s*)?${chineseResultNoun}\\s*${chineseAdverbs}(?<!不)(?<!非)是\\s*${chineseAdverbs}(?:被\\s*)?${chineseOriginConnector}(?:于)?\\s*(?:被\\s*)?${chineseCoordinatedSource}\\s*${chineseAdverbs}的\\s*[。.!?！？]*\\s*$`,
    "iu",
  );
  // Bounded count-first 来自 source predicate claims, e.g. 两篇论文来自 bioRxiv,
  // 两篇论文均来自 bioRxiv and 两篇论文是来自于 bioRxiv 的. A trailing comma clause
  // is a claim unless the whole clause is an explicitly negative/non-retrieval
  // qualifier such as 尚未正式发表, 未经过同行评审, 无异常, 并非新发现, 未被引用
  // or 虽然检索失败但未纳入综述. A positive clause that merely contains a negation
  // character such as 可用于不同实验 or 并用于分析，不过需要进一步验证 still throws.
  const chineseOriginQualifier = "(?:(?:尚未|还未|并未|未|没有?)(?:正式)?(?:发表|经过?同行评审|被引用|被纳入(?:综述)?|纳入(?:综述)?)|(?:无|没有?)异常|并非新发现|虽然[^，,。]{0,16}但未(?:被)?(?:纳入(?:综述)?|引用))";
  const chineseOriginQualifierJoin = "(?:\\s*[，,、]\\s*(?:(?:且|并且|以及|也|并|还|又)\\s*)?|\\s*(?:且|并且|以及|也|并|还|又)\\s*)";
  const chineseOriginQualifierSequence = `${chineseOriginQualifier}(?:${chineseOriginQualifierJoin}${chineseOriginQualifier}){0,3}`;
  const chineseOriginTrailing = `(?:\\s*[。.!?！？]*\\s*$|[，,]\\s*(?!${chineseOriginQualifierSequence}[。.!?！？]*\\s*$)[^。！？；;.!?\\n]+[。.!?！？]*)`;
  const chineseOriginPredicateClaim = new RegExp(
    `${chineseClaimGuard}${chineseCount}${chineseMeasure}\\s*(?:的\\s*)?${chineseResultNoun}\\s*${chineseAdverbs}(?:是\\s*)?${chineseAdverbs}(?:被\\s*)?${chineseOriginConnector}(?:于)?\\s*(?:被\\s*)?${chineseCoordinatedSource}\\s*${chineseAdverbs}(?:的)?${chineseOriginTrailing}`,
    "iu",
  );
  const chineseVerbFirstClaim = new RegExp(
    `${chineseClaimGuard}${chineseVerbPrefix}${chineseResultVerb}(?:了|过)?\\s*${chineseAdverbs}${chineseCount}${chineseMeasure}\\s*(?:的\\s*)?(?:(?:${chineseOriginConnector}\\s*)?${chineseCoordinatedSource}\\s*)?(?:的\\s*)?(?:可用|有效|匹配|相关)?的?\\s*${chineseResultNoun}`,
    "iu",
  );
  // Bounded Chinese source-attribution claims that assert citation, inclusion or
  // retrieval predicates (e.g. 来自 bioRxiv 的两篇预印本被引用 and
  // 两篇论文来自 bioRxiv，并被引用) without letting an unrelated negation in the
  // same clause suppress the positive predicate.
  const chineseDoubleNegation = "(?:并不是|并非|不是)";
  // A predicate negation immediately before a citation predicate is not a claim;
  // the lookbehind is also reused to keep negated inclusion out of the positive gap match.
  const chineseNegationBefore = "(?:没有|并未|并非|不是|未|不|没|无|非)\\s*(?:(?:可能|可以|能够|应该|应当|再次|最终|依然|仍然|曾|再|得|能|可|会|已|现|仍)\\s*){0,3}(?:被\\s*)?";
  const chineseCitationPredicate = `(?<!${chineseNegationBefore})(?:已?被(?:引用|纳入(?:综述)?)|已?纳入(?:综述)?|被检索到)`;
  // Bounded positive linking adverbs/connectors before the citation predicate;
  // negations (没有/未/不) are intentionally excluded and guarded separately.
  const chineseCitationLink = "(?:(?:也|还|均|都|且|并且|并|同时|已经|现|已|仍|仍然|依然|最终|再次)\\s*|[，,]\\s*)*";
  // A bounded gap without sentence/clause punctuation lets a time or failure clause
  // sit between source attribution and a positive citation predicate.
  const chineseCitationGap = "[^。！？；;.!?\\n]{0,40}?";
  // An inner negation of a placement verb is cancelled by an outer 并非/不是/并不是.
  const chineseNegatedPlacement = `(?<!(?<!${chineseDoubleNegation})(?:没有|并未|未|不|没|无|非)\\s*(?:(?:可能|可以|能够|应该|应当|再次|最终|依然|仍然|曾|再|得|能|可|会|已|现|仍)\\s*){0,3}(?:将|把)\\s*)`;
  const chineseSourceAttribution = `(?:${chineseOriginConnector}\\s*${chineseCoordinatedSource}\\s*的\\s*${chineseCount}${chineseMeasure}\\s*(?:的\\s*)?${chineseResultNoun}|${chineseCount}${chineseMeasure}\\s*(?:的\\s*)?${chineseOriginConnector}\\s*${chineseCoordinatedSource}\\s*的\\s*${chineseResultNoun})`;
  const chinesePredicativeAttribution = `${chineseCount}${chineseMeasure}\\s*(?:的\\s*)?${chineseResultNoun}\\s*(?:是\\s*)?${chineseOriginConnector}(?:于)?\\s*${chineseCoordinatedSource}`;
  const chineseSourceAttributedCitation = new RegExp(
    `${chineseClaimGuard}${chineseNegatedPlacement}${chineseSourceAttribution}${chineseCitationGap}${chineseCitationPredicate}`,
    "iu",
  );
  const chinesePredicativeCitation = new RegExp(
    `${chineseClaimGuard}${chineseNegatedPlacement}${chinesePredicativeAttribution}${chineseCitationGap}${chineseCitationPredicate}`,
    "iu",
  );
  // Double negation on the citation predicate itself is a positive claim,
  // e.g. 来自 bioRxiv 的两篇预印本并非未被纳入综述.
  const chineseDoubleNegatedCitation = new RegExp(
    `${chineseClaimGuard}${chineseNegatedPlacement}(?:${chineseSourceAttribution}|${chinesePredicativeAttribution})${chineseCitationGap}${chineseDoubleNegation}\\s*(?:未|没有?|没|无|不)\\s*(?:(?:能|会|可|得|曾|再|已)\\s*)*(?:被\\s*)?(?:引用|纳入(?:综述)?|检索到)`,
    "iu",
  );
  // Bounded contrast clause: a source-attributed count noun followed within the
  // same sentence by 但/不过/却 and a positive citation predicate still claims the source.
  const chineseContrastCitation = new RegExp(
    `${chineseClaimGuard}${chineseNegatedPlacement}${chineseSourceAttribution}[^。！？；;]{0,40}?(?:但是|可是|然而|不过|但|却)\\s*${chineseCitationLink}${chineseCitationPredicate}`,
    "iu",
  );
  const outsideClaims = /\b(?:succeeded|succeed(?:s)?|successful(?:ly)?|success)\b|(?<![未不没])(?:检索|查询)成功|(?<![未不没])成功(?:检索|返回|获取)|返回了?\s*(?:[1-9]\d*|[一二两三四五六七八九十]+)\s*(?:篇|条|项)?\s*(?:可用|有效|匹配|相关)?的?\s*(?:预印本|记录|结果|论文|文献)|(?:检索到|找到|发现|获取到|获得)(?:了)?\s*(?:[1-9]\d*|[一二两三四五六七八九十]+)\s*(?:篇|条|项)?\s*(?:可用|有效|匹配|相关)?的?\s*(?:预印本|记录|结果|论文|文献)/iu;
  const explicitCitation = /\bbiorxiv\b\s*(?:[.,:;]\s*)?\(\s*(?:19|20)\d{2}\s*\)|\bbiorxiv\b\s*[.,:;]\s*(?:19|20)\d{2}\b/iu;
  const bareAfterSourceCitation = /\bbiorxiv\b\s+(?:19|20)\d{2}\b/iu;
  const leadingYearCitation = /\b(?:19|20)\d{2}\s*\)?\s*[,;:]?\s*\(?\s*biorxiv\b/iu;
  const negatedSuccess = /\b(?:not|never|without|cannot|failed\s+to)\s+(?!(?:only|just)\b)(?:[\w-]+\s+){0,3}?(?:successful(?:ly)?|succeed(?:s|ed|ing)?|success)\b|\b(?:was|were|is|are|has|have|had|did|does|do|could|can|would|should|might|must)n['’]?t\s+(?:[\w-]+\s+){0,3}?(?:successful(?:ly)?|succeed(?:s|ed|ing)?|success)\b|\bno\s+(?:success|successful)\b|(?<!(?:并非|不是)\s?)(?:不能|没能|不会|不得|不可|无法|难以|尚未|并没有|并未|没有?|并非|不是|并不是|未能|未|(?<![得能会可])不|没)\s*(?:(?:能够|能|可能|可以|分别|共同|一起|已经|已|均|都|再次|再)\s*)*(?:(?:成功|顺利)\s*)?(?:(?:通过|经由|从|在|由|经|于)\s*)?(?:被\s*)?(?:(?:bioRxiv|PubMed|Europe PMC|medRxiv|arXiv)(?:\s*[上中里])?(?:\s*(?:和|与|及|以及|、)\s*(?:bioRxiv|PubMed|Europe PMC|medRxiv|arXiv)(?:\s*[上中里])?)*\s*)?(?:(?:通过|经由|从|在|由|经|于)\s*)?(?:被\s*)?(?:(?:所|共同|分别|一起|再次|再|成功地?|顺利地?)\s*)*(?:(?:检索|查询)(?:获取到|获得|得到|到|成功|返回|获取)?|(?:找到|发现|获得|获取到?|产生|产出|检出|返回)|(?:成功|返回|获取))(?:了)?/giu;
  const stripNegatedSuccess = (text: string) => text.replace(negatedSuccess, " ");
  const negativeClause = (text: string) => stripNegatedSuccess(text) !== text
    || failureWording.test(text) || noUsableRecords.test(text);
  const unsupportedVenueMention = /\bbiorxiv\b\s+(?:preprints?|papers?|articles?|studies|manuscripts?)\b/iu;
  const claimsOutsideResults = (text: string) => {
    const positive = stripNegatedSuccess(text);
    return outsideClaims.test(positive) || activeResultClaim.test(positive)
      || passiveResultClaim.test(positive) || chineseCountFirstClaim.test(positive)
      || chineseFocusClaim.test(positive) || chineseAttributiveClaim.test(positive)
      || chineseSourceFirstClaim.test(positive) || chineseFocusOriginClaim.test(positive)
      || chineseVerbFirstClaim.test(positive) || chineseOriginPredicateClaim.test(text)
      || chineseSourceAttributedCitation.test(text)
      || chinesePredicativeCitation.test(text) || chineseDoubleNegatedCitation.test(text)
      || chineseContrastCitation.test(text)
      || (unsupportedVenueMention.test(text) && !negativeClause(text));
  };
  const authorLike = (core: string) => /\b(?:[A-Z][A-Za-z]*(?:['’][A-Za-z]+)*(?:-[A-Za-z]+(?:['’][A-Za-z]+)*)*(?:\s+(?:[A-Z]{1,3}|(?:[A-Z]\.){1,3})\.?)?(?:\s+et\s+al\.?)?|et\s+al\.?)$/u.test(core)
    && !/\b(?:in|during|by|since|from|the|a|an|this|that|these|those|on|at|for|to|of|between|after|before|until|through|over|under|it|its|their|our|january|february|march|april|may|june|july|august|september|october|november|december|jan|feb|mar|apr|jun|jul|aug|sep|sept|oct|nov|dec|early|late|mid|midyear|spring|summer|autumn|winter|throughout|as|q[1-4]|fy)$/iu.test(core);
  const paperLike = (core: string) => /\b(?:paper|preprint|review|study|article|reference)\s*[,;:]?\s*$/iu.test(core);
  const monthName = "(?:january|february|march|april|may|june|july|august|september|october|november|december|jan|feb|mar|apr|jun|jul|aug|sep|sept|oct|nov|dec)\\.?";
  const dayNumber = "\\d{1,2}(?:st|nd|rd|th)?";
  const monthDateTail = `(?:${monthName}(?:\\s+${dayNumber})?|${dayNumber}\\s+${monthName})`;
  const datePrefixOnly = /^(?:(?:starting|beginning|commencing|coming|previous|next|past|recent|current|prior|effective|initially|formerly|later|earlier|then|thereafter|subsequently|already|still|valid|not|as|of|in|on|at|by|during|since|from|throughout|through|between|after|before|until|early|late|mid|midyear|spring|summer|autumn|winter|the|this|that|these|those|for|to|over|around|circa|approximately|about|up|q[1-4]|fy)\b[\s,.;:]*)+$/iu;
  const monthBeforeYearCitation = (text: string, core: string) => {
    const match = new RegExp(`^(.*?)(?:[\\s,;:(\\[]+|^)${monthDateTail}$`, "iu").exec(core);
    if (!match) return false;
    const lead = match[1].replace(/[\s,;:(\[]+$/u, "");
    if (!lead) return !negativeClause(text);
    if (datePrefixOnly.test(lead)) return false;
    return authorLike(lead) || paperLike(lead);
  };
  const yearBeforeSourceCitation = (text: string) => {
    const match = leadingYearCitation.exec(text);
    if (!match) return false;
    const before = text.slice(0, match.index).trim();
    const core = before.replace(/[\s,;:(\[]+$/u, "");
    if (core === "") return !negativeClause(text);
    return monthBeforeYearCitation(text, core) || authorLike(core) || paperLike(core);
  };
  const hasCitation = (text: string) => explicitCitation.test(text)
    || (bareAfterSourceCitation.test(text) && !negativeClause(text))
    || yearBeforeSourceCitation(text);

  const sourceToken = "(?:bioRxiv|pubmed|europe pmc|medrxiv|arxiv)";
  const sourceSuffix = "(?:\\s+(?:search(?:es)?|quer(?:y|ies)|provider(?:s)?|api(?:s)?|service(?:s)?|database(?:s)?|index(?:es)?|results?))?";
  const sourcePhrase = `(?:(?:both\\s+)?(?:the\\s+)?)${sourceToken}${sourceSuffix}`;
  const sourceSeparator = "(?:\\s*[,，、]\\s*(?:(?:and|or|together\\s+with|along\\s+with|as\\s+well\\s+as)\\s+)?|\\s+(?:and|&|or|together\\s+with|along\\s+with|as\\s+well\\s+as)\\s+|\\s*(?:和|与|及|以及)\\s*)";
  const coordinatedSources = new RegExp(`\\b${sourcePhrase}(?:\\s*${sourceSeparator}${sourcePhrase})+`, "iu");
  // Only a bounded Chinese count/subject/attributive/focus or verb-first prefix
  // belongs with a following coordinated source list. Keep independent English/PubMed clauses separate.
  // Targeted Chinese negation tokens. Legitimate compounds such as 不同/不仅/
  // 非常 are not negations; 难以 is a hedged negative.
  const chineseNegationToken = "(?:并未|并没有|没有|没能|未能|不能|不会|不得|不可|无法|尚未|还未|未曾|不曾|不是|并非|难以|未|不(?![同仅但断过少久])|没|无|非(?![常]))";
  // Bounded positive subject/modifier text before a coordinated source claim.
  // It may contain 不/非 inside positive words (不同/非常) but not negation tokens,
  // or truthful negated claims such as 没有共同检索到两篇 PubMed 和 bioRxiv 论文。
  // would be attributed to bioRxiv.
  const chineseLeadingSubject = `(?:(?![^\\s，,。！？；;.!?\\n]*${chineseNegationToken})[^\\s，,。！？；;.!?\\n]{1,12})\\s*`;
  const chineseCoordinatedCountPrefix = new RegExp(
    `^\\s*(?:${chineseLeadingSubject})?${chineseCount}${chineseMeasure}\\s*(?:的\\s*)?(?:${chineseSourceToken}\\s*)?(?:的\\s*)?(?:${chineseResultNoun}\\s*)?${chineseAdverbs}(?:(?:所\\s*)?${chineseAttributiveVerb}(?:了|过)?\\s*)?${chineseAdverbs}(?:被\\s*)?(?:是\\s*)?${chineseAdverbs}(?:(?:${chineseOriginConnector}|自|${chineseConnector})\\s*)?(?:被\\s*)?(?:${chineseConnector}\\s*)?${chineseAdverbs}$`,
    "iu",
  );
  const chineseCoordinatedVerbPrefix = new RegExp(
    `^\\s*(?:${chineseLeadingSubject})?${chineseAdverbs}(?:被\\s*)?${chineseAdverbs}(?:所\\s*)?${chineseResultVerb}(?:了|过)?\\s*${chineseAdverbs}${chineseCount}${chineseMeasure}\\s*(?:的\\s*)?(?:(?:${chineseOriginConnector}|自|${chineseConnector})\\s*)?$`,
    "iu",
  );
  // Keep a negated subject/adverb prefix with the coordinated source list so a
  // truthful negative sentence is not split into a positive bioRxiv claim tail.
  const chineseNegatedCoordinatedPrefix = new RegExp(chineseNegationToken, "iu");
  const chineseCoordinatedPrefix = (text: string) => chineseCoordinatedCountPrefix.test(text)
    || chineseCoordinatedVerbPrefix.test(text) || chineseNegatedCoordinatedPrefix.test(text);

  // Attribute sentences/clauses to their sources, keeping coordinated source
  // lists together and preserving the whole bioRxiv clause so positive claims
  // are caught regardless of word order, while a PubMed success cannot be
  // mistaken for a bioRxiv claim.
  const sourceClauses = (text: string) => {
    const clauses: { source: string; text: string }[] = [];
    let previousSource: string | undefined;
    for (const sentence of text.match(/[^.!?。！？\n]+[.!?。！？]*/gu) ?? []) {
      if (/^\s*#{1,6}\s/u.test(sentence)) {
        previousSource = undefined;
        continue;
      }
      let inheritedSource: string | undefined;
      let sentenceSource: string | undefined;
      const parts = sentence.split(/[;；]|,?\s+\b(?:but|whereas|while|although|though|however)\b\s+/iu).filter(Boolean);
      for (const clause of parts) {
        const matches = [...clause.matchAll(/\b(?:pubmed|europe pmc|medrxiv|arxiv|biorxiv)\b/giu)];
        const coordinated = coordinatedSources.exec(clause);
        let coordinatedRange: [number, number] | undefined;
        if (coordinated && /\bbiorxiv\b/iu.test(coordinated[0])) {
          const listStart = coordinated.index ?? 0;
          const listEnd = listStart + coordinated[0].length;
          coordinatedRange = [listStart, listEnd];
          const hasEarlierSource = matches.some(match => (match.index ?? 0) < listStart);
          const start = !hasEarlierSource && chineseCoordinatedPrefix(clause.slice(0, listStart)) ? 0 : listStart;
          const rest = clause.slice(listEnd);
          let end = clause.length;
          for (const next of rest.matchAll(/\b(?:pubmed|europe pmc|medrxiv|arxiv|biorxiv)\b/giu)) {
            const beforeNext = rest.slice(0, next.index ?? 0);
            const boundary = beforeNext.search(/[;；:：—–()（）,，]|\s+-\s+|\b(?:and|but|whereas|while|although|though|however)\b/iu);
            if (boundary >= 0) {
              end = listEnd + boundary;
              break;
            }
          }
          clauses.push({ source: "biorxiv", text: clause.slice(start, end) });
          inheritedSource = "biorxiv";
          sentenceSource = "biorxiv";
        }
        if (!matches.length) {
          const source = inheritedSource ?? (previousSource === "biorxiv"
            && /^\s*(?:it|they|this|that|the\s+(?:search|query|provider|api|service|source|attempt|call|tool))\b/iu.test(clause)
            ? "biorxiv" : undefined);
          if (source) {
            clauses.push({ source, text: clause });
            sentenceSource = source;
          }
          continue;
        }
        // Sources already grouped into a coordinated bioRxiv clause must not be
        // re-split into a positive source tail (e.g. a negated coordinated claim).
        const remainingMatches = coordinatedRange
          ? matches.filter(match => {
            const index = match.index ?? 0;
            return index < coordinatedRange![0] || index >= coordinatedRange![1];
          })
          : matches;
        for (let i = 0; i < remainingMatches.length; ) {
          const start = i === 0 ? 0 : (remainingMatches[i].index ?? 0);
          const source = remainingMatches[i][0].toLowerCase();
          let next = i + 1;
          while (next < remainingMatches.length && remainingMatches[next][0].toLowerCase() === source) next += 1;
          const end = next < remainingMatches.length ? (remainingMatches[next].index ?? clause.length) : clause.length;
          clauses.push({ source, text: clause.slice(start, end) });
          inheritedSource = source;
          sentenceSource = source;
          i = next;
        }
      }
      previousSource = sentenceSource;
    }
    return clauses;
  };
  const citationCandidates = (text: string) => {
    const candidates: string[] = [];
    const protectedText = text.replace(
      /\b((?:et\s+al)|jan|feb|mar|apr|jun|jul|aug|sep|sept|oct|nov|dec)\.(?=\s*(?:,|\d))/giu,
      "$1\u0000",
    );
    for (const sentence of protectedText.match(/[^.!?。！？\n]+[.!?。！？]*/gu) ?? []) {
      const restored = sentence.replace(/\u0000/gu, ".");
      if (/^\s*#{1,6}\s/u.test(restored)) continue;
      for (const clause of restored.split(/[;；]|,?\s+\b(?:but|whereas|while|although|though|however)\b\s+/iu).filter(Boolean)) {
        if (/\bbiorxiv\b/iu.test(clause)) candidates.push(clause);
      }
    }
    return candidates;
  };
  const outsideText = report.replace(methods, "");
  const methodClauses = sourceClauses(methods);
  const outsideClauses = sourceClauses(outsideText);
  if (citationCandidates(outsideText).some(hasCitation)) {
    throw new Error("No bioRxiv records support a preprint citation");
  }
  if (methodClauses.some(clause => clause.source === "biorxiv" && claimsOutsideResults(clause.text))
    || outsideClauses.some(clause => clause.source === "biorxiv" && claimsOutsideResults(clause.text))) {
    throw new Error("A failed bioRxiv search cannot supply results or citations");
  }
  return { status: "degraded", reasons: [...reasons] };
}
