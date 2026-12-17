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
const { describe, it } = createTest(import.meta.url, {
  tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64"],
});
import assert from "node:assert/strict";

import React from "react";

import { layoutLane, selectionBox, type TimeBlock } from "../src/app/trajectory-time-scale.js";
import { TrajectoryTimeline } from "../src/views/TrajectoryTimeline.js";
import { act, create, type ReactTestRenderer } from "./support/dom-renderer.js";

const blocks: TimeBlock[] = [
  { key: "a", lane: "main", start: 0, end: 100, rowKey: "row-a", kind: "tool", label: "bash" },
  { key: "b", lane: "main", start: 100, end: 200, rowKey: "row-b", kind: "assistant", label: "reply" },
  { key: "c", lane: "subagent:x", start: 40, end: 160, rowKey: "row-c", kind: "assistant", label: "child" },
];

const lanes = [{ id: "main", label: "主 Agent" }, { id: "subagent:x", label: "核查结构" }];

function render(props: Partial<React.ComponentProps<typeof TrajectoryTimeline>> = {}): ReactTestRenderer {
  return create(
    <TrajectoryTimeline
      actualDuration
      blocks={blocks}
      lanes={lanes}
      onSelect={() => undefined}
      onSelectionChange={() => undefined}
      {...props}
    />,
  );
}

describe("trajectory timeline", () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

  it("draws one block per record on its Agent's lane and selects on click", async () => {
    const selected: string[] = [];
    let view!: ReactTestRenderer;
    await act(async () => { view = render({ onSelect: (rowKey) => { selected.push(rowKey); } }); });
    try {
      const painted = JSON.stringify(view.toJSON());
      assert.match(painted, /主 Agent/);
      assert.match(painted, /核查结构/);
      assert.equal(view.root.findAll((node) => node.props?.className === "trajectory-timeline-block").length, 3);
      const mainBlocks = view.root.findAll((node) => node.props?.className === "trajectory-timeline-block" && node.props?.["data-row-key"] === "row-a");
      assert.equal(mainBlocks.length, 1);
      await act(async () => { mainBlocks[0]!.props.onClick({ stopPropagation: () => undefined }); });
      assert.deepEqual(selected, ["row-a"]);
    } finally {
      await act(async () => { view.unmount(); });
    }
  });

  it("highlights the blocks a partial drag covers in equal-width mode", () => {
    // Compact times are what expose the difference: mapping 1..7 ms onto the
    // time scale would be a sliver, while equal layout places four cells.
    const compact: TimeBlock[] = [
      { key: "a", lane: "main", start: 0, end: 1, rowKey: "row-a", kind: "tool", label: "a" },
      { key: "b", lane: "main", start: 1, end: 2, rowKey: "row-b", kind: "tool", label: "b" },
      { key: "c", lane: "main", start: 2, end: 7, rowKey: "row-c", kind: "tool", label: "c" },
      { key: "d", lane: "main", start: 1000, end: 1001, rowKey: "row-d", kind: "tool", label: "d" },
    ];
    const placed = layoutLane(compact, 400, "equal", { start: 0, end: 1000 });
    const box = selectionBox(placed, { start: 1, end: 7 }, false, () => 0);
    assert.deepEqual(box, { left: 100, width: 199 });
  });

  it("marks the selected block and still lays blocks out in equal-width mode", async () => {
    let view!: ReactTestRenderer;
    await act(async () => { view = render({ selectedRowKey: "row-b", actualDuration: false }); });
    try {
      const selected = view.root.findAll((node) => node.props?.className === "trajectory-timeline-block" && node.props?.["data-row-key"] === "row-b");
      assert.equal(selected[0]!.props["data-selected"], true);
      assert.equal(view.root.findAll((node) => node.props?.className === "trajectory-timeline-block").length, 3);
    } finally {
      await act(async () => { view.unmount(); });
    }
  });
});
