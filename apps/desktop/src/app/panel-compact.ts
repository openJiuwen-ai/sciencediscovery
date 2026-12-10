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
  return tabs.tabs.filter(
    (slot) => !slot.home && slot.source === (group === "files" ? "file" : "artifact"),
  );
}

/** Whether the panel is one list column because the group on screen has no
 *  document to read. A child's record and a tool's text are single focused
 *  views already, and 任务 is a mode, so none of them takes the compact shape. */
export function panelIsCompact(
  tabs: TabState,
  group: PanelGroup,
  details: { subagent: boolean; tool: boolean },
): boolean {
  if (group === "task" || details.subagent || details.tool) return false;
  return panelDocuments(tabs, group).length === 0;
}
