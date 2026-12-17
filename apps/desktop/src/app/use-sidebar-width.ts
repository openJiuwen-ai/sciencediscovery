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

import { useCallback, useEffect, useRef, useState } from "react";

import { SIDEBAR_WIDTH_STORAGE_KEY, readStoredJson, writeStoredJson } from "../state/storage.js";
import {
  SIDEBAR_DEFAULT_WIDTH,
  boundedSidebarWidth,
  clampSidebarWidth,
  panelCanShow,
  sidebarCeiling,
  sidebarWidthFromDrag,
  storedSidebarWidth,
} from "./panel-width.js";

/** Everything the task column's splitter needs, in the shape `Sidebar` takes. */
export interface SidebarResize {
  /** Jump to `width` — Home and End — and remember it. A width the window
   *  cannot lay out is still the width the user asked for: it is remembered
   *  as given and only the rendered width is clamped. */
  jumpTo(width: number): void;
  /** Move the column by `delta` pixels, from where it is on screen now. */
  nudge(delta: number): void;
  /** Put the default width back, and remember it. */
  reset(): void;
  start(event: React.PointerEvent<HTMLElement>): void;
  /** The width to lay the column out at — the remembered one, as far as this
   *  window can show it. */
  width: number;
}

/** What the user last asked for, folded into the column's own bounds. The window
 *  is deliberately not consulted: a width chosen on a large screen is still the
 *  width the user chose when they come back to a small one. */
function desiredWidth(): number {
  return boundedSidebarWidth(
    storedSidebarWidth(readStoredJson<unknown>(localStorage, SIDEBAR_WIDTH_STORAGE_KEY, SIDEBAR_DEFAULT_WIDTH)),
  );
}

/**
 * The task column's width, and the drag that changes it.
 *
 * The width lives in the shell's flex row rather than in the column, and the
 * drag runs on the splitter's own pointer moves, so both belong to the
 * component that owns the layout — this hook is called once, by `App`, and
 * handed down to `Sidebar` as one object.
 *
 * There are two widths here on purpose, the same two as the panel's. `desired`
 * is what the user asked for and is the one written to storage; `width` is
 * that folded into what the window can currently show, and is the one
 * rendered. Clamping the remembered value instead would make a narrow window
 * destructive: the ceiling would be written down in place of the width, and
 * widening the window again would leave the column as narrow as the smallest
 * window it had ever been seen in.
 *
 * Only the ends of an interaction are written to storage. A drag sets state on
 * every pointer move, and serializing the width sixty times a second to a
 * synchronous store would be the one part of the drag that could stutter; the
 * width the drag stops at is the only one worth remembering anyway.
 *
 * `workspaceOpen` lets the panel have a vote while it is on screen: three
 * columns have to fit, so a wide task column would otherwise fold itself away
 * the moment the user dragged it past the window's budget.
 */
export function useSidebarWidth(workspaceOpen = false): SidebarResize {
  const [desired, setDesired] = useState(desiredWidth);
  const [viewport, setViewport] = useState(() => window.innerWidth);
  // The panel only constrains the column while it can actually be on screen.
  // Below `PANEL_PANEL_MIN_VIEWPORT` `App` closes it, so reserving its floor
  // would narrow the column for a panel nobody will see.
  const panelOpen = workspaceOpen && panelCanShow(viewport);
  const width = clampSidebarWidth(desired, viewport, panelOpen);
  // The pointer-down handler runs outside React's render, so it reads the
  // current width from here rather than from a stale closure. The remembered
  // value is kept alongside it: an outward drag has to be able to raise the
  // preference without the clamped render lowering it.
  const current = useRef(width);
  current.current = width;
  const preferred = useRef(desired);
  preferred.current = desired;
  const drag = useRef<{
    last: number;
    moved: boolean;
    settled: boolean;
    startPreferred: number;
    startWidth: number;
    startX: number;
  } | null>(null);

  // A window that shrinks under a wide column would leave the conversation
  // squeezed below its floor. Re-measuring keeps the rendered width in step;
  // what the user asked for is left alone.
  useEffect(() => {
    const onResize = () => setViewport(window.innerWidth);
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, []);

  const remember = useCallback((next: number) => {
    preferred.current = next;
    setDesired(next);
    writeStoredJson(localStorage, SIDEBAR_WIDTH_STORAGE_KEY, next);
  }, []);

  const nudge = useCallback((delta: number) => {
    const asked = current.current + delta;
    const viewportWidth = window.innerWidth;
    // A press the window cannot show is not a smaller width the user asked
    // for: nothing moves on screen, so writing the ceiling down here would
    // replace the width the user chose on a larger window with the width this
    // one can afford, and widening the window again would never give it back.
    if (asked > sidebarCeiling(viewportWidth, workspaceOpen && panelCanShow(viewportWidth))) return;
    remember(boundedSidebarWidth(asked));
  }, [remember, workspaceOpen]);

  // Home and End are requests for a bound, not nudges: the width is remembered
  // as asked even when this window can only render part of the way there.
  const jumpTo = useCallback((next: number) => remember(boundedSidebarWidth(next)), [remember]);

  const reset = useCallback(() => remember(SIDEBAR_DEFAULT_WIDTH), [remember]);

  const start = useCallback((event: React.PointerEvent<HTMLElement>) => {
    const handle = event.currentTarget;
    drag.current = {
      last: current.current,
      moved: false,
      settled: false,
      startPreferred: preferred.current,
      startWidth: current.current,
      startX: event.clientX,
    };
    // Capture keeps the moves coming to the splitter after the pointer has left
    // its six pixels — which it does immediately, since the edge moves with the
    // pointer.
    handle.setPointerCapture(event.pointerId);
    // The generic class pins the cursor and the selection for any splitter;
    // the column's own class is what lights *this* handle, so dragging the
    // panel's splitter does not light the task column's too.
    document.body.classList.add("is-resizing");
    document.body.classList.add("is-resizing-sidebar");

    const move = (moveEvent: PointerEvent) => {
      const active = drag.current;
      if (active === null) return;
      // Bounds only, not the window ceiling: a drag that the window cuts short
      // still means the width the user was reaching for. An outward move from
      // a column the window already clamped must not lower the preference,
      // though: the rendered edge cannot move, so the pointer's gain is not a
      // width the user saw. Keep the pre-drag preference for that case until an
      // inward move has changed the visible width; after that the drag follows
      // the pointer, so an outward-then-back drag returns to where it started.
      const asked = boundedSidebarWidth(
        sidebarWidthFromDrag(active.startWidth, active.startX, moveEvent.clientX),
      );
      if (asked < active.startWidth) active.settled = true;
      const next = !active.settled
          && active.startWidth < active.startPreferred
          && asked >= active.startWidth
        ? active.startPreferred
        : asked;
      // Remembered here as well as in state: `pointerup` can arrive in the same
      // batch as the last move, and what gets stored has to be the width the
      // user actually stopped at, not the one before it.
      active.last = next;
      active.moved = true;
      preferred.current = next;
      setDesired(next);
    };
    const end = () => {
      const active = drag.current;
      drag.current = null;
      document.body.classList.remove("is-resizing");
      document.body.classList.remove("is-resizing-sidebar");
      handle.removeEventListener("pointermove", move);
      handle.removeEventListener("pointerup", end);
      handle.removeEventListener("pointercancel", end);
      handle.removeEventListener("lostpointercapture", end);
      // A click with no drag is not a width the user chose. Writing the
      // rendered width here would replace a width picked on a wider window with
      // this window's ceiling — the very loss `nudge` refuses to cause.
      if (active?.moved) writeStoredJson(localStorage, SIDEBAR_WIDTH_STORAGE_KEY, active.last);
    };

    handle.addEventListener("pointermove", move);
    handle.addEventListener("pointerup", end);
    handle.addEventListener("pointercancel", end);
    handle.addEventListener("lostpointercapture", end);
  }, []);

  return { jumpTo, nudge, reset, start, width };
}
