// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0 (the "License");
import { createTest } from "../../../test/support/tagged/compat.mjs";
const { test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "os:macos", "os:windows", "arch:amd64", "arch:arm64"] });
import assert from "node:assert/strict";
import { shellFailureDiagnostic, createShimWarningStreamFilter, stripShimCacheWarnings } from "./shell-diagnostics.js";

test("command-not-found failures carry bounded recovery guidance", () => {
  assert.deepEqual(shellFailureDiagnostic(127, "/usr/bin/bash: line 2: head: command not found\n"), {
    code: "COMMAND_NOT_FOUND",
    command: "head",
    instruction: "Inspect check_runner shell.utilities and use an available command or Python equivalent; do not retry the same command unchanged.",
  });
  assert.equal(shellFailureDiagnostic(1, "head: command not found\n"), undefined);
  assert.equal(shellFailureDiagnostic(127, "script selected exit 127\n"), undefined);
  assert.equal(shellFailureDiagnostic(127, "bad command; rm -rf workspace: command not found\n"), undefined);
});

// The exact wording Xcode's shims print inside a Seatbelt sandbox (#1799). Two
// lines per invocation, one per developer-directory lookup.
const XCRUN_CACHE =
  "python3: error: couldn't create cache file '/var/folders/qk/x0000000000/T/xcrun_db-abc123' (errno=Operation not permitted)\n"
  + "python3: error: couldn't create cache file '/var/folders/qk/x0000000/T/xcrun_db-def456' (errno=Operation not permitted)\n";

test("shim cache warnings are removed from stderr, and a successful command explains nothing", () => {
  assert.equal(stripShimCacheWarnings(XCRUN_CACHE), "");
  assert.equal(
    stripShimCacheWarnings(`${XCRUN_CACHE}hello\n`),
    "hello\n",
    "the program's own output survives the strip",
  );
  // The cache is read-only on purpose, so this line is now routine. A command
  // that succeeded has not failed at anything, and an explanation would point
  // at a line the model never saw: `stderr` above is empty.
  assert.equal(
    shellFailureDiagnostic(0, XCRUN_CACHE, "seatbelt"),
    undefined,
    "a successful command must not be handed a diagnostic for stripped stderr",
  );
});

test("a failing command is still told about the shim cache it could not write", () => {
  // The line stays worth explaining when the exit code is non-zero, because
  // then the model does have a failure to account for.
  assert.deepEqual(
    shellFailureDiagnostic(1, XCRUN_CACHE, "seatbelt"),
    {
      code: "SANDBOX_XCRUN_CACHE_DENIED",
      path: "/var/folders/qk/x0000000000/T/xcrun_db-abc123",
      instruction: "The sandbox stopped the Xcode tool shims from writing their developer-directory cache. That cache is only an optimization, so judge the command by its exit code rather than by this line. For image or scientific work use run_python, which runs the managed environment.",
    },
  );
});

test("the replace form of the failure is recognized too", () => {
  // Observed when only the temp file is writable: the shim cannot rename over
  // the cache entry, so `create` becomes `replace`.
  const stderr =
    "git: error: couldn't replace cache file '/var/folders/qk/x/T/xcrun_db' with newly written file '/var/folders/qk/x/T/xcrun_db-zzz' (errno=Operation not permitted)\n";
  assert.equal(stripShimCacheWarnings(stderr), "");
  assert.equal(shellFailureDiagnostic(1, stderr, "seatbelt")?.code, "SANDBOX_XCRUN_CACHE_DENIED");
});

// `run_python` and `run_r` reach the same shims as `run_shell`, but only the
// shell path used to call the strip (#2058). These cases pin the shared filter
// the streamed log and the result now both use, whatever execution kind
// produced the bytes.
test("a streamed stderr loses the shim warnings even when they straddle chunks", () => {
  const filter = createShimWarningStreamFilter();
  const warning = "python3: error: couldn't create cache file '/var/folders/qk/x/T/xcrun_db-abc' (errno=Operation not permitted)\n";
  // Split inside the path, where a per-chunk regex would match neither half.
  const cut = warning.indexOf("/xcrun_db") + 4;
  assert.equal(filter.write("stderr", warning.slice(0, cut)), "", "a partial line is held back, not emitted");
  assert.equal(filter.write("stderr", warning.slice(cut)), "");
  assert.equal(filter.flush(), "");
});

test("the streamed filter keeps the program's own stderr lines verbatim", () => {
  const filter = createShimWarningStreamFilter();
  const warning = "python3: error: couldn't create cache file '/var/folders/qk/x/T/xcrun_db-abc' (errno=Operation not permitted)\n";
  const emitted = filter.write("stderr", `${warning}Traceback (most recent call last):\n  File "x.py", line 1\n`);
  assert.equal(emitted, 'Traceback (most recent call last):\n  File "x.py", line 1\n',
    "whole lines pass through, and nothing is trimmed or collapsed");
  assert.equal(filter.write("stderr", "ValueError: boom\n"), "ValueError: boom\n");
  assert.equal(filter.flush(), "");
});

test("a trailing partial line is released by flush, and only then", () => {
  const filter = createShimWarningStreamFilter();
  assert.equal(filter.write("stderr", "half a line"), "");
  assert.equal(filter.flush(), "half a line");
  assert.equal(filter.flush(), "", "flush is idempotent");
});

test("stdout is never filtered: the warning shape only appears on stderr", () => {
  const filter = createShimWarningStreamFilter();
  const line = "couldn't create cache file '/var/folders/qk/x/T/xcrun_db-abc' (errno=Operation not permitted)\n";
  assert.equal(filter.write("stdout", line), line);
});

test("a near-miss cache line survives the streamed filter too", () => {
  // Same rule as the whole-string strip: only the shim's own `xcrun_db` cache
  // is dropped, so another tool's cache complaint keeps its stderr.
  const filter = createShimWarningStreamFilter();
  const nearMiss = "mytool: error: couldn't create cache file '/tmp/other-db' (errno=Operation not permitted)\n";
  assert.equal(filter.write("stderr", nearMiss), nearMiss);
});

test("a sandbox write denial outside the shim cache names the path and the way out", () => {
  assert.deepEqual(
    shellFailureDiagnostic(1, "bash: /var/folders/qk/x/T/report.csv: Operation not permitted\n", "seatbelt"),
    {
      code: "SANDBOX_WRITE_DENIED",
      path: "/var/folders/qk/x/T/report.csv",
      instruction: "The sandbox allows writes only inside the workspace and its private temp directory, and \"/var/folders/qk/x/T/report.csv\" is outside both. Write the result under the workspace (the agent sees it as /workspace) instead of a system location, and do not retry the same command unchanged.",
    },
  );
});

test("Bash's own name and position are not mistaken for the denied path", () => {
  // Observed from a real Seatbelt run (#1799): Bash prefixes the offending
  // command with its own path and the script position, so the last absolute
  // path on the line is the operand — not `/bin/bash`.
  const stderr =
    "/bin/bash: line 3: /var/folders/68/8jsb2zgs1fl80k2gkj2_2cxr0000gn/T/d2-should-fail: Operation not permitted\n";
  assert.equal(
    shellFailureDiagnostic(1, stderr, "seatbelt")?.path,
    "/var/folders/68/8jsb2zgs1fl80k2gkj2_2cxr0000gn/T/d2-should-fail",
  );
});

test("a write denial is not blamed on a sandbox that was not used", () => {
  assert.equal(
    shellFailureDiagnostic(1, "bash: /var/folders/qk/x/T/report.csv: Operation not permitted\n", "none"),
    undefined,
    "direct execution has no sandbox to attribute the denial to",
  );
  assert.equal(
    shellFailureDiagnostic(1, "bash: /var/folders/qk/x/T/report.csv: Operation not permitted\n"),
    undefined,
    "an unknown provider must not be guessed",
  );
});

test("ordinary script errors produce no diagnostic", () => {
  assert.equal(shellFailureDiagnostic(1, "Traceback (most recent call last):\nModuleNotFoundError: No module named 'PIL'\n", "seatbelt"), undefined);
  assert.equal(shellFailureDiagnostic(2, "pytest: 3 failed\n", "seatbelt"), undefined);
  assert.equal(shellFailureDiagnostic(0, "", "seatbelt"), undefined);
});

test("messages that merely mention the wording are left alone", () => {
  // A program's own log line is only stripped when it reproduces the shim's
  // exact sentence; a near-miss keeps its stderr intact.
  const nearMiss = "mytool: error: couldn't create cache file '/tmp/other-db' (errno=Operation not permitted)\n";
  assert.equal(stripShimCacheWarnings(nearMiss), nearMiss);
  assert.equal(shellFailureDiagnostic(0, nearMiss, "seatbelt"), undefined);
});

test("a quoted rename failure names the destination, not the readable source", () => {
  // Coreutils quotes the source first: "mv: cannot move '<src>' to '<dst>'".
  // Naming the source would tell the model to rewrite a path it can already
  // read, which is the retry loop the diagnostic exists to end.
  const stderr =
    "mv: cannot move '/workspace/out/a.csv' to '/var/folders/68/xx/T/a.csv': Operation not permitted\n";
  assert.equal(shellFailureDiagnostic(1, stderr, "seatbelt")?.path, "/var/folders/68/xx/T/a.csv");
});

test("a quoted copy failure names the destination too", () => {
  const stderr =
    "cp: cannot create regular file '/private/var/folders/68/xx/T/b.csv': Operation not permitted\n";
  assert.equal(shellFailureDiagnostic(1, stderr, "seatbelt")?.path, "/private/var/folders/68/xx/T/b.csv");
});
