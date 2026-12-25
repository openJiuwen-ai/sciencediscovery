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

/**
 * The same tree, read as rows.
 *
 * The tree answers "where did this come from"; the rows answer "what did it
 * score". Both are one selection, so pressing a row highlights the node and
 * opens the drawer, exactly as pressing the node does.
 *
 * Standard trees keep their original node order. CDR lists follow the
 * visible branches in preorder so that folding a row hides its descendants.
 */

import type { Ref } from "react";
import type { EvolveCandidateView } from "../../evolve/model.js";
import { candidateScore, formatScore, gatePassed, nodeTone, verdictOf } from "../../evolve/model.js";
import type { TreeBranch } from "../../evolve/tree-expansion.js";
import { TEXT } from "../../text.js";
import { CrownGlyph } from "./glyphs.js";

export interface EvolveNodeListProps {
  bestIndex?: number;
  candidates: EvolveCandidateView[];
  branches?: TreeBranch[];
  bestPath?: ReadonlySet<number>;
  bestRow?: Ref<HTMLLIElement>;
  onToggle?: (node: TreeBranch) => void;
  /** A CDR run shows the acceptance gate as its own column. */
  cdr?: boolean;
  onSelect: (index: number) => void;
  /** Nodes the population holds now; they carry a population tag. */
  population?: ReadonlySet<number>;
  selectedIndex?: number;
}

export function EvolveNodeList({
  bestIndex, bestPath, bestRow, branches, candidates, cdr = false, onSelect, onToggle, population, selectedIndex,
}: EvolveNodeListProps) {
  const rows = branches?.map((node) => node.candidate) ?? [...candidates].sort((left, right) =>
    Number(Boolean(left.running)) - Number(Boolean(right.running)) || left.nodeIndex - right.nodeIndex);
  return <div className="evolve-node-list">
    <header className="evolve-node-list-head">{TEXT.evolve.detail.nodeList}</header>
    {rows.length === 0
      ? <p className="evolve-node-list-empty">{TEXT.evolve.detail.treeEmpty}</p>
      : <ol className={branches ? "evolve-node-rows is-grouped" : "evolve-node-rows"}>
        {rows.map((candidate, at) => {
          const branch = branches?.[at];
          const indent = branch ? { paddingInlineStart: Math.min(branch.depth, 5) * 8 } : undefined;
          if (candidate.running) {
            return <li key={candidate.nodeIndex} style={indent}>
              <div aria-label={TEXT.evolve.detail.pendingNode} className="evolve-node-row is-running" role="status">
                {branch ? null : <span aria-hidden="true" className="evolve-node-rank" />}
                <span aria-hidden="true" className="evolve-node-dot" />
                <span className="evolve-node-name">
                  <span className="evolve-node-title">{TEXT.evolve.detail.pendingNode}</span>
                  <span className="evolve-node-gen">{TEXT.evolve.detail.generation(candidate.depth)}</span>
                </span>
              </div>
            </li>;
          }
          const passed = gatePassed(candidate, cdr);
          const member = population?.has(candidate.nodeIndex) === true;
          const cancelled = !cdr && verdictOf(candidate) === "cancelled";
          const score = cdr ? candidateScore(candidate) : candidate.gateScore ?? candidate.score;
          const best = cdr
            ? candidate.nodeIndex === bestIndex && passed === true && candidate.valid
            : candidate.nodeIndex === bestIndex && candidate.valid;
          // 未评估 is not 失败. A CDR row still follows the gate verdict.
          const tone = cdr
            ? nodeTone(candidate, { bestIndex, cdr })
            : cancelled
              ? "cancelled"
              : !candidate.valid
                ? "failed"
                : best
                  ? "best"
                  : candidate.gateScore === undefined ? "quiet" : "significant";
          return <li key={candidate.nodeIndex} style={indent} ref={best ? bestRow : undefined}>
            {branch && onToggle && branch.childCount > 0 ? <button
              aria-expanded={branch.expanded}
              aria-label={TEXT.evolve.detail.toggleBranch(candidate.nodeIndex, branch.childCount, branch.expanded)}
              className="evolve-node-toggle"
              onClick={() => onToggle(branch)}
              type="button"
            >
              {branch.expanded ? "−" : `+${branch.childCount}`}
            </button> : null}
            <button
              aria-pressed={candidate.nodeIndex === selectedIndex}
              className={`evolve-node-row is-${tone}${candidate.nodeIndex === selectedIndex ? " is-selected" : ""}`}
              onClick={() => onSelect(candidate.nodeIndex)}
              type="button"
            >
              {branch ? null : <span aria-hidden="true" className="evolve-node-rank">{at + 1}.</span>}
              <span aria-hidden="true" className="evolve-node-dot" />
              <span className="evolve-node-name">
                <span className="evolve-node-title">
                  {TEXT.evolve.detail.nodeTitle(candidate.nodeIndex)}
                  {best ? <span className="evolve-node-best">
                    <CrownGlyph size={13} />
                    {TEXT.evolve.detail.bestTag}
                  </span> : null}
                  {!best && bestPath?.has(candidate.nodeIndex) ? <span className="cdr-path-crown"
                    role="img" title={TEXT.evolve.detail.bestPath} aria-label={TEXT.evolve.detail.bestPath}>
                    <CrownGlyph size={16} />
                  </span> : null}
                  {member ? <span
                    aria-label={TEXT.evolve.detail.populationAria}
                    className="evolve-node-population"
                  >
                    {TEXT.evolve.detail.populationTag}
                  </span> : null}
                </span>
                <span className="evolve-node-gen">{TEXT.evolve.detail.generation(candidate.depth)}</span>
              </span>
              {cdr ? <span
                aria-label={passed === undefined ? undefined : TEXT.evolve.detail.gateAria(passed)}
                className={`evolve-node-gate is-${passed === true ? "passed" : passed === false ? "failed" : "unknown"}`}
              >
                {!candidate.valid
                  ? "-"
                  : passed === true ? TEXT.evolve.detail.gatePassed
                    : passed === false ? TEXT.evolve.detail.gateFailed : "-"}
              </span> : null}
              <span className="evolve-node-score">
                {cancelled
                  ? TEXT.evolve.inspector.notEvaluatedShort
                  : candidate.valid ? formatScore(score) : "-"}
              </span>
            </button>
          </li>;
        })}
      </ol>}
  </div>;
}
