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
import type { WorkspaceActions } from "../src/app/use-workspace.js";
import { forgetProject, membershipAfterRead, sessionsOfProject } from "../src/app/session-filter.js";
import { TEXT } from "../src/text.js";
import { Sidebar, archiveActionFor } from "../src/views/Sidebar.js";
import { sidebarResize } from "./support/sidebar-resize.js";

const actions = {
  archiveSession: () => {},
  createProject: async () => {},
  newSession: () => {},
  openSession: async () => {},
  restoreSession: () => {},
} as unknown as WorkspaceActions;

function session(id: string, title: string, over: Record<string, unknown> = {}) {
  return { id, projectId: "inbox", title, updatedAt: "2026-01-01T00:00:00.000Z", ...over } as never;
}

function render(over: Partial<Parameters<typeof Sidebar>[0]> = {}): string {
  return renderToStaticMarkup(
    <Sidebar
      actions={actions}
      projects={[]}
      recent={[]}
      resize={sidebarResize()}
      sessionsByProject={{}}
      {...over}
    />,
  );
}

test("the sidebar no longer offers a state filter", () => {
  // The list is the active set; archived Sessions moved to 设置 → 会话管理, so a
  // three-way switch here would only duplicate that page and hide live rows.
  // Asserted on the control itself: the copy that named the three states went
  // with it, so there is no string left to search for, and the storage path that
  // remembered the choice is gone from `session-filter.ts` too.
  const markup = render();
  assert.ok(!markup.includes("side-filter-item"), "no three-state button renders");
});


test("a run keeps the archive entry, but inert and with its reason", () => {
  const running = archiveActionFor({}, true);
  assert.equal(running.disabled, true, "a running Session must not offer the command");
  assert.equal(running.label, TEXT.menu.archive);
  assert.equal(running.note, TEXT.errors.archiveBlockedByRun, "and it must say why");
});

test("归档 carries the kernel consequence as a hint, not a permanent line", () => {
  // The confirmation dialog was removed on purpose: archiving is reversible. What
  // 恢复 does not give back is the Session's running kernels and the memory that
  // was not written to disk. That is a hint on the entry — on screen while the
  // pointer is on 归档 — rather than a line the menu always carries.
  const idle = archiveActionFor({}, false);
  assert.equal(idle.disabled, false);
  assert.equal(idle.hint, TEXT.errors.archiveTearsDownKernel, "the consequence belongs to the entry");
  assert.equal(idle.note, undefined, "and it is not the menu's standing note");

  // 恢复 destroys nothing, so it carries nothing — and it must not inherit the
  // archive sentence, which would be a claim about an action it does not perform.
  const archived = archiveActionFor({ archivedAt: "2026-01-02T00:00:00.000Z" }, false);
  assert.equal(archived.hint, undefined);
  assert.equal(archived.note, undefined);

  // A run in progress is the other kind of sentence: the entry is inert, and the
  // reason has to be readable without hovering anything.
  const running = archiveActionFor({}, true);
  assert.equal(running.note, TEXT.errors.archiveBlockedByRun);
  assert.equal(running.hint, undefined, "hovering is not needed to explain an inert entry");
});

test("an archived Session offers 恢复 and an active one offers 归档", () => {
  assert.equal(archiveActionFor({ archivedAt: "2026-01-02T00:00:00.000Z" }, false).label, TEXT.menu.restore);
  assert.equal(archiveActionFor({}, false).label, TEXT.menu.archive);
  // Archiving a Session that is already archived (or the reverse) is not offered,
  // so one label per state is the whole rule.
  assert.notEqual(TEXT.menu.archive, TEXT.menu.restore);
});



test("a filtered refresh never prunes the artifact catalog of the Sessions it hides", () => {
  const whole = ["a", "b"];
  // 全部: the read is the workspace, so it is both the snapshot and the pruning set.
  const all = membershipAfterRead("all", whole, undefined);
  assert.deepEqual(all.pruneAgainst, whole);
  assert.deepEqual([...(all.snapshot ?? [])], whole);

  // 已归档: a subset. Pruning against it would drop every active Session's
  // artifacts - and it would do so on the *next* refresh too, which is exactly
  // the sequence to pin. The snapshot from 全部 is what keeps them.
  const filtered = membershipAfterRead("archived", ["b"], all.snapshot);
  assert.deepEqual(filtered.pruneAgainst, whole, "the hidden Session must survive pruning");
  // The snapshot grows by what the filtered read returned - those Sessions
  // provably exist - but never shrinks to the subset.
  assert.deepEqual([...(filtered.snapshot ?? [])].sort(), whole);

  const again = membershipAfterRead("archived", ["b"], filtered.snapshot);
  assert.deepEqual([...(again.pruneAgainst ?? [])].sort(), whole,
    "a second refresh under the same filter behaves the same");

  // Before any unfiltered read, nothing is known about the hidden Sessions, so
  // nothing may be pruned - but the id the read returned is now known to exist.
  const cold = membershipAfterRead("archived", ["b"], undefined);
  assert.equal(cold.pruneAgainst, undefined, "no pruning before the workspace is known");
  assert.deepEqual([...(cold.snapshot ?? [])], ["b"]);
});

test("deleting a Project under a filter forgets its Sessions' outputs", async () => {
  // The listing cannot name the Sessions a deleted Project had - under 活跃 it only
  // shows the ones that are not archived - so the cached outputs, which carry the
  // Project, are what the sweep runs on.
  const outputs = {
    "session-hidden": [{ artifact: { id: "a1", projectId: "p1" }, version: {} }],
    "session-other": [{ artifact: { id: "a2", projectId: "p2" }, version: {} }],
  };
  assert.deepEqual(sessionsOfProject(outputs as never, "p1"), ["session-hidden"],
    "only the deleted Project's Session is swept");
  assert.deepEqual(sessionsOfProject({}, "p1"), [], "and an unknown Project sweeps nothing");
});

test("deleting a Project removes its artifact groups and forgets those ids", () => {
  // The Project's Sessions cannot be named by the listing under 活跃 - it only
  // shows the ones that are not archived - so the sweep runs on the cached
  // outputs, which carry the Project.
  const cached = {
    "s-doomed": [{ artifact: { id: "a1", projectId: "p1" } }],
    "s-kept": [{ artifact: { id: "a2", projectId: "inbox" } }],
  };
  const membership = new Set(["s-doomed", "s-kept", "s-hidden"]);
  const sweep = forgetProject(cached as never, membership, "p1");
  assert.deepEqual(sweep.removed, ["s-doomed"], "only the deleted Project's Session is swept");
  assert.deepEqual([...(sweep.membership ?? [])].sort(), ["s-hidden", "s-kept"],
    "its id leaves membership, the others stay");
  assert.ok(membership.has("s-doomed"), "and the set handed in is not mutated");

  // An unknown Project, and a workspace with no snapshot yet.
  assert.deepEqual(forgetProject(cached as never, membership, "p9").removed, []);
  assert.deepEqual(forgetProject(cached as never, undefined, "p1"),
    { removed: ["s-doomed"] }, "without a snapshot only the groups are named");
});
