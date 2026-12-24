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
  assert.throws(() => verify([pubmed, outage], disclosure + " bioRxiv returned two papers."), /cannot supply/);
  for (const citation of ["10.1101/example", "10.64898/example", "https://www.biorxiv.org/content/example", "Paper. bioRxiv (2025)."]) {
    assert.throws(() => verify([pubmed, outage], disclosure, citation), /citation/);
  }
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
