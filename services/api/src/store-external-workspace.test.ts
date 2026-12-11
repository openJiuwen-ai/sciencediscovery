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
const { test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "os:macos", "arch:amd64", "arch:arm64"] });
import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, stat, symlink, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join, resolve, sep } from "node:path";
import type { TestContext } from "node:test";
import { DatabaseSync } from "node:sqlite";

import { createCanonicalFolder, removeCanonicalFolder } from "../../../test/support/external-workspace.fixture.js";
import { SessionStore } from "./store.js";
import { externalWorkspaceRejection } from "./store/external-workspace.js";

async function fixture(context: TestContext): Promise<{ dataDir: string; store: SessionStore }> {
  // Not `os.tmpdir()`: on macOS that is a symlinked `/var/folders/...` under
  // `/private`, which the external-workspace rules refuse as a data directory.
  // The removal is this case's, not the fixture's, so it can run after the
  // store is closed instead of before it.
  const dataDir = await createCanonicalFolder(context, "store-external-data-", { cleanup: false });
  const store = new SessionStore(dataDir);
  await store.load();
  context.after(async () => {
    try {
      await store.whenDeletionsSettle();
      store.close();
    } finally {
      await removeCanonicalFolder(dataDir);
    }
  });
  return { dataDir, store };
}

async function externalFolder(context: TestContext, prefix = "store-external-root-"): Promise<string> {
  return createCanonicalFolder(context, prefix);
}

/** Every file's path and bytes, hidden files included. */
async function tree(root: string): Promise<Map<string, string>> {
  const result = new Map<string, string>();
  const walk = async (directory: string, prefix: string): Promise<void> => {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
      const absolute = join(directory, entry.name);
      if (entry.isDirectory()) await walk(absolute, relative);
      else if (entry.isFile()) result.set(relative, (await readFile(absolute)).toString("base64"));
    }
  };
  await walk(root, "");
  return result;
}

test("external workspace validation rejects roots, system folders, home and the data dir", async (context) => {
  const { dataDir, store } = await fixture(context);
  const outside = await externalFolder(context);
  const create = (root: string) => store.createProject("External", {}, undefined, undefined, undefined, root);

  // A real, writable folder outside the data dir is accepted and stored as the
  // resolved path, not the string a caller happened to send.
  const accepted = await create(outside);
  assert.equal(accepted.workspaceKind, "external");
  assert.equal(accepted.externalRoot, await realpath(outside));
  assert.deepEqual(accepted.runnerIds, ["local"], "an external root can only run on this machine");

  await assert.rejects(create("/"), /filesystem root|cannot use/i);
  // The `/etc` `/proc` `/sys` rule reads the path, not the machine: macOS has
  // neither `/proc` nor `/sys`, so `create()` there would answer "The folder
  // /proc does not exist" before the rule is ever consulted. A folder that
  // exists on every declared platform still reaches the rule through `create()`.
  for (const sensitive of ["/etc", "/proc", "/sys"]) {
    assert.match(externalWorkspaceRejection(sensitive, dataDir) ?? "", /cannot use/i, sensitive);
  }
  await assert.rejects(create("/etc"), /cannot use/i);
  await assert.rejects(create(homedir()), /home directory/i);
  await assert.rejects(create(dataDir), /application data directory/i);
  const inside = join(dataDir, "inside");
  await mkdir(inside);
  await assert.rejects(create(inside), /application data directory/i);

  // `/private` does not have to exist on this host to be refused as a
  // workspace: the rule is about the path, not about the machine.
  assert.match(externalWorkspaceRejection("/private/var/data", dataDir) ?? "", /\/private/);

  // A symlink is judged by where it really points, not by its own name.
  const link = join(outside, "etc-link");
  await symlink("/etc", link);
  await assert.rejects(create(link), /cannot use/i);

  const file = join(outside, "not-a-folder");
  await writeFile(file, "x");
  await assert.rejects(create(file), /is a file, not a folder/i);
  await assert.rejects(create(join(outside, "absent")), /does not exist/i);

  // A read-only folder is refused too. Root ignores the permission bits, so
  // this half only runs where the test process is an ordinary user (CI).
  if (typeof process.getuid === "function" && process.getuid() !== 0) {
    const readOnly = await externalFolder(context, "store-external-readonly-");
    await chmod(readOnly, 0o500);
    await assert.rejects(create(readOnly), /not writable/i);
  }
});

test("an external Project's Session workspace is the folder; subagent work stays in the data dir", async (context) => {
  const { dataDir, store } = await fixture(context);
  const outside = await externalFolder(context);
  const project = await store.createProject("External", {}, undefined, undefined, undefined, outside);
  const session = await store.createSession(project.id, "One", {}, {}, { allowUnconfiguredModel: true });

  assert.equal(store.workspacePath(session.id), project.externalRoot);
  assert.equal(store.externalRootForSession(session.id), project.externalRoot);

  const child = store.agentWorkspacePath(session.id, "child");
  assert.ok(child.startsWith(`${dataDir}${sep}`), `subagent workspace must stay in the data dir: ${child}`);
  assert.ok(!child.startsWith(`${resolve(outside)}${sep}`), "subagent workspace must not be created beside the user's folder");
  await store.createAgentWorkspace(session.id, "child");
  assert.ok((await stat(child)).isDirectory());
  assert.deepEqual(await readdir(outside), [], "creating a Session does not write into the user's folder");
});

test("deleting a Session and its Project leaves every external file untouched", async (context) => {
  const { dataDir, store } = await fixture(context);
  const outside = await externalFolder(context);
  await mkdir(join(outside, "nested"));
  await writeFile(join(outside, "keep.txt"), "user data");
  await writeFile(join(outside, ".hidden"), "hidden user data");
  await writeFile(join(outside, "nested", "dataset.csv"), "a,b\n1,2\n");
  const before = await tree(outside);

  const project = await store.createProject("External", {}, undefined, undefined, undefined, outside);
  const session = await store.createSession(project.id, "One", {}, {}, { allowUnconfiguredModel: true });
  const sessionChild = store.agentWorkspacePath(session.id, "child");
  await store.createAgentWorkspace(session.id, "child");

  await store.deleteSession(session.id, session.id);
  await store.whenDeletionsSettle();
  assert.deepEqual(await tree(outside), before, "deleting a Session must not change the external folder");
  await assert.rejects(stat(sessionChild), { code: "ENOENT" }, "a subagent workspace in the data dir is removed with its Session");

  const second = await store.createSession(project.id, "Two", {}, {}, { allowUnconfiguredModel: true });
  const projectChild = store.agentWorkspacePath(second.id, "child");
  await store.createAgentWorkspace(second.id, "child");
  await store.deleteProject(project.id, project.id);
  await store.whenDeletionsSettle();
  assert.deepEqual(await tree(outside), before, "deleting a Project must not change the external folder");
  await assert.rejects(stat(projectChild), { code: "ENOENT" }, "a subagent workspace in the data dir is removed with its Project");
  assert.equal(store.getProject(project.id), undefined);
  await assert.rejects(stat(resolve(dataDir, "projects", project.id)), { code: "ENOENT" });
});

test("a renamed external folder is reported and can be re-pointed", async (context) => {
  const { store } = await fixture(context);
  const outside = await externalFolder(context);
  const project = await store.createProject("External", {}, undefined, undefined, undefined, outside);
  const session = await store.createSession(project.id, "One", {}, {}, { allowUnconfiguredModel: true });

  const moved = `${outside}-moved`;
  context.after(() => rm(moved, { recursive: true, force: true }));
  await rename(outside, moved);

  const status = await store.projectWorkspaceStatus(project.id);
  assert.equal(status.exists, false);
  assert.match(status.reason ?? "", /no longer exists|no longer resolves/i);
  await assert.rejects(
    store.createSession(project.id, "Two", {}, {}, { allowUnconfiguredModel: true }),
    /no longer exists.*Choose the folder again/i,
  );
  // The existing Session still names the configured folder; running is refused
  // by the API-side readiness check rather than creating a blank workspace.
  await assert.rejects(store.assertExternalWorkspaceReady(project), /Choose the folder again/i);

  const replacement = await externalFolder(context, "store-external-replacement-");
  const updated = await store.updateProjectExternalRoot(project.id, replacement);
  assert.equal(updated.externalRoot, replacement);
  const reopened = await store.createSession(project.id, "Three", {}, {}, { allowUnconfiguredModel: true });
  assert.equal(store.workspacePath(reopened.id), replacement);
  assert.equal((await store.projectWorkspaceStatus(project.id)).writable, true);
  assert.ok(store.workspacePath(session.id), "the existing Session follows the Project's new folder");
});

test("a managed Project keeps its data-directory workspace and cannot be re-pointed implicitly", async (context) => {
  const { dataDir, store } = await fixture(context);
  const outside = await externalFolder(context);
  const project = await store.createProject("Managed");
  const session = await store.createSession(project.id, "One", {}, {}, { allowUnconfiguredModel: true });
  assert.equal(Object.hasOwn(project, "workspaceKind"), false, "a managed Project stores no workspaceKind; absence means managed");
  assert.notEqual(project.workspaceKind, "external", "a managed Project is never external");
  assert.equal(store.workspacePath(session.id), resolve(dataDir, "projects", project.id, "sessions", session.id, "workspace"));
  await assert.rejects(store.updateProjectExternalRoot(project.id, outside), /Only an external Project/i);
  assert.equal(store.workspacePath(session.id), resolve(dataDir, "projects", project.id, "sessions", session.id, "workspace"));
});

test("a catalog written before external workspaces upgrades every old Project to managed", async (context) => {
  const dataDir = await mkdtemp(join(tmpdir(), "store-external-migration-"));
  context.after(() => rm(dataDir, { recursive: true, force: true }));
  const store = new SessionStore(dataDir);
  await store.load();
  const project = await store.createProject("Legacy");
  const session = await store.createSession(project.id, "One", {}, {}, { allowUnconfiguredModel: true });
  const managedWorkspace = store.workspacePath(session.id);
  store.close();

  // Rewrite the persisted record the way the older build wrote it: no
  // workspaceKind at all, and no externalRoot.
  const db = new DatabaseSync(resolve(dataDir, "catalog.sqlite"));
  try {
    const row = db.prepare("SELECT json FROM catalog_state WHERE id = 1").get() as { json: string };
    const catalog = JSON.parse(row.json) as { projects: Array<Record<string, unknown>> };
    for (const entry of catalog.projects) {
      delete entry.workspaceKind;
      delete entry.externalRoot;
    }
    db.prepare("UPDATE catalog_state SET json = ? WHERE id = 1").run(JSON.stringify(catalog));
  } finally {
    db.close();
  }

  const reopened = new SessionStore(dataDir);
  await reopened.load();
  context.after(() => reopened.close());
  const upgraded = reopened.getProject(project.id)!;
  assert.equal(Object.hasOwn(upgraded, "workspaceKind"), false, "an old record stays without the field; absence means managed");
  assert.notEqual(upgraded.workspaceKind, "external", "an old record is never guessed to be external");
  assert.equal(upgraded.externalRoot, undefined);
  assert.equal(reopened.workspacePath(session.id), managedWorkspace, "old data keeps the workspace it had");
});

test("the catalog persists workspaceKind only for an external Project", async (context) => {
  const dataDir = await mkdtemp(join(tmpdir(), "store-external-persisted-"));
  context.after(() => rm(dataDir, { recursive: true, force: true }));
  const outside = await externalFolder(context);
  const store = new SessionStore(dataDir);
  await store.load();
  const managed = await store.createProject("Managed");
  const external = await store.createProject("External", {}, undefined, undefined, undefined, outside);
  store.close();

  const persistedProjects = (): Array<Record<string, unknown>> => {
    const db = new DatabaseSync(resolve(dataDir, "catalog.sqlite"));
    try {
      const row = db.prepare("SELECT json FROM catalog_state WHERE id = 1").get() as { json: string };
      return (JSON.parse(row.json) as { projects: Array<Record<string, unknown>> }).projects;
    } finally {
      db.close();
    }
  };
  const rowOf = (projectId: string) => persistedProjects().find((entry) => entry.id === projectId)!;

  // A research package embeds the whole Project record in records.json, so a
  // redundant "managed" key changes the package's bytes and tar block layout.
  assert.equal(Object.hasOwn(rowOf(managed.id), "workspaceKind"), false,
    "a managed Project's persisted record must not gain a workspaceKind key");
  assert.equal(rowOf(external.id).workspaceKind, "external", "an external Project's record keeps the exact kind");

  // An earlier build of this branch wrote "managed" explicitly. That catalog
  // still loads as managed and the same load drops the key again, so a package
  // built from it does not carry the extra bytes.
  const db = new DatabaseSync(resolve(dataDir, "catalog.sqlite"));
  try {
    const row = db.prepare("SELECT json FROM catalog_state WHERE id = 1").get() as { json: string };
    const catalog = JSON.parse(row.json) as { projects: Array<Record<string, unknown>> };
    catalog.projects.find((entry) => entry.id === managed.id)!.workspaceKind = "managed";
    db.prepare("UPDATE catalog_state SET json = ? WHERE id = 1").run(JSON.stringify(catalog));
  } finally {
    db.close();
  }
  const reopened = new SessionStore(dataDir);
  context.after(() => reopened.close());
  await reopened.load();
  const loaded = reopened.getProject(managed.id)!;
  assert.equal(Object.hasOwn(loaded, "workspaceKind"), false, "a stored managed key is dropped on load");
  assert.notEqual(loaded.workspaceKind, "external", "a stored managed key never makes the Project external");
  assert.equal(Object.hasOwn(rowOf(managed.id), "workspaceKind"), false, "the load's migration save drops the managed key from disk");
});

test("a missing external folder does not keep the catalog from loading", async (context) => {
  const dataDir = await mkdtemp(join(tmpdir(), "store-external-missing-"));
  context.after(() => rm(dataDir, { recursive: true, force: true }));
  const outside = await externalFolder(context);
  const store = new SessionStore(dataDir);
  await store.load();
  const project = await store.createProject("External", {}, undefined, undefined, undefined, outside);
  store.close();
  await rm(outside, { recursive: true, force: true });

  // Deleting, renaming or unmounting the chosen folder is a normal user action.
  // The registry sync at load is best-effort, so the catalog still opens and the
  // Project reaches the "Choose the folder again" path instead of a boot 503.
  const reopened = new SessionStore(dataDir);
  context.after(() => reopened.close());
  await reopened.load();
  const loaded = reopened.getProject(project.id)!;
  assert.equal(loaded.workspaceKind, "external");
  assert.equal(loaded.externalRoot, project.externalRoot);
  const status = await reopened.projectWorkspaceStatus(project.id);
  assert.equal(status.exists, false);
  assert.match(status.reason ?? "", /no longer exists|no longer resolves/i);
  await assert.rejects(
    reopened.createSession(project.id, "Two", {}, {}, { allowUnconfiguredModel: true }),
    /no longer exists.*Choose the folder again/i,
  );
});

test("re-pointing is refused while a run is bound, and for a folder another Project uses", async (context) => {
  const { store } = await fixture(context);
  const outside = await externalFolder(context);
  const project = await store.createProject("External", {}, undefined, undefined, undefined, outside);
  const session = await store.createSession(project.id, "One", {}, {}, { allowUnconfiguredModel: true });
  const otherProject = await store.createProject("Other");
  const otherSession = await store.createSession(otherProject.id, "Other one", {}, {}, { allowUnconfiguredModel: true });

  // A folder already assigned to another external Project cannot be stolen.
  const shared = await externalFolder(context, "store-external-shared-");
  await store.updateProjectExternalRoot(project.id, shared);
  const second = await store.createProject("Second", {}, undefined, undefined, undefined, outside);
  await assert.rejects(store.updateProjectExternalRoot(second.id, shared), /already the workspace of Project External/i);

  // A run bound to the current folder blocks the change; the same call works
  // once that run is terminal.
  const run = await store.createSessionRun({
    prompt: "analyse the folder",
    sessionId: session.id,
    settingsSnapshot: store.resolveRuntimeSettings(session.id).effective,
  });
  assert.equal(run.status, "queued");
  const replacement = await externalFolder(context, "store-external-busy-replacement-");
  await assert.rejects(store.updateProjectExternalRoot(project.id, replacement), /is running.*before choosing another folder/i);
  assert.equal(store.getProject(project.id)?.externalRoot, shared);
  await store.updateSessionRunStatus(session.id, run.id, "completed");
  await store.updateProjectExternalRoot(project.id, replacement);
  assert.equal(store.getProject(project.id)?.externalRoot, replacement);
  assert.ok(otherSession.id);
});
