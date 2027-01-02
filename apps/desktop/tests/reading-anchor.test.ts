import { createTest } from "../../../test/support/tagged/compat.mjs";
const { test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64"] });
import assert from "node:assert/strict";

import { captureReadingAnchor, restoreReadingAnchor } from "../src/app/reading-anchor.js";

/** One element of a document, standing at `top` with a box 20px tall unless
 *  `bottom` says otherwise. */
interface Placed {
  top: number;
  bottom?: number;
  /** Whether the element is still in the document. */
  connected?: boolean;
}

/** A document's scrolling box whose top edge is at `edge`, holding `placed`. */
function document(placed: readonly Placed[], edge = 0, scrollTop = 0) {
  const elements = placed.map(item => ({
    isConnected: item.connected ?? true,
    getBoundingClientRect: () => ({ bottom: item.bottom ?? item.top + 20, top: item.top }),
  }));
  const root = {
    scrollTop,
    getBoundingClientRect: () => ({ top: edge }),
    querySelectorAll: () => elements,
  };
  return { elements, root };
}

test("the anchor is the element that has started closest above the top edge", () => {
  const { root } = document([{ top: 10 }, { top: 40 }, { top: 90 }], 50);
  const anchor = captureReadingAnchor(root);
  assert.ok(anchor !== undefined);
  // The edge is 10px below that element's top, and the later element has not
  // started yet, so it is not where the reader is.
  assert.equal(anchor.element.getBoundingClientRect().top, 40);
  assert.equal(anchor.offset, -10);
});

test("a document still at its top has no anchor", () => {
  const { root } = document([{ top: 16 }, { top: 60 }], 0);
  assert.equal(captureReadingAnchor(root), undefined);
});

test("of two elements that start at the same height, the later one is the anchor", () => {
  const { elements, root } = document([{ top: 30 }, { top: 30 }, { top: 70 }], 50);
  const anchor = captureReadingAnchor(root);
  assert.ok(anchor !== undefined);
  assert.equal(anchor.element, elements[1]);
});

test("an element without a box is passed over", () => {
  // An empty inline element: its top and bottom are the same number.
  const { elements, root } = document([{ top: 10, bottom: 10 }, { top: 20 }], 50);
  const anchor = captureReadingAnchor(root);
  assert.ok(anchor !== undefined);
  assert.equal(anchor.element, elements[1]);
});

test("an element out of document order does not take the place of a lower one", () => {
  // A table cell of the first row is drawn after the row's first cell but
  // starts higher than an element above it in the document.
  const { elements, root } = document([{ top: 40 }, { top: 25 }, { top: 24 }], 60);
  const anchor = captureReadingAnchor(root);
  assert.ok(anchor !== undefined);
  assert.equal(anchor.element, elements[0]);
});

test("restoring moves the scroll by the distance the element moved", () => {
  // The paragraph is the same node before and after; only its box moves.
  let top = -200;
  const element = { isConnected: true, getBoundingClientRect: () => ({ bottom: top + 20, top }) };
  const root = { scrollTop: 1000, getBoundingClientRect: () => ({ top: 0 }), querySelectorAll: () => [element] };
  const anchor = captureReadingAnchor(root);
  assert.ok(anchor !== undefined);
  assert.equal(anchor.offset, -200);
  // Wrapped at the wider width, the paragraph is 700px higher up, so the
  // document is scrolled 700px less to bring its top back to the same place.
  top = -900;
  restoreReadingAnchor(root, anchor);
  assert.equal(root.scrollTop, 300);
});

test("restoring a document that became taller scrolls on to the element", () => {
  const anchor = { element: { isConnected: true, getBoundingClientRect: () => ({ bottom: 40, top: -300 }) }, offset: -300 };
  const after = document([{ top: 1500 }], 0, 0);
  restoreReadingAnchor(after.root, { ...anchor, element: after.elements[0]! });
  assert.equal(after.root.scrollTop, 1800);
});

test("an element that left the document leaves the scroll alone", () => {
  const { elements, root } = document([{ top: -200, connected: false }], 0, 1000);
  restoreReadingAnchor(root, { element: elements[0]!, offset: -200 });
  assert.equal(root.scrollTop, 1000);
});

test("no anchor leaves the scroll alone", () => {
  const { root } = document([{ top: -200 }], 0, 1000);
  restoreReadingAnchor(root, undefined);
  assert.equal(root.scrollTop, 1000);
});

test("an element that did not move does not touch the scroll", () => {
  const before = document([{ top: -200 }], 0, 1000);
  const anchor = captureReadingAnchor(before.root);
  const after = document([{ top: -200 }], 0, 240);
  restoreReadingAnchor(after.root, { element: after.elements[0]!, offset: anchor?.offset ?? 0 });
  assert.equal(after.root.scrollTop, 240);
});
