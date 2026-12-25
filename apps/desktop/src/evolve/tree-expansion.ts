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

import type { EvolveCandidateView } from "./model.js";

export const FOLD_THRESHOLD = 20;

// Keep a default for future branches and overrides for individual nodes.
// Closing an ancestor preserves choices made deeper in the tree.
export interface TreeExpansion {
  mode: "all" | "none" | "firstGeneration";
  overrides: ReadonlyMap<number, boolean>;
}

export function treeExpansion(mode: TreeExpansion["mode"]): TreeExpansion {
  return { mode, overrides: new Map() };
}

export function initialExpansion(count: number): TreeExpansion {
  return treeExpansion(count < FOLD_THRESHOLD ? "all" : "firstGeneration");
}

export function toggleBranch(state: TreeExpansion, node: TreeBranch): TreeExpansion {
  const overrides = new Map(state.overrides);
  overrides.set(node.candidate.nodeIndex, !node.expanded);
  return { ...state, overrides };
}

export interface TreeBranch {
  childCount: number;
  expanded: boolean;
  candidate: EvolveCandidateView;
  depth: number;
}

function isExpanded(state: TreeExpansion, index: number, depth: number): boolean {
  return state.overrides.get(index) ?? (state.mode === "all" || (state.mode === "firstGeneration" && depth === 0));
}

/** The CDR list and cards share a preorder traversal. Hidden descendants
 * occupy no rows, but their parents still show the full child count. */
export function visibleCdrBranches(
  candidates: readonly EvolveCandidateView[],
  expansion = initialExpansion(candidates.length),
): TreeBranch[] {
  const known = new Set(candidates.map((candidate) => candidate.nodeIndex));
  const children = new Map<number | null, EvolveCandidateView[]>();
  for (const candidate of [...candidates].sort((a, b) => a.nodeIndex - b.nodeIndex)) {
    const parent = candidate.parentIndex;
    const key = parent !== null && known.has(parent) ? parent : null;
    const group = children.get(key);
    if (group) group.push(candidate);
    else children.set(key, [candidate]);
  }

  const branches: TreeBranch[] = [];
  function visit(parent: number | null, depth: number) {
    for (const candidate of children.get(parent) ?? []) {
      const childCount = children.get(candidate.nodeIndex)?.length ?? 0;
      const expanded = isExpanded(expansion, candidate.nodeIndex, depth);
      branches.push({ candidate, childCount, depth, expanded });
      if (expanded && childCount) visit(candidate.nodeIndex, depth + 1);
    }
  }
  visit(null, 0);
  return branches;
}
