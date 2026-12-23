// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
//
// Licensed under the Apache License, Version 2.0 (the "License");
// you may not use this file except in compliance with the License.
// You may obtain a copy of the License at
//
// http://www.apache.org/licenses/LICENSE-2.0
//
// Unless required by applicable law or agreed to in writing, software
// distributed under the License is distributed on an "AS IS" BASIS,
// WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
// See the License for the specific language governing permissions and
// limitations under the License.

import assert from "node:assert/strict";
import { createTest } from "../../../test/support/tagged/compat.mjs";
import { citationSummary } from "../e2e-real/citation-summary.js";

const { test } = createTest(import.meta.url, {
  tags: ["category:ut", "os:linux", "os:macos", "os:windows", "arch:amd64", "arch:arm64"],
});

test("a single paper cited by both PMID and DOI counts as one work", () => {
  const review = [
    "## References",
    "- Edgar et al. (2025). A single pediatric liver study. PMID: 40123456. DOI: 10.1002/HEP.12345.",
    "Elsewhere the review cites the same paper as PMID 40123456.",
  ].join("\n");

  assert.deepEqual(citationSummary(review), { biorxivDois: 0, dois: 1, pmids: 1, total: 1 });
});

test("two papers count as two works even with different identifier kinds", () => {
  const review = [
    "- Paper A. PMID: 40123456. DOI: 10.1002/HEP.12345.",
    "- Paper B. https://pubmed.ncbi.nlm.nih.gov/39876543/ DOI: https://doi.org/10.1101/2024.01.02.123456.",
  ].join("\n");

  assert.deepEqual(citationSummary(review), { biorxivDois: 1, dois: 2, pmids: 2, total: 2 });
});

test("DOIs are compared without case or trailing punctuation", () => {
  const review = "- A paper. PMID: 40123456. DOI: 10.1002/HEP.12345.; DOI: 10.1002/hep.12345";

  assert.deepEqual(citationSummary(review), { biorxivDois: 0, dois: 1, pmids: 1, total: 1 });
});

test("two works on one line are not collapsed into one", () => {
  const review = [
    "## References",
    "- Paper A. PMID: 40123456. DOI: 10.1002/HEP.12345. "
      + "Paper B. PMID: 39876543. DOI: 10.1002/HEP.67890.",
  ].join("\n");

  assert.deepEqual(citationSummary(review), { biorxivDois: 0, dois: 2, pmids: 2, total: 2 });
});

test("a reference whose PMID and DOI wrap onto separate lines counts as one work", () => {
  const review = [
    "## References",
    "- Edgar et al. (2025). A single pediatric liver study.",
    "  PMID: 40123456.",
    "  DOI: 10.1002/hep.12345.",
  ].join("\n");

  assert.deepEqual(citationSummary(review), { biorxivDois: 0, dois: 1, pmids: 1, total: 1 });
});

test("two different works cited on one line of prose remain two works", () => {
  const review = "Earlier work (PMID: 40123456) reported a finding, and a later cohort (PMID: 39876543) contradicted it.";

  assert.deepEqual(citationSummary(review), { biorxivDois: 0, dois: 0, pmids: 2, total: 2 });
});

test("two plain newline-separated references in one paragraph stay two works", () => {
  const review = "Edgar et al. 2025. PMID: 40123456.\nGawrieh et al. 2023. DOI: 10.1002/hep.99999.";

  assert.deepEqual(citationSummary(review), { biorxivDois: 0, dois: 1, pmids: 1, total: 2 });
});

test("a prose line naming one work by PMID and another by DOI keeps two works", () => {
  const review = "Edgar et al. (2025) reported PMID: 40123456, while Gawrieh et al. (2023) reported DOI: 10.1002/hep.99999.";

  assert.deepEqual(citationSummary(review), { biorxivDois: 0, dois: 1, pmids: 1, total: 2 });
});

test("a wrapped reference with identifier-leading continuation lines counts once", () => {
  const review = "Edgar et al. (2025). A single pediatric liver study.\nPMID: 40123456.\nDOI: 10.1002/hep.12345.";

  assert.deepEqual(citationSummary(review), { biorxivDois: 0, dois: 1, pmids: 1, total: 1 });
});
