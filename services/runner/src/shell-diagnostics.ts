// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0 (the "License");

import type { SandboxKind, SandboxNetworkMode, ShellExecutionDiagnostic } from "@sciencediscovery/schema";
import { existsSync } from "node:fs";
import { isAbsolute, resolve, win32 } from "node:path";

/**
 * What the diagnostic knows about the command that failed. Optional so callers
 * without the command line (older executions, unit tests) still get the
 * command-not-found and Operation-not-permitted conclusions; the curl write
 * diagnosis needs it to see whether a file target was actually outside the
 * writable roots (review F3).
 */
export interface ShellFailureContext {
  command?: string;
  cwd?: string;
  platform?: NodeJS.Platform;
  writableRoots?: string[];
  /**
   * True when the command's python executable resolves on the Runner's PATH to
   * the Microsoft Store App Execution Alias. Only the Runner sees PATH, so it
   * supplies this evidence for the exit-49 alias shape.
   */
  pythonAliasOnPath?: boolean;
  /**
   * Effective network policy of this execution (`"host"` for unrestricted
   * direct execution). Only `"none"` adds the policy diagnostic to a resolver
   * or unreachable failure: the sandbox cut egress below the gateway, so the
   * wording looks like a DNS outage when it is the policy the user chose
   * (#1593). Optional so callers without a policy snapshot keep their
   * historical behavior.
   */
  networkPolicy?: SandboxNetworkMode | "host";
}

/**
 * The Xcode command line tool shims (`/usr/bin/python3`, `git`, `make`,
 * `xcrun`) keep a developer-directory selection cache under the per-user system
 * temp directory, which they locate with `confstr(_CS_DARWIN_USER_TEMP_DIR)`
 * rather than `TMPDIR`. A Seatbelt sandbox does not allow writes there, so every
 * shim invocation prints the same warnings.
 *
 * They are warnings, not failures: the cache only shortens developer directory
 * resolution, and the command still runs to completion with its normal exit
 * code (#1799). Left in stderr they read like the reason a command failed,
 * which is what made the agent rewrite one command ten times. They are removed
 * from the stderr the model sees, and summarized once in the diagnostic.
 */
const SHIM_CACHE_WARNING =
  /^[^\r\n]*couldn't (?:create|replace|open) cache file '[^']*\/xcrun_db[^']*'[^\r\n]*Operation not permitted[^\r\n]*$/gmu;

/** The same shape, matched against one already-complete line. */
const SHIM_WARNING_LINE =
  /^[^\r\n]*couldn't (?:create|replace|open) cache file '[^']*\/xcrun_db[^']*'[^\r\n]*Operation not permitted[^\r\n]*$/u;

/** Drop the shim cache warnings; every other stderr line is left untouched. */
export function stripShimCacheWarnings(stderr: string): string {
  const withoutWarnings = stderr.replace(SHIM_CACHE_WARNING, "");
  if (withoutWarnings === stderr) return stderr;
  // Removing whole lines leaves their newlines behind. Collapse the blank runs
  // that produces, trim what the removals left at either end, and treat a
  // stderr that was nothing but warnings as empty.
  const collapsed = withoutWarnings.replace(/\n{2,}/gu, "\n").replace(/^\n+|\n+$/gu, "");
  return collapsed.length === 0 ? "" : `${collapsed}\n`;
}

/** A line longer than this is passed through instead of being held back: no
 *  warning is this long, and an endless line must not grow without bound. */
const MAX_PARTIAL_LINE = 8_192;

/**
 * The same filter for a *streamed* stderr, which arrives in arbitrary byte
 * splits: a warning can straddle two chunks, so a per-chunk regex would miss it
 * and leave a fragment in `execution_logs`. Each line is decided only once it is
 * complete, and the trailing partial line is held back until `flush()`.
 *
 * Unlike `stripShimCacheWarnings` this never trims or collapses, because the
 * pieces are reassembled into one stream and whitespace between them is real.
 */
export function createShimWarningStreamFilter(): {
  write(stream: "stdout" | "stderr", text: string): string;
  flush(): string;
} {
  let pending = "";
  return {
    write(stream, text) {
      if (stream !== "stderr") return text;
      pending += text;
      const lastNewline = pending.lastIndexOf("\n");
      if (lastNewline < 0) {
        if (pending.length < MAX_PARTIAL_LINE) return "";
        const oversized = pending;
        pending = "";
        return SHIM_WARNING_LINE.test(oversized) ? "" : oversized;
      }
      const ready = pending.slice(0, lastNewline + 1);
      pending = pending.slice(lastNewline + 1);
      return ready.split("\n").filter((line) => !SHIM_WARNING_LINE.test(line)).join("\n");
    },
    flush() {
      const rest = pending;
      pending = "";
      return rest.length === 0 || SHIM_WARNING_LINE.test(rest) ? "" : rest;
    },
  };
}

/**
 * The path stderr says the sandbox refused.
 *
 * Bash prefixes its own name and position — `/bin/bash: line 3: /outside/x:
 * Operation not permitted` — so the *last* absolute path on the line is the
 * operand that was denied, not the interpreter that reported it. The shims use
 * a quoted form instead, which is unambiguous and checked first.
 */
function deniedPath(stderr: string): string | undefined {
  // The quoted form is checked first because it is unambiguous about there
  // being one path operand. It still has to pick the right one of *two*:
  // `mv: cannot move '<src>' to '<dst>': Operation not permitted` quotes the
  // readable source first, and naming the source would send the model to
  // rewrite a path that was never the problem — the retry loop this diagnostic
  // exists to stop. The shim's own two lines each carry one quoted path, and
  // both name the same cache prefix, so taking the last quoted path on the
  // *line* keeps that case intact.
  // BSD mv reports rename failures as `mv: rename <src> to <dst>: Operation not
  // permitted`; the destination is the write target even when the source is
  // quoted or absolute, so parse it before the generic quoted-path rule.
  for (const candidate of stderr.split(/\r?\n/u)) {
    const destination = bsdMoveRenameDestination(candidate);
    if (destination !== undefined) return destination;
  }
  const quotedLine = stderr.split(/\r?\n/u).find((candidate) => /'[^']+'[^\r\n]*Operation not permitted/u.test(candidate));
  const quoted = quotedLine === undefined ? undefined : [...quotedLine.matchAll(/'([^']+)'/gu)].at(-1)?.[1];
  if (quoted?.startsWith("/")) return quoted;
  for (const line of stderr.split(/\r?\n/u)) {
    if (!/Operation not permitted/u.test(line)) continue;
    // A bare path is only credible as an absolute one; matching any token with a
    // slash would turn prose like "couldn't create" into a path.
    const paths = line.match(/(?:^|[\s:"'])(\/[^\s:"']+)/gu);
    const last = paths?.at(-1)?.replace(/^[\s:"']/u, "").replace(/[.,:;]+$/u, "");
    if (last !== undefined && last.startsWith("/")) return last;
  }
  return undefined;
}

/** Strip matching shell quotes from a path token printed by a tool. */
function stripShellQuotes(token: string): string {
  const trimmed = token.trim();
  if ((trimmed.startsWith("'") && trimmed.endsWith("'")) || (trimmed.startsWith('"') && trimmed.endsWith('"'))) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

/** The source and destination of BSD `mv: rename <src> to <dst>: Operation not permitted`. */
function bsdMoveRenamePaths(line: string): { source: string; destination: string } | undefined {
  const match = /^\s*(?:[^\s:]*[\\/])?mv:\s+rename\s+(.+?)\s+to\s+(.+?):\s*Operation not permitted\s*$/u.exec(line);
  if (match === null) return undefined;
  return { source: stripShellQuotes(match[1]!), destination: stripShellQuotes(match[2]!) };
}

/** The absolute destination path of a BSD move rename line. */
function bsdMoveRenameDestination(line: string): string | undefined {
  const destination = bsdMoveRenamePaths(line)?.destination;
  return destination?.startsWith("/") ? destination : undefined;
}

/**
 * Exit 127 alone is ambiguous: scripts may return it intentionally. Only add
 * guidance when Bash also names a simple command in its standard failure.
 *
 * The instruction names substitutes that are actually on the sandbox PATH
 * instead of pointing at `check_runner shell.utilities`: a sandboxed Runner
 * reports no `shell` field at all (`readiness.ts`), so that pointer sent the
 * model to a report that does not exist on the one platform where `/sbin`
 * tools like `md5` are the usual miss (#2072).
 *
 * The `/sbin` clause is Seatbelt-only. The direct shell keeps
 * `PATH=/usr/bin:/bin` even on macOS (`executeDirectShell`) and a Bubblewrap
 * sandbox has no `/sbin` at all, so for those executions the clause would
 * describe a resolution the command that just failed did not have.
 *
 * A direct execution has no sandbox `PATH`, so it is not told which tools are
 * on one. It does not get the `check_runner shell.utilities` pointer back
 * either: the direct shell also runs on sandboxed Runners, whose report has no
 * `shell` field.
 */
function commandNotFound(
  exitCode: number,
  stderr: string,
  sandbox: SandboxKind | undefined,
): ShellExecutionDiagnostic | undefined {
  // W19 follow-up: bash reports a missing command with exit 127, cmd.exe
  // with 9009 and the wording "'name' is not recognized". Accept both shapes.
  if (exitCode !== 127 && exitCode !== 9009) return undefined;
  const command = /(?:^|\n)(?:[^\r\n]*?: )?(?:line \d+: )?([A-Za-z0-9._+-]+): command not found(?:\r?\n|$)/u
    .exec(stderr)?.[1];
  const cmdCommand = /(?:^|\n)'([A-Za-z0-9._+-]+)' is not recognized as an internal or external command(?:\r?\n|$)/u
    .exec(stderr)?.[1];
  const found = command ?? cmdCommand;
  if (!found) return undefined;
  // AppContainer runs on Windows with host paths too, so it gets the same
  // wording as direct execution: there is no `/workspace` mount to point at.
  const available = sandbox === "none" || sandbox === "appcontainer"
    ? "Use an available command or a Python equivalent instead of retrying the same command unchanged"
    : `Use an available command instead of retrying unchanged: python3 and cksum are on the sandbox PATH${sandbox === "seatbelt" ? ", and on macOS /sbin tools such as md5 resolve by name" : ""}`;
  // W19: the AppContainer Shell is the python wrapper with cmd.exe
  // semantics — Windows-native tools (echo/type/findstr/where/sort/dir)
  // replace the POSIX ones, and scriptPath is refused there. Bash guidance
  // applies to the other sandboxes only. The list mirrors
  // APP_CONTAINER_SHELL_UTILITIES (readiness.ts) exactly: a diagnostic that
  // names fewer tools than the probe guarantees steers the model away from
  // working commands (echo and dir were missing until W24's review; dir
  // joined the probed set then, this wording catches up).
  const guaranteed = sandbox === "appcontainer"
    ? "The Windows AppContainer Shell runs cmd.exe semantics: echo, type, findstr, where, sort, dir and more replace cat/grep/ls, and scriptPath is unavailable — use command with an explicit interpreter; check_runner reports the actual utilities"
    : "On Windows managed Bash only cat, grep, head, sed, tail and wc are guaranteed; check_runner reports the rest.";
  return {
    code: "COMMAND_NOT_FOUND",
    command: found,
    instruction: `${available}. ${guaranteed}`,
  };
}

/**
 * Wording that positively identifies a write failure. A bare EPERM is not a
 * write denial: `ls /Applications` and `cat` fail the same way on a host path
 * outside the Seatbelt read scope, and pointing those at `./Applications` sent
 * the model into a retry loop (#2944).
 */
const WRITE_FAILURE_WORDING = /\b(?:cannot|can't|failed to|couldn't|could not)\s+(?:create|move|rename|remove|unlink|delete|write|replace|overwrite|append|truncate|mkdir|touch|link|copy)\b|\b(?:write|failure) (?:error|failed|failure|writing|creating|moving|removing|replacing)\b|\bopen[^\r\n]* for (?:writing|append)/iu;

/** Utilities whose own failure with Operation not permitted can only be a write. */
const WRITE_ONLY_UTILITY_LINE = /^(?:[^\s:]*[\\/])?(?:mkdir|rmdir|rm|touch|tee|chmod|chown|chgrp|ln|truncate|install)\b[^\r\n]*Operation not permitted/u;

/**
 * Bash reports a failed redirection as its own error, naming the target path
 * directly: `bash: /path: Operation not permitted` or
 * `/bin/bash: line 3: /path: Operation not permitted`. Other programs prefix
 * their own name (`ls: /path: Operation not permitted`), so requiring an
 * absolute path (or quoted path) after the shell's prefix keeps read tools out.
 * Bash emits the same shape when it cannot read or execute a script/binary, so
 * this prefix alone is only accepted when the caller supplied no command line;
 * with `context.command`, `commandWritesToPath` must confirm a redirection.
 */
const SHELL_REDIRECT_FAILURE = /^(?:[^\s:]*[\\/])?(?:ba|da|z|k)?sh(?:\.exe)?: (?:line \d+: )?(?:\/|')/u;

/** BSD `cp`/`mv` print a bare destination path: `cp: /dst: Operation not permitted`. */
const BSD_COPY_MOVE_DESTINATION = /^\s*(?:[^\s:]*[\\/])?(cp|mv):\s+(?:'[^']+'|"[^"]+"|\/\S+):\s*Operation not permitted\s*$/u;

/**
 * Find the target words of shell output redirections in a command line,
 * including attached forms (`printf x>/path`, `printf x 2>/path`). An fd
 * duplication (`2>&1`, `>&-`) has no file target, so the `&` cannot start one.
 */
function redirectTargets(command: string): string[] {
  const targets: string[] = [];
  const pattern = /(?:\d+)?(?:>>?|>\||<>)\s*(?:'([^']*)'|"([^"]*)"|([^\s;&|()<>'"]+))/gu;
  for (const match of command.matchAll(pattern)) {
    const target = match[1] ?? match[2] ?? match[3];
    if (target !== undefined && target.length > 0) targets.push(target);
  }
  return targets;
}

function hasUnresolvedRedirect(command: string): boolean {
  return redirectTargets(command).some((target) => /[$`~]/u.test(target));
}

/** Remove redirection operators and targets before inspecting command operands. */
function stripRedirects(command: string): string {
  return command.replace(/(?:\d+)?(?:>>?|>\||<>)\s*(?:'[^']*'|"[^"]*"|[^\s;&|()<>'"]+)/gu, " ");
}

function wordMatchesDeniedPath(word: string, denied: string, cwd: string | undefined): boolean {
  if (word.length === 0 || word.startsWith("-") || /[$`]/u.test(word)) return false;
  if (word.startsWith("~")) {
    const slash = word.indexOf("/");
    if (slash < 0) return false;
    const suffix = word.slice(slash);
    return denied === suffix || denied.endsWith(suffix);
  }
  if (isAbsolute(word)) return resolve(word) === denied;
  if (cwd !== undefined) return resolve(cwd, word) === denied;
  return denied.endsWith(`/${word}`);
}

/**
 * Whether a non-redirect command/script operand names the denied path. Bash
 * reports the script/binary operand in the same `bash: <path>: Operation not
 * permitted` shape as a failed redirection, so an unresolved output redirection
 * elsewhere in the command must not override that read/exec operand.
 */
function commandOperandMatchesPath(command: string, path: string, cwd: string | undefined): boolean {
  const denied = resolve(path);
  return shellWords(stripRedirects(command)).some((word) => wordMatchesDeniedPath(word, denied, cwd));
}

function commandWritesToPath(command: string, path: string, cwd: string | undefined): boolean {
  for (const target of redirectTargets(command)) {
    if (/[$`~]/u.test(target)) continue;
    if (target === path) return true;
    if (!isAbsolute(target)) {
      if (cwd !== undefined && resolve(cwd, target) === resolve(path)) return true;
    } else if (resolve(target) === resolve(path)) {
      return true;
    }
  }
  return false;
}

function resolvedOperand(word: string, cwd: string | undefined): string | undefined {
  if (word.length === 0 || /[$`~]/u.test(word)) return undefined;
  if (isAbsolute(word)) return resolve(word);
  return cwd === undefined ? undefined : resolve(cwd, word);
}

interface CopyOrMoveInvocation {
  utility: "cp" | "mv";
  destination: string;
  sources: string[];
}

/** Parse resolved source/destination operands of each `cp`/`mv` invocation. */
function copyOrMoveInvocations(
  command: string,
  cwd: string | undefined,
  utility?: string,
): CopyOrMoveInvocation[] {
  const invocations: CopyOrMoveInvocation[] = [];
  for (const segment of commandSegments(shellWords(command))) {
    const first = segment[0];
    if (first === undefined) continue;
    const name = first.split("/").pop() ?? first;
    if (name !== "cp" && name !== "mv") continue;
    if (utility !== undefined && name !== utility) continue;
    const operands: string[] = [];
    let targetDirectory: string | undefined;
    let optionsEnded = false;
    for (let index = 1; index < segment.length; index += 1) {
      const word = segment[index]!;
      if (!optionsEnded && word === "--") {
        optionsEnded = true;
        continue;
      }
      if (!optionsEnded && word.startsWith("-") && word !== "-") {
        if (word === "-t" || word === "--target-directory") {
          targetDirectory = segment[index + 1];
          index += 1;
        } else if (word.startsWith("--target-directory=")) {
          targetDirectory = word.slice("--target-directory=".length);
        }
        continue;
      }
      operands.push(word);
    }
    const destinationWord = targetDirectory ?? (operands.length >= 2 ? operands.at(-1) : undefined);
    if (destinationWord === undefined) continue;
    const destination = resolvedOperand(destinationWord, cwd);
    if (destination === undefined) continue;
    const sources = targetDirectory === undefined ? operands.slice(0, -1) : operands;
    invocations.push({
      utility: name,
      destination,
      sources: sources
        .map((source) => resolvedOperand(source, cwd))
        .filter((source): source is string => source !== undefined),
    });
  }
  return invocations;
}

/**
 * Whether a `cp`/`mv` invocation writes to the denied path: the destination is
 * the last operand (or `-t`/`--target-directory`), and a directory target also
 * covers the copied file inside it. A denied source stays a read failure.
 */
function commandCopyOrMoveWritesToPath(
  command: string,
  path: string,
  cwd: string | undefined,
  utility?: string,
): boolean {
  const denied = resolve(path);
  for (const invocation of copyOrMoveInvocations(command, cwd, utility)) {
    if (invocation.sources.includes(denied)) continue;
    if (denied === invocation.destination || denied.startsWith(`${invocation.destination}/`)) return true;
  }
  return false;
}

/** The source operand of the `cp`/`mv` invocation that targets this path. */
function commandCopyOrMoveSourceForPath(
  command: string,
  path: string,
  cwd: string | undefined,
  utility?: string,
): string | undefined {
  const denied = resolve(path);
  for (const invocation of copyOrMoveInvocations(command, cwd, utility)) {
    if (!(denied === invocation.destination || denied.startsWith(`${invocation.destination}/`))) continue;
    if (invocation.sources.length === 1) return invocation.sources[0];
    if (invocation.sources.length > 1) {
      const basename = denied.split("/").pop() ?? "";
      const matching = invocation.sources.find((source) => (source.split("/").pop() ?? "") === basename);
      if (matching !== undefined) return matching;
    }
  }
  return undefined;
}

function isInsideContextWritableRoot(target: string, context?: ShellFailureContext): boolean {
  if (context?.writableRoots === undefined || context.cwd === undefined) return false;
  return isInsideWritableRoot(target, context.cwd, context.writableRoots) === true;
}

function hasWriteIntent(stderr: string, path: string, context?: ShellFailureContext): boolean {
  const hasCommand = context?.command !== undefined;
  for (const line of stderr.split(/\r?\n/u)) {
    if (!/Operation not permitted/u.test(line)) continue;
    if (WRITE_FAILURE_WORDING.test(line)) return true;
    if (WRITE_ONLY_UTILITY_LINE.test(line)) return true;
    const bsdRename = bsdMoveRenamePaths(line);
    if (bsdRename !== undefined) {
      // A rename into the writable workspace can fail on its read-only source;
      // only a destination outside the writable roots is write evidence.
      if (!isInsideContextWritableRoot(bsdRename.destination, context)) return true;
    }
    const bsdCopyMove = BSD_COPY_MOVE_DESTINATION.exec(line);
    if (bsdCopyMove !== null) {
      if (isInsideContextWritableRoot(path, context)) continue;
      if (!hasCommand || commandCopyOrMoveWritesToPath(context!.command!, path, context!.cwd, bsdCopyMove[1])) return true;
    }
    if (SHELL_REDIRECT_FAILURE.test(line) && line.includes(path)) {
      if (!hasCommand) return true;
      // A redirection whose target could not be resolved ($VAR, ~, backticks)
      // may be the denied path bash just reported; a resolved non-matching
      // target (for example `bash /Applications/probe.sh > /tmp/log`) keeps
      // the read/exec failure neutral. A denied script/binary operand is also
      // read/exec even when the command redirects elsewhere to `$LOG`.
      if (hasUnresolvedRedirect(context!.command!)
        && !commandOperandMatchesPath(context!.command!, path, context!.cwd)) return true;
    }
  }
  // Some failures name only the errno (for example a script's own message), so
  // an explicit redirection to the denied path in the executed command is the
  // remaining positive evidence. Ambiguous shapes fall back to the neutral code.
  return hasCommand && commandWritesToPath(context!.command!, path, context!.cwd);
}

/**
 * A sandbox refused access to a path. The Xcode cache case is separated from
 * the general case because it is expected, harmless, and already stripped from
 * stderr: the model needs to be told not to chase it, not told to move a file.
 * For everything else, only positive write-intent evidence earns
 * SANDBOX_WRITE_DENIED; read-only and ambiguous EPERM get the neutral denial.
 */
function sandboxWriteDenied(
  exitCode: number,
  stderr: string,
  sandbox: SandboxKind | undefined,
  context?: ShellFailureContext,
): ShellExecutionDiagnostic | undefined {
  if (!/Operation not permitted/u.test(stderr)) return undefined;
  const path = deniedPath(stderr);
  if (path && /\/xcrun_db/u.test(path)) {
    // A successful command whose only complaint was the cache write gets no
    // diagnostic: the line that produced it is stripped from the stderr the
    // model receives, so an explanation would reference something it cannot
    // see — and the instruction would invite it to rethink a command that
    // worked. Now that the cache is read-only this line is routine, so this is
    // the common case rather than an edge one.
    if (exitCode === 0) return undefined;
    return {
      code: "SANDBOX_XCRUN_CACHE_DENIED",
      path,
      instruction: "The sandbox stopped the Xcode tool shims from writing their developer-directory cache. That cache is only an optimization, so judge the command by its exit code rather than by this line. For image or scientific work use run_python, which runs the managed environment.",
    };
  }
  // Without a sandbox there is nothing to attribute a denial to: a script that
  // cannot write its own output file has a script problem, not a sandbox one.
  // A successful command that logged a denial is likewise not explained by it.
  if (!path || exitCode === 0 || (sandbox !== "seatbelt" && sandbox !== "bubblewrap")) return undefined;
  let diagnosticPath = path;
  for (const line of stderr.split(/\r?\n/u)) {
    if (!/Operation not permitted/u.test(line)) continue;
    const rename = bsdMoveRenamePaths(line);
    if (rename !== undefined && isInsideContextWritableRoot(rename.destination, context)) {
      // The workspace destination is writable, so the refusal may come from the
      // read-only source; report that source neutrally instead of claiming the
      // workspace path was refused.
      diagnosticPath = resolvedOperand(rename.source, context?.cwd) ?? rename.source;
      break;
    }
    const bsdCopyMove = BSD_COPY_MOVE_DESTINATION.exec(line);
    if (bsdCopyMove !== null && line.includes(path) && isInsideContextWritableRoot(path, context)) {
      const source = context?.command === undefined
        ? undefined
        : commandCopyOrMoveSourceForPath(context.command, path, context.cwd, bsdCopyMove[1]);
      if (source !== undefined) diagnosticPath = source;
      break;
    }
  }
  if (!hasWriteIntent(stderr, diagnosticPath, context)) {
    const instruction = isInsideContextWritableRoot(diagnosticPath, context)
      ? `The sandbox refused access to "${diagnosticPath}" (Operation not permitted), and the failure alone does not confirm a modification to that path. Treat this as a read/access denial: this location is inside the sandbox's writable roots, so the refusal may come from the source or another path rather than this destination. If the command needs to read a host location outside the sandbox, call request_directory_access with the exact absolute path the user named, then pass the returned directory_authorization_id in a new run_shell call; do not retry the same command unchanged.`
      : `The sandbox refused access to "${diagnosticPath}" (Operation not permitted), and the failure alone does not confirm a modification to that path. Treat this as a read/access denial: the path is outside the sandbox's readable scope. If the command needs to read this host location, call request_directory_access with the exact absolute path the user named, then pass the returned directory_authorization_id in a new run_shell call; do not retry the same command unchanged.`;
    return {
      code: "SANDBOX_PATH_DENIED",
      path: diagnosticPath,
      instruction,
    };
  }
  const example = `./${diagnosticPath.split("/").pop() || "output"}`;
  return {
    code: "SANDBOX_WRITE_DENIED",
    path: diagnosticPath,
    instruction: `The sandbox allows writes only inside the workspace and its private temp directory, and "${diagnosticPath}" is outside both. Write the result under the workspace (${sandbox === "seatbelt" ? "the directory the shell already starts in" : "the agent sees it as /workspace"}) instead of a system location, for example ${example} (a relative path resolves inside the workspace), and do not retry the same command unchanged.`,
  };
}

/**
 * Split a command line into simple shell words, honouring single and double
 * quotes and stopping a curl invocation at a pipeline or command separator.
 * This is only used to find curl's output option, so it does not need to be a
 * full shell parser; an unparseable piece simply stays in the word.
 */
function shellWords(command: string): string[] {
  const words: string[] = [];
  let current = "";
  let quote: "'" | '"' | undefined;
  const push = (): void => {
    if (current.length > 0) {
      words.push(current);
      current = "";
    }
  };
  for (let index = 0; index < command.length; index += 1) {
    const char = command[index]!;
    if (quote !== undefined) {
      if (char === quote) quote = undefined;
      else if (char === "\\" && quote === '"' && index + 1 < command.length) current += command[++index];
      else current += char;
      continue;
    }
    if (char === "'" || char === '"') {
      quote = char;
      continue;
    }
    if (char === "\\" && index + 1 < command.length) {
      current += command[++index];
      continue;
    }
    if (char === "\n") {
      push();
      words.push("\n");
      continue;
    }
    if (/[\s;|&]/u.test(char)) {
      push();
      if (char === ";" || char === "|" || char === "&") words.push(char);
      continue;
    }
    current += char;
  }
  push();
  return words;
}

interface CurlOutput {
  /** The destination as written (absolute, relative or unresolved). */
  target?: string;
  /** True when the target mentions a shell expansion we cannot resolve here. */
  unresolved: boolean;
  /** True when curl wrote to stdout / a pipe rather than a file. */
  stdout: boolean;
  /** True when the command contains more than one curl invocation. */
  multipleCurls: boolean;
}

/**
 * Split a word list into simple command segments. `shellWords` emits the
 * separators `;`, `|`, `&` and `\n` as their own words; `&&` and `||` appear as
 * two adjacent separators, and the empty segment between them is dropped.
 */
function commandSegments(words: string[]): string[][] {
  const segments: string[][] = [];
  let segment: string[] = [];
  for (const word of words) {
    if (word === ";" || word === "|" || word === "&" || word === "\n") {
      if (segment.length > 0) segments.push(segment);
      segment = [];
      continue;
    }
    segment.push(word);
  }
  if (segment.length > 0) segments.push(segment);
  return segments;
}

function isCurlInvocation(segment: string[]): boolean {
  const first = segment[0];
  if (first === undefined) return false;
  return (first.split("/").pop() ?? first) === "curl";
}

/**
 * Find where the curl invocation in a command writes its body:
 * `-o`/`--output`, `-O` with `--output-dir`, or stdout when neither is present
 * (a pipe such as `curl ... | head`).
 *
 * Only the failing curl's own segment can tell us the destination, so the
 * command is split into segments first and more than one curl invocation is
 * reported as unknown rather than pinned to the first one (review F6). All
 * arguments of that segment are scanned before the destination is resolved, so
 * `-O --output-dir` works in any option order, including after the URL.
 */
function curlOutput(command: string, cwd: string | undefined): CurlOutput | undefined {
  const invocations = commandSegments(shellWords(command)).filter(isCurlInvocation);
  const invocation = invocations[0];
  if (invocation === undefined) return undefined;
  if (invocations.length > 1) return { unresolved: true, stdout: false, multipleCurls: true };
  // The first word is curl itself.
  let output: string | undefined;
  let remoteName = false;
  let outputDir: string | undefined;
  let stdout = true;
  const urls: string[] = [];
  const urlPattern = /^(?:https?|ftp|file):\/\//iu;
  for (let index = 1; index < invocation.length; index += 1) {
    const word = invocation[index]!;
    if (word === "-o" || word === "--output") {
      output = invocation[index + 1];
      stdout = false;
      index += 1;
      continue;
    }
    if (word.startsWith("--output=")) {
      output = word.slice("--output=".length);
      stdout = false;
      continue;
    }
    if (word === "-O" || word === "--remote-name") {
      remoteName = true;
      stdout = false;
      continue;
    }
    if (word === "--output-dir") {
      outputDir = invocation[index + 1];
      index += 1;
      continue;
    }
    if (word.startsWith("--output-dir=")) {
      outputDir = word.slice("--output-dir=".length);
      continue;
    }
    if (word.startsWith("-") && !word.startsWith("--") && word.length > 1) {
      // Combined short flags such as `-sSo file`: the option letter that takes
      // an argument may be last (next word) or followed by the value in-word.
      for (let letterIndex = 1; letterIndex < word.length; letterIndex += 1) {
        const letter = word[letterIndex];
        if (letter === "o") {
          stdout = false;
          const rest = word.slice(letterIndex + 1);
          if (rest.length > 0) output = rest;
          else {
            output = invocation[index + 1];
            index += 1;
          }
          break;
        }
        if (letter === "O") {
          remoteName = true;
          stdout = false;
        }
      }
      continue;
    }
    if (urlPattern.test(word)) urls.push(word);
  }
  if (stdout) return { unresolved: false, stdout: true, multipleCurls: false };
  if (output === undefined) {
    if (!remoteName) return { unresolved: true, stdout: false, multipleCurls: false };
    // `-O` without --output-dir writes the URL's basename into cwd.
    if (outputDir === undefined) return { target: cwd, unresolved: false, stdout: false, multipleCurls: false };
    // With several URLs the failing download's file name is unknown.
    if (urls.length !== 1) return { unresolved: true, stdout: false, multipleCurls: false };
    const base = urls[0]!.split("/").filter(Boolean).pop() ?? "";
    output = base.length > 0 ? `${outputDir.replace(/\/+$/u, "")}/${base}` : outputDir;
  } else if (outputDir !== undefined && outputDir.length > 0 && !isAbsolute(output) && !/[$`~]/u.test(output)) {
    // `--output-dir` also applies to a relative `-o` file name.
    output = `${outputDir.replace(/\/+$/u, "")}/${output}`;
  }
  return { target: output, unresolved: /[$`~]/u.test(output), stdout: false, multipleCurls: false };
}

/** A Windows drive path (`C:/x` or `C:\x`): absolute under win32 semantics
 *  whatever this host is, while POSIX `resolve` would splice it into the host
 *  cwd and produce a meaningless comparison (the AppContainer host-path case). */
const WINDOWS_DRIVE_PATH = /^[a-zA-Z]:[\\/]/u;

function isInsideWritableRoot(target: string, cwd: string | undefined, roots: string[]): boolean | undefined {
  if (cwd === undefined) return undefined;
  if (WINDOWS_DRIVE_PATH.test(target)) {
    // Resolve every path with drive letters under win32 semantics and compare
    // case-insensitively; roots that are not drive paths cannot be compared
    // with a drive-path target, so they do not count as knowledge.
    let known = false;
    for (const root of roots) {
      if (!WINDOWS_DRIVE_PATH.test(root)) continue;
      known = true;
      const absolute = win32.resolve(target).toLowerCase();
      const normalizedRoot = win32.resolve(root).toLowerCase();
      if (absolute === normalizedRoot || absolute.startsWith(`${normalizedRoot}\\`)) {
        return true;
      }
    }
    return known ? false : undefined;
  }
  const absolute = isAbsolute(target) ? resolve(target) : resolve(cwd, target);
  let known = false;
  for (const root of roots) {
    const normalizedRoot = resolve(root);
    known = true;
    if (absolute === normalizedRoot || absolute.startsWith(`${normalizedRoot}/`) || absolute.startsWith(`${normalizedRoot}\\`)) {
      return true;
    }
  }
  return known ? false : undefined;
}

/**
 * curl reports a refused output write as transfer/exit code 56 (or 23, its
 * write-error code) with the same wording as a network failure. Inside a
 * sandbox that refused the destination path, say which failure it was and
 * point the output at the workspace (#2406).
 *
 * Only a file destination outside the sandbox's writable roots is a sandbox
 * denial. A pipe reader closing early (`curl ... | head`), a target inside the
 * workspace, a directory in the way or a full disk produce the same curl
 * wording, so those get the general local-write diagnosis instead (review F3).
 */
function sandboxCurlWriteDenied(
  exitCode: number,
  stderr: string,
  sandbox: SandboxKind | undefined,
  context?: ShellFailureContext,
): ShellExecutionDiagnostic | undefined {
  if (exitCode !== 56 && exitCode !== 23) return undefined;
  if (!/curl: \((?:23|56)\) (?:Failure writing output to destination|Failed writing body|client returned ERROR on write)/u.test(stderr)) return undefined;
  const location = sandbox === "seatbelt" || sandbox === "appcontainer"
    ? "the directory the shell already starts in"
    : "the agent sees it as /workspace";
  const localWrite = (detail: string): ShellExecutionDiagnostic => ({
    code: "CURL_WRITE_FAILED",
    instruction: `curl could not write its output (${detail}). This is a local write failure in the command, not a sandbox path denial: the download itself may have succeeded, and the cause is usually a closed pipe or a destination that is a directory, read-only or full. Write the output to a file under the workspace (${location}), for example curl -o ./download.out <url>, and check the destination before retrying.`,
  });
  // AppContainer also replaces the user's ACL with the container's: a write
  // outside the granted roots (workspace, private temp) fails the same way.
  if (sandbox !== "seatbelt" && sandbox !== "bubblewrap" && sandbox !== "appcontainer") return undefined;
  const output = context?.command === undefined ? undefined : curlOutput(context.command, context.cwd);
  if (output === undefined || output.stdout) {
    return localWrite("standard output had no file target, for example a pipe reader closed early");
  }
  if (output.multipleCurls) {
    return localWrite("the command contains more than one curl invocation, so the failing download's destination is not confirmed as a sandbox path denial");
  }
  if (output.unresolved || output.target === undefined) {
    return localWrite("the destination uses a shell expansion whose path could not be checked, so it is not confirmed as a sandbox path denial");
  }
  const inside = context?.writableRoots === undefined || context?.cwd === undefined
    ? undefined
    : isInsideWritableRoot(output.target, context.cwd, context.writableRoots);
  if (inside === undefined) {
    return localWrite("the destination could not be resolved against the sandbox's writable roots, so it is not confirmed as a sandbox path denial");
  }
  if (inside) {
    return localWrite(`"${output.target}" is inside the sandbox's writable roots`);
  }
  return {
    code: "SANDBOX_WRITE_DENIED",
    path: output.target,
    instruction: `curl could not write its output because the sandbox refused the destination path. This is a sandbox write denial, not a network failure: the download itself may have succeeded. Write the output under the workspace (${location}), for example curl -o ./download.out <url>, instead of a system location such as /tmp, and do not retry the same command unchanged.`,
  };
}

/**
 * Bash `-u` stops the script when a command expands an unset variable. This is
 * a missing environment input, not a command that ran and failed, so pointing
 * at the variable is what tells the model to fix the environment instead of
 * retrying the same command.
 */
function unboundVariable(
  exitCode: number,
  stderr: string,
): ShellExecutionDiagnostic | undefined {
  if (exitCode === 0) return undefined;
  const variable = /(?:^|\n)(?:[^\r\n]*?[\\/]?(?:ba)?sh(?:\.exe)?: )?(?:line \d+: )?([A-Za-z_][A-Za-z0-9_]*): unbound variable(?:\r?\n|$)/u
    .exec(stderr)?.[1];
  if (!variable) return undefined;
  return {
    code: "SHELL_UNBOUND_VARIABLE",
    command: variable,
    instruction: `The shell stopped because $${variable} is unset (Bash -u). This is a missing environment input, not a command that ran and failed: do not retry the same command unchanged. Check whether the Runner or the selected environment should provide ${variable}, or set it explicitly before use. For Skill packages and extensions, the Runner provides SCIENCEDISCOVERY_SKILLS_DIR and SCIENCEDISCOVERY_SKILL_EXTENSIONS_DIR.`,
  };
}

/**
 * On Windows the `python`/`python3` App Execution Alias prints a Microsoft
 * Store message when run through cmd, and under MSYS/Git Bash it exits 49 with
 * no stderr. Both shapes mean the interpreter is a stub, not a real Python
 * that ran and failed. The bare exit-49 shape is only attributed when PATH
 * resolves the invoked command to the alias: a real interpreter may itself
 * exit 49 without writing stderr.
 */
const PYTHON_INVOCATION = /(?:^|[\s;&|("'`])((?:[^\s;&|()"']*[\\/])?python(?:3(?:\.\d+)?)?(?:\.exe)?)(?=$|[\s;&|)"'`])/giu;

function pythonInvocations(command: string): string[] {
  return [...command.matchAll(PYTHON_INVOCATION)].map((match) => match[1]!);
}

function isWindowsStorePythonAliasPath(candidate: string): boolean {
  const normalized = candidate.replaceAll("/", "\\").toLowerCase();
  return /(?:^|\\)microsoft\\windowsapps\\python(?:\d+(?:\.\d+)?)?(?:\.exe)?$/u.test(normalized);
}

/**
 * Whether an invoked python command resolves on a Windows PATH to the
 * Microsoft Store App Execution Alias. `exists` is injectable so the PATH
 * resolution can be unit-tested without a Windows host.
 */
export function resolvesToWindowsStorePythonAlias(
  command: string,
  pathEnv: string,
  platform: NodeJS.Platform = process.platform,
  exists: (path: string) => boolean = existsSync,
): boolean {
  if (platform !== "win32") return false;
  const invocations = pythonInvocations(command);
  if (invocations.length === 0) return false;
  return invocations.some((invocation) => {
    if (/[\\/]/u.test(invocation)) return isWindowsStorePythonAliasPath(invocation);
    const extensions = /\.exe$/iu.test(invocation) ? [""] : ["", ".exe", ".com", ".cmd", ".bat"];
    for (const directory of pathEnv.split(";")) {
      const folder = directory.trim().replace(/^"(.*)"$/u, "$1");
      if (!folder) continue;
      for (const extension of extensions) {
        const candidate = win32.join(folder, invocation + extension);
        if (exists(candidate)) return isWindowsStorePythonAliasPath(candidate);
      }
    }
    return false;
  });
}

/** The Shell-failure context for one direct-shell run, including PATH evidence for the Store alias. */
export function directShellFailureContext(
  command: string,
  cwd: string,
  platform: NodeJS.Platform,
  pathEnv: string,
  exists: (path: string) => boolean = existsSync,
): ShellFailureContext {
  return {
    command,
    cwd,
    platform,
    ...(platform === "win32" && resolvesToWindowsStorePythonAlias(command, pathEnv, platform, exists)
      ? { pythonAliasOnPath: true }
      : {}),
  };
}

function windowsStorePythonAlias(
  exitCode: number,
  stderr: string,
  sandbox: SandboxKind | undefined,
  context?: ShellFailureContext,
): ShellExecutionDiagnostic | undefined {
  if (exitCode === 0 || context?.platform !== "win32") return undefined;
  const storeMessage = /Python was not found;[^\r\n]*Microsoft Store|Microsoft\\WindowsApps\\python(?:\d+(?:\.\d+)?)?\.exe/iu
    .test(stderr);
  const command = context?.command ?? "";
  const invokesPython = /(?:^|[\s;&|("'`])(?:[^\s;&|()"']*[\\/])?python(?:3(?:\.\d+)?)?(?:\.exe)?(?:$|[\s;&|)"'`])/iu
    .test(command);
  // An empty-stderr exit 49 is attributed to the Store alias only when the
  // Runner found the invoked python on PATH inside Microsoft\WindowsApps.
  const bareAliasExit = sandbox === "none"
    && exitCode === 49
    && stderr.trim().length === 0
    && invokesPython
    && context?.pythonAliasOnPath === true;
  if (!storeMessage && !bareAliasExit) return undefined;
  return {
    code: "WINDOWS_STORE_PYTHON_ALIAS",
    instruction: "Python resolved to the Microsoft Store App Execution Alias, not a real interpreter, so nothing ran. Use run_shell with a selected environment (pass an environment_id copied from environment_list, or invoke that environment's real python.exe explicitly) instead of retrying python3 under the shell; check_runner shows whether the Shell route is ready.",
  };
}

/**
 * Wording that means "the outbound attempt never got a network answer":
 * resolver failures from curl, glibc, macOS/BSD, Python, Node.js and the
 * kernel's unreachable errors. Under `none` mode these are the symptom of the
 * sandbox policy, not of a broken resolver (#1593).
 */
const SANDBOX_NETWORK_FAILURE = /(?:Could not resolve host(?::|$)|Temporary failure in name resolution|Name or service not known|nodename nor servname provided, or not known|getaddrinfo (?:ENOTFOUND|EAI_AGAIN|failed)\b|socket\.gaierror|Network is unreachable|ENETUNREACH|No route to host|EHOSTUNREACH)/iu;

/**
 * The stable policy sentence for a `none`-mode failure. The opening clause is
 * the same wording the egress gateway uses when it refuses a request
 * (`egress-gateway.ts`), so the desktop dictionary can regenerate it in the
 * active language; the rest explains that DNS is not at fault and names the
 * consent path for the hosts the command actually needs. No host is named:
 * `none` has no gateway to observe one, and `networkDeniedHosts` is only for
 * observed denials.
 */
export const SANDBOX_NETWORK_DISABLED_INSTRUCTION =
  "sandbox network access is disabled for this execution, so the DNS-style failure is the sandbox policy blocking outbound access, not a DNS problem. If the command needs network access, call request_sandbox_network with the exact hosts it requires and retry in a new run_shell call with the returned network_authorization_id.";

/**
 * A command under `networkPolicy: "none"` failed with a resolver or
 * unreachable wording. Without this the model sees only `curl: (6) Could not
 * resolve host` and concludes the DNS is flaky (#1593). The diagnostic states
 * the policy and the way to request access; it never fills
 * `networkDeniedHosts`, which only holds denials a gateway observed.
 */
function sandboxNetworkDisabled(
  exitCode: number,
  stderr: string,
  context?: ShellFailureContext,
): ShellExecutionDiagnostic | undefined {
  if (exitCode === 0 || context?.networkPolicy !== "none") return undefined;
  if (!SANDBOX_NETWORK_FAILURE.test(stderr)) return undefined;
  return {
    code: "SANDBOX_NETWORK_DISABLED",
    instruction: SANDBOX_NETWORK_DISABLED_INSTRUCTION,
  };
}

/**
 * A loopback refusal under `networkPolicy: "none"` (#2817): the program called
 * `127.0.0.1:<port>` (an NPU scoring service is the canonical case), the npu
 * seccomp profile allowed the socket, and the sandbox's own empty namespace
 * answered with ECONNREFUSED because nothing is listening there. The wording
 * reads like the service is down; the diagnostic names the policy and the
 * allowlist entry that would authorize the loopback service.
 */
const SANDBOX_LOOPBACK_REFUSED = /(?:Connection refused|ECONNREFUSED|Errno 111)/iu;

export const SANDBOX_LOOPBACK_REFUSED_INSTRUCTION =
  "sandbox network access is disabled for this execution, so the refused connection to the loopback service is the sandbox policy, not the service being down. A local scoring service is reachable only when the sandbox network allowed domains carry a loopback entry for it (for example 127.0.0.1:<port>, matching the host and port the program calls); without one the connection cannot leave the sandbox.";

function sandboxLoopbackRefused(
  exitCode: number,
  stderr: string,
  context?: ShellFailureContext,
): ShellExecutionDiagnostic | undefined {
  if (exitCode === 0 || context?.networkPolicy !== "none") return undefined;
  if (!SANDBOX_LOOPBACK_REFUSED.test(stderr)) return undefined;
  return {
    code: "SANDBOX_LOOPBACK_REFUSED",
    instruction: SANDBOX_LOOPBACK_REFUSED_INSTRUCTION,
  };
}

/**
 * Interpret a Shell failure. `stderr` stays the evidence; this only adds the
 * conclusion and the next step, and only where the wording is unambiguous.
 */
export function shellFailureDiagnostic(
  exitCode: number,
  stderr: string,
  sandbox?: SandboxKind,
  context?: ShellFailureContext,
): ShellExecutionDiagnostic | undefined {
  return unboundVariable(exitCode, stderr)
    ?? windowsStorePythonAlias(exitCode, stderr, sandbox, context)
    ?? commandNotFound(exitCode, stderr, sandbox)
    ?? sandboxWriteDenied(exitCode, stderr, sandbox, context)
    ?? sandboxCurlWriteDenied(exitCode, stderr, sandbox, context)
    ?? sandboxNetworkDisabled(exitCode, stderr, context)
    ?? sandboxLoopbackRefused(exitCode, stderr, context);
}
