// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0 (the "License");

import assert from "node:assert/strict";
import { createTest } from "../../../../test/support/tagged/compat.mjs";
import { ArtifactPublicationError } from "@sciencediscovery/workspace";
import { citationStructure } from "@sciencediscovery/provenance";
import { assertReportCitationContract, unverifiedReportCitations } from "./report-citations.js";

const { test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64"] });

for (const [kind, body] of [
  ["markdown", "A finding. [Paper](https://example.org/paper)"],
  ["report", "A finding [1].\n\n[1]: https://example.org/paper"],
  ["latex", "A finding \\cite{paper}."],
  ["markdown", "Source: https://doi.org/10.1234/example"],
] as const) {
  test(`sourced ${kind} report requires platform aliases before publication: ${body}`, () => {
    assert.throws(() => assertReportCitationContract(kind, body, [], true), error => {
      assert.ok(error instanceof ArtifactPublicationError);
      assert.equal(error.failure.code, "ARTIFACT_CITATION_REQUIRED");
      assert.equal(error.failure.retryable, true);
      assert.match(error.failure.guidance, /Do not fabricate/);
      return true;
    });
    // Unused references cannot satisfy a sourced report's inline citation contract.
    assert.throws(() => assertReportCitationContract(kind, body, [{ id: "ev-1", kind: "evidence", label: "evidence1" }], true));
  });
}

test("every platform alias must resolve with its expected kind and a nonempty id", () => {
  for (const references of [[], [{ id: "", kind: "evidence" as const, label: "evidence2" }],
    [{ id: "wrong", kind: "artifact" as const, label: "evidence2" }]]) {
    assert.throws(() => assertReportCitationContract("markdown", "Claim [evidence2].", references, true), error => {
      assert.ok(error instanceof ArtifactPublicationError);
      assert.equal(error.failure.code, "ARTIFACT_CITATION_UNRESOLVED");
      assert.deepEqual(error.failure.missingAliases, ["evidence2"]);
      return true;
    });
  }
  assert.throws(() => assertReportCitationContract("markdown", "[evidence1] and [evidence2]", [
    { id: "ev-1", kind: "evidence", label: "evidence1" },
  ], true), /no matching registered reference/);
  assert.doesNotThrow(() => assertReportCitationContract("markdown", "Claim [evidence1] [dbrecord1]. [Paper](https://example.org)", [
    { id: "ev-1", kind: "evidence", label: "evidence1" }, { id: "uniprot:P12345", kind: "dbrecord", label: "dbrecord1" },
  ], true));
});

test("citation-like structure without URLs, DOIs or platform aliases is still blocked", () => {
  for (const [kind, body] of [
    ["markdown", "A claim [L01].\n\n## References\n\n- L01: A study."],
    ["markdown", "A claim [L01] with a DOI.\n\n## References\n\n- L01: https://doi.org/10.1234/example"],
    ["markdown", "A claim [1].\n\n## References\n\n- A study."],
    ["report", "A claim 【1】.\n\nReferences:\n1. A study."],
    ["markdown", "A claim [^1].\n\n[^1]: A note."],
    ["latex", "A claim \\cite{study} and no alias."],
  ] as const) {
    assert.throws(() => assertReportCitationContract(kind, body, [], true), error => {
      assert.ok(error instanceof ArtifactPublicationError);
      assert.equal(error.failure.code, "ARTIFACT_CITATION_REQUIRED");
      return true;
    });
  }
  assert.doesNotThrow(() => assertReportCitationContract("markdown",
    "A claim [L01] [evidence1].\n\n## References\n\n- L01: A study.", [
      { id: "ev-1", kind: "evidence", label: "evidence1" },
    ], true));
});

test("full-width and numbered markers plus Sources/文献 reference lists are blocked without platform aliases", () => {
  for (const [kind, body] of [
    ["markdown", "The conversion rate is 63%（1）.\n\n## References\n\n1. A study."],
    ["markdown", "The conversion rate is 63%（1）.\n\n1. A study."],
    ["markdown", "A claim [L01].\n\n## Sources\n\nL01: A study."],
    ["markdown", "A claim （L01）.\n\n文献\n\nL01：一项研究。"],
    ["markdown", "A claim [L01].\n\n## 参考文献（本报告引用的核心证据）\n\n- A study."],
    ["markdown", "A claim [L01].\n\n## Sources\n\n1. A study."],
    ["markdown", "A claim （L01）.\n\n文献\n\n1、一项研究。"],
    ["markdown", "The conversion rate is 63%（１）."],
  ] as const) {
    assert.throws(() => assertReportCitationContract(kind, body, [], true), error => {
      assert.ok(error instanceof ArtifactPublicationError);
      assert.equal(error.failure.code, "ARTIFACT_CITATION_REQUIRED");
      return true;
    });
  }
  assert.doesNotThrow(() => assertReportCitationContract("markdown",
    "A claim [L01] [evidence1].\n\n## Sources\n\nL01: A study.", [
      { id: "ev-1", kind: "evidence", label: "evidence1" },
    ], true));
});

test("parenthesized domain labels require platform aliases without a reference heading", () => {
  for (const body of [
    "A claim （L01）.\n\nL01：一项研究。",
    "A claim (L01).\n\nL01: A study.",
  ]) {
    assert.throws(() => assertReportCitationContract("markdown", body, [], true), error => {
      assert.ok(error instanceof ArtifactPublicationError);
      assert.equal(error.failure.code, "ARTIFACT_CITATION_REQUIRED");
      return true;
    });
  }
});

test("non-zero-padded ASCII domain labels are ordinary prose unless defined", () => {
  assert.doesNotThrow(() => assertReportCitationContract("markdown",
    "The layer (L10) uses 128 units.", [], true));
  assert.throws(() => assertReportCitationContract("markdown",
    "A claim (L10).\n\nL10: A study.", [], true), error => {
    assert.ok(error instanceof ArtifactPublicationError);
    assert.equal(error.failure.code, "ARTIFACT_CITATION_REQUIRED");
    return true;
  });
});

test("units, exponents, ordinary years, version numbers and numeric vectors are not citation structure", () => {
  for (const body of [
    "The area is 25 cm² and the volume is 12 cm³.",
    "The area is 25 m² and the volume is 10 cm³.",
    "The rate is 5 cm⁻² and the period is 2 s⁻¹.",
    "The term x<sup>2</sup> grows quadratically.",
    "The coefficient R<sup>2</sup> is 0.94.",
    "Published (2024).",
    "The study period was (2018–2022).",
    "Requires (version 2024.1).",
    "The series y_values [1, 2, 3] contains three values.",
    "We used y_values [1, 4, 9] and x<sup>3</sup> with cm² units.",
    "The regularization term (L2) is added.",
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
    assert.doesNotThrow(() => assertReportCitationContract("markdown", body, [], true), body);
  }
});

test("Chinese equation labels and numbered lists are not citation markers", () => {
  for (const body of [
    "见公式（1）。",
    "见图（1）和图（2）。",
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
    "（1）均值上升。\n（2）方差下降。",
    "结果如下：（1）均值上升。",
    "结果（1）、（2）均上升。",
    "结果（1）和（2）均上升。",
    "两项指标分别是（1）、（2）。",
    "两项指标分别为（1）、（2）。",
    "结果依次为（1）、（2）。",
    "具体为（1）、（2）。",
    "The conversion rate is 63%（1）.",
  ]) {
    if (body.startsWith("The conversion")) {
      assert.throws(() => assertReportCitationContract("markdown", body, [], true), body);
    } else {
      assert.doesNotThrow(() => assertReportCitationContract("markdown", body, [], true), body);
    }
  }
});

test("full-width English labels and multi-item Chinese enumerations are not citation markers", () => {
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
    assert.doesNotThrow(() => assertReportCitationContract("markdown", body, [], true), body);
  }
});

test("label and list ranges are not citation markers", () => {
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
    assert.doesNotThrow(() => assertReportCitationContract("markdown", body, [], true), body);
  }
});

test("citation ranges keep both markers without a label or list context", () => {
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
    assert.throws(() => assertReportCitationContract("markdown", body, [], true), error => {
      assert.ok(error instanceof ArtifactPublicationError);
      assert.equal(error.failure.code, "ARTIFACT_CITATION_REQUIRED");
      return true;
    });
  }
});

test("full-width markers after Latin technical terms require platform aliases", () => {
  for (const body of [
    "Transformer（1）模型表现更好。",
    "研究采用 ResNet（1）作为骨干网络。",
    "BERT（1）和 GPT（1）均表现良好。",
    "已有研究使用 Transformer（1）。",
  ]) {
    assert.throws(() => assertReportCitationContract("markdown", body, [], true), error => {
      assert.ok(error instanceof ArtifactPublicationError);
      assert.equal(error.failure.code, "ARTIFACT_CITATION_REQUIRED");
      return true;
    });
  }
});

test("multi-item Chinese citation markers without list lead-ins require aliases", () => {
  for (const body of [
    "我们使用了该方法（1）、（2）。",
    "我们使用了该方法（1）、（2）、（3）。",
    "研究（1）、（2）表明。",
    "研究（1）、（2）、（3）表明。",
    "我们使用了该方法（1）、（2）和（3）。",
    "研究（1）、（2）和（3）表明。",
    "我们使用了该方法（1）、（2）、（3）和（4）。",
  ]) {
    assert.throws(() => assertReportCitationContract("markdown", body, [], true), error => {
      assert.ok(error instanceof ArtifactPublicationError);
      assert.equal(error.failure.code, "ARTIFACT_CITATION_REQUIRED");
      return true;
    });
  }
});

test("separator-only Chinese citation chains keep every marker without a list lead-in", () => {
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

test("Chinese sentence-final citation markers are not hidden by label or list heuristics", () => {
  for (const body of [
    "我们使用了该方法（1）。",
    "我们采用本研究方案（1）。",
    "我们使用了该方法（1）和（2）。",
    "已有研究（1）和（2）表明该结论。",
    "研究（1）与（2）均支持该结论。",
    "相关工作（1）及（2）提出了类似方法。",
    "结果（1）或（2）均支持该假设。",
  ]) {
    assert.throws(() => assertReportCitationContract("markdown", body, [], true), error => {
      assert.ok(error instanceof ArtifactPublicationError);
      assert.equal(error.failure.code, "ARTIFACT_CITATION_REQUIRED");
      return true;
    });
  }
});

test("ordinary numbered findings and steps lists are not reference entries", () => {
  for (const body of [
    "# Results\n\n1. The mean increased.\n2. The variance decreased.",
    "# Steps\n\n1) Open the file.\n2) Save the result.",
    "# 结果\n\n1、均值上升。\n2、方差下降。",
  ]) {
    assert.doesNotThrow(() => assertReportCitationContract("markdown", body, [], true), body);
  }
});

test("ASCII parenthesized equation and figure numbers are not citation markers", () => {
  for (const body of [
    "As shown in equation (1), the fit converges.",
    "Figure (2) plots the residuals.",
    "Table (1) lists the samples.",
    "Step (2) repeats the measurement.",
  ]) {
    assert.doesNotThrow(() => assertReportCitationContract("markdown", body, [], true), body);
  }
});

test("comma-separated prose citations require platform aliases", () => {
  for (const body of ["Several studies support this [1, 2].", "Several studies support this [1, 2, 3]."]) {
    assert.throws(() => assertReportCitationContract("markdown", body, [], true), error => {
      assert.ok(error instanceof ArtifactPublicationError);
      assert.equal(error.failure.code, "ARTIFACT_CITATION_REQUIRED");
      return true;
    });
  }
});

test("word-attached superscript citations require platform aliases", () => {
  for (const body of [
    "The protein folds¹ and binds².",
    "The protein folds<sup>1</sup> and binds<sup>2</sup>.",
    "The protein folds¹.",
    "The protein folds<sup>1</sup>.",
  ]) {
    assert.throws(() => assertReportCitationContract("markdown", body, [], true), error => {
      assert.ok(error instanceof ArtifactPublicationError);
      assert.equal(error.failure.code, "ARTIFACT_CITATION_REQUIRED");
      return true;
    });
  }
});

test("superscript citations on quantity nouns require platform aliases", () => {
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
    assert.throws(() => assertReportCitationContract("markdown", body, [], true), error => {
      assert.ok(error instanceof ArtifactPublicationError);
      assert.equal(error.failure.code, "ARTIFACT_CITATION_REQUIRED");
      return true;
    });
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
    assert.doesNotThrow(() => assertReportCitationContract("markdown", body, [], true), body);
  }
});

test("case-insensitive quantity exponents, mc² and CJK quantity suffixes are not citation markers", () => {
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
    assert.doesNotThrow(() => assertReportCitationContract("markdown", body, [], true), body);
  }
  for (const body of ["The accuracy¹ improved.", "The accuracy² improved."]) {
    assert.throws(() => assertReportCitationContract("markdown", body, [], true), error => {
      assert.ok(error instanceof ArtifactPublicationError);
      assert.equal(error.failure.code, "ARTIFACT_CITATION_REQUIRED");
      return true;
    });
  }
});

test("common physical quantity exponents are not superscript citations", () => {
  for (const body of [
    "Entropy² is positive.",
    "Momentum² is conserved.",
    "The conductivity² increases.",
    "The viscosity² decreases.",
    "The capacitance² equals zero.",
  ]) {
    assert.doesNotThrow(() => assertReportCitationContract("markdown", body, [], true), body);
  }
  assert.throws(() => assertReportCitationContract("markdown", "The accuracy² improved.", [], true), error => {
    assert.ok(error instanceof ArtifactPublicationError);
    assert.equal(error.failure.code, "ARTIFACT_CITATION_REQUIRED");
    return true;
  });
});

test("English superscript citations and superscript ranges require platform aliases", () => {
  for (const body of [
    "The model¹ improves accuracy.",
    "Protein folding¹ is essential.",
    "Previous work¹ reported similar results.",
    "Results¹ indicate a trend.",
    "The protein folds¹ (Vaswani).",
    "Results¹⁻³ show an effect.",
  ]) {
    assert.throws(() => assertReportCitationContract("markdown", body, [], true), error => {
      assert.ok(error instanceof ArtifactPublicationError);
      assert.equal(error.failure.code, "ARTIFACT_CITATION_REQUIRED");
      return true;
    });
  }
  assert.doesNotThrow(() => assertReportCitationContract("markdown",
    "The rate is 5 cm⁻².", [], true));
});

test("months and Census labels are not author-year citations", () => {
  for (const body of [
    "The data were collected (January 2024).",
    "The survey ran (Feb 2024).",
    "The Census (2020) reported the population.",
    "The census was taken in (Census 2020).",
  ]) {
    assert.doesNotThrow(() => assertReportCitationContract("markdown", body, [], true), body);
  }
});

test("genuine author-year citations still require platform aliases", () => {
  for (const body of ["A claim (Smith, 2024).", "A claim (Smith et al., 2024).", "Smith et al. (2024) reported a claim.", "Smith (2020) reported a claim."]) {
    assert.throws(() => assertReportCitationContract("markdown", body, [], true), error => {
      assert.ok(error instanceof ArtifactPublicationError);
      assert.equal(error.failure.code, "ARTIFACT_CITATION_REQUIRED");
      return true;
    });
  }
});

test("full-width platform aliases are recognised and must resolve", () => {
  assert.throws(() => assertReportCitationContract("markdown", "A claim （evidence1）.", [], true), error => {
    assert.ok(error instanceof ArtifactPublicationError);
    assert.equal(error.failure.code, "ARTIFACT_CITATION_UNRESOLVED");
    assert.deepEqual(error.failure.missingAliases, ["evidence1"]);
    return true;
  });
  assert.doesNotThrow(() => assertReportCitationContract("markdown", "A claim 【evidence1】.", [
    { id: "ev-1", kind: "evidence", label: "evidence1" },
  ], true));
  assert.doesNotThrow(() => assertReportCitationContract("markdown", "A claim ［evidence1］.", [
    { id: "ev-1", kind: "evidence", label: "evidence1" },
  ], true));
  assert.throws(() => assertReportCitationContract("markdown", "A claim ［evidence1］.", [], true), error => {
    assert.ok(error instanceof ArtifactPublicationError);
    assert.equal(error.failure.code, "ARTIFACT_CITATION_UNRESOLVED");
    assert.deepEqual(error.failure.missingAliases, ["evidence1"]);
    return true;
  });
});

test("numeric data vectors are not citation markers", () => {
  assert.doesNotThrow(() => assertReportCitationContract("markdown",
    "The series y_values [1, 4, 9, 16, 25] has five points.", [], true));
});

test("plain outputs, fenced examples and disabled citation capabilities remain publishable", () => {
  for (const body of ["# Results\nThe mean is 4.", "Read [local instructions](notes.md).",
    "Example:\n```md\n[Paper](https://example.org) [evidence1]\n```\n",
    "Use `[evidence1]` or ``[dbrecord1]`` as syntax examples."]) {
    assert.doesNotThrow(() => assertReportCitationContract("markdown", body, [], true));
  }
  assert.doesNotThrow(() => assertReportCitationContract("json", '{"url":"https://example.org"}', [], true));
  assert.doesNotThrow(() => assertReportCitationContract("markdown", "[Paper](https://example.org)", [], false));
});

function citationGraph(extra: Array<Record<string, unknown>>) {
  return {
    byNodeType: async () => ({
      hits: extra.map((value, index) => ({
        createdAt: "2026-01-01T00:00:00.000Z",
        excerpt: "",
        extra: value,
        id: `node-${index}`,
        label: "WebPage" as const,
      })),
    }),
  };
}

test("delivery flags report references that were neither read nor registered", async () => {
  const warnings = await unverifiedReportCitations({
    body: "Read [A](https://www.example.org/a). Unread [B](https://www.example.org/b). "
      + "A code sample `https://www.example.org/code` is not a citation.",
    graph: citationGraph([{ url: "https://example.org/a" }]),
    references: [],
    sessionId: "session-1",
  });
  assert.deepEqual(warnings, ["https://www.example.org/b"]);
});

test("delivery accepts equivalent DOI and arXiv URLs", async () => {
  const warnings = await unverifiedReportCitations({
    body: "[DOI](https://doi.org/10.1234/ABC) and [PDF](https://arxiv.org/abs/2307.01312v2) and "
      + "[Sensors](https://doi.org/10.3390/s22062173) and "
      + "[Guide](https://ardupilot.github.io/MethodicConfigurator/TUNING_GUIDE_ArduCopter.html).",
    graph: citationGraph([
      { identifier: "10.1234/abc", identifier_type: "doi", link: "10.1234/abc" },
      { url: "https://arxiv.org/html/2307.01312v2" },
      { url: "https://www.mdpi.com/1424-8220/22/6/2173" },
      { url: "https://api.semanticscholar.org/graph/v1/paper/DOI:10.3390/s22062173/full" },
      { url: "https://raw.githubusercontent.com/ArduPilot/MethodicConfigurator/master/TUNING_GUIDE_ArduCopter.md" },
    ]),
    references: [],
    sessionId: "session-1",
  });
  assert.deepEqual(warnings, []);
});

test("delivery trims report punctuation and skips an unavailable graph", async () => {
  assert.deepEqual(await unverifiedReportCitations({
    body: "见 https://doi.org/10.9999/missing）。",
    graph: citationGraph([{ url: "https://example.org/other" }]),
    references: [],
    sessionId: "session-1",
  }), ["https://doi.org/10.9999/missing"]);
  assert.deepEqual(await unverifiedReportCitations({
    body: "[A](https://example.org/a)",
    graph: { byNodeType: async () => { throw new Error("graph unavailable"); } },
    references: [],
    sessionId: "session-1",
  }), []);
});
