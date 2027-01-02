// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0 (the "License");

import { createTest } from "../../../test/support/tagged/compat.mjs";
const { test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64"] });
import assert from "node:assert/strict";
import React from "react";

import type { WorkspaceActions } from "../src/app/use-workspace.js";
import * as sessions from "../src/api/sessions.js";
import { TEXT } from "../src/text.js";
import { Sidebar, moveActionFor } from "../src/views/Sidebar.js";
import { StubClient, json } from "./api-stub.js";
import { act, create } from "./support/dom-renderer.js";
import type { ReactTestRenderer } from "./support/dom-renderer.js";
import { sidebarResize } from "./support/sidebar-resize.js";

Object.defineProperty(globalThis, "IS_REACT_ACT_ENVIRONMENT", { configurable: true, writable: true, value: true });

test("the desktop client posts a move to the Session's dedicated route", async () => {
  const stub = new StubClient().reply({ id: "session-1", projectId: "project-1" });
  const client = stub.asClient();
  const moved = await sessions.moveSession(client, "session-1", "project-1");
  assert.equal(moved.projectId, "project-1");
  assert.equal(stub.calls[0]!.path, "/api/sessions/session-1/move");
  assert.equal(stub.calls[0]!.init.method, "POST");
  assert.deepEqual(json(stub.calls[0]!), { projectId: "project-1" });
});

test("moveActionFor states why the entry is inert and names the same target list", () => {
  const targets = [{ id: "p1", label: "项目一" }];
  const running = moveActionFor({}, true, targets);
  assert.equal(running.disabled, true);
  assert.equal(running.note, TEXT.errors.moveBlockedByRun);
  assert.equal(moveActionFor({}, false, targets).disabled, false);
  assert.equal(moveActionFor({ archivedAt: "2026-01-01T00:00:00.000Z" }, false, targets).note, TEXT.errors.moveBlockedArchived);
  assert.equal(
    moveActionFor({ researchSnapshot: { role: "imported_snapshot", state: "ready" } as never }, false, targets).note,
    TEXT.errors.moveBlockedReadOnly,
  );
  assert.equal(moveActionFor({}, false, targets, true).note, TEXT.errors.moveBlockedExternal);
  assert.equal(moveActionFor({}, false, []).note, TEXT.errors.moveNoTargets);
  assert.deepEqual(moveActionFor({}, false, targets).targets, targets);
});

test("a Session row's 移动到项目 submenu offers user Projects and 会话, and picks one", async () => {
  const calls: Array<{ projectId: string; sessionId: string }> = [];
  const actions = {
    moveSession: async (session: { id: string }, projectId: string) => { calls.push({ projectId, sessionId: session.id }); },
    openSession: async () => {},
    newSession: () => {},
    createProject: async () => {},
  } as unknown as WorkspaceActions;
  const session = {
    createdAt: "2026-01-01T00:00:00.000Z",
    id: "s1",
    projectId: "inbox",
    title: "待归档会话",
    updatedAt: "2026-01-01T00:00:00.000Z",
  } as never;
  const project = { createdAt: "2026-01-01T00:00:00.000Z", id: "p1", name: "项目一" } as never;

  let renderer: ReactTestRenderer | undefined;
  try {
    await act(async () => {
      renderer = create(
        <Sidebar
          actions={actions}
          inboxProjectId="inbox"
          projects={[project]}
          recent={[session]}
          resize={sidebarResize()}
          sessionsByProject={{}}
        />,
      );
    });
    const [menuTrigger] = renderer!.root.findAll(
      (node) => node.type === "button" && node.props["aria-label"] === TEXT.sessionBar.sessionMenu,
    );
    assert.ok(menuTrigger, "the Session row has no menu trigger");
    await act(async () => { menuTrigger.props.onClick({ clientX: 10, clientY: 10 }); });

    const labels = (entry: ReactTestRenderer) => entry.findAll((node) =>
      node.type === "span" && node.props.className === "ctx-item-label")
      .flatMap((label) => label.children.filter((child): child is string => typeof child === "string"));
    const entries = renderer!.root.findAllByProps({ role: "menuitem" });
    const moveEntry = entries.find((entry) => labels(entry).includes(TEXT.menu.moveToProject));
    assert.ok(moveEntry, "the move entry is missing");
    assert.equal(Boolean(moveEntry.props.disabled), false);
    await act(async () => { moveEntry.props.onClick(); });

    const submenuEntries = renderer!.root.findAllByProps({ role: "menuitem" });
    const projectEntry = submenuEntries.find((entry) => labels(entry).includes("项目一"));
    assert.ok(projectEntry, "the target Project is not offered");
    await act(async () => { projectEntry!.props.onClick(); });
    assert.deepEqual(calls, [{ projectId: "p1", sessionId: "s1" }]);
  } finally {
    if (renderer) await act(async () => renderer!.unmount());
  }
});

test("a Project's Session can be moved back to 会话", async () => {
  const actions = {
    moveSession: async () => {},
    openSession: async () => {},
    newSession: () => {},
    createProject: async () => {},
  } as unknown as WorkspaceActions;
  const session = {
    createdAt: "2026-01-01T00:00:00.000Z",
    id: "s2",
    projectId: "p1",
    title: "项目里的会话",
    updatedAt: "2026-01-01T00:00:00.000Z",
  } as never;
  const project = { createdAt: "2026-01-01T00:00:00.000Z", id: "p1", name: "项目一" } as never;
  let renderer: ReactTestRenderer | undefined;
  try {
    await act(async () => {
      renderer = create(
        <Sidebar
          actions={actions}
          inboxProjectId="inbox"
          projects={[project]}
          recent={[]}
          resize={sidebarResize()}
          sessionsByProject={{ p1: [session] }}
        />,
      );
    });
    const projects = renderer!.root.findAll((node) => node.type === "button" && node.props["aria-expanded"] !== undefined);
    assert.ok(projects.length >= 1);
    // Expand fold if folded; fresh Sidebar starts with every fold open.
    const [menuTrigger] = renderer!.root.findAll(
      (node) => node.type === "button" && node.props["aria-label"] === TEXT.sessionBar.sessionMenu,
    );
    assert.ok(menuTrigger, "the Project Session row has no menu trigger");
    await act(async () => { menuTrigger.props.onClick({ clientX: 10, clientY: 10 }); });
    const labels = (entry: ReactTestRenderer) => entry.findAll((node) =>
      node.type === "span" && node.props.className === "ctx-item-label")
      .flatMap((label) => label.children.filter((child): child is string => typeof child === "string"));
    const moveEntry = renderer!.root.findAllByProps({ role: "menuitem" })
      .find((entry) => labels(entry).includes(TEXT.menu.moveToProject));
    assert.ok(moveEntry);
    await act(async () => { moveEntry!.props.onClick(); });
    const inboxEntry = renderer!.root.findAllByProps({ role: "menuitem" })
      .find((entry) => labels(entry).includes(TEXT.sidebar.recent));
    assert.ok(inboxEntry, "会话 is not offered as a move target");
  } finally {
    if (renderer) await act(async () => renderer!.unmount());
  }
});
