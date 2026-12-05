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
 * Whether this keydown is an Escape nobody has claimed yet.
 *
 * Dialogs stack, and their listeners are on different nodes: the settings
 * dialog listens on `window`, while the confirmation it opens listens on
 * `document`, which the key reaches first on its way up. The topmost dialog
 * claims the key by calling `preventDefault`; this rule is how every dialog
 * below it sees that claim and stays open. Without it one Escape closes the
 * confirmation *and* the settings behind it, which is the opposite of what a
 * stacked dialog is for.
 *
 * Only the two fields the rule reads are asked for, so it can be tested
 * without a DOM, the way the rest of this app's view rules are.
 */
export function claimsEscape(event: { defaultPrevented: boolean; key: string }): boolean {
  return event.key === "Escape" && !event.defaultPrevented;
}

/**
 * The dialogs that are open, in the order they were opened.
 *
 * `claimsEscape` only ranks dialogs whose listeners sit on different nodes.
 * On one node the key reaches listeners in registration order, which is mount
 * order, so the dialog that opened *first* acts on it and the one opened over
 * it stays. That is what an artifact citation inside a report's artifact
 * dialog hit: both dialogs listen on `document` (focus can be anywhere inside
 * them), so pressing the citation's evidence chip opened a card over the
 * dialog, and Escape closed the dialog underneath while the card stayed.
 *
 * A dialog therefore takes a token when it opens and asks whether it is still
 * the last one before acting on Escape. Closing order decides, not mount
 * order. `useTopmostEscape` is the React wrapper every dialog uses.
 */
const openDialogs: Array<{ token: symbol; blocksSearch: boolean }> = [];

/** Registers a freshly opened dialog and returns the token it is known by.
 *
 *  `blocksSearch` is what a shortcut that opens a surface of its own asks about:
 *  a dialog owns the keyboard and must not have a palette opened over it, but a
 *  surface the reader is *in* rather than *under* — the full-screen reading mode
 *  the search is meant to stand down — takes a token for the Escape ranking and
 *  still lets the shortcut through (#1732 queue review). */
export function enterDialog(blocksSearch = true): symbol {
  const token = Symbol("dialog");
  openDialogs.push({ token, blocksSearch });
  return token;
}

/** Forgets a dialog that has closed. Safe to call for a token already gone. */
export function leaveDialog(token: symbol): void {
  const index = openDialogs.findLastIndex((entry) => entry.token === token);
  if (index >= 0) openDialogs.splice(index, 1);
}

/** Whether this dialog is the one a key press is meant for. */
export function isTopDialog(token: symbol): boolean {
  return openDialogs.at(-1)?.token === token;
}

/**
 * Whether any dialog is open.
 *
 * A shortcut that opens a surface of its own asks this first: the surface would
 * otherwise mount behind the dialog the reader is looking at, put the focus in a
 * field they cannot see, and take the visible dialog out of reach.
 */
export function hasOpenDialog(): boolean {
  return openDialogs.some((entry) => entry.blocksSearch);
}

/**
 * The layers this app draws a dialog on, as one shared rule.
 *
 * `use-file-drop.ts` already declares it for "a drop belongs to this dialog":
 * the shared `.modal-backdrop`, the settings page's `.config-backdrop`, and any
 * element that declares itself modal (`[aria-modal="true"]` — the evolve
 * candidate inspector portals one of those, and it carries neither class). A
 * layer matching it is not "the page behind": it owns the keyboard while open.
 *
 * Reading the same rule here is the point — a second, narrower list is how the
 * guard ended up blind to the inspector (#1732 review, F7).
 */
import { DIALOG_SURFACE } from "../app/use-file-drop.js";

export { DIALOG_SURFACE };

/**
 * Whether a dialog is open on screen: in the shared stack, or drawn as a layer.
 *
 * The stack only knows the dialogs that register with `useTopmostEscape`; the
 * settings page, the settings drawer, the MCP modal, the research package, the
 * Idea Tree override, the evolve dialogs and the candidate inspector keep their
 * own escape handling and never register. Asking the document as well covers
 * them, so the shortcut cannot open a search behind a surface the reader is
 * looking at.
 */
export function hasOpenSurface(): boolean {
  if (hasOpenDialog()) return true;
  return typeof document !== "undefined" && document.querySelector(DIALOG_SURFACE) !== null;
}
