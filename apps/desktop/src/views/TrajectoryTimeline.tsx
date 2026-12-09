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

import { useEffect, useMemo, useRef, useState } from "react";

import {
  clampDomain, domainOf, downsampleBlocks, isZoomed, layoutLane, panDomain, selectionRange,
  timeAt, zoomDomain, type TimeBlock, type TimeDomain,
} from "../app/trajectory-time-scale.js";
import { TEXT } from "../text.js";

interface Lane {
  id: string;
  label: string;
}

interface Props {
  blocks: readonly TimeBlock[];
  lanes: readonly Lane[];
  selectedRowKey?: string;
  selection?: TimeDomain;
  actualDuration: boolean;
  /** Requests before the loaded page are not on screen. */
  hasEarlier?: boolean;
  loadingEarlier?: boolean;
  onLoadEarlier?: () => void;
  onSelect(rowKey: string): void;
  onSelectionChange(range: TimeDomain | undefined): void;
}

const LABEL_WIDTH = 64;
const LANE_HEIGHT = 22;
const DRAG_THRESHOLD = 3;
const HOVER_DELAY = 500;

function clock(milliseconds: number): string {
  return new Date(milliseconds).toLocaleTimeString(TEXT.languageTag, {
    hour: "2-digit", minute: "2-digit", second: "2-digit",
  });
}

function duration(milliseconds: number): string {
  return milliseconds >= 1000 ? `${(milliseconds / 1000).toFixed(1)} s` : `${Math.round(milliseconds)} ms`;
}

/**
 * The overview strip above the ledger: one lane per Agent, real-time blocks,
 * drag to filter, wheel to zoom, right-click to clear, right-drag to pan.
 * Interaction state lives here; every calculation is in the pure module.
 */
export function TrajectoryTimeline({
  blocks, lanes, selectedRowKey, selection, actualDuration, hasEarlier = false,
  loadingEarlier = false, onLoadEarlier, onSelect, onSelectionChange,
}: Props) {
  const full = useMemo(() => domainOf(blocks), [blocks]);
  const [domain, setDomain] = useState<TimeDomain | undefined>(full);
  const [width, setWidth] = useState(600);
  const [drag, setDrag] = useState<{ from: number; to: number } | undefined>();
  const [tooltip, setTooltip] = useState<{ x: number; y: number; text: string } | undefined>();
  const container = useRef<HTMLDivElement>(null);
  const dragStart = useRef<{ x: number; domain: TimeDomain } | undefined>(undefined);
  const panStart = useRef<{ x: number; domain: TimeDomain } | undefined>(undefined);
  const moved = useRef(false);
  const hoverTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const trackWidth = Math.max(80, width - LABEL_WIDTH);

  useEffect(() => {
    if (full === undefined) { setDomain(undefined); return; }
    setDomain((current) => current === undefined ? full : clampDomain(current, full));
  }, [full]);

  useEffect(() => {
    const element = container.current;
    if (element === null) return;
    if (typeof ResizeObserver === "undefined") {
      setWidth(element.clientWidth || 600);
      return;
    }
    const observer = new ResizeObserver(() => setWidth(element.clientWidth || 600));
    observer.observe(element);
    setWidth(element.clientWidth || 600);
    return () => observer.disconnect();
  }, []);

  const pixelOf = (clientX: number): number => {
    const element = container.current;
    if (element === null || typeof element.getBoundingClientRect !== "function") return 0;
    return clientX - element.getBoundingClientRect().left - LABEL_WIDTH;
  };
  const xOf = (time: number): number => {
    if (domain === undefined) return 0;
    const span = Math.max(1, domain.end - domain.start);
    return ((time - domain.start) / span) * trackWidth;
  };

  const laneViews = useMemo(() => lanes.map((lane) => {
    const laneBlocks = blocks.filter((block) => block.lane === lane.id);
    const current = domain;
    if (current === undefined) return { lane, placed: [] };
    const prepared = actualDuration
      ? downsampleBlocks(laneBlocks.filter((block) => block.end >= current.start && block.start <= current.end), xOf, 2)
      : laneBlocks;
    return { lane, placed: layoutLane(prepared, trackWidth, actualDuration ? "time" : "equal", current) };
  }), [actualDuration, blocks, domain, lanes, trackWidth]);

  if (full === undefined || lanes.length === 0 || domain === undefined) return null;

  const endDrag = (clientX: number): void => {
    const start = dragStart.current;
    dragStart.current = undefined;
    setDrag(undefined);
    if (start === undefined || !moved.current) return;
    const from = Math.min(start.x, pixelOf(clientX)), to = Math.max(start.x, pixelOf(clientX));
    if (to - from < DRAG_THRESHOLD) return;
    if (actualDuration) {
      onSelectionChange(selectionRange(from, to, start.domain, trackWidth));
      return;
    }
    // Equal-width blocks are not a time axis, so select the blocks the drag
    // covers and use their recorded span.
    const hits = laneViews.flatMap((view) => view.placed)
      .filter((placed) => placed.x <= to && placed.x + placed.width >= from);
    if (hits.length === 0) return;
    onSelectionChange({
      start: Math.min(...hits.map((placed) => placed.block.start)),
      end: Math.max(...hits.map((placed) => placed.block.end)),
    });
  };

  return (
    <section className="trajectory-timeline" aria-label={TEXT.trajectoryView.timelineAria}>
      {hasEarlier ? (
        <div className="trajectory-timeline-header">
          <button
            aria-label={TEXT.trajectoryView.loadEarlier}
            className="trajectory-timeline-earlier"
            disabled={loadingEarlier}
            onClick={onLoadEarlier}
            title={TEXT.trajectoryView.clickToLoadEarlier}
            type="button"
          >
            …
          </button>
        </div>
      ) : null}
      <div
        className="trajectory-timeline-lanes"
        ref={container}
        onContextMenu={(event) => {
          event.preventDefault();
          // A right click that did not pan clears whatever selection the last
          // drag left behind; `moved` is reset on every pointerdown.
          if (!moved.current) onSelectionChange(undefined);
        }}
        onPointerDown={(event) => {
          moved.current = false;
          if (event.button === 2) {
            if (domain !== undefined && isZoomed(domain, full)) panStart.current = { x: pixelOf(event.clientX), domain };
            return;
          }
          if (event.button !== 0) return;
          dragStart.current = { x: pixelOf(event.clientX), domain };
        }}
        onPointerMove={(event) => {
          if (panStart.current !== undefined && domain !== undefined) {
            const delta = -(pixelOf(event.clientX) - panStart.current.x) / trackWidth * (panStart.current.domain.end - panStart.current.domain.start);
            setDomain(panDomain(panStart.current.domain, full, delta));
            moved.current = true;
            return;
          }
          const start = dragStart.current;
          if (start === undefined) return;
          const from = Math.min(start.x, pixelOf(event.clientX)), to = Math.max(start.x, pixelOf(event.clientX));
          if (to - from >= DRAG_THRESHOLD) { moved.current = true; setDrag({ from, to }); }
        }}
        onPointerUp={(event) => {
          if (panStart.current !== undefined) { panStart.current = undefined; return; }
          endDrag(event.clientX);
        }}
        onPointerLeave={() => {
          dragStart.current = undefined;
          panStart.current = undefined;
          setDrag(undefined);
          if (hoverTimer.current !== undefined) clearTimeout(hoverTimer.current);
          setTooltip(undefined);
        }}
        onWheel={(event) => {
          if (domain === undefined) return;
          event.preventDefault();
          const anchor = timeAt(pixelOf(event.clientX), domain, trackWidth);
          const factor = event.deltaY > 0 ? 1.25 : 0.8;
          setDomain(zoomDomain(domain, full, factor, anchor));
        }}
      >
        {laneViews.map(({ lane, placed }, laneIndex) => {
          // Equal width places blocks by index, so the highlight must come
          // from those blocks, not from mapping the recorded span through the
          // time scale.
          const selectionBox = selection === undefined ? undefined
            : actualDuration
              ? {
                left: xOf(selection.start),
                width: Math.max(1, xOf(selection.end) - xOf(selection.start)),
              }
              : (() => {
                const covered = placed.filter(({ block }) =>
                  block.end >= selection.start && block.start <= selection.end);
                if (covered.length === 0) return undefined;
                const left = Math.min(...covered.map(({ x }) => x));
                const right = Math.max(...covered.map(({ x, width }) => x + width));
                return { left, width: Math.max(1, right - left) };
              })();
          return (
          <div className="trajectory-timeline-lane" key={lane.id}>
            <span className="trajectory-timeline-label" title={lane.label}>{lane.label}</span>
            <div className="trajectory-timeline-track">
              {placed.map(({ block, x, width: blockWidth }) => (
                <div
                  className="trajectory-timeline-block"
                  data-kind={block.kind}
                  data-row-key={block.rowKey}
                  data-selected={block.rowKey === selectedRowKey || undefined}
                  key={block.key}
                  onClick={(event) => {
                    event.stopPropagation();
                    if (!moved.current) onSelect(block.rowKey);
                  }}
                  onPointerEnter={() => {
                    hoverTimer.current = setTimeout(() => setTooltip({
                      x, y: laneIndex * LANE_HEIGHT,
                      text: `${clock(block.start)} – ${clock(block.end)} · ${duration(Math.max(0, block.end - block.start))}`,
                    }), HOVER_DELAY);
                  }}
                  onPointerLeave={() => {
                    if (hoverTimer.current !== undefined) clearTimeout(hoverTimer.current);
                    setTooltip(undefined);
                  }}
                  style={{ left: x, width: blockWidth }}
                  title={block.label}
                />
              ))}
              {selectionBox === undefined ? null : (
                <div
                  className="trajectory-timeline-selection"
                  style={{ left: selectionBox.left, width: selectionBox.width }}
                />
              )}
              {drag === undefined ? null : (
                <div
                  className="trajectory-timeline-selection"
                  style={{ left: drag.from, width: Math.max(1, drag.to - drag.from) }}
                />
              )}
            </div>
          </div>
          );
        })}
        {tooltip === undefined ? null : (
          <div className="trajectory-timeline-tooltip" style={{ left: tooltip.x + LABEL_WIDTH, top: tooltip.y }}>
            {tooltip.text}
          </div>
        )}
      </div>
    </section>
  );
}