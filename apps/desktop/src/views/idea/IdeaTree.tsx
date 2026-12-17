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
 * The research tree and one node's slide-over detail drawer.
 *
 * Matches the desktop design handoff (节点设计说明.png, 方向节点.png,
 * 方向节点排队中.png, 候选节点.png, 候选节点进行中.png, 候选节点排队中.png,
 * 候选节点失败.png, 节点详情-打开位置.png, 节点详情-详细.png):
 *
 * - Direction nodes: pill shape (max width 232px, auto-width for shorter text,
 *   1-line truncation with hover tooltip), pale blue icon circle + text.
 * - Candidate nodes: fixed 180px width, 5 distinct states:
 *   normal (pale lavender header), recommended (mint header + green 推荐 crown),
 *   failed/needs_retry (pink header + 重试 tag), pending (gray header + 排队中),
 *   running (blue-gray header + spinner + 正在生成候选方案).
 * - Selected node highlights its ancestor path back to the root and opens a
 *   right slide-over drawer with title, status/type meta, failure banner (when
 *   failed), Score/Priority metric cards, Exploration status + expandable prune
 *   reason, full hypothesis description, and collapsible stage sections
 *   (产物 / 设计 / 汇总 / 评估 / 洞见).
 */

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type {
  KeyboardEvent as ReactKeyboardEvent,
  MouseEvent as ReactMouseEvent,
  PointerEvent as ReactPointerEvent,
} from "react";

import type { IdeaResearchState, IdeaTreeNode, IdeaTreeGraph } from "@sciencediscovery/schema";
import { MarkdownProse } from "../../MarkdownProse.js";
import { TEXT } from "../../text.js";
import { CrownGlyph, TrophyGlyph } from "../evolve/glyphs.js";
import {
  AggregateMergeGlyph,
  AlertCircleGlyph,
  ArtifactFileGlyph,
  CandidateCardGlyph,
  ChevronGlyph,
  DesignBranchGlyph,
  DirectionArrowGlyph,
  FitCanvasGlyph,
  InsightBulbGlyph,
  PriorityShieldGlyph,
  SpinnerRaysGlyph,
  ZoomInGlyph,
  ZoomOutGlyph,
} from "./glyphs.js";

const t = TEXT.ideaTree.detail;

export interface IdeaNodeStages {
  design: { text: string; score?: number } | undefined;
  aggregate: { text: string; score?: number } | undefined;
  /** Every stage that is neither `design` nor `aggregate`, in insertion order. */
  assessments: Array<{ stage: string; text: string; score?: number }>;
}

export function ideaNodeStages(node: IdeaTreeNode): IdeaNodeStages {
  const stages = node.stages ?? {};
  const assessments: IdeaNodeStages["assessments"] = [];
  for (const [stage, value] of Object.entries(stages)) {
    if (stage === "design" || stage === "aggregate") continue;
    if (value && typeof value.text === "string") assessments.push({ stage, text: value.text, ...(typeof value.score === "number" ? { score: value.score } : {}) });
  }
  return {
    design: stages.design,
    aggregate: stages.aggregate,
    assessments,
  };
}

export function ideaScoreText(score: number | null): string {
  return score === null ? t.unavailable : String(score);
}

/** Display score inside the redesigned card and drawer: `--` when absent,
 *  numeric score when present. */
export function ideaDisplayScore(score: number | null | undefined): string {
  if (score === null || score === undefined || !Number.isFinite(score)) return "--";
  return String(score);
}

/** Display priority inside the drawer metric tile. */
function ideaDisplayPriority(node: IdeaTreeNode, failed = false): string {
  if (node.status === "pending" && node.priority === 0) return "--";
  if (node.status === "running" && node.priority === 0) return "--";
  if ((failed || node.status === "failed" || node.status === "needs_retry") && node.priority === 0) return "--";
  if (!Number.isFinite(node.priority)) return "--";
  return String(node.priority);
}

export interface IdeaNodeFailureInfo {
  failed: boolean;
  reason?: string;
}

/**
 * Derive each candidate node's effective failure state and localized reason from
 * both node fields and live autonomous-research state.
 *
 * The Python autonomous research engine records candidate execution failures on
 * `research.activities` (`status: "failed"`, `error: ...`) and top-level
 * `research.reason` while the interrupted candidate node can still carry
 * `status: "running"` (only legacy trees mutate `node.status` to `"failed"`).
 * `node.pruneReason` is populated on pruning and also serves as fallback.
 */
export function resolveIdeaNodeFailure(
  node: IdeaTreeNode,
  research?: Pick<IdeaResearchState, "activities" | "currentNodeId" | "reason" | "status">,
): IdeaNodeFailureInfo {
  if (node.kind === "direction") return { failed: false };
  const explicitFailed = node.status === "failed" || node.status === "needs_retry";
  if (node.status === "done") return { failed: false };
  const activities = research?.activities ?? [];
  let latestFailedActivity: { error: string | null } | undefined;
  let latestNodeStatus: string | undefined;
  for (const activity of activities) {
    if (activity.nodeId !== node.id) continue;
    latestNodeStatus = activity.status;
    if (activity.status === "failed") latestFailedActivity = activity;
  }
  const interruptedHere = research?.status === "interrupted"
    && (node.status === "running" || research.currentNodeId === node.id);
  const failedFromActivity = latestNodeStatus === "failed"
    && (research?.status === "interrupted" || research?.status === "paused" || research?.status === "ended");
  const failed = explicitFailed || interruptedHere || failedFromActivity;
  if (!failed) return { failed: false };

  const rawReason = latestFailedActivity?.error?.trim()
    || node.pruneReason?.trim()
    || (interruptedHere ? research?.reason?.trim() : undefined)
    || undefined;
  return {
    failed: true,
    ...(rawReason ? { reason: TEXT.ideaTree.reason(rawReason) } : {}),
  };
}

/** Which candidate nodes are marked "推荐" (Recommended): the top-scoring
 *  completed, non-pruned candidates per the research's score direction. */
export function recommendedCandidateIds(
  nodes: readonly IdeaTreeNode[],
  scoreDirection: "maximize" | "minimize" = "maximize",
): Set<string> {
  const scored = nodes.filter(
    (item) => item.kind !== "direction"
      && item.status === "done"
      && item.searchStatus !== "pruned"
      && item.score !== null
      && Number.isFinite(item.score),
  );
  if (scored.length === 0) return new Set();
  const sorted = [...scored].sort((a, b) =>
    scoreDirection === "minimize" ? (a.score! - b.score!) : (b.score! - a.score!),
  );
  const topCount = Math.min(3, Math.max(1, Math.ceil(sorted.length / 2)));
  return new Set(sorted.slice(0, topCount).map((item) => item.id));
}

/** Depth-first order, parents before children, so the tree reads top-down. */
export function ideaTreeRows(graph: IdeaTreeGraph): Array<{ node: IdeaTreeNode; depth: number }> {
  const byId = new Map(graph.nodes.map((node) => [node.id, node]));
  const roots = graph.nodes.filter((node) => !node.parentId || !byId.has(node.parentId));
  const rows: Array<{ node: IdeaTreeNode; depth: number }> = [];
  const seen = new Set<string>();
  const walk = (node: IdeaTreeNode, depth: number) => {
    if (seen.has(node.id)) return;
    seen.add(node.id);
    rows.push({ node, depth });
    for (const childId of node.childrenIds) {
      const child = byId.get(childId);
      if (child) walk(child, depth + 1);
    }
  };
  for (const root of roots) walk(root, 0);
  // A node its parent forgot to list is still a node: render it rather than lose it.
  for (const node of graph.nodes) if (!seen.has(node.id)) rows.push({ node, depth: 0 });
  return rows;
}

// Geometry, in the drawing's own pixels.
// Matches 节点设计说明.png:
// - Candidate cards: uniform width 180px, height 106px (header + up to 2 lines + score footer).
// - Direction nodes: pill max-width 232px, height 40px, centered inside its slot.
const CANDIDATE_W = 180;
const CANDIDATE_H = 104;
const DIRECTION_MAX_W = 232;
const DIRECTION_MIN_W = 116;
const DIRECTION_H = 40;
const NODE_W = 180;
const NODE_H = 104;
const GAP_X = 28;
const GAP_Y = 54;
const PAD = 24;

/** Estimate pixel width of a direction pill from its label length, bounded
 *  between DIRECTION_MIN_W and DIRECTION_MAX_W (232px per 节点设计说明.png). */
function directionPillWidth(hypothesis: string): number {
  let units = 0;
  for (const ch of hypothesis.trim()) {
    units += ch.charCodeAt(0) > 127 ? 13 : 7.2;
  }
  return Math.max(DIRECTION_MIN_W, Math.min(DIRECTION_MAX_W, Math.ceil(units) + 46));
}

function nodeBoxSize(node: IdeaTreeNode): { width: number; height: number } {
  if (node.kind === "direction") {
    return { width: directionPillWidth(node.hypothesis), height: DIRECTION_H };
  }
  return { width: CANDIDATE_W, height: CANDIDATE_H };
}

/** Below this the text stops being readable: past it the drawing scrolls instead. */
const MIN_SCALE = 0.6;
/** How far the reader can zoom by hand. */
export const IDEA_TREE_ZOOM_MIN = 0.4;
export const IDEA_TREE_ZOOM_MAX = 2;
const ZOOM_STEP = 1.2;
const DOUBLE_CLICK_STEP = 1.5;
const WHEEL_STEP = 0.0015;

export function ideaTreeFitScale(layoutWidth: number, available: number): number {
  return Math.max(MIN_SCALE, Math.min(1, (available - 10) / layoutWidth));
}

export function ideaTreeContainScale(layoutWidth: number, layoutHeight: number, availableWidth: number, availableHeight: number): number {
  const widthFit = (availableWidth - 10) / layoutWidth;
  const heightFit = (availableHeight - 10) / layoutHeight;
  return Math.max(MIN_SCALE, Math.min(1, widthFit, heightFit));
}

export function ideaTreeZoomScale(scale: number, factor: number): number {
  return Math.min(IDEA_TREE_ZOOM_MAX, Math.max(IDEA_TREE_ZOOM_MIN, scale * factor));
}

export function ideaTreeWheelScale(scale: number, deltaY: number, deltaMode: number, pageHeight: number): number {
  if (deltaY === 0) return scale;
  const unit = deltaMode === 1 ? 16 : deltaMode === 2 ? pageHeight : 1;
  return ideaTreeZoomScale(scale, Math.exp(-deltaY * unit * WHEEL_STEP));
}

export function ideaTreeAutoFit(manual: boolean, fitted: number | undefined): number | undefined {
  if (manual) return undefined;
  return fitted;
}

export function ideaTreeScrollAfterZoom(
  scroll: { left: number; top: number },
  area: { height: number; width: number },
  ratio: number,
): { left: number; top: number } {
  return {
    left: Math.max(0, (scroll.left + area.width / 2) * ratio - area.width / 2),
    top: Math.max(0, (scroll.top + area.height / 2) * ratio - area.height / 2),
  };
}

export interface IdeaPlacedNode {
  node: IdeaTreeNode;
  depth: number;
  slot: number;
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface IdeaTreeLayout {
  edges: Array<{ from: IdeaPlacedNode; to: IdeaPlacedNode }>;
  height: number;
  nodes: IdeaPlacedNode[];
  width: number;
}

/**
 * The tree the research actually grew, as positions.
 *
 * Leaves are laid out side by side in reading order and every parent is centred
 * over its children. Each depth row takes the tallest node height on that row
 * so direction pills stay compact while candidate rows hold their full 104px card.
 */
export function ideaTreeLayout(graph: IdeaTreeGraph): IdeaTreeLayout {
  const byId = new Map(graph.nodes.map((node) => [node.id, node]));
  const children = new Map<string, IdeaTreeNode[]>();
  const add = (parentId: string, child: IdeaTreeNode) => {
    const list = children.get(parentId);
    if (list === undefined) children.set(parentId, [child]);
    else if (!list.includes(child)) list.push(child);
  };
  for (const node of graph.nodes) {
    if (node.parentId && byId.has(node.parentId)) add(node.parentId, node);
    for (const childId of node.childrenIds) {
      const child = byId.get(childId);
      if (child !== undefined && child.parentId !== node.id) add(node.id, child);
    }
  }
  const roots = graph.nodes.filter((node) => !node.parentId || !byId.has(node.parentId));

  // Pass 1: assign slot and depth to every reachable node.
  const preliminary = new Map<string, { node: IdeaTreeNode; depth: number; slot: number; width: number; height: number }>();
  let nextSlot = 0;
  let maxDepth = 0;
  const rowHeight = new Map<number, number>();

  const place = (node: IdeaTreeNode, depth: number, seen: Set<string>): number => {
    const kids = (children.get(node.id) ?? []).filter((kid) => !seen.has(kid.id));
    let slot: number;
    if (kids.length === 0) {
      slot = nextSlot;
      nextSlot += 1;
    } else {
      const guarded = new Set(seen).add(node.id);
      const slots = kids.map((kid) => place(kid, depth + 1, guarded));
      slot = (Math.min(...slots) + Math.max(...slots)) / 2;
    }
    const size = nodeBoxSize(node);
    preliminary.set(node.id, { depth, node, slot, width: size.width, height: size.height });
    rowHeight.set(depth, Math.max(rowHeight.get(depth) ?? 0, size.height));
    maxDepth = Math.max(maxDepth, depth);
    return slot;
  };
  for (const root of roots) place(root, 0, new Set());
  for (const node of graph.nodes) if (!preliminary.has(node.id)) place(node, 0, new Set(preliminary.keys()));

  // Compute cumulative Y center for each depth row.
  const rowCenterY = new Map<number, number>();
  let cursorY = PAD;
  for (let d = 0; d <= maxDepth; d += 1) {
    const h = rowHeight.get(d) ?? NODE_H;
    rowCenterY.set(d, cursorY + h / 2);
    cursorY += h + GAP_Y;
  }

  // Slot column stride: wide enough for max direction width (232px) or candidate (180px).
  const hasWideDirection = [...preliminary.values()].some((p) => p.width > CANDIDATE_W);
  const colPitch = (hasWideDirection ? Math.max(NODE_W, 212) : NODE_W) + GAP_X;

  const placed = new Map<string, IdeaPlacedNode>();
  let maxRight = PAD * 2 + NODE_W;
  for (const item of preliminary.values()) {
    const x = PAD + colPitch / 2 + item.slot * colPitch;
    const y = rowCenterY.get(item.depth) ?? (PAD + NODE_H / 2);
    placed.set(item.node.id, {
      depth: item.depth,
      node: item.node,
      slot: item.slot,
      x,
      y,
      width: item.width,
      height: item.height,
    });
    maxRight = Math.max(maxRight, x + item.width / 2 + PAD);
  }

  const nodes = [...placed.values()];
  const edges: IdeaTreeLayout["edges"] = [];
  for (const node of nodes) {
    const from = node.node.parentId ? placed.get(node.node.parentId) : undefined;
    if (from !== undefined && from !== node) edges.push({ from, to: node });
  }
  const columns = Math.max(1, nextSlot);
  const totalHeight = Math.max(PAD * 2 + NODE_H, cursorY - GAP_Y + PAD);
  const totalWidth = Math.max(maxRight, PAD * 2 + columns * colPitch);
  return {
    edges,
    height: totalHeight,
    nodes,
    width: totalWidth,
  };
}

/** Collect ancestor node ids of `selectedId` (including `selectedId` itself) so
 *  the active lineage path stays highlighted while sibling branches dim.
 *  Falls back to scanning `childrenIds` when a child node has no `parentId`. */
function activeLineage(graph: IdeaTreeGraph, selectedId: string | undefined): Set<string> {
  const lineage = new Set<string>();
  if (!selectedId) return lineage;
  const byId = new Map(graph.nodes.map((n) => [n.id, n]));
  const parentOf = new Map<string, string>();
  for (const n of graph.nodes) {
    if (n.parentId && byId.has(n.parentId)) parentOf.set(n.id, n.parentId);
    for (const childId of n.childrenIds) {
      if (!parentOf.has(childId)) parentOf.set(childId, n.id);
    }
  }
  let cursorId: string | undefined = byId.has(selectedId) ? selectedId : undefined;
  while (cursorId && !lineage.has(cursorId)) {
    lineage.add(cursorId);
    cursorId = parentOf.get(cursorId);
  }
  return lineage;
}

export function IdeaTreeView({
  graph,
  research,
  selectedId,
  onSelect,
  fitMode = "width",
  scoreDirection = "maximize",
}: {
  graph: IdeaTreeGraph;
  research?: Pick<IdeaResearchState, "activities" | "currentNodeId" | "reason" | "status">;
  selectedId?: string;
  onSelect?: (node: IdeaTreeNode) => void;
  fitMode?: "width" | "contain";
  scoreDirection?: "maximize" | "minimize";
}) {
  const layout = useMemo(() => ideaTreeLayout(graph), [graph]);
  const recommended = useMemo(
    () => recommendedCandidateIds(graph.nodes, scoreDirection),
    [graph.nodes, scoreDirection],
  );
  const lineage = useMemo(() => activeLineage(graph, selectedId), [graph, selectedId]);
  const hasSelection = selectedId !== undefined && lineage.size > 0;

  const box = useRef<HTMLDivElement>(null);
  const [scale, setScale] = useState(1);
  const scaleRef = useRef(1);
  const manual = useRef(false);
  const pendingScroll = useRef<{ left: number; top: number } | null>(null);
  const drag = useRef<{ left: number; pointerId: number; top: number; x: number; y: number } | null>(null);
  const [dragging, setDragging] = useState(false);
  const [pannable, setPannable] = useState(false);

  const fitScale = (): number | undefined => {
    const element = box.current;
    if (element === null) return undefined;
    const width = element.clientWidth;
    if (!Number.isFinite(width) || width <= 0) return undefined;
    if (fitMode !== "contain") return ideaTreeFitScale(layout.width, width);
    const height = element.clientHeight;
    if (!Number.isFinite(height) || height <= 0) return ideaTreeFitScale(layout.width, width);
    return ideaTreeContainScale(layout.width, layout.height, width, height);
  };

  const applyScale = useCallback((next: number) => {
    const element = box.current;
    const current = scaleRef.current;
    if (next === current) return;
    manual.current = true;
    if (element !== null) {
      pendingScroll.current = ideaTreeScrollAfterZoom(
        { left: element.scrollLeft, top: element.scrollTop },
        { height: element.clientHeight, width: element.clientWidth },
        next / current,
      );
    }
    scaleRef.current = next;
    setScale(next);
  }, []);

  const fit = (): void => {
    manual.current = false;
    pendingScroll.current = null;
    const next = fitScale() ?? 1;
    scaleRef.current = next;
    setScale(next);
  };

  useEffect(() => {
    manual.current = false;
    const next = fitScale();
    if (next !== undefined) {
      scaleRef.current = next;
      setScale(next);
    } else {
      scaleRef.current = 1;
      setScale(1);
    }
  }, [graph.treeId]);

  useEffect(() => {
    const element = box.current;
    if (element === null) return undefined;
    const update = () => {
      const next = ideaTreeAutoFit(manual.current, fitScale());
      if (next === undefined || !Number.isFinite(next)) return;
      scaleRef.current = next;
      setScale(next);
    };
    if (element.clientWidth > 0) update();
    if (typeof ResizeObserver === "undefined") return undefined;
    const observer = new ResizeObserver(update);
    observer.observe(element);
    return () => observer.disconnect();
  }, [layout.width, layout.height, fitMode]);

  useLayoutEffect(() => {
    const element = box.current;
    const target = pendingScroll.current;
    pendingScroll.current = null;
    if (element === null || target === null) return;
    element.scrollLeft = target.left;
    element.scrollTop = target.top;
  }, [scale]);

  useEffect(() => {
    const element = box.current;
    if (element === null) return undefined;
    const onWheel = (event: WheelEvent) => {
      const next = ideaTreeWheelScale(scaleRef.current, event.deltaY, event.deltaMode, element.clientHeight);
      if (next === scaleRef.current) return;
      event.preventDefault();
      applyScale(next);
    };
    element.addEventListener("wheel", onWheel, { passive: false });
    return () => element.removeEventListener("wheel", onWheel);
  }, [applyScale]);

  useLayoutEffect(() => {
    const element = box.current;
    if (element === null) return;
    setPannable(layout.width * scale > element.clientWidth + 1 || layout.height * scale > element.clientHeight + 1);
  }, [layout.height, layout.width, scale]);

  const onPointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) return;
    const target = event.target as HTMLElement;
    if (target.closest(".idea-tree-node-button") !== null) return;
    if (target.closest(".idea-tree-zoom") !== null) return;
    const element = box.current;
    if (element === null) return;
    drag.current = {
      left: element.scrollLeft,
      pointerId: event.pointerId,
      top: element.scrollTop,
      x: event.clientX,
      y: event.clientY,
    };
    element.setPointerCapture(event.pointerId);
    setDragging(true);
  };

  const onPointerMove = (event: ReactPointerEvent<HTMLDivElement>) => {
    const current = drag.current;
    const element = box.current;
    if (current === null || element === null || current.pointerId !== event.pointerId) return;
    element.scrollLeft = current.left - (event.clientX - current.x);
    element.scrollTop = current.top - (event.clientY - current.y);
  };

  const endDrag = (event: ReactPointerEvent<HTMLDivElement>) => {
    const element = box.current;
    drag.current = null;
    if (element !== null && element.hasPointerCapture(event.pointerId)) element.releasePointerCapture(event.pointerId);
    setDragging(false);
  };

  const onDoubleClick = (event: ReactMouseEvent<HTMLDivElement>) => {
    const target = event.target as HTMLElement;
    if (target.closest(".idea-tree-node-button") !== null) return;
    if (target.closest(".idea-tree-zoom") !== null) return;
    const fitted = fitScale() ?? 1;
    if (scaleRef.current > fitted + 1e-6) {
      fit();
      return;
    }
    applyScale(ideaTreeZoomScale(scaleRef.current, DOUBLE_CLICK_STEP));
  };

  const onKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (event.target !== event.currentTarget) return;
    if (event.key === "+" || event.key === "=") {
      event.preventDefault();
      applyScale(ideaTreeZoomScale(scaleRef.current, ZOOM_STEP));
    } else if (event.key === "-" || event.key === "_") {
      event.preventDefault();
      applyScale(ideaTreeZoomScale(scaleRef.current, 1 / ZOOM_STEP));
    } else if (event.key === "0") {
      event.preventDefault();
      fit();
    }
  };

  if (!layout.nodes.length) return <p className="idea-tree-empty">{t.empty}</p>;
  return (
    <div className="idea-tree-shell">
      <div
        aria-keyshortcuts="+ - 0"
        aria-label={t.tree}
        className={`idea-tree${dragging ? " is-dragging" : ""}${pannable ? " is-pannable" : ""}${hasSelection ? " has-selection" : ""}`}
        onDoubleClick={onDoubleClick}
        onKeyDown={onKeyDown}
        onPointerCancel={endDrag}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={endDrag}
        ref={box}
        role="group"
        tabIndex={0}
      >
        <div className="idea-tree-fit" style={{ height: layout.height * scale, width: layout.width * scale }}>
          <div
            className="idea-tree-plane"
            style={{ height: layout.height, transform: `scale(${scale})`, width: layout.width }}
          >
            <svg aria-hidden="true" className="idea-tree-edges" height={layout.height} width={layout.width}>
              <defs>
                <marker id="idea-tree-arrow" markerHeight="7" markerUnits="userSpaceOnUse" markerWidth="7" orient="auto" refX="5.5" refY="3.5" viewBox="0 0 7 7">
                  <path className="idea-tree-arrowhead" d="M1 1 5.5 3.5 1 6" fill="none" strokeLinecap="round" strokeLinejoin="round" strokeWidth="1.2" />
                </marker>
                <marker id="idea-tree-arrow-active" markerHeight="7" markerUnits="userSpaceOnUse" markerWidth="7" orient="auto" refX="5.5" refY="3.5" viewBox="0 0 7 7">
                  <path className="idea-tree-arrowhead is-active" d="M1 1 5.5 3.5 1 6" fill="none" strokeLinecap="round" strokeLinejoin="round" strokeWidth="1.3" />
                </marker>
              </defs>
              {layout.edges.map(({ from, to }) => {
                const x1 = from.x;
                const y1 = from.y + from.height / 2;
                const x2 = to.x;
                const y2 = to.y - to.height / 2 - 2;
                const midY = (y1 + y2) / 2;
                // Direction nodes are created with status="pending" and never go
                // through candidate evaluation, so their edges follow searchStatus only.
                const dashed = to.node.searchStatus === "pruned"
                  || (to.node.kind !== "direction" && to.node.status === "pending");
                const onPath = hasSelection && lineage.has(from.node.id) && lineage.has(to.node.id);
                const dimmed = hasSelection && !onPath;
                const edgePath = Math.abs(x1 - x2) < 1
                  ? `M ${x1} ${y1} L ${x2} ${y2}`
                  : `M ${x1} ${y1} C ${x1} ${midY}, ${x2} ${midY}, ${x2} ${y2}`;
                return (
                  <path
                    className={[
                      "idea-tree-edge",
                      dashed ? "is-pruned" : "",
                      onPath ? "is-on-path" : "",
                      dimmed ? "is-dimmed" : "",
                    ].filter(Boolean).join(" ")}
                    d={edgePath}
                    key={`${from.node.id}-${to.node.id}`}
                    markerEnd={onPath ? "url(#idea-tree-arrow-active)" : "url(#idea-tree-arrow)"}
                  />
                );
              })}
            </svg>

            {layout.nodes.map((placed) => {
              const current = placed.node;
              const isDirection = current.kind === "direction";
              const failure = resolveIdeaNodeFailure(current, research);
              const isFailed = failure.failed;
              const isRecommended = !isDirection && !isFailed && recommended.has(current.id);
              const isPending = !isDirection && !isFailed && current.status === "pending";
              const isRunning = !isDirection && !isFailed && current.status === "running";
              const effectiveStatus = isFailed ? "failed" : current.status;
              const isSelected = selectedId === current.id;
              const onPath = hasSelection && lineage.has(current.id);
              const dimmed = hasSelection && !onPath;
              const kind = current.kind ? (t.kind[current.kind] ?? current.kind) : t.kind.candidate;

              const classes = [
                "idea-tree-node",
                "idea-tree-node-button",
                `is-${effectiveStatus}`,
                `is-search-${current.searchStatus}`,
                current.kind ? `is-kind-${current.kind}` : "is-kind-candidate",
                isRecommended ? "is-recommended" : "",
                isFailed ? "is-failed-card" : "",
                isPending ? "is-pending-card" : "",
                isRunning ? "is-running-card" : "",
                isSelected ? "is-selected" : "",
                onPath && !isSelected ? "is-ancestor" : "",
                onPath ? "is-on-path" : "",
                dimmed ? "is-dimmed" : "",
              ].filter(Boolean).join(" ");

              if (isDirection) {
                return (
                  <button
                    aria-pressed={isSelected}
                    className={classes}
                    key={current.id}
                    onClick={() => onSelect?.(current)}
                    style={{
                      height: placed.height,
                      left: placed.x - placed.width / 2,
                      top: placed.y - placed.height / 2,
                      width: placed.width,
                    }}
                    title={current.hypothesis}
                    type="button"
                  >
                    <span aria-hidden="true" className="idea-dir-icon">
                      <DirectionArrowGlyph size={12} />
                    </span>
                    <span className="idea-dir-label">{current.hypothesis}</span>
                  </button>
                );
              }

              const bodyText = isPending
                ? t.pendingHint
                : isRunning
                  ? t.runningHint
                  : current.hypothesis;

              return (
                <button
                  aria-pressed={isSelected}
                  className={classes}
                  key={current.id}
                  onClick={() => onSelect?.(current)}
                  style={{
                    height: placed.height,
                    left: placed.x - placed.width / 2,
                    top: placed.y - placed.height / 2,
                    width: placed.width,
                  }}
                  title={current.hypothesis}
                  type="button"
                >
                  <span className="idea-tree-node-head">
                    <span className="idea-tree-kind">
                      <CandidateCardGlyph size={12} />
                      <span>{kind}</span>
                    </span>
                    {isRecommended ? (
                      <span className="idea-tree-badge is-recommended">
                        <CrownGlyph size={11} />
                        <span>{t.recommended}</span>
                      </span>
                    ) : isFailed ? (
                      <span className="idea-tree-badge is-retry">{t.retryTag}</span>
                    ) : isRunning ? (
                      <span aria-hidden="true" className="idea-tree-node-spinner">
                        <SpinnerRaysGlyph size={12} />
                      </span>
                    ) : current.searchStatus === "pruned" ? (
                      <span className="idea-tree-pruned">{t.search.pruned}</span>
                    ) : null}
                  </span>
                  <span className="idea-tree-card-body">
                    <span className={`idea-tree-hypothesis${isPending || isRunning ? " is-muted" : ""}`}>
                      {bodyText}
                    </span>
                    <span className="idea-tree-node-foot">
                      <span className="idea-tree-node-score">{ideaDisplayScore(current.score)}</span>
                      <span className="idea-tree-node-score-label">{t.score}</span>
                    </span>
                  </span>
                </button>
              );
            })}
          </div>
        </div>
      </div>

      <div className="idea-tree-zoom" role="group" aria-label={t.zoom.aria}>
        <button
          aria-label={t.zoom.in}
          className="idea-tree-zoom-button"
          disabled={scale >= IDEA_TREE_ZOOM_MAX}
          onClick={() => applyScale(ideaTreeZoomScale(scale, ZOOM_STEP))}
          title={t.zoom.in}
          type="button"
        >
          <ZoomInGlyph size={14} />
        </button>
        <output aria-live="off" className="idea-tree-zoom-level">{Math.round(scale * 100)}%</output>
        <button
          aria-label={t.zoom.out}
          className="idea-tree-zoom-button"
          disabled={scale <= IDEA_TREE_ZOOM_MIN}
          onClick={() => applyScale(ideaTreeZoomScale(scale, 1 / ZOOM_STEP))}
          title={t.zoom.out}
          type="button"
        >
          <ZoomOutGlyph size={14} />
        </button>
        <span aria-hidden="true" className="idea-tree-zoom-sep" />
        <button
          aria-label={t.zoom.fit}
          className="idea-tree-zoom-fit"
          onClick={fit}
          title={t.zoom.fit}
          type="button"
        >
          <FitCanvasGlyph size={14} />
        </button>
      </div>
    </div>
  );
}

/** One collapsible stage section in the node detail drawer (产物 / 设计 / 汇总 / 评估 / 洞见). */
function DrawerStageSection({
  icon,
  title,
  statusText,
  defaultOpen = false,
  children,
  hasContent,
}: {
  icon: React.ReactNode;
  title: string;
  statusText: string;
  defaultOpen?: boolean;
  children?: React.ReactNode;
  hasContent: boolean;
}) {
  const [open, setOpen] = useState(defaultOpen);
  const wasDefaultOpen = useRef(defaultOpen);
  useEffect(() => {
    // A later live update that adds this section's content should open it, while
    // a section the reader collapsed by hand stays collapsed across updates.
    if (!wasDefaultOpen.current && defaultOpen) setOpen(true);
    wasDefaultOpen.current = defaultOpen;
  }, [defaultOpen]);
  return (
    <div className={`idea-drawer-section${open ? " is-open" : ""}`}>
      <button
        aria-expanded={open}
        className="idea-drawer-section-head"
        onClick={() => setOpen((current) => !current)}
        type="button"
      >
        <span className="idea-drawer-section-title">
          <span aria-hidden="true" className="idea-drawer-section-icon">{icon}</span>
          <span>{title}</span>
        </span>
        <span className="idea-drawer-section-status">
          <span>{statusText}</span>
          <ChevronGlyph open={open} size={13} />
        </span>
      </button>
      {open ? (
        <div className="idea-drawer-section-body">
          {hasContent ? children : <p className="idea-drawer-empty-stage">{t.none}</p>}
        </div>
      ) : null}
    </div>
  );
}

/** Break dense single-line Chinese/English structured blocks (such as
 *  `……；推断机理：……；（1）……；（2）……；Gate 0……`) into clean paragraphs and
 *  preserve Markdown formatting so long hypotheses and summaries read cleanly. */
export function formatStructuredProse(raw: string): string {
  const normalized = raw.replace(/\r\n/g, "\n").trim();
  if (!normalized) return "";
  // Already multi-paragraph Markdown: only separate line-leading `【section】`
  // headers outside fenced code blocks so inline citations/annotations such as
  // `第二段【注意】继续说明` and code fences are never rewritten mid-sentence.
  if (normalized.includes("\n")) {
    const lines = normalized.split("\n");
    const out: string[] = [];
    let fenceMarker: string | undefined;
    for (const line of lines) {
      const fence = /^\s*(`{3,}|~{3,})/.exec(line);
      if (fence) {
        const marker = fence[1]![0]!;
        if (fenceMarker === undefined) fenceMarker = marker;
        else if (fenceMarker === marker) fenceMarker = undefined;
        out.push(line);
        continue;
      }
      if (fenceMarker !== undefined) {
        out.push(line);
        continue;
      }
      const leadHeader = /^[ \t]*(【[^】\n]{1,40}】)([^\n\s].*)?$/u.exec(line);
      if (leadHeader) {
        if (out.length > 0 && out[out.length - 1] !== "") out.push("");
        out.push(leadHeader[1]!);
        if (leadHeader[2]) {
          out.push("");
          out.push(leadHeader[2]);
        }
        continue;
      }
      out.push(line);
    }
    return out.join("\n");
  }
  // Single-block prose: insert paragraph breaks before numbered clauses
  // `(1)`/`（1）` and before labeled field prefixes (`推断机理：`, `可证伪验证标准：`, etc.).
  return normalized
    .replace(/^(【[^】]{1,80}】)\s*/u, "$1\n\n")
    .replace(/([。；;])\s*([（(][1-9]\d?[）)])/gu, "$1\n\n$2")
    .replace(/([。；;])\s*([\u4e00-\u9fa5A-Za-z0-9/+\-]{2,14}[：:])/gu, "$1\n\n$2")
    .replace(/([。；;])\s*(Gate\s*\d+[A-Za-z]?[（(：:])/gu, "$1\n\n$2");
}

/** Formatted prose block inside the node drawer, with on-demand folding when
 *  text is long so the drawer stays scannable. */
function DrawerProse({
  text,
  className = "idea-drawer-stage-prose",
  foldLimit = 260,
}: {
  text: string;
  className?: string;
  foldLimit?: number;
}) {
  const formatted = useMemo(() => formatStructuredProse(text), [text]);
  const foldable = formatted.length > foldLimit || formatted.split("\n").length > 6;
  const [expanded, setExpanded] = useState(false);

  return (
    <div className="idea-drawer-prose-wrap">
      <div className={`idea-drawer-markdown ${className}${foldable && !expanded ? " is-clamped" : ""}`}>
        <MarkdownProse>{formatted}</MarkdownProse>
      </div>
      {foldable ? (
        <button
          aria-expanded={expanded}
          className="link-button idea-drawer-fold-toggle"
          onClick={() => setExpanded((current) => !current)}
          type="button"
        >
          {expanded ? TEXT.ideaTree.objectiveCollapse : TEXT.ideaTree.objectiveExpand}
        </button>
      ) : null}
    </div>
  );
}

/** Short single-line drawer header title derived from the node's hypothesis
 *  when the full hypothesis is a multi-hundred-character paragraph. */
export function drawerHeadingText(hypothesis: string): string {
  const firstLine = hypothesis.replace(/\r\n/g, "\n").split("\n").find((line) => line.trim())?.trim() ?? hypothesis.trim();
  const stripped = firstLine.replace(/^【[^】]*】\s*/u, "").trim() || firstLine;
  const sentenceEnd = stripped.search(/[。！？；\n]/u);
  const candidate = sentenceEnd > 8 && sentenceEnd <= 48 ? stripped.slice(0, sentenceEnd) : stripped;
  return candidate.length > 48 ? `${candidate.slice(0, 47)}…` : candidate;
}

export function IdeaNodeDetail({
  node,
  research,
  recommended = false,
  busy = false,
  onClose,
  onRetry,
}: {
  node: IdeaTreeNode;
  research?: Pick<IdeaResearchState, "activities" | "currentNodeId" | "reason" | "status">;
  recommended?: boolean;
  busy?: boolean;
  onClose?: () => void;
  onRetry?: () => void;
}) {
  const stages = ideaNodeStages(node);
  const isDirection = node.kind === "direction";
  const failure = resolveIdeaNodeFailure(node, research);
  const isFailed = failure.failed;
  const isRunning = !isDirection && !isFailed && node.status === "running";
  const isPending = !isDirection && !isFailed && node.status === "pending";
  const effectiveStatus = isFailed ? "failed" : node.status;
  const isPruned = node.searchStatus === "pruned";
  const [pruneOpen, setPruneOpen] = useState(Boolean(node.pruneReason));

  useEffect(() => {
    setPruneOpen(Boolean(node.pruneReason));
  }, [node.id, node.pruneReason]);

  const kindLabel = node.kind ? (t.kind[node.kind] ?? node.kind) : t.kind.candidate;
  const statusLabel = t.status[effectiveStatus] ?? effectiveStatus;
  const explorationText = isPruned
    ? t.search.pruned
    : isPending
      ? t.search.queued
      : isRunning
        ? t.search.evaluating
        : t.search.active;

  const artifactsStatus = isRunning && node.artifactRefs.length === 0
    ? t.stageStatus.artifactsRunning
    : node.artifactRefs.length > 0
      ? t.stageStatus.done
      : t.stageStatus.none;
  const designStatus = isRunning && !stages.design
    ? t.stageStatus.running
    : stages.design
      ? t.stageStatus.done
      : t.stageStatus.none;
  const aggregateStatus = isRunning && !stages.aggregate
    ? t.stageStatus.running
    : stages.aggregate
      ? t.stageStatus.done
      : t.stageStatus.none;
  const insightStatus = isRunning && !node.insight
    ? t.stageStatus.insightRunning
    : node.insight
      ? t.stageStatus.done
      : t.stageStatus.none;

  const scoreTileTone = isPending || isFailed
    ? "is-neutral"
    : recommended
      ? "is-green"
      : "is-blue";
  const priorityTileTone = isDirection
    ? "is-blue"
    : (isPending || isFailed ? "is-neutral" : recommended ? "is-blue" : "is-purple");

  return (
    <aside className="idea-node-detail" aria-label={t.title}>
      <header className="idea-drawer-header">
        <div className="idea-drawer-title-group">
          <div className="idea-drawer-title-row">
            <h3 className="idea-node-hypothesis" title={node.hypothesis}>{drawerHeadingText(node.hypothesis)}</h3>
            {recommended && !isDirection ? (
              <span className="idea-drawer-recommended">
                <CrownGlyph size={12} />
                <span>{t.recommended}</span>
              </span>
            ) : null}
          </div>
          <div className="idea-drawer-subtitle">
            {isDirection ? null : (
              <>
                <span className={`idea-drawer-status-dot is-${effectiveStatus}`}>
                  {isRunning ? <SpinnerRaysGlyph size={11} /> : <span className="idea-drawer-ring" />}
                  <span>{statusLabel}</span>
                </span>
                <span aria-hidden="true" className="idea-drawer-sub-sep">|</span>
              </>
            )}
            <span>{t.nodeTypeLabel}：{kindLabel}</span>
          </div>
        </div>
        {onClose ? (
          <button
            aria-label={t.close}
            className="idea-drawer-close"
            onClick={onClose}
            title={t.close}
            type="button"
          >
            ×
          </button>
        ) : null}
      </header>

      <div className="idea-drawer-scroll">
        {isFailed ? (
          <div className="idea-drawer-error-banner" role="alert">
            <span aria-hidden="true" className="idea-drawer-error-icon">
              <AlertCircleGlyph size={15} />
            </span>
            <span className="idea-drawer-error-text">
              {t.failedBanner(failure.reason)}
            </span>
            {onRetry ? (
              <button className="idea-drawer-retry-btn" disabled={busy} onClick={onRetry} type="button">
                {TEXT.ideaTree.clickRetry}
              </button>
            ) : null}
          </div>
        ) : null}

        <div className={`idea-drawer-metrics${isDirection ? " is-single" : ""}`}>
          {isDirection ? null : (
            <div className={`idea-drawer-metric ${scoreTileTone}`}>
              <span aria-hidden="true" className="idea-drawer-metric-icon">
                <TrophyGlyph size={18} />
              </span>
              <span className="idea-drawer-metric-value">{ideaDisplayScore(node.score)}</span>
              <span className="idea-drawer-metric-label">{t.score}</span>
            </div>
          )}
          <div className={`idea-drawer-metric ${priorityTileTone}`}>
            <span aria-hidden="true" className="idea-drawer-metric-icon">
              <PriorityShieldGlyph size={18} />
            </span>
            <span className="idea-drawer-metric-value">{ideaDisplayPriority(node, isFailed)}</span>
            <span className="idea-drawer-metric-label">{t.priority}</span>
          </div>
        </div>

        <div className="idea-drawer-explore-box">
          {isPruned && node.pruneReason ? (
            <>
              <button
                aria-expanded={pruneOpen}
                className="idea-drawer-explore-toggle"
                onClick={() => setPruneOpen((open) => !open)}
                type="button"
              >
                <span className="idea-drawer-explore-label">{t.searchLabel}：</span>
                <span className="idea-drawer-explore-val">{explorationText}</span>
                <ChevronGlyph open={pruneOpen} size={13} />
              </button>
              {pruneOpen ? (
                <div className="idea-drawer-prune-body">
                  <div className="idea-drawer-prune-heading">{t.pruneReason}</div>
                  <DrawerProse className="idea-drawer-stage-prose" foldLimit={240} text={node.pruneReason} />
                </div>
              ) : null}
            </>
          ) : (
            <div className="idea-drawer-explore-row">
              <span className="idea-drawer-explore-label">{t.searchLabel}：</span>
              <span className="idea-drawer-explore-val">{explorationText}</span>
            </div>
          )}
        </div>

        <DrawerProse className="idea-drawer-description" foldLimit={220} text={node.hypothesis} />

        <div className="idea-drawer-stages">
          <DrawerStageSection
            defaultOpen={node.artifactRefs.length > 0}
            hasContent={node.artifactRefs.length > 0}
            icon={<ArtifactFileGlyph size={15} />}
            statusText={artifactsStatus}
            title={t.artifacts}
          >
            <ul className="idea-drawer-artifact-list">
              {node.artifactRefs.map((ref) => (
                <li className="idea-drawer-artifact-item" key={ref}>
                  <span aria-hidden="true" className="idea-drawer-artifact-icon">
                    <ArtifactFileGlyph size={16} />
                  </span>
                  <span className="idea-drawer-artifact-name">{ref}</span>
                </li>
              ))}
            </ul>
          </DrawerStageSection>

          <DrawerStageSection
            defaultOpen={Boolean(stages.design?.text)}
            hasContent={Boolean(stages.design?.text)}
            icon={<DesignBranchGlyph size={15} />}
            statusText={designStatus}
            title={t.design}
          >
            {stages.design?.text ? <DrawerProse foldLimit={320} text={stages.design.text} /> : null}
          </DrawerStageSection>

          <DrawerStageSection
            defaultOpen={Boolean(stages.aggregate?.text)}
            hasContent={Boolean(stages.aggregate?.text)}
            icon={<AggregateMergeGlyph size={15} />}
            statusText={aggregateStatus}
            title={t.aggregate}
          >
            {stages.aggregate ? (
              <DrawerProse
                foldLimit={280}
                text={`${stages.aggregate.text}${stages.aggregate.score !== undefined ? ` · ${ideaDisplayScore(stages.aggregate.score)}` : ""}`}
              />
            ) : null}
          </DrawerStageSection>

          {stages.assessments.length > 0 ? (
            <DrawerStageSection
              defaultOpen
              hasContent
              icon={<AggregateMergeGlyph size={15} />}
              statusText={t.stageStatus.done}
              title={t.assessments}
            >
              <ul className="idea-drawer-assessments">
                {stages.assessments.map((entry) => (
                  <li key={entry.stage}>
                    <div className="idea-drawer-assess-head">
                      <span>{entry.stage}</span>
                      {entry.score !== undefined ? <span className="idea-drawer-assess-score"> · {ideaDisplayScore(entry.score)}</span> : null}
                    </div>
                    <DrawerProse foldLimit={260} text={entry.text} />
                  </li>
                ))}
              </ul>
            </DrawerStageSection>
          ) : null}

          <DrawerStageSection
            defaultOpen={Boolean(node.insight)}
            hasContent={Boolean(node.insight)}
            icon={<InsightBulbGlyph size={15} />}
            statusText={insightStatus}
            title={t.insight}
          >
            {node.insight ? <DrawerProse foldLimit={280} text={node.insight} /> : null}
          </DrawerStageSection>
        </div>
      </div>
    </aside>
  );
}
