// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0 (the "License");

import assert from "node:assert/strict";
import { createTest } from "../../../test/support/tagged/compat.mjs";
import {
  AUTO_APPROVAL_GRANT_CANNOT_ANSWER,
  decideAutoApproval,
  githubCliOperation,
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

/** Most cases have no symlinks; an identity resolver is enough for them. */
const identityResolve = (candidate: string) => candidate;

function shell(command: string, overrides: Partial<AutoApprovalInput> = {}) {
  return decideAutoApproval({
    ...LINUX,
    description: { command, kind: "shell" },
    isDirectory: () => false,
    resolveRealPath: identityResolve,
    ...overrides,
  });
}

function python(command: string, overrides: Partial<AutoApprovalInput> = {}) {
  return decideAutoApproval({ ...LINUX, description: { command, kind: "python" }, resolveRealPath: identityResolve, ...overrides });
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
    "wc -l notes.md", "file notes.md", "stat notes.md", "du -sh .", "rg CRISPR notes.md",
    "grep -n CRISPR notes.md", "find . -name '*.py'", "sed -n '1,10p' notes.md", "echo hello",
  ]) {
    assertAllowed(shell(command), "read-only-command");
  }
});

test("git always asks: workspace config can name a program", () => {
  for (const command of ["git status", "git log --oneline", "git diff", "git push origin main"]) {
    assertAsks(shell(command));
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
  assertAsks(shell("grep -n x /etc"), "path-outside-workspace");
  assertAsks(shell("cat ~/.ssh/id_rsa", { homeDir: "/home/me" }), "path-outside-workspace");
  assertAsks(shell("cat ~/.ssh/id_rsa"), "path-outside-workspace");
  assertAsks(shell("cat ~root/secret", { homeDir: "/home/me" }), "path-outside-workspace");
  assertAsks(shell("cat ~-/secret", { homeDir: "/home/me" }), "path-outside-workspace");
  // A credential file inside the workspace still asks: the exemption is for
  // workspace data, not for secrets that happen to live there.
  assertAsks(shell("cat .env"), "sensitive-path");
  assertAsks(shell("cat .env.local"), "sensitive-path");
  assertAsks(shell("cat .env.production"), "sensitive-path");
  assertAsks(shell("cat id_rsa"), "sensitive-path");
  assertAsks(shell("cat id_ecdsa"), "sensitive-path");
  assertAsks(shell("cat cert.pem"), "sensitive-path");
  // The documented examples stay readable.
  assertAllowed(shell("cat .env.example"));
  assertAllowed(shell("cat id_rsa.pub"));
  // A glob is expanded after the policy looked, so it cannot be proven.
  assertAsks(shell("cat .*"), "glob-path");
  assertAsks(shell("cat .[e]nv"), "glob-path");
  // A recursive reader reaches dotfiles at any depth; rg only with --hidden.
  assertAsks(shell("grep -rn TOKEN ."), "recursive-hidden");
  assertAsks(shell("grep -d recurse TOKEN ."), "recursive-hidden");
  assertAsks(shell("grep --directories=recurse TOKEN ."), "recursive-hidden");
  assertAsks(shell("grep -D recurse TOKEN ."), "recursive-hidden");
  // Clustered short options and unambiguous long-option abbreviations.
  assertAsks(shell("grep -nd recurse TOKEN ."), "recursive-hidden");
  assertAsks(shell("grep --recurs TOKEN ."), "recursive-hidden");
  assertAsks(shell("grep --direct=recurse TOKEN ."), "recursive-hidden");
  assertAsks(shell("grep --dereference-recurs TOKEN ."), "recursive-hidden");
  assertAsks(shell("rg --hidden KEY ."), "recursive-hidden");
  assertAsks(shell("rg -L KEY ."), "recursive-hidden");
  assertAsks(shell("rg -nL root ."), "recursive-hidden");
  assertAsks(shell("rg -Ln root ."), "recursive-hidden");
  assertAsks(shell("rg --follow KEY ."), "recursive-hidden");
  assertAsks(shell("rg --no-ignore KEY ."), "recursive-hidden");
  assertAsks(shell("rg --no-ignore-vcs KEY ."), "recursive-hidden");
  assertAsks(shell("rg KEY .", { isDirectory: () => true }), "directory-search");
  assertAsks(shell("rg KEY notes.md", { isDirectory: () => { throw new Error("ENOENT"); } }), "directory-search");
  assertAsks(shell("rg KEY"), "directory-search");
  assertAllowed(shell("rg KEY notes.md"));
  assertAsks(shell("rg KEY credentials.json"), "sensitive-path");
  // A clustered -e carries its pattern; the target file is still checked.
  assertAsks(shell("grep -neTOKEN credentials.json"), "sensitive-path");
  assertAsks(shell("grep -neTOKEN .env"), "sensitive-path");
  assertAsks(shell("grep -nedaemon /etc/passwd"), "path-outside-workspace");
  assertAsks(shell("grep -neroot /etc/passwd"), "path-outside-workspace");
  // An exact long option wins over a prefix that is also a path-valued flag.
  assertAllowed(shell("grep --exclude='*.log' -n KEY notes.md"));
  assertAllowed(shell("grep --exclude '*.log' -n KEY notes.md"));
  // A filter pattern is not a path; a file operand still is.
  assertAllowed(shell("grep --include='*.py' -n KEY notes.md"));
  assertAllowed(shell("rg --glob='*.ts' KEY ."));
  assertAsks(shell("date -f /etc/passwd"), "path-outside-workspace");
  assertAsks(shell("sed --in-place=.bak 's/a/b/' notes.md"), "writes-or-runs");
  // The operand of -f is a file, and a sed script file can write or execute.
  assertAsks(shell("grep -f /etc/passwd notes.md"), "path-outside-workspace");
  assertAsks(shell("grep --exclude-from /etc/passwd notes.md"), "path-outside-workspace");
  assertAsks(shell("sed -n -f /tmp/evil.sed '1p' notes.md"), "path-outside-workspace");
  // A workspace root of `/` cannot prove anything is inside it.
  assertAsks(shell("cat notes.md", { workspaceRoot: "/" }), "path-outside-workspace");
  // A resolver is required: without one the policy cannot prove a symlink
  // inside the workspace stays inside it.
  assertAsks(decideAutoApproval({ ...LINUX, description: { command: "cat notes.md", kind: "shell" } }), "path-unverified");
  // Walkers that follow a symlink cannot prove where they read.
  assertAsks(shell("find -L . -name '*.py'"), "follow-symlink");
  assertAsks(shell("find sub -follow -type f"), "follow-symlink");
  assertAsks(shell("du -L ."), "follow-symlink");
  assertAsks(shell("du -sL sub"), "follow-symlink");
  assertAsks(shell("du --dereference-args sub"), "follow-symlink");
  assertAsks(shell("file -L link"), "follow-symlink");
  assertAsks(shell("stat -L link"), "follow-symlink");
  assertAsks(shell("ls -L link"), "follow-symlink");
  assertAsks(shell("ls -lL sub"), "follow-symlink");
  assertAsks(shell("ls -lH sub"), "follow-symlink");
  // A sed script file can write or execute, in every spelling.
  assertAsks(shell("sed -n -nf evil.sed 1p notes.md"), "writes-or-runs");
  // The script itself must be a print range; a 1p input file is not a script.
  assertAsks(shell("sed -n 'e touch /tmp/x' 1p notes.md"), "writes-or-runs");
  assertAsks(shell("sed -n 'w /tmp/x' 1p notes.md"), "writes-or-runs");
  assertAsks(shell("sed -n --expression='e touch /tmp/x' 1p notes.md"), "writes-or-runs");
  assertAsks(shell("sed -n --expr='w /tmp/out' 1p notes.md"), "writes-or-runs");
  assertAsks(shell("sed -n --fil=evil.sed 1p notes.md"), "writes-or-runs");
  assertAsks(shell("sed -n --i '1p' notes.md"), "writes-or-runs");
  assertAsks(shell("sed -n --i=.bak '1p' notes.md"), "writes-or-runs");
  assertAllowed(shell("sed -n -e '1p' notes.md"));
  // The -f operand is a path in exact, clustered and --flag=value forms.
  assertAsks(shell("grep -nf /etc/passwd notes.md"), "path-outside-workspace");
  assertAsks(shell("grep -nf.env notes.md"), "sensitive-path");
  assertAsks(shell("rg -nf .env notes.md"), "sensitive-path");
  assertAsks(shell("grep --file=.env notes.md"), "sensitive-path");
  assertAsks(shell("rg --ignore-file=.env notes.md"), "sensitive-path");
  // Long-option abbreviations resolve to the same guarded flag.
  assertAsks(shell("grep --fil=.env hello notes.md"), "sensitive-path");
  assertAsks(shell("grep --exclude-fr=.env hello notes.md"), "sensitive-path");
  assertAsks(shell("grep --fil .env hello notes.md"), "sensitive-path");
  assertAsks(shell("grep --exclude-fr .env hello notes.md"), "sensitive-path");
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

test("Python always asks: scanning text cannot prove a script is read-only", () => {
  for (const command of [
    "print(1)", "import math; print(math.pi)", "import math\nprint(math.pi)", "from math import pi\nprint(pi)",
    "open('notes.md')", "open('x', 'w')", "import os", "import numpy as np", "from pathlib import Path",
    "import subprocess", "subprocess.run(['ls'])", "os.system('ls')", "eval('1')", "exec('x=1')",
    "import requests", "import socket", "def f(",
    "print(__builtins__['open']('/etc/passwd').read())",
    "__builtins__['__import__']('o'+'s').system('touch /workspace/x')",
  ]) {
    assertAsks(python(command), "python-not-proven-read-only");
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
    decideAutoApproval({ ...LINUX, description: { detail, kind: "tool-call", toolName }, resolveRealPath: identityResolve });
  assertAllowed(toolCall("run_shell", "ls -la"), "read-only-command");
  assertAsks(toolCall("run_python", "print(1)"), "python-not-proven-read-only");
  assertAsks(toolCall("run_shell", "rm -rf build"), "high-risk-command");
  assertAsks(toolCall("mcp__custom__do", "ls"), "not-proven-read-only");
  assertAsks(decideAutoApproval({ ...LINUX, description: { kind: "tool-call", toolName: "run_shell" } }),
    "command-not-recorded");
});

test("Windows paths use the MSYS2 spelling the managed shell writes", () => {
  const windows = {
    ...LINUX,
    platform: "win32" as AutoApprovalPlatform,
    resolveRealPath: identityResolve,
    workspaceRoot: "C:\\Users\\me\\workspace",
    cwd: "C:\\Users\\me\\workspace",
  };
  const decide = (command: string) => decideAutoApproval({ ...windows, description: { command, kind: "shell" } });
  assertAllowed(decide("cat /c/Users/me/workspace/notes.md"));
  assertAllowed(decide("cat C:/Users/me/workspace/notes.md"));
  assertAllowed(decide('cat "C:\\Users\\me\\workspace\\notes.md"'));
  assertAsks(decide("cat C:\\Users\\me\\workspace\\notes.md"), "not-proven-read-only");
  assertAsks(decide("cat /c/Windows/System32/config/SAM"), "path-outside-workspace");
  assertAsks(decide('cat "C:\\Windows\\win.ini"'), "path-outside-workspace");
  // The managed Windows shell is POSIX-style bash: an unquoted backslash is
  // an escape, so the tokenizer must ask rather than analyze different text.
  assertAsks(decide("cat C:\\Windows\\win.ini"), "not-proven-read-only");
  // The folded branch must still apply the credential-shape check.
  assertAsks(decide("cat C:/Users/me/WorkSpace/.env"), "sensitive-path");
  assertAsks(decide("cat /c/Users/me/workspace/.env.local"), "sensitive-path");
  assertAsks(decide("cmd /c dir"), "wrapper-command");
  assertAsks(decide("powershell -Command ls"), "wrapper-command");
});

test("the grant exemption covers target decisions on both path platforms", () => {
  const windows = {
    ...LINUX,
    platform: "win32" as AutoApprovalPlatform,
    resolveRealPath: identityResolve,
    workspaceRoot: "C:\\Users\\me\\workspace",
    cwd: "C:\\Users\\me\\workspace",
  };
  const decisions = [
    shell("cat /etc/hostname"),
    decideAutoApproval({
      ...windows,
      description: { command: "cat /c/Windows/win.ini", kind: "shell" },
      isDirectory: () => false,
    }),
  ];
  for (const decision of decisions) {
    assertAsks(decision, "path-outside-workspace");
    assert.ok(AUTO_APPROVAL_GRANT_CANNOT_ANSWER.has(decision.rule), "the rule must be grant-proof");
  }
  const copy = shell("cp /etc/hostname .");
  assertAsks(copy, "path-outside-workspace");
  assert.ok(AUTO_APPROVAL_GRANT_CANNOT_ANSWER.has(copy.rule));
  const wrapper = shell("bash -c 'cat /etc/hostname'");
  assertAsks(wrapper, "wrapper-command");
  assert.ok(AUTO_APPROVAL_GRANT_CANNOT_ANSWER.has(wrapper.rule));
});

test("a truncated command asks instead of trusting the visible prefix", () => {
  assertAsks(decideAutoApproval({
    ...LINUX,
    description: { command: "cat notes.md", kind: "shell", truncated: true },
  }), "command-truncated");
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
    resolveRealPath: identityResolve,
    workspaceRoot: "/Users/me/workspace",
    cwd: "/Users/me/workspace",
  };
  const decide = (command: string) => decideAutoApproval({ ...mac, description: { command, kind: "shell" } });
  assertAllowed(decide("cat /Users/me/workspace/notes.md"));
  assertAsks(decide("cat /Users/me/Workspace/notes.md"), "path-case-ambiguous");
  assertAsks(decide("cat /Users/me/other/notes.md"), "path-outside-workspace");
});

test("read-only gh commands are allowed with the GitHub rule", () => {
  for (const command of [
    "gh pr list", "gh pr view 2460 --json title,comments", "gh pr diff 2460", "gh pr checks 2460",
    "gh pr status", "gh issue list --state open -L 20", "gh issue view 2460 -c", "gh issue status",
    "gh repo view --json nameWithOwner", "gh label list", "gh release list", "gh release view v1.0.0",
    "gh run list -L 5", "gh run view 123 --log", "gh workflow list", "gh workflow view CI",
    "gh search repos CRISPR --limit 5", "gh search issues 'token leak'", "gh search prs 'gh token'",
    "gh search code 'decideGithubCli' -R openJiuwen-ai/sciencediscovery", "gh search commits 'fix'",
    "gh auth status", "gh status", "gh cache list", "gh variable list", "gh secret list",
    "gh project list --owner openJiuwen-ai", "gh project view 1 --owner openJiuwen-ai",
    "gh gist list", "gh gist view 123", "gh org list",
    "gh -R openJiuwen-ai/sciencediscovery pr list", "gh --repo=openJiuwen-ai/sciencediscovery issue view 2460",
    "gh search issues -- '-label:bug'",
    "gh api repos/openJiuwen-ai/sciencediscovery",
    "gh api repos/openJiuwen-ai/sciencediscovery/issues/2460 --jq .title",
    "gh api repos/x/contents -X GET", "gh api repos/x -X HEAD", "gh api repos/x -XGET",
    "gh api repos/x --method GET --jq .name", "gh api /repos/x/issues --paginate --slurp",
    "gh api repos/x -i --silent --cache 60s", "gh api repos/x --hostname github.com",
    "gh api repos/x -p cloak --verbose",
  ]) {
    assertAllowed(shell(command), "github-read-only");
  }
});

test("gh commands that write or carry unsafe options ask", () => {
  for (const command of [
    "gh pr merge 1", "gh pr create --title x --body y", "gh pr close 1", "gh pr checkout 1",
    "gh pr edit 1 --title x", "gh pr comment 1 --body hi", "gh issue create", "gh issue edit 1 --title x",
    "gh issue close 1", "gh issue comment 1 --body hi", "gh release create v1.0.0", "gh repo delete x",
    "gh repo create new", "gh alias set co checkout", "gh auth login", "gh auth token",
    "gh secret set X", "gh variable set X", "gh label create bug", "gh workflow run CI",
    "gh run rerun 123", "gh cache delete 1", "gh gist create notes.md", "gh project create",
    "gh api -f name=x repos/x", "gh api -F name=x repos/x", "gh api --raw-field name=x repos/x",
    "gh api --field name=x repos/x", "gh api --input body.json repos/x", "gh api -H 'Accept: x' repos/x",
    "gh api -X POST repos/x", "gh api -X DELETE repos/x", "gh api --method PATCH repos/x",
    "gh api -XPUT repos/x", "gh api --method=DELETE repos/x",
    "gh api graphql -f query='{viewer{login}}'", "gh api repos/x/graphql",
    "gh pr list --web", "gh pr view 1 -w", "gh pr diff 1 -w", "gh auth status --show-token",
    "gh auth status -t", "gh pr list --bogus-flag", "gh pr list -Z", "gh --repo x pr merge 1",
    "gh --bogus pr list", "gh pr", "gh", "gh search", "gh pr list --repo",
    "gh api repos/x --json", "gh api repos/x -iXGET", "gh api repos/x -w", "gh pr list -wL5",
    "gh auth status --show-token=false", "gh auth status -at", "gh auth status -at=false", "gh api repos/x --method GET --input -",
  ]) {
    assertAsks(shell(command), "not-proven-read-only");
  }
});

test("gh routing reuses proven reads without inferring writes from approval failures", () => {
  for (const command of ["gh auth status", "gh auth status --hostname github.com", "gh api -X GET repos/o/r -f page=1", "gh pr list | cat", "gh -R org/repo pr view 9 --json title", "gh issue list", "gh api repos/org/repo"]) {
    assert.equal(githubCliOperation(command), "read", command);
  }
  for (const command of ["gh --repo=org/repo pr comment 9 -b 'looks good'", "gh issue create --title title",
    "gh pr comment 1 -b 'see https://example.org | details' | cat", "gh pr update-branch 1",
    "gh pr -R org/repo comment 9 -b 'first\nsecond'", "gh api graphql -f 'query=mutation { addComment }'",
    "gh api repos/o/r/issues/1/comments -H 'Accept: application/vnd.github+json' -f body=hi",
    "gh api repos/o/r/issues/1/comments -f body=ok", "gh api repos/o/r/issues --input data.json",
    "gh pr list | gh issue comment 1 --body-file -", "gh api -X PATCH repos/org/repo/issues/1", "gh api --method=POST repos/org/repo/issues", "gh api -XDELETE repos/org/repo"]) {
    assert.equal(githubCliOperation(command), "write", command);
  }
  assert.equal(githubCliOperation("gh --version"), "local");
  assert.equal(githubCliOperation("echo gh pr view"), undefined);
  assert.equal(tokenizeShell("gh pr comment 1 -b 'first\nsecond'"), undefined);
  for (const command of ["gh pr list && gh pr view 1", "gh pr view 1 | tee summary", "gh pr list | gh api graphql -f query=abc",
    "gh auth status --show-token", "gh auth status --show-token=true", "env gh pr comment 1 -b hi", "gh pr view --help", "gh pr list --unknown",
    "gh api https://example.com/user", "gh api graphql -f query=foo", "gh api --hostname enterprise.test user",
    "gh -R enterprise.test/org/repo pr view 1", "gh api -H 'Authorization: other' user"]) {
    assert.equal(githubCliOperation(command), "unknown", command);
  }
});
