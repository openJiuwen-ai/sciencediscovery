// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0 (the "License");

import { posix, win32 } from "node:path";

import type { PermissionAction, PermissionDescription } from "@sciencediscovery/schema";

/**
 * The platform whose path and shell rules apply.
 *
 * It is an input rather than `process.platform` so the policy can be tested
 * for every platform from one host: the Automation runs on Linux, while the
 * product ships Windows and macOS builds, and a path boundary that is only
 * exercised on the host that happens to run the test is not exercised at all.
 */
export type AutoApprovalPlatform = "linux" | "darwin" | "win32";

export type AutoApprovalOutcome = "allow" | "ask";

/** Stable identifiers so a test and an audit reader can name the decision. */
export type AutoApprovalRule =
  | "action-not-auto-approved"
  | "artifact-download"
  | "command-not-recorded"
  | "high-risk-command"
  | "not-proven-read-only"
  | "path-case-ambiguous"
  | "path-outside-workspace"
  | "public-web-fetch"
  | "read-only-command"
  | "read-only-python"
  | "sensitive-path"
  | "web-search"
  | "workspace-not-recorded"
  | "wrapper-command"
  | "writes-or-runs";

export interface AutoApprovalDecision {
  outcome: AutoApprovalOutcome;
  /** One sentence, persisted on the authorization and shown by the client. */
  reason: string;
  rule: AutoApprovalRule;
}

export interface AutoApprovalInput {
  action: PermissionAction;
  /** Absolute workspace root. Required for `code`; without it the answer is ask. */
  workspaceRoot?: string;
  /** Absolute working directory the command runs in; defaults to the root. */
  cwd?: string;
  description?: PermissionDescription;
  /** Used only to expand `~`; absent means a home-relative path asks. */
  homeDir?: string;
  platform: AutoApprovalPlatform;
  /**
   * Resolve a path through symlinks. The API supplies `fs.realpath`; tests
   * supply their own. An unresolvable path falls back to the lexical path,
   * which is safe because a path that does not exist cannot be a symlink.
   */
  resolveRealPath?: (candidate: string) => string | undefined;
  resource: string;
}

/**
 * Decide whether the Auto preset may approve an action on its own.
 *
 * The whitelist is the whole design: only an action whose effect is known to
 * be read-only is allowed, and every uncertain answer is `ask`. This function
 * never returns a denial. A denial cannot be appealed inside the run, so v1
 * makes a dangerous action ask instead of refusing it.
 */
export function decideAutoApproval(input: AutoApprovalInput): AutoApprovalDecision {
  switch (input.action) {
    case "artifact_download":
      return allow("artifact-download", "Downloading an artifact writes only the requested workspace file.");
    case "connector":
      // `connector` covers every MCP source. Only the product's own web search
      // is known to be read-only; a third-party connector is not.
      return input.resource === "web:search"
        ? allow("web-search", "Web search reads public results and does not change local files.")
        : ask("action-not-auto-approved", "This connector is not in the Auto allowlist.");
    case "host":
      return isPublicWebFetch(input.description)
        ? allow("public-web-fetch", "Public web fetch; private and metadata addresses are rejected before the request.")
        : ask("action-not-auto-approved", "Host access outside a public web fetch is not in the Auto allowlist.");
    case "code":
      return decideCode(input);
    case "sandbox_network":
      return ask("action-not-auto-approved",
        "Sandbox network access outside the session policy still needs consent.");
    case "directory":
      return ask("action-not-auto-approved", "Reading or writing a user directory is not in the Auto allowlist.");
    case "direct_code":
      return ask("action-not-auto-approved", "Running code on the host without a sandbox is not in the Auto allowlist.");
    case "remote_job":
      return ask("action-not-auto-approved", "A remote job is not in the Auto allowlist.");
    default:
      return ask("action-not-auto-approved", "This action is not in the Auto allowlist.");
  }
}

function allow(rule: AutoApprovalRule, reason: string): AutoApprovalDecision {
  return { outcome: "allow", reason, rule };
}

function ask(rule: AutoApprovalRule, reason: string): AutoApprovalDecision {
  return { outcome: "ask", reason, rule };
}

function isPublicWebFetch(description: PermissionDescription | undefined): boolean {
  return description?.kind === "web" && description.operation === "fetch";
}

function decideCode(input: AutoApprovalInput): AutoApprovalDecision {
  const source = commandOf(input.description);
  if (!source) return ask("command-not-recorded", "The command was not recorded with this request.");
  if (!input.workspaceRoot) return ask("workspace-not-recorded", "The session workspace was not recorded with this request.");
  if (source.language === "python") return decidePython(source.command);
  if (source.language === "shell") return decideShell(source.command, input);
  return ask("not-proven-read-only", "The tool call does not name whether it runs shell or Python code.");
}

interface CommandSource {
  command: string;
  language: "python" | "shell" | "unknown";
}

/**
 * The command lives in different fields depending on the producer: the native
 * backend records it on the shell/python descriptions, and the external
 * backend records the tool's arguments as `tool-call.detail`.
 */
function commandOf(description: PermissionDescription | undefined): CommandSource | undefined {
  if (!description) return undefined;
  if (description.kind === "shell" || description.kind === "python") {
    return description.command ? { command: description.command, language: description.kind } : undefined;
  }
  if (description.kind === "tool-call") {
    if (!description.detail) return undefined;
    const tool = (description.toolName ?? "").toLowerCase();
    const language = /python/.test(tool) ? "python" : /shell|execute|command/.test(tool) ? "shell" : "unknown";
    return { command: description.detail, language };
  }
  return undefined;
}

/** Programs that only read, and whose arguments are safe to inspect. */
const READ_ONLY_PROGRAMS = new Set([
  "cat", "date", "df", "du", "echo", "file", "find", "free", "grep", "head", "hostname", "id",
  "ls", "nproc", "printf", "pwd", "rg", "sed", "stat", "tail", "uname", "uptime", "wc", "whereis", "which", "whoami",
]);

/** Programs that run another command or a shell, so their effect is opaque. */
const WRAPPER_PROGRAMS = new Set([
  ".", "bash", "builtin", "cmd", "command", "dash", "doas", "env", "eval", "exec", "fish", "ksh",
  "nohup", "osascript", "pkexec", "powershell", "pwsh", "sh", "source", "sudo", "time", "wsl",
  "xargs", "zsh",
]);

/** Programs that write or execute by nature; a card is asked, not a denial. */
const WRITE_PROGRAMS = new Set([
  "chmod", "chown", "cp", "install", "ln", "mkdir", "mv", "patch", "rm", "rmdir", "rsync", "scp",
  "tee", "touch", "truncate",
]);

/** Programs whose mere use is irreversible enough to name the hazard. */
const HIGH_RISK_PROGRAMS = new Set([
  "bcdedit", "diskpart", "diskutil", "format", "halt", "icacls", "mkfs", "nvram", "poweroff", "reboot",
  "reg", "shutdown", "spctl", "takeown",
]);

const GIT_READ_ONLY_SUBCOMMANDS = new Set(["diff", "log", "status"]);

const FIND_WRITE_OR_EXEC = [
  "-delete", "-exec", "-execdir", "-fls", "-fprint", "-fprint0", "-fprintf", "-ok", "-okdir",
];

const GIT_UNSAFE_FLAGS = [
  "--config-env", "--exec-path", "--ext-diff", "--git-dir", "--open-files-in-pager", "--output",
  "--receive-pack", "--upload-pack", "--work-tree",
];

function decideShell(command: string, input: AutoApprovalInput): AutoApprovalDecision {
  const argv = tokenizeShell(command);
  if (!argv || argv.length === 0) {
    return ask("not-proven-read-only", "The command could not be parsed as a single read-only invocation.");
  }
  // A command with no path argument acts on its working directory, so the
  // working directory itself has to be inside the workspace.
  if (input.cwd) {
    const cwd = checkPath(input.cwd, input);
    if (cwd) return cwd;
  }
  const program = argv[0]!;
  // A path-qualified program can be a file inside the workspace; its effect is
  // whatever that file does, which the policy cannot know.
  if (program.includes("/") || program.includes("\\")) {
    return ask("not-proven-read-only", "The command runs a program by path, so its effect cannot be proven read-only.");
  }
  if (WRAPPER_PROGRAMS.has(program)) {
    return ask("wrapper-command", "The command runs another command or a shell, so its effect cannot be proven read-only.");
  }
  if (isHighRisk(program, argv)) {
    return ask("high-risk-command", "The command matches a high-risk rule and always needs approval.");
  }
  if (WRITE_PROGRAMS.has(program)) {
    return ask("writes-or-runs", "The command can change files or run another program.");
  }
  if (program === "git") {
    const git = checkGit(argv);
    if (git) return git;
  } else if (!READ_ONLY_PROGRAMS.has(program)) {
    return ask("not-proven-read-only", "The command is not on the read-only list.");
  }
  const flags = checkArguments(program, argv);
  if (flags) return flags;
  const path = checkPaths(program, argv, input);
  if (path) return path;
  return allow("read-only-command", "The command only reads files in the session workspace.");
}

function isHighRisk(program: string, argv: string[]): boolean {
  if (HIGH_RISK_PROGRAMS.has(program) || program.startsWith("mkfs.")) return true;
  if (program === "rm") {
    return argv.slice(1).some((arg) => /^-[A-Za-z]*[rR]/.test(arg) || /^-[A-Za-z]*f/.test(arg)
      || arg === "--recursive" || arg === "--force");
  }
  if (program === "chmod" || program === "chown") {
    return argv.slice(1).some((arg) => arg === "-R" || arg === "--recursive" || /^-[A-Za-z]*R/.test(arg));
  }
  if (program === "kill") return argv.slice(1).some((arg) => arg === "-9" || arg === "-KILL" || arg === "-SIGKILL");
  if (program === "dd") return argv.slice(1).some((arg) => arg.startsWith("of="));
  if (program === "docker") return argv.slice(1).some((arg) => arg === "--privileged" || arg === "-v" || arg === "--volume");
  if (program === "security") return true;
  if (program === "git") {
    const sub = argv[1];
    if (sub === "push") return argv.slice(2).some((arg) => /^--force(?:-with-lease)?(?:=|$)/.test(arg) || arg === "-f");
    if (sub === "reset") return argv.slice(2).includes("--hard");
    if (sub === "clean") return argv.slice(2).some((arg) => /^-[A-Za-z]*f/.test(arg));
    if (sub === "branch") return argv.slice(2).some((arg) => arg === "-D" || arg === "--delete");
  }
  return false;
}

function checkGit(argv: string[]): AutoApprovalDecision | undefined {
  const sub = argv[1];
  if (!sub || !GIT_READ_ONLY_SUBCOMMANDS.has(sub)) {
    return ask("not-proven-read-only", "This git subcommand is not on the read-only list.");
  }
  if (argv.some((arg) => arg === "-C" || arg === "-c" || GIT_UNSAFE_FLAGS.some((flag) => arg === flag || arg.startsWith(`${flag}=`)))) {
    return ask("not-proven-read-only", "This git option changes the repository, the working tree, or runs an external program.");
  }
  return undefined;
}

function checkArguments(program: string, argv: string[]): AutoApprovalDecision | undefined {
  const args = argv.slice(1);
  if (program === "find" && args.some((arg) => FIND_WRITE_OR_EXEC.includes(arg))) {
    return ask("writes-or-runs", "This find option deletes files, writes a report, or runs another program.");
  }
  if ((program === "grep" || program === "rg") && args.some((arg) => arg === "--pre" || arg.startsWith("--pre="))) {
    return ask("writes-or-runs", "This grep option runs another program.");
  }
  if (program === "sed") {
    const inPlace = args.some((arg) => arg === "-i" || arg.startsWith("-i") || arg === "--in-place");
    const extended = args.some((arg) => arg === "-e" || arg === "--expression");
    const quiet = args.includes("-n") || args.includes("--quiet") || args.includes("--silent");
    const prints = args.some((arg) => /^\d+(,\d+)?p$/.test(arg));
    if (inPlace || extended || !quiet || !prints) {
      return ask("writes-or-runs", "Only a sed range that prints with -n is read-only.");
    }
  }
  if (program === "date" && args.some((arg) => arg === "-s" || arg.startsWith("--set"))) {
    return ask("writes-or-runs", "This date option sets the system clock.");
  }
  if (program === "hostname" && args.some((arg) => !arg.startsWith("-"))) {
    return ask("writes-or-runs", "Setting a hostname changes the machine.");
  }
  if (program === "file" && args.some((arg) => arg === "-C" || arg === "--compile")) {
    return ask("writes-or-runs", "This file option writes a compiled magic file.");
  }
  return undefined;
}

/** Programs whose non-flag arguments name files the process will open. */
const PATH_PROGRAMS = new Set(["cat", "df", "du", "file", "find", "grep", "head", "ls", "rg", "sed", "stat", "tail", "wc"]);

function checkPaths(program: string, argv: string[], input: AutoApprovalInput): AutoApprovalDecision | undefined {
  const check = program === "git" ? gitPathArguments(argv) : PATH_PROGRAMS.has(program) ? pathArguments(argv) : [];
  for (const candidate of check) {
    const decision = checkPath(candidate, input);
    if (decision) return decision;
  }
  return undefined;
}

function pathArguments(argv: string[]): string[] {
  const paths: string[] = [];
  for (const arg of argv.slice(1)) {
    if (!arg || arg === "-") continue;
    if (arg.startsWith("--") && arg.includes("=")) {
      const value = arg.slice(arg.indexOf("=") + 1);
      if (isAbsoluteOnAnyPlatform(value) || value.startsWith("~")) paths.push(value);
      continue;
    }
    if (arg.startsWith("-")) continue;
    paths.push(arg);
  }
  return paths;
}

function gitPathArguments(argv: string[]): string[] {
  // `git diff <rev> -- <path>` and `git log <rev>` accept revisions as well as
  // paths; treating every operand as a path is conservative and inside the
  // workspace for revisions.
  return pathArguments(argv).filter((arg) => !/^[A-Za-z0-9_.-]+$/.test(arg) || arg.includes(".")
    || arg.startsWith("/") || arg.startsWith("~") || /^[A-Za-z]:[\\/]/.test(arg) || arg.startsWith(".."));
}

function isAbsoluteOnAnyPlatform(value: string): boolean {
  return value.startsWith("/") || /^[A-Za-z]:[\\/]/.test(value) || value.startsWith("\\\\");
}

/** Names that hold credentials even when the path is inside the workspace. */
const SENSITIVE_BASENAMES = new Set([
  ".env", ".git-credentials", ".netrc", ".npmrc", ".pypirc", "credentials", "id_dsa", "id_ed25519", "id_rsa",
]);

function checkPath(candidate: string, input: AutoApprovalInput): AutoApprovalDecision | undefined {
  if (!input.workspaceRoot) return ask("workspace-not-recorded", "The session workspace was not recorded with this request.");
  const api = input.platform === "win32" ? win32 : posix;
  const root = api.resolve(input.workspaceRoot);
  if (root === api.parse(root).root) {
    return ask("path-outside-workspace", "The workspace root is a filesystem root, so no path can be proven inside it.");
  }
  const base = api.resolve(input.cwd ?? input.workspaceRoot);
  let target = candidate;
  if (target === "~" || target.startsWith("~/") || target.startsWith("~\\")) {
    if (!input.homeDir) {
      return ask("path-outside-workspace", "The command refers to the home directory, which is outside the session workspace.");
    }
    target = input.homeDir + target.slice(1);
  }
  if (input.platform === "win32") target = msysPathToWindows(target);
  target = api.normalize(api.isAbsolute(target) ? target : api.resolve(base, target));

  let resolvedRoot = root;
  let resolvedTarget = target;
  if (input.resolveRealPath) {
    resolvedRoot = api.normalize(resolveOrFallback(input.resolveRealPath, root) ?? root);
    resolvedTarget = api.normalize(resolveOrFallback(input.resolveRealPath, target) ?? target);
  }

  if (inside(resolvedTarget, resolvedRoot, api.sep, false)) {
    const name = api.basename(resolvedTarget).toLowerCase();
    if (SENSITIVE_BASENAMES.has(name)) {
      return ask("sensitive-path", "The command reads a file that can carry credentials.");
    }
    return undefined;
  }

  // Windows is case-insensitive by definition; macOS usually is, but APFS can
  // be case-sensitive. A case-only match on macOS therefore cannot be called
  // inside: it is a different directory on one configuration.
  if (input.platform === "win32") {
    return inside(resolvedTarget, resolvedRoot, api.sep, true)
      ? undefined
      : ask("path-outside-workspace", "The command refers to a path outside the session workspace.");
  }
  if (input.platform === "darwin") {
    return inside(resolvedTarget, resolvedRoot, api.sep, true)
      ? ask("path-case-ambiguous", "The path differs from the workspace only by letter case, which macOS may treat as a different directory.")
      : ask("path-outside-workspace", "The command refers to a path outside the session workspace.");
  }
  return ask("path-outside-workspace", "The command refers to a path outside the session workspace.");
}

function inside(candidate: string, root: string, separator: string, foldCase: boolean): boolean {
  const left = foldCase ? candidate.toLowerCase() : candidate;
  const right = foldCase ? root.toLowerCase() : root;
  return left === right || left.startsWith(right.endsWith(separator) ? right : `${right}${separator}`);
}

/** MSYS2 spells `C:\Users` as `/c/Users`; compare it as the Windows path it is. */
function msysPathToWindows(value: string): string {
  const drive = /^\/([A-Za-z])(?:\/|$)/.exec(value);
  if (!drive) return value;
  const rest = value.slice(2).replace(/\//g, "\\");
  return `${drive[1]!.toUpperCase()}:${rest.startsWith("\\") ? "" : "\\"}${rest}`;
}

function resolveOrFallback(resolve: (candidate: string) => string | undefined, candidate: string): string | undefined {
  try {
    return resolve(candidate);
  } catch {
    // A missing path or a racing rename falls back to the lexical check; a
    // path that does not exist cannot be a symlink.
    return undefined;
  }
}

/**
 * Split a single POSIX-style command line into arguments.
 *
 * Anything that can compose or expand a command is refused outright rather
 * than interpreted: pipes, lists, redirections, substitutions, subshells,
 * backslashes and unquoted expansions. A rejected line becomes `ask`.
 */
export function tokenizeShell(command: string): string[] | undefined {
  const argv: string[] = [];
  let current = "";
  let started = false;
  let quote: "'" | '"' | undefined;
  for (const character of command) {
    if (character === "\n" || character === "\r") return undefined;
    if (quote === "'") {
      if (character === "'") quote = undefined;
      else current += character;
      continue;
    }
    if (quote === '"') {
      if (character === '"') quote = undefined;
      else if (character === "$" || character === "`" || character === "\\") return undefined;
      else current += character;
      continue;
    }
    if (character === "'" || character === '"') {
      quote = character;
      started = true;
      continue;
    }
    if (";&|$`<>(){}".includes(character) || character === "\\") return undefined;
    if (character === " " || character === "\t") {
      if (started) {
        argv.push(current);
        current = "";
        started = false;
      }
      continue;
    }
    current += character;
    started = true;
  }
  if (quote) return undefined;
  if (started) argv.push(current);
  return argv;
}

/** Modules a read-only script may import. Anything else asks. */
const SAFE_PYTHON_IMPORTS = new Set([
  "abc", "array", "base64", "binascii", "bisect", "cmath", "collections", "copy", "csv", "dataclasses",
  "datetime", "decimal", "difflib", "enum", "fractions", "functools", "hashlib", "heapq", "itertools",
  "json", "math", "numbers", "operator", "random", "re", "statistics", "string", "struct", "textwrap",
  "typing", "unicodedata",
]);

const PYTHON_UNSAFE = /\b(?:open|exec|eval|compile|__import__|breakpoint|input)\s*\(|\b(?:os|sys|subprocess|shutil|socket|requests|httpx|urllib|http|ftplib|smtplib|ctypes|importlib|pickle|marshal|tempfile|pathlib|glob|io|multiprocessing|threading|asyncio|webbrowser)\b/;

function decidePython(command: string): AutoApprovalDecision {
  if (!balancedDelimiters(command)) {
    return ask("not-proven-read-only", "The script's delimiters are unbalanced, so it cannot be proven read-only.");
  }
  if (PYTHON_UNSAFE.test(command)) {
    return ask("writes-or-runs", "The script can open files, use the network, or start another process.");
  }
  const imports = pythonImports(command);
  if (!imports) return ask("not-proven-read-only", "The script's imports could not be read.");
  for (const name of imports) {
    if (!SAFE_PYTHON_IMPORTS.has(name)) {
      return ask("not-proven-read-only", `The script imports ${name}, which is not on the read-only list.`);
    }
  }
  return allow("read-only-python", "The script only computes; it does not open files, use the network, or start processes.");
}

/**
 * A cheap syntax sanity check. It deliberately ignores quoting, so a script
 * with an unbalanced bracket inside a string asks; that is the safe direction.
 */
function balancedDelimiters(command: string): boolean {
  const pairs: Record<string, string> = { ")": "(", "]": "[", "}": "{" };
  const stack: string[] = [];
  for (const character of command) {
    if (character === "(" || character === "[" || character === "{") stack.push(character);
    else if (character in pairs && stack.pop() !== pairs[character]) return false;
  }
  return stack.length === 0;
}

/**
 * Every module a script imports, or `undefined` when an import line does not
 * match the forms this parser understands. An unparsed import is not trusted.
 */
function pythonImports(command: string): string[] | undefined {
  const modules: string[] = [];
  for (const line of command.split("\n")) {
    // `import math; print(math.pi)` is one line and two statements; only the
    // import statements are read here, and the whole text is already scanned
    // for unsafe names.
    for (const statement of line.split(";")) {
      const trimmed = statement.trim();
      if (!trimmed.startsWith("import ") && !trimmed.startsWith("from ")) continue;
      if (trimmed.startsWith("from ")) {
        const match = /^from\s+([A-Za-z_][\w.]*)\s+import\s+.+$/.exec(trimmed);
        if (!match) return undefined;
        modules.push(match[1]!.split(".")[0]!);
        continue;
      }
      const match = /^import\s+(.+)$/.exec(trimmed);
      if (!match) return undefined;
      for (const part of match[1]!.split(",")) {
        const name = part.trim().split(/\s+/)[0];
        if (!name || !/^[A-Za-z_][\w.]*$/.test(name)) return undefined;
        modules.push(name.split(".")[0]!);
      }
    }
  }
  return modules;
}
