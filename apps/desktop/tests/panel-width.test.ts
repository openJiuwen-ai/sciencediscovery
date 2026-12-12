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

import { createTest } from "../../../test/support/tagged/compat.mjs";
const { test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64"] });
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createElement } from "react";

import {
  PANEL_DEFAULT_WIDTH,
  PANEL_MAX_WIDTH,
  PANEL_MIN_CHAT_WIDTH,
  PANEL_MIN_WIDTH,
  PANEL_NUDGE_STRIDE,
  PANEL_RAIL_WIDTH,
  PANEL_SHELL_GUTTER,
  PANEL_SHELL_RESERVE,
  PANEL_PANEL_MIN_VIEWPORT,
  PANEL_SIDEBAR_WIDTH,
  PANEL_THREE_COLUMN_MIN_CHAT_WIDTH,
  PANEL_THREE_COLUMN_MIN_WIDTH,
  SIDEBAR_DEFAULT_WIDTH,
  SIDEBAR_MAX_WIDTH,
  SIDEBAR_MIN_WIDTH,
  boundedSidebarWidth,
  clampPanelWidth,
  clampSidebarWidth,
  panelCanShow,
  panelCeiling,
  panelShellReserve,
  panelStandsOpen,
  panelWidthFromDrag,
  sidebarCeiling,
  sidebarWidthFromDrag,
  storedPanelWidth,
  storedSidebarWidth,
  threeColumnMinWidth,
  threeColumnsFit,
} from "../src/app/panel-width.js";
import { usePanelWidth, type PanelResize } from "../src/app/use-panel-width.js";
import { PANEL_WIDTH_STORAGE_KEY } from "../src/state/storage.js";
import { act, create } from "./support/dom-renderer.js";

// `react-test-renderer` only flushes effects inside `act` when the environment
// declares itself an act environment; the mounted tests here do.
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

/** One of the shell's stylesheets, as the browser receives it. */
function stylesheet(name: string): string {
  return readFileSync(new URL(`../src/styles/${name}`, import.meta.url), "utf8");
}

/**
 * Everything a selector declares at the sheet's top level, in cascade order.
 *
 * The sheet is scanned rather than pattern-matched per rule: a small brace-depth
 * scan keeps only depth-0 rules, skips the bodies of at-rules such as `@media`
 * (their declarations do not apply at every width), and splits a rule's selector
 * group on commas, so `.main-area, .foo { … }` counts for `.main-area` too.
 * Every matching top-level rule is kept, in source order: a later declaration is
 * the one the browser uses, and a guard that read only the first block would
 * pass while the live column had moved.
 */
function declarations(css: string, selector: string): string {
  const source = css.replace(/\/\*[\s\S]*?\*\//g, "");
  const wanted = selector.trim();
  const blocks: string[] = [];
  let depth = 0;
  let preludeStart = 0;
  let bodyStart = 0;
  let inAtRule = false;
  let prelude = "";
  for (let index = 0; index < source.length; index += 1) {
    const character = source[index];
    if (character === "{") {
      if (depth === 0) {
        prelude = source.slice(preludeStart, index);
        inAtRule = prelude.trimStart().startsWith("@");
        bodyStart = index + 1;
      }
      depth += 1;
    } else if (character === "}") {
      depth -= 1;
      if (depth === 0) {
        const groups = prelude.split(",").map(group => group.trim().replace(/\s+/g, " "));
        if (!inAtRule && groups.includes(wanted)) blocks.push(source.slice(bodyStart, index));
        preludeStart = index + 1;
      }
    } else if (character === ";" && depth === 0) {
      preludeStart = index + 1;
    }
  }
  assert.ok(blocks.length > 0, `no top-level rule for ${selector}`);
  return blocks.join(";");
}

/** The value the cascade ends with for `property`, or `undefined`. */
function declaration(block: string, property: string): string | undefined {
  const values = [...block.matchAll(new RegExp(`(?:^|[\\s;])${property}:\\s*([^;]+);`, "g"))];
  return values.at(-1)?.[1]?.trim();
}

/** A length from the sheet: `<n>px`, a bare `0`, or `var(--d-rail)` resolved
 *  through the token it names. */
function length(raw: string, rail: number): number {
  const literal = /^(\d+)(?:px)?$/.exec(raw);
  if (literal !== null) return Number(literal[1]);
  if (/^var\(\s*--d-rail\s*\)$/.test(raw)) return rail;
  assert.fail(`unexpected length: ${raw}`);
}

/** A rule's effective value for `property`, resolved as a length. */
function lengthOf(block: string, property: string, rail: number): number {
  const raw = declaration(block, property);
  assert.ok(raw !== undefined, `the rule declares no ${property}`);
  return length(raw, rail);
}

/** The basis a `flex: 0 0 <length>` shorthand fixes for a column. */
function flexBasis(block: string, rail: number): number {
  const raw = declaration(block, "flex");
  assert.ok(raw !== undefined, "the rule declares no flex");
  const shorthand = /^0\s+0\s+(.+)$/.exec(raw);
  assert.ok(shorthand !== null, `unexpected flex shorthand: ${raw}`);
  return length(shorthand[1] ?? "", rail);
}

/** The width a rule's effective margins spend on the left and right sides;
 *  a rule that declares no margin spends nothing. */
function horizontalMargin(block: string, rail: number): number {
  let left = 0;
  let right = 0;
  for (const match of block.matchAll(/(?:^|[\s;])(margin(?:-left|-right|-inline)?):\s*([^;]+);/g)) {
    const property = match[1] ?? "";
    const values = (match[2] ?? "").trim().split(/\s+/).map(value => length(value, rail));
    // `margin` is top/right/bottom/left, with the shorter forms folded out.
    const first = values[0] ?? 0;
    const second = values[1] ?? first;
    const fourth = values[3] ?? second;
    if (property === "margin-left") left = first;
    else if (property === "margin-right") right = first;
    else if (property === "margin-inline") {
      left = first;
      right = second;
    } else {
      right = second;
      left = fourth;
    }
  }
  return left + right;
}

test("the panel's edge follows the pointer, and the panel is on the right", () => {
  // Dragging the edge left widens the panel: the edge is what moves, not the
  // width. Getting this backwards makes the panel run away from the cursor.
  assert.equal(panelWidthFromDrag(360, 1000, 960), 400);
  assert.equal(panelWidthFromDrag(360, 1000, 1040), 320);
  assert.equal(panelWidthFromDrag(360, 1000, 1000), 360);
});

test("a drag that runs past a bound comes back where the pointer is", () => {
  // The floor is applied afterwards, so pulling the pointer far past it and
  // returning has to land on the same width — not on a panel that has to be
  // dragged back by the whole overshoot first.
  const overshot = panelWidthFromDrag(300, 1000, 1400);
  assert.ok(overshot < PANEL_MIN_WIDTH);
  assert.equal(clampPanelWidth(overshot, 1600), PANEL_MIN_WIDTH);
  assert.equal(panelWidthFromDrag(300, 1000, 900), 400);
});

test("the width stays between the two bounds", () => {
  // A window wide enough for the panel's own maximum, so the ceiling being
  // tested is the panel's rather than the window's.
  assert.equal(clampPanelWidth(120, 2400), PANEL_MIN_WIDTH);
  assert.equal(clampPanelWidth(2000, 2400), PANEL_MAX_WIDTH);
  assert.equal(clampPanelWidth(500, 2400), 500);
});

test("a window too narrow to hold both columns keeps the panel usable", () => {
  // Below the rail, the gutters and a readable transcript there is no width
  // that fits; the panel keeps its floor and the stylesheets hide it.
  const viewport = PANEL_SHELL_RESERVE + PANEL_MIN_CHAT_WIDTH - 20;
  // What the arithmetic would allow is less than the panel's own floor, and the
  // floor is what survives: a panel squeezed to 100px shows nothing.
  assert.equal(clampPanelWidth(PANEL_MAX_WIDTH, viewport), PANEL_MIN_WIDTH);
  assert.equal(clampPanelWidth(PANEL_DEFAULT_WIDTH, PANEL_SHELL_RESERVE), PANEL_MIN_WIDTH);
});

test("the ceiling leaves the transcript its minimum", () => {
  // Wide enough that the window's ceiling is above the panel's floor, so the
  // arithmetic below is the one the panel actually receives.
  const viewport = 1600;
  const ceiling = clampPanelWidth(PANEL_MAX_WIDTH, viewport);
  assert.equal(ceiling, viewport - PANEL_SHELL_RESERVE - PANEL_MIN_CHAT_WIDTH);
  // Nothing reflows around the panel, so the panel is the column that gives
  // way, and the three columns still account for the whole window.
  assert.equal(ceiling + PANEL_SHELL_RESERVE + PANEL_MIN_CHAT_WIDTH, viewport);
});

test("with the sidebar closed the reserve is the rail and its gutters", () => {
  // Measured in headless Chromium against the real `index.css` at a 1400px
  // window with the panel open and the task column collapsed: the rail is 72px,
  // `.main-area` starts at 78 and is 788px wide while a 528px panel is open, and
  // a 804px panel leaves the transcript exactly `PANEL_MIN_CHAT_WIDTH`. So
  // 1400 - 804 - 512 = 84 is what the row spends beside the panel.
  assert.equal(clampPanelWidth(PANEL_MAX_WIDTH, 1400), 804);
  assert.equal(panelShellReserve(), PANEL_SHELL_RESERVE);
  assert.equal(panelShellReserve(false), PANEL_SHELL_RESERVE);
  assert.equal(1400 - 804, PANEL_SHELL_RESERVE + PANEL_MIN_CHAT_WIDTH);
});

test("with the sidebar open the reserve carries its column too (#1634)", () => {
  // The two columns share the row now: rail, sidebar, transcript, panel. At
  // 1400 that is 72 + 296 + 12 = 380 spent before the transcript and the panel
  // get their turn, so the panel's ceiling drops by exactly the sidebar.
  assert.equal(panelShellReserve(true), PANEL_SHELL_RESERVE + PANEL_SIDEBAR_WIDTH);
  assert.equal(PANEL_SIDEBAR_WIDTH, 296);
  assert.equal(clampPanelWidth(PANEL_MAX_WIDTH, 1400, true), 1400 - 380 - PANEL_MIN_CHAT_WIDTH);
  assert.equal(clampPanelWidth(PANEL_MAX_WIDTH, 1400) - clampPanelWidth(PANEL_MAX_WIDTH, 1400, true), PANEL_SIDEBAR_WIDTH);
  // 1280 is the window the report opens at: 1280 - 380 - 512 = 388, which is
  // below the panel's own floor, so the floor wins and the transcript takes the
  // 420 that is left. That is the three-column trade, stated as a number.
  assert.equal(panelCeiling(1280, true), 388);
  assert.equal(clampPanelWidth(PANEL_DEFAULT_WIDTH, 1280, true), PANEL_MIN_WIDTH);
  assert.equal(1280 - panelShellReserve(true) - PANEL_MIN_WIDTH, 420);
  // Wide enough for the panel's own maximum, the sidebar does not shrink it.
  assert.equal(clampPanelWidth(PANEL_MAX_WIDTH, 2400, true), PANEL_MAX_WIDTH);
});

test("three columns are only drawn while the composer row still fits (#1634 P2)", () => {
  // 72 rail + 296 sidebar + 12 gutters + 480 panel + 348 composer = 1208. The
  // floor takes the widest footer this build draws, not the zh-CN one: English
  // says "Ask for approval", and the desktop job measured the English footer 12px
  // too wide at 335, so the column carries 348 (F4).
  assert.equal(PANEL_THREE_COLUMN_MIN_WIDTH, 1208);
  assert.equal(
    PANEL_THREE_COLUMN_MIN_WIDTH,
    panelShellReserve(true) + PANEL_MIN_WIDTH + PANEL_THREE_COLUMN_MIN_CHAT_WIDTH,
  );
  // One pixel narrower, the middle column is under the composer's floor.
  const middle = PANEL_THREE_COLUMN_MIN_WIDTH - 1
    - (PANEL_SHELL_RESERVE + PANEL_SIDEBAR_WIDTH + PANEL_MIN_WIDTH);
  assert.equal(middle, 347);
  assert.ok(middle < PANEL_THREE_COLUMN_MIN_CHAT_WIDTH, "the edge is where the composer stops fitting");
  // The helper `App` gates on flips exactly there.
  assert.equal(threeColumnsFit(1207), false, "1207 leaves the composer a pixel short");
  assert.equal(threeColumnsFit(1208), true, "1208 is the first width that holds it");

  // The base rule in shell.css hides the panel at 1100 and below whatever the
  // columns do, so the gate has to know that width too (F6, F7).
  assert.equal(panelCanShow(1100), false, "shell.css hides the panel at 1100");
  assert.equal(panelCanShow(1101), true, "1101 is the first width that can show it");
  assert.equal(PANEL_PANEL_MIN_VIEWPORT, 1101);

  // The gate `App` uses: with the sidebar up the panel is closed below the
  // boundary (not hidden while the state says open), and the stored preference
  // still brings it back on a wider window.
  assert.equal(panelStandsOpen(true, true, 1207), false, "closed beside the sidebar below the boundary");
  assert.equal(panelStandsOpen(true, true, 1208), true, "open from the boundary up");
  assert.equal(panelStandsOpen(true, false, 900), false, "below the panel's own minimum it cannot be open at all");
  assert.equal(panelStandsOpen(true, false, 1101), true, "once it fits, the sidebar is not in the way");
  // Inside the band the folded column is what lets the panel through: the gate
  // is read with the effective column, so every entry into the panel behaves the
  // same way (F8, F10).
  assert.equal(panelStandsOpen(true, false, 1150), true, "with the column folded, the band can show the panel");
  assert.equal(panelStandsOpen(true, true, 1150), false, "with it up, the band cannot");
  assert.equal(panelStandsOpen(false, true, 1280), false, "a closed panel stays closed");

  // The stylesheet drops the panel below the narrowest three-column window,
  // and only while the task column is up — the guard is what makes the rule
  // sidebar-aware. 1152 = 84 + 240 (the column's floor) + 480 + 348.
  const shell = readFileSync(new URL("../src/styles/shell.css", import.meta.url), "utf8");
  assert.match(
    shell,
    /@media \(max-width: 1151px\) \{\s*\.app-shell:not\(\.sidebar-hidden\) \.workspace-panel \{ display: none !important; \}/u,
    "shell.css drops the third column below threeColumnMinWidth(SIDEBAR_MIN_WIDTH) with the sidebar up",
  );
  assert.equal(threeColumnMinWidth(SIDEBAR_MIN_WIDTH), 1152);
});

test("the sidebar width is the one design.css lays out", () => {
  // A drift guard for the copied constant, like the rail's: `.sidebar` is the
  // column the panel now shares the row with, so the arithmetic above is only
  // right while these two numbers agree. The width is a variable now (the user
  // drags it), so the sheet carries the default as the variable's fallback.
  const design = stylesheet("design.css");
  const sidebar = declarations(design, ".sidebar");
  assert.equal(declaration(sidebar, "width"), `var(--d-sidebar, ${PANEL_SIDEBAR_WIDTH}px)`);
  assert.equal(declaration(sidebar, "flex"), `0 0 var(--d-sidebar, ${PANEL_SIDEBAR_WIDTH}px)`);
  assert.equal(SIDEBAR_DEFAULT_WIDTH, PANEL_SIDEBAR_WIDTH);
  // The other two side columns keep the literal the task column used to have.
  const settings = declarations(design, ".settings-side");
  assert.equal(lengthOf(settings, "width", PANEL_RAIL_WIDTH), PANEL_SIDEBAR_WIDTH);
  assert.equal(flexBasis(settings, PANEL_RAIL_WIDTH), PANEL_SIDEBAR_WIDTH);
});

test("the task column's drag follows the pointer and folds into its bounds", () => {
  // The column is on the left, so its edge moves with the pointer: dragging
  // right widens it. The panel's edge moves the other way, and mixing the two
  // makes the column run away from the cursor.
  assert.equal(sidebarWidthFromDrag(296, 1000, 1064), 360);
  assert.equal(sidebarWidthFromDrag(296, 1000, 936), 232);
  assert.equal(sidebarWidthFromDrag(296, 1000, 1000), 296);
  assert.equal(boundedSidebarWidth(120), SIDEBAR_MIN_WIDTH);
  assert.equal(boundedSidebarWidth(900), SIDEBAR_MAX_WIDTH);
});

test("the task column keeps the conversation and the panel their floors", () => {
  // Alone beside the conversation, the column stops where the transcript would
  // fall under 512: 900 - 84 - 512 = 304.
  assert.equal(sidebarCeiling(900), 304);
  assert.equal(clampSidebarWidth(480, 900), 304);
  // Below 836 even the column's floor leaves the transcript under 512; the
  // floor wins, because a 240px list is better than a hidden one.
  assert.equal(sidebarCeiling(821), 225);
  assert.equal(clampSidebarWidth(480, 821), SIDEBAR_MIN_WIDTH);
  // With the panel on screen the row also owes it 480 and the composer 348:
  // 1300 - 84 - 480 - 348 = 388, and 1392 is the first width that gives the
  // column its own maximum.
  assert.equal(sidebarCeiling(1300, true), 388);
  assert.equal(clampSidebarWidth(480, 1300, true), 388);
  assert.equal(clampSidebarWidth(480, 1392, true), SIDEBAR_MAX_WIDTH);
  // A window far wider than the column's own maximum still stops at 480.
  assert.equal(clampSidebarWidth(480, 2400), SIDEBAR_MAX_WIDTH);
});

test("the panel's budget is arithmetic on the rendered sidebar width", () => {
  // The regression this guards: a 480px column at 1300 leaves the row
  // 72 + 480 + 12 + 480 + 348 = 1392, so three columns do not fit even though
  // they did at the old fixed 296. Reading the constant instead of the
  // rendered width would let the composer be squeezed (F4 on #1634).
  assert.equal(threeColumnMinWidth(SIDEBAR_MAX_WIDTH), 1392);
  assert.equal(threeColumnsFit(1300, SIDEBAR_MAX_WIDTH), false);
  assert.equal(threeColumnsFit(1392, SIDEBAR_MAX_WIDTH), true);
  assert.equal(threeColumnsFit(1300, SIDEBAR_MIN_WIDTH), true);
  assert.equal(panelShellReserve(true, SIDEBAR_MAX_WIDTH), PANEL_SHELL_RESERVE + SIDEBAR_MAX_WIDTH);
  assert.equal(panelStandsOpen(true, true, 1300, SIDEBAR_MAX_WIDTH), false);
  assert.equal(panelStandsOpen(true, true, 1392, SIDEBAR_MAX_WIDTH), true);
  // 1400 - 84 - 480 - 512 = 324, under the panel's own floor, so the floor is
  // what it renders at — the same rule as the fixed-width case.
  assert.equal(panelCeiling(1400, true, SIDEBAR_MAX_WIDTH), 324);
  assert.equal(clampPanelWidth(PANEL_MAX_WIDTH, 1400, true, SIDEBAR_MAX_WIDTH), PANEL_MIN_WIDTH);
});

test("the ceiling and the transcript's minimum meet at the binding edge", () => {
  // The edge is the narrowest window where the panel can reach its own
  // maximum: one pixel less and the window's ceiling, not `PANEL_MAX_WIDTH`,
  // is what the panel receives.
  const edge = PANEL_MAX_WIDTH + PANEL_SHELL_RESERVE + PANEL_MIN_CHAT_WIDTH;
  assert.equal(clampPanelWidth(PANEL_MAX_WIDTH, edge), PANEL_MAX_WIDTH);
  const below = edge - 1;
  const ceiling = clampPanelWidth(PANEL_MAX_WIDTH, below);
  assert.equal(ceiling, PANEL_MAX_WIDTH - 1);
  // At the edge and just under it the row is still exactly full: the ceiling
  // is what gives way, never the transcript's floor.
  assert.equal(PANEL_MAX_WIDTH + PANEL_SHELL_RESERVE + PANEL_MIN_CHAT_WIDTH, edge);
  assert.equal(ceiling + PANEL_SHELL_RESERVE + PANEL_MIN_CHAT_WIDTH, below);
});

test("the reserve mirrors the live rail and the margins in the stylesheets", () => {
  // A drift guard, not arithmetic: the constant is knowable before layout, so
  // it is copied rather than measured, and the copy is what goes stale — the
  // 360 this file used to carry outlived the grid it was taken from. Read the
  // stylesheets back so a change to either number fails here instead.
  const tokens = stylesheet("tokens.css");
  const token = /--d-rail:\s*(\d+)px;/.exec(tokens);
  assert.ok(token, "tokens.css no longer declares --d-rail");
  const railFromToken = Number(token[1]);
  assert.equal(railFromToken, PANEL_RAIL_WIDTH);

  // The live shell is `design.css`'s flex row: `index.css` loads it after
  // `shell.css`, so the older sheet's grid never lays the app out.
  const design = stylesheet("design.css");
  assert.equal(declaration(declarations(design, ".app-shell"), "display"), "flex");
  // `.rail` does not read the token — it repeats the number as two literals —
  // so checking the variable alone would pass while the column on screen had
  // already moved. Read the effective declarations and accept the token-based
  // form the design should eventually use: either way the width is the value
  // the browser lays out.
  const rail = declarations(design, ".rail");
  assert.equal(lengthOf(rail, "width", railFromToken), railFromToken);
  assert.equal(lengthOf(rail, "width", railFromToken), PANEL_RAIL_WIDTH);
  assert.equal(flexBasis(rail, railFromToken), PANEL_RAIL_WIDTH);
  // The rail earns no horizontal margin of its own; the whole reserve is its
  // column plus the left margin of the two columns that follow it.
  assert.equal(horizontalMargin(rail, railFromToken), 0);
  const gutters = horizontalMargin(declarations(design, ".main-area"), railFromToken)
    + horizontalMargin(declarations(design, ".workspace-panel"), railFromToken);
  assert.equal(gutters, 2 * PANEL_SHELL_GUTTER);
  assert.equal(PANEL_SHELL_RESERVE, PANEL_RAIL_WIDTH + gutters);
});

test("full screen reaches from the conversation column's edge and keeps the panel's place in the row", () => {
  // In full screen the panel is as wide as the conversation column and its own
  // column together: from where the conversation column starts to the window's
  // right edge, which is where the panel already ends. The inset is the rail,
  // its gutter and, while the three columns stand together, the task column.
  // It is the reserve's numbers written once more, so they are read back the
  // same way: a change to any of them fails here instead of on screen.
  const design = stylesheet("design.css");
  const rail = `var(--d-rail, ${PANEL_RAIL_WIDTH}px)`;
  const gutter = `${PANEL_SHELL_GUTTER}px`;
  assert.equal(
    declaration(declarations(design, ".app-shell"), "--panel-fullscreen-inset"),
    `calc(${rail} + ${gutter})`,
  );
  assert.equal(
    declaration(declarations(design, ".app-shell:not(.sidebar-hidden)"), "--panel-fullscreen-inset"),
    `calc(${rail} + ${gutter} + var(--d-sidebar, ${PANEL_SIDEBAR_WIDTH}px))`,
  );

  const fullscreen = declarations(design, ".workspace-panel.is-fullscreen");
  assert.equal(declaration(fullscreen, "width"), "calc(100vw - var(--panel-fullscreen-inset))");
  // The margin gives back exactly what the width took, so the panel takes the
  // same room from the shell's row as it does in its column: the conversation
  // keeps its width under the panel and is not laid out again when it returns.
  assert.equal(
    declaration(fullscreen, "margin-left"),
    `calc(var(--panel-width, ${PANEL_DEFAULT_WIDTH}px) + ${gutter} - 100vw + var(--panel-fullscreen-inset))`,
  );
  for (const viewport of [1200, 1440, 1920]) {
    for (const sidebar of [false, true]) {
      for (const panel of [PANEL_MIN_WIDTH, 720, PANEL_MAX_WIDTH]) {
        const inset = PANEL_RAIL_WIDTH + PANEL_SHELL_GUTTER + (sidebar ? PANEL_SIDEBAR_WIDTH : 0);
        const width = viewport - inset;
        const margin = panel + PANEL_SHELL_GUTTER - viewport + inset;
        assert.equal(width + margin, panel + PANEL_SHELL_GUTTER, `${viewport}px window, panel ${panel}px`);
        assert.equal(viewport - width, inset, "the panel's left edge is the conversation column's");
      }
    }
  }

  // Above the rail and the conversation column, below every dialog: one opened
  // from the document — a cited artifact, a memory card — still paints over it.
  const layer = Number(declaration(fullscreen, "z-index"));
  assert.ok(layer > Number(declaration(declarations(design, ".rail"), "z-index")));
  const dialogs = Number(declaration(declarations(stylesheet("overlays.css"), ".modal-backdrop"), "z-index"));
  assert.ok(layer < dialogs);
  // A menu opened from the session column floats over the panel, and still
  // under the dialogs and the guide.
  const menus = Number(declaration(declarations(stylesheet("shell.css"), ".ctx-menu"), "z-index"));
  assert.ok(menus > layer);
  assert.ok(menus < dialogs);
});

test("a stored width is only trusted as far as its type", () => {
  assert.equal(storedPanelWidth(480), 480);
  // A value from an older shape, or one that never parsed, is the same as no
  // value at all — the default beats a guess.
  assert.equal(storedPanelWidth("480"), PANEL_DEFAULT_WIDTH);
  assert.equal(storedPanelWidth(undefined), PANEL_DEFAULT_WIDTH);
  assert.equal(storedPanelWidth(null), PANEL_DEFAULT_WIDTH);
  assert.equal(storedPanelWidth(Number.NaN), PANEL_DEFAULT_WIDTH);
  assert.equal(storedSidebarWidth(360), 360);
  assert.equal(storedSidebarWidth("360"), SIDEBAR_DEFAULT_WIDTH);
  assert.equal(storedSidebarWidth(undefined), SIDEBAR_DEFAULT_WIDTH);
  assert.equal(storedSidebarWidth(Number.NaN), SIDEBAR_DEFAULT_WIDTH);
});

test("the ceiling counts both gutters and stops at the panel's own maximum", () => {
  // #1296 recorded 924 / 864 / 704 as the Measured ceilings. Those were taken
  // before the two 6px margins were counted (`.main-area` and
  // `.workspace-panel` each keep `margin: 6px 0 6px 6px`), so every one of them
  // is 12px too generous: 1500 - 84 - 512 = 904, and 1280 - 84 - 512 = 684.
  assert.equal(panelCeiling(1500), 904);
  assert.equal(panelCeiling(1280), 684);
  // Wide enough, and the panel's own maximum is the ceiling instead.
  assert.equal(panelCeiling(1800), PANEL_MAX_WIDTH);
  assert.equal(clampPanelWidth(PANEL_MAX_WIDTH, 1500), 904);
});

/**
 * The wrapper `App` is not: it mounts the width hook against a fake window, so
 * the keyboard path can be pressed the way the splitter presses it. Only the
 * width is read back; that is what the splitter's `aria-valuenow` shows.
 */
let latest: PanelResize | undefined;

function Probe(): null {
  latest = usePanelWidth();
  return null;
}

interface FakeShell {
  /** What is in `PANEL_WIDTH_STORAGE_KEY`, parsed the way the hook reads it. */
  remembered(): unknown;
  /** Lay the window out at a new viewport width, as a resize does. */
  resizeTo(viewportWidth: number): Promise<void>;
  restore(): void;
}

function installShell(viewportWidth: number, rememberedWidth: number): FakeShell {
  const globals = globalThis as unknown as Record<string, unknown>;
  const previous = new Map<string, PropertyDescriptor | undefined>();
  const install = (key: string, value: unknown): void => {
    if (!previous.has(key)) previous.set(key, Object.getOwnPropertyDescriptor(globals, key));
    // Node 22 exposes some of these as getters, so a descriptor is the only way
    // in and the only way back out.
    Object.defineProperty(globals, key, { configurable: true, value, writable: true });
  };
  const values = new Map<string, string>([[PANEL_WIDTH_STORAGE_KEY, JSON.stringify(rememberedWidth)]]);
  install("localStorage", {
    getItem: (key: string) => values.get(key) ?? null,
    removeItem: (key: string) => { values.delete(key); },
    setItem: (key: string, value: string) => { values.set(key, String(value)); },
  });
  const listeners = new Set<() => void>();
  const fakeWindow = {
    innerWidth: viewportWidth,
    addEventListener: (type: string, listener: () => void) => {
      if (type === "resize") listeners.add(listener);
    },
    removeEventListener: (type: string, listener: () => void) => { listeners.delete(listener); },
  };
  install("window", fakeWindow);

  return {
    remembered: () => JSON.parse(values.get(PANEL_WIDTH_STORAGE_KEY) ?? "null"),
    resizeTo: async (next: number) => {
      fakeWindow.innerWidth = next;
      await act(async () => { for (const listener of listeners) listener(); });
    },
    restore: () => {
      for (const [key, descriptor] of previous) {
        if (descriptor) Object.defineProperty(globals, key, descriptor);
        else delete globals[key];
      }
    },
  };
}

async function mount(): Promise<ReturnType<typeof create>> {
  let renderer: ReturnType<typeof create> | undefined;
  await act(async () => {
    renderer = create(createElement(Probe));
  });
  return renderer!;
}

test("a nudge the window cannot show leaves the remembered width alone", async () => {
  // 1280 - 84 - 512 = 684, so the 720 the user chose cannot be laid out. One
  // Shift+ArrowLeft used to write that capped 684 down in its place, and the
  // remembered width was gone for good (#1296).
  const shell = installShell(1280, 720);
  try {
    const renderer = await mount();
    assert.equal(latest?.width, 684);
    await act(async () => { latest?.nudge(PANEL_NUDGE_STRIDE); });
    assert.equal(shell.remembered(), 720);
    assert.equal(latest?.width, 684);
    // Widening the window gives the user's width back, which a written-down
    // ceiling would have made impossible.
    await shell.resizeTo(1800);
    assert.equal(latest?.width, 720);
    // Unmounting inside `act` runs the hook's cleanup while the globals it
    // touches are still installed.
    await act(async () => { renderer.unmount(); });
  } finally {
    shell.restore();
  }
});

test("a wider remembered width survives a press against the ceiling", async () => {
  const shell = installShell(1500, PANEL_MAX_WIDTH);
  try {
    const renderer = await mount();
    assert.equal(latest?.width, 904);
    await act(async () => { latest?.nudge(PANEL_NUDGE_STRIDE); });
    assert.equal(shell.remembered(), PANEL_MAX_WIDTH);
    await shell.resizeTo(1800);
    assert.equal(latest?.width, PANEL_MAX_WIDTH);
    await act(async () => { renderer.unmount(); });
  } finally {
    shell.restore();
  }
});

test("a nudge the window can lay out is still remembered", async () => {
  // The fix is not "stop writing": a press with room to move is the user's
  // choice and has to survive a reload.
  const shell = installShell(1800, 720);
  try {
    const renderer = await mount();
    assert.equal(latest?.width, 720);
    await act(async () => { latest?.nudge(PANEL_NUDGE_STRIDE); });
    assert.equal(latest?.width, 784);
    assert.equal(shell.remembered(), 784);
    await act(async () => { renderer.unmount(); });
  } finally {
    shell.restore();
  }
});

test("a nudge that lands exactly on the ceiling is still stored", async () => {
  // The guard is "past the ceiling", not "at it": a width the window can lay
  // out is a width the user may keep.
  const shell = installShell(1500, 840);
  try {
    const renderer = await mount();
    assert.equal(latest?.width, 840);
    await act(async () => { latest?.nudge(PANEL_NUDGE_STRIDE); });
    assert.equal(latest?.width, 904);
    assert.equal(shell.remembered(), 904);
    await act(async () => { renderer.unmount(); });
  } finally {
    shell.restore();
  }
});

test("the hook reports whether three columns fit, and follows a resize", async () => {
  // `App` closes the panel beside the sidebar while this is false, so the flag
  // has to move with the window and not freeze at mount (review F2 on #1634).
  const shell = installShell(1280, 720);
  try {
    const renderer = await mount();
    assert.equal(latest?.fitsThreeColumns, true);
    await shell.resizeTo(1207);
    assert.equal(latest?.fitsThreeColumns, false, "1207 leaves the composer a pixel short");
    await shell.resizeTo(1208);
    assert.equal(latest?.fitsThreeColumns, true, "1208 is the first width that holds it");
    await act(async () => { renderer.unmount(); });
  } finally {
    shell.restore();
  }
});

test("the running queue key refuses to shrink and falls back to an icon (#2271)", () => {
  // The e2e case at 1280/1440 proves the rendering; this guard is the cheap
  // half: a future edit that restores `flex: 0 1 auto` or an explicit
  // `min-width` would put the key back under its own label, and a fallback
  // that is not a container query would never fire for a narrow transcript in
  // a wide window.
  const design = stylesheet("design.css");
  const queue = declarations(design, ".send-button-icon.is-queue");
  assert.equal(declaration(queue, "flex"), "0 0 auto");
  assert.equal(declaration(queue, "min-width"), undefined, "an explicit min-width lets the key shrink below its label");

  const label = declarations(design, ".send-queue-label");
  assert.equal(declaration(label, "overflow"), "hidden");
  assert.equal(declaration(label, "text-overflow"), "ellipsis");

  // A size query on the footer measures the column the key lives in, which is
  // the dimension the panel changes; a viewport `@media` query cannot see it.
  const footer = declarations(design, ".composer-footer");
  assert.equal(declaration(footer, "container-type"), "inline-size");
  assert.match(
    design,
    /@container \(max-width: 344px\) \{[\s\S]*?\.send-button-icon\.is-queue \{[\s\S]*?flex: 0 0 32px;[\s\S]*?padding: 0;[\s\S]*?\.send-button-icon\.is-queue \.send-queue-label \{[\s\S]*?display: none;[\s\S]*?\.send-button-icon\.is-queue \.send-queue-glyph \{[\s\S]*?display: block;/u,
    "the icon-only fallback is driven by the footer's container query",
  );
  // On a wide font stack the permission word is what starves the queue pill
  // first. Its icon-only form must be scoped to the running footer so an idle
  // composer is unchanged.
  assert.match(
    design,
    /@container \(max-width: 420px\) \{[\s\S]*?\.composer-footer:has\(\.send-button-icon\.is-queue\) \.composer-permission \{[\s\S]*?width: 28px;[\s\S]*?\.composer-footer:has\(\.send-button-icon\.is-queue\) \.composer-permission-label \{[\s\S]*?display: none;/u,
    "the permission word is dropped first in the narrow running footer",
  );
});
