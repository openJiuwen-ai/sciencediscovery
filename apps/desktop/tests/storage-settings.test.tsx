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
 * 设置 › 系统 › 存储 (#2134), both data states pinned:
 *
 * - no shell: both directories read "unknown", the pane says the feature is
 *   desktop-only, and there is no open control at all — no IPC is attempted,
 *   because there is no bridge to call;
 * - shell: the directories the main process reported are shown (including a
 *   `SCIENCE_DISCOVERY_DATA_DIR` path, which the main process resolves), each
 *   button asks the shell to open its own kind, and a missing directory is
 *   reported in words instead of doing nothing.
 */

import { createTest } from "../../../test/support/tagged/compat.mjs";
const { test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64"] });
import assert from "node:assert/strict";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";

import { TEXT } from "../src/text.js";
import { StorageSettings, StorageSettingsView } from "../src/views/settings/system/Storage.js";
import { act, create, type ReactTestInstance, type ReactTestRenderer } from "./support/dom-renderer.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const COPY = TEXT.settings.storage;

function buttons(view: ReactTestRenderer): ReactTestInstance[] {
  return view.root.findAll((node) => typeof node.type === "string" && node.type === "button");
}

function openButton(view: ReactTestRenderer, label: string): ReactTestInstance {
  const found = buttons(view).find((node) =>
    node.findAll((child) => typeof child.type === "string" && child.type === "span")
      .some((span) => span.children.includes(label))
    || node.children.includes(label));
  assert.ok(found, `the ${label} button exists`);
  return found;
}

interface StorageStub {
  infoCalls: number;
  opened: string[];
  info: () => Promise<{ available: boolean; dataDir: string | null; logsDir: string | null }>;
  open: (target: "data" | "logs") => Promise<{ ok: boolean; missing?: boolean; reason?: string }>;
  revealSessionWorkspace: () => Promise<{ ok: boolean }>;
}

function stubStorage(
  over: Partial<{ dataDir: string | null; logsDir: string | null; open: StorageStub["open"] }> = {},
): StorageStub {
  const stub: StorageStub = {
    infoCalls: 0,
    opened: [],
    info: async () => {
      stub.infoCalls += 1;
      return {
        available: true,
        dataDir: over.dataDir === undefined ? "/Users/x/Library/Application Support/ScienceDiscovery" : over.dataDir,
        logsDir: over.logsDir === undefined ? "/Users/x/Library/Logs/ScienceDiscovery" : over.logsDir,
      };
    },
    open: async (target) => {
      stub.opened.push(target);
      return over.open ? over.open(target) : { ok: true };
    },
    revealSessionWorkspace: async () => ({ ok: true }),
  };
  return stub;
}

async function mount(storage: StorageStub): Promise<{ view: ReactTestRenderer; restore: () => void }> {
  const previous = (globalThis as { window?: unknown }).window;
  (globalThis as { window?: unknown }).window = { sdShell: { storage } };
  let view!: ReactTestRenderer;
  await act(async () => {
    view = create(<StorageSettings />);
  });
  return {
    view,
    restore: () => { (globalThis as { window?: unknown }).window = previous; },
  };
}

test("without a shell both locations read unknown and there is nothing to press", () => {
  assert.equal(typeof (globalThis as { window?: unknown }).window, "undefined", "the case needs a shell-less page");
  const markup = renderToStaticMarkup(
    <StorageSettingsView available={false} dataDir={null} logsDir={null} reading={false} />,
  );
  // And the container on a shell-less page reaches the same state without a
  // bridge to ask.
  const container = renderToStaticMarkup(<StorageSettings />);
  assert.equal(container, markup, "the shell-less container must render the unknown view");
  assert.ok(markup.includes(COPY.heading), "the pane has no heading");
  assert.ok(markup.includes(COPY.dataDir), "the data directory row is missing");
  assert.ok(markup.includes(COPY.logsDir), "the log directory row is missing");
  assert.equal(markup.split(COPY.noShell).length - 1, 2, "both rows must say the path is unknown, not invent one");
  assert.ok(markup.includes(COPY.unavailable), "the desktop-only note is missing");
  assert.ok(!markup.includes(COPY.openData), "an open-data control exists without a shell to open it");
  assert.ok(!markup.includes(COPY.openLogs), "an open-logs control exists without a shell to open it");
  assert.ok(!markup.includes("<button"), "a button was drawn in a page that cannot call the shell");
});

test("a shell reports both directories, and each button asks for its own kind", async () => {
  const storage = stubStorage();
  const { view, restore } = await mount(storage);
  try {
    const drawn = JSON.stringify(view.toJSON());
    assert.equal(storage.infoCalls, 1, "the pane must read the locations once");
    assert.ok(drawn.includes("/Users/x/Library/Application Support/ScienceDiscovery"), "the data directory is not shown");
    assert.ok(drawn.includes("/Users/x/Library/Logs/ScienceDiscovery"), "the log directory is not shown");
    assert.ok(drawn.includes(COPY.structure), "the workspace layout line is missing");

    await act(async () => { openButton(view, COPY.openData).props.onClick(); });
    await act(async () => { openButton(view, COPY.openLogs).props.onClick(); });
    assert.deepEqual(storage.opened, ["data", "logs"], "each button must open its own directory");
  } finally {
    await act(async () => view.unmount());
    restore();
  }
});

test("an env-overridden data directory is shown as the live one", async () => {
  // The main process resolves this through effectiveDataDir, so the pane must
  // print what it reported rather than a wizard-style default.
  const storage = stubStorage({ dataDir: "E:\\sd-data" });
  const { view, restore } = await mount(storage);
  try {
    assert.ok(JSON.stringify(view.toJSON()).includes("E:\\\\sd-data"), "the override is not shown");
  } finally {
    await act(async () => view.unmount());
    restore();
  }
});

test("a missing data directory is reported, and the button stays inert", async () => {
  const storage = stubStorage({ dataDir: null });
  const { view, restore } = await mount(storage);
  try {
    const button = openButton(view, COPY.openData);
    assert.equal(button.props.disabled, true, "a directory that is not configured must not be openable");
    assert.ok(JSON.stringify(view.toJSON()).includes(COPY.unknown), "the row does not say the location is unknown");
  } finally {
    await act(async () => view.unmount());
    restore();
  }
});

test("a directory the shell reports as gone is named, not silently swallowed", async () => {
  const storage = stubStorage({ open: async () => ({ ok: false, missing: true }) });
  const { view, restore } = await mount(storage);
  try {
    await act(async () => { openButton(view, COPY.openData).props.onClick(); });
    assert.ok(JSON.stringify(view.toJSON()).includes(COPY.dataMissing), "the missing directory has no message");
  } finally {
    await act(async () => view.unmount());
    restore();
  }
});
