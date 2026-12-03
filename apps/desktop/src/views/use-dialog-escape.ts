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

import { useEffect, useRef, useSyncExternalStore, type RefObject } from "react";

import {
  claimsEscape,
  enterDialog,
  isTopDialog,
  leaveDialog,
  subscribeDialogs,
  topDialog,
} from "./dialog-escape.js";

/**
 * Escape closes this dialog, if it is the topmost one.
 *
 * Registered on `document` because focus can be anywhere inside a dialog, and
 * every dialog registers on the same node, so the token is what decides which
 * one answers: a dialog opened over this one takes the key, and this one stays
 * open. `enabled` is for a dialog standing back on purpose — an artifact whose
 * full-screen viewer is above it leaves the key to the viewer.
 *
 * The token is returned so a surface inside the dialog can prove it is the one
 * in front: the reading mode asks `topDialog` whether anything was opened over
 * the dialog before it fills the window (review round 4).
 *
 * `root` is the box the dialog draws in. A surface whose keyboard scope covers
 * the window uses it to stand back in favour of this dialog and keep Tab
 * inside it instead (review round 5).
 */
export function useTopmostEscape(
  onEscape: () => void,
  enabled = true,
  root?: RefObject<HTMLElement | null>,
): RefObject<symbol | null> {
  const token = useRef<symbol | null>(null);

  useEffect(() => {
    const entered = enterDialog(root === undefined ? undefined : () => root.current);
    token.current = entered;
    return () => {
      leaveDialog(entered);
      if (token.current === entered) token.current = null;
    };
  }, []);

  useEffect(() => {
    if (!enabled) return;
    const onKeyDown = (event: KeyboardEvent) => {
      const current = token.current;
      if (current === null || !isTopDialog(current) || !claimsEscape(event)) return;
      event.preventDefault();
      onEscape();
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [enabled, onEscape]);

  return token;
}

/**
 * The dialog in front, as a value a render can depend on.
 *
 * A surface that has to hide a control while a dialog stands over it cannot
 * read the stack once at mount: the stack changes while it is open (review
 * round 5). The snapshot is a token, so it only changes when the front
 * changes.
 */
export function useTopDialogToken(): symbol | null {
  return useSyncExternalStore(subscribeDialogs, topDialog, topDialog);
}
