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
 * What the open group holds, and whether the panel is one compact list column.
 *
 * Kept apart from the view because the shell needs the same answer: it publishes
 * `--panel-width` for surfaces outside the panel too (the toast stack), and two
 * places computing it would let the panel and the shell disagree about the
 * width they are standing at.
 */

import type { PreviewSlot, TabState } from "./preview-tabs.js";

/** The panel's groups. 任务 is a mode rather than a list, so it has no tabs. */
export type PanelGroup = "artifacts" | "files" | "task";

/** The documents open in one group. A document belongs to the group it was
 *  opened from, so switching groups does not show an artifact under 文件 or a
 *  source file under 产物. */
export function panelDocuments(tabs: TabState, group: PanelGroup): PreviewSlot[] {
  // 任务 is a mode, not a list of documents. Mapping it to the artifact source
  // would hand its callers the other group's tabs under the wrong name.
  if (group === "task") return [];
  return tabs.tabs.filter(
    (slot) => !slot.home && slot.source === (group === "files" ? "file" : "artifact"),
  );
}

/** Whether the panel is one list column because the group on screen has no
 *  document on screen to read. A child's record and a tool's text are single
 *  focused views already, and 任务 is a mode, so none of them takes the compact
 *  shape.
 *
 *  The test is the document that would be shown, not the group's tab count: a
 *  group can hold a tab while the active tab id points at the other group's
 *  tab, and that state used to lay out the reading column with an empty page
 *  and a tab strip. Clicking a row in the list activates its tab and widens the
 *  panel again. */
export function panelIsCompact(
  tabs: TabState,
  group: PanelGroup,
  details: { subagent: boolean; tool: boolean },
): boolean {
  if (group === "task" || details.subagent || details.tool) return false;
  return !panelDocuments(tabs, group).some((slot) => slot.id === tabs.activeTabId);
}
