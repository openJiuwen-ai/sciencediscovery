// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0 (the "License");

import type { SandboxKind, ShellExecutionDiagnostic } from "@sciencediscovery/schema";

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
  if (exitCode !== 127) return undefined;
  const command = /(?:^|\n)(?:[^\r\n]*?: )?(?:line \d+: )?([A-Za-z0-9._+-]+): command not found(?:\r?\n|$)/u
    .exec(stderr)?.[1];
  if (!command) return undefined;
  const available = sandbox === "none"
    ? "Use an available command or a Python equivalent instead of retrying the same command unchanged"
    : `Use an available command instead of retrying unchanged: python3 and cksum are on the sandbox PATH${sandbox === "seatbelt" ? ", and on macOS /sbin tools such as md5 resolve by name" : ""}`;
  return {
    code: "COMMAND_NOT_FOUND",
    command,
    instruction: `${available}. On Windows managed Bash only cat, grep, head, sed, tail and wc are guaranteed; check_runner reports the rest.`,
  };
}

/**
 * A sandbox refused a write. The Xcode cache case is separated from the general
 * case because it is expected, harmless, and already stripped from stderr: the
 * model needs to be told not to chase it, not told to move a file.
 */
function sandboxWriteDenied(
  exitCode: number,
  stderr: string,
  sandbox: SandboxKind | undefined,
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
  return {
    code: "SANDBOX_WRITE_DENIED",
    path,
    instruction: `The sandbox allows writes only inside the workspace and its private temp directory, and "${path}" is outside both. Write the result under the workspace (${sandbox === "seatbelt" ? "the directory the shell already starts in" : "the agent sees it as /workspace"}) instead of a system location, and do not retry the same command unchanged.`,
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
): ShellExecutionDiagnostic | undefined {
  return commandNotFound(exitCode, stderr, sandbox) ?? sandboxWriteDenied(exitCode, stderr, sandbox);
}
