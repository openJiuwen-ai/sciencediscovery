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
 * Answers Escape while this dialog holds the top token.
 *
 * Both hooks below need the same listener; it is kept here so the ranking rule
 * — the token decides, and the event is only claimed when this dialog is the
 * one on top — is written once.
 */
function useEscapeHandler(
  token: RefObject<symbol | null>,
  enabled: boolean,
  onEscape: () => void,
  capture = false,
): void {
  useEffect(() => {
    if (!enabled || typeof document === "undefined") return;
    const onKeyDown = (event: KeyboardEvent) => {
      const current = token.current;
      if (current === null || !isTopDialog(current) || !claimsEscape(event)) return;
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
  }, [enabled, onEscape, token, capture]);
}

/**
 * Escape closes this dialog, if it is the topmost one.
 *
 * Registered on `document` because focus can be anywhere inside a dialog, and
 * every dialog registers on the same node, so the token is what decides which
 * one answers: a dialog opened over this one takes the key, and this one stays
 * open. `enabled` is for a dialog standing back on purpose — an artifact whose
 * full-screen viewer is above it leaves the key to the viewer.
 */
export function useTopmostEscape(
  onEscape: () => void,
  enabled = true,
  blocksSearch = true,
  capture = false,
): void {
  const token = useDialogToken(true, blocksSearch);
  useEscapeHandler(token, enabled, onEscape, capture);
}

/**
 * Escape for a surface that is mounted always and open only sometimes.
 *
 * `useTopmostEscape` takes its token at mount, which ranks an always-mounted
 * consumer by when it was rendered rather than by what is open. This one takes
 * the token when `open` turns true and gives it back when it turns false, so a
 * menu opened over the workspace panel's full screen answers Escape before the
 * panel does — one key closes one layer — and stops answering once it closes.
 */
export function useTopmostEscapeWhileOpen(onEscape: () => void, open: boolean, blocksSearch = true): void {
  const token = useDialogToken(open, blocksSearch);
  useEscapeHandler(token, open, onEscape);
}
