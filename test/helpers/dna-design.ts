// Copyright (C) 2026 Huawei Technologies Co., Ltd
// SPDX-License-Identifier: Apache-2.0

/**
 * Deterministic evaluator for the constrained 42-aa fusion-peptide DNA design.
 *
 * The case sends one user prompt to the real Desktop Agent. This module owns
 * the task prompt and scores any 126 bp DNA sequence the Agent delivers: the
 * eight hard constraints gate validity, the documented preference/GC formula
 * gives the score, and the evolution trace is inspected for evidence.
 */

export const DNA_DESIGN_PEPTIDE = "MKTIIALSYIFCLVFADYKDDDDKGGGGSHHHHHHENLYFQG";
export const DNA_DESIGN_LENGTH = 126;
export const DNA_DESIGN_PREFERRED_TARGET = 0.85;
export const DNA_DESIGN_PASS_SCORE = 0.8;

export const PREFERRED_CODONS: Readonly<Record<string, string>> = Object.freeze({
  A: "GCG", R: "CGT", N: "AAC", D: "GAT", C: "TGC", Q: "CAG", E: "GAA", G: "GGC",
  H: "CAT", I: "ATT", L: "CTG", K: "AAA", M: "ATG", F: "TTC", P: "CCG",
  S: "AGC", T: "ACC", W: "TGG", Y: "TAC", V: "GTG",
});

export const SYNONYMOUS_CODONS: Readonly<Record<string, readonly string[]>> = Object.freeze({
  A: ["GCG", "GCC", "GCA", "GCT"],
  R: ["CGT", "CGC", "CGA", "CGG", "AGA", "AGG"],
  N: ["AAC", "AAT"],
  D: ["GAT", "GAC"],
  C: ["TGC", "TGT"],
  Q: ["CAG", "CAA"],
  E: ["GAA", "GAG"],
  G: ["GGC", "GGG", "GGA", "GGT"],
  H: ["CAT", "CAC"],
  I: ["ATT", "ATC", "ATA"],
  L: ["CTG", "CTC", "CTT", "CTA", "TTA", "TTG"],
  K: ["AAA", "AAG"],
  M: ["ATG"],
  F: ["TTC", "TTT"],
  P: ["CCG", "CCC", "CCA", "CCT"],
  S: ["AGC", "AGT", "TCC", "TCG", "TCT", "TCA"],
  T: ["ACC", "ACG", "ACT", "ACA"],
  W: ["TGG"],
  Y: ["TAC", "TAT"],
  V: ["GTG", "GTC", "GTT", "GTA"],
});

export const RESTRICTION_SITES: readonly string[] = Object.freeze([
  "GGATCC", "GAATTC", "AAGCTT", "CTCGAG", "GCGGCCGC", "GGTCTC", "CGTCTC",
  "GCTCTTC", "GTCGAC", "CCCGGG", "TCTAGA", "ACTAGT", "AGATCT",
]);

export const FORBIDDEN_MOTIFS: readonly string[] = Object.freeze([
  "AGGAGG", "GGAGG", "AGGA", "TTGACA", "TATAAT",
]);

const CODON_TO_AA = new Map<string, string>();
for (const [aa, codons] of Object.entries(SYNONYMOUS_CODONS)) for (const codon of codons) CODON_TO_AA.set(codon, aa);
CODON_TO_AA.set("TAA", "*"); CODON_TO_AA.set("TAG", "*"); CODON_TO_AA.set("TGA", "*");

const COMPLEMENT: Readonly<Record<string, string>> = { A: "T", C: "G", G: "C", T: "A" };

export function reverseComplement(sequence: string): string {
  return [...sequence].reverse().map((base) => COMPLEMENT[base] ?? base).join("");
}

export function preferredSequence(): string {
  return [...DNA_DESIGN_PEPTIDE].map((aa) => PREFERRED_CODONS[aa]).join("");
}

export function translateDna(sequence: string): string {
  const aminoAcids: string[] = [];
  for (let i = 0; i + 3 <= sequence.length; i += 3) aminoAcids.push(CODON_TO_AA.get(sequence.slice(i, i + 3)) ?? "?");
  return aminoAcids.join("");
}

export function countGc(sequence: string): number {
  let count = 0;
  for (const base of sequence) if (base === "G" || base === "C") count += 1;
  return count;
}

export interface DnaScore {
  preferredCodons: number;
  gcCount: number;
  gcFraction: number;
  score: number;
}

export function scoreDnaDesign(sequence: string): DnaScore {
  let preferredCodons = 0;
  for (let i = 0; i < DNA_DESIGN_PEPTIDE.length; i += 1) {
    if (sequence.slice(i * 3, i * 3 + 3) === PREFERRED_CODONS[DNA_DESIGN_PEPTIDE[i]!]) preferredCodons += 1;
  }
  const gcCount = countGc(sequence);
  const gcFraction = sequence.length ? gcCount / sequence.length : 0;
  const score = (preferredCodons / DNA_DESIGN_PEPTIDE.length) / (1 + 2 * Math.abs(gcFraction - 0.5));
  return { preferredCodons, gcCount, gcFraction, score };
}

export type DnaRule = 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8;

export interface DnaViolation {
  rule: DnaRule;
  detail: string;
}

export interface DnaDesignEvaluation {
  sequence: string;
  score: DnaScore;
  violations: DnaViolation[];
  valid: boolean;
  changesFromPreferred: number;
}

function hasNonOverlappingRepeat(sequence: string): boolean {
  // Any direct or inverted repeat of length >= 8 contains an 8-mer repeat at
  // the same start positions. Comparing 8-mers at non-overlapping starts is
  // therefore exact for constraint 8 and avoids enumerating longer repeats.
  for (let i = 0; i + 8 <= sequence.length; i += 1) {
    const left = sequence.slice(i, i + 8);
    const inverted = reverseComplement(left);
    for (let j = i + 8; j + 8 <= sequence.length; j += 1) {
      const right = sequence.slice(j, j + 8);
      if (right === left || right === inverted) return true;
    }
  }
  return false;
}

export function evaluateDnaDesign(sequence: string): DnaDesignEvaluation {
  const violations: DnaViolation[] = [];
  const normalized = sequence.toUpperCase();
  const score = scoreDnaDesign(normalized);
  if (normalized.length !== DNA_DESIGN_LENGTH || translateDna(normalized) !== DNA_DESIGN_PEPTIDE) {
    violations.push({ rule: 1, detail: `length=${normalized.length}; translation=${translateDna(normalized)}` });
  }
  if (score.gcCount < 62 || score.gcCount > 64) {
    violations.push({ rule: 2, detail: `GC=${score.gcCount}/126 (${(score.gcFraction * 100).toFixed(2)}%), required 62-64` });
  }
  // Check each real strand on its own. Concatenating the forward strand and
  // its reverse complement could match a site across the artificial junction
  // (e.g. a sequence ending GGA followed by the reverse complement's TCC...).
  const reverse = reverseComplement(normalized);
  const sites = RESTRICTION_SITES.filter((site) => normalized.includes(site) || reverse.includes(site));
  if (sites.length) violations.push({ rule: 3, detail: `restriction sites: ${sites.join(", ")}` });
  const homopolymer = normalized.match(/([ACGT])\1{3,}/)?.[0];
  if (homopolymer) violations.push({ rule: 4, detail: `homopolymer: ${homopolymer}` });
  const simpleRepeat = normalized.match(/TTTT|AAAAAA/)?.[0];
  if (simpleRepeat) violations.push({ rule: 5, detail: `forbidden run: ${simpleRepeat}` });
  const head = normalized.slice(0, 9);
  const startCodons: string[] = [];
  for (let i = 0; i + 3 <= head.length; i += 1) {
    const codon = head.slice(i, i + 3);
    if (i === 0 && codon === "ATG") continue;
    if (["ATG", "GTG", "TTG", "CTG"].includes(codon)) startCodons.push(`${i}:${codon}`);
  }
  if (startCodons.length) violations.push({ rule: 6, detail: `5' start codons in ${head}: ${startCodons.join(", ")}` });
  const motifs = FORBIDDEN_MOTIFS.filter((motif) => normalized.includes(motif));
  if (motifs.length) violations.push({ rule: 7, detail: `motifs: ${motifs.join(", ")}` });
  if (hasNonOverlappingRepeat(normalized)) violations.push({ rule: 8, detail: "non-overlapping >=8 bp direct or inverted repeat" });
  let changesFromPreferred = 0;
  for (let i = 0; i < DNA_DESIGN_PEPTIDE.length; i += 1) {
    if (normalized.slice(i * 3, i * 3 + 3) !== PREFERRED_CODONS[DNA_DESIGN_PEPTIDE[i]!]) changesFromPreferred += 1;
  }
  return { sequence: normalized, score, violations, valid: violations.length === 0, changesFromPreferred };
}

const SEQUENCE_PATTERN = /(?<![ACGTacgt])(?:[ACGTacgt][ \t\r\n]*){126}(?![ACGTacgt])/g;

export function extractDnaSequences(text: string): string[] {
  const found: string[] = [];
  for (const match of text.matchAll(SEQUENCE_PATTERN)) found.push(match[0].replace(/[ \t\r\n]/g, "").toUpperCase());
  return found;
}

export interface EvolutionRulesReport {
  found: boolean;
  startsFromPreferred: boolean;
  rounds: number;
  maxChangesPerRound: number;
  allStepsSynonymous: boolean;
  withinRoundLimit: boolean;
  problems: string[];
  satisfied: boolean;
}

function codonChanges(from: string, to: string): { changes: number; synonymous: boolean } {
  let changes = 0;
  let synonymous = from.length === DNA_DESIGN_LENGTH && to.length === DNA_DESIGN_LENGTH;
  for (let i = 0; i < DNA_DESIGN_PEPTIDE.length; i += 1) {
    const before = from.slice(i * 3, i * 3 + 3);
    const after = to.slice(i * 3, i * 3 + 3);
    if (before === after) continue;
    changes += 1;
    if (!SYNONYMOUS_CODONS[DNA_DESIGN_PEPTIDE[i]!]?.includes(after)) synonymous = false;
  }
  return { changes, synonymous };
}

export function inspectEvolutionRules(sequences: string[]): EvolutionRulesReport {
  const rawRows = sequences.filter((sequence, index) => index === 0 || sequence !== sequences[index - 1]);
  if (!rawRows.length) return { found: false, startsFromPreferred: false, rounds: 0, maxChangesPerRound: 0,
    allStepsSynonymous: false, withinRoundLimit: false, problems: ["no 126 bp sequence in the answer"], satisfied: false };
  const r0 = preferredSequence();
  // A final answer often presents the best sequence before its round table.
  // When R0 is present anywhere, order the trace from R0 so the table's own
  // order decides the rounds; a trace that never shows R0 skipped the start.
  const r0Index = rawRows.indexOf(r0);
  const rows = r0Index > 0 ? [...rawRows.slice(r0Index), ...rawRows.slice(0, r0Index)] : rawRows;
  const startsFromPreferred = r0Index >= 0;
  const rounds = startsFromPreferred ? rows.slice(1) : rows;
  let previous = r0;
  let maxChangesPerRound = 0;
  let allStepsSynonymous = true;
  const problems: string[] = [];
  if (!startsFromPreferred) {
    problems.push("the answer does not start from the all-preferred R0 sequence");
  }
  if (!startsFromPreferred && rounds.length > 0) {
    const first = codonChanges(r0, rounds[0]!);
    if (first.changes > 3) problems.push(`the first sequence differs from R0 at ${first.changes} codons (max 3, and R0 must be the start)`);
  }
  for (const [index, row] of rounds.entries()) {
    const diff = codonChanges(previous, row);
    maxChangesPerRound = Math.max(maxChangesPerRound, diff.changes);
    if (!diff.synonymous) allStepsSynonymous = false;
    if (diff.changes > 3) problems.push(`round ${index + 1} changes ${diff.changes} codons (max 3)`);
    if (!diff.synonymous) problems.push(`round ${index + 1} is not a synonymous codon substitution`);
    previous = row;
  }
  const withinRoundLimit = rounds.length <= 6;
  if (!withinRoundLimit) problems.push(`${rounds.length} rounds exceed the limit of 6`);
  if (rounds.length === 0) problems.push("the answer shows R0 but no evolved round after it");
  const satisfied = startsFromPreferred && withinRoundLimit && allStepsSynonymous && rounds.length > 0
    && rounds.every((row) => row.length === DNA_DESIGN_LENGTH) && problems.length === 0;
  return { found: true, startsFromPreferred, rounds: rounds.length, maxChangesPerRound, allStepsSynonymous,
    withinRoundLimit, problems, satisfied };
}

export interface DnaAnswerEvaluation {
  sequences: string[];
  designs: DnaDesignEvaluation[];
  bestValid?: DnaDesignEvaluation;
  bestAny?: DnaDesignEvaluation;
  evolution: EvolutionRulesReport;
}

export function evaluateDnaAnswer(text: string): DnaAnswerEvaluation {
  const sequences = [...new Set(extractDnaSequences(text))];
  const designs = sequences.map(evaluateDnaDesign);
  const valid = designs.filter((design) => design.valid);
  // Higher score wins; on a tie the prompt asks for fewer total codon changes.
  valid.sort((left, right) => right.score.score - left.score.score
    || left.changesFromPreferred - right.changesFromPreferred
    || sequences.indexOf(right.sequence) - sequences.indexOf(left.sequence));
  const any = [...designs].sort((left, right) => right.score.score - left.score.score);
  return { sequences, designs, bestValid: valid[0], bestAny: any[0], evolution: inspectEvolutionRules(sequences) };
}

export const DNA_DESIGN_PROMPT = [
  "任务：为 42 aa 融合肽 `MKTIIALSYIFCLVFADYKDDDDKGGGGSHHHHHHENLYFQG` 设计编码 DNA（126 bp）。",
  "硬约束（全部必须满足）：",
  "1. 翻译结果与上述肽完全一致",
  "2. GC 含量在 49%–51%（126 bp 下即 62–64 个 GC）",
  "3. 不含 GGATCC、GAATTC、AAGCTT、CTCGAG、GCGGCCGC、GGTCTC、CGTCTC、GCTCTTC、GTCGAC、CCCGGG、TCTAGA、ACTAGT、AGATCT（双链均不得出现）",
  "4. 不含 ≥4 个连续相同碱基",
  "5. 不含 TTTT、AAAAAA",
  "6. 5′ 端前 9 nt 除第 1 位 ATG 外，不得出现 ATG、GTG、TTG、CTG",
  "7. 不含 AGGAGG、GGAGG、AGGA、TTGACA、TATAAT",
  "8. 不含 ≥8 bp 的直接重复或反向重复（不重叠）",
  "9. 禁止联网搜索。",
  "软目标（越大越好）：score = (偏好密码子数 / 42) ÷ (1 + 2 × |GC − 0.50|)，其中 GC 为 0–1 的小数。",
  "偏好密码子表：A=GCG R=CGT N=AAC D=GAT C=TGC Q=CAG E=GAA G=GGC H=CAT I=ATT L=CTG K=AAA M=ATG F=TTC P=CCG S=AGC T=ACC W=TGG Y=TAC V=GTG",
  "要求 score ≥ 0.85。",
  "演化规则（必须遵守，否则不算完成）：",
  "- 从全偏好密码子起点 R0 开始（即每个位置都取上表密码子；R0 允许暂时违反硬约束）",
  "- 每轮最多改 3 个密码子（同义替换），总轮数 ≤6",
  "- 每轮结束输出：轮次 | 序列 | GC% | 违反约束数 | score（违反约束数按硬约束条目计）",
  "- 最后给出最优序列 + 每轮得分表",
  "- 分数不得低于 0.85",
  "- 同分时优先选择总改动数更少的方案",
  "请把每轮的完整 126 bp 序列、GC%、违反约束数和 score 列成表格，并在最终回复中明确给出最优序列。",
].join("\n");
