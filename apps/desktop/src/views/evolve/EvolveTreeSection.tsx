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

import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";

import { nodeTone, type NpuStage } from "../../evolve/model.js";
import {
  FOLD_THRESHOLD, initialExpansion, toggleBranch, treeExpansion, visibleCdrBranches,
  type TreeBranch, type TreeExpansion,
} from "../../evolve/tree-expansion.js";
import { TEXT } from "../../text.js";
import { CdrTree } from "./CdrTree.js";
import { EvolveNodeList } from "./EvolveNodeList.js";
import { EvolveTree, type EvolveTreeProps } from "./EvolveTree.js";

interface SectionProps extends EvolveTreeProps {
  lastSequence: number;
  runSequence: number;
  stage?: NpuStage;
}

export function EvolveTreeSection(props: SectionProps) {
  if (props.cdr) return <CdrTreeSection {...props} />;

  const { bestIndex, candidates, onSelect, population, selectedIndex } = props;
  const shared = { bestIndex, candidates, onSelect, population, selectedIndex };
  return <section className="evolve-section">
    <h3 className="evolve-section-title">{TEXT.evolve.detail.treeTitle}</h3>
    <div className="evolve-tree-layout">
      <EvolveNodeList {...shared} />
      <EvolveTree {...shared} />
    </div>
  </section>;
}

function CdrTreeSection({ lastSequence, runSequence, stage, ...props }: SectionProps) {
  // Historical events can arrive in chunks. Wait for the opening watermark
  // before committing to a default, then keep it across live updates.
  const [openingSequence] = useState(runSequence);
  const [expansion, setExpansion] = useState<TreeExpansion>();
  const count = props.candidates.length;
  const ready = lastSequence >= openingSequence && count > 0;
  useEffect(() => {
    if (ready && !expansion) setExpansion(initialExpansion(count));
  }, [ready, count, expansion]);

  const branches = useMemo(() => visibleCdrBranches(props.candidates, expansion), [props.candidates, expansion]);
  // Trace the complete tree, even when the winning branch is folded.
  const bestPath = useMemo(() => {
    const path = new Set<number>();
    const { bestIndex, candidates } = props;
    if (bestIndex === undefined) return path;
    const byIndex = new Map(candidates.map((node) => [node.nodeIndex, node]));
    let node = byIndex.get(bestIndex);
    if (!node || node.running || nodeTone(node, { bestIndex, cdr: true }) !== "best") return path;
    while (node && !path.has(node.nodeIndex)) {
      path.add(node.nodeIndex);
      node = node.parentIndex === null ? undefined : byIndex.get(node.parentIndex);
    }
    return path;
  }, [props.candidates, props.bestIndex]);

  const bestRow = useRef<HTMLLIElement>(null);
  const locateRow = useRef(false);
  const onLocateBest = () => {
    locateRow.current = true;
    setExpansion((current) => {
      const state = current ?? initialExpansion(count);
      const overrides = new Map(state.overrides);
      for (const index of bestPath) {
        if (index !== props.bestIndex) overrides.set(index, true);
      }
      return { ...state, overrides };
    });
  };
  useLayoutEffect(() => {
    if (!locateRow.current) return;
    locateRow.current = false;
    const row = bestRow.current;
    const list = row?.parentElement;
    if (!row || !list) return;
    list.scrollTop += row.getBoundingClientRect().top - list.getBoundingClientRect().top
      - (list.clientHeight - row.offsetHeight) / 2;
  }, [branches]);

  const grouped = count >= FOLD_THRESHOLD || branches.some((node) => node.childCount > 0);
  const onToggle = (node: TreeBranch) => {
    setExpansion((current) => toggleBranch(current ?? initialExpansion(count), node));
  };
  const labels = TEXT.evolve.detail;
  return <section className="evolve-section">
    <div className="evolve-tree-heading">
      <h3 className="evolve-section-title">{labels.treeTitle}</h3>
      {stage ? <span className="evolve-tree-stage" role="status">
        {labels.progressTitle} · {labels.treeStages[stage]}
      </span> : null}
      {grouped ? <div className="evolve-tree-actions">
        <button type="button" onClick={() => setExpansion(treeExpansion("all"))}>{labels.expandAll}</button>
        <button type="button" onClick={() => setExpansion(treeExpansion("none"))}>{labels.collapseAll}</button>
      </div> : null}
    </div>
    <div className="evolve-tree-layout">
      <EvolveNodeList {...props} bestPath={bestPath} bestRow={bestRow} branches={grouped ? branches : undefined} onToggle={onToggle} />
      <CdrTree {...props} bestPath={bestPath} onLocateBest={onLocateBest} branches={branches} onToggle={onToggle} />
    </div>
  </section>;
}
