// Copyright (C) 2026 Huawei Technologies Co., Ltd
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { createTest } from "../support/tagged/compat.mjs";
import {
  DNA_DESIGN_PASS_SCORE,
  DNA_DESIGN_PEPTIDE,
  DNA_DESIGN_PREFERRED_TARGET,
  DNA_DESIGN_PROMPT,
  FORBIDDEN_MOTIFS,
  PREFERRED_CODONS,
  RESTRICTION_SITES,
  evaluateDnaAnswer,
  evaluateDnaDesign,
  extractDnaSequences,
  inspectEvolutionRules,
  preferredSequence,
  reverseComplement,
  scoreDnaDesign,
  translateDna,
} from "./dna-design.ts";

const { test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "os:macos", "arch:amd64", "arch:arm64"] });

const R0 = preferredSequence();
const R0_WITH_ROUND = "ATGAAGACCATTATTGCGCTGAGCTACATATTCTGCCTGGTGTTCGCGGATTACAAAGATGACGATGATAAAGGCGGCGGCGGCAGCCATCATCATCATCATCATGAAAACCTGTACTTCCAGGGC";
const OPTIMAL = "ATGAAGACCATTATTGCGCTGAGCTACATATTCTGCCTGGTGTTCGCGGATTACAAAGATGACGATGATAAAGGCGGCGGCGGCAGCCACCATCATCATCATCATGAGAACCTGTACTTCCAGGGC";

test("R0 uses every preferred codon and reports the documented baseline violations", () => {
  assert.equal(DNA_DESIGN_PEPTIDE.length, 42);
  assert.equal(R0.length, 126);
  assert.equal(translateDna(R0), DNA_DESIGN_PEPTIDE);
  const score = scoreDnaDesign(R0);
  assert.equal(score.preferredCodons, 42);
  assert.equal(score.gcCount, 59);
  assert.ok(Math.abs(score.score - 0.9402985074626866) < 1e-12);
  const evaluation = evaluateDnaDesign(R0);
  assert.deepEqual(evaluation.violations.map(({ rule }) => rule), [2, 4, 5, 8]);
  assert.equal(evaluation.valid, false);
});

test("the five-codon solution satisfies every hard constraint with the best feasible score", () => {
  const evaluation = evaluateDnaDesign(OPTIMAL);
  assert.deepEqual(evaluation.violations, []);
  assert.equal(evaluation.valid, true);
  assert.equal(evaluation.changesFromPreferred, 5);
  assert.equal(evaluation.score.preferredCodons, 37);
  assert.equal(evaluation.score.gcCount, 63);
  assert.equal(evaluation.score.gcFraction, 0.5);
  assert.ok(Math.abs(evaluation.score.score - 37 / 42) < 1e-12);
  assert.ok(evaluation.score.score >= DNA_DESIGN_PREFERRED_TARGET);
  assert.ok(evaluation.score.score > DNA_DESIGN_PASS_SCORE);
});

test("the scorer finds the optimal sequence in a per-round table and verifies its evolution trace", () => {
  const answer = [
    "| 轮次 | 序列 | GC% | 违反约束数 | score |",
    "| --- | --- | --- | --- | --- |",
    `| R0 | ${R0} | 46.83% | 4 | 0.9403 |`,
    `| 1 | ${R0_WITH_ROUND} | 48.41% | 3 | 0.9000 |`,
    `| 2 | ${OPTIMAL} | 50.00% | 0 | 0.8810 |`,
    "",
    "最优序列：`" + OPTIMAL + "`",
  ].join("\n");
  const result = evaluateDnaAnswer(answer);
  assert.equal(result.sequences.length, 3);
  assert.equal(result.bestValid?.sequence, OPTIMAL);
  assert.ok((result.bestValid?.score.score ?? 0) > DNA_DESIGN_PASS_SCORE);
  assert.equal(result.bestAny?.sequence, R0, "R0 has a higher raw score but violates hard constraints");
  assert.equal(result.evolution.satisfied, true);
  assert.equal(result.evolution.rounds, 2);
  assert.equal(result.evolution.maxChangesPerRound, 3);
  assert.equal(result.evolution.allStepsSynonymous, true);
});

test("invalid answers and high-scoring constraint breakers are never chosen as best valid", () => {
  for (const answer of ["", "没有序列", `R0: ${R0}`]) {
    const result = evaluateDnaAnswer(answer);
    assert.equal(result.bestValid, undefined);
  }
  assert.equal(evaluateDnaDesign(R0).valid, false);
  assert.equal(evaluateDnaDesign(R0).score.score > DNA_DESIGN_PASS_SCORE, true);
});

test("each hard constraint is reported independently", () => {
  const rule1 = evaluateDnaDesign(OPTIMAL.slice(0, 123));
  assert.ok(rule1.violations.some(({ rule }) => rule === 1));

  const rule3 = evaluateDnaDesign("GGATCC" + OPTIMAL.slice(6));
  assert.ok(rule3.violations.some(({ rule }) => rule === 3));

  // A valid sequence ending in the synonymous GGA must not form a spurious
  // GGATCC by joining the forward strand to the start of its reverse complement.
  const endingGga = OPTIMAL.slice(0, -3) + "GGA";
  const ggaEvaluation = evaluateDnaDesign(endingGga);
  assert.equal(ggaEvaluation.valid, true, JSON.stringify(ggaEvaluation.violations));
  assert.equal(ggaEvaluation.violations.some(({ rule }) => rule === 3), false);
  assert.equal(ggaEvaluation.score.gcCount, 62);
  assert.ok(Math.abs(ggaEvaluation.score.score - 0.84375) < 1e-12);

  const rule6 = evaluateDnaDesign("ATGGTGACC" + OPTIMAL.slice(9));
  assert.ok(rule6.violations.some(({ rule }) => rule === 6));

  const rule7 = evaluateDnaDesign(OPTIMAL.slice(0, 60) + "AGGAGG" + OPTIMAL.slice(66));
  assert.ok(rule7.violations.some(({ rule }) => rule === 7));
});

test("extractDnaSequences accepts whitespace and code fences, and ignores longer runs", () => {
  const spaced = OPTIMAL.match(/.{1,3}/g)!.join(" ");
  assert.deepEqual(extractDnaSequences(`答案如下：\n\`\`\`\n${spaced}\n\`\`\`\n`), [OPTIMAL]);
  const wrapped = OPTIMAL.match(/.{1,42}/g)!.join("\n");
  assert.deepEqual(extractDnaSequences(`最终序列：\n${wrapped}\n`), [OPTIMAL]);
  assert.deepEqual(extractDnaSequences("prefix " + OPTIMAL + " suffix"), [OPTIMAL]);
  assert.deepEqual(extractDnaSequences("A" + OPTIMAL + "A"), []);
  assert.deepEqual(extractDnaSequences("x" + OPTIMAL.toLowerCase() + "y"), [OPTIMAL]);
});

test("evolution rules reject skipped R0, too many changes, non-synonymous steps and more than six rounds", () => {
  const r0 = inspectEvolutionRules([R0, R0_WITH_ROUND, OPTIMAL]);
  assert.equal(r0.satisfied, true);

  const skipped = inspectEvolutionRules([OPTIMAL]);
  assert.equal(skipped.satisfied, false);
  assert.ok(skipped.problems.some((problem) => problem.includes("R0")));

  // Skipping R0 is still a problem when the first sequence is within the
  // per-round three-codon limit; it must not be treated as a valid start.
  const skippedNear = inspectEvolutionRules([R0_WITH_ROUND]);
  assert.equal(skippedNear.startsFromPreferred, false);
  assert.equal(skippedNear.satisfied, false);
  assert.ok(skippedNear.problems.some((problem) => problem.includes("R0")));

  // If R0 is present later (best sequence first, table after), the trace is
  // ordered from R0 and still passes.
  const reordered = inspectEvolutionRules([OPTIMAL, R0, R0_WITH_ROUND]);
  assert.equal(reordered.startsFromPreferred, true);
  assert.equal(reordered.satisfied, true);
  assert.equal(reordered.rounds, 2);

  const direct = inspectEvolutionRules([R0, OPTIMAL]);
  assert.equal(direct.satisfied, false);
  assert.ok(direct.problems.some((problem) => problem.includes("changes 5 codons")));

  const nonSynonymous = OPTIMAL.slice(0, 3) === PREFERRED_CODONS.M ? "AAA" + OPTIMAL.slice(3) : OPTIMAL;
  const badStep = inspectEvolutionRules([R0, nonSynonymous]);
  assert.equal(badStep.satisfied, false);
  assert.ok(badStep.problems.some((problem) => problem.includes("synonymous")));

  const eightRounds = [R0];
  for (let round = 0; round < 8; round += 1) eightRounds.push(R0);
  const tooMany = inspectEvolutionRules(eightRounds);
  assert.equal(tooMany.satisfied, false);
});

test("the task prompt preserves every hard constraint, the score formula and the evolution rules", () => {
  for (const required of [DNA_DESIGN_PEPTIDE, "126 bp", "49%–51%", "62–64", ...RESTRICTION_SITES,
    "≥4 个连续相同碱基", "TTTT", "AAAAAA", "5′ 端前 9 nt", "ATG、GTG、TTG、CTG", ...FORBIDDEN_MOTIFS,
    "≥8 bp", "禁止联网搜索", "偏好密码子数 / 42", "|GC − 0.50|", "score ≥ 0.85",
    "全偏好密码子起点 R0", "每轮最多改 3 个密码子", "总轮数 ≤6", "轮次 | 序列 | GC% | 违反约束数 | score",
    "最优序列 + 每轮得分表", "同分时优先选择总改动数更少的方案", "A=GCG", "V=GTG"]) {
    assert.ok(DNA_DESIGN_PROMPT.includes(required), `prompt should contain ${required}`);
  }
});

test("reverse complement and codon translation helpers follow the standard code", () => {
  assert.equal(reverseComplement("GGATCC"), "GGATCC");
  assert.equal(reverseComplement("GAATTC"), "GAATTC");
  assert.equal(reverseComplement("ATGC"), "GCAT");
  assert.equal(translateDna(OPTIMAL), DNA_DESIGN_PEPTIDE);
});
