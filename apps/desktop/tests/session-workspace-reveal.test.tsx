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
 * The Session `⋯` entry that opens that Session's workspace folder (#2134).
 *
 * Two states matter and both are pinned here: without a shell the entry is
 * disabled and no bridge is called, and with a shell it hands the main process
 * the Session's ids — never a path — and reports a missing workspace folder in
 * words instead of doing nothing.
 */

import { createTest } from "../../../test/support/tagged/compat.mjs";
const { test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64"] });
import assert from "node:assert/strict";
import React from "react";

import type { WorkspaceActions } from "../src/app/use-workspace.js";
import { TEXT } from "../src/text.js";
import { Sidebar } from "../src/views/Sidebar.js";
import { act, create, type ReactTestInstance, type ReactTestRenderer } from "./support/dom-renderer.js";
import { sidebarResize } from "./support/sidebar-resize.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const SESSION = { id: "session-1", projectId: "project-1", title: "结构比对", updatedAt: "2026-01-01T00:00:00.000Z" };

function actions(toasted: string[]): WorkspaceActions {
  return {
    archiveSession: () => {},
    deleteSession: () => {},
    openSession: async () => {},
    restoreSession: () => {},
    toast: (message: string) => { toasted.push(message); },
  } as unknown as WorkspaceActions;
}

async function mount(toasted: string[]): Promise<ReactTestRenderer> {
  // The column reads the repository's star count from GitHub on mount; a unit
  // test must not make that call. The failed answer leaves the button without
  // a number, which is the offline case the hook already handles.
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async () => ({ ok: false })) as unknown as typeof fetch;
  try {
    let view!: ReactTestRenderer;
    await act(async () => {
      view = create(
        <Sidebar actions={actions(toasted)} projects={[]} recent={[SESSION] as never} resize={sidebarResize()} sessionsByProject={{}} />,
      );
    });
    return view;
  } finally {
    globalThis.fetch = realFetch;
  }
}

async function openSessionMenu(view: ReactTestRenderer): Promise<void> {
  const trigger = view.root.findAll(
    (node) => typeof node.type === "string" && node.type === "button"
      && node.props["aria-label"] === TEXT.sessionBar.sessionMenu,
  );
  assert.equal(trigger.length, 1, "the session row carries one ⋯ trigger");
  await act(async () => { trigger[0]!.props.onClick({ clientX: 10, clientY: 10 }); });
}

function entryNamed(view: ReactTestRenderer, label: string): ReactTestInstance {
  const found = view.root.findAll(
    (node) => typeof node.type === "string" && node.type === "button" && node.props.role === "menuitem",
  ).find((node) =>
    node.findAll((child) => typeof child.type === "string" && child.type === "span")
      .some((span) => span.children.includes(label)));
  assert.ok(found, `the ${label} entry is in the Session menu`);
  return found;
}

test("without a shell the open-folder entry is disabled and calls nothing", async () => {
  assert.equal(typeof (globalThis as { window?: unknown }).window, "undefined", "the case needs a shell-less page");
  const toasted: string[] = [];
  const view = await mount(toasted);
  try {
    await openSessionMenu(view);
    const entry = entryNamed(view, TEXT.menu.revealWorkspace);
    assert.equal(entry.props.disabled, true, "a page that cannot open folders must not offer a live entry");
    assert.equal(entry.props["aria-disabled"], "true");
    // Pressing it anyway runs the row's handler; with no bridge there is
    // nothing to call and nothing to report.
    await act(async () => { entry.props.onClick(); });
    assert.deepEqual(toasted, [], "a shell-less press must not produce an error toast");
  } finally {
    await act(async () => view.unmount());
  }
});

test("with a shell it hands over the Session ids and opens the workspace", async () => {
  const previous = (globalThis as { window?: unknown }).window;
  const calls: Array<[string, string]> = [];
  (globalThis as { window?: unknown }).window = {
    sdShell: {
      storage: {
        info: async () => ({ available: true, dataDir: "/data/sd", logsDir: null }),
        open: async () => ({ ok: true }),
        revealSessionWorkspace: async (projectId: string, sessionId: string) => {
          calls.push([projectId, sessionId]);
          return { ok: true };
        },
      },
    },
  };
  const toasted: string[] = [];
  let view: ReactTestRenderer | undefined;
  try {
    view = await mount(toasted);
    await openSessionMenu(view);
    const entry = entryNamed(view, TEXT.menu.revealWorkspace);
    assert.equal(entry.props.disabled, false, "a shell-backed page must offer the entry");
    await act(async () => { entry.props.onClick(); });
    assert.deepEqual(calls, [["project-1", "session-1"]], "the menu must pass the Session's ids, never a path");
    assert.deepEqual(toasted, [], "opening an existing workspace raises nothing");
  } finally {
    if (view) await act(async () => view.unmount());
    (globalThis as { window?: unknown }).window = previous;
  }
});

test("a Session without a workspace yet gets an explicit message", async () => {
  const previous = (globalThis as { window?: unknown }).window;
  (globalThis as { window?: unknown }).window = {
    sdShell: {
      storage: {
        info: async () => ({ available: true, dataDir: "/data/sd", logsDir: null }),
        open: async () => ({ ok: true }),
        revealSessionWorkspace: async () => ({ ok: false, missing: true }),
      },
    },
  };
  const toasted: string[] = [];
  let view: ReactTestRenderer | undefined;
  try {
    view = await mount(toasted);
    await openSessionMenu(view);
    await act(async () => { entryNamed(view, TEXT.menu.revealWorkspace).props.onClick(); });
    assert.deepEqual(toasted, [TEXT.settings.storage.missingWorkspace], "a missing workspace must be named");
  } finally {
    if (view) await act(async () => view.unmount());
    (globalThis as { window?: unknown }).window = previous;
  }
});
