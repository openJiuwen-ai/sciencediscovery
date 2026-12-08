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

import type { KeyboardEvent as ReactKeyboardEvent } from "react";

/**
 * The ARIA tabs pattern, in the one place this app implements it (#1843).
 *
 * Eight surfaces declared `role="tablist"` / `role="tab"` and then behaved like
 * a row of buttons: the arrow keys did nothing, every tab was in the Tab order,
 * and (except for the skills page) no tab named the panel it switches. A screen
 * reader announces "tab" and the reader acts accordingly, so the semantics have
 * to come with the behaviour.
 *
 * The hook is deliberately tiny: it owns the ids, the roving `tabIndex`, the
 * selected state and the keys; the surface keeps its own value, its own
 * callback and its own markup.
 */
export interface TabsSpec<T extends string> {
  /** Prefix shared by this tablist's tab and panel ids; unique on the page. */
  idBase: string;
  onChange: (value: T) => void;
  /** `"none"` for a filter row whose list is shared and lives elsewhere: the
   *  tabs then carry no `aria-controls`, rather than one naming a missing id. */
  panel?: "none" | "own";
  /** One panel serves every tab (a filter over one list): every tab names this
   *  id, and the panel is labelled by whichever tab is selected. */
  sharedPanelId?: string;
  value: T;
  values: readonly T[];
}

export function tabElementId(idBase: string, value: string): string {
  return `${idBase}-tab-${value}`;
}

export function tabPanelId(idBase: string, value: string): string {
  return `${idBase}-panel-${value}`;
}

/**
 * ←/→ move one tab, Home/End go to the ends, and the selection follows the key
 * (automatic activation, the pattern the app's tabs already look like).
 *
 * The event is stopped here as well as prevented: the workspace panel listens
 * for the arrow keys on its own ancestors to resize the split and nudge the
 * separator, and a key pressed on a tab belongs to the tabs.
 */
export function tabListKeyDown<T extends string>(
  spec: TabsSpec<T>,
  event: { key: string; preventDefault(): void; stopPropagation(): void },
): void {
  const { idBase, onChange, value, values } = spec;
  if (values.length === 0) return;
  const index = values.indexOf(value);
  let next: T | undefined;
  // With no tab selected in this list (`index === -1`, which happens when the
  // selected id belongs to another panel group) an arrow starts from the ends
  // rather than from a neighbour of an index that does not exist (#1855 review).
  if (event.key === "ArrowRight") next = index === -1 ? values[0] : values[(index + 1) % values.length];
  else if (event.key === "ArrowLeft") next = index === -1 ? values[values.length - 1] : values[(index - 1 + values.length) % values.length];
  else if (event.key === "Home") next = values[0];
  else if (event.key === "End") next = values[values.length - 1];
  if (next === undefined) return;
  event.preventDefault();
  event.stopPropagation();
  onChange(next);
  // Only the selected tab is in the tab order, so the focus has to follow the
  // selection or the next Tab would leave the tablist.
  if (typeof document !== "undefined") document.getElementById(tabElementId(idBase, next))?.focus();
}

export interface Tabs {
  panelProps: (panelValue?: string) => {
    /** Absent when no rendered tab names this panel: an `aria-labelledby`
     *  pointing at an id that is not in the document is worse than none. */
    "aria-labelledby"?: string;
    id: string;
    role: "tabpanel";
    tabIndex: 0;
  };
  tabListProps: {
    onKeyDown: (event: ReactKeyboardEvent<HTMLElement>) => void;
  };
  tabProps: (tabValue: string) => {
    /** Absent for a filter row whose list lives elsewhere (`panel: "none"`). */
    "aria-controls": string | undefined;
    "aria-selected": boolean;
    id: string;
    role: "tab";
    tabIndex: 0 | -1;
  };
}

export function tabsProps<T extends string>(spec: TabsSpec<T>): Tabs {
  // The selected value can be missing from this list: the workspace panel keeps
  // one active tab id across two groups, and a group switch or a close can leave
  // it naming a tab the new list does not render. The first tab then takes the
  // Tab stop, so the tablist is never unreachable, while every tab stays
  // unselected because nothing is.
  const focusable = spec.values.indexOf(spec.value) === -1 ? spec.values[0] : spec.value;
  return {
    panelProps: (panelValue: string = spec.value) => ({
      ...((spec.values as readonly string[]).indexOf(panelValue) === -1
        ? {}
        : { "aria-labelledby": tabElementId(spec.idBase, panelValue) }),
      id: spec.sharedPanelId ?? tabPanelId(spec.idBase, panelValue),
      role: "tabpanel" as const,
      tabIndex: 0 as const,
    }),
    tabListProps: {
      onKeyDown: (event: ReactKeyboardEvent<HTMLElement>) => tabListKeyDown(spec, event),
    },
    tabProps: (tabValue: string) => ({
      "aria-controls": spec.panel === "none"
        ? undefined
        : (spec.sharedPanelId ?? tabPanelId(spec.idBase, tabValue)),
      "aria-selected": tabValue === spec.value,
      id: tabElementId(spec.idBase, tabValue),
      role: "tab" as const,
      tabIndex: (tabValue === focusable ? 0 : -1) as 0 | -1,
    }),
  };
}

/** The same builder under the name a component calls when it reads like a hook.
 *  It holds no state, so it may also be called inline where a nested render
 *  needs the props. */
export const useTabs = tabsProps;
