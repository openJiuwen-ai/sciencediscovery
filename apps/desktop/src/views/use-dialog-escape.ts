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

import { useEffect, useRef, type RefObject } from "react";

import { claimsEscape, enterDialog, isTopDialog, leaveDialog } from "./dialog-escape.js";

/** What a dialog answers while it is the one on top. */
export interface TopmostKeys {
  /** Escape. Omitted by a surface whose Escape is disabled in this state. */
  onEscape?: () => void;
  /** The reader's shortcut, Ctrl/Cmd+Shift+F. Returning `false` declines the
   *  key for this press — the panel does that while the focus is outside it —
   *  and leaves it unclaimed for whatever the focused surface does with it. */
  onShortcut?: () => boolean | void;
}

/**
 * Whether this keydown is the shortcut that enters or leaves the reading mode.
 *
 * `event.key` is the character the layout produced, so Shift is part of it on
 * most layouts ("F"); lowercasing keeps the rule independent of that. Only the
 * fields the rule reads are asked for, so it can be tested without a DOM.
 */
export function isReaderShortcut(event: {
  altKey?: boolean;
  ctrlKey: boolean;
  key: string;
  metaKey: boolean;
  repeat?: boolean;
  shiftKey: boolean;
}): boolean {
  // A held key is one press: the auto-repeat must not toggle the mode again on
  // every repeat interval, or the surface flickers until the key is released.
  return event.repeat !== true
    && (event.ctrlKey || event.metaKey) && event.shiftKey && event.altKey !== true
    && event.key.toLowerCase() === "f";
}

/**
 * Whether a key press is going into a field rather than to the window.
 *
 * The shortcut must not steal Ctrl+Shift+F from a composer or a search box: a
 * reader typing there is not asking for the document to fill the window.
 */
export function isTypingTarget(target: EventTarget | null): boolean {
  if (target === null || typeof target !== "object") return false;
  const element = target as { isContentEditable?: unknown; tagName?: unknown };
  if (element.isContentEditable === true) return true;
  const tag = typeof element.tagName === "string" ? element.tagName.toUpperCase() : "";
  return tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT";
}

/**
 * Holds this dialog's place in the stack while `active`.
 *
 * Both hooks below need the same bookkeeping; it is kept here so taking and
 * giving back the token is written once. A hook that is always a dialog passes
 * `true`, and the constant dependency makes the effect run once, as a mount
 * effect would.
 */
function useDialogToken(active: boolean, blocksSearch: boolean): RefObject<symbol | null> {
  const token = useRef<symbol | null>(null);

  useEffect(() => {
    if (!active) return;
    const entered = enterDialog(blocksSearch);
    token.current = entered;
    return () => {
      leaveDialog(entered);
      if (token.current === entered) token.current = null;
    };
  }, [active, blocksSearch]);

  return token;
}

/**
 * Answers the keys this surface offers, while it is the one on top.
 *
 * A dialog opened over this one takes the token and answers instead, so the
 * reader goes back one surface at a time. Escape is only claimed when the
 * caller offers an `onEscape` for this state; the shortcut only leaves the
 * window when this surface offers `onShortcut` and the focus is not in a field.
 */
function useTopmostKeysOf(
  token: RefObject<symbol | null>,
  enabled: boolean,
  onEscape: (() => void) | undefined,
  onShortcut: (() => boolean | void) | undefined,
  capture = false,
): void {
  useEffect(() => {
    if (!enabled || typeof document === "undefined") return;
    const onKeyDown = (event: KeyboardEvent) => {
      const current = token.current;
      if (current === null || !isTopDialog(current)) return;
      if (onShortcut !== undefined && isReaderShortcut(event) && !isTypingTarget(event.target)) {
        if (onShortcut() === false) return;
        event.preventDefault();
        return;
      }
      if (onEscape === undefined || !claimsEscape(event)) return;
      event.preventDefault();
      // A surface underneath listens on this same node and may have registered
      // first (the settings modal behind a confirmation does), so in bubble
      // order it would take the key before the dialog that is actually on top.
      // Reading it in the capture phase and stopping the propagation is what
      // keeps one Escape on one layer (#1839 review).
      if (capture) event.stopPropagation();
      onEscape();
    };
document.addEventListener("keydown", onKeyDown, capture);
    return () => document.removeEventListener("keydown", onKeyDown, capture);
  }, [enabled, onEscape, onShortcut, token, capture]);
}

/**
 * The keys of a surface that is a dialog from mount.
 *
 * `enabled` is for a dialog standing back on purpose: an artifact whose
 * structure viewer is expanded leaves Escape to the viewer, and a panel with no
 * document open has nothing to read full screen. `capture` is for a surface
 * that must answer before a same-node listener registered earlier; see the
 * listener above.
 */
export function useTopmostKeys(
  { onEscape, onShortcut }: TopmostKeys,
  enabled = true,
  blocksSearch = true,
  capture = false,
): void {
  const token = useDialogToken(true, blocksSearch);
  useTopmostKeysOf(token, enabled, onEscape, onShortcut, capture);
}

/**
 * The keys of a surface that is mounted always and open only sometimes.
 *
 * `useTopmostKeys` takes its token at mount, which ranks an always-mounted
 * consumer by when it was rendered rather than by what is open. This one takes
 * the token when `open` turns true and gives it back when it turns false, so a
 * menu opened over the workspace panel's full screen answers Escape before the
 * panel does — one key closes one layer — and stops answering once it closes.
 */
export function useTopmostKeysWhileOpen({ onEscape, onShortcut }: TopmostKeys, open: boolean, blocksSearch = true): void {
  const token = useDialogToken(open, blocksSearch);
  useTopmostKeysOf(token, open, onEscape, onShortcut);
}

/**
 * Escape closes this dialog, if it is the topmost one.
 *
 * Registered on `document` because focus can be anywhere inside a dialog, and
 * every dialog registers on the same node, so the token is what decides which
 * one answers: a dialog opened over this one takes the key, and this one stays
 * open.
 */
export function useTopmostEscape(
  onEscape: () => void,
  enabled = true,
  blocksSearch = true,
  capture = false,
): void {
  useTopmostKeys({ onEscape }, enabled, blocksSearch, capture);
}

/** Escape for a surface that is mounted always and open only sometimes; see
 *  `useTopmostKeysWhileOpen`. */
export function useTopmostEscapeWhileOpen(onEscape: () => void, open: boolean, blocksSearch = true): void {
  useTopmostKeysWhileOpen({ onEscape }, open, blocksSearch);
}
