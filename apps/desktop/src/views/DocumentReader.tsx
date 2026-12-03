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
 * The full-screen reading mode, shared by the right panel and the artifact
 * dialog: the state it keeps, the key that enters it, the Escape that leaves
 * it, and the bar across its top.
 *
 * What it does *not* do is draw a copy of the document. The scroll container
 * the reader is already in becomes the overlay (`.doc-body.is-reader`), so the
 * element is not re-mounted and the offset it was read at survives both
 * entering and leaving (review F4). The bar is a sibling of that container, so
 * the type sizes stay put while the document moves under it.
 */

import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore, type CSSProperties, type RefObject } from "react";

import {
  READER_FONT_SIZES,
  blocksReaderEntry,
  enterReaderSurface,
  isReaderShortcut,
  leaveReaderSurface,
  ownsReaderShortcut,
  readerFontStyle,
  sharedReaderFontStore,
  type ReaderFont,
} from "../app/document-reader.js";
import { TEXT } from "../text.js";
import { claimsEscape, enterDialog, isTopDialog, leaveDialog, topDialog, topDialogRoot } from "./dialog-escape.js";
import { useTopDialogToken } from "./use-dialog-escape.js";

export interface DocumentReader {
  /** The exit button in the bar: focus lands there when the mode opens. */
  exitButtonRef: RefObject<HTMLButtonElement | null>;
  /** The type size every document body is read at, in both modes. */
  font: ReaderFont;
  /** The inline style that hands `font` to the stylesheet. */
  fontStyle: CSSProperties;
  open: boolean;
  /** Whether something over this surface would make a new layer invisible: the
   *  entry control is not rendered and `enter` refuses while it is true. */
  blocked: boolean;
  /** Enters the mode, remembering the control that asked for it so leaving can
   *  hand the focus back to it. */
  enter: (trigger?: HTMLElement | null) => void;
  exit: () => void;
  setFont: (font: ReaderFont) => void;
  /** The bar itself, so the keyboard scope knows the two boxes the layer has. */
  toolbarRef: RefObject<HTMLDivElement | null>;
}

/** What the shortcut needs to know about the surface it would fill: whether
 *  there is a document to read, and the element that would become the overlay.
 *  Without both, the key is ignored — a closed panel, a dialog whose bytes are
 *  still loading, or the panel's placeholder have nothing to read full screen. */
export interface DocumentReaderOptions {
  enabled: boolean;
  /** The dialog this surface lives in, when it lives in one: the key is refused
   *  while anything was opened over that dialog (see `topDialog`). */
  host?: RefObject<symbol | null>;
  /** The control the keyboard path hands focus back to when it leaves: an
   *  entry opened with a key has no button of its own to return to. */
  returnFocus?: RefObject<HTMLElement | null>;
  surface: RefObject<HTMLElement | null>;
}

export function useDocumentReader({ enabled, host, returnFocus, surface }: DocumentReaderOptions): DocumentReader {
  const [open, setOpen] = useState(false);
  // One size for the whole page: the panel's hook and the dialog's are two
  // instances over the same store, so a choice made in either reaches both
  // without a reload (review round 4).
  const store = useMemo(sharedReaderFontStore, []);
  const font = useSyncExternalStore(store.subscribe, store.get, store.get);
  const trigger = useRef<HTMLElement | null>(null);
  const exitButtonRef = useRef<HTMLButtonElement | null>(null);
  const toolbarRef = useRef<HTMLDivElement | null>(null);
  // The layer's own place in the dialog stack while it is open: the keyboard
  // scope ranks against it, and it is not "above" the surface it fills.
  const readerToken = useRef<symbol | null>(null);
  // Read from the listeners, which are registered once rather than on every
  // open: re-registering them would also move this surface's place in the
  // shortcut stack.
  const openRef = useRef(open);
  openRef.current = open;
  const enabledRef = useRef(enabled);
  enabledRef.current = enabled;
  // Re-read on every change of the stack: a card opened over the surface has
  // to take the entry control away while it is up, not only at mount (review
  // round 5).
  const blocked = blocksReaderEntry(useTopDialogToken(), host?.current ?? null, readerToken.current);
  const blockedRef = useRef(blocked);
  blockedRef.current = blocked;

  const enter = useCallback((element?: HTMLElement | null) => {
    // The controls are not rendered while the surface stands back, but the
    // call is guarded too: an entry that arrived after the structure view took
    // the window, or after a dialog opened over it, would add a layer nobody
    // can see — and its Escape token would then sit above that dialog's
    // (review 6164699354, round 5).
    if (!enabledRef.current || blockedRef.current) return;
    trigger.current = element ?? null;
    setOpen(true);
  }, []);
  const exit = useCallback(() => setOpen(false), []);
  const setFont = useCallback((next: ReaderFont) => store.set(next), [store]);

  // The shortcut is the way in from the keyboard; Esc and the bar's own button
  // are the two ways out. A surface that is not the one in front stands back,
  // so a dialog over the panel does not also fill the window behind itself.
  useEffect(() => {
    const owner = enterReaderSurface();
    const onKeyDown = (event: KeyboardEvent) => {
      if (openRef.current || !enabledRef.current || !isReaderShortcut(event)) return;
      if (!ownsReaderShortcut(owner)) return;
      // A dialog already above this surface would paint over the layer this key
      // adds, and the layer's Escape token would then sit on top of it: the
      // next Escape would close something nobody can see. The surface's own
      // host dialog is not "above" it — everything below 1300 belongs to the
      // layer (review rounds 4/5).
      if (blocksReaderEntry(topDialog(), host?.current ?? null, readerToken.current)) return;
      // A surface the window is not drawing — the panel folded away, a dialog
      // still loading — has no boxes, and filling it would open an overlay
      // over nothing.
      if (surface.current === null || surface.current.getClientRects().length === 0) return;
      event.preventDefault();
      // Opened from the keyboard: there is no control to hand the focus back
      // to, and the bar's exit button is where the reader is looking.
      trigger.current = null;
      setOpen(true);
    };
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("keydown", onKeyDown);
      leaveReaderSurface(owner);
    };
  }, [surface]);

  // The layer covers the window, so Tab stays inside it: the chrome it paints
  // over is still in the document, and a covered control would take the focus
  // where the reader cannot see it — Enter there downloads the file or
  // switches the tab under the document (review round 4). `inert` keeps those
  // controls out of the accessibility tree too; this keeps the keyboard in.
  //
  // A dialog opened over the layer owns the keyboard instead: the scope stands
  // back from the reader and keeps Tab inside that dialog's own box, so a
  // citation card opened from the document is reachable and Tab cannot jump
  // to the covered bar behind it (review round 5).
  useEffect(() => {
    if (!open) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Tab") return;
      const current = readerToken.current;
      const front = current !== null && isTopDialog(current);
      const dialog = front ? null : topDialogRoot();
      // Nothing identifiable is in front: leave the browser's own order alone
      // rather than pulling focus back into a layer nobody can see.
      if (!front && dialog === null) return;
      const stops = front
        ? focusStops([toolbarRef.current, surface.current])
        : focusStops([dialog]);
      const first = stops[0];
      const last = stops.at(-1);
      if (first === undefined || last === undefined) return;
      const active = document.activeElement;
      if (!(active instanceof HTMLElement) || !stops.includes(active)) {
        event.preventDefault();
        (event.shiftKey ? last : first).focus();
        return;
      }
      if (event.shiftKey && active === first) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && active === last) {
        event.preventDefault();
        first.focus();
      }
    };
    document.addEventListener("keydown", onKeyDown, true);
    return () => document.removeEventListener("keydown", onKeyDown, true);
  }, [open, surface]);

  // Escape leaves the overlay, and only the topmost surface hears it: a
  // structure's full-screen view opened over the document, or a card opened
  // over it, takes the key first — one Escape closes one layer (review F3).
  useEffect(() => {
    if (!open) return;
    const token = enterDialog();
    readerToken.current = token;
    const onKeyDown = (event: KeyboardEvent) => {
      if (!isTopDialog(token) || !claimsEscape(event)) return;
      event.preventDefault();
      setOpen(false);
    };
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("keydown", onKeyDown);
      if (readerToken.current === token) readerToken.current = null;
      leaveDialog(token);
    };
  }, [open]);

  // Focus follows the mode: the way out while the document fills the window,
  // and the control that opened it once the column is back. A mode opened with
  // the keyboard has no button of its own, so it returns to the surface's own
  // control — otherwise the focus would be left on the body.
  const wasOpen = useRef(false);
  useEffect(() => {
    if (wasOpen.current === open) return;
    wasOpen.current = open;
    if (open) exitButtonRef.current?.focus({ preventScroll: true });
    else (trigger.current ?? returnFocus?.current)?.focus({ preventScroll: true });
  }, [open, returnFocus]);

  return {
    blocked,
    enter,
    exit,
    exitButtonRef,
    font,
    // A custom property is not part of `CSSProperties`; the cast is the one
    // place the object crosses that line.
    fontStyle: readerFontStyle(font) as CSSProperties,
    open,
    setFont,
    toolbarRef,
  };
}

/** Everything a Tab can land on inside a box. */
const FOCUS_STOPS = "a[href], button, iframe, input, select, textarea, [tabindex]";

/**
 * The controls Tab reaches inside the reading layer, in document order: the bar
 * first, then the document. A disabled control, a box with no layout or one
 * inside an `inert` region is left out, because the browser would not stop on
 * it either.
 */
function focusStops(roots: (HTMLElement | null)[]): HTMLElement[] {
  const stops: HTMLElement[] = [];
  for (const root of roots) {
    if (root === null) continue;
    for (const element of root.querySelectorAll<HTMLElement>(FOCUS_STOPS)) {
      if (element.tabIndex < 0) continue;
      if (element.matches(":disabled")) continue;
      if (element.closest("[inert]") !== null) continue;
      if (element.getClientRects().length === 0) continue;
      stops.push(element);
    }
  }
  return stops;
}

/** The corners glyph the entry controls share: the page leaving its column. */
export function ReaderEnterIcon() {
  return (
    <svg aria-hidden="true" fill="none" height="15" stroke="currentColor" strokeLinecap="round" strokeLinejoin="round" strokeWidth="1.7" viewBox="0 0 24 24" width="15">
      <path d="M9 4H4v5M15 4h5v5M9 20H4v-5M15 20h5v-5" />
    </svg>
  );
}

/**
 * The bar across the top of the full-screen document: what is being read, the
 * three type sizes, and the way out.
 *
 * It is rendered outside the scrolling body on purpose. Inside it, the bar
 * would either scroll away or need to be sticky against a scroll container
 * whose offset is the thing this mode promises to keep.
 */
export function ReaderToolbar({
  exitButtonRef,
  font,
  name,
  onExit,
  onFont,
  scales,
  toolbarRef,
}: {
  exitButtonRef: RefObject<HTMLButtonElement | null>;
  font: ReaderFont;
  /** The document's name, so a long report still says which one it is. */
  name: string;
  onExit: () => void;
  onFont: (font: ReaderFont) => void;
  /** Whether this document's type follows the size at all. A code listing or a
   *  table is set in its own columns, so the group is left out instead of
   *  offering a choice that changes nothing (review 6164255610). */
  scales: boolean;
  /** The bar's own box: half of the reading layer the keyboard scope walks. */
  toolbarRef: RefObject<HTMLDivElement | null>;
}) {
  return (
    <div aria-label={TEXT.workspace.readerToolbar} className="reader-toolbar" ref={toolbarRef} role="toolbar">
      <span className="reader-toolbar-title" title={name}>{name}</span>
      {scales ? (
        <div aria-label={TEXT.workspace.readerFont} className="reader-fonts" role="group">
          {READER_FONT_SIZES.map((size) => (
            <button
              aria-label={TEXT.workspace.readerFontSize(size)}
              aria-pressed={size === font}
              className={`reader-font${size === font ? " is-active" : ""}`}
              key={size}
              onClick={() => onFont(size)}
              title={TEXT.workspace.readerFontSize(size)}
              type="button"
            >
              <span aria-hidden="true" style={{ fontSize: `${size}px` }}>A</span>
            </button>
          ))}
        </div>
      ) : null}
      {/* The wording is the structure viewer's own: one phrase for leaving a
          full-screen document, wherever it was opened from. */}
      <button
        className="reader-exit"
        onClick={onExit}
        ref={exitButtonRef}
        title={TEXT.molstar.close}
        type="button"
      >
        <svg aria-hidden="true" fill="none" height="14" stroke="currentColor" strokeLinecap="round" strokeLinejoin="round" strokeWidth="1.7" viewBox="0 0 24 24" width="14">
          <path d="M9 9H4V4M15 9h5V4M9 15H4v5M15 15h5v5" />
        </svg>
        <span>{TEXT.molstar.close}</span>
      </button>
    </div>
  );
}
