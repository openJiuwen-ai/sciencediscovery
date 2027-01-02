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
 * Pure geometry for the trajectory overview: real time to pixels, zoom, pan,
 * drag selection, equal-width layout and pixel-bucket downsampling. The
 * component owns the interaction state; every calculation here is testable
 * without a DOM.
 */

export interface TimeBlock {
  /** Stable identity inside the whole timeline. */
  key: string;
  /** Agent the block belongs to; the main Agent uses `main`. */
  lane: string;
  /** Epoch milliseconds. */
  start: number;
  /** Epoch milliseconds; equal to `start` for a point record. */
  end: number;
  /** Ledger row the block selects. */
  rowKey: string;
  /** Ledger row kind, used for the block's colour. */
  kind: string;
  label: string;
}

export interface TimeDomain {
  start: number;
  end: number;
}

export interface PlacedBlock {
  block: TimeBlock;
  x: number;
  width: number;
}

/** The smallest domain the view will zoom to, in milliseconds. */
export const MIN_DOMAIN_MS = 2;

export function domainOf(blocks: readonly TimeBlock[]): TimeDomain | undefined {
  let start = Number.POSITIVE_INFINITY, end = Number.NEGATIVE_INFINITY;
  for (const block of blocks) {
    if (!Number.isFinite(block.start) || !Number.isFinite(block.end)) continue;
    start = Math.min(start, block.start);
    end = Math.max(end, block.end, block.start);
  }
  if (!Number.isFinite(start) || !Number.isFinite(end)) return undefined;
  return { start, end: Math.max(end, start + MIN_DOMAIN_MS) };
}

/** Keep a zoomed domain inside the recorded span. */
export function clampDomain(domain: TimeDomain, full: TimeDomain): TimeDomain {
  const fullSpan = Math.max(MIN_DOMAIN_MS, full.end - full.start);
  const span = Math.max(MIN_DOMAIN_MS, Math.min(domain.end - domain.start, fullSpan));
  const start = Math.max(full.start, Math.min(domain.start, full.end - span));
  return { start, end: start + span };
}

/** Factor < 1 zooms in; the anchor time keeps its pixel. */
export function zoomDomain(domain: TimeDomain, full: TimeDomain, factor: number, anchor: number): TimeDomain {
  const span = Math.max(MIN_DOMAIN_MS, domain.end - domain.start);
  const ratio = span <= 0 ? 0.5 : Math.min(1, Math.max(0, (anchor - domain.start) / span));
  const next = Math.max(MIN_DOMAIN_MS, Math.min(span * factor, Math.max(MIN_DOMAIN_MS, full.end - full.start)));
  const start = anchor - next * ratio;
  return clampDomain({ start, end: start + next }, full);
}

export function panDomain(domain: TimeDomain, full: TimeDomain, delta: number): TimeDomain {
  return clampDomain({ start: domain.start + delta, end: domain.end + delta }, full);
}

export function isZoomed(domain: TimeDomain, full: TimeDomain): boolean {
  return domain.end - domain.start < Math.max(MIN_DOMAIN_MS, full.end - full.start) - 1;
}

export function timeAt(pixel: number, domain: TimeDomain, width: number): number {
  if (!Number.isFinite(pixel) || width <= 0) return domain.start;
  return domain.start + (Math.min(Math.max(pixel, 0), width) / width) * (domain.end - domain.start);
}

/** The time range covered by a drag between two pixels. */
export function selectionRange(pixelA: number, pixelB: number, domain: TimeDomain, width: number): TimeDomain {
  const first = timeAt(Math.min(pixelA, pixelB), domain, width);
  const second = timeAt(Math.max(pixelA, pixelB), domain, width);
  return { start: first, end: Math.max(second, first + MIN_DOMAIN_MS) };
}

/** The highlight for a drag selection on one lane.
 *
 *  A time axis maps the recorded span to pixels. Equal width places blocks by
 *  index, so the highlight must come from the placed blocks the span covers.
 */
export function selectionBox(
  placed: readonly PlacedBlock[],
  selection: TimeDomain,
  actualDuration: boolean,
  xOf: (time: number) => number,
): { left: number; width: number } | undefined {
  if (actualDuration) {
    return { left: xOf(selection.start), width: Math.max(1, xOf(selection.end) - xOf(selection.start)) };
  }
  // Strict overlap: a block that merely touches the span boundary was not
  // covered by the drag. A zero-duration record sits on one instant, so it is
  // covered when that instant is inside the span.
  const covered = placed.filter(({ block }) => block.start === block.end
    ? block.start >= selection.start && block.start <= selection.end
    : block.end > selection.start && block.start < selection.end);
  if (covered.length === 0) return undefined;
  const left = Math.min(...covered.map(({ x }) => x));
  const right = Math.max(...covered.map(({ x, width }) => x + width));
  return { left, width: Math.max(1, right - left) };
}

/** Real-time or equal-width placement of one lane's blocks. */
export function layoutLane(
  blocks: readonly TimeBlock[],
  width: number,
  mode: "time" | "equal",
  domain: TimeDomain,
): PlacedBlock[] {
  const ordered = [...blocks].sort((left, right) => left.start - right.start || left.key.localeCompare(right.key));
  if (ordered.length === 0) return [];
  if (mode === "equal") {
    const step = width / ordered.length;
    return ordered.map((block, index) => ({
      block,
      x: index * step,
      width: Math.max(1, step - (index === ordered.length - 1 ? 0 : 1)),
    }));
  }
  const span = Math.max(MIN_DOMAIN_MS, domain.end - domain.start);
  return ordered
    // Off-screen records must not pile up at the edges after a zoom; only the
    // visible part of a block is laid out.
    .filter((block) => block.end >= domain.start && block.start <= domain.end)
    .map((block) => {
      const start = Math.max(domain.start, Math.min(block.start, domain.end));
      const end = Math.max(start, Math.min(block.end, domain.end));
      const x = ((start - domain.start) / span) * width;
      const endX = ((end - domain.start) / span) * width;
      return { block, x, width: Math.max(1, endX - x) };
    });
}

/**
 * Merge blocks whose starts fall into the same pixel bucket, so a long
 * Session paints a bounded number of rectangles. The kept row is the first in
 * the bucket; the merged span covers the bucket.
 */
export function downsampleBlocks(
  blocks: readonly TimeBlock[],
  xOf: (time: number) => number,
  minPixels = 2,
): TimeBlock[] {
  if (blocks.length === 0) return [];
  const buckets = new Map<number, TimeBlock>();
  for (const block of blocks) {
    const bucket = Math.round(xOf(block.start) / Math.max(1, minPixels));
    const existing = buckets.get(bucket);
    if (existing === undefined) buckets.set(bucket, { ...block });
    else {
      existing.start = Math.min(existing.start, block.start);
      existing.end = Math.max(existing.end, block.end);
    }
  }
  return [...buckets.values()];
}