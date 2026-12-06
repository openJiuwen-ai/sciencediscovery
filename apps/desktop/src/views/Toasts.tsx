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

import { TOAST_VISIBLE_LIMIT } from "../app/toast-stack.js";
import type { Toast } from "../app/use-workspace.js";
import { TEXT } from "../text.js";

const GLYPH: Record<Toast["tone"], string> = { error: "!", info: "i" };

/** How long a row stays when nobody is reading it. Errors carry something the
 *  reader has to finish, so they wait longer than notices (#1803). A notice
 *  with a command waits longest: the pointer has to travel to the button before
 *  the row takes it away. */
const LIFETIME_MS: Record<Toast["tone"], number> = { error: 8000, info: 4000 };
const ACTION_LIFETIME_MS = 10_000;

/** The default gap between the stack and the bottom of the window. */
const EDGE_GAP = 24;
/** The stack never grows past this, however many rows are expanded. */
const MAX_STACK_HEIGHT = 420;
/** The space kept between the stack and the composer's top edge (#1828). */
const COMPOSER_GAP = 16;

interface Placement {
  bottom: number;
  maxHeight: number;
}

const DEFAULT_PLACEMENT: Placement = { bottom: EDGE_GAP, maxHeight: MAX_STACK_HEIGHT };

/**
 * One row owns its clock, because pausing belongs to the row the pointer or
 * the focus ring is on. The workspace keeps the message; the time it has left
 * lives here, so moving the pointer onto the toast stops the count and moving
 * off continues from the same place rather than starting the wait again.
 */
function ToastRow({
  onDismiss,
  toast,
}: {
  onDismiss: (id: number) => void;
  toast: Toast;
}) {
  // The stylesheet keeps `.toast` at opacity 0 until `.visible` is present, so
  // the row eases in; without the class it would sit invisible for its whole
  // time on screen. Both it and the clock start on the frame after mount.
  const [visible, setVisible] = useState(false);
  const [hovered, setHovered] = useState(false);
  const [focused, setFocused] = useState(false);
  const paused = hovered || focused;
  const lifetimeMs = toast.tone === "error"
    ? LIFETIME_MS.error
    : toast.action ? ACTION_LIFETIME_MS : LIFETIME_MS.info;
  const remainingMs = useRef(lifetimeMs);
  const dismiss = useCallback(() => onDismiss(toast.id), [onDismiss, toast.id]);

  useEffect(() => setVisible(true), []);

  useEffect(() => {
    if (paused) return undefined;
    const deadline = Date.now() + remainingMs.current;
    const timer = window.setTimeout(() => {
      remainingMs.current = 0;
      dismiss();
    }, remainingMs.current);
    return () => {
      window.clearTimeout(timer);
      // A pause, a dismissal and an unmount all tear the timer down. Keeping
      // the part that was not spent is what makes a resume continue instead of
      // starting over.
      remainingMs.current = Math.max(0, deadline - Date.now());
    };
  }, [dismiss, paused]);

  return (
    <div
      // One live region per row, at the level the message deserves: a failure
      // is assertive, a notice is polite. Sharing one polite region made an
      // error wait like a routine confirmation (#1803).
      aria-atomic="true"
      aria-live={toast.tone === "error" ? "assertive" : "polite"}
      className={`toast toast-${toast.tone}${visible ? " visible" : ""}`}
      onBlur={() => setFocused(false)}
      onFocus={() => setFocused(true)}
      onMouseEnter={() => setHovered(true)}
      onMouseLeave={() => setHovered(false)}
      role={toast.tone === "error" ? "alert" : "status"}
    >
      <span className="toast-icon">{GLYPH[toast.tone]}</span>
      <span>{toast.message}</span>
      {/* A notice can carry one command — 打开所在位置 after a save. */}
      {toast.action ? (
        <button className="toast-action" onClick={toast.action.onSelect} type="button">
          {toast.action.label}
        </button>
      ) : null}
      {toast.count > 1 ? (
        <span aria-hidden="true" className="toast-count">×{toast.count}</span>
      ) : null}
      <button
        aria-label={TEXT.toast.dismiss}
        className="side-mini-button"
        onClick={dismiss}
        type="button"
      >
        ×
      </button>
    </div>
  );
}

/**
 * Failures land here rather than in a banner: they name what the server said,
 * and they leave on their own so a recovered app is not buried under a stack
 * of stale complaints. Errors wait longer than notices because they carry
 * something the user has to read.
 *
 * A batch can report one failure per file, so the stack is bounded twice
 * (#1828): at most three rows are shown, the older ones folded behind a
 * "还有 N 条通知" control, and the whole viewport is capped and scrolled. The
 * folded rows stay mounted, only hidden, so their #1803 clocks keep running —
 * this component is a view over the list, not a second owner of its lifetime.
 */
export function Toasts({
  onDismiss,
  toasts,
}: {
  onDismiss: (id: number) => void;
  toasts: Toast[];
}) {
  const [expanded, setExpanded] = useState(false);
  const [placement, setPlacement] = useState<Placement>(DEFAULT_PLACEMENT);
  const viewport = useRef<HTMLDivElement>(null);

  // Sit above the composer rather than on top of it. The composer's height
  // changes with the window, the attachment tray and the side panel, so the
  // distance is measured instead of guessed; without a composer (sign-in,
  // offline) the stack keeps the plain bottom-right corner.
  useEffect(() => {
    if (typeof document === "undefined" || typeof window === "undefined") return undefined;
    // The render harness in tests/ supplies a stub document with no selector
    // engine and a window with no viewport; without a real layout there is
    // nothing to measure, so the default corner placement stands.
    if (typeof document.querySelector !== "function" || typeof window.innerHeight !== "number") return undefined;
    const composer = document.querySelector<HTMLElement>(".composer");
    if (composer === null) return undefined;
    const measure = () => {
      const top = composer.getBoundingClientRect().top;
      const bottom = Math.max(EDGE_GAP, Math.round(window.innerHeight - top + COMPOSER_GAP));
      const room = Math.max(0, window.innerHeight - bottom - COMPOSER_GAP);
      setPlacement({
        bottom,
        maxHeight: Math.max(
          120,
          Math.min(Math.round(window.innerHeight * 0.6), MAX_STACK_HEIGHT, room),
        ),
      });
    };
    measure();
    window.addEventListener("resize", measure);
    const observer = typeof ResizeObserver === "undefined" ? undefined : new ResizeObserver(measure);
    observer?.observe(composer);
    return () => {
      window.removeEventListener("resize", measure);
      observer?.disconnect();
    };
  }, [toasts.length]);

  const overflow = Math.max(0, toasts.length - TOAST_VISIBLE_LIMIT);

  // A burst that has settled back under the cap should not leave the stack
  // stuck open for the next one.
  useEffect(() => {
    if (overflow === 0) setExpanded(false);
  }, [overflow]);

  // The row that just arrived is the newest, at the bottom — and while the
  // stack is expanded it is below the fold of a capped viewport.
  useEffect(() => {
    const node = viewport.current;
    if (node !== null) node.scrollTop = node.scrollHeight;
  }, [expanded, toasts.length]);

  if (toasts.length === 0) return null;

  const folded = overflow > 0 && !expanded;
  return (
    <div className="toast-viewport" style={{ bottom: `${placement.bottom}px` }}>
      {overflow > 0 ? (
        <button
          aria-expanded={expanded}
          className="toast-more"
          onClick={() => setExpanded((current) => !current)}
          type="button"
        >
          {expanded ? TEXT.toast.collapse : TEXT.toast.more(overflow)}
        </button>
      ) : null}
      {/* The cap belongs to the list, not to the control: the fold stays put
          while the rows scroll under it. */}
      <div className="toast-scroll" ref={viewport} style={{ maxHeight: `${placement.maxHeight}px` }}>
        {toasts.map((toast, index) => (
          <div className="toast-row-slot" hidden={folded && index < overflow} key={toast.id}>
            <ToastRow onDismiss={onDismiss} toast={toast} />
          </div>
        ))}
      </div>
    </div>
  );
}