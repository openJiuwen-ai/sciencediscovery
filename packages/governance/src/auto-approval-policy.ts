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
  | "command-truncated"
  | "directory-search"
  | "follow-symlink"
  | "github-read-only"
  | "glob-path"
  | "high-risk-command"
  | "not-proven-read-only"
  | "path-case-ambiguous"
  | "path-outside-workspace"
  | "path-unverified"
  | "public-web-fetch"
  | "python-not-proven-read-only"
  | "read-only-command"
  | "recursive-hidden"
  | "sensitive-path"
  | "web-search"
  | "workspace-not-recorded"
  | "wrapper-command"
  | "writes-or-runs";

/**
 * Decisions a standing grant may not answer.
 *
 * A grant records that the reader already approved this class of operation —
 * `code` for the session workspace, a connector, a host. That is enough for a
 * write or an unknown command inside the same class, which is why grants keep
 * answering those. It cannot replace a decision about the concrete target:
 * whether this path is inside the workspace, whether it is a sensitive
 * credential path, whether a symlink or a glob can be resolved, whether an opaque wrapper
 * hides the command, or whether the command was recorded in full. Those questions are about the object being
 * touched, not about the class the reader once approved, so Auto must show the
 * card again even when a grant exists.
 */
export const AUTO_APPROVAL_GRANT_CANNOT_ANSWER: ReadonlySet<AutoApprovalRule> = new Set([
  "command-truncated",
  "directory-search",
  "follow-symlink",
  "glob-path",
  "high-risk-command",
  "path-case-ambiguous",
  "path-outside-workspace",
  "path-unverified",
  "recursive-hidden",
  "sensitive-path",
  "workspace-not-recorded",
  "wrapper-command",
]);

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
  /**
   * Say whether a path operand is a directory. `rg` reads files under a
   * directory, including non-hidden credential-shaped names, so a directory
   * operand (or no operand, which searches the cwd) asks. Absent means ask.
   */
  isDirectory?: (candidate: string) => boolean | undefined;
  platform: AutoApprovalPlatform;
  /**
   * Resolve a path through symlinks. The API supplies `fs.realpath`; tests
   * supply their own. When it is absent the policy asks for any path: the
   * lexical path cannot prove that a link inside the workspace stays inside.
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
      return allow("artifact-download",
        "Downloading an artifact writes only a path the download manager resolves inside the workspace.");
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
  if (source.truncated) {
    return ask("command-truncated", "The command was too long to record in full, so its effect cannot be proven read-only.");
  }
  // v1 does not auto-approve Python. Scanning the text cannot prove a script
  // never writes, reaches the network, or starts a process; a denylist only
  // moves the next spelling of the same capability one step away.
  if (source.language === "python") {
    return ask("python-not-proven-read-only", "Auto cannot prove a Python script is read-only, so it always asks.");
  }
  if (source.language === "shell") return decideShell(source.command, input);
  return ask("not-proven-read-only", "The tool call does not name whether it runs shell or Python code.");
}

interface CommandSource {
  command: string;
  language: "python" | "shell" | "unknown";
  truncated: boolean;
}

/**
 * The command lives in different fields depending on the producer: the native
 * backend records it on the shell/python descriptions, and the external
 * backend records the tool's arguments as `tool-call.detail`.
 */
function commandOf(description: PermissionDescription | undefined): CommandSource | undefined {
  if (!description) return undefined;
  if (description.kind === "shell" || description.kind === "python") {
    return description.command
      ? { command: description.command, language: description.kind, truncated: description.truncated === true }
      : undefined;
  }
  if (description.kind === "tool-call") {
    if (!description.detail) return undefined;
    const tool = (description.toolName ?? "").toLowerCase();
    const language = /python/.test(tool) ? "python" : /shell|execute|command/.test(tool) ? "shell" : "unknown";
    return { command: description.detail, language, truncated: description.truncated === true };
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

const FIND_WRITE_OR_EXEC = [
  "-delete", "-exec", "-execdir", "-fls", "-fprint", "-fprint0", "-fprintf", "-ok", "-okdir",
];

function decideShell(command: string, input: AutoApprovalInput): AutoApprovalDecision {
  const argv = tokenizeShell(command, input.platform);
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
  // `gh` has its own subcommand table: only commands and flags that read from
  // GitHub are allowed, everything else asks as for any unknown program.
  if (program === "gh") return decideGithubCli(argv);
  if (WRITE_PROGRAMS.has(program)) {
    // The grant may answer this class of write, but not a write whose target
    // is outside the workspace or sensitive: check the operands first.
    const target = checkTargetPaths(program, argv, input);
    if (target) return target;
    return ask("writes-or-runs", "The command can change files or run another program.");
  }
  if (!READ_ONLY_PROGRAMS.has(program)) {
    // `git` is deliberately absent: even `status` reads workspace config that
    // can name a program (fsmonitor), and `diff`/`log` can run textconv drivers
    // from `.git/config` + `.gitattributes`.
    return ask("not-proven-read-only", "The command is not on the read-only list.");
  }
  const flags = checkArguments(program, argv);
  if (flags) {
    // Some options turn a reader into a writer or an executor (`sed -i`,
    // `find -delete`). The grant may answer the class, but a target outside
    // the workspace still has to be proven before it does.
    if (flags.rule === "writes-or-runs" && (PATH_PROGRAMS.has(program) || WRITE_PATH_PROGRAMS.has(program))) {
      const target = checkTargetPaths(program, argv, input);
      if (target) return target;
    }
    return flags;
  }
  const path = checkPaths(program, argv, input);
  if (path) return path;
  return allow("read-only-command", "The command only reads files in the session workspace.");
}

/**
 * `gh` is a network client; its "read-only" commands only read from GitHub.
 * The tables are closed: a command, subcommand or flag that is not listed
 * asks. `gh api` is decided separately because its method and body flags
 * decide whether the request writes.
 */
function decideGithubCli(argv: string[]): AutoApprovalDecision {
  const index = githubCommandIndex(argv);
  if (index < 0) return githubAsk();
  const command = argv[index]!;
  let rest = argv.slice(index + 1);
  if (command === "api") return decideGithubApi(rest);
  if (GH_SINGLE_WORD_COMMANDS.has(command)) return githubArguments(command, rest);
  if (!GH_COMMAND_GROUPS.has(command)) return githubAsk();
  const subIndex = rest.findIndex((arg, position) => !arg.startsWith("-") && !isGithubGlobalValue(rest, position));
  if (subIndex < 0) return githubAsk();
  const table = `${command} ${rest[subIndex]!}`;
  if (!Object.hasOwn(GH_READ_ONLY_COMMANDS, table)) return githubAsk();
  rest = [...rest.slice(0, subIndex), ...rest.slice(subIndex + 1)];
  return githubArguments(table, rest);
}

function githubCommandIndex(argv: string[]): number {
  let index = 1;
  // Leading global flags only select the target; any other global flag asks.
  while (index < argv.length) {
    const arg = argv[index]!;
    if (arg === "-R" || arg === "--repo" || arg === "--hostname") {
      if (index + 1 >= argv.length) return -1;
      index += 2;
      continue;
    }
    if (arg.startsWith("--repo=") || arg.startsWith("--hostname=")) {
      index += 1;
      continue;
    }
    if (arg.startsWith("-")) return -1;
    break;
  }
  if (index >= argv.length) return -1;
  return index;
}

const GITHUB_WRITES = new Set([
  "pr create", "pr comment", "pr edit", "pr close", "pr reopen", "pr merge", "pr review", "pr ready", "pr update-branch", "pr lock", "pr unlock",
  "issue create", "issue comment", "issue edit", "issue close", "issue reopen", "issue delete",
  "release create", "release edit", "release delete", "release upload", "workflow run", "run cancel", "run rerun",
]);

export type GithubOperation = "local" | "read" | "write" | "unknown";
interface GithubIntent {
  operation: GithubOperation;
  purpose?: "auth-status" | "checks";
}

/** This is a routing decision only. It never grants Shell approval. */
export function githubCliIntent(command: string): GithubIntent | undefined {
  if (!/\bgh\s/u.test(command)) return undefined;
  const stages: string[][] = [];
  const last = splitShell(command.trim(), "linux", stages);
  if (!last) {
    // Compound commands and expansions cannot be certified as Settings reads.
    return /(?:^|[\s/;&|(])gh\s/u.test(command) ? { operation: "unknown" } : undefined;
  }
  const parts = [...stages, last];
  const github = parts.filter(argv => /(?:^|\/)gh$/u.test(argv[0] ?? "")).map(githubStage);
  if (parts.some(argv => (argv[0] === "env" || argv[0] === "command" || argv[0]?.includes("="))
    && argv.slice(1).some(arg => /(?:^|\/)gh$/u.test(arg)))) return { operation: "unknown" };
  if (!github.length) return undefined;
  if (!stages.length) return github[0];
  if (github.some(item => item.operation === "write")) return { operation: "write" };
  // Never promote a mixed pipeline to a read because one stage reads GitHub.
  const filters = new Set(["cat", "head", "tail", "grep", "jq", "cut", "wc", "tr"]);
  if (github.every(item => item.operation === "read")
    && parts.every(argv => argv[0] === "gh" || filters.has(argv[0] ?? ""))) return { operation: "read" };
  return { operation: "unknown" };
}

export function githubCliOperation(command: string): GithubOperation | undefined {
  return githubCliIntent(command)?.operation;
}

function githubStage(argv: string[]): GithubIntent {
  const unknown: GithubIntent = { operation: "unknown" };
  if (argv.length === 2 && ["--version", "version", "help", "--help", "-h"].includes(argv[1] ?? "")) return { operation: "local" };
  // -R may appear before, inside or after the subcommand. Only a github.com
  // repository can use the local Settings credential.
  const args = ["gh"];
  for (let i = 1; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === "--hostname" || arg.startsWith("--hostname=")) {
      if ((arg === "--hostname" ? argv[++i] : arg.slice(11)) !== "github.com") return unknown;
      continue;
    }
    if (arg === "-R" || arg === "--repo" || arg.startsWith("--repo=")) {
      const repo = arg.startsWith("--repo=") ? arg.slice(7) : argv[++i];
      if (!repo || !/^[\w.-]+\/[\w.-]+$/u.test(repo)) return unknown;
    } else args.push(arg);
  }
  const [, group, verb] = args;
  if (group === "auth" && verb === "status") {
    if (args.some((arg, i) => arg === "-h" && args[i + 1] !== "github.com")) return unknown;
    return decideGithubCli(args).outcome === "allow" ? { operation: "read", purpose: "auth-status" } : unknown;
  }
  if (args.includes("--help") || args.includes("-h")) return unknown;
  if (group === "api") return { operation: githubApiOperation(args.slice(2)) };
  if (verb?.includes("://") || (args[3]?.includes("://") && !args[3].startsWith("https://github.com/") && !args[3].startsWith("-"))) return unknown;
  if (GITHUB_WRITES.has(group + " " + verb)) return { operation: "write" };
  if (decideGithubCli(args).outcome !== "allow") return unknown;
  return group === "pr" && verb === "checks" ? { operation: "read", purpose: "checks" } : { operation: "read" };
}

function githubApiOperation(args: string[]): GithubOperation {
  let endpoint: string | undefined;
  let method: string | undefined;
  let body = false;
  let query: string | undefined;
  const values = new Set(["-q", "--jq", "-t", "--template", "-p", "--preview", "--cache",
    "-H", "--header", "-X", "--method", "-f", "-F", "--field", "--raw-field", "--input"]);
  const switches = new Set(["--paginate", "--slurp", "-i", "--include", "--silent", "--verbose", "--allow-escape-sequences"]);
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (!arg.startsWith("-")) {
      if (endpoint || arg.includes("://")) return "unknown";
      endpoint = arg;
      continue;
    }
    if (switches.has(arg)) continue;
    const name = arg.startsWith("--") ? arg.split("=")[0]! : arg.slice(0, 2);
    if (!values.has(name)) return "unknown";
    const value = arg === name ? args[++i] : arg.slice(name.length).replace(/^=/u, "");
    if (!value) return "unknown";
    if (name === "-H" || name === "--header") {
      if (!/^(?:Accept|X-GitHub-Api-Version|Content-Type):/iu.test(value)) return "unknown";
    } else if (name === "-X" || name === "--method") {
      if (method) return "unknown";
      method = value.toUpperCase();
    } else if (["-f", "-F", "--field", "--raw-field", "--input"].includes(name)) {
      body = true;
      if (value.startsWith("query=")) query = value.slice(6);
    }
  }
  if (!endpoint) return "unknown";
  if (/^\/?graphql(?:\?|$)/iu.test(endpoint)) {
    // A document may contain multiple operations. Never assume a read from
    // the HTTP method, an operation name or an opaque file reference.
    return query && /\bmutation\b/iu.test(query) ? "write" : "unknown";
  }
  if (!method) return body ? "write" : "read";
  return /^(GET|HEAD)$/u.test(method) ? "read" : /^(POST|PUT|PATCH|DELETE)$/u.test(method) ? "write" : "unknown";
}

function githubAsk(): AutoApprovalDecision {
  return ask("not-proven-read-only", "Only a read-only gh command is approved automatically.");
}

function isGithubGlobalValue(args: string[], position: number): boolean {
  const previous = args[position - 1];
  return previous === "-R" || previous === "--repo" || previous === "--hostname";
}

/** Commands that are a single word, without a subcommand. */
const GH_SINGLE_WORD_COMMANDS = new Set(["status"]);

/** First words that must be followed by a known subcommand. */
const GH_COMMAND_GROUPS = new Set([
  "auth", "cache", "gist", "issue", "label", "org", "pr", "project", "release", "repo", "run", "search", "secret", "variable", "workflow",
]);

interface GithubCommandFlags {
  /** Flags that take a value; `--flag=value` and `-L5` attach it, otherwise the next token is the value. */
  values: readonly string[];
  /** Boolean flags; `--flag[=true|false]` switches never consume the next token. */
  switches: readonly string[];
}

/**
 * Value and switch flags for every read-only `gh` subcommand, transcribed from
 * `gh <command> --help` (v2.104). Anything not listed here asks, including
 * `--web`/`-w` (opens a browser) and `--show-token` (prints the credential).
 */
const GH_READ_ONLY_COMMANDS: Readonly<Record<string, GithubCommandFlags>> = {
  "auth status": { values: ["-h", "--hostname", "--jq", "--json", "--template"], switches: ["-a", "--active", "--no-refresh"] },
  "pr list": {
    values: ["-a", "--assignee", "-A", "--author", "--app", "-B", "--base", "-H", "--head", "-l", "--label", "-S", "--search", "-s", "--state"],
    switches: ["-d", "--draft"],
  },
  "pr view": { values: [], switches: ["-c", "--comments"] },
  "pr status": { values: [], switches: ["-c", "--conflict-status"] },
  "pr diff": { values: ["--color", "-e", "--exclude"], switches: ["--allow-escape-sequences", "--name-only", "--patch"] },
  "pr checks": { values: ["-i", "--interval"], switches: ["--fail-fast", "--required", "--watch"] },
  "issue list": {
    values: ["--app", "-a", "--assignee", "-A", "--author", "-l", "--label", "--mention", "-m", "--milestone", "-S", "--search",
      "-s", "--state", "--type"],
    switches: [],
  },
  "issue view": { values: [], switches: ["-c", "--comments"] },
  "issue status": { values: [], switches: [] },
  "repo view": { values: ["-b", "--branch"], switches: [] },
  "label list": { values: ["--order", "-S", "--search", "--sort"], switches: [] },
  "release list": { values: ["-O", "--order"], switches: ["--exclude-drafts", "--exclude-pre-releases"] },
  "release view": { values: [], switches: [] },
  "run list": {
    values: ["-b", "--branch", "-c", "--commit", "--created", "-e", "--event", "-s", "--status", "-u", "--user", "-w", "--workflow"],
    switches: ["-a", "--all"],
  },
  "run view": { values: ["-a", "--attempt", "-j", "--job"], switches: ["--exit-status", "--log", "--log-failed", "-v", "--verbose"] },
  "workflow list": { values: [], switches: ["-a", "--all"] },
  "workflow view": { values: ["-r", "--ref"], switches: ["-y", "--yaml"] },
  "search repos": {
    values: ["--created", "--followers", "--forks", "--good-first-issues", "--help-wanted-issues", "--include-forks", "--language",
      "--license", "--match", "--number-topics", "--order", "--owner", "--size", "--sort", "--stars", "--topic", "--updated", "--visibility"],
    switches: ["--archived"],
  },
  "search issues": {
    values: ["--app", "--assignee", "--author", "--closed", "--commenter", "--comments", "--created", "--interactions", "--involves",
      "--label", "--language", "--match", "--mentions", "--milestone", "--order", "--owner", "--project", "--reactions",
      "--search-type", "--sort", "--state", "--team-mentions", "--updated", "--visibility"],
    switches: ["--archived", "--include-prs", "--locked", "--no-assignee", "--no-label", "--no-milestone", "--no-project"],
  },
  "search prs": {
    values: ["--app", "--assignee", "--author", "-B", "--base", "--checks", "--closed", "--commenter", "--comments", "--created",
      "-H", "--head", "--interactions", "--involves", "--label", "--language", "--match", "--mentions", "--merged-at", "--milestone",
      "--order", "--owner", "--project", "--reactions", "--review", "--review-requested", "--reviewed-by", "--sort", "--state",
      "--team-mentions", "--updated", "--visibility"],
    switches: ["--archived", "--draft", "--locked", "--merged", "--no-assignee", "--no-label", "--no-milestone", "--no-project"],
  },
  "search code": { values: ["--extension", "--filename", "--language", "--match", "--owner", "--size"], switches: [] },
  "search commits": {
    values: ["--author", "--author-date", "--author-email", "--author-name", "--committer", "--committer-date", "--committer-email",
      "--committer-name", "--hash", "--order", "--owner", "--parent", "--sort", "--tree", "--visibility"],
    switches: ["--merge"],
  },
  "cache list": { values: ["-k", "--key", "-O", "--order", "-r", "--ref", "-S", "--sort"], switches: [] },
  "variable list": { values: ["-e", "--env", "-o", "--org"], switches: [] },
  "secret list": { values: ["-a", "--app", "-e", "--env", "-o", "--org"], switches: ["-u", "--user"] },
  "project list": { values: ["--format", "--owner"], switches: ["--closed"] },
  "project view": { values: ["--format", "--owner"], switches: [] },
  "gist list": { values: ["--filter"], switches: ["--include-content", "--public", "--secret"] },
  "gist view": { values: ["-f", "--filename"], switches: ["--allow-escape-sequences", "--files", "-r", "--raw"] },
  "org list": { values: [], switches: [] },
  "status": { values: ["-e", "--exclude", "-o", "--org"], switches: [] },
};

/** Value-taking flags every read-only command inherits. */
const GH_COMMON_VALUE_FLAGS = ["-L", "--limit", "-R", "--repo", "-q", "--jq", "-t", "--template", "--json", "--hostname"];

function githubArguments(table: string, args: string[]): AutoApprovalDecision {
  const reason = "The gh command only reads data from GitHub.";
  const spec = GH_READ_ONLY_COMMANDS[table]!;
  // On `auth status`, `-t/--show-token` prints the credential instead of
  // reading status; it is not the template flag there, so `-t` is not a value
  // flag for that command and `--show-token` is rejected outright.
  const commonValueFlags = table === "auth status"
    ? GH_COMMON_VALUE_FLAGS.filter((flag) => flag !== "-t")
    : GH_COMMON_VALUE_FLAGS;
  const valueFlags = new Set([...commonValueFlags, ...spec.values]);
  const switchFlags = new Set(spec.switches);
  if (table === "auth status"
    && args.some((arg) => arg === "-t" || /^-t/.test(arg) || arg === "--show-token" || arg.startsWith("--show-token="))) {
    return githubAsk();
  }
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]!;
    if (arg === "--") break;
    if (!arg.startsWith("-") || arg === "-") continue;
    if (arg.startsWith("--")) {
      const equal = arg.indexOf("=");
      const name = equal < 0 ? arg : arg.slice(0, equal);
      if (!valueFlags.has(name) && !switchFlags.has(name)) return githubAsk();
      if (valueFlags.has(name) && equal < 0) {
        if (index + 1 >= args.length) return githubAsk();
        index += 1;
      }
      continue;
    }
    // Short cluster: a value-taking flag consumes the rest of the cluster or
    // the next token; every other letter must be a declared switch.
    let consumesNext = false;
    for (let position = 1; position < arg.length; position += 1) {
      const flag = `-${arg[position]!}`;
      if (valueFlags.has(flag)) {
        consumesNext = position === arg.length - 1;
        break;
      }
      if (!switchFlags.has(flag)) return githubAsk();
    }
    if (consumesNext) {
      if (index + 1 >= args.length) return githubAsk();
      index += 1;
    }
  }
  return allow("github-read-only", reason);
}

/**
 * `gh api` is read-only only when it sends GET or HEAD with no body. Field,
 * input and header flags (`-f`, `-F`, `--raw-field`, `--field`, `--input`,
 * `-H`/`--header`) can change the method or add parameters, and a GraphQL
 * endpoint can mutate through a query string, so all of them ask.
 */
function decideGithubApi(args: string[]): AutoApprovalDecision {
  let method = "GET";
  let hasEndpoint = false;
  const valueFlags = new Set(["-q", "--jq", "-t", "--template", "--hostname", "-p", "--preview", "--cache", "-X", "--method"]);
  const switchFlags = new Set(["--paginate", "--slurp", "-i", "--include", "--silent", "--verbose", "--allow-escape-sequences"]);
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]!;
    if (arg === "--") break;
    if (!arg.startsWith("-") || arg === "-") {
      hasEndpoint = true;
      continue;
    }
    const isLong = arg.startsWith("--");
    const equal = arg.indexOf("=");
    const name = isLong ? (equal < 0 ? arg : arg.slice(0, equal)) : `-${arg[1]!}`;
    const inline = isLong ? (equal < 0 ? undefined : arg.slice(equal + 1)) : arg.length > 2 ? arg.slice(2) : undefined;
    if (!valueFlags.has(name) && !switchFlags.has(name)) return githubAsk();
    // A short cluster whose first letter is a switch cannot be proven to end
    // there; only a single short flag or an attached value flag is accepted.
    if (!isLong && inline !== undefined && !valueFlags.has(name)) return githubAsk();
    if (valueFlags.has(name)) {
      const value = inline ?? args[++index];
      if (value === undefined) return githubAsk();
      if (name === "-X" || name === "--method") method = value.toUpperCase();
    }
  }
  if (!hasEndpoint) return githubAsk();
  if (method !== "GET" && method !== "HEAD") return githubAsk();
  const positional = args.filter((arg, index) => !arg.startsWith("-") && !isGithubApiValue(args, index));
  if (positional.some((arg) => /graphql/i.test(arg))) return githubAsk();
  return allow("github-read-only", "The gh command only reads data from GitHub.");
}

function isGithubApiValue(args: string[], position: number): boolean {
  return ["-q", "--jq", "-t", "--template", "--hostname", "-p", "--preview", "--cache", "-X", "--method"].includes(args[position - 1] ?? "");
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

function checkArguments(program: string, argv: string[]): AutoApprovalDecision | undefined {
  const args = argv.slice(1);
  if (program === "find" && args.some((arg) => FIND_WRITE_OR_EXEC.includes(arg))) {
    return ask("writes-or-runs", "This find option deletes files, writes a report, or runs another program.");
  }
  if ((program === "find" || program === "du" || program === "file" || program === "stat" || program === "ls")
    && args.some((arg) => arg === "-follow" || arg === "--dereference" || arg === "--dereference-args"
      || /^-[A-Za-z]*[LH]/.test(arg))) {
    return ask("follow-symlink", "This option follows a symlink out of the workspace.");
  }
  if ((program === "grep" || program === "rg") && args.some((arg) => arg === "--pre" || arg.startsWith("--pre="))) {
    return ask("writes-or-runs", "This grep option runs another program.");
  }
  if (program === "sed") {
    let inPlace = false;
    let scriptFile = false;
    let unknownLong = false;
    for (const arg of args) {
      if (arg.startsWith("--") && arg !== "--") {
        const name = arg.includes("=") ? arg.slice(0, arg.indexOf("=")) : arg;
        const resolved = resolveLongOption(name, SED_LONG_OPTIONS);
        // An ambiguous or unknown long option is not assumed safe.
        if (!resolved) {
          unknownLong = true;
          break;
        }
        if (resolved === "--in-place") inPlace = true;
        if (resolved === "--file") scriptFile = true;
        continue;
      }
      if (/^-[A-Za-z]*i/.test(arg)) inPlace = true;
      if (/^-[A-Za-z]*f/.test(arg)) scriptFile = true;
    }
    const quiet = args.includes("-n") || args.includes("--quiet") || args.includes("--silent");
    // The script itself must be a print range; a `1p` token that is only an
    // input file name does not make `e …` or `w …` read-only.
    if (unknownLong || inPlace || scriptFile || !quiet || !sedScriptIsPrint(args)) {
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

/**
 * True only when the sed script operand is exactly a print range (`1p`,
 * `1,10p`). `-e`/`--expression` values and the first non-flag operand are
 * scripts; later non-flag operands are input files.
 */
function sedScriptIsPrint(args: string[]): boolean {
  let script: string | undefined;
  let scripts = 0;
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]!;
    if (arg.startsWith("--") && arg !== "--") {
      const equal = arg.indexOf("=");
      const name = equal < 0 ? arg : arg.slice(0, equal);
      const inline = equal < 0 ? undefined : arg.slice(equal + 1);
      const resolved = resolveLongOption(name, ["--expression", "--file"]);
      if (resolved === "--file") return false;
      if (resolved === "--expression") {
        scripts += 1;
        script = inline ?? args[index + 1];
        if (inline === undefined) index += 1;
      }
      continue;
    }
    if (arg === "-e") {
      scripts += 1;
      script = args[index + 1];
      index += 1;
      continue;
    }
    if (arg.startsWith("-e") && arg.length > 2) {
      scripts += 1;
      script = arg.slice(2);
      continue;
    }
    if (arg.startsWith("-")) continue;
    if (scripts === 0) {
      scripts = 1;
      script = arg;
    }
  }
  return scripts === 1 && script !== undefined && /^\d+(,\d+)?p$/.test(script);
}
const PATH_PROGRAMS = new Set(["cat", "date", "df", "du", "file", "find", "grep", "head", "ls", "rg", "sed", "stat", "tail", "wc"]);

/** Programs whose operands are targets of a write, not just inputs to read. */
const WRITE_PATH_PROGRAMS = new Set([
  "chmod", "chown", "cp", "install", "ln", "mkdir", "mv", "patch", "rm", "rmdir", "rsync", "scp",
  "tee", "touch", "truncate",
]);

/** `--flag=value` options whose value is a file of patterns or ignore rules. */
const PATH_VALUE_FLAGS = ["--exclude-from", "--file", "--ignore-file"];

/** `--flag` options whose value is a name pattern, not a path. */
const PATTERN_FILTER_FLAGS = ["--exclude", "--exclude-dir", "--glob", "--iglob", "--include"];

/** `--flag` options that carry the search pattern itself. */
const REGEXP_FLAGS = ["--regexp", "--expression"];

/** `--flag` options that take a value, across the grep/rg families. */
const GREP_LONG_OPTIONS = [...PATH_VALUE_FLAGS, ...REGEXP_FLAGS, ...PATTERN_FILTER_FLAGS];
const SED_LONG_OPTIONS = [
  "--debug", "--expression", "--file", "--help", "--in-place", "--posix", "--quiet",
  "--regexp-extended", "--sanitize", "--separate", "--silent", "--unbuffered", "--version", "--zero-terminated",
];

/**
 * Resolve a long option by unambiguous prefix, as GNU tools do. `name` includes
 * the leading `--`. Ambiguous or unknown names return `undefined`; callers
 * decide whether that is safe or must ask.
 */
function resolveLongOption(name: string, options: readonly string[]): string | undefined {
  // An exact spelling wins before any prefix: `--exclude` is a prefix of
  // `--exclude-from`, but GNU tools treat the exact name as itself.
  if (options.includes(name)) return name;
  const matches = options.filter((option) => option.startsWith(name));
  return matches.length === 1 ? matches[0] : undefined;
}

interface ShortOption {
  flag: string;
  value?: string;
}

/** grep/rg short options that consume the rest of the cluster or the next token. */
const GREP_VALUE_FLAGS = new Set(["A", "B", "C", "d", "D", "e", "f", "m"]);

/**
 * Split a short-option cluster. A value-taking flag consumes the rest of the
 * cluster; when it is last, its value is the next token. Letters after the
 * value are part of the value, not flags.
 */
function shortOptions(arg: string, valueFlags: ReadonlySet<string>): ShortOption[] {
  const parts: ShortOption[] = [];
  for (let index = 1; index < arg.length; index += 1) {
    const flag = arg[index]!;
    if (valueFlags.has(flag)) {
      const rest = arg.slice(index + 1);
      parts.push({ flag, ...(rest ? { value: rest } : {}) });
      break;
    }
    parts.push({ flag });
  }
  return parts;
}

/** `find` predicates whose value is a pattern or a bound, not a path. */
const FIND_NON_PATH_PREDICATES = new Set([
  "-ilname", "-iname", "-ipath", "-iregex", "-lname", "-maxdepth", "-mindepth", "-name", "-path", "-regex", "-type",
]);

/**
 * Check the operands of a writer or an option that turns a reader into one.
 * This is the same target question `checkPaths` asks for a read-only command,
 * kept separate because these programs return `writes-or-runs` before the
 * normal read-only path pass would run.
 */
function checkTargetPaths(program: string, argv: string[], input: AutoApprovalInput): AutoApprovalDecision | undefined {
  for (const candidate of pathArguments(program, argv)) {
    if (/[*?[]/.test(candidate)) {
      return ask("glob-path", "The shell would expand this path after the policy looked at it.");
    }
    const decision = checkPath(candidate, input);
    if (decision) return decision;
  }
  return undefined;
}

function checkPaths(program: string, argv: string[], input: AutoApprovalInput): AutoApprovalDecision | undefined {
  const recursive = checkRecursiveReader(program, argv);
  if (recursive) return recursive;
  const candidates = PATH_PROGRAMS.has(program) ? pathArguments(program, argv) : [];
  // rg reads files under a directory, including non-hidden credential names.
  // A named file can be checked; a directory (or no operand, which searches
  // the cwd) cannot.
  if (program === "rg") {
    const isDirectory = (candidate: string): boolean | undefined => {
      try {
        return input.isDirectory?.(candidate);
      } catch {
        // A missing or unreadable operand cannot be proven to be a file.
        return undefined;
      }
    };
    if (candidates.length === 0 || candidates.some((candidate) => isDirectory(candidate) !== false)) {
      return ask("directory-search", "Searching a directory can read credential-shaped files.");
    }
  }
  for (const candidate of candidates) {
    // The shell expands a glob after this function has looked at the text, so
    // a glob cannot be proven to name only workspace files.
    if (/[*?[]/.test(candidate)) {
      return ask("glob-path", "The shell would expand this path after the policy looked at it.");
    }
    const decision = checkPath(candidate, input);
    if (decision) return decision;
  }
  return undefined;
}

/**
 * Recursive readers reach dotfiles the credential-shape rule never sees as an
 * argument. `grep -r` reads them at any depth; `rg` skips them unless asked.
 */
function checkRecursiveReader(program: string, argv: string[]): AutoApprovalDecision | undefined {
  const args = argv.slice(1);
  if (program === "grep" && grepRecursive(args)) {
    return ask("recursive-hidden", "A recursive grep reads hidden files, including credentials, under every directory it walks.");
  }
  if (program === "rg") {
    const followsOrIgnores = args.some((arg) =>
      arg === "--hidden" || arg === "--unrestricted" || /^-[A-Za-z]*u/.test(arg)
      // -L/--follow follows symlinks out of the workspace; a clustered -nL/-Ln
      // is the same flag. The --no-ignore family re-enables hidden entries.
      || arg === "--follow" || /^-[A-Za-z]*L/.test(arg)
      || arg === "--no-ignore" || arg === "--no-ignore-vcs" || arg === "--no-ignore-dot"
      || arg === "--no-ignore-parent" || arg === "--no-ignore-global" || arg === "--no-ignore-exclude"
      || arg.startsWith("--no-ignore="));
    if (followsOrIgnores) {
      return ask("recursive-hidden", "This ripgrep option follows symlinks or reads hidden/ignored files, including credentials.");
    }
  }
  return undefined;
}

/**
 * GNU grep accepts clustered short options and unambiguous long-option
 * abbreviations. Compare the meaning, not the spelling: split short clusters,
 * let `d`/`D` take the rest of the cluster or the next token as its value, and
 * resolve every long option by prefix against the three that walk directories.
 * A value that starts with `recurse` counts; over-asking is safe.
 */
function grepRecursive(args: string[]): boolean {
  const long = ["--recursive", "--dereference-recursive", "--directories"];
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]!;
    if (arg.startsWith("--")) {
      const equal = arg.indexOf("=");
      const name = equal < 0 ? arg : arg.slice(0, equal);
      const inline = equal < 0 ? undefined : arg.slice(equal + 1);
      const matched = resolveLongOption(name, long);
      if (!matched) continue;
      if (matched === "--directories") {
        const value = inline ?? args[index + 1];
        if (value !== undefined && "recurse".startsWith(value)) return true;
      } else {
        return true;
      }
      continue;
    }
    if (!arg.startsWith("-") || arg.length < 2) continue;
    for (const part of shortOptions(arg, GREP_VALUE_FLAGS)) {
      if (part.flag === "r" || part.flag === "R") return true;
      if (part.flag !== "d" && part.flag !== "D") continue;
      const value = part.value ?? args[index + 1];
      if (value !== undefined && "recurse".startsWith(value)) return true;
      // d/D consumes the rest of the cluster (or the next token) as its value.
      break;
    }
  }
  return false;
}

function pathArguments(program: string, argv: string[]): string[] {
  const paths: string[] = [];
  let skipNext = false;
  // grep, rg and sed take one non-flag operand that is a pattern or a script,
  // not a path; it must not be resolved against the workspace.
  let patternPending = program === "grep" || program === "rg" || program === "sed";
  for (const arg of argv.slice(1)) {
    if (!arg || arg === "-") continue;
    if (skipNext) {
      skipNext = false;
      continue;
    }
    if (arg.startsWith("--") && arg !== "--") {
      const equal = arg.indexOf("=");
      const name = equal < 0 ? arg : arg.slice(0, equal);
      const inline = equal < 0 ? undefined : arg.slice(equal + 1);
      const resolved = resolveLongOption(name, GREP_LONG_OPTIONS);
      if (resolved && PATH_VALUE_FLAGS.includes(resolved)) {
        if (inline !== undefined) paths.push(inline);
        else patternPending = false; // the next token is the file
        continue;
      }
      if (resolved && REGEXP_FLAGS.includes(resolved)) {
        if (inline === undefined) skipNext = true;
        patternPending = false;
        continue;
      }
      if (resolved && PATTERN_FILTER_FLAGS.includes(resolved)) {
        if (inline === undefined) skipNext = true;
        continue;
      }
      if (inline !== undefined
        && (isAbsoluteOnAnyPlatform(inline) || inline.startsWith("~") || /[*?[]/.test(inline))) {
        paths.push(inline);
      }
      continue;
    }
    if (arg.startsWith("-")) {
      if (program === "find" && FIND_NON_PATH_PREDICATES.has(arg)) {
        skipNext = true;
        continue;
      }
      if (program === "grep" || program === "rg") {
        const parts = shortOptions(arg, GREP_VALUE_FLAGS);
        const patternOption = parts.find((part) => part.flag === "e");
        if (patternOption) {
          // `-eTOKEN` carries the pattern; a bare -e takes the next token.
          if (patternOption.value === undefined) skipNext = true;
          patternPending = false;
          continue;
        }
        const fileOption = parts.find((part) => part.flag === "f");
        if (fileOption) {
          if (fileOption.value !== undefined) paths.push(fileOption.value);
          else patternPending = false; // the next token is the file
          continue;
        }
      }
      if (program === "sed" && arg === "-e") {
        skipNext = true;
        patternPending = false;
        continue;
      }
      if (program === "sed" && arg === "-f") {
        // The next token is a sed script, so it is a path operand and must
        // not be swallowed as a pattern.
        patternPending = false;
        continue;
      }
      if (program === "date" && arg.startsWith("-f") && arg.length > 2) {
        paths.push(arg.slice(2));
        continue;
      }
      continue;
    }
    if (patternPending) {
      patternPending = false;
      continue;
    }
    paths.push(arg);
  }
  return paths;
}

function isAbsoluteOnAnyPlatform(value: string): boolean {
  return value.startsWith("/") || /^[A-Za-z]:[\\/]/.test(value) || value.startsWith("\\\\");
}

/**
 * Names that hold credentials even when the path is inside the workspace.
 * Matching by shape covers `.env.local` and `id_rsa`; the documented examples
 * (`.env.example`, `id_rsa.pub`) stay readable.
 */
function sensitiveBasename(name: string): boolean {
  const lower = name.toLowerCase();
  if (/\.(example|sample|template)$/.test(lower)) return false;
  if (lower.endsWith(".pub")) return false;
  return lower === ".env" || lower.startsWith(".env.")
    || lower === ".netrc" || lower === ".npmrc" || lower === ".pypirc" || lower === ".git-credentials"
    || lower.startsWith("id_")
    || /\.(pem|p12|pfx|key|jks|keystore)$/.test(lower)
    || lower === "credentials" || /^credentials?\.(json|ya?ml|txt|ini|conf|cfg|toml)$/.test(lower);
}

function sensitiveDecision(name: string): AutoApprovalDecision | undefined {
  return sensitiveBasename(name)
    ? ask("sensitive-path", "The command reads a file that can carry credentials.")
    : undefined;
}

function checkPath(candidate: string, input: AutoApprovalInput): AutoApprovalDecision | undefined {
  if (!input.workspaceRoot) return ask("workspace-not-recorded", "The session workspace was not recorded with this request.");
  // Without a resolver the policy sees only the lexical path, so a symlink
  // inside the workspace could point anywhere. The caller must supply one.
  if (!input.resolveRealPath) {
    return ask("path-unverified", "The path could not be resolved through symlinks, so it cannot be proven inside the workspace.");
  }
  const api = input.platform === "win32" ? win32 : posix;
  const root = api.resolve(input.workspaceRoot);
  if (root === api.parse(root).root) {
    return ask("path-outside-workspace", "The workspace root is a filesystem root, so no path can be proven inside it.");
  }
  const base = api.resolve(input.cwd ?? input.workspaceRoot);
  let target = candidate;
  if (target.startsWith("~")) {
    if (target === "~" || target.startsWith("~/") || target.startsWith("~\\")) {
      if (!input.homeDir) {
        return ask("path-outside-workspace", "The command refers to the home directory, which is outside the session workspace.");
      }
      target = input.homeDir + target.slice(1);
    } else {
      // `~user` and `~-` name someone else's home; the policy cannot resolve
      // them, and treating them as relative names would place them inside.
      return ask("path-outside-workspace", "The command names another user's home directory, which cannot be proven inside the session workspace.");
    }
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
    return sensitiveDecision(api.basename(resolvedTarget));
  }

  // Windows is case-insensitive by definition; macOS usually is, but APFS can
  // be case-sensitive. A case-only match on macOS therefore cannot be called
  // inside: it is a different directory on one configuration.
  if (input.platform === "win32") {
    return inside(resolvedTarget, resolvedRoot, api.sep, true)
      ? sensitiveDecision(api.basename(resolvedTarget))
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
 * bare backslashes and unquoted expansions. The managed shell is POSIX-style
 * bash on every platform; inside double quotes a Windows backslash is kept
 * unless it introduces `$`, a backtick, `"` or another backslash. A rejected
 * line becomes `ask`.
 */
export function tokenizeShell(command: string, platform: AutoApprovalPlatform = "linux"): string[] | undefined {
  return splitShell(command, platform);
}

function splitShell(command: string, platform: AutoApprovalPlatform, stages?: string[][]): string[] | undefined {
  const argv: string[] = [];
  let current = "";
  let started = false;
  let quote: "'" | '"' | undefined;
  for (let index = 0; index < command.length; index += 1) {
    const character = command[index]!;
    if ((character === "\n" || character === "\r") && !(stages && quote)) return undefined;
    if (quote === "'") {
      if (character === "'") quote = undefined;
      else current += character;
      continue;
    }
    if (quote === '"') {
      if (character === '"') quote = undefined;
      else if (character === "$" || character === "`") return undefined;
      else if (character === "\\") {
        // The managed Windows shell is MSYS2 bash even on win32: inside double
        // quotes a backslash is literal except before $, `, " or \\. Those
        // four keep the POSIX rejection; every other quoted backslash is a
        // path separator bash passes through as written.
        const next = command[index + 1];
        if (platform !== "win32" || next === "$" || next === "`" || next === '"' || next === "\\") return undefined;
        current += character;
      } else current += character;
      continue;
    }
    if (character === "'" || character === '"') {
      quote = character;
      started = true;
      continue;
    }
    if (stages && character === "|") {
      if (started) argv.push(current);
      if (!argv.length) return undefined;
      stages.push(argv.splice(0));
      current = "";
      started = false;
      continue;
    }
    // A bare backslash is an escape in the managed POSIX-style bash on every
    // platform, including Windows. Quoted literal backslashes are handled
    // above; anything else would analyze a different argument than the shell
    // builds.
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
