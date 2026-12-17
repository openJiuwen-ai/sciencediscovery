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
 * Where the reader has got to in a document, as a fact about its content
 * rather than about its scroll offset.
 *
 * A scroll offset counts pixels, and a change of width changes how many
 * pixels a document takes: every line is wrapped again. The same offset then
 * names a different place, or none at all once it is past the new end. So the
 * position is kept as the element that has started closest above the top edge
 * of the scrolling box, and how far that edge is below the element's own top.
 * After the width has changed, the document is scrolled until the element is
 * back at that distance.
 *
 * Only the members these functions read are asked for, so the rule can be
 * exercised without a DOM.
 */

/** An element with a layout box. */
export interface ReadingElement {
  getBoundingClientRect(): { readonly top: number; readonly bottom: number };
  /** Whether the element is still in the document. */
  readonly isConnected: boolean;
}

/** The box a document scrolls in, and the elements inside it. */
export interface ReadingScroller<Element extends ReadingElement = ReadingElement> {
  getBoundingClientRect(): { readonly top: number };
  /** The scroll offset, which restoring a position moves. */
  scrollTop: number;
  querySelectorAll(selector: string): Iterable<Element>;
}

/** One place in a document: an element, and the top edge's distance below it. */
export interface ReadingAnchor<Element extends ReadingElement = ReadingElement> {
  readonly element: Element;
  /** Not positive: the element has started at or above the top edge. */
  readonly offset: number;
}

/**
 * Record where the reader is.
 * @param root - the document's scrolling box.
 * @returns the element that has started closest above the top edge and the
 *  offset to keep, or undefined when nothing has scrolled past the edge yet.
 */
export function captureReadingAnchor<Element extends ReadingElement>(
  root: ReadingScroller<Element>,
): ReadingAnchor<Element> | undefined {
  const edge = root.getBoundingClientRect().top;
  let anchor: ReadingAnchor<Element> | undefined;
  let top = Number.NEGATIVE_INFINITY;
  for (const element of root.querySelectorAll("*")) {
    const box = element.getBoundingClientRect();
    // An element without a box (hidden, or empty) has nowhere to return to.
    if (box.bottom === box.top || box.top > edge || box.top < top) continue;
    top = box.top;
    anchor = { element, offset: box.top - edge };
  }
  return anchor;
}

/**
 * Scroll the document to the place that was recorded, in the layout it has now.
 * @param root - the document's scrolling box.
 * @param anchor - a position from {@link captureReadingAnchor}, or undefined
 *  for the top of the document, which a rewrap does not move.
 */
export function restoreReadingAnchor<Element extends ReadingElement>(
  root: ReadingScroller<Element>,
  anchor: ReadingAnchor<Element> | undefined,
): void {
  if (anchor === undefined || !anchor.element.isConnected) return;
  const box = anchor.element.getBoundingClientRect();
  const shift = box.top - root.getBoundingClientRect().top - anchor.offset;
  if (shift !== 0) root.scrollTop += shift;
}
