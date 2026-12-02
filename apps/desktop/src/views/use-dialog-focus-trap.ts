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

import { useEffect, type RefObject } from "react";

/** The controls a dialog can hold, in the order the browser tabs through them. */
export const DIALOG_FOCUSABLE =
  'button:not([disabled]), input:not([disabled]):not([hidden]), textarea:not([disabled]), select:not([disabled]), a[href], summary, [tabindex="0"]';

export interface DialogFocusTrapOptions {
  /** Whether the trap is armed. Off while a dialog is closed but mounted. */
  active?: boolean;
  /** Where the focus goes on open: the first control, or the surface itself
   *  when the dialog wants the keyboard there first (a settings panel). */
  initial?: "first" | "panel";
  /** An element to give the focus back to, when the opener keeps its own. */
  returnFocus?: HTMLElement | null;
  /** Which elements inside the surface can take the focus. */
  selector?: string;
  /**
   * Where the key listener sits. `panel` makes the dialog's own surface see Tab
   * first, so an outer trap reads `defaultPrevented` and stands down (the
   * settings panel and the MCP modal rely on this ordering). `document` sees
   * every Tab, which is right for a dialog drawn where no outer trap listens.
   */
  scope?: "panel" | "document";
}

/**
 * Holds the keyboard inside a modal dialog.
 *
 * On open it remembers what had the focus, moves the focus in, and keeps
 * Tab/Shift+Tab cycling through the dialog's own controls; on close it gives
 * the focus back. Escape is not its business: `useTopmostEscape` owns that and
 * the dialog stack, so the two do not fight over the same key.
 *
 * Four dialogs grew their own version of this before it existed (#1485 among
 * them); this is the one they now share, so the next dialog inherits the
 * behaviour instead of a fifth variant.
 */
export function useDialogFocusTrap(
  panel: RefObject<HTMLElement | null>,
  options: DialogFocusTrapOptions = {},
): void {
  const { active = true, initial = "first", returnFocus, selector = DIALOG_FOCUSABLE, scope = "panel" } = options;

  useEffect(() => {
    if (!active) return undefined;
    const node = panel.current;
    if (!node) return undefined;

    const previous = returnFocus ?? (document.activeElement instanceof HTMLElement ? document.activeElement : null);
    const controls = () => Array.from(node.querySelectorAll<HTMLElement>(selector))
      .filter((item) => !item.matches(":disabled") && item.getClientRects().length > 0);

    if (initial === "panel") node.focus();
    else controls()[0]?.focus();

    const trap = (event: KeyboardEvent) => {
      if (event.key !== "Tab" || event.defaultPrevented) return;
      const items = controls();
      const first = items[0];
      const last = items.at(-1);
      if (first === undefined || last === undefined) {
        event.preventDefault();
        node.focus();
        return;
      }
      if (event.shiftKey && (document.activeElement === first || document.activeElement === node)) {
        event.preventDefault();
        last.focus();
        return;
      }
      if (!event.shiftKey && (document.activeElement === last || document.activeElement === node)) {
        event.preventDefault();
        first.focus();
      }
    };

    const target: HTMLElement | Document = scope === "panel" ? node : document;
    target.addEventListener("keydown", trap as EventListener);
    return () => {
      target.removeEventListener("keydown", trap as EventListener);
      if (previous?.isConnected) previous.focus();
    };
  }, [active, initial, panel, returnFocus, scope, selector]);
}
