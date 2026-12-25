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

import { LIST_DEFAULT_WIDTH } from "./panel-split.js";

/**
 * How wide the workspace panel is allowed to be, and what a drag does to it.
 *
 * Kept apart from the hook that applies it for the same reason `paths.ts` is
 * apart from the views: this is arithmetic with a right answer, and the test for
 * it should not need a DOM to run.
 */

/** The panel's starting width, and the width a fresh install gets. */
export const PANEL_DEFAULT_WIDTH = 720;

/**
 * Neither bound is a taste decision. Below the minimum the file tree's names,
 * sizes and ages stop fitting on one row; above the maximum a panel that used to
 * be a side column has become the main column, and the transcript it was opened
 * to comment on is the thing being squeezed.
 */
export const PANEL_MIN_WIDTH = 480;
export const PANEL_MAX_WIDTH = 1400;

/**
 * The panel's width when it holds only the list — no document is open in the
 * group on screen.
 *
 * It is the list's own default width plus the list's 16px horizontal padding
 * on each side, so the rows keep the width they have beside a document. This is
 * a rendering width only: `PANEL_WIDTH_STORAGE_KEY` keeps the reading width,
 * and the panel returns to it with the first document. It is deliberately below
 * `PANEL_MIN_WIDTH`; the reading floor is about a page, not a list.
 */
export const PANEL_COMPACT_WIDTH = LIST_DEFAULT_WIDTH + 32;

/**
 * What the panel costs the window besides its own width.
 *
 * The shell is the flex row in `design.css` — rail, middle column, panel — not
 * the three-column grid still written down in `shell.css`: `index.css` loads
 * that older partial first, so its `grid-template-columns` never applies and
 * the flex row below is what the panel actually sits in. `--d-rail` in
 * `tokens.css` defines the rail's width; `design.css` reads it back as
 * `width: var(--d-rail)` and `flex: 0 0 var(--d-rail)`.
 * `.main-area` and `.workspace-panel` each keep a 6px left margin
 * (`margin: 6px 0 6px 6px`), so 72 + 6 + 6 = 84px of the window is spent on
 * everything that is not the panel.
 *
 * The sidebar is in that sum only while it is on screen. The two columns share
 * the window (#1634): with the task column up the row is rail, sidebar, middle,
 * panel, so the panel's ceiling has to give back the sidebar's own width — see
 * `panelShellReserve`. A budget that forgot it would hand the panel room the row
 * does not have and squeeze the transcript to nothing.
 *
 * With both columns up the transcript can end up below `PANEL_MIN_CHAT_WIDTH`:
 * at 1280 the row spends 72 (rail) + 296 (sidebar) + 12 (gutters) = 380 on the
 * columns that are not the panel, and the panel's floor of 480 leaves the
 * transcript 420. That is the price of showing three columns, and it is stated
 * here rather than hidden: the alternative — refusing to show both — is the
 * defect this replaces.
 *
 * These are mirrored here rather than measured because the ceiling has to be
 * knowable on the first render, before anything is laid out — the panel must
 * not open wider than the window can afford and then snap back on the next
 * frame. The test reads the token, the live `.rail` literals and the two
 * margins back, and fails if any of them drifts away from these numbers.
 */
export const PANEL_RAIL_WIDTH = 72;
/** The gap `.main-area` and `.workspace-panel` each keep on their left. */
export const PANEL_SHELL_GUTTER = 6;
/** Rail plus both gutters: everything in the row that is not the panel. */
export const PANEL_SHELL_RESERVE = PANEL_RAIL_WIDTH + 2 * PANEL_SHELL_GUTTER;
/** The narrowest the conversation column may be squeezed to by a drag. */
export const PANEL_MIN_CHAT_WIDTH = 512;

/**
 * The task column's default width, mirroring `.sidebar`'s fallback in
 * `design.css`.
 *
 * The column is the user's to drag now (`use-sidebar-width.ts`); this is the
 * width a fresh install gets, and the width `App` gives the panel's budget
 * when there is no rendered column to read. 296 is what the column measured
 * before it could be dragged, so an upgrade does not move every layout.
 */
export const PANEL_SIDEBAR_WIDTH = 296;

/** The task column's starting width, and the width a fresh install gets. */
export const SIDEBAR_DEFAULT_WIDTH = PANEL_SIDEBAR_WIDTH;

/**
 * The task column's own two bounds.
 *
 * Below the minimum a session row keeps 12px of padding on each side and 38px
 * of hierarchy indent, so a 240px column still leaves about 150px for a title
 * next to its `⋯`. Above the maximum the column stops being a list beside the
 * conversation and becomes a second reading column.
 */
export const SIDEBAR_MIN_WIDTH = 240;
export const SIDEBAR_MAX_WIDTH = 480;

/**
 * The middle column's floor while the sidebar is also up.
 *
 * It has to hold the **widest** composer footer this build can draw, because the
 * floor is one number and the locale is not. The footer needs 235px of content
 * in zh-CN and 273 in English — "Ask for approval" is 125px against 87 — and the
 * composer adds 12px of padding and 2px of border while the column keeps 24px on
 * each side: 273 + 14 + 48 = 335 — and 335 still left the English footer 12px
 * too wide when the desktop job measured it (`en: at 1187 the three columns
 * stand together`: `scrollWidth - clientWidth` was 12), so the floor carries
 * that measurement: 348. A floor measured only in zh-CN (297) let English
 * overflow from 1149 to 1186 and clipped the send control at 1149-1154 (F4 on
 * #1634). `PANEL_MIN_CHAT_WIDTH` (512) is the transcript's own
 * comfort floor and stays as it is; this one only decides when three columns can
 * exist at all.
 */
export const PANEL_THREE_COLUMN_MIN_CHAT_WIDTH = 348;

/**
 * The narrowest window that can show three columns at this sidebar width:
 * rail, sidebar, gutters, the panel's floor and the composer's floor —
 * 84 + 296 + 480 + 348 = 1208 at the default width.
 *
 * Below this the panel does not stand beside the sidebar: `App` treats it as
 * closed, so `panel-open`/`workspace-hidden`, the bar's 工作区面板 control and
 * the panel itself agree with what is on screen. `shell.css` carries the same
 * threshold as a media query for the frame between a resize and React's
 * update; since the sidebar can now be dragged, the sheet can only mirror the
 * narrowest possible value (the minimum sidebar width), and the test reads both
 * back so neither can drift.
 */
export function threeColumnMinWidth(sidebarWidth: number = PANEL_SIDEBAR_WIDTH): number {
  return PANEL_SHELL_RESERVE + sidebarWidth + PANEL_MIN_WIDTH + PANEL_THREE_COLUMN_MIN_CHAT_WIDTH;
}

/** The old fixed threshold, still true at the default sidebar width. */
export const PANEL_THREE_COLUMN_MIN_WIDTH = threeColumnMinWidth();

/** The narrowest window in which the panel can be on screen at all.
 *
 *  Mirrors the `@media (max-width: 1100px)` rule in `shell.css`, which hides
 *  the panel whatever the sidebar is doing (and the 820px rule that hides it
 *  with the sidebar). Named here so the gate and the stylesheet agree about a
 *  width nobody would guess twice. */
export const PANEL_PANEL_MIN_VIEWPORT = 1101;

/** Whether the panel can be shown at this window width, sidebar or not. */
export function panelCanShow(viewportWidth: number): boolean {
  return viewportWidth >= PANEL_PANEL_MIN_VIEWPORT;
}

/** The narrowest window that can show the task column as a column.
 *
 *  Mirrors `@media (max-width: 820px) { .sidebar { display: none; } }` in
 *  `design.css`, which is the rule that actually hides the task column:
 *  `index.css` loads `shell.css` before `design.css`, so the 820px rule wins
 *  over the older 720px one. Below this width the shell treats the column as
 *  closed — the page head draws its expand control and the rail's 会话 entry
 *  opens the overlay drawer — instead of leaving the state saying open while
 *  CSS removed the column (#2205). */
export const SIDEBAR_VISIBLE_MIN_VIEWPORT = 821;

/** Whether the task column can be on screen as a column at this window width. */
export function sidebarCanShow(viewportWidth: number): boolean {
  return viewportWidth >= SIDEBAR_VISIBLE_MIN_VIEWPORT;
}

/** Whether the window is wide enough to show the panel beside the sidebar. */
export function threeColumnsFit(
  viewportWidth: number,
  sidebarWidth: number = PANEL_SIDEBAR_WIDTH,
): boolean {
  return viewportWidth >= threeColumnMinWidth(sidebarWidth);
}

/**
 * Whether the panel is on screen at all, given what the user asked for.
 *
 * Where the sidebar is up and three columns do not fit, the panel is closed —
 * not hidden. The distinction is the whole point: `panel-open` drives the
 * shell's classes and the bar's 工作区面板 control, so a panel that is hidden
 * while the state says it is open leaves the only control that could change it
 * with nothing to change (review F2 on #1634). The stored preference is not
 * touched, so widening the window brings the panel back.
 */
export function panelStandsOpen(
  workspaceOpen: boolean,
  sidebarOpen: boolean,
  viewportWidth: number,
  sidebarWidth: number = PANEL_SIDEBAR_WIDTH,
): boolean {
  // The base hide comes first: below 1101 the panel is not on screen whatever
  // the columns do, so reporting it open there leaves `panel-open` on with no
  // panel and takes the bar's toggle away with it (F6, F7 on #1634).
  return workspaceOpen && panelCanShow(viewportWidth)
    && (!sidebarOpen || threeColumnsFit(viewportWidth, sidebarWidth));
}

/** What the row spends on everything that is not the panel: rail, gutters, and
 *  the task column when it shares the window with the panel. */
export function panelShellReserve(
  sidebarOpen = false,
  sidebarWidth: number = PANEL_SIDEBAR_WIDTH,
): number {
  return PANEL_SHELL_RESERVE + (sidebarOpen ? sidebarWidth : 0);
}

/** How far one arrow key moves the splitter; four times that with `Shift`. */
export const PANEL_NUDGE_STEP = 16;
export const PANEL_NUDGE_STRIDE = 4 * PANEL_NUDGE_STEP;

/**
 * The next width while the panel's left edge is being dragged.
 *
 * The panel is on the right, so its edge moves the other way from the pointer:
 * dragging right makes it narrower. A drag that outruns the bounds is not
 * clamped here — the pointer can keep going, and `clampPanelWidth` folds the
 * overshoot away — so the edge picks up exactly where the pointer is when it
 * comes back.
 */
export function panelWidthFromDrag(startWidth: number, startX: number, clientX: number): number {
  return startWidth - (clientX - startX);
}

/** Fold a width into the panel's own two bounds, and nothing else. This is what
 *  the user asked for; `clampPanelWidth` is what they get. */
export function boundedPanelWidth(width: number): number {
  return Math.max(PANEL_MIN_WIDTH, Math.min(width, PANEL_MAX_WIDTH));
}

/**
 * The widest the panel can be laid out at, given the width of the window.
 *
 * The panel shares the row with the rail and the two gutters, and the middle
 * column keeps `PANEL_MIN_CHAT_WIDTH` for the conversation; whatever is left
 * over is the panel's ceiling.
 *
 * Exported because the keyboard nudge has to ask the same question before it
 * writes a width down: a press past this ceiling is not a width the window can
 * show, so it must not replace the width the user chose on a larger window (see
 * `use-panel-width.ts`).
 */
export function panelCeiling(
  viewportWidth: number,
  sidebarOpen = false,
  sidebarWidth: number = PANEL_SIDEBAR_WIDTH,
): number {
  return Math.min(
    PANEL_MAX_WIDTH,
    viewportWidth - panelShellReserve(sidebarOpen, sidebarWidth) - PANEL_MIN_CHAT_WIDTH,
  );
}

/**
 * Fold a width into what the current window can actually show.
 *
 * A window too narrow for the floor keeps the floor. The panel is not on
 * screen that narrow anyway: `shell.css` hides it below
 * `threeColumnMinWidth(SIDEBAR_MIN_WIDTH)` (1152) while the sidebar is up, and
 * at 1100px and below whether or not it is, with `display: none !important`,
 * which no later `design.css` rule can override (`design.css` also hides it,
 * with the sidebar, at 820px). So this is only ever reached on the way down, and
 * a panel that is briefly wider than its column beats one that collapses to
 * nothing while the window is being resized.
 *
 * This is applied to what is rendered, not to what is remembered. A window that
 * is narrowed and widened again has to give the panel back, and a width that had
 * been overwritten by the ceiling would not come back; see `use-panel-width.ts`.
 */
export function clampPanelWidth(
  width: number,
  viewportWidth: number,
  sidebarOpen = false,
  sidebarWidth: number = PANEL_SIDEBAR_WIDTH,
): number {
  return Math.max(PANEL_MIN_WIDTH, Math.min(boundedPanelWidth(width), panelCeiling(viewportWidth, sidebarOpen, sidebarWidth)));
}

/**
 * A width read back from storage, which is only trusted as far as its type.
 *
 * Anything else — a string from an older shape, a `null`, a formatter's
 * `NaN` — is indistinguishable from "never set", and the default is a better
 * answer than a guess at what the number meant.
 */
export function storedPanelWidth(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return PANEL_DEFAULT_WIDTH;
  return value;
}

/** Fold a sidebar width into its own two bounds, and nothing else. This is what
 *  the user asked for; `clampSidebarWidth` is what they get. */
export function boundedSidebarWidth(width: number): number {
  return Math.max(SIDEBAR_MIN_WIDTH, Math.min(width, SIDEBAR_MAX_WIDTH));
}

/**
 * The widest the task column can be laid out at, given the window.
 *
 * Two floors compete for the width the column takes. With the panel closed the
 * conversation is the only other column, and it keeps `PANEL_MIN_CHAT_WIDTH`
 * (512) before the sidebar may take the rest: at 900px the sidebar stops at
 * 304. With the panel on screen the row is rail, sidebar, conversation, panel,
 * and the sidebar may only take what still leaves the panel its 480px floor
 * and the composer its 348px one: `viewport - 84 - 480 - 348`, which is why
 * 1300px stops the sidebar at 388 and 1392px is the first width that gives it
 * all 480.
 *
 * The sidebar's own minimum wins over both: below 836px even 240px leaves the
 * conversation under 512, and hiding the column there would be worse than a
 * conversation one line narrower.
 */
export function sidebarCeiling(viewportWidth: number, panelOpen = false): number {
  const besideChat = viewportWidth - PANEL_SHELL_RESERVE - PANEL_MIN_CHAT_WIDTH;
  const besidePanel = panelOpen
    ? viewportWidth - PANEL_SHELL_RESERVE - PANEL_MIN_WIDTH - PANEL_THREE_COLUMN_MIN_CHAT_WIDTH
    : Number.POSITIVE_INFINITY;
  return Math.min(SIDEBAR_MAX_WIDTH, besideChat, besidePanel);
}

/**
 * Fold a width into what the current window can actually show.
 *
 * Applied to what is rendered, not to what is remembered: a window that is
 * narrowed and widened again has to give the column back, and a width that had
 * been overwritten by the ceiling would not come back. See
 * `use-sidebar-width.ts`.
 */
export function clampSidebarWidth(width: number, viewportWidth: number, panelOpen = false): number {
  return Math.max(
    SIDEBAR_MIN_WIDTH,
    Math.min(boundedSidebarWidth(width), sidebarCeiling(viewportWidth, panelOpen)),
  );
}

/**
 * The next width while the task column's right edge is being dragged.
 *
 * The column is on the left, so its edge moves with the pointer: dragging
 * right makes it wider. A drag that outruns the bounds is not clamped to the
 * window ceiling here — the pointer can keep going, and `clampSidebarWidth`
 * folds the overshoot away at render — so the edge picks up exactly where the
 * pointer is when it comes back.
 */
export function sidebarWidthFromDrag(startWidth: number, startX: number, clientX: number): number {
  return startWidth + (clientX - startX);
}

/** A sidebar width read back from storage, trusted only as far as its type. */
export function storedSidebarWidth(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return SIDEBAR_DEFAULT_WIDTH;
  return value;
}
