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

import { createTest } from "../../../../test/support/tagged/compat.mjs";
const { test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64"] });
import assert from "node:assert/strict";


import type { ScientificArtifactVersion } from "@sciencediscovery/schema";

import {
  SMART_CITATION_REVIEW_INSTRUCTIONS,
  citationSourceSnapshot,
  citationSourceUrl,
  citationStructure,
  offlineCitationPrecheck,
  hasExplicitLiteratureCitation,
  parseSmartCitationReview,
  reviewerSpecialistAvailable,
  reviewerSpecialistRequested,
} from "@sciencediscovery/provenance";

const semanticVersion = {
  artifactId: "artifact-1",
  content: { hash: "hash", size: 1 },
  createdAt: "2026-08-05T00:00:00.000Z",
  executionRunIds: [],
  id: "version-1",
  inputArtifactVersionIds: [],
  mediaType: "text/markdown",
  projectId: "project-1",
  sessionId: "session-1",
  version: 1,
} satisfies ScientificArtifactVersion;

test("Reviewer Specialist is disabled unless explicitly named", () => {
  assert.equal(reviewerSpecialistRequested("Create a cited report."), false);
  assert.equal(reviewerSpecialistRequested("请调用 Reviewer Specialist 审核报告。"), true);
  assert.equal(reviewerSpecialistRequested("run reviewer-specialist"), true);
});

test("Reviewer Specialist requires both the system switch and an explicit request", () => {
  assert.equal(reviewerSpecialistAvailable(false, "请调用 Reviewer Specialist 审核报告。"), false);
  assert.equal(reviewerSpecialistAvailable(true, "Create a cited report."), false);
  assert.equal(reviewerSpecialistAvailable(true, "请调用 Reviewer Specialist 审核报告。"), true);
});

test("offline MVP accepts a recognizable citation identifier", () => {
  const result = offlineCitationPrecheck(
    Buffer.from("Transformers use attention [1].\n[1] Vaswani et al., 2017. arXiv:1706.03762"),
    "version-1",
  );
  assert.equal(result.decision, "ACCEPT_AND_PROCEED");
  assert.deepEqual(result.findings, []);
});

test("offline MVP reports a source without an inline citation marker", () => {
  const result = offlineCitationPrecheck(
    Buffer.from("Transformers use attention.\nSource identifier: arXiv:1706.03762"),
    "version-1",
  );
  assert.equal(result.decision, "REVISE_AND_RETRY");
  assert.equal(result.findings[0]?.code, "CITATION_MARKER_MISSING");
  assert.match(result.findings[0]?.message ?? "", /numbered marker such as \[1\]/);
});

test("Deep citation candidate requires an explicit literature reference", () => {
  assert.equal(hasExplicitLiteratureCitation("Claim supported by [1].\n[1] Author et al., 2024."), true);
  assert.equal(hasExplicitLiteratureCitation("A graph Evidence marker [ev1] is present."), false);
});

test("Quick citation review accepts a standard author-year citation without requiring a persistent identifier", () => {
  const result = offlineCitationPrecheck(
    Buffer.from("Treatment improved survival (Doe et al., 2024)."),
    "version-1",
  );
  assert.equal(result.decision, "ACCEPT_AND_PROCEED");
  assert.deepEqual(result.findings, []);
});

test("Quick citation review accepts Markdown footnotes and Chinese numeric markers", () => {
  const footnote = offlineCitationPrecheck(
    Buffer.from("Transformers use attention.[^vaswani]\n\n[^vaswani]: Vaswani et al. Attention Is All You Need, 2017."),
    "version-1",
  );
  assert.equal(footnote.decision, "ACCEPT_AND_PROCEED");

  const chinese = offlineCitationPrecheck(
    Buffer.from("该方法使用注意力机制【1】。\n\n参考文献\n[1] Vaswani 等，Attention Is All You Need，2017。"),
    "version-1",
  );
  assert.equal(chinese.decision, "ACCEPT_AND_PROCEED");
});

test("Quick citation review does not treat a provenance chip as an academic citation", () => {
  const result = offlineCitationPrecheck(
    Buffer.from("The reported result is supported by graph evidence [evidence1].\n\n## References\n1. Example et al. DOI: 10.1000/example [evidence1]"),
    "version-1",
  );
  const finding = result.findings.find((item) => item.code === "CITATION_MARKER_MISSING");
  assert.equal(result.decision, "REVISE_AND_RETRY");
  assert.ok(finding);
  assert.match(finding.message, /\[evidenceN\].*not a replacement for an academic citation/i);
});

test("Quick citation review reports only obvious dangling or unfinished references", () => {
  const dangling = offlineCitationPrecheck(
    Buffer.from("Transformers use attention.[^missing]"),
    "version-1",
  );
  assert.equal(dangling.findings[0]?.code, "CITATION_REFERENCE_MISSING");

  const unfinished = offlineCitationPrecheck(
    Buffer.from("Transformers use attention [1].\n[1] Vaswani et al. DOI: TODO"),
    "version-1",
  );
  assert.equal(unfinished.findings[0]?.code, "CITATION_IDENTIFIER_MISSING");
});

test("offline MVP skips content without a literature citation", () => {
  const result = offlineCitationPrecheck(Buffer.from("The analysis is complete."), "version-1");
  assert.equal(result.decision, "SKIPPED");
});

test("Quick citation review ignores numeric result arrays but still checks real markers", () => {
  const dataOnly = offlineCitationPrecheck(
    Buffer.from("| field | values |\n| --- | --- |\n| y_values | [1, 4, 9, 16, 25] |"),
    "version-1",
  );
  assert.equal(dataOnly.decision, "SKIPPED");
  assert.deepEqual(dataOnly.findings, []);

  const cited = offlineCitationPrecheck(
    Buffer.from("The method was validated [2, 3].\n\n## References\n[2] Study A.\n[3] Study B."),
    "version-1",
  );
  assert.equal(cited.decision, "ACCEPT_AND_PROCEED");
  assert.deepEqual(cited.findings, []);

  const commaCited = offlineCitationPrecheck(
    Buffer.from("Several studies support this [1, 2].\n\n## References\n[1] Study A.\n[2] Study B."),
    "version-1",
  );
  assert.equal(commaCited.decision, "ACCEPT_AND_PROCEED");
  assert.deepEqual(commaCited.findings, []);
});

test("Quick citation review ignores numbered findings lists and ASCII equation labels", () => {
  for (const body of [
    "# Results\n\n1. The mean increased.\n2. The variance decreased.",
    "As shown in equation (1), the fit converges.",
    "Figure (2) plots the residuals.",
    "见公式（1）。",
    "见图（1）。",
    "见下表（1）。",
    "结合图（1）。",
    "通过表（1）可以发现。",
    "对比图（1）可知。",
    "见附图（1）。",
    "基于图（1）的结果。",
    "据图（1）可知。",
    "据表（1）可知。",
    "数据显示表（1）中的结果。",
    "（1）均值上升。（2）方差下降。",
    "结果如下：（1）均值上升。",
    "结果（1）、（2）均上升。",
    "结果（1）和（2）均上升。",
    "两项指标分别是（1）、（2）。",
    "两项指标分别为（1）、（2）。",
    "结果依次为（1）、（2）。",
    "具体为（1）、（2）。",
    "The regularization term (L2) is added.",
    "The layer (L10) uses 128 units.",
    "L01: control sample.",
    "The ion is Ca²⁺.",
    "The coefficient y<sub>1</sub><sup>2</sup> is positive.",
    "The coefficient y<sub>1</sub>² is positive.",
    "The value x<sub>i</sub><sup>2</sup> is used.",
    "The distance² term dominates.",
    "The radius<sup>2</sup> term dominates.",
    "The time² term dominates.",
    "The sum² term dominates.",
    "The difference² term dominates.",
    "The product² term dominates.",
    "The field² term dominates.",
    "The voltage² term dominates.",
    "The current² term dominates.",
    "The resistance² term dominates.",
    "The dose² term dominates.",
    "The time<sup>2</sup> term dominates.",
    "E = mc².",
    "E = mc<sup>2</sup>.",
    "sin² x + cos² x = 1.",
    "sin<sup>2</sup> x + cos<sup>2</sup> x = 1.",
    "log² x",
    "log<sup>2</sup> x",
    "α² + β² = 1.",
    "α<sup>2</sup> + β<sup>2</sup> = 1.",
    "χ² test",
    "χ<sup>2</sup> test",
    "误差² 与样本量有关。",
    "误差<sup>2</sup> 与样本量有关。",
    "The distance² is proportional to time.",
    "The variance² equals zero.",
    "We minimized the residual².",
    "The residual² is small.",
    "The error² decreases.",
    "The area² increases.",
    "The distance² dominates.",
  ]) {
    const result = offlineCitationPrecheck(Buffer.from(body), "version-1");
    assert.equal(result.decision, "SKIPPED", body);
    assert.deepEqual(result.findings, [], body);
  }
});

test("Quick citation review ignores full-width English labels and three-item Chinese enumerations", () => {
  for (const body of [
    "Table（1） lists the samples.",
    "Figure（1） plots the residuals.",
    "Equation（1） describes the fit.",
    "Eqn（1） defines the relation.",
    "Section（1） covers the method.",
    "Step（1） prepares the data.",
    "Theorem（1） states the result.",
    "Lemma（1） gives the bound.",
    "Corollary（1） follows.",
    "Proposition（1） holds.",
    "Definition（1） introduces the term.",
    "Remark（1） notes the limitation.",
    "Panel（1） shows the data.",
    "Chart（1） plots the trend.",
    "Scheme（1） outlines the synthesis.",
    "Box（1） highlights the result.",
    "Exhibit（1） lists the specimens.",
    "Note（1） explains the step.",
    "Ref（1） covers the method.",
    "Figures（1） plot the residuals.",
    "Figs.（1） plot the residuals.",
    "Figs.（1）、（2） plot the residuals.",
    "Tables（1）、（2） list the samples.",
    "Tabs.（1） list the samples.",
    "Equations（1） describe the fit.",
    "Eqns.（1） define the relation.",
    "Eqs.（1）、（2） relate the terms.",
    "Sections（1） cover the method.",
    "Sections（1）、（2） cover this.",
    "Theorems（1） state the result.",
    "Theorems（1）、（2） state the result.",
    "Lemmas（1） give the bound.",
    "Lemmas（1）、（2） give the bound.",
    "Lemmas（1）、（2） give bounds.",
    "Corollaries（1） follow.",
    "Boxes（1） highlight the result.",
    "Appendices（1） list the data.",
    "Panels（1）、（2） show the data.",
    "Charts（1）、（2） plot the trend.",
    "Subsection（1） describes.",
    "Subsections（1）、（2） describe.",
    "Subsec.（1） describes.",
    "Subsecs.（1）、（2） describe.",
    "Sect.（1） describes.",
    "Sects（1） describe.",
    "Sects.（1）、（2） describe.",
    "结果（1）、（2）和（3）均上升。",
    "结果（1）、（2）与（3）均上升。",
    "结果（1）、（2）及（3）均上升。",
    "结果（1）、（2）以及（3）均上升。",
    "结果（1）和（2）和（3）均上升。",
    "结果（1）以及（2）均上升。",
    "结果（1）以及（2）以及（3）均上升。",
    "（1）、（2）和（3）均上升。",
    "如下：（1）、（2）和（3）均上升。",
    "指标（1）、（2）和（3）均上升。",
    "结果（1），（2）和（3）均上升。",
    "图（1）、（2）显示了结果。",
    "表（1）、（2）列出了样本。",
    "式（1）、（2）描述了关系。",
    "见附图（1）、（2）。",
    "Table（1）、（2） list the samples.",
    "Figure（1）、（2） plot the residuals.",
    "Eq.（1）、（2） define the relation.",
  ]) {
    const result = offlineCitationPrecheck(Buffer.from(body), "version-1");
    assert.equal(result.decision, "SKIPPED", body);
    assert.deepEqual(result.findings, [], body);
  }
});

test("Quick citation review ignores label and list ranges", () => {
  for (const body of [
    "图（1）～（2）显示。",
    "图（1）~（2）显示。",
    "图（1）—（2）显示。",
    "图（1）–（2）显示。",
    "图（1）-（2）显示。",
    "表（1）至（2）列出。",
    "表（1）到（2）列出。",
    "Table（1）～（2） lists them.",
    "Figure（1）-（2） plot the residuals.",
    "图（1） ～ （2）显示。",
    "图（1） - （2）显示。",
    "图（1） — （2）显示。",
    "图（1） – （2）显示。",
    "图（1） ~ （2）显示。",
    "表（1） 至 （2）列出。",
    "表（1） 到 （2）列出。",
    "Table（1） - （2） list.",
    "Figure（1） — （2） plot the residuals.",
    "结果（1） ～ （2）均上升。",
    "结果（1） ～ （3）均上升。",
    "如下：（1） ～ （2）均上升。",
    "结果（1）～（2）均上升。",
    "结果（1）～（3）均上升。",
    "如下：（1）～（2）均上升。",
    "（1）～（2）均上升。",
  ]) {
    const result = offlineCitationPrecheck(Buffer.from(body), "version-1");
    assert.equal(result.decision, "SKIPPED", body);
    assert.deepEqual(result.findings, [], body);
  }
});

test("Quick citation review reports citation ranges without a label or list context", () => {
  for (const [body, expected] of [
    ["研究（1）～（2）表明。", ["1", "2"]],
    ["研究（1）~（2）表明。", ["1", "2"]],
    ["研究（1）—（2）表明。", ["1", "2"]],
    ["研究（1）–（2）表明。", ["1", "2"]],
    ["研究（1）-（2）表明。", ["1", "2"]],
    ["研究（1）至（2）表明。", ["1", "2"]],
    ["研究（1）到（2）表明。", ["1", "2"]],
    ["已有研究（1）-（2）表明该结论。", ["1", "2"]],
    ["研究（1） - （2）表明。", ["1", "2"]],
    ["研究（1） ～ （2）表明。", ["1", "2"]],
    ["已有研究（1） - （2）表明该结论。", ["1", "2"]],
  ] as const) {
    assert.deepEqual(citationStructure(body).numericMarkers, expected, body);
    const result = offlineCitationPrecheck(Buffer.from(body), "version-1");
    assert.equal(result.decision, "REVISE_AND_RETRY", body);
    assert.ok(result.findings.some((finding) => finding.code === "CITATION_REFERENCE_MISSING"), body);
  }
});

test("Quick citation review reports full-width markers after Latin technical terms", () => {
  for (const body of [
    "Transformer（1）模型表现更好。",
    "研究采用 ResNet（1）作为骨干网络。",
    "BERT（1）和 GPT（1）均表现良好。",
    "已有研究使用 Transformer（1）。",
  ]) {
    const result = offlineCitationPrecheck(Buffer.from(body), "version-1");
    assert.equal(result.decision, "REVISE_AND_RETRY", body);
    assert.ok(result.findings.some((finding) => finding.code === "CITATION_REFERENCE_MISSING"), body);
  }
});

test("Quick citation review reports multi-item Chinese citation chains without list lead-ins", () => {
  for (const body of [
    "我们使用了该方法（1）、（2）。",
    "我们使用了该方法（1）、（2）、（3）。",
    "研究（1）、（2）表明。",
    "研究（1）、（2）、（3）表明。",
    "我们使用了该方法（1）、（2）和（3）。",
    "研究（1）、（2）和（3）表明。",
    "我们使用了该方法（1）、（2）、（3）和（4）。",
  ]) {
    const result = offlineCitationPrecheck(Buffer.from(body), "version-1");
    assert.equal(result.decision, "REVISE_AND_RETRY", body);
    assert.ok(result.findings.some((finding) => finding.code === "CITATION_REFERENCE_MISSING"), body);
  }
});

test("Quick citation review keeps every separator-only Chinese marker without a list lead-in", () => {
  for (const [body, expected] of [
    ["我们使用了该方法（1）、（2）。", ["1", "2"]],
    ["我们使用了该方法（1）、（2）、（3）。", ["1", "2", "3"]],
    ["研究（1）、（2）表明。", ["1", "2"]],
    ["研究（1）、（2）、（3）表明。", ["1", "2", "3"]],
  ] as const) {
    assert.deepEqual(citationStructure(body).numericMarkers, expected, body);
  }
  for (const body of [
    "结果（1）、（2）均上升。",
    "如下：（1）、（2）均上升。",
    "（1）、（2）均上升。",
    "两项指标分别是（1）、（2）。",
    "两项指标分别为（1）、（2）。",
    "结果依次为（1）、（2）。",
    "具体为（1）、（2）。",
    "图（1）、（2）显示了结果。",
    "表（1）、（2）列出了样本。",
    "式（1）、（2）描述了关系。",
    "见附图（1）、（2）。",
    "Table（1）、（2） list the samples.",
    "Figure（1）、（2） plot the residuals.",
    "Eq.（1）、（2） define the relation.",
  ]) {
    assert.deepEqual(citationStructure(body).numericMarkers, [], body);
  }
});

test("Quick citation review reports Chinese sentence-final full-width citation markers", () => {
  for (const body of [
    "我们使用了该方法（1）。",
    "我们采用本研究方案（1）。",
    "我们使用了该方法（1）和（2）。",
    "已有研究（1）和（2）表明该结论。",
    "研究（1）与（2）均支持该结论。",
    "相关工作（1）及（2）提出了类似方法。",
    "结果（1）或（2）均支持该假设。",
  ]) {
    const result = offlineCitationPrecheck(Buffer.from(body), "version-1");
    assert.equal(result.decision, "REVISE_AND_RETRY", body);
    assert.ok(result.findings.some((finding) => finding.code === "CITATION_REFERENCE_MISSING"), body);
  }
});

test("Quick citation review ignores case-insensitive quantity exponents, mc² and CJK quantity suffixes", () => {
  for (const body of [
    "Distance² is proportional to time.",
    "Area² increases.",
    "Residual² is small.",
    "Error² decreases.",
    "Sin² x + Cos² x = 1.",
    "Log² x",
    "The rest energy is mc².",
    "The term (mc²) appears.",
    "The ratio² is 4.",
    "The rate² is linear.",
    "The concentration² increases.",
    "Variance² equals zero.",
    "sin² x + cos² x = 1.",
    "E = mc².",
    "α² + β² = 1.",
    "The coefficient² is positive.",
    "The slope² is small.",
    "The ratio² is fixed.",
    "The angle² is 90 degrees.",
    "The mean² is 25.",
    "Entropy² is positive.",
    "Momentum² is conserved.",
    "The conductivity² increases.",
    "The viscosity² decreases.",
    "The capacitance² equals zero.",
    "浓度² 与样本量有关。",
    "强度² 与样本量有关。",
    "速率² 与样本量有关。",
    "效率² 与样本量有关。",
  ]) {
    const result = offlineCitationPrecheck(Buffer.from(body), "version-1");
    assert.equal(result.decision, "SKIPPED", body);
    assert.deepEqual(result.findings, [], body);
  }
  for (const body of ["The accuracy¹ improved.", "The accuracy² improved."]) {
    const result = offlineCitationPrecheck(Buffer.from(body), "version-1");
    assert.equal(result.decision, "ACCEPT_AND_PROCEED", body);
    assert.deepEqual(result.findings, [], body);
  }
});

test("Quick citation review ignores common physical quantity superscript exponents", () => {
  for (const body of [
    "Entropy² is positive.",
    "Momentum² is conserved.",
    "The conductivity² increases.",
    "The viscosity² decreases.",
    "The capacitance² equals zero.",
  ]) {
    const result = offlineCitationPrecheck(Buffer.from(body), "version-1");
    assert.equal(result.decision, "SKIPPED", body);
    assert.deepEqual(result.findings, [], body);
  }
  const accuracy = offlineCitationPrecheck(Buffer.from("The accuracy² improved."), "version-1");
  assert.equal(accuracy.decision, "ACCEPT_AND_PROCEED");
  assert.deepEqual(accuracy.findings, []);
});

test("Quick citation review detects English superscript citations and ranges", () => {
  for (const body of [
    "The model¹ improves accuracy.",
    "Protein folding¹ is essential.",
    "Previous work¹ reported similar results.",
    "Results¹ indicate a trend.",
    "The protein folds¹ (Vaswani).",
    "The protein folds¹.",
    "The protein folds<sup>1</sup>.",
    "Results¹⁻³ show an effect.",
  ]) {
    const result = offlineCitationPrecheck(Buffer.from(body), "version-1");
    assert.equal(result.decision, "ACCEPT_AND_PROCEED", body);
    assert.deepEqual(result.findings, [], body);
  }
  const squared = offlineCitationPrecheck(Buffer.from("The rate is 5 cm⁻²."), "version-1");
  assert.equal(squared.decision, "SKIPPED");
});

test("Quick citation review detects superscript citations on quantity nouns", () => {
  for (const body of [
    "The accuracy¹ improved.",
    "The loss¹ decreased.",
    "The probability¹ is high.",
    "The weight¹ was learned.",
    "The correlation¹ was strong.",
    "The residual¹ is small.",
    "The gradient¹ vanished.",
    "The matrix¹ is sparse.",
    "The temperature¹ increased.",
    "The mass¹ decreased.",
    "The accuracy² improved.",
    "The sensitivity² improved.",
    "The activity² increased.",
    "The selectivity² improved.",
    "The productivity² increased.",
  ]) {
    const result = offlineCitationPrecheck(Buffer.from(body), "version-1");
    assert.equal(result.decision, "ACCEPT_AND_PROCEED", body);
    assert.deepEqual(result.findings, [], body);
  }
  for (const body of [
    "The distance² term dominates.",
    "The rate is 5 cm⁻².",
    "The ion is Ca²⁺.",
    "We minimized the residual².",
    "The residual² is small.",
    "The error² decreases.",
    "The area² increases.",
    "The distance² dominates.",
  ]) {
    const result = offlineCitationPrecheck(Buffer.from(body), "version-1");
    assert.equal(result.decision, "SKIPPED", body);
  }
});

test("Quick citation review keeps Chinese enumerations out of numeric markers beside domain references", () => {
  const result = offlineCitationPrecheck(Buffer.from(
    "结果（1）、（2）均上升。\n\nA claim （L01）.\n\nL01：一项研究。",
  ), "version-1");
  assert.equal(result.decision, "ACCEPT_AND_PROCEED");
  assert.deepEqual(result.findings, []);
});

test("Quick citation review recognizes parenthesized domain labels without a reference heading", () => {
  for (const body of [
    "A claim （L01）.\n\nL01：一项研究。",
    "A claim (L01).\n\nL01: A study.",
  ]) {
    const result = offlineCitationPrecheck(Buffer.from(body), "version-1");
    assert.equal(result.decision, "ACCEPT_AND_PROCEED", body);
    assert.deepEqual(result.findings, [], body);
  }
  for (const body of [
    "A claim （L01）.",
    "A claim (L01).",
  ]) {
    const result = offlineCitationPrecheck(Buffer.from(body), "version-1");
    assert.equal(result.decision, "REVISE_AND_RETRY", body);
    assert.equal(result.findings[0]?.code, "CITATION_REFERENCE_MISSING", body);
  }
});

test("Deep citation review validates Citation findings inside the Citation capability", () => {
  const result = parseSmartCitationReview({
    findings: [{
      code: "CITATION_CLAIM_NOT_SUPPORTED",
      evidenceAliases: ["ev1", "unknown"],
      message: "The verified source contradicts the Artifact claim.",
      severity: "warning",
    }],
    status: "COMPLETED",
  }, semanticVersion, new Set(["ev1"]));

  assert.equal(result.inconclusive, false);
  assert.equal(result.findings[0]?.code, "CITATION_CLAIM_NOT_SUPPORTED");
  assert.deepEqual(result.findings[0]?.evidenceRefs, ["artifact:version-1", "evidence-alias:ev1"]);
});

test("Deep citation discards model identifier findings without an exact verified source", () => {
  const result = parseSmartCitationReview({
    findings: [{
      code: "CITATION_IDENTIFIER_NOT_RESOLVED",
      evidenceAliases: [],
      message: "A ranked search result did not match the target PMID.",
      severity: "critical",
    }],
    status: "COMPLETED",
  }, semanticVersion, new Set());

  assert.deepEqual(result.findings, []);
  assert.equal(result.inconclusive, true);
});

test("Deep Citation protocol verifies paper identity before lightweight claim support", () => {
  assert.match(SMART_CITATION_REVIEW_INSTRUCTIONS, /\(1\) verify paper identity, then \(2\) check/i);
  assert.match(SMART_CITATION_REVIEW_INSTRUCTIONS, /nearby Artifact claim/i);
  assert.match(SMART_CITATION_REVIEW_INSTRUCTIONS, /CITATION_CLAIM_NOT_SUPPORTED/i);
  assert.match(SMART_CITATION_REVIEW_INSTRUCTIONS, /INCONCLUSIVE without inventing a finding/i);
});

test("Deep Citation recognizes Europe PMC citation aliases", () => {
  assert.equal(hasExplicitLiteratureCitation("Citation: Europe-pmc:PMC13210248"), true);
  assert.equal(hasExplicitLiteratureCitation("Citation: Europe-pmc:42092972"), true);
});

test("Citation source preflight resolves stable identifiers and keeps provider output bounded", () => {
  assert.equal(citationSourceUrl({
    key: "pmid:12345678",
    label: "PMID: 12345678",
    reference: "PMID:12345678",
  }), "https://pubmed.ncbi.nlm.nih.gov/12345678/");
  assert.equal(citationSourceUrl({
    key: "doi:10.1000/example",
    label: "DOI: 10.1000/example",
    reference: "[source](https://example.org/article)",
  }), "https://example.org/article");
  const source = citationSourceSnapshot("https://example.org/article", { content: "x".repeat(20_000) });
  assert.equal(source.status, "available");
  assert.equal(source.content?.length, 12_000);
});

test("Quick citation precheck reads citation markers in an HTML report", () => {
  const result = offlineCitationPrecheck(
    Buffer.from('<p>Response was 42% <a href="https://doi.org/10.1000/example">source</a> [1]</p>'),
    "version-1",
  );
  assert.equal(result.decision, "ACCEPT_AND_PROCEED");
  assert.deepEqual(result.findings, []);
});

test("Quick citation precheck reports a LaTeX \\cite command as no citation at all", () => {
  // The report candidate list includes .tex, but the linear precheck only
  // recognises numeric/footnote/superscript markers, author-year text, and
  // stable identifiers. A bare \cite{...} therefore reads as un-cited, which
  // is reported as SKIPPED rather than silently as a citation pass.
  const result = offlineCitationPrecheck(
    Buffer.from("\\section{Results}\nThe response rate was 42\\% as reported by \\cite{smith2020}."),
    "version-1",
  );
  assert.equal(result.decision, "SKIPPED");
  assert.deepEqual(result.findings, []);
});

