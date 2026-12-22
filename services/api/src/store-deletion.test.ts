// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0 (the "License");
import { createTest } from "../../../test/support/tagged/compat.mjs";
const { test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64"] });
import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import type { TestContext } from "node:test";

import { setTimeout as delay } from "node:timers/promises";
import { RefStore, VersionStore, withWorkspaceAdmission, withWorkspaceRetirement, workspaceHeadName } from "@sciencediscovery/cas";
import { SessionStore, SessionStoreHttpError } from "./store.js";

async function fixture(t: TestContext) {
  const data = await mkdtemp(join(tmpdir(), "store-delete-"));
  const store = new SessionStore(data); await store.load();
  // A delete returns before it has reclaimed anything; the temp directory must
  // not be removed under the work it queued.
  t.after(async () => {
    await store.whenDeletionsSettle();
    store.close();
    await rm(data, { recursive: true, force: true });
  });
  const project = await store.createProject("Deletion");
  const session = await store.createSession(project.id, "Session", {}, {}, { allowUnconfiguredModel: true });
  return { data, store, project, session, root: store.workspacePath(session.id), versions: new VersionStore(data) };
}

test("Session deletion waits for main/child commits and fences late creation; final CAS is retained", async (t) => {
  const { data, store, session, root, versions } = await fixture(t);
  await store.createAgentWorkspace(session.id, "child");
  const child = store.agentWorkspacePath(session.id, "child");
  const ready = Promise.withResolvers<void>(); const finish = Promise.withResolvers<void>();
  t.after(() => finish.resolve());
  const writer = store.mutateWorkspace(child, "test", async () => {
    ready.resolve(); await finish.promise; await writeFile(join(child, "result"), "final-child");
  });
  await ready.promise;
  let deleted = false;
  const deletion = store.deleteSession(session.id, session.id).then(() => { deleted = true; });
  let closed = false;
  for (let i = 0; i < 100 && !closed; i++) {
    try { await withWorkspaceAdmission(versions, join(dirname(root), "probe"), async () => {}); }
    catch (error) { assert.match(String(error), /deleted/); closed = true; }
    if (!closed) await delay(5);
  }
  assert.ok(closed); assert.equal(deleted, false);
  await assert.rejects(store.createAgentWorkspace(session.id, "late"), /deleted/);
  finish.resolve(); await writer; await deletion;
  assert.equal(store.getSession(session.id), undefined);
  // The catalog commit ends the request; the tree is recorded and moved aside
  // afterwards, behind the fence this test has already observed.
  await store.whenDeletionsSettle();
  await assert.rejects(stat(root), { code: "ENOENT" });
  const refs = await RefStore.open(versions);
  try { assert.ok(refs.head(workspaceHeadName(child))); assert.ok(refs.head(workspaceHeadName(root))); }
  finally { refs.close(); }
  const reopened = new SessionStore(data); await reopened.load();
  try { assert.equal(reopened.getSession(session.id), undefined); }
  finally { reopened.close(); }
});

test("an open session stays readable until its catalog deletion commits", async (t) => {
  const { store, project, session } = await fixture(t);
  const internal = store as unknown as { saveCatalog(mutate?: () => void): Promise<void> };
  const save = internal.saveCatalog.bind(store);
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  t.after(() => release.resolve());
  internal.saveCatalog = async (mutate?: () => void) => {
    if (mutate) {
      entered.resolve();
      await release.promise;
    }
    await save(mutate);
  };
  const deletion = store.deleteSession(session.id, session.id);
  await entered.promise;
  assert.ok(store.getSession(session.id), "the session the page is showing is still in the catalog");
  const created = await store.createSession(project.id, "During delete", {}, {}, { allowUnconfiguredModel: true });
  release.resolve();
  await deletion;
  assert.equal(store.getSession(session.id), undefined);
  assert.ok(store.getSession(created.id), "a session created while the delete waited is not rolled away");
});

test("catalog failure rolls back Session root and reopens admission only after restoring files", async (t) => {
  const { store, session, root } = await fixture(t);
  await writeFile(join(root, "input"), "keep");
  const internal = store as unknown as { saveCatalog(): Promise<void> };
  const save = internal.saveCatalog.bind(store);
  internal.saveCatalog = async () => { throw new Error("injected catalog failure"); };
  await assert.rejects(store.deleteSession(session.id, session.id), /injected catalog failure/);
  internal.saveCatalog = save;
  assert.ok(store.getSession(session.id));
  assert.equal(await readFile(join(root, "input"), "utf8"), "keep");
  await store.mutateWorkspace(root, "after-rollback", async () => writeFile(join(root, "next"), "ok"));
});

test("startup restores a staged Session under its persistent deletion gate", async (t) => {
  const { data, store, session, root, versions } = await fixture(t);
  await store.mutateWorkspace(root, "initial", async () => writeFile(join(root, "input"), "keep"));
  const scope = dirname(root); const journal = join(data, ".trash", "interrupted-session");
  const staged = join(journal, "data", relative(data, scope));
  await mkdir(dirname(staged), { recursive: true });
  await writeFile(join(journal, "operation.json"), JSON.stringify({ root: journal, sessionIds: [session.id],
    scopes: [scope], entries: [{ source: scope, staged }] }));
  await assert.rejects(withWorkspaceRetirement(versions, [scope], journal, async () => {
    await rename(scope, staged); throw new Error("simulated interruption");
  }), /simulated interruption/);
  await assert.rejects(store.mutateWorkspace(root, "stale", async () => {}), /deleted/);
  const reopened = new SessionStore(data); await reopened.load();
  assert.equal(await readFile(join(root, "input"), "utf8"), "keep");
  await reopened.mutateWorkspace(root, "recovered", async () => writeFile(join(root, "next"), "ok"));
  await assert.rejects(stat(journal), { code: "ENOENT" });
  reopened.close();
});

test("startup finishes a reclamation that died before it moved the data", async (t) => {
  const data = await mkdtemp(join(tmpdir(), "store-delete-reclaim-"));
  t.after(() => rm(data, { recursive: true, force: true }));
  const source = join(data, "messages", "gone-session.json");
  const journal = join(data, ".trash", "unfinished-reclaim");
  const staged = join(journal, "data", "messages", "gone-session.json");
  await mkdir(dirname(source), { recursive: true });
  await writeFile(source, "[]\n");
  await mkdir(journal, { recursive: true });
  // The catalog no longer names the Session, but nothing was moved: only the
  // journal knows what the interrupted request had committed.
  await writeFile(join(journal, "operation.json"), JSON.stringify({ root: journal, sessionIds: ["gone-session"],
    scopes: [join(data, "projects", "p", "sessions", "gone-session")],
    entries: [{ source, staged }] }));
  const store = new SessionStore(data); await store.load();
  await assert.rejects(stat(source), { code: "ENOENT" });
  await assert.rejects(stat(journal), { code: "ENOENT" });
  store.close();
});

test("Project deletion waits for admitted Session creation and blocks subsequent creation", async (t) => {
  const { store, project } = await fixture(t);
  const internal = store as unknown as { saveCatalog(mutate?: () => void): Promise<void> };
  const save = internal.saveCatalog.bind(store);
  const ready = Promise.withResolvers<void>(); const finish = Promise.withResolvers<void>();
  t.after(() => finish.resolve());
  internal.saveCatalog = async (mutate?: () => void) => { ready.resolve(); await finish.promise; await save(mutate); };
  const creation = store.createSession(project.id, "Concurrent", {}, {}, { allowUnconfiguredModel: true });
  await ready.promise;
  let deleted = false;
  const deletion = store.deleteProject(project.id, project.id).then(() => { deleted = true; });
  await delay(50); assert.equal(deleted, false);
  await assert.rejects(store.createSession(project.id, "Too late", {}, {}, { allowUnconfiguredModel: true }), /deleted/);
  internal.saveCatalog = save; finish.resolve();
  const created = await creation; await deletion;
  assert.equal(store.getProject(project.id), undefined); assert.equal(store.getSession(created.id), undefined);
});

test("deleting an already-removed Session is idempotent", async (t) => {
  const { store, session } = await fixture(t);
  await store.deleteSession(session.id, session.id);
  await store.whenDeletionsSettle();
  await store.deleteSession(session.id, session.id);
  assert.equal(store.getSession(session.id), undefined);
});

test("a dangling deletion fence without a live journal is taken over", async (t) => {
  const { data, store, session, root, versions } = await fixture(t);
  await writeFile(join(root, "input"), "keep");
  const scope = dirname(root);
  const owner = join(data, ".trash", "crashed-before-journal");
  await assert.rejects(withWorkspaceRetirement(versions, [scope], owner, async () => {
    throw new Error("simulated crash");
  }), /simulated crash/);
  await store.deleteSession(session.id, session.id);
  await store.whenDeletionsSettle();
  assert.equal(store.getSession(session.id), undefined);
  await assert.rejects(stat(root), { code: "ENOENT" });
});

test("a live deletion fence keeps blocking with a readable conflict error", async (t) => {
  const { data, store, session, root, versions } = await fixture(t);
  await writeFile(join(root, "input"), "keep");
  const scope = dirname(root);
  const owner = join(data, ".trash", "live-owner");
  await mkdir(owner, { recursive: true });
  await writeFile(join(owner, "operation.json"), JSON.stringify({
    root: owner, sessionIds: ["other-session"], scopes: [scope], entries: [],
  }));
  await assert.rejects(withWorkspaceRetirement(versions, [scope], owner, async () => {
    throw new Error("simulated live owner");
  }), /simulated live owner/);
  await assert.rejects(store.deleteSession(session.id, session.id), (error: unknown) =>
    error instanceof SessionStoreHttpError && error.statusCode === 409
      && error.code === "SESSION_DELETION_FENCE_HELD" && /Another deletion is still holding/.test(error.message));
  assert.ok(store.getSession(session.id));
});

test("an unreadable deletion journal keeps the fence instead of being taken over", async (t) => {
  const { data, store, session, root, versions } = await fixture(t);
  await writeFile(join(root, "input"), "keep");
  const scope = dirname(root);
  const owner = join(data, ".trash", "live-unreadable-owner");
  // A journal path that fails with EISDIR (not ENOENT) simulates a transient
  // read failure while the owner may still be alive and replacing it.
  await mkdir(join(owner, "operation.json"), { recursive: true });
  await assert.rejects(withWorkspaceRetirement(versions, [scope], owner, async () => {
    throw new Error("simulated unreadable live owner");
  }), /simulated unreadable live owner/);
  await assert.rejects(store.deleteSession(session.id, session.id), (error: unknown) =>
    error instanceof SessionStoreHttpError && error.statusCode === 409
      && error.code === "SESSION_DELETION_FENCE_HELD" && /Another deletion is still holding/.test(error.message));
  assert.ok(store.getSession(session.id));
  assert.equal(await readFile(join(root, "input"), "utf8"), "keep");
});

test("a workspace lock that does not release in time reports a readable busy error", async (t) => {
  const { store, session, root } = await fixture(t);
  await writeFile(join(root, "input"), "keep");
  store.deletionLockTimeoutMs = 300;
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  t.after(() => release.resolve());
  const writer = store.mutateWorkspace(root, "hold-lock", async () => {
    entered.resolve();
    await release.promise;
  });
  await entered.promise;
  await assert.rejects(store.deleteSession(session.id, session.id), (error: unknown) =>
    error instanceof SessionStoreHttpError && error.statusCode === 409
      && error.code === "SESSION_DELETION_WORKSPACE_BUSY" && /busy with another operation/.test(error.message));
  assert.ok(store.getSession(session.id));
  release.resolve(); await writer;
  await store.deleteSession(session.id, session.id);
  assert.equal(store.getSession(session.id), undefined);
});

test("a file move refused by the OS is reported as busy and a retry then succeeds", async (t) => {
  const { store, session, root } = await fixture(t);
  await writeFile(join(root, "input"), "keep");
  const moveFile = store.moveFile;
  let refused = true;
  store.moveFile = async (from, to) => {
    if (refused) throw Object.assign(new Error("EPERM: operation not permitted, rename"), { code: "EPERM" });
    return await moveFile.call(store, from, to);
  };
  await assert.rejects(store.deleteSession(session.id, session.id), (error: unknown) =>
    error instanceof SessionStoreHttpError && error.statusCode === 409
      && error.code === "SESSION_DELETION_FILES_BUSY" && /still in use/.test(error.message));
  assert.ok(store.getSession(session.id));
  assert.equal(await readFile(join(root, "input"), "utf8"), "keep");
  refused = false;
  await store.deleteSession(session.id, session.id);
  await store.whenDeletionsSettle();
  assert.equal(store.getSession(session.id), undefined);
});

test("an unreadable Session path list is reported without deleting the Session", async (t) => {
  const { store, session } = await fixture(t);
  const internal = store as unknown as { knownSessionDataPaths(session: unknown): string[] };
  const list = internal.knownSessionDataPaths.bind(store);
  internal.knownSessionDataPaths = () => { throw new Error("injected path listing failure"); };
  await assert.rejects(store.deleteSession(session.id, session.id), (error: unknown) =>
    error instanceof SessionStoreHttpError && error.statusCode === 503
      && error.code === "SESSION_DELETION_PATHS_FAILED" && /Could not read the Session's data/.test(error.message));
  assert.ok(store.getSession(session.id));
  internal.knownSessionDataPaths = list;
  await store.deleteSession(session.id, session.id);
  assert.equal(store.getSession(session.id), undefined);
});

test("an unwritable deletion journal is reported without deleting the Session", async (t) => {
  const { data, store, session } = await fixture(t);
  await writeFile(join(data, ".trash"), "not a directory");
  await assert.rejects(store.deleteSession(session.id, session.id), (error: unknown) =>
    error instanceof SessionStoreHttpError && error.statusCode === 503
      && error.code === "SESSION_DELETION_JOURNAL_FAILED" && /Could not write the deletion record/.test(error.message));
  assert.ok(store.getSession(session.id));
});
