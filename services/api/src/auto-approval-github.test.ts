// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0 (the "License");

import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createTest } from "../../../test/support/tagged/compat.mjs";
import { SessionStore } from "./store.js";

const { test } = createTest(import.meta.url, {
  tags: ["category:ut", "os:linux", "os:macos", "os:windows", "arch:amd64", "arch:arm64"],
});

const shell = (command: string) => ({ description: { command, kind: "shell" as const } });

async function storeWithMode(
  t: { after(fn: () => Promise<void>): void },
  approvalMode: "auto" | "ask_for_dangerous" | "always_allow",
) {
  const root = await mkdtemp(join(tmpdir(), "auto-approval-github-"));
  const store = new SessionStore(root);
  t.after(async () => {
    await store.whenDeletionsSettle();
    store.close();
    await rm(root, { recursive: true, force: true });
  });
  await store.load();
  const project = await store.createProject("Auto GitHub");
  const session = await store.createSession(project.id, "Auto GitHub", {}, { approvalMode }, { allowUnconfiguredModel: true });
  return { session, store };
}

test("Auto approves read-only gh commands without a permission card", async t => {
  const { session, store } = await storeWithMode(t, "auto");
  for (const command of [
    "gh pr list",
    "gh pr view 2460 --json title,comments",
    "gh issue view 2460",
    "gh api repos/openJiuwen-ai/sciencediscovery/issues/2460",
    "gh auth status",
  ]) {
    const result = await store.requestPermission(session.id, "code", "workspace-code", "Run a shell script", shell(command));
    assert.equal(result.allowed, true, command);
    if (!result.allowed) continue;
    assert.equal(result.authorization.source, "auto");
    assert.equal(result.authorization.approvalMode, "auto");
    assert.equal(result.authorization.reason, "The gh command only reads data from GitHub.");
  }
  assert.equal(store.listPermissionRequests(session.id).length, 0, "Auto must not raise a permission card for read-only gh");
});

test("Auto still raises a card for gh writes and unsafe options", async t => {
  const { session, store } = await storeWithMode(t, "auto");
  const commands = [
    "gh pr merge 2460",
    "gh issue close 2460",
    "gh api -f name=x repos/x",
    "gh pr list --web",
    "gh auth status --show-token",
  ];
  for (const command of commands) {
    const result = await store.requestPermission(session.id, "code", "workspace-code", "Run a shell script", shell(command));
    assert.equal(result.allowed, false, command);
  }
  assert.equal(store.listPermissionRequests(session.id).filter((request) => request.state === "pending").length, commands.length);
});

test("Ask mode still asks for a read-only gh command", async t => {
  const { session, store } = await storeWithMode(t, "ask_for_dangerous");
  const result = await store.requestPermission(session.id, "code", "workspace-code", "Run a shell script", shell("gh pr list"));
  assert.equal(result.allowed, false);
});
