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
interface OpenDialog {
  /** The box the dialog draws in, when it registered one: a surface whose own
   *  keyboard scope has to stand back needs to know which box is in front. */
  root?: () => HTMLElement | null;
  token: symbol;
}

const openDialogs: OpenDialog[] = [];

/** Called whenever a dialog opens or closes, so a surface can re-read the
 *  stack instead of keeping a copy of it (review round 5). */
const listeners = new Set<() => void>();

function notify(): void {
  for (const listener of [...listeners]) listener();
}

/** Registers a freshly opened dialog and returns the token it is known by.
 *  `root` is where the dialog draws, for a scope that needs the box itself. */
export function enterDialog(root?: () => HTMLElement | null): symbol {
  const token = Symbol("dialog");
  openDialogs.push({ root, token });
  notify();
  return token;
}

/** Forgets a dialog that has closed. Safe to call for a token already gone. */
export function leaveDialog(token: symbol): void {
  const index = openDialogs.findIndex((entry) => entry.token === token);
  if (index < 0) return;
  openDialogs.splice(index, 1);
  notify();
}

/** Whether this dialog is the one a key press is meant for. */
export function isTopDialog(token: symbol): boolean {
  return openDialogs.at(-1)?.token === token;
}

/**
 * The dialog in front, or null when none is open.
 *
 * A surface that would open a layer of its own asks this before answering the
 * keyboard: a modal already above it hides the new layer while taking its
 * place in the stack, so the Escape that follows would close something the
 * reader never saw (review round 4). It is also how a surface says "I am the
 * dialog itself": passing its own token proves nothing is above it.
 */
export function topDialog(): symbol | null {
  return openDialogs.at(-1)?.token ?? null;
}

/**
 * The box of the dialog in front, when it registered one.
 *
 * The reading layer covers the window, so its Tab scope is the only thing
 * holding the keyboard inside it. A dialog opened over that layer owns the
 * keyboard instead, and this is the box whose controls Tab must stay in while
 * it is up (review round 5). A dialog that registered no box — a settings
 * page, a prompt — leaves the browser's own order alone rather than handing
 * Tab back to a layer nobody can see.
 */
export function topDialogRoot(): HTMLElement | null {
  return openDialogs.at(-1)?.root?.() ?? null;
}

/** Subscribes to the stack changing. Returns the way to stop listening. */
export function subscribeDialogs(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}
