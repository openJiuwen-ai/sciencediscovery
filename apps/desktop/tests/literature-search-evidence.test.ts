// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import type { McpAttempt, McpFailureEnvelope } from "@sciencediscovery/schema";
import { createTest } from "../../../test/support/tagged/compat.mjs";
import { literatureSearches, verifyLiteratureSearches } from "../e2e-real/literature-search-evidence.js";

const { test } = createTest(import.meta.url, {
  tags: ["category:ut", "os:linux", "os:macos", "os:windows", "arch:amd64", "arch:arm64"],
});

type Search = Parameters<typeof literatureSearches>[0][number];
const pubmed: Search = { sourceId: "pubmed", toolId: "search", status: "succeeded", resultCount: 5, attempts: [] };
const failure: McpFailureEnvelope = {
  ok: false, kind: "provider", failureKind: "invalid-json", phase: "response",
  toolId: "biorxiv_search_preprints", records: [], untrusted: true,
};
const attempt: McpAttempt = {
  attempt: 1, startedAt: "", finishedAt: "", durationMs: 320, status: "semantic-error",
  errorCode: "SEMANTIC_ERROR", failure,
};
const outage: Search = {
  sourceId: "biorxiv", toolId: "search_preprints", status: "failed", resultCount: 0,
  attempts: [attempt], error: { code: "UPSTREAM_UNAVAILABLE", message: "Invalid JSON", retryable: false },
};
const disclosure = "The bioRxiv provider failed and returned no usable preprint records.";
const serverFailure: McpFailureEnvelope = {
  ...failure, kind: "http", failureKind: "server-error", phase: "response",
  endpoint: "https://api.biorxiv.org", statusCode: 500,
};
const serverOutage: Search = {
  sourceId: "biorxiv", toolId: "search_preprints", status: "failed", resultCount: 0,
  attempts: [{ ...attempt, status: "server-error", failure: serverFailure }],
  error: { code: "UPSTREAM_UNAVAILABLE", message: "HTTP 500 Internal Server Error", upstreamCode: "SERVER_ERROR", retryable: false },
};
const chineseDisclosure = "**bioRxiv 检索失败。** bioRxiv 服务返回 HTTP 500，未返回任何可用记录。因此本综述不引用任何 bioRxiv 预印本；bioRxiv 证据流被明确记录为覆盖缺口。";

function verify(calls: Search[], methods = disclosure, extra = "") {
  return verifyLiteratureSearches(calls, methods, "## Methods\n" + methods + "\n## References\nPMID: 12345678\n" + extra);
}

test("successful bioRxiv searches including an empty window remain ordinary passes", () => {
  for (const resultCount of [0, 2]) {
    const search: Search = { ...pubmed, sourceId: "biorxiv", toolId: "search_preprints", resultCount };
    assert.equal(verify([pubmed, search], "bioRxiv search completed.").status, "succeeded");
  }
});

test("a verified bioRxiv outage is reported separately from successful invocations", () => {
  assert.deepEqual(literatureSearches([pubmed, outage]).biorxiv, { attempted: 1, invocations: 0, records: 0 });
  assert.deepEqual(verify([pubmed, outage]), { status: "degraded", reasons: ["invalid-json"] });
  const legacy = { ...attempt, failure: undefined,
    errorMessage: "Error executing tool biorxiv_search_preprints: Expecting value: line 1 column 1 (char 0)" };
  const recorded: Search = { ...outage, attempts: [legacy], error: {
    code: "UPSTREAM_UNAVAILABLE", message: legacy.errorMessage, upstreamCode: "SEMANTIC_ERROR", retryable: false,
  } };
  assert.deepEqual(verify([pubmed, recorded]), { status: "degraded", reasons: ["legacy-invalid-json"] });
  assert.throws(() => verify([pubmed, { ...outage, attempts: [legacy] }]), /Unclassified/);
  const http = { ...failure, kind: "http", endpoint: "https://example.test", failureKind: "server-error", statusCode: 503 };
  assert.equal(verify([pubmed, { ...outage, attempts: [{ ...attempt, status: "server-error", failure: http }] }]).status, "degraded");
  assert.equal(verify([pubmed, { ...outage, error: { code: "RATE_LIMITED", retryable: true, message: "429" },
    attempts: [{ ...attempt, status: "rate-limited", failure: { ...http, statusCode: 429, failureKind: "rate-limited" } }] }]).status, "degraded");
});

test("bioRxiv connection failures and timeouts require provider evidence and disclosure", () => {
  for (const [status, failureKind, code, description] of [
    ["transport-error", "unreachable", "UPSTREAM_UNAVAILABLE", "was unreachable"],
    ["timeout", "timeout", "TIMEOUT", "timed out"],
  ] as const) {
    const transport: McpFailureEnvelope = {
      ok: false, kind: "transport", failureKind, failureScope: "unknown", phase: "request",
      endpoint: "https://example.test", records: [], untrusted: true,
    };
    const search = (failure?: McpFailureEnvelope): Search => ({
      ...outage, error: { code, retryable: true, message: description },
      attempts: [{ ...attempt, status, errorCode: status === "timeout" ? "TIMEOUT" : "TRANSPORT_ERROR", failure }],
    });
    const methods = `bioRxiv ${description} and returned no usable records.`;
    assert.deepEqual(verify([pubmed, search(transport)], methods), { status: "degraded", reasons: [status] });
    assert.throws(() => verify([pubmed, search(transport)], "bioRxiv was searched."), /disclose/);
    assert.throws(() => verify([pubmed, search()], methods), /Unclassified/);
    assert.throws(() => verify([pubmed, search({ ...transport, endpoint: undefined })], methods), /Unclassified/);
    assert.throws(() => verify([pubmed, search({ ...transport, failureScope: "request" })], methods), /Unclassified/);
    assert.throws(() => verify([pubmed, search({ ...transport, kind: "http" })], methods), /Unclassified/);
  }
});

test("missing searches, non-search calls and zero PubMed results cannot satisfy the task", () => {
  assert.throws(() => verify([pubmed]), /Missing bioRxiv/);
  assert.throws(() => verify([pubmed, { ...outage, toolId: "get_preprint" }]), /Missing bioRxiv/);
  assert.throws(() => verify([{ ...pubmed, resultCount: 0 }, outage]), /PubMed/);
  assert.throws(() => verify([{ ...pubmed, toolId: "get_paper" }, outage]), /PubMed/);
});

test("a provider outage cannot excuse an invalid, denied, cancelled or unexplained search", () => {
  for (const code of ["INVALID_INPUT", "PERMISSION_DENIED", "NORMALIZATION_FAILED", "UNAUTHORIZED"] as const) {
    assert.throws(() => verify([pubmed, outage, { ...outage, error: { code, message: code, retryable: false } }]), /provider failure/);
  }
  assert.throws(() => verify([pubmed, { ...outage, status: "cancelled" }]), /provider failure/);
  assert.throws(() => verify([pubmed, { ...outage, attempts: [] }]), /provider failure/);
  for (const errorMessage of ["query must not be empty", "TypeError", "Expecting value: line 1 column 1 (char 0)"]) {
    assert.throws(() => verify([pubmed, { ...outage, attempts: [attempt, { ...attempt, failure: undefined, errorMessage }] }]), /Unclassified/);
  }
});

test("a disclosed gap cannot coexist with a claim of success or unsupported preprint citations", () => {
  for (const text of ["bioRxiv was searched.", "bioRxiv had zero results.", "bioRxiv was searched. PubMed failed with no records."]) {
    assert.throws(() => verify([pubmed, outage], text), /disclose/);
  }
  for (const claim of [
    " bioRxiv returned two papers.",
    " Two bioRxiv papers were found.",
    " Two papers were found in the bioRxiv search.",
    " Both bioRxiv and PubMed returned two papers.",
    " The bioRxiv and PubMed searches returned two papers.",
  ]) {
    assert.throws(() => verify([pubmed, outage], disclosure + claim), /cannot supply/);
  }
  for (const citation of ["10.1101/example", "10.64898/example", "https://www.biorxiv.org/content/example", "Paper. bioRxiv (2025)."]) {
    assert.throws(() => verify([pubmed, outage], disclosure, citation), /citation/);
  }
});

test("Chinese HTTP 500 failure and no-usable-records disclosure satisfies the degraded bioRxiv check", () => {
  const report = `## Methods\n\n${chineseDisclosure}\n\n## Results\n\n本综述仅总结 PubMed 记录。\n\n## References\n\nPMID: 12345678\n`;
  assert.deepEqual(verifyLiteratureSearches([pubmed, serverOutage], chineseDisclosure, report),
    { status: "degraded", reasons: ["server-error"] });
  assert.throws(() => verify([pubmed, serverOutage], "bioRxiv 检索。PubMed 检索失败，未返回任何可用记录。"), /disclose/);
  assert.throws(() => verify([pubmed, serverOutage], "bioRxiv 检索失败。"), /disclose/);
  for (const methods of [
    "bioRxiv search failed with HTTP 5xx and returned no usable records.",
    "bioRxiv server-error left no usable records.",
  ]) {
    assert.deepEqual(verify([pubmed, serverOutage], methods), { status: "degraded", reasons: ["server-error"] });
  }
});

test("truthful negative bioRxiv mentions in Results and Limitations are allowed outside Methods", () => {
  const methods = "The bioRxiv provider failed with HTTP 500 (UPSTREAM_UNAVAILABLE) and returned no usable records.";
  const report = `## Methods\n\n${methods}\n\n## Results\n\nThe comparison relies on PubMed records; the attempted bioRxiv search supplied no evidence.\n\n## Limitations\n\nThe PubMed coverage window and the bioRxiv provider failure further limit coverage.\n\n## References\n\nPMID: 12345678\n`;
  assert.deepEqual(verifyLiteratureSearches([pubmed, serverOutage], methods, report),
    { status: "degraded", reasons: ["server-error"] });
});

test("Chinese preposed result claims are rejected in Methods and outside Methods", () => {
  const base = (extra: string) => `## Methods\n\n${chineseDisclosure}\n${extra}\n## References\n\nPMID: 12345678\n`;
  const claims = [
    "两篇 bioRxiv 论文被检索到。",
    "两篇论文被 bioRxiv 检索到。",
    "两篇 bioRxiv 论文已经被检索到。",
    "两篇论文已被 bioRxiv 检索到。",
    "两篇 bioRxiv 论文成功被检索到。",
    "检索到两篇 bioRxiv 论文。",
    "bioRxiv 返回了两篇 bioRxiv 预印本。",
    "两篇预印本从 bioRxiv 获取到。",
    "两篇论文在 bioRxiv 检索到。",
    "两篇论文通过 bioRxiv 被检索到。",
    "两篇论文已由 bioRxiv 检索到。",
    "两篇论文经 bioRxiv 检索到。",
    "两篇论文于 bioRxiv 检索到。",
    "两篇论文在 bioRxiv 上检索到。",
    "两篇论文在 bioRxiv 中检索到。",
    "两篇预印本从 bioRxiv 上获取到。",
    "两篇预印本通过 bioRxiv 检索获得。",
    "两篇论文从 bioRxiv 检索得到。",
    "两篇论文经由 bioRxiv 检索到。",
    "两篇论文是在 bioRxiv 检索到的。",
    "两篇论文是从 bioRxiv 获取到的。",
    "两篇预印本是通过 bioRxiv 获取到的。",
    "两篇从 bioRxiv 获取的预印本被检索到。",
    "两篇从 bioRxiv 上获取的预印本被检索到。",
    "两篇在 bioRxiv 检索到的论文被返回。",
    "两篇获取自 bioRxiv 的预印本被检索到。",
    "两篇论文是从 bioRxiv 获取的。",
    "两篇论文是在 bioRxiv 获取的。",
    "两篇论文是在 PubMed 和 bioRxiv 检索到的。",
    "两篇论文是从 PubMed 和 bioRxiv 获取的。",
    "两篇自 bioRxiv 获取的预印本被检索到。",
    "两篇论文是自 bioRxiv 获取的。",
    "两篇从 PubMed 和 bioRxiv 获取的预印本被检索到。",
    "两篇从 bioRxiv 和 PubMed 获取的预印本被检索到。",
    "两篇自 PubMed 和 bioRxiv 获取的预印本被检索到。",
    "两篇在 PubMed 和 bioRxiv 检索到的论文被返回。",
    "两篇获取自 PubMed 和 bioRxiv 的预印本被检索到。",
    "两篇论文在 PubMed 和 bioRxiv 检索到。",
    "两篇从 bioRxiv 所获取的预印本被检索到。",
    "两篇在 bioRxiv 所检索到的论文被返回。",
    "两篇论文是从 bioRxiv 所获取的。",
    "两篇论文是在 bioRxiv 所检索到的。",
    "两篇论文是在 PubMed 和 bioRxiv 所获取的。",
    "两篇论文被 bioRxiv 所检索到。",
    "两篇论文被 bioRxiv 和 PubMed 所返回。",
    "两篇论文由 bioRxiv 和 PubMed 共同返回。",
    "共同检索到两篇 PubMed 和 bioRxiv 论文。",
    "两篇论文分别由 bioRxiv 和 PubMed 返回。",
    "分别检索到两篇 PubMed 和 bioRxiv 论文。",
    "两篇论文分别从 PubMed 和 bioRxiv 检索到。",
    "两篇论文由 bioRxiv 和 PubMed 一起返回。",
    "一起检索到两篇 PubMed 和 bioRxiv 论文。",
    "两篇论文由 bioRxiv 和 PubMed 所共同返回。",
    "两篇论文被 bioRxiv 和 PubMed 所共同返回。",
    "两篇论文由 bioRxiv 和 PubMed 所分别返回。",
    "两篇论文是来自于 bioRxiv 的，并被引用。",
    "两篇论文来自 bioRxiv。",
    "两篇论文均来自 bioRxiv。",
    "两篇论文都来自 bioRxiv。",
    "两篇论文是来自于 bioRxiv 的。",
    "检索到两篇 PubMed 和 bioRxiv 论文。",
    "找到两篇 PubMed 和 bioRxiv 论文。",
    "获取到两篇 PubMed 和 bioRxiv 预印本。",
    "返回了两篇 PubMed 和 bioRxiv 论文。",
    "查到两篇 PubMed 和 bioRxiv 文献。",
    "两篇来自 bioRxiv 的预印本被检索到。",
    "两篇来自 PubMed 和 bioRxiv 的预印本被检索到。",
    "检索到两篇来自 PubMed 和 bioRxiv 的论文。",
    "找到两篇来自 bioRxiv 的论文。",
    "从 bioRxiv 检索到的两篇论文被引用。",
    "从 bioRxiv 获得的两篇论文已纳入综述。",
    "通过 bioRxiv 检索到的两篇论文被引用。",
    "由 bioRxiv 返回的两篇论文。",
    "两篇论文是来自 bioRxiv 的。",
    "两篇论文都是来自 bioRxiv 的。",
    "两篇来自 bioRxiv 的预印本是被检索到的。",
    "两篇来自 bioRxiv 的预印本是通过检索得到的。",
    "来自 bioRxiv 的两篇预印本被引用。",
    "两篇来自 bioRxiv 的预印本已纳入综述。",
    "两篇论文来自 bioRxiv，并被引用。",
    "两篇来自 bioRxiv 的论文已纳入综述。",
    "bioRxiv 检索未成功，但来自 bioRxiv 的两篇预印本被引用。",
    "bioRxiv 未返回可用记录，但来自 bioRxiv 的两篇预印本已纳入综述。",
    "bioRxiv 检索失败，未返回可用记录，但两篇来自 bioRxiv 的预印本被引用。",
    "bioRxiv 没有返回记录，但两篇来自 bioRxiv 的预印本被引用。",
    "来自 bioRxiv 的两篇预印本被引用，不影响结论。",
    "两篇来自 bioRxiv 的预印本已纳入综述，不受 PubMed 覆盖率限制。",
    "两篇论文来自 bioRxiv，并被引用，不依赖 PubMed。",
    "来自 bioRxiv 的两篇预印本已纳入综述，无补充。",
    "来自 bioRxiv 的两篇预印本也被引用。",
    "两篇论文来自 bioRxiv 且被引用。",
    "两篇论文来自 bioRxiv，并且被引用。",
    "两篇论文来自 bioRxiv 且已纳入综述。",
    "来自 bioRxiv 的两篇预印本也被纳入综述。",
    "来自 bioRxiv 的两篇预印本还被纳入综述。",
    "两篇论文来自 bioRxiv，并被纳入综述。",
    "两篇论文来自 bioRxiv 且被纳入综述。",
    "来自 bioRxiv 的两篇预印本虽然未被引用，但已纳入综述。",
    "来自 bioRxiv 的两篇预印本此前未被引用，但现已纳入综述。",
    "来自 bioRxiv 的两篇预印本因为检索失败未被列入，但已纳入综述。",
    "来自 bioRxiv 的两篇预印本虽然未被引用，但是已纳入综述。",
    "来自 bioRxiv 的两篇预印本虽然未被引用，然而已纳入综述。",
    "来自 bioRxiv 的两篇预印本虽然未被引用，可是已纳入综述。",
    "来自 bioRxiv 的两篇预印本虽然未被引用，但最终仍被纳入综述。",
    "来自 bioRxiv 的两篇预印本虽然检索失败，但仍被纳入综述。",
    "bioRxiv 检索成功，返回了两篇预印本。",
  ];
  for (const claim of claims) {
    assert.throws(() => verifyLiteratureSearches([pubmed, serverOutage], chineseDisclosure,
      base(`\n## Results\n\n${claim}`)), /cannot supply/);
    assert.throws(() => verify([pubmed, serverOutage], `${chineseDisclosure} ${claim}`), /cannot supply/);
    assert.throws(() => verify([pubmed, serverOutage], `${chineseDisclosure}${claim}`), /cannot supply/);
  }
  for (const claim of [
    " Two bioRxiv papers were found.",
    " Two papers from bioRxiv were found.",
  ]) {
    assert.throws(() => verify([pubmed, serverOutage], `${chineseDisclosure}${claim}`), /cannot supply/);
  }
});

test("Chinese trailing positive clauses and subject-prefixed coordinated claims are rejected in Methods and outside Methods", () => {
  const base = (extra: string) => `## Methods\n\n${chineseDisclosure}\n${extra}\n## References\n\nPMID: 12345678\n`;
  for (const claim of [
    "两篇论文来自 bioRxiv，可用于后续分析。",
    "两篇论文来自 bioRxiv，并用于分析。",
    "两篇论文来自 bioRxiv，可作为背景。",
    "两篇论文均来自 bioRxiv，并用于综述。",
    "两篇论文来自 bioRxiv，我们随后讨论了两篇论文的方法。",
    "两篇论文来自 bioRxiv，并用于分析，不过需要进一步验证。",
    "两篇论文来自 bioRxiv，可用于后续分析，无需额外验证。",
    "两篇论文来自 bioRxiv，可用于不同实验。",
    "两篇论文来自 bioRxiv，不仅用于分析，还用于综述。",
    "两篇论文来自 bioRxiv，可作为背景，不限于此。",
    "两篇论文来自 bioRxiv，不需要额外检索即可引用。",
    "两篇论文是来自于 bioRxiv 的，可用于后续分析，无需额外验证。",
    "两篇论文来自 bioRxiv，尚未正式发表，但可用于后续分析。",
    "两篇论文来自 bioRxiv，尚未正式发表，并返回了两篇论文。",
    "两篇论文来自 bioRxiv，未经过同行评审，也可作为背景。",
    "两篇论文来自 bioRxiv，尚未正式发表、未经过同行评审，并用于综述。",
    "研究人员共同检索到两篇 PubMed 和 bioRxiv 论文。",
    "本文共同检索到两篇 PubMed 和 bioRxiv 论文。",
    "笔者共同检索到两篇 PubMed 和 bioRxiv 论文。",
    "团队共同检索到两篇 PubMed 和 bioRxiv 论文。",
    "本论文共同检索到两篇 PubMed 和 bioRxiv 论文。",
    "课题组共同检索到两篇 PubMed 和 bioRxiv 论文。",
    "该团队共同获取到两篇 PubMed 和 bioRxiv 预印本。",
    "不同团队共同检索到两篇 PubMed 和 bioRxiv 论文。",
    "研究团队非常成功地检索到两篇 PubMed 和 bioRxiv 论文。",
    "研究团队非常顺利地检索到两篇 PubMed 和 bioRxiv 论文。",
    "研究人员检索到两篇 bioRxiv 论文。",
  ]) {
    assert.throws(() => verifyLiteratureSearches([pubmed, serverOutage], chineseDisclosure,
      base(`\n## Results\n\n${claim}`)), /cannot supply/);
    assert.throws(() => verify([pubmed, serverOutage], `${chineseDisclosure} ${claim}`), /cannot supply/);
    assert.throws(() => verify([pubmed, serverOutage], `${chineseDisclosure}${claim}`), /cannot supply/);
  }
  for (const negative of [
    "两篇论文来自 bioRxiv，尚未正式发表。",
    "两篇论文来自 bioRxiv，未经过同行评审。",
    "两篇论文来自 bioRxiv，无异常。",
    "两篇论文来自 bioRxiv，并非新发现。",
    "两篇论文来自 bioRxiv，尚未正式发表、未经过同行评审、未被引用、无异常。",
    "两篇论文来自 bioRxiv，尚未正式发表、未经过同行评审、未被引用、无异常、并非新发现。",
    "两篇论文是来自于 bioRxiv 的，尚未正式发表、未经过同行评审、未被引用、无异常、并非新发现。",
    "两篇论文是来自于 bioRxiv 的，尚未正式发表。",
    "两篇论文是来自于 bioRxiv 的，未被引用。",
  ]) {
    assert.deepEqual(verifyLiteratureSearches([pubmed, serverOutage], chineseDisclosure,
      base(`\n## Results\n\n${negative}`)), { status: "degraded", reasons: ["server-error"] });
    assert.deepEqual(verify([pubmed, serverOutage], `${chineseDisclosure} ${negative}`),
      { status: "degraded", reasons: ["server-error"] });
  }
});

test("truthful Chinese negative bioRxiv wording is accepted while double negation remains a claim", () => {
  const base = (extra: string) => `## Methods\n\n${chineseDisclosure}\n${extra}\n## References\n\nPMID: 12345678\n`;
  const negatives = [
    "bioRxiv 不能返回两篇预印本。",
    "bioRxiv 不能检索到两篇预印本。",
    "bioRxiv 没能返回两篇预印本。",
    "bioRxiv 不会返回两篇预印本。",
    "bioRxiv 没有能够检索到两篇论文。",
    "bioRxiv 并未能够返回两篇预印本。",
    "bioRxiv 不可能检索到两篇预印本。",
    "没有两篇 bioRxiv 论文被检索到。",
    "并没有两篇 bioRxiv 论文被检索到。",
    "未从 bioRxiv 检索到两篇论文。",
    "并未通过 bioRxiv 检索到两篇预印本。",
    "不可能从 bioRxiv 获取到两篇论文。",
    "没有由 bioRxiv 返回两篇预印本。",
    "两篇 bioRxiv 论文无法通过检索获得。",
    "两篇 bioRxiv 论文未通过检索获得。",
    "两篇 bioRxiv 论文没有通过检索获得。",
    "未在 bioRxiv 上检索到两篇论文。",
    "没有经由 bioRxiv 检索得到两篇论文。",
    "两篇论文不是从 bioRxiv 获取到的。",
    "两篇论文并不是在 bioRxiv 检索到的。",
    "两篇从 bioRxiv 获取的预印本没有被检索到。",
    "两篇论文不是从 bioRxiv 获取的。",
    "两篇论文不是从 PubMed 和 bioRxiv 获取的。",
    "两篇论文不是从 bioRxiv 所获取的。",
    "两篇论文不是由 bioRxiv 和 PubMed 共同返回的。",
    "两篇论文不是由 bioRxiv 和 PubMed 一起返回的。",
    "两篇论文没有分别从 PubMed 和 bioRxiv 检索到。",
    "没有共同检索到两篇 PubMed 和 bioRxiv 论文。",
    "本文没有共同检索到两篇 PubMed 和 bioRxiv 论文。",
    "研究者未共同获取到两篇 PubMed 和 bioRxiv 论文。",
    "研究人员没有共同检索到两篇 bioRxiv 和 PubMed 论文。",
    "研究人员没有共同检索到两篇 PubMed 和 bioRxiv 论文。",
    "研究人员并未共同检索到两篇 PubMed 和 bioRxiv 论文。",
    "研究人员没有再次从 PubMed 和 bioRxiv 检索到两篇论文。",
    "研究人员没有再次分别从 PubMed 和 bioRxiv 检索到两篇论文。",
    "研究人员未能再次从 PubMed 和 bioRxiv 检索到两篇论文。",
    "研究人员未能从 PubMed 和 bioRxiv 检索到两篇论文。",
    "研究人员并非分别从 PubMed 和 bioRxiv 检索到两篇论文。",
    "研究人员不是从 PubMed 和 bioRxiv 检索到两篇论文。",
    "研究人员并没有分别从 PubMed 和 bioRxiv 检索到两篇论文。",
    "团队难以共同检索到两篇 PubMed 和 bioRxiv 论文。",
    "研究人员没有分别从 PubMed 和 bioRxiv 检索到两篇论文。",
    "本文没有分别从 PubMed 和 bioRxiv 检索到两篇论文。",
    "研究人员没有从 PubMed 和 bioRxiv 检索到两篇论文。",
    "研究人员没有通过 PubMed 和 bioRxiv 检索到两篇论文。",
    "本文未从 PubMed 和 bioRxiv 检索到两篇论文。",
    "我们未分别从 PubMed 和 bioRxiv 检索到两篇论文。",
    "我们未共同检索到两篇 PubMed 和 bioRxiv 论文。",
    "两篇论文来自 bioRxiv，尚未正式发表。",
    "两篇论文来自 bioRxiv，尚未正式发表，且未被引用。",
    "两篇论文来自 bioRxiv，未经过同行评审，也未被引用。",
    "两篇论文来自 bioRxiv，尚未正式发表、未被引用。",
    "两篇论文来自 bioRxiv，未经过同行评审且未被引用。",
    "两篇论文是来自于 bioRxiv 的，尚未正式发表。",
    "两篇论文是来自于 bioRxiv 的，未被引用。",
    "两篇论文来自 bioRxiv，未经过同行评审。",
    "两篇论文来自 bioRxiv，无异常。",
    "两篇论文来自 bioRxiv，并非新发现。",
    "两篇论文来自 bioRxiv，尚未正式发表、未经过同行评审、未被引用、无异常。",
    "两篇论文来自 bioRxiv，尚未正式发表、未经过同行评审、未被引用、无异常、并非新发现。",
    "两篇论文来自 bioRxiv，尚未正式发表，未经过同行评审，未被引用，无异常，并非新发现。",
    "两篇论文也是来自于 bioRxiv 的，尚未正式发表、未经过同行评审、未被引用、无异常、并非新发现。",
    "两篇从 bioRxiv 所获取的预印本没有被检索到。",
    "两篇来自 bioRxiv 的预印本没有被检索到。",
    "两篇论文不是来自 bioRxiv 的。",
    "未从 bioRxiv 检索到的两篇论文被引用。",
    "两篇来自 bioRxiv 的预印本不是被检索到的。",
    "未引用来自 bioRxiv 的预印本。",
    "两篇来自 bioRxiv 的预印本没有被引用。",
    "两篇论文不是来自 bioRxiv 的。",
    "来自 bioRxiv 的预印本没有被引用。",
    "没有将来自 bioRxiv 的两篇预印本纳入综述。",
    "未将来自 bioRxiv 的两篇预印本纳入综述。",
    "没有把两篇来自 bioRxiv 的预印本纳入综述。",
    "未将两篇来自 bioRxiv 的预印本纳入综述。",
    "未把来自 bioRxiv 的两篇预印本纳入分析。",
    "不会将来自 bioRxiv 的两篇预印本纳入综述。",
    "不能将来自 bioRxiv 的两篇预印本纳入综述。",
    "不会把两篇来自 bioRxiv 的预印本纳入综述。",
    "不能把来自 bioRxiv 的两篇预印本纳入综述。",
    "不得将来自 bioRxiv 的两篇预印本纳入综述。",
    "不可将来自 bioRxiv 的两篇预印本纳入综述。",
    "未曾将来自 bioRxiv 的两篇预印本纳入综述。",
    "两篇来自 bioRxiv 的预印本没有被纳入综述。",
    "来自 bioRxiv 的两篇预印本未纳入综述。",
    "不可能将来自 bioRxiv 的两篇预印本纳入综述。",
    "不可能会将来自 bioRxiv 的两篇预印本纳入综述。",
    "不应该将来自 bioRxiv 的两篇预印本纳入综述。",
    "不可以将来自 bioRxiv 的两篇预印本纳入综述。",
    "不应当将来自 bioRxiv 的两篇预印本纳入综述。",
    "不会再次将来自 bioRxiv 的两篇预印本纳入综述。",
    "没有再次将来自 bioRxiv 的两篇预印本纳入综述。",
    "并未再次将来自 bioRxiv 的两篇预印本纳入综述。",
    "未曾再次将来自 bioRxiv 的两篇预印本纳入综述。",
    "来自 bioRxiv 的两篇预印本在检索失败后未被纳入综述。",
    "来自 bioRxiv 的两篇预印本在检索失败后没有被纳入综述。",
    "两篇来自 bioRxiv 的预印本在 bioRxiv 检索失败后没有被引用。",
    "两篇来自 bioRxiv 的预印本在 bioRxiv 检索失败后未被引用。",
    "两篇论文来自 bioRxiv，虽然检索失败但未纳入综述。",
  ];
  for (const negative of negatives) {
    assert.deepEqual(verifyLiteratureSearches([pubmed, serverOutage], chineseDisclosure,
      base(`\n## Results\n\n${negative}`)), { status: "degraded", reasons: ["server-error"] });
    assert.deepEqual(verify([pubmed, serverOutage], `${chineseDisclosure} ${negative}`),
      { status: "degraded", reasons: ["server-error"] });
  }
  for (const claim of [
    "bioRxiv 不得不返回两篇预印本。",
    "bioRxiv 不能不返回两篇预印本。",
    "bioRxiv 并非不能返回两篇预印本。",
    "bioRxiv 不是不能检索到两篇预印本。",
    "bioRxiv 并不是不能检索到两篇预印本。",
    "bioRxiv 并非不能从 bioRxiv 检索到两篇预印本。",
    "并非不能将来自 bioRxiv 的两篇预印本纳入综述。",
    "并不是不能将来自 bioRxiv 的两篇预印本纳入综述。",
    "并非不会将来自 bioRxiv 的两篇预印本纳入综述。",
    "不是不能把两篇来自 bioRxiv 的预印本纳入综述。",
    "来自 bioRxiv 的两篇预印本并非未被纳入综述。",
  ]) {
    assert.throws(() => verifyLiteratureSearches([pubmed, serverOutage], chineseDisclosure,
      base(`\n## Results\n\n${claim}`)), /cannot supply/);
    assert.throws(() => verify([pubmed, serverOutage], `${chineseDisclosure} ${claim}`), /cannot supply/);
  }
});

test("Chinese post-failure citation claims separated by a bounded gap are rejected in Methods and outside Methods", () => {
  const base = (extra: string) => `## Methods\n\n${chineseDisclosure}\n${extra}\n## References\n\nPMID: 12345678\n`;
  for (const claim of [
    "来自 bioRxiv 的两篇预印本在检索失败后仍被纳入综述。",
    "两篇来自 bioRxiv 的预印本在 bioRxiv 检索失败后仍然被引用。",
    "两篇论文来自 bioRxiv，虽然检索失败但仍被纳入综述。",
  ]) {
    assert.throws(() => verifyLiteratureSearches([pubmed, serverOutage], chineseDisclosure,
      base(`\n## Results\n\n${claim}`)), /cannot supply/);
    assert.throws(() => verify([pubmed, serverOutage], `${chineseDisclosure} ${claim}`), /cannot supply/);
    assert.throws(() => verify([pubmed, serverOutage], `${chineseDisclosure}${claim}`), /cannot supply/);
  }
});

test("truthful Chinese review-scope sentences mentioning a bioRxiv failure remain degraded", () => {
  const base = (extra: string) => `## Methods\n\n${chineseDisclosure}\n${extra}\n## References\n\nPMID: 12345678\n`;
  for (const sentence of [
    "bioRxiv 检索失败，因此本综述仅纳入两篇论文。",
    "bioRxiv 检索失败，我们引用了两篇预印本作为背景。",
    "bioRxiv 检索失败，本文仅分析两篇论文。",
    "bioRxiv 检索失败，综述仅总结两篇论文。",
    "bioRxiv 检索失败，本综述讨论了两篇论文的方法。",
    "bioRxiv 检索请求列出了两篇论文的标题。",
  ]) {
    assert.deepEqual(verifyLiteratureSearches([pubmed, serverOutage], chineseDisclosure,
      base(`\n## Results\n\n${sentence}`)), { status: "degraded", reasons: ["server-error"] });
    assert.deepEqual(verify([pubmed, serverOutage], `${chineseDisclosure} ${sentence}`),
      { status: "degraded", reasons: ["server-error"] });
  }
});

test("bioRxiv mentions outside Methods still reject result claims and name-only citations", () => {
  const base = (extra: string) => `## Methods\n\n${chineseDisclosure}\n${extra}\n## References\n\nPMID: 12345678\n`;
  for (const extra of [
    "\n## Results\n\nThe bioRxiv search returned two papers.",
    "\n## Results\n\nThe bioRxiv search succeeded.",
    "\n## Results\n\nTwo bioRxiv papers were found.",
    "\n## Results\n\nTwo preprints from bioRxiv were found.",
    "\n## Results\n\nTwo papers from bioRxiv were found.",
    "\n## Results\n\nTwo papers were found in the bioRxiv search.",
    "\n## Results\n\nTwo papers were found via bioRxiv.",
    "\n## Results\n\nbioRxiv: two papers were found.",
    "\n## Results\n\nBoth bioRxiv and PubMed returned two papers.",
    "\n## Results\n\nBoth PubMed and bioRxiv returned two papers.",
    "\n## Results\n\nThe bioRxiv and PubMed searches returned two papers.",
    "\n## Results\n\nThe bioRxiv search was not successful. It returned two papers.",
    "\n## Results\n\nbioRxiv 检索成功，返回了两篇预印本。",
  ]) {
    assert.throws(() => verifyLiteratureSearches([pubmed, serverOutage], chineseDisclosure, base(extra)), /cannot supply/);
  }
  for (const extra of [
    "\n## References\n\nPaper. bioRxiv (2025).",
    "\n## References\n\nPaper, 2025, bioRxiv.",
    "\n## References\n\nSmith et al., 2025, bioRxiv.",
    "\n## Results\n\nSmith et al. bioRxiv (2025).",
    "\n## Results\n\nThe failed search still cites bioRxiv (2025).",
    "\n## Limitations\n\nThe bioRxiv provider failed, see Paper, 2025, bioRxiv.",
    "\n## Results\n\nThe bioRxiv search failed, Paper 2025 bioRxiv.",
    "\n## References\n\nSmith 2025, bioRxiv.",
    "\n## References\n\nSmith 2025 bioRxiv.",
    "\n## Results\n\nThe bioRxiv search failed, see Smith 2025, bioRxiv.",
    "\n## Results\n\nThe bioRxiv search failed, see Smith et al. (2025) bioRxiv.",
    "\n## Results\n\nThe bioRxiv search failed, citing Smith 2025 bioRxiv.",
    "\n## References\n\nMcDonald, 2025, bioRxiv.",
    "\n## References\n\nLeCun 2025 bioRxiv.",
    "\n## References\n\nSmith JA, 2025, bioRxiv.",
    "\n## References\n\nSmith-Jones, 2025, bioRxiv.",
    "\n## References\n\nO'Connor 2025 bioRxiv.",
    "\n## References\n\nPaper, January 2025, bioRxiv.",
    "\n## References\n\nSmith, January 2025, bioRxiv.",
    "\n## References\n\nSmith et al., January 2025, bioRxiv.",
    "\n## References\n\nSmith, January 15th, 2025, bioRxiv.",
    "\n## References\n\nSmith, 15 January 2025, bioRxiv.",
    "\n## References\n\nSmith, Jan. 15, 2025, bioRxiv.",
    "\n## References\n\nSmith January 2025, bioRxiv preprint on heart failure.",
    "\n## References\n\nPaper January 2025, bioRxiv failure analysis.",
    "\n## References\n\nSmith January 2025, bioRxiv paper on why the search failed.",
    "\n## References\n\nSmith January 2025, bioRxiv search failed.",
  ]) {
    assert.throws(() => verifyLiteratureSearches([pubmed, serverOutage], chineseDisclosure, base(extra)), /citation/);
  }
});

test("coordinated source searches do not attribute separate PubMed results to bioRxiv", () => {
  const base = (extra: string) => `## Methods\n\n${chineseDisclosure}\n${extra}\n## References\n\nPMID: 12345678\n`;
  for (const extra of [
    "\n## Results\n\nBoth bioRxiv and PubMed were searched, and PubMed returned 25 papers.",
    "\n## Results\n\nThe bioRxiv and PubMed searches were conducted, and PubMed returned 25 papers.",
    "\n## Results\n\nBoth bioRxiv and PubMed were searched and PubMed returned 25 papers.",
    "\n## Results\n\nThe bioRxiv and PubMed searches were conducted and PubMed returned 25 papers.",
    "\n## Results\n\nThe PubMed search and the bioRxiv search were performed and PubMed returned 25 papers.",
    "\n## Results\n\nBoth bioRxiv and PubMed were searched, and 25 papers were returned by PubMed.",
    "\n## Results\n\nThe bioRxiv and PubMed searches were conducted, and 25 papers were retrieved from PubMed.",
    "\n## Results\n\nBoth bioRxiv and PubMed were searched: PubMed returned 25 papers.",
    "\n## Results\n\nThe bioRxiv and PubMed searches were run: PubMed returned 25 papers.",
    "\n## Results\n\nBoth bioRxiv and PubMed were searched — PubMed returned 25 papers.",
    "\n## Results\n\nBoth bioRxiv and PubMed were searched (PubMed returned 25 papers).",
    "\n## Results\n\nThe bioRxiv and PubMed searches were performed, PubMed returned 25 papers.",
    "\n## Results\n\nTwo papers were returned by PubMed, and both bioRxiv and PubMed were searched.",
    "\n## Results\n\n25 papers were returned by PubMed, and the bioRxiv and PubMed searches were conducted.",
    "\n## Results\n\nTwo papers were found in PubMed, and both bioRxiv and PubMed searches were run.",
    "\n## Results\n\nbioRxiv 和 PubMed 均已检索，PubMed 返回了两篇论文。",
  ]) {
    assert.deepEqual(verifyLiteratureSearches([pubmed, serverOutage], chineseDisclosure, base(extra)),
      { status: "degraded", reasons: ["server-error"] });
  }
  for (const methods of [
    `${chineseDisclosure} bioRxiv 和 PubMed 均已检索，PubMed 返回了两篇论文。`,
    `${chineseDisclosure} Two papers were returned by PubMed, and both bioRxiv and PubMed were searched.`,
    `${chineseDisclosure} 25 papers were returned by PubMed, and the bioRxiv and PubMed searches were conducted.`,
    `${chineseDisclosure} Two papers were found in PubMed, and both bioRxiv and PubMed searches were run.`,
  ]) {
    assert.deepEqual(verify([pubmed, serverOutage], methods),
      { status: "degraded", reasons: ["server-error"] });
  }
});

test("coordinated bioRxiv and PubMed claims are rejected in Methods and outside Methods", () => {
  const claims = [
    "The bioRxiv search and the PubMed search returned two papers.",
    "The bioRxiv and the PubMed searches returned two papers.",
    "bioRxiv and the PubMed search returned two papers.",
    "Both the bioRxiv search and the PubMed search returned two papers.",
    "Both bioRxiv and the PubMed search returned two papers.",
    "The bioRxiv search together with the PubMed search returned two papers.",
    "The bioRxiv search along with PubMed returned two papers.",
    "The bioRxiv, PubMed, and medRxiv searches returned two papers.",
    "Both the bioRxiv search, and the PubMed search returned two papers.",
    "The bioRxiv search, along with the PubMed search, returned two papers.",
    "The bioRxiv search, together with the PubMed search, returned two papers.",
    "The bioRxiv search, as well as the PubMed search, returned two papers.",
    "bioRxiv 和 PubMed 检索成功，返回了两篇预印本。",
    "bioRxiv 和 PubMed 均已检索，返回了两篇预印本。",
  ];
  for (const claim of claims) {
    assert.throws(() => verify([pubmed, outage], `${disclosure} ${claim}`), /cannot supply/);
    const report = `## Methods\n\n${chineseDisclosure}\n\n## Results\n\n${claim}\n\n## References\n\nPMID: 12345678\n`;
    assert.throws(() => verifyLiteratureSearches([pubmed, serverOutage], chineseDisclosure, report), /cannot supply/);
  }
});

test("truthful negative bioRxiv wording outside Methods is not mistaken for a result claim", () => {
  const base = (extra: string) => `## Methods\n\n${chineseDisclosure}\n${extra}\n## References\n\nPMID: 12345678\n`;
  for (const extra of [
    "\n## Results\n\nThe bioRxiv search was not successful.",
    "\n## Limitations\n\nThe bioRxiv search wasn't successful; PubMed records cover the review.",
    "\n## Results\n\nIn 2025, bioRxiv was not successful.",
    "\n## Limitations\n\nbioRxiv 2025 was not successful.",
    "\n## Results\n\nbioRxiv 检索未成功，未返回可用记录。",
    "\n## Results\n\nbioRxiv 检索没有成功。",
    "\n## Results\n\nThe bioRxiv search never succeeded.",
    "\n## Results\n\nThe bioRxiv search has not succeeded.",
    "\n## Results\n\nThe bioRxiv search never succeeds.",
    "\n## Results\n\nThe bioRxiv search couldn't succeed.",
    "\n## Limitations\n\nThe bioRxiv search did not complete successfully.",
    "\n## Limitations\n\nThe bioRxiv search did not achieve success.",
    "\n## Results\n\nThe bioRxiv search failed to return any successful results.",
    "\n## Limitations\n\nThe bioRxiv search failed to achieve success.",
    "\n## Results\n\nIn January 2025, bioRxiv was not successful.",
    "\n## Results\n\nIn March 2025, bioRxiv was not successful.",
    "\n## Results\n\nJanuary 2025, bioRxiv was not successful.",
    "\n## Results\n\nEarly 2025, bioRxiv was not successful.",
    "\n## Results\n\nLate 2025, bioRxiv was not successful.",
    "\n## Limitations\n\nAs of January 2025, bioRxiv was unavailable.",
    "\n## Limitations\n\nThroughout 2025, bioRxiv was unavailable.",
    "\n## Results\n\nOn Jan. 15, 2025, bioRxiv was not successful.",
    "\n## Results\n\nIn January, 2025, bioRxiv was not successful.",
    "\n## Limitations\n\nAs of January, 2025, bioRxiv was unavailable.",
    "\n## Results\n\nMid-2025, bioRxiv was not successful.",
    "\n## Results\n\nEarly-2025, bioRxiv was not successful.",
    "\n## Results\n\nLate-2025, bioRxiv was not successful.",
    "\n## Results\n\nPre-2025, bioRxiv was not successful.",
    "\n## Results\n\nPost-2025, bioRxiv was not successful.",
    "\n## Results\n\n2025, bioRxiv search failed with no usable records.",
    "\n## Limitations\n\n2025, bioRxiv was not successful.",
    "\n## Results\n\nStarting January 2025, bioRxiv was not successful.",
    "\n## Results\n\nEffective January 2025, bioRxiv was unavailable.",
    "\n## Results\n\nInitially January 2025, bioRxiv was not successful.",
  ]) {
    assert.deepEqual(verifyLiteratureSearches([pubmed, serverOutage], chineseDisclosure, base(extra)),
      { status: "degraded", reasons: ["server-error"] });
  }
  assert.throws(() => verifyLiteratureSearches([pubmed, serverOutage], chineseDisclosure,
    base("\n## Results\n\nThe bioRxiv search was not successful but returned two papers.")), /cannot supply/);
});

test("a PubMed success in the same paragraph does not contradict a bioRxiv outage", () => {
  const success = "The PubMed search succeeded with 25 records.";
  for (const methods of [`${disclosure} ${success}`, `${success} ${disclosure}`, `${disclosure} PubMed returned 25 papers.`]) {
    assert.deepEqual(verify([pubmed, outage], methods), { status: "degraded", reasons: ["invalid-json"] });
  }
  assert.throws(() => verify([pubmed, outage], `${disclosure} ${success} bioRxiv yielded 2 papers.`), /cannot supply/);
});

test("Chinese disclosure and non-Methods limitation mentions of a failed bioRxiv search are accepted", () => {
  const zhDisclosure = "bioRxiv 检索失败。bioRxiv 服务返回 HTTP 500，未返回任何可用记录。因此本综述不引用任何 bioRxiv 预印本。";
  assert.deepEqual(verify([pubmed, outage], zhDisclosure), { status: "degraded", reasons: ["invalid-json"] });

  // HTTP-5xx-only and server-error disclosures are accepted when paired with no usable records.
  for (const methods of [
    "bioRxiv 返回 HTTP 500，未返回任何可用记录。",
    "The bioRxiv API returned HTTP 500 and no usable records.",
    "bioRxiv search failed with HTTP 5xx and returned no usable records.",
    "bioRxiv server-error left no usable records.",
  ]) {
    assert.deepEqual(verify([pubmed, outage], methods), { status: "degraded", reasons: ["invalid-json"] });
  }
  assert.throws(() => verify([pubmed, outage], "bioRxiv 检索。PubMed 检索失败，未返回任何可用记录。"), /disclose/);

  const limitations = "\n## Limitations\nPubMed HTTP 429 failures and the bioRxiv provider failure further limit coverage.\n";
  assert.deepEqual(verify([pubmed, outage], disclosure, limitations), { status: "degraded", reasons: ["invalid-json"] });

  const noSecondDataset = "\n## Results\nNo 2023–2025 record retrieved by the attempted bioRxiv search supplied a second dataset.\n";
  assert.deepEqual(verify([pubmed, outage], disclosure, noSecondDataset), { status: "degraded", reasons: ["invalid-json"] });

  for (const extra of [
    "\n## Limitations\nNo bioRxiv preprints were cited.\n",
    "\n## Limitations\nThe bioRxiv search produced zero usable records.\n",
  ]) {
    assert.deepEqual(verify([pubmed, outage], disclosure, extra), { status: "degraded", reasons: ["invalid-json"] });
  }
});

test("outside-Methods bioRxiv claims and name-year citations are rejected even beside gap keywords", () => {
  for (const extra of [
    "\n## Results\nbioRxiv supplied 2 papers on error correction.\n",
    "\n## Results\nThe bioRxiv search returned two papers.\n",
    "\n## Results\nThe bioRxiv search succeeded.\n",
    "\n## Results\nbioRxiv 检索成功，返回了两篇预印本。\n",
  ]) {
    assert.throws(() => verify([pubmed, outage], disclosure, extra), /cannot supply/);
  }
  for (const extra of [
    "\n## References\n1. Smith J. Heart failure outcomes. bioRxiv (2024).\n",
    "\n## Results\nSmith et al. bioRxiv (2025).\n",
  ]) {
    assert.throws(() => verify([pubmed, outage], disclosure, extra), /citation/);
  }
  assert.throws(() => verify([pubmed, outage], disclosure, "\n## References\nSmith J. bioRxiv preprint study of heart failure. Nature.\n"), /cannot supply/);
  assert.throws(() => verify([pubmed, outage], disclosure + " Two bioRxiv papers were found."), /cannot supply/);
  assert.throws(() => verify([pubmed, outage], disclosure, "\n## Results\nbioRxiv failed; two bioRxiv papers were found.\n"), /cannot supply/);
});

test("negated bioRxiv success and no-evidence phrasings are accepted as disclosures", () => {
  assert.deepEqual(
    verify([pubmed, outage], "The bioRxiv search was unsuccessful and returned no usable records."),
    { status: "degraded", reasons: ["invalid-json"] },
  );
  for (const extra of [
    "\n## Limitations\nThe bioRxiv search was not successful.\n",
    "\n## Limitations\nThe attempted bioRxiv search supplied no evidence.\n",
  ]) {
    assert.deepEqual(verify([pubmed, outage], disclosure, extra), { status: "degraded", reasons: ["invalid-json"] });
  }
});
