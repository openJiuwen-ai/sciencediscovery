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
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { ApiClient } from "../src/api/client.js";
import type { Project, Session } from "../src/api/types.js";
import type { WorkspaceActions } from "../src/app/use-workspace.js";
import { TEXT } from "../src/text.js";
import { ListSelect } from "../src/views/settings/ListSelect.js";
import { ArchivedSessionList, projectLabel, SessionManagementSettings } from "../src/views/settings/system/Sessions.js";
import { act, create, type ReactTestRenderer } from "./support/dom-renderer.js";

Object.defineProperty(globalThis, "IS_REACT_ACT_ENVIRONMENT", { configurable: true, writable: true, value: true });

const t = TEXT.sessionManagement;

function project(id: string, name: string): Project {
  return { id, name } as Project;
}

function session(id: string, title: string, over: Record<string, unknown> = {}): Session {
  return {
    archivedAt: "2026-11-23T02:00:00.000Z",
    createdAt: "2026-11-01T00:00:00.000Z",
    id,
    projectId: "p1",
    title,
    updatedAt: "2026-11-02T00:00:00.000Z",
    ...over,
  } as Session;
}

function render(rows: { project: Project; session: Session }[], over: Record<string, unknown> = {}): string {
  return renderToStaticMarkup(
    <ArchivedSessionList
      onOpen={() => {}}
      onRemove={() => {}}
      onRestore={() => {}}
      rows={rows}
      {...over}
    />,
  );
}

test("an archived Session shows its title, its Project and the three things the row can do", () => {
  const markup = render([{ project: project("p1", "催化剂"), session: session("s1", "铁基催化剂筛选") }]);
  assert.ok(markup.includes("铁基催化剂筛选"), "the title the user named it with");
  assert.ok(markup.includes("催化剂"), "the Project it belongs to");
  for (const label of [t.open, t.restore, t.remove]) {
    assert.ok(markup.includes(label), `the row offers ${label}`);
  }
  // Archiving makes a Session read-only; the row says so once, where the reason
  // belongs, rather than in a tooltip only a mouse can find.
  assert.ok(markup.includes(t.readOnly), "the row says it is read-only while archived");
});

test("an unnamed Session keeps the interface's name for it", () => {
  // The service files an unnamed Session under an English sentinel; the page
  // must not print either that sentinel or a blank row.
  const markup = render([{ project: project("p1", "催化剂"), session: session("s1", "") }]);
  assert.ok(markup.includes(TEXT.sessionBar.untitled), "the row says the Session has no name yet");
  assert.ok(!markup.includes('title=""'), "an empty title is not handed to the browser as a tooltip");
});

test("the delete action is the only one drawn as destructive", () => {
  // 恢复 and 打开 are reversible; only 彻底删除 can lose work, so only it gets
  // the destructive treatment the stylesheet and the ⋯ menu share.
  const markup = render([{ project: project("p1", "催化剂"), session: session("s1", "铁基催化剂筛选") }]);
  const destructive = markup.match(/session-management-button is-destructive/g) ?? [];
  assert.equal(destructive.length, 1, "exactly one row action is destructive");
  // The destructive action is an icon: its word lives in the accessible name,
  // not in painted text (review F1).
  assert.match(markup, new RegExp(`<button[^>]*aria-label="${t.remove}"[^>]*>`), "the control is named");
  assert.ok(!markup.includes(`>${t.remove}<`), "the control paints no text");
});

async function flush(): Promise<void> {
  for (let tick = 0; tick < 8; tick += 1) await Promise.resolve();
}

test("the session-management toolbar filters by project through the app's ListSelect", async () => {
  const projects = [project("p1", "催化剂"), project("p2", "电池")];
  const inbox = project("inbox", "Recent sessions");
  const archived: Record<string, Session[]> = {
    p1: [session("s1", "铁基催化剂筛选", { projectId: "p1" })],
    p2: [session("s2", "固态电池", { projectId: "p2" })],
    inbox: [session("s3", "收件箱会话", { projectId: "inbox" })],
  };
  const paths: string[] = [];
  const client = {
    request: async (path: string) => {
      paths.push(path);
      const match = /\/api\/projects\/([^/]+)\/sessions\?state=archived$/u.exec(path);
      assert.ok(match, `Unexpected request: ${path}`);
      return archived[decodeURIComponent(match[1]!)] ?? [];
    },
  } as unknown as ApiClient;
  const actions = {} as WorkspaceActions;
  let view!: ReactTestRenderer;
  await act(async () => {
    view = create(
      <SessionManagementSettings actions={actions} client={client} inbox={inbox} onClose={() => {}} projects={projects} />,
    );
  });
  await act(async () => { await flush(); });
  try {
    const selects = view.root.findAllByType(ListSelect);
    assert.equal(selects.length, 1);
    assert.equal(view.root.findAllByType("select").length, 0, "a native select is still drawn");
    assert.equal(selects[0]!.props.caption, false, "the toolbar has no second caption");
    assert.equal(selects[0]!.props.label, t.allProjects);
    assert.deepEqual(selects[0]!.props.choices, [
      { label: t.allProjects, value: "all" },
      { label: "催化剂", value: "p1" },
      { label: "电池", value: "p2" },
      { label: TEXT.sidebar.recent, value: "inbox" },
    ]);
    const trigger = view.root.findAllByType("button").find(node => node.props["aria-label"] === t.allProjects);
    assert.ok(trigger, "the trigger carries the project filter's accessible name");
    assert.equal(trigger.props["aria-haspopup"], "listbox");
    const markup = () => JSON.stringify(view.toJSON());
    assert.match(markup(), /铁基催化剂筛选/);
    assert.match(markup(), /固态电池/);
    assert.match(markup(), /收件箱会话/);

    await act(async () => {
      view.root.findAllByType(ListSelect)[0]!.props.onChange("p2");
      await flush();
    });
    assert.match(markup(), /固态电池/);
    assert.doesNotMatch(markup(), /铁基催化剂筛选/);
    assert.ok(paths.some(path => path.includes("/api/projects/p2/sessions?state=archived")),
      "the chosen Project is read on its own");

    const search = view.root.findAllByType("input").find(node => node.props["aria-label"] === t.searchPlaceholder);
    assert.ok(search);
    await act(async () => search.props.onChange({ target: { value: "铁基" } }));
    assert.match(markup(), new RegExp(t.noMatch));

    await act(async () => {
      view.root.findAllByType(ListSelect)[0]!.props.onChange("all");
      await flush();
    });
    assert.match(markup(), /铁基催化剂筛选/);
    assert.doesNotMatch(markup(), /固态电池/);
  } finally {
    await act(async () => view.unmount());
  }
});

test("the directory offers 会话管理 as a page of its own", () => {
  // The sidebar holds active Sessions, so the page has to be reachable from the
  // directory: a group that is not listed there is a page nobody can open.
  const group = TEXT.settings.system.groups["session-management"];
  assert.ok(group, "the group exists in the text the directory reads");
  assert.equal(group.label, t.title, "the directory and the page call it the same thing");
});

test("the inbox is named in the interface language, not by its stored name", () => {
  // The inbox's record carries an English sentinel, the same way an unnamed
  // Session's title does. The sidebar calls it 会话; this page has to agree.
  const box = project("inbox-id", "Recent sessions");
  assert.equal(projectLabel(box, box), TEXT.sidebar.recent);
  assert.notEqual(projectLabel(box, box), "Recent sessions");
  // A Project the user named is printed as they named it.
  const named = project("p1", "催化剂筛选");
  assert.equal(projectLabel(named, box), "催化剂筛选");
  // Without the inbox in hand nothing is rewritten by guesswork.
  assert.equal(projectLabel(box, undefined), "Recent sessions");
});
