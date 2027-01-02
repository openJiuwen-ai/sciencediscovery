// Where the update card sits vertically: right above the user avatar at the
// bottom of the desktop rail.
//
// The card is painted by the shell overlay in preload.ts inside a shadow root
// stacked over the SPA (http://127.0.0.1:4310). It cannot read the SPA's CSS
// variables or copy its layout constants: the card must look and sit right
// whichever SPA build is running, so the position is MEASURED from the real
// DOM element instead of recomputed from stylesheet numbers that drift.
//
// The arithmetic is pure and lives here so the edge cases (no account entry,
// a viewport too short for the offset, a non-finite measurement) are unit
// tested without a browser.

/** Gap between the top of the avatar area and the card's bottom edge. */
export const CARD_ANCHOR_GAP_PX = 8;

/** Where the card sits when there is nothing to anchor to (the original
 *  bottom-left corner position). */
export const CARD_FALLBACK_BOTTOM_PX = 16;

/**
 * CSS `bottom` offset (px) for the update card.
 *
 * @param anchorTop       `getBoundingClientRect().top` of the avatar's area
 *                        (`.rail-foot`, falling back to `.rail-user-avatar`);
 *                        `null` when the SPA does not render the account
 *                        entry (or the element cannot be measured).
 * @param viewportHeight  `window.innerHeight`.
 *
 * The card's bottom edge goes `CARD_ANCHOR_GAP_PX` above the anchor's top
 * edge: `bottom = viewportHeight - anchorTop + gap`. The result is never less
 * than the original 16px, so a bad measurement (or a very short window) keeps
 * the card on screen instead of pushing it out of the window. Pure.
 */
export function cardBottomPx(anchorTop: number | null, viewportHeight: number): number {
  if (anchorTop === null || !Number.isFinite(anchorTop) || !Number.isFinite(viewportHeight)) {
    return CARD_FALLBACK_BOTTOM_PX;
  }
  return Math.max(CARD_FALLBACK_BOTTOM_PX, Math.round(viewportHeight - anchorTop + CARD_ANCHOR_GAP_PX));
}
