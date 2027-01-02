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
 * #2174: the export dialog closes on the click, so the running package's only
 * surface is the app-level toast. That toast must say where the writer is — a
 * determinate bar when the server reports written bytes and the preview gave an
 * estimate, and never a bar that invents a denominator.
 */

import { createTest } from "../../../test/support/tagged/compat.mjs";
const { test } = createTest(import.meta.url, {
  tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64"],
});
import assert from "node:assert/strict";
import React from "react";

import { TEXT } from "../src/text.js";
import { ResearchPackage } from "../src/views/ResearchPackage.js";
import { act, create } from "./support/dom-renderer.js";
import type { ReactTestInstance } from "react-test-renderer";

const t = TEXT.researchPackage;

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

/** The dialog's focus trap reaches for the DOM; there is none here. */
function stubDocument(): () => void {
  const globals = globalThis as { document?: unknown };
  const previous = globals.document;
  globals.document = {
    activeElement: null, addEventListener: () => undefined, querySelector: () => null,
    querySelectorAll: () => [], removeEventListener: () => undefined,
  };
  return () => { globals.document = previous; };
}

const task = { filename: "pkg.sdresearch", id: "task-1", status: "queued" };

/** The preview says how big the download will be; the status route says how much
 *  of it the server has written so far. */
function client(preview: Record<string, unknown>, written: { value?: number }) {
  return {
    request: async (path: string) => {
      if (path.startsWith("/api/sessions/")) return { id: path.split("/")[3]!, messages: [], title: "会话" };
      if (path.includes("/preview")) {
        const body = { estimatedBytes: 2048, files: [], omissions: [], revision: "r1", ...preview };
        // #1629: the dialog reads both cards and the default size line from one
        // paired `defaults=1` answer; a custom selection still gets a single profile.
        return path.includes("defaults=1")
          ? { revision: body.revision, necessary: body, complete: body, completeWithTrajectory: body,
              completeWithMemoryGraph: body, completeWithTrajectoryAndMemoryGraph: body }
          : body;
      }
      if (path.endsWith("/exports")) return task;
      if (path.includes("/exports/")) return { ...task, status: "running", ...(written.value === undefined ? {} : { bytesWritten: written.value }) };
      return {};
    },
    fetchStream: async () => ({ blob: async () => new Blob([new Uint8Array([1, 2, 3])]) }),
  } as never;
}

const props = { onOpen: () => undefined, onRefresh: async () => undefined, projects: [] as never[] };

async function flush(): Promise<void> {
  await act(async () => { for (let tick = 0; tick < 8; tick += 1) await Promise.resolve(); });
}

function progressBars(view: ReturnType<typeof create>): ReactTestInstance[] {
  return view.root.findAll((node) => node.props?.role === "progressbar");
}

function stageTexts(view: ReturnType<typeof create>): string[] {
  return view.root.findAll((node) => node.props?.className === "research-export-stage").flatMap((node) => {
    const children = node.props.children;
    return Array.isArray(children) ? children.filter((child: unknown) => typeof child === "string") : [children];
  }) as string[];
}

test("a running export shows the fraction the server has written", async (context) => {
  context.mock.timers.enable({ apis: ["setTimeout"] });
  const restoreDocument = stubDocument();
  const written = { value: 500 };
  let view!: ReturnType<typeof create>;
  try {
    await act(async () => {
      view = create(React.createElement(ResearchPackage, {
        ...props, client: client({ downloadBytes: 1000 }, written), request: { kind: "export", projectId: "p1", sessionId: "s1" },
      }));
    });
    await flush();

    const start = view.root.findAllByType("button").find((button) => button.props.className === "primary-button");
    assert.ok(start, "the dialog offers 开始导出");
    await act(async () => { start!.props.onClick(); });
    await flush();

    await act(async () => { context.mock.timers.tick(1_000); });
    await flush();

    const bars = progressBars(view);
    assert.equal(bars.length, 1, "one export gets one determinate bar");
    assert.equal(bars[0]!.props["aria-valuenow"], 50, "half of the previewed download is written");
    assert.equal(bars[0]!.props["aria-valuemin"], 0);
    assert.equal(bars[0]!.props["aria-valuemax"], 100);
    assert.ok(stageTexts(view).includes(t.exportStagePackaging), "the bar says it is packing, not merely that an export exists");

    written.value = 750;
    await act(async () => { context.mock.timers.tick(1_000); });
    await flush();
    assert.equal(progressBars(view)[0]!.props["aria-valuenow"], 75, "a later poll moves the bar");
  } finally {
    act(() => { view.unmount(); });
    restoreDocument();
    context.mock.timers.reset();
  }
});

test("without a download estimate the toast names the stage but draws no fraction", async (context) => {
  context.mock.timers.enable({ apis: ["setTimeout"] });
  const restoreDocument = stubDocument();
  const written = { value: 500 };
  let view!: ReturnType<typeof create>;
  try {
    await act(async () => {
      view = create(React.createElement(ResearchPackage, {
        ...props, client: client({}, written), request: { kind: "export", projectId: "p1", sessionId: "s1" },
      }));
    });
    await flush();

    const start = view.root.findAllByType("button").find((button) => button.props.className === "primary-button");
    assert.ok(start);
    await act(async () => { start!.props.onClick(); });
    await flush();
    await act(async () => { context.mock.timers.tick(1_000); });
    await flush();

    assert.equal(progressBars(view).length, 0, "an estimate-less export does not invent a denominator");
    assert.ok(stageTexts(view).includes(t.exportStagePackaging));
  } finally {
    act(() => { view.unmount(); });
    restoreDocument();
    context.mock.timers.reset();
  }
});
