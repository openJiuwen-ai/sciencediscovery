// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0 (the "License");

import assert from "node:assert/strict";
import { createTest } from "../../../test/support/tagged/compat.mjs";
import {
  decideAutoApproval,
  tokenizeShell,
  type AutoApprovalInput,
  type AutoApprovalPlatform,
} from "./auto-approval-policy.js";

// The policy takes the platform as an argument, so every case runs on every
// host. The platform list is still declared because a host that cannot create
// the workspaces below should not silently report a pass.
const { test } = createTest(import.meta.url, {
  tags: ["category:ut", "os:linux", "os:macos", "os:windows", "arch:amd64", "arch:arm64"],
});

const LINUX = {
  action: "code" as const,
  cwd: "/workspace",
  platform: "linux" as AutoApprovalPlatform,
  resource: "workspace-code",
  workspaceRoot: "/workspace",
};

function shell(command: string, overrides: Partial<AutoApprovalInput> = {}) {
  return decideAutoApproval({ ...LINUX, description: { command, kind: "shell" }, ...overrides });
}

function python(command: string, overrides: Partial<AutoApprovalInput> = {}) {
  return decideAutoApproval({ ...LINUX, description: { command, kind: "python" }, ...overrides });
}

function assertAllowed(decision: ReturnType<typeof decideAutoApproval>, rule?: string) {
  assert.equal(decision.outcome, "allow", decision.reason);
  if (rule) assert.equal(decision.rule, rule);
}

function assertAsks(decision: ReturnType<typeof decideAutoApproval>, rule?: string) {
  assert.equal(decision.outcome, "ask", decision.reason);
  if (rule) assert.equal(decision.rule, rule);
}

test("read-only shell commands are allowed", () => {
  for (const command of [
    "ls", "ls -la", "pwd", "cat notes.md", "cat ./notes.md", "head -20 notes.md", "tail notes.md",
    "wc -l notes.md", "file notes.md", "stat notes.md", "du -sh .", "grep -rn CRISPR .", "rg CRISPR .",
    "find . -name '*.py'", "git status", "git log --oneline", "git diff", "sed -n '1,10p' notes.md",
    "echo hello",
  ]) {
    assertAllowed(shell(command), "read-only-command");
  }
});

test("commands that can write or run another program ask", () => {
  for (const command of [
    "cp a b", "mv a b", "mkdir d", "touch f", "chmod +x f", "rm notes.md", "tee out.txt",
    "bash -c 'ls'", "sh -c 'ls'", "sudo ls", "xargs rm", "cmd /c dir", "wsl ls", "./run.sh", "/bin/ls",
    "python script.py", "npm install", "git push origin main", "git checkout main",
  ]) {
    assertAsks(shell(command));
  }
});

test("high-risk commands always ask and name the rule", () => {
  for (const command of [
    "rm -rf build", "rm -r d", "rm -f x", "git push --force", "git push -f",
    "git reset --hard", "git clean -fdx", "git branch -D feat",
    "docker run --privileged ubuntu", "docker run -v /:/host ubuntu",
    "dd if=/dev/zero of=/dev/sda", "mkfs.ext4 /dev/sdb", "shutdown -h now", "reboot",
    "chmod -R 777 .", "kill -9 1",
  ]) {
    assertAsks(shell(command), "high-risk-command");
  }
});

test("pipes, lists, substitutions and wrappers are not interpreted", () => {
  for (const command of [
    "ls && rm -rf build", "ls; rm x", "ls || rm x", "ls | xargs rm", "true & rm x",
    "$(rm -rf x)", "`rm x`", "echo $HOME", "cat < notes.md", "echo x > f", "printf x >> f",
    "bash -c 'rm -rf x'", "sh -c 'rm -rf x'", "eval ls", "command ls", "env ls",
  ]) {
    assertAsks(shell(command));
  }
  assert.equal(tokenizeShell("ls && rm"), undefined);
  assert.equal(tokenizeShell("ls; rm"), undefined);
  assert.equal(tokenizeShell("echo $(rm)"), undefined);
  assert.deepEqual(tokenizeShell("grep -rn 'a b' ."), ["grep", "-rn", "a b", "."]);
  assert.equal(tokenizeShell("cat 'unterminated"), undefined);
});

test("paths outside the workspace ask, paths inside do not", () => {
  assertAllowed(shell("cat notes.md"));
  assertAllowed(shell("cat ./subdir/notes.md"));
  assertAllowed(shell("ls -la /workspace"));
  assertAsks(shell("cat /etc/passwd"), "path-outside-workspace");
  assertAsks(shell("cat ../outside"), "path-outside-workspace");
  assertAsks(shell("ls /"), "path-outside-workspace");
  assertAsks(shell("grep -rn x /etc"), "path-outside-workspace");
  assertAsks(shell("cat ~/.ssh/id_rsa", { homeDir: "/home/me" }), "path-outside-workspace");
  assertAsks(shell("cat ~/.ssh/id_rsa"), "path-outside-workspace");
  // A credential file inside the workspace still asks: the exemption is for
  // workspace data, not for secrets that happen to live there.
  assertAsks(shell("cat .env"), "sensitive-path");
  assertAsks(shell("cat id_rsa"), "sensitive-path");
  // A workspace root of `/` cannot prove anything is inside it.
  assertAsks(shell("cat notes.md", { workspaceRoot: "/" }), "path-outside-workspace");
  // A command with no path acts on its cwd, so an outside cwd asks.
  assertAsks(shell("ls", { cwd: "/etc" }), "path-outside-workspace");
});

test("a symlink that leaves the workspace asks", () => {
  const resolveRealPath = (candidate: string) => candidate === "/workspace/link" ? "/etc/passwd" : candidate;
  assertAsks(shell("cat link", { resolveRealPath }), "path-outside-workspace");
  const insideLink = (candidate: string) => candidate === "/workspace/link" ? "/workspace/notes.md" : candidate;
  assertAllowed(shell("cat link", { resolveRealPath: insideLink }));
  // A path that does not exist cannot be a symlink; the lexical check decides.
  const missing = () => undefined;
  assertAllowed(shell("cat notes.md", { resolveRealPath: missing }));
});

test("read-only Python is allowed and anything that can write or run asks", () => {
  assertAllowed(python("print(1)"), "read-only-python");
  assertAllowed(python("import math; print(math.pi)"), "read-only-python");
  assertAllowed(python("import math\nprint(math.pi)"), "read-only-python");
  assertAllowed(python("from math import pi\nprint(pi)"), "read-only-python");
  for (const command of [
    "open('notes.md')", "open('x', 'w')", "import os", "import numpy as np", "from pathlib import Path",
    "import subprocess", "subprocess.run(['ls'])", "os.system('ls')", "eval('1')", "exec('x=1')",
    "import requests", "import socket", "def f(",
  ]) {
    assertAsks(python(command));
  }
});

test("the action table is explicit for every PermissionAction", () => {
  const decide = (action: AutoApprovalInput["action"], resource: string, description?: AutoApprovalInput["description"]) =>
    decideAutoApproval({ ...LINUX, action, resource, ...(description ? { description } : {}) });
  assertAllowed(decide("connector", "web:search"), "web-search");
  assertAsks(decide("connector", "mcp:custom"), "action-not-auto-approved");
  assertAllowed(decide("host", "example.org", { kind: "web", operation: "fetch" }), "public-web-fetch");
  assertAsks(decide("host", "example.org", { kind: "web", operation: "search" }), "action-not-auto-approved");
  assertAsks(decide("host", "ssh.example.org"), "action-not-auto-approved");
  assertAllowed(decide("artifact_download", "artifact:arxiv"), "artifact-download");
  assertAsks(decide("sandbox_network", "sandbox-network:digest"), "action-not-auto-approved");
  assertAsks(decide("directory", "/tmp"), "action-not-auto-approved");
  assertAsks(decide("direct_code", "direct:local"), "action-not-auto-approved");
  assertAsks(decide("remote_job", "remote_job:r:j:session"), "action-not-auto-approved");
});

test("a request without a recorded command or workspace asks", () => {
  assertAsks(decideAutoApproval({ ...LINUX, description: { kind: "shell" } }), "command-not-recorded");
  assertAsks(decideAutoApproval({ ...LINUX }), "command-not-recorded");
  assertAsks(decideAutoApproval({
    ...LINUX, description: { command: "ls", kind: "shell" }, workspaceRoot: undefined,
  }), "workspace-not-recorded");
  assertAsks(shell("   "), "not-proven-read-only");
});

test("the external backend's tool-call detail reaches the same policy", () => {
  const toolCall = (toolName: string, detail: string) =>
    decideAutoApproval({ ...LINUX, description: { detail, kind: "tool-call", toolName } });
  assertAllowed(toolCall("run_shell", "ls -la"), "read-only-command");
  assertAllowed(toolCall("run_python", "print(1)"), "read-only-python");
  assertAsks(toolCall("run_shell", "rm -rf build"), "high-risk-command");
  assertAsks(toolCall("mcp__custom__do", "ls"), "not-proven-read-only");
  assertAsks(decideAutoApproval({ ...LINUX, description: { kind: "tool-call", toolName: "run_shell" } }),
    "command-not-recorded");
});

test("Windows paths use the MSYS2 spelling the managed shell writes", () => {
  const windows = {
    ...LINUX,
    platform: "win32" as AutoApprovalPlatform,
    workspaceRoot: "C:\\Users\\me\\workspace",
    cwd: "C:\\Users\\me\\workspace",
  };
  const decide = (command: string) => decideAutoApproval({ ...windows, description: { command, kind: "shell" } });
  assertAllowed(decide("cat /c/Users/me/workspace/notes.md"));
  assertAllowed(decide("cat C:/Users/me/workspace/notes.md"));
  assertAsks(decide("cat /c/Windows/System32/config/SAM"), "path-outside-workspace");
  assertAsks(decide("cmd /c dir"), "wrapper-command");
  assertAsks(decide("powershell -Command ls"), "wrapper-command");
});

test("the decision is pure and stable", () => {
  const input: AutoApprovalInput = { ...LINUX, description: { command: "ls -la", kind: "shell" } };
  const snapshot = JSON.stringify(input);
  const first = decideAutoApproval(input);
  for (let index = 0; index < 100; index += 1) assert.deepEqual(decideAutoApproval(input), first);
  assert.equal(JSON.stringify(input), snapshot, "the input is not mutated");
});

test("macOS treats a case-only difference as ambiguous, not as inside", () => {
  const mac = {
    ...LINUX,
    platform: "darwin" as AutoApprovalPlatform,
    workspaceRoot: "/Users/me/workspace",
    cwd: "/Users/me/workspace",
  };
  const decide = (command: string) => decideAutoApproval({ ...mac, description: { command, kind: "shell" } });
  assertAllowed(decide("cat /Users/me/workspace/notes.md"));
  assertAsks(decide("cat /Users/me/Workspace/notes.md"), "path-case-ambiguous");
  assertAsks(decide("cat /Users/me/other/notes.md"), "path-outside-workspace");
});
