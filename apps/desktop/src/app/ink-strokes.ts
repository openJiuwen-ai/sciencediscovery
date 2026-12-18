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
 * The sketchpad's strokes, kept apart from the view because the test
 * environment has no DOM: what a pointer sample becomes, where a long stroke
 * is cut, what undo takes away, what is too much to send, and how wide the
 * pen draws at a pressure.
 *
 * A stroke is the reading library's own shape: points of
 * [x, y, pressure, tiltX, tiltY, dt] in CSS px of the pad, origin at its top
 * left, independent of the screen's pixel ratio; dt is ms since the stroke
 * began, `t0` the wall-clock ms it began at.
 */

import {
  INK_MAX_POINTS,
  INK_MAX_POINTS_PER_STROKE,
  INK_MAX_STROKES,
  type InkPoint,
  type InkStroke,
} from "@sciencediscovery/schema";

/** A mouse reports no pressure; it draws as a pen pressed halfway. */
export const MOUSE_PRESSURE = 0.5;
/** The pen's width at full pressure, and how much a light touch thins it:
 *  the constants the reading library renders strokes with. */
export const PEN_SIZE = 6;
export const PEN_THINNING = 0.6;

/** What the pad reads of one pointer event (or one of its coalesced samples). */
export interface PointerSample {
  pointerId: number;
  pointerType: string;
  pressure: number;
  tiltX: number;
  tiltY: number;
  /** The event's timeStamp, ms. */
  timeStamp: number;
  /** Position in CSS px relative to the pad's top-left corner. */
  x: number;
  y: number;
}

/** A stroke being drawn: its record, and the event time its dt counts from. */
export interface LiveStroke {
  stroke: InkStroke;
  startStamp: number;
}

const round = (value: number, places: number) => {
  const scale = 10 ** places;
  return Math.round(value * scale) / scale;
};

export function pressureOf(sample: Pick<PointerSample, "pointerType" | "pressure">): number {
  if (sample.pointerType === "mouse") return MOUSE_PRESSURE;
  const pressure = Number.isFinite(sample.pressure) ? sample.pressure : MOUSE_PRESSURE;
  // A touch or pen that reports 0 while pressed has no pressure sensor.
  return round(Math.min(1, Math.max(0, pressure || MOUSE_PRESSURE)), 3);
}

function pointOf(sample: PointerSample, startStamp: number): InkPoint {
  return [
    round(sample.x, 2),
    round(sample.y, 2),
    pressureOf(sample),
    Math.round(sample.tiltX || 0),
    Math.round(sample.tiltY || 0),
    Math.max(0, Math.round(sample.timeStamp - startStamp)),
  ];
}

export function beginStroke(sample: PointerSample, id: string, now: number): LiveStroke {
  return {
    startStamp: sample.timeStamp,
    stroke: { id, points: [pointOf(sample, sample.timeStamp)], pointerId: sample.pointerId, pointerType: sample.pointerType, t0: now },
  };
}

/**
 * Add the samples of one move. A stroke that reaches the per-stroke ceiling is
 * finished and continued in a new one from its last point, as the reading
 * library expects of a long stroke; the finished ones come back in `done`.
 */
export function extendStroke(
  live: LiveStroke,
  samples: readonly PointerSample[],
  nextId: () => string,
): { done: InkStroke[]; live: LiveStroke } {
  const done: InkStroke[] = [];
  let current = live;
  for (const sample of samples) {
    if (current.stroke.points.length >= INK_MAX_POINTS_PER_STROKE) {
      done.push(current.stroke);
      const last = current.stroke.points.at(-1)!;
      const startStamp = current.startStamp + last[5];
      current = {
        startStamp,
        stroke: { ...current.stroke, id: nextId(), points: [[last[0], last[1], last[2], last[3], last[4], 0]], t0: current.stroke.t0 + last[5] },
      };
    }
    current.stroke.points.push(pointOf(sample, current.startStamp));
  }
  return { done, live: current };
}

/** Undo takes the last stroke away. */
export function undo(strokes: readonly InkStroke[]): InkStroke[] {
  return strokes.slice(0, -1);
}

export function pointCount(strokes: readonly InkStroke[]): number {
  return strokes.reduce((total, stroke) => total + stroke.points.length, 0);
}

/** Whether the pad may take another stroke: the request it sends stays within what the server reads. */
export function hasRoom(strokes: readonly InkStroke[]): boolean {
  return strokes.length < INK_MAX_STROKES && pointCount(strokes) < INK_MAX_POINTS - INK_MAX_POINTS_PER_STROKE;
}

/** The pen's width at a pressure. */
export function widthFor(pressure: number, size = PEN_SIZE, thinning = PEN_THINNING): number {
  const p = Math.min(Math.max(pressure, 0), 1);
  return size * (1 - thinning * (1 - p));
}

/**
 * Where a stroke is drawn on the canvas: round-capped segments from point to
 * point, each as wide as the pressure at its end. A single point is a dot.
 */
export function segments(stroke: InkStroke): Array<{ from: [number, number]; to: [number, number]; width: number }> {
  const points = stroke.points;
  if (points.length === 1) {
    const [x, y, pressure] = points[0]!;
    return [{ from: [x, y], to: [x, y], width: widthFor(pressure) }];
  }
  const out = [];
  for (let index = 1; index < points.length; index += 1) {
    const a = points[index - 1]!, b = points[index]!;
    out.push({ from: [a[0], a[1]] as [number, number], to: [b[0], b[1]] as [number, number], width: widthFor(b[2]) });
  }
  return out;
}

/** The strokes the eraser end of a pen touches at a point, by their ids. */
export function strokesAt(strokes: readonly InkStroke[], x: number, y: number, radius: number): string[] {
  const near = (px: number, py: number, ax: number, ay: number, bx: number, by: number) => {
    const dx = bx - ax, dy = by - ay;
    const length = dx * dx + dy * dy;
    const t = length ? Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / length)) : 0;
    const cx = ax + t * dx - px, cy = ay + t * dy - py;
    return cx * cx + cy * cy <= radius * radius;
  };
  return strokes.filter((stroke) => stroke.points.some((point, index) => {
    const previous = stroke.points[index - 1] ?? point;
    return near(x, y, previous[0], previous[1], point[0], point[1]);
  })).map((stroke) => stroke.id);
}

/** Text inserted into the composer's draft after what is already there. */
export function appendToDraft(draft: string, inserted: string): string {
  const addition = inserted.trim();
  if (!addition) return draft;
  if (!draft.trim()) return addition;
  return `${draft.replace(/\s+$/, "")}\n\n${addition}`;
}

/**
 * A drawing is dropped from the pad once its image is attached. `uploaded` is
 * what the upload answered: nothing (it does not say) or a promise of whether
 * the file landed. A refused or failed upload leaves the drawing, so that it
 * can be inserted again.
 */
export function dropWhenAttached(uploaded: void | Promise<boolean | void>, drop: () => void): void {
  void Promise.resolve(uploaded).then((landed) => { if (landed !== false) drop(); }, () => undefined);
}

/**
 * What a reading puts into the message: the text as read (LaTeX between `$`,
 * a drawing described in words); then, when the person kept them, the items,
 * one line each with its kind. `kindLabel` names a kind as the interface shows
 * it, so the message says what the pad's list said; without it a kind is the
 * library's own word, capitalised.
 */
export function readingText(
  reading: { items?: ReadonlyArray<{ kind: string; text: string }>; kind?: string; text?: string },
  options: { body?: string; kindLabel?: (kind: string) => string; withItems?: boolean } = {},
): string {
  const body = (options.body ?? reading.text ?? "").trim();
  const items = options.withItems ? (reading.items ?? []) : [];
  const label = options.kindLabel ?? ((kind: string) => `${kind.charAt(0).toUpperCase()}${kind.slice(1)}`);
  const lines = items.map((item) => `- ${label(item.kind)}: ${item.text.trim()}`);
  return [body, lines.join("\n")].filter(Boolean).join("\n\n");
}
