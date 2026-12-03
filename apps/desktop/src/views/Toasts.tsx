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

import type { Toast } from "../app/use-workspace.js";
import { TEXT } from "../text.js";

const GLYPH: Record<Toast["tone"], string> = { error: "!", info: "i" };

/** How long a row stays when nobody is reading it. Errors carry something the
 *  reader has to finish, so they wait longer than notices (#1803). A notice
 *  with a command waits longest: the pointer has to travel to the button before
 *  the row takes it away. */
const LIFETIME_MS: Record<Toast["tone"], number> = { error: 8000, info: 4000 };
const ACTION_LIFETIME_MS = 10_000;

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
 */
export function Toasts({
  onDismiss,
  toasts,
}: {
  onDismiss: (id: number) => void;
  toasts: Toast[];
}) {
  if (toasts.length === 0) return null;
  return (
    <div className="toast-viewport">
      {toasts.map((toast) => (
        <ToastRow key={toast.id} onDismiss={onDismiss} toast={toast} />
      ))}
    </div>
  );
}