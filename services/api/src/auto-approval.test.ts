// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0 (the "License");

import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createTest } from "../../../test/support/tagged/compat.mjs";
import { SessionStore } from "./store.js";

const { test } = createTest(import.meta.url, {
  tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64"],
});

async function storeWithAutoSession(t: { after(fn: () => Promise<void>): void }) {
  const root = await mkdtemp(join(tmpdir(), "auto-approval-"));
  const store = new SessionStore(root);
  t.after(async () => {
    await store.whenDeletionsSettle();
    store.close();
    await rm(root, { recursive: true, force: true });
  });
  await store.load();
  const project = await store.createProject("Auto");
  const session = await store.createSession(project.id, "Auto", {}, { approvalMode: "auto" }, { allowUnconfiguredModel: true });
  const workspace = store.workspacePath(session.id);
  await mkdir(workspace, { recursive: true });
  await writeFile(join(workspace, "notes.md"), "hello");
  return { session, store, workspace };
}

const shell = (command: string) => ({ description: { command, kind: "shell" as const } });

test("Auto allows a read-only command and records the reason", async t => {
  const { session, store } = await storeWithAutoSession(t);
  const result = await store.requestPermission(session.id, "code", "workspace-code", "Run a shell script", shell("ls"));
  assert.equal(result.allowed, true);
  if (!result.allowed) return;
  assert.equal(result.authorization.source, "auto");
  assert.match(result.authorization.reason ?? "", /read/i);
  const recorded = store.listPermissionAuthorizations(session.id);
  assert.equal(recorded.length, 1);
  assert.equal(recorded[0]!.source, "auto");
  assert.equal(recorded[0]!.reason, result.authorization.reason);
  assert.equal(store.listPermissionGrants().length, 0, "Auto does not write a grant");
});

test("Auto asks for a write, Python code and an unknown command", async t => {
  const { session, store } = await storeWithAutoSession(t);
  for (const description of [
    { command: "rm notes.md", kind: "shell" as const },
    { command: "print(1)", kind: "python" as const },
    { command: "mystery-command notes.md", kind: "shell" as const },
  ]) {
    const result = await store.requestPermission(session.id, "code", "workspace-code", "Run code", { description });
    assert.equal(result.allowed, false, description.command);
  }
  assert.equal(store.listPermissionRequests(session.id).filter((request) => request.state === "pending").length, 3);
});

test("a standing grant answers a normal command but not a high-risk one", async t => {
  const { session, store } = await storeWithAutoSession(t);
  const first = await store.requestPermission(session.id, "code", "workspace-code", "Run a shell script", shell("rm notes.md"));
  assert.equal(first.allowed, false);
  if (first.allowed) return;
  await store.decidePermissionRequest(first.request.id, "allow_matching");

  const granted = await store.requestPermission(session.id, "code", "workspace-code", "Run a shell script", shell("rm notes.md"));
  assert.equal(granted.allowed, true);
  if (granted.allowed) assert.equal(granted.authorization.source, "existing_grant");

  const high = await store.requestPermission(session.id, "code", "workspace-code", "Run a shell script", shell("rm -rf notes.md"));
  assert.equal(high.allowed, false, "a high-risk match must ask even with a grant");
});

test("Auto proves paths at the command's cwd, not the session root", async t => {
  const { session, store, workspace } = await storeWithAutoSession(t);
  // A relative file operand is stat'ed against the workspace, so rg's normal
  // spelling is still approved.
  const rg = await store.requestPermission(session.id, "code", "workspace-code", "Search", shell("rg KEY notes.md"));
  assert.equal(rg.allowed, true);

  const sub = join(workspace, "sub");
  await mkdir(sub, { recursive: true });
  await writeFile(join(sub, "inside.md"), "hello");
  const inside = await store.requestPermission(session.id, "code", "workspace-code", "Run a shell script",
    { description: { command: "cat inside.md", cwd: "sub", kind: "shell" } });
  assert.equal(inside.allowed, true, "a file under the recorded cwd is inside");

  await symlink("/etc/hostname", join(sub, "notes.md"));
  const escaped = await store.requestPermission(session.id, "code", "workspace-code", "Run a shell script",
    { description: { command: "cat notes.md", cwd: "sub", kind: "shell" } });
  assert.equal(escaped.allowed, false, "the link under the real cwd leaves the workspace");
});

test("Auto uses the subagent workspace for a subagent shell", async t => {
  const { session, store } = await storeWithAutoSession(t);
  const childWorkspace = store.agentWorkspacePath(session.id, "child");
  await mkdir(childWorkspace, { recursive: true });
  await symlink("/etc/hostname", join(childWorkspace, "notes.md"));
  const escaped = await store.requestPermission(session.id, "code", "workspace-code", "Run a shell script",
    { description: { command: "cat notes.md", kind: "shell", subagentId: "child" } });
  assert.equal(escaped.allowed, false, "the subagent workspace is judged against itself");
});

test("switching back to Ask asks again", async t => {
  const { session, store } = await storeWithAutoSession(t);
  await store.setApprovalMode(session.id, "ask_for_dangerous");
  const result = await store.requestPermission(session.id, "code", "workspace-code", "Run a shell script", shell("ls"));
  assert.equal(result.allowed, false);
  await store.setApprovalMode(session.id, "auto");
  assert.equal(store.getSession(session.id)?.approvalMode, "auto");
});

test("Auto may be the global default and survives a reload", async t => {
  const root = await mkdtemp(join(tmpdir(), "auto-default-"));
  const store = new SessionStore(root);
  t.after(async () => {
    await store.whenDeletionsSettle();
    store.close();
    await rm(root, { recursive: true, force: true });
  });
  await store.load();
  await store.replaceGlobalSettings({ defaultApprovalMode: "auto" });
  const project = await store.createProject("Auto default");
  const session = await store.createSession(project.id, "Auto default", {}, {}, { allowUnconfiguredModel: true });
  assert.equal(session.approvalMode, "auto");
  store.close();
  await store.load();
  assert.equal(store.getSession(session.id)?.approvalMode, "auto", "loading keeps Auto instead of folding it to Ask");
});
