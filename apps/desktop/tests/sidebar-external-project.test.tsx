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

// #2671: an external-workspace Project is still a Project. Its row used to
// carry an "external folder" pill at the right end, in the same place as the
// row's `+` and `...` controls, so the hover controls landed on top of the
// pill and the two read as one jumbled cluster. The row must look and act like
// any other Project row; only its `...` menu knows about the folder.

import { createTest } from "../../../test/support/tagged/compat.mjs";
const { test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64"] });
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
// The test runner compiles JSX with the classic runtime, so React has to be in
// scope even though the app itself uses the automatic one.
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";

import type { WorkspaceActions } from "../src/app/use-workspace.js";
import { EN } from "../src/text/en.js";
import { TEXT } from "../src/text.js";
import { Sidebar } from "../src/views/Sidebar.js";

import { act, create, type ReactTestRenderer } from "./support/dom-renderer.js";
import { sidebarResize } from "./support/sidebar-resize.js";

Object.defineProperty(globalThis, "IS_REACT_ACT_ENVIRONMENT", { configurable: true, writable: true, value: true });

function project(id: string, name: string, extra: Record<string, unknown> = {}) {
  return { createdAt: "2026-01-01T00:00:00.000Z", id, name, ...extra } as never;
}

const external = project("proj-ext", "外部工作区研究", {
  externalRoot: "/data/research/initial-files",
  workspaceKind: "external",
});
const managed = project("proj-managed", "普通研究项目");

function render(over: Partial<Parameters<typeof Sidebar>[0]> = {}): string {
  return renderToStaticMarkup(
    <Sidebar actions={{} as WorkspaceActions} projects={[]} recent={[]} resize={sidebarResize()} sessionsByProject={{}} {...over} />,
  );
}

function callsStub(status: { exists: boolean; writable: boolean }) {
  const calls = { newSession: [] as string[], status: [] as string[], open: [] as string[], reassigned: [] as string[] };
  const actions = {
    newSession: (id: string) => { calls.newSession.push(id); },
    projectWorkspaceStatus: async (target: { id: string }) => {
      calls.status.push(target.id);
      return status;
    },
    openProjectFolder: async (target: { id: string }) => { calls.open.push(target.id); },
    reassignProjectFolder: async (target: { id: string }) => { calls.reassigned.push(target.id); },
  } as unknown as WorkspaceActions;
  return { actions, calls };
}

async function mount(actions: WorkspaceActions, projects: unknown[]) {
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async () => ({ ok: false })) as unknown as typeof fetch;
  let renderer: ReactTestRenderer | undefined;
  try {
    await act(async () => {
      renderer = create(
        <Sidebar
          actions={actions}
          projects={projects as never}
          recent={[]}
          resize={sidebarResize()}
          sessionsByProject={{}}
        />,
      );
    });
    return { renderer: renderer!, restore: () => { globalThis.fetch = realFetch; } };
  } catch (error) {
    globalThis.fetch = realFetch;
    throw error;
  }
}

function button(renderer: ReactTestRenderer, label: string) {
  return renderer.root.findAll((node) => node.type === "button" && node.props["aria-label"] === label)[0];
}

function menuLabels(renderer: ReactTestRenderer): string[] {
  return renderer.root.findAllByProps({ role: "menuitem" }).map((entry) =>
    entry.findAll((node) => node.type === "span" && node.props.className === "ctx-item-label")
      .map((label) => String(label.children[0] ?? ""))
      .join(""));
}

function menuItem(renderer: ReactTestRenderer, label: string) {
  return renderer.root.findAllByProps({ role: "menuitem" }).find((entry) =>
    entry.findAll((node) => node.type === "span" && node.props.className === "ctx-item-label")
      .some((found) => found.children.includes(label)));
}

test("an external-workspace Project row draws no folder badge and keeps the same controls", () => {
  const markup = render({ projects: [external, managed] });
  assert.doesNotMatch(markup, /side-project-external/u, "the badge wrapper is gone");
  assert.doesNotMatch(markup, /外部文件夹/u, "the badge copy is gone");
  assert.doesNotMatch(markup, /External folder/u);

  // Both rows still announce their own add control, and both carry the same
  // `...` menu trigger every Project row has.
  for (const name of ["外部工作区研究", "普通研究项目"]) {
    assert.ok(markup.includes(`aria-label="${TEXT.sidebar.newSessionInProject(name)}"`), `${name} lost its +`);
    assert.ok(markup.includes(`title="${name} · ${TEXT.sidebar.renameHint}"`), `${name} lost its rename gesture`);
  }
  assert.equal(markup.split(`aria-label="${TEXT.sidebar.projectMenu}"`).length - 1, 2, "both Project rows keep their ... trigger");
});

test("the badge copy and the CSS rule that packed it against the actions are removed", () => {
  // The pill occupied the same corner as the button strip; leaving the rule
  // behind would let a future row reuse the exact overlap that collided with
  // the controls.
  assert.ok(!Object.hasOwn(TEXT.projectFolders, "externalBadge"));
  assert.ok(!Object.hasOwn(TEXT.projectFolders, "badgeHint"));
  assert.ok(!Object.hasOwn(EN.projectFolders, "externalBadge"));
  assert.ok(!Object.hasOwn(EN.projectFolders, "badgeHint"));
  const overlays = readFileSync(new URL("../src/styles/overlays.css", import.meta.url), "utf8");
  assert.doesNotMatch(overlays, /\.side-project-external\b/u);
});

test("the external Project row's + starts a session in that Project", async () => {
  const { actions, calls } = callsStub({ exists: true, writable: true });
  const { renderer, restore } = await mount(actions, [external]);
  try {
    const add = button(renderer, TEXT.sidebar.newSessionInProject("外部工作区研究"));
    assert.ok(add, "the external Project row has no + control");
    await act(async () => { add.props.onClick(); });
    assert.deepEqual(calls.newSession, ["proj-ext"]);
  } finally {
    await act(async () => { renderer.unmount(); });
    restore();
  }
});

test("a healthy external folder's ... menu opens it and keeps rename/delete like any Project", async () => {
  const { actions, calls } = callsStub({ exists: true, writable: true });
  const { renderer, restore } = await mount(actions, [external]);
  try {
    const trigger = button(renderer, TEXT.sidebar.projectMenu);
    assert.ok(trigger, "the external Project row has no ... control");
    await act(async () => { await trigger.props.onClick({ clientX: 10, clientY: 10 }); });
    assert.deepEqual(calls.status, ["proj-ext"], "the menu checks whether the chosen folder is still usable");
    assert.deepEqual(menuLabels(renderer), [
      TEXT.projectFolders.open,
      TEXT.menu.rename,
      TEXT.menu.delete,
    ], "a healthy folder keeps the ordinary Project menu items, without a move action");

    const open = menuItem(renderer, TEXT.projectFolders.open);
    assert.ok(open, "the open-folder entry is missing");
    await act(async () => { open.props.onClick(); });
    assert.deepEqual(calls.open, ["proj-ext"]);
  } finally {
    await act(async () => { renderer.unmount(); });
    restore();
  }
});

test("a missing external folder can be reassigned from the same ... menu", async () => {
  const { actions, calls } = callsStub({ exists: false, writable: false });
  const { renderer, restore } = await mount(actions, [external]);
  try {
    const trigger = button(renderer, TEXT.sidebar.projectMenu);
    assert.ok(trigger, "the external Project row has no ... control");
    await act(async () => { await trigger.props.onClick({ clientX: 10, clientY: 10 }); });
    assert.deepEqual(menuLabels(renderer), [
      TEXT.projectFolders.open,
      TEXT.projectFolders.reassign,
      TEXT.menu.rename,
      TEXT.menu.delete,
    ], "a missing folder adds the reassign entry beside the ordinary Project items");

    const reassign = menuItem(renderer, TEXT.projectFolders.reassign);
    assert.ok(reassign, "the reassign entry is missing");
    await act(async () => { reassign.props.onClick(); });
    assert.deepEqual(calls.reassigned, ["proj-ext"]);
  } finally {
    await act(async () => { renderer.unmount(); });
    restore();
  }
});
