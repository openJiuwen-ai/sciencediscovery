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

import { panelDocuments, panelIsCompact } from "../src/app/panel-compact.js";
import { HOME_TAB_ID, type PreviewSlot, type TabState } from "../src/app/preview-tabs.js";

const noDetails = { subagent: false, tool: false };

function document(over: Partial<PreviewSlot> = {}): PreviewSlot {
  return {
    home: false,
    id: over.id ?? "tab-1",
    label: "notes.md",
    loading: false,
    path: "notes.md",
    source: "file",
    ...over,
  };
}

function tabs(...slots: PreviewSlot[]): TabState {
  return { activeTabId: slots[0]?.id ?? HOME_TAB_ID, tabs: slots };
}

test("a group with no document is compact, and a group with one is not", () => {
  const file = document({ id: "file-1", source: "file" });
  const artifact = document({ id: "artifact-1", artifactId: "a1", source: "artifact" });

  assert.equal(panelIsCompact({ activeTabId: HOME_TAB_ID, tabs: [] }, "artifacts", noDetails), true);
  assert.equal(panelIsCompact(tabs(file), "files", noDetails), false);
  assert.equal(panelIsCompact(tabs(file), "artifacts", noDetails), true);
  assert.equal(panelIsCompact(tabs(artifact), "artifacts", noDetails), false);
  assert.equal(panelIsCompact(tabs(artifact), "files", noDetails), true);

  // A group can hold a tab while the active tab id names the other group's
  // tab. Nothing is on screen to read there, so the panel is compact; the
  // group that owns the active tab is not.
  const acrossGroups: TabState = { activeTabId: "artifact-1", tabs: [file, artifact] };
  assert.equal(panelIsCompact(acrossGroups, "files", noDetails), true);
  assert.equal(panelIsCompact(acrossGroups, "artifacts", noDetails), false);
});

test("a document belongs to the group it was opened from", () => {
  const file = document({ id: "file-1", source: "file" });
  const artifact = document({ id: "artifact-1", artifactId: "a1", source: "artifact" });
  const state = tabs(file, artifact);

  assert.deepEqual(panelDocuments(state, "files").map((slot) => slot.id), ["file-1"]);
  assert.deepEqual(panelDocuments(state, "artifacts").map((slot) => slot.id), ["artifact-1"]);
  // The home tab is the empty panel, not a document.
  assert.deepEqual(panelDocuments({ activeTabId: HOME_TAB_ID, tabs: [document({ home: true, id: HOME_TAB_ID })] }, "artifacts"), []);
  // 任务 is a mode, not a list: it must not inherit the artifact group's tabs.
  assert.deepEqual(panelDocuments(tabs(artifact), "task"), []);
});

test("the task page and detail modes keep the reading width", () => {
  assert.equal(panelIsCompact({ activeTabId: HOME_TAB_ID, tabs: [] }, "task", noDetails), false);
  assert.equal(panelIsCompact({ activeTabId: HOME_TAB_ID, tabs: [] }, "artifacts", { subagent: true, tool: false }), false);
  assert.equal(panelIsCompact({ activeTabId: HOME_TAB_ID, tabs: [] }, "artifacts", { subagent: false, tool: true }), false);
});
