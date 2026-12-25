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

import { useLayoutEffect, useMemo, useRef, useState } from "react";
import type { PointerEvent } from "react";

import { candidateScore, formatScore, gatePassed, nodeTone } from "../../evolve/model.js";
import type { TreeBranch } from "../../evolve/tree-expansion.js";
import { TEXT } from "../../text.js";
import { CrownGlyph } from "./glyphs.js";

const WIDTH = 178;
const HEIGHT = 68;
const STEP = WIDTH + 38;
const ROW = HEIGHT + 14;
const PAD = 18;
const MIN_SCALE = 0.85;
const MAX_SCALE = 1.5;

interface Card extends TreeBranch {
  left: number;
  top: number;
  first: number;
  last: number;
}

/** Visible branches arrive in preorder. Each leaf consumes one row. Keep a
 * wide fan's parent near its first children, even with hundreds of siblings. */
export function layoutCdrTree(branches: readonly TreeBranch[]) {
  const cards = new Map<number, Card>();
  let leaves = 0;
  let width = 0;
  for (const branch of branches) {
    const left = PAD + branch.depth * STEP;
    const top = PAD + leaves * ROW;
    cards.set(branch.candidate.nodeIndex, { ...branch, left, top, first: top, last: top });
    if (!branch.expanded || !branch.childCount) leaves++;
    width = Math.max(width, left + WIDTH + PAD);
  }

  const nodes = [...cards.values()];
  // The last descendant is visited first on the way back up the tree.
  const bottoms = new Map<number, number>();
  for (let i = nodes.length - 1; i >= 0; i--) {
    const card = nodes[i]!;
    const { nodeIndex, parentIndex } = card.candidate;
    const bottom = bottoms.get(nodeIndex) ?? card.top;
    if (parentIndex !== null && !bottoms.has(parentIndex)) bottoms.set(parentIndex, bottom);
    card.last = bottom;
    card.top += Math.min(2 * ROW, (bottom - card.top) / 2);
  }
  return { cards, nodes, width, height: PAD * 2 + Math.max(0, leaves - 1) * ROW + HEIGHT };
}

/** Centre the parent on the visible part of its own subtree. Coordinates
 * here are unscaled canvas units. A leaf has identical first and last rows. */
export function cdrCardTop(card: Card, scrollTop: number, viewportHeight: number): number {
  if (card.first === card.last || viewportHeight <= HEIGHT) return card.top;
  const first = Math.max(card.first, scrollTop);
  const last = Math.min(card.last, scrollTop + viewportHeight - HEIGHT);
  if (first <= last) return (first + last) / 2;
  return scrollTop > card.last ? card.last : card.first;
}

interface Props {
  branches: readonly TreeBranch[];
  bestIndex?: number;
  bestPath: ReadonlySet<number>;
  onLocateBest: () => void;
  population?: ReadonlySet<number>;
  selectedIndex?: number;
  onSelect: (index: number) => void;
  onToggle: (branch: TreeBranch) => void;
}

export function CdrTree({
  branches, bestIndex, bestPath, onLocateBest, population, selectedIndex, onSelect, onToggle,
}: Props) {
  const labels = TEXT.evolve.detail;
  const { cards, nodes, width, height } = useMemo(() => layoutCdrTree(branches), [branches]);
  const viewport = useRef<HTMLDivElement>(null);
  const [scale, setScale] = useState(1);
  const hasNodes = nodes.length > 0;
  const [windowY, setWindowY] = useState({ top: 0, height: 0 });
  const [hovered, setHovered] = useState<number>();
  const active = useMemo(() => {
    const path = new Set<number>();
    let at = hovered ?? selectedIndex;
    while (at !== undefined && cards.has(at)) {
      path.add(at);
      at = cards.get(at)?.candidate.parentIndex ?? undefined;
    }
    return path;
  }, [cards, hovered, selectedIndex]);
  const edges = useMemo(() => {
    // Sibling connectors share a trunk. Paint the dashed path last.
    const layer = (index: number) => bestPath.has(index) ? 2 : active.has(index) ? 1 : 0;
    return [...nodes].sort((a, b) => layer(a.candidate.nodeIndex) - layer(b.candidate.nodeIndex));
  }, [active, bestPath, nodes]);

  // Both ends of every edge use the same positions as the cards. Scrolling
  // only moves expanded parents, never the row slots or canvas dimensions.
  const positions = useMemo(() => {
    const tops = new Map<number, number>();
    for (const card of nodes) {
      tops.set(card.candidate.nodeIndex, cdrCardTop(card, windowY.top, windowY.height));
    }
    return tops;
  }, [nodes, windowY]);

  // Move only on explicit requests. A streamed update must not steal the view.
  const locate = useRef<number | undefined>(undefined);
  const collapse = useRef<{ index: number; offset: number } | null>(null);
  const reveal = useRef<number | undefined>(undefined);
  useLayoutEffect(() => {
    const box = viewport.current;
    if (!box) return;
    if (locate.current !== undefined) {
      const target = cards.get(locate.current);
      locate.current = undefined;
      if (target) {
        box.scrollLeft = (target.left + WIDTH + PAD) * scale - box.clientWidth;
        box.scrollTop = (target.top + HEIGHT / 2) * scale - box.clientHeight / 2;
      }
      return;
    }
    const anchor = collapse.current;
    if (anchor) {
      collapse.current = null;
      const parent = cards.get(anchor.index);
      if (parent) box.scrollTop = parent.top * scale - anchor.offset;
    }
    const index = reveal.current;
    if (index === undefined) return;
    reveal.current = undefined;
    const child = nodes.find((node) => node.candidate.parentIndex === index);
    if (!child) return;
    box.scrollLeft = Math.max(box.scrollLeft, (child.left + WIDTH + PAD) * scale - box.clientWidth);
    const top = (child.top - PAD) * scale;
    const bottom = (child.top + HEIGHT + PAD) * scale;
    box.scrollTop = Math.min(top, Math.max(box.scrollTop, bottom - box.clientHeight));
  }, [cards, nodes, scale]);

  useLayoutEffect(() => {
    const box = viewport.current;
    if (!box) return;
    const measure = () => {
      const top = box.scrollTop / scale;
      const height = box.clientHeight / scale;
      setWindowY((prev) => prev.top === top && prev.height === height ? prev : { top, height });
    };
    measure();
    box.addEventListener("scroll", measure, { passive: true });
    const observer = typeof ResizeObserver === "undefined" ? undefined : new ResizeObserver(measure);
    observer?.observe(box);
    return () => {
      box.removeEventListener("scroll", measure);
      observer?.disconnect();
    };
  }, [scale, hasNodes]);

  const drag = useRef<{ id: number; x: number; y: number; left: number; top: number } | null>(null);
  const moved = useRef(false);
  function pan(event: PointerEvent<HTMLDivElement>) {
    const start = drag.current;
    if (!start || event.pointerId !== start.id || !(event.buttons & 1)) return;
    const dx = event.clientX - start.x;
    const dy = event.clientY - start.y;
    if (!moved.current && Math.hypot(dx, dy) < 4) return;
    const box = event.currentTarget;
    if (!moved.current) box.setPointerCapture(event.pointerId);
    moved.current = true;
    box.scrollTo(start.left - dx, start.top - dy);
  }

  function zoom(next: number) {
    const box = viewport.current;
    if (!box) return;
    const ratio = next / scale;
    const left = box.scrollLeft * ratio;
    const top = box.scrollTop * ratio;
    setScale(next);
    requestAnimationFrame(() => box.scrollTo(left, top));
  }

  function fit() {
    const box = viewport.current;
    if (!box) return;
    setScale(Math.max(MIN_SCALE, Math.min(1, box.clientWidth / width, box.clientHeight / height)));
    box.scrollTo(0, 0);
  }

  if (!nodes.length) return <div className="evolve-tree"><p className="evolve-tree-empty">{labels.treeEmpty}</p></div>;

  return <div className="evolve-tree cdr-tree" role="group" aria-label={labels.treeAria(nodes.length)}>
    <div className="cdr-tools">
      <span>{labels.cdrTreeHint}</span>
      {bestIndex !== undefined && bestPath.has(bestIndex) ? <button type="button" className="cdr-locate"
        title={labels.bestPath} onClick={() => {
          locate.current = bestIndex;
          onLocateBest();
        }}>
        <CrownGlyph size={16} />{labels.locateBest} #{bestIndex}
      </button> : null}
      <div className="cdr-zoom">
        <button type="button" aria-label={labels.zoomOut} disabled={scale <= MIN_SCALE}
          onClick={() => zoom(Math.max(MIN_SCALE, scale - 0.1))}>−</button>
        <button type="button" title={labels.resetZoom} onClick={() => zoom(1)}>{Math.round(scale * 100)}%</button>
        <button type="button" aria-label={labels.zoomIn} disabled={scale >= MAX_SCALE}
          onClick={() => zoom(Math.min(MAX_SCALE, scale + 0.1))}>+</button>
      </div>
      <button type="button" onClick={fit}>{labels.fitTree}</button>
    </div>
    <div className="cdr-viewport" ref={viewport} onPointerDown={(event) => {
      if (event.button !== 0 || event.pointerType === "touch") return;
      const { scrollLeft, scrollTop } = event.currentTarget;
      drag.current = { id: event.pointerId, x: event.clientX, y: event.clientY, left: scrollLeft, top: scrollTop };
      moved.current = false;
    }} onPointerMove={pan} onPointerUp={() => { drag.current = null; }}
      onPointerCancel={() => { drag.current = null; }}
      onClickCapture={(event) => {
        if (moved.current && event.detail) event.stopPropagation();
      }}
    >
      <div className="cdr-canvas" style={{ width, height, zoom: scale }}>
        <svg width={width} height={height} aria-hidden="true">
          {edges.map(({ candidate, left }) => {
            const parent = candidate.parentIndex === null ? undefined : cards.get(candidate.parentIndex);
            if (!parent) return null;
            const x = parent.left + WIDTH;
            const y = positions.get(parent.candidate.nodeIndex)! + HEIGHT / 2;
            const end = positions.get(candidate.nodeIndex)! + HEIGHT / 2;
            const mid = (x + left) / 2;
            const bend = Math.sign(end - y) * 7;
            const line = bestPath.has(candidate.nodeIndex) ? "is-best-path"
              : active.has(candidate.nodeIndex) ? "is-active" : undefined;
            return <path key={candidate.nodeIndex} className={line}
              d={Math.abs(end - y) < 14 ? `M${x} ${y}L${left} ${end}` :
                `M${x} ${y}H${mid - 7}Q${mid} ${y} ${mid} ${y + bend}V${end - bend}Q${mid} ${end} ${mid + 7} ${end}H${left}`} />;
          })}
        </svg>
        {nodes.map((node) => {
          const { candidate, childCount, expanded, left } = node;
          const top = positions.get(candidate.nodeIndex)!;
          const { nodeIndex: index, running } = candidate;
          const tone = nodeTone(candidate, { bestIndex, cdr: true });
          const passed = gatePassed(candidate, true);
          const ancestor = index !== bestIndex && bestPath.has(index);
          const toggleLabel = labels.toggleBranch(index, childCount, expanded);
          const score = candidate.valid ? formatScore(candidateScore(candidate)) : "—";
          return <div key={index}
            className={`cdr-card is-${tone}${ancestor ? " is-best-path" : ""}${active.has(index) ? " is-active" : ""}`}
            style={{ left, top, width: WIDTH, height: HEIGHT }}
            onMouseEnter={() => setHovered(index)} onMouseLeave={() => setHovered(undefined)}
            onFocus={() => setHovered(index)} onBlur={() => setHovered(undefined)}
          >
            {running ? <span role="status" className="cdr-wait">{labels.pendingNode}</span> :
              <button type="button" className="cdr-detail" aria-pressed={index === selectedIndex}
                onClick={() => onSelect(index)}>
                <span className="cdr-meta">
                  <strong>#{index}</strong>
                  {ancestor || tone === "best" ? <span className={ancestor ? "cdr-path-crown" : "cdr-crown"}
                    role="img" title={ancestor ? labels.bestPath : labels.bestTag}
                    aria-label={ancestor ? labels.bestPath : labels.bestTag}>
                    <CrownGlyph size={17} />
                  </span> : null}
                  {population?.has(index) ? <span className="cdr-member" title={labels.populationAria} aria-label={labels.populationAria} /> : null}
                  {candidate.valid && passed !== undefined ? <span className="cdr-verdict">{passed ? labels.gatePassed : labels.gateFailed}</span> : null}
                </span>
                <span className="cdr-score" title={score}>{score}</span>
              </button>}
            {childCount > 0 ? <button type="button" className="cdr-toggle" aria-label={toggleLabel}
              title={toggleLabel} aria-expanded={expanded} onClick={() => {
                if (!expanded) reveal.current = index;
                else if (viewport.current) {
                  collapse.current = { index, offset: top * scale - viewport.current.scrollTop };
                }
                onToggle(node);
              }}>
              <svg width="16" height="16" viewBox="0 0 16 16" aria-hidden="true">
                <path d="m6 3 5 5-5 5" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" />
              </svg>
              {childCount}
            </button> : null}
          </div>;
        })}
      </div>
    </div>
  </div>;
}
