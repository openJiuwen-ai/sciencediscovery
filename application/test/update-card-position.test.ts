// Issue #2546 (2): the update card moves from the bottom-left corner to right
// above the user avatar at the bottom of the desktop rail.
//
// Two halves:
//  - the pure arithmetic (cardBottomPx) — every edge case without a browser;
//  - a static contract over preload.ts, because the failure this guards
//    against is DRIFT: the card's position only works while the overlay keeps
//    measuring the SPA's real DOM (`.rail-foot` / `.rail-user-avatar`) instead
//    of reading SPA CSS variables, and keeps `left: 16px` and the bottom: 16px
//    fallback. A refactor that "simplifies" the position back to a constant
//    would pass a pure-function test and still move the card back to the corner.
//
// The source strings are read from the file, not restated, so the assertions
// follow the real code.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import {
  CARD_ANCHOR_GAP_PX,
  CARD_FALLBACK_BOTTOM_PX,
  cardBottomPx,
} from "../src/update-card-position.ts";

const appDir = join(dirname(fileURLToPath(import.meta.url)), "..");
const preload = readFileSync(join(appDir, "src", "preload.ts"), "utf8");

// --- pure arithmetic ---------------------------------------------------------

test("card position: constants match the confirmed design", () => {
  // Owner-confirmed 2026-12-16: card's bottom edge 8px above the avatar
  // area's top edge; original bottom-left corner position is 16px.
  assert.equal(CARD_ANCHOR_GAP_PX, 8);
  assert.equal(CARD_FALLBACK_BOTTOM_PX, 16);
});

test("card position: bottom = viewport height - anchor top + gap", () => {
  // A 900px window whose rail-foot top edge is 56px above the bottom:
  // bottom = 900 - 844 + 8 = 64. The card's bottom edge is then 8px above
  // the anchor's top edge (900 - 64 = 836 = 844 - 8).
  assert.equal(cardBottomPx(844, 900), 64);
  // The same layout in a taller window follows the anchor: with a 1000px
  // window the anchor stays 56px above the bottom (top = 944), so the offset
  // is still 64 — the value is relative to the viewport bottom, not a
  // hard-coded top coordinate.
  assert.equal(cardBottomPx(944, 1000), 64);
});

test("card position: a taller avatar area pushes the card higher", () => {
  // Larger font scale / padding makes the anchor's top edge sit higher in the
  // window (top = 800 in a 900px window = 100px above the bottom):
  // bottom = 900 - 800 + 8 = 108.
  assert.equal(cardBottomPx(800, 900), 108);
});

test("card position: no anchor falls back to the original 16px corner", () => {
  assert.equal(cardBottomPx(null, 900), 16);
});

test("card position: non-finite measurements fall back instead of producing NaN", () => {
  assert.equal(cardBottomPx(Number.NaN, 900), 16);
  assert.equal(cardBottomPx(Number.POSITIVE_INFINITY, 900), 16);
  assert.equal(cardBottomPx(844, Number.NaN), 16);
  assert.equal(cardBottomPx(844, Number.POSITIVE_INFINITY), 16);
});

test("card position: never less than the 16px fallback", () => {
  // A measured anchor below the viewport bottom (mid-animation, or a hidden
  // rail with a zero-height box at the bottom) would give a negative offset.
  assert.equal(cardBottomPx(920, 900), 16);
  // A tiny viewport with a low anchor (top = 95 in a 100px window gives
  // 100 - 95 + 8 = 13) stays at the fallback too.
  assert.equal(cardBottomPx(95, 100), 16);
});

test("card position: fractional measurements are rounded to whole pixels", () => {
  assert.equal(cardBottomPx(843.6, 900), 64); // 900 - 843.6 + 8 = 64.4 -> 64
  assert.equal(cardBottomPx(843.4, 900), 65); // 900 - 843.4 + 8 = 64.6 -> 65
});

// --- static contract over preload.ts -----------------------------------------

test("card position: the overlay uses the pure function", () => {
  assert.match(preload, /import\s*\{[^}]*cardBottomPx[^}]*\}\s*from\s*["']\.\/update-card-position\.ts["']/u,
    "preload.ts must import cardBottomPx from update-card-position.ts");
  assert.match(preload, /cardBottomPx\(top,\s*window\.innerHeight\)/u,
    "positionCard must pass the measured anchor top and the viewport height");
});

test("card position: the card keeps left: 16px and the bottom: 16px fallback", () => {
  const cardRule = /\.card\s*\{[^}]*\}/u.exec(preload)?.[0] ?? "";
  assert.ok(cardRule.length > 0, "the .card style rule was not found in preload.ts");
  assert.match(cardRule, /position:\s*fixed;/u);
  assert.match(cardRule, /left:\s*16px;/u, "the card's left edge stays 16px from the window");
  assert.match(cardRule, /bottom:\s*16px;/u, "the stylesheet keeps bottom: 16px as the fallback");
});

test("card position: the anchor is the SPA's avatar area, also as a fallback selector", () => {
  assert.match(preload, /"\.rail-foot"/u, "the primary anchor is the account area .rail-foot");
  assert.match(preload, /"\.rail-user-avatar"/u, "the avatar itself is the fallback anchor");
  assert.match(preload, /document\.querySelector\(selector\)/u,
    "the anchor is measured from the page document, not the shadow root");
});

test("card position: the offset is written as an inline bottom and cleared with no anchor", () => {
  assert.match(preload, /refs\.card\.style\.bottom\s*=\s*`\$\{bottom\}px`/u,
    "positionCard must write the measured offset to the card's inline bottom");
  assert.match(preload, /refs\.card\.style\.bottom\s*=\s*""/u,
    "with no anchor the inline value is cleared so the stylesheet fallback applies");
});

test("card position: the card is re-measured on resize, on layout change, and on every paint", () => {
  assert.match(preload, /window\.addEventListener\("resize",\s*\(\)\s*=>\s*positionCard\(/u,
    "a window resize must re-measure the anchor");
  assert.match(preload, /new ResizeObserver\(\(\) => positionCard\(refs\)\)/u,
    "a layout change on the anchor must re-measure the card");
  assert.match(preload, /new MutationObserver\(/u,
    "the anchor may mount after the card; a mutation observer picks it up");
  // paintCard re-measures whenever it shows the card.
  const paint = /function paintCard[\s\S]*?\n\}/u.exec(preload)?.[0] ?? "";
  assert.ok(paint.length > 0, "paintCard was not found");
  assert.match(paint, /card\.hidden = false;[\s\S]*?positionCard\(refs\);/u,
    "paintCard must re-measure the position each time the card is shown");
});

test("card position: the overlay still does not read SPA CSS variables", () => {
  // The shadow root is the isolation boundary: the card keeps its own palette
  // and geometry instead of reading the SPA's custom properties.
  assert.equal(/var\(--/u.test(preload), false, "preload.ts must not read SPA CSS variables");
  assert.equal(/getComputedStyle\(/u.test(preload), false, "preload.ts must measure the DOM, not computed SPA styles");
});
