// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0 (the "License");

import assert from "node:assert/strict";
import { existsSync, realpathSync } from "node:fs";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createTest } from "../../../test/support/tagged/compat.mjs";
import { decideAutoApproval } from "./auto-approval-policy.js";

// The platform-parameterized cases in auto-approval-policy.test.ts run on every
// host. This file is the native macOS complement: it uses a real APFS
// workspace so symlink resolution and case behaviour are observed, not
// injected. It is skipped on other hosts, so Linux CI does not report it as a
// pass.
const { test } = createTest(import.meta.url, {
  tags: ["category:ut", "os:macos", "arch:amd64", "arch:arm64"],
});

const resolveRealPath = (candidate: string): string | undefined => {
  try {
    return realpathSync(candidate);
  } catch {
    return undefined;
  }
};

function decide(command: string, workspaceRoot: string, cwd = workspaceRoot) {
  return decideAutoApproval({
    action: "code",
    cwd,
    description: { command, kind: "shell" },
    homeDir: process.env.HOME,
    platform: "darwin",
    resolveRealPath,
    resource: "workspace-code",
    workspaceRoot,
  });
}

test("macOS resolves symlinks and the workspace boundary on the real filesystem", async t => {
  const root = realpathSync(await mkdtemp(join(tmpdir(), "sd-auto-approval-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  const workspace = join(root, "workspace");
  await mkdir(join(workspace, "notes"), { recursive: true });
  await writeFile(join(workspace, "notes", "a.md"), "hello");
  await symlink(join(workspace, "notes", "a.md"), join(workspace, "inside-link"));
  // A link inside the workspace that points at a file outside it is the escape
  // the lexical check cannot see.
  await symlink("/etc/passwd", join(workspace, "outside-link"));

  assert.equal(decide("cat notes/a.md", workspace).outcome, "allow");
  assert.equal(decide("cat inside-link", workspace).outcome, "allow");
  const escaped = decide("cat outside-link", workspace);
  assert.equal(escaped.outcome, "ask");
  assert.equal(escaped.rule, "path-outside-workspace");

  // APFS may be case-insensitive or case-sensitive. Both answers are correct:
  // an existing case variant is the same directory; a missing one is only a
  // case-insensitive match and must ask.
  const variant = join(root, "WORKSPACE", "notes", "a.md");
  const variantDecision = decide(`cat ${variant}`, workspace);
  if (existsSync(variant)) assert.equal(variantDecision.outcome, "allow");
  else assert.equal(variantDecision.rule, "path-case-ambiguous");

  // A Keychain path and an outside working directory are never workspace data.
  assert.equal(decide(`cat ${process.env.HOME}/Library/Keychains/login.keychain-db`, workspace).rule,
    "path-outside-workspace");
  assert.equal(decide("ls", workspace, "/").rule, "path-outside-workspace");
});
