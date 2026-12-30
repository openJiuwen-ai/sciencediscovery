// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0 (the "License");
import { createTest } from "../../../test/support/tagged/compat.mjs";
const { test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "os:macos", "os:windows", "arch:amd64", "arch:arm64"] });
import assert from "node:assert/strict";
import { directShellFailureContext, shellFailureDiagnostic, createShimWarningStreamFilter, stripShimCacheWarnings, resolvesToWindowsStorePythonAlias } from "./shell-diagnostics.js";

const AVAILABLE = "Use an available command instead of retrying unchanged: python3 and cksum are on the sandbox PATH";
const DIRECT = "Use an available command or a Python equivalent instead of retrying the same command unchanged";
const WINDOWS = "On Windows managed Bash only cat, grep, head, sed, tail and wc are guaranteed; check_runner reports the rest.";

test("command-not-found failures carry bounded recovery guidance", () => {
  assert.deepEqual(shellFailureDiagnostic(127, "/usr/bin/bash: line 2: head: command not found\n"), {
    code: "COMMAND_NOT_FOUND",
    command: "head",
    instruction: `${AVAILABLE}. ${WINDOWS}`,
  });
  assert.equal(shellFailureDiagnostic(1, "head: command not found\n"), undefined);
  assert.equal(shellFailureDiagnostic(127, "script selected exit 127\n"), undefined);
  assert.equal(shellFailureDiagnostic(127, "bad command; rm -rf workspace: command not found\n"), undefined);
});

test("only a Seatbelt execution is told that /sbin tools resolve by name", () => {
  // Seatbelt is the only provider whose PATH reaches /sbin (#2072).
  assert.equal(
    shellFailureDiagnostic(127, "/bin/bash: line 3: md5: command not found\n", "seatbelt")?.instruction,
    `${AVAILABLE}, and on macOS /sbin tools such as md5 resolve by name. ${WINDOWS}`,
  );
  // A Bubblewrap sandbox has no /sbin. Told that md5 resolves by name, the
  // model would retry the command that just failed.
  for (const sandbox of ["bubblewrap", undefined] as const) {
    assert.equal(
      shellFailureDiagnostic(127, "/bin/bash: line 3: md5: command not found\n", sandbox)?.instruction,
      `${AVAILABLE}. ${WINDOWS}`,
      `sandbox=${String(sandbox)}`,
    );
  }
});

test("a direct execution is not told which tools are on a sandbox PATH", () => {
  // Windows managed Bash, the POSIX host shell and the direct shell all run
  // without a sandbox, so there is no sandbox PATH for python3 and cksum to be
  // on. The direct shell keeps PATH=/usr/bin:/bin even on macOS, so the /sbin
  // clause is left out as well.
  assert.equal(
    shellFailureDiagnostic(127, "/bin/bash: line 1: md5: command not found\n", "none")?.instruction,
    `${DIRECT}. ${WINDOWS}`,
  );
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
  const stderr = "bash: /var/folders/qk/x/T/report.csv: Operation not permitted\n";
  // Seatbelt mounts nothing, so there is no /workspace to point the model at
  // (#2071): the workspace is the directory the Shell starts in.
  assert.deepEqual(shellFailureDiagnostic(1, stderr, "seatbelt"), {
    code: "SANDBOX_WRITE_DENIED",
    path: "/var/folders/qk/x/T/report.csv",
    instruction: "The sandbox allows writes only inside the workspace and its private temp directory, and \"/var/folders/qk/x/T/report.csv\" is outside both. Write the result under the workspace (the directory the shell already starts in) instead of a system location, for example ./report.csv (a relative path resolves inside the workspace), and do not retry the same command unchanged.",
  });
  // Where the sandbox does mount the workspace, the logical path is still the
  // name the model is given.
  assert.deepEqual(shellFailureDiagnostic(1, stderr, "bubblewrap"), {
    code: "SANDBOX_WRITE_DENIED",
    path: "/var/folders/qk/x/T/report.csv",
    instruction: "The sandbox allows writes only inside the workspace and its private temp directory, and \"/var/folders/qk/x/T/report.csv\" is outside both. Write the result under the workspace (the agent sees it as /workspace) instead of a system location, for example ./report.csv (a relative path resolves inside the workspace), and do not retry the same command unchanged.",
  });
});

test("read-only Operation not permitted is a neutral path denial, not a sandbox write denial", () => {
  const cases = [
    { stderr: "ls: /Applications: Operation not permitted\n", path: "/Applications" },
    { stderr: "cat: /Applications/LibreOffice.app/Contents/Info.plist: Operation not permitted\n", path: "/Applications/LibreOffice.app/Contents/Info.plist" },
    { stderr: "grep: /Applications/notes.txt: Operation not permitted\n", path: "/Applications/notes.txt" },
    { stderr: "find: '/Applications': Operation not permitted\n", path: "/Applications" },
    { stderr: "stat: cannot statx '/Applications': Operation not permitted\n", path: "/Applications" },
    { stderr: "python3: PermissionError: [Errno 1] Operation not permitted: '/Applications/LibreOffice.app'\n", path: "/Applications/LibreOffice.app" },
  ];
  for (const sandbox of ["seatbelt", "bubblewrap"] as const) {
    for (const { stderr, path } of cases) {
      const diagnostic = shellFailureDiagnostic(1, stderr, sandbox);
      assert.equal(diagnostic?.code, "SANDBOX_PATH_DENIED", `${sandbox}: ${stderr.trim()}`);
      assert.equal(diagnostic?.path, path, `${sandbox}: ${stderr.trim()}`);
      assert.match(diagnostic?.instruction ?? "", /request_directory_access/u);
      assert.match(diagnostic?.instruction ?? "", /directory_authorization_id/u);
      assert.doesNotMatch(diagnostic?.instruction ?? "", /Write the result|\.\/Applications/u);
    }
  }
  // The command context alone must not turn a read probe into a write denial,
  // and an ambiguous Python PermissionError stays neutral even when the script
  // appears to open the path for writing.
  const read = shellFailureDiagnostic(1, "ls: /Applications: Operation not permitted\n", "seatbelt", {
    command: "ls /Applications > /tmp/listing.txt",
    cwd: "/workspace",
    writableRoots: ["/workspace"],
  });
  assert.equal(read?.code, "SANDBOX_PATH_DENIED");
  const ambiguous = shellFailureDiagnostic(
    1,
    "python3: PermissionError: [Errno 1] Operation not permitted: '/Applications/out.txt'\n",
    "seatbelt",
    { command: "python3 -c \"open('/Applications/out.txt', 'w').write('x')\"", cwd: "/workspace", writableRoots: ["/workspace"] },
  );
  assert.equal(ambiguous?.code, "SANDBOX_PATH_DENIED");
  // Bash prints the same prefix when it cannot read or execute a script or
  // binary. With command context there is no redirection to the denied path,
  // so this must stay a read/exec denial rather than suggesting ./probe.sh.
  for (const path of ["/Applications/probe.sh", "/Applications/Tool.app/Contents/MacOS/tool"]) {
    const diagnostic = shellFailureDiagnostic(1, `bash: ${path}: Operation not permitted\n`, "seatbelt", {
      command: path.endsWith(".sh") ? `bash ${path}` : path,
      cwd: "/workspace",
      writableRoots: ["/workspace"],
    });
    assert.equal(diagnostic?.code, "SANDBOX_PATH_DENIED", path);
    assert.equal(diagnostic?.path, path, path);
    assert.doesNotMatch(diagnostic?.instruction ?? "", /\.\/(?:probe\.sh|tool)/u, path);
  }
  // A resolved redirection to another path or an fd duplication (`2>&1`) does
  // not corroborate a write to the denied script path.
  for (const command of ["bash /Applications/probe.sh > /tmp/log", "bash /Applications/probe.sh 2>&1"]) {
    const diagnostic = shellFailureDiagnostic(1, "bash: /Applications/probe.sh: Operation not permitted\n", "seatbelt", {
      command,
      cwd: "/workspace",
      writableRoots: ["/workspace"],
    });
    assert.equal(diagnostic?.code, "SANDBOX_PATH_DENIED", command);
    assert.equal(diagnostic?.path, "/Applications/probe.sh", command);
  }
  // An unresolved log target does not turn a denied tilde/relative script
  // operand into a write denial either.
  const unresolvedLog = shellFailureDiagnostic(
    1,
    "bash: /Users/me/scripts/probe.sh: Operation not permitted\n",
    "seatbelt",
    { command: 'bash ~/scripts/probe.sh > "$LOG"', cwd: "/workspace", writableRoots: ["/workspace"] },
  );
  assert.equal(unresolvedLog?.code, "SANDBOX_PATH_DENIED");
  assert.equal(unresolvedLog?.path, "/Users/me/scripts/probe.sh");
});

test("positive write-intent evidence keeps SANDBOX_WRITE_DENIED", () => {
  for (const stderr of [
    "mkdir: /Applications/out: Operation not permitted\n",
    "touch: cannot touch '/Applications/out': Operation not permitted\n",
    "tee: /Applications/out: Operation not permitted\n",
  ]) {
    assert.equal(shellFailureDiagnostic(1, stderr, "seatbelt")?.code, "SANDBOX_WRITE_DENIED", stderr.trim());
  }
  // Ambiguous stderr is resolved by an explicit shell redirection to the same
  // denied path in the executed command.
  const contextual = shellFailureDiagnostic(
    1,
    "mytool: Operation not permitted: '/Applications/out.txt'\n",
    "seatbelt",
    { command: "printf x > /Applications/out.txt", cwd: "/workspace", writableRoots: ["/workspace"] },
  );
  assert.equal(contextual?.code, "SANDBOX_WRITE_DENIED");
  assert.equal(contextual?.path, "/Applications/out.txt");
  // A redirection to another path does not make a read of the denied path a write.
  const unrelatedRedirect = shellFailureDiagnostic(
    1,
    "mytool: Operation not permitted: '/Applications/out.txt'\n",
    "seatbelt",
    { command: "printf x > ./out.txt", cwd: "/workspace", writableRoots: ["/workspace"] },
  );
  assert.equal(unrelatedRedirect?.code, "SANDBOX_PATH_DENIED");
  // Attached redirections and fd-prefixed forms are parsed as targets too.
  const attached = shellFailureDiagnostic(
    1,
    "bash: /Applications/out: Operation not permitted\n",
    "seatbelt",
    { command: "printf x>/Applications/out", cwd: "/workspace", writableRoots: ["/workspace"] },
  );
  assert.equal(attached?.code, "SANDBOX_WRITE_DENIED");
  assert.equal(attached?.path, "/Applications/out");
  const fdAttached = shellFailureDiagnostic(
    1,
    "bash: /Applications/err: Operation not permitted\n",
    "seatbelt",
    { command: "printf x 2>/Applications/err", cwd: "/workspace", writableRoots: ["/workspace"] },
  );
  assert.equal(fdAttached?.code, "SANDBOX_WRITE_DENIED");
  assert.equal(fdAttached?.path, "/Applications/err");
  // An unresolved redirection target may be the path bash named in stderr.
  const tilde = shellFailureDiagnostic(
    1,
    "bash: /Users/me/notes.txt: Operation not permitted\n",
    "seatbelt",
    { command: "printf x > ~/notes.txt", cwd: "/workspace", writableRoots: ["/workspace"] },
  );
  assert.equal(tilde?.code, "SANDBOX_WRITE_DENIED");
  assert.equal(tilde?.path, "/Users/me/notes.txt");
  const variable = shellFailureDiagnostic(
    1,
    "bash: /Applications/out: Operation not permitted\n",
    "seatbelt",
    { command: 'printf x > "$OUT"', cwd: "/workspace", writableRoots: ["/workspace"] },
  );
  assert.equal(variable?.code, "SANDBOX_WRITE_DENIED");
  assert.equal(variable?.path, "/Applications/out");
  // macOS BSD cp/mv write-denial wording names the destination (or its rename
  // destination), and keeps the destination path even when the source is
  // quoted/absolute.
  const bsdMv = shellFailureDiagnostic(
    1,
    "mv: rename /workspace/a.txt to /Applications/a.txt: Operation not permitted\n",
    "seatbelt",
    { command: "mv /workspace/a.txt /Applications/a.txt", cwd: "/workspace", writableRoots: ["/workspace"] },
  );
  assert.equal(bsdMv?.code, "SANDBOX_WRITE_DENIED");
  assert.equal(bsdMv?.path, "/Applications/a.txt");
  const bsdMvQuotedSource = shellFailureDiagnostic(
    1,
    "mv: rename '/workspace/a.txt' to /Applications/a.txt: Operation not permitted\n",
    "seatbelt",
    { command: "mv '/workspace/a.txt' /Applications/a.txt", cwd: "/workspace", writableRoots: ["/workspace"] },
  );
  assert.equal(bsdMvQuotedSource?.code, "SANDBOX_WRITE_DENIED");
  assert.equal(bsdMvQuotedSource?.path, "/Applications/a.txt");
  const bsdMvDirectory = shellFailureDiagnostic(
    1,
    "mv: rename /workspace/a.txt to /Applications/a.txt: Operation not permitted\n",
    "seatbelt",
    { command: "mv /workspace/a.txt /Applications", cwd: "/workspace", writableRoots: ["/workspace"] },
  );
  assert.equal(bsdMvDirectory?.code, "SANDBOX_WRITE_DENIED");
  assert.equal(bsdMvDirectory?.path, "/Applications/a.txt");
  const bsdCp = shellFailureDiagnostic(
    1,
    "cp: /Applications/a.txt: Operation not permitted\n",
    "seatbelt",
    { command: "cp /workspace/a.txt /Applications/a.txt", cwd: "/workspace", writableRoots: ["/workspace"] },
  );
  assert.equal(bsdCp?.code, "SANDBOX_WRITE_DENIED");
  assert.equal(bsdCp?.path, "/Applications/a.txt");
  // Without command context the bare BSD cp destination shape keeps the
  // historical write-denial classification.
  assert.equal(
    shellFailureDiagnostic(1, "cp: /Applications/a.txt: Operation not permitted\n", "seatbelt")?.code,
    "SANDBOX_WRITE_DENIED",
  );
  // The same BSD cp wording for a denied source is a read failure when the
  // command shows that path is the source operand.
  const bsdCpRead = shellFailureDiagnostic(
    1,
    "cp: /Applications/a.txt: Operation not permitted\n",
    "seatbelt",
    { command: "cp /Applications/a.txt ./a.txt", cwd: "/workspace", writableRoots: ["/workspace"] },
  );
  assert.equal(bsdCpRead?.code, "SANDBOX_PATH_DENIED");
  // A BSD move into a writable workspace destination cannot be a write denial
  // of that destination: the read-only source is the likely refusal, so report
  // the source neutrally instead of claiming /workspace was refused.
  const mvIntoWorkspace = shellFailureDiagnostic(
    1,
    "mv: rename /Applications/a.txt to /workspace/a.txt: Operation not permitted\n",
    "seatbelt",
    { command: "mv /Applications/a.txt /workspace/a.txt", cwd: "/workspace", writableRoots: ["/workspace"] },
  );
  assert.equal(mvIntoWorkspace?.code, "SANDBOX_PATH_DENIED");
  assert.notEqual(mvIntoWorkspace?.code, "SANDBOX_WRITE_DENIED");
  assert.equal(mvIntoWorkspace?.path, "/Applications/a.txt");
  const mvIntoWorkspaceRelative = shellFailureDiagnostic(
    1,
    "mv: rename /Applications/a.txt to a.txt: Operation not permitted\n",
    "seatbelt",
    { command: "mv /Applications/a.txt a.txt", cwd: "/workspace", writableRoots: ["/workspace"] },
  );
  assert.equal(mvIntoWorkspaceRelative?.code, "SANDBOX_PATH_DENIED");
  assert.equal(mvIntoWorkspaceRelative?.path, "/Applications/a.txt");
  // The same writable-root sanity check applies to BSD cp/mv destination
  // evidence, deriving the source operand for the neutral diagnostic.
  const bsdCpIntoWorkspace = shellFailureDiagnostic(
    1,
    "cp: /workspace/a.txt: Operation not permitted\n",
    "seatbelt",
    { command: "cp /Applications/a.txt /workspace/a.txt", cwd: "/workspace", writableRoots: ["/workspace"] },
  );
  assert.equal(bsdCpIntoWorkspace?.code, "SANDBOX_PATH_DENIED");
  assert.equal(bsdCpIntoWorkspace?.path, "/Applications/a.txt");
  const bsdCpUnresolvedSource = shellFailureDiagnostic(
    1,
    "cp: /workspace/a.txt: Operation not permitted\n",
    "seatbelt",
    { command: 'cp "$SRC" /workspace/a.txt', cwd: "/workspace", writableRoots: ["/workspace"] },
  );
  assert.equal(bsdCpUnresolvedSource?.code, "SANDBOX_PATH_DENIED");
  assert.equal(bsdCpUnresolvedSource?.path, "/workspace/a.txt");
  assert.doesNotMatch(bsdCpUnresolvedSource?.instruction ?? "", /outside the sandbox's readable scope/u);
  assert.match(bsdCpUnresolvedSource?.instruction ?? "", /inside the sandbox's writable roots/u);
});

test("a curl output write refused by the sandbox is labelled as a sandbox write denial, not a network failure", () => {
  const curl = "curl: (56) Failure writing output to destination, passed 1369 returned 4294967295\n";
  for (const sandbox of ["seatbelt", "bubblewrap"] as const) {
    const diagnostic = shellFailureDiagnostic(56, curl, sandbox, {
      command: "curl -sS -o /opt/download.out https://example.test/file",
      cwd: "/workspace",
      writableRoots: ["/workspace"],
    });
    assert.equal(diagnostic?.code, "SANDBOX_WRITE_DENIED", `sandbox=${sandbox}`);
    assert.equal(diagnostic?.path, "/opt/download.out");
    assert.match(diagnostic?.instruction ?? "", /sandbox write denial, not a network failure/);
    assert.match(diagnostic?.instruction ?? "", /-o \.\/download\.out/);
  }
  // curl's (23) write error is the same refusal with another code, and the
  // wording differs across curl builds (the one observed inside Seatbelt says
  // "client returned ERROR on write of N bytes").
  const context = {
    command: "curl -sS -o /opt/download.out https://example.test/file",
    cwd: "/workspace",
    writableRoots: ["/workspace"],
  };
  assert.equal(shellFailureDiagnostic(23, "curl: (23) Failure writing output to destination\n", "seatbelt", context)?.code, "SANDBOX_WRITE_DENIED");
  assert.equal(shellFailureDiagnostic(23, "curl: (23) client returned ERROR on write of 12 bytes\n", "seatbelt", context)?.code, "SANDBOX_WRITE_DENIED");
  assert.equal(shellFailureDiagnostic(23, "curl: (23) Failed writing body (0 != 1369)\n", "bubblewrap", context)?.code, "SANDBOX_WRITE_DENIED");
});

test("a curl output write is only a sandbox denial when a file target is outside the writable roots", () => {
  const curl = "curl: (23) Failed writing body (0 != 1369)\n";
  // A pipe reader closing early (`curl ... | head`) has no file target at all.
  const pipe = shellFailureDiagnostic(23, curl, "seatbelt", {
    command: "curl -sS https://example.test/file | head -c 100",
    cwd: "/workspace",
    writableRoots: ["/workspace"],
  });
  assert.equal(pipe?.code, "CURL_WRITE_FAILED");
  assert.doesNotMatch(pipe?.instruction ?? "", /sandbox write denial/i);

  // The destination is inside the writable roots, so the sandbox did not
  // refuse it: the write failed locally (a directory, a full disk, ...).
  const inside = shellFailureDiagnostic(23, curl, "seatbelt", {
    command: "curl -sS -o ./download.out https://example.test/file",
    cwd: "/workspace",
    writableRoots: ["/workspace"],
  });
  assert.equal(inside?.code, "CURL_WRITE_FAILED");
  assert.match(inside?.instruction ?? "", /inside the sandbox's writable roots/);
  assert.doesNotMatch(inside?.instruction ?? "", /sandbox write denial/i);

  // Bubblewrap mounts /tmp writable, so the same command is a local failure
  // there instead of a sandbox denial.
  const bubblewrapTmp = shellFailureDiagnostic(23, curl, "bubblewrap", {
    command: "curl -sS -o /tmp/download.out https://example.test/file",
    cwd: "/workspace",
    writableRoots: ["/workspace", "/tmp"],
  });
  assert.equal(bubblewrapTmp?.code, "CURL_WRITE_FAILED");

  // A variable in the destination cannot be resolved here, so the cause is
  // reported as unconfirmed rather than blamed on the sandbox.
  const unresolved = shellFailureDiagnostic(23, curl, "seatbelt", {
    command: 'curl -sS -o "$TMPDIR/download.out" https://example.test/file',
    cwd: "/workspace",
    writableRoots: ["/workspace"],
  });
  assert.equal(unresolved?.code, "CURL_WRITE_FAILED");
  assert.match(unresolved?.instruction ?? "", /not confirmed as a sandbox path denial/i);

  // Without the command line the target is unknown too, so no sandbox denial
  // is claimed.
  assert.equal(shellFailureDiagnostic(23, curl, "seatbelt")?.code, "CURL_WRITE_FAILED");

  // The genuine sandbox refusal keeps the sandbox-specific diagnosis.
  const outside = shellFailureDiagnostic(23, curl, "seatbelt", {
    command: "curl -sS -o /opt/download.out https://example.test/file",
    cwd: "/workspace",
    writableRoots: ["/workspace"],
  });
  assert.equal(outside?.code, "SANDBOX_WRITE_DENIED");
  assert.match(outside?.instruction ?? "", /sandbox write denial, not a network failure/);
});

test("a curl write is not pinned to the wrong destination in a multi-command script or when options follow the URL", () => {
  const curl = "curl: (23) Failed writing body (0 != 1369)\n";
  const context = (command: string) => ({ command, cwd: "/workspace", writableRoots: ["/workspace"] });

  // Two curl invocations: the failing one is not known, so the write cannot be
  // blamed on the sandbox just because the first destination is in the workspace.
  const multi = shellFailureDiagnostic(23, curl, "seatbelt", context("curl -sS -o ./a https://example.test/a && curl -sS -o /opt/b https://example.test/b"));
  assert.equal(multi?.code, "CURL_WRITE_FAILED");
  assert.match(multi?.instruction ?? "", /not confirmed as a sandbox path denial/i);

  // A command after a single curl does not hide that curl's target.
  const trailing = shellFailureDiagnostic(23, curl, "seatbelt", context("curl -sS -o /opt/b https://example.test/b && echo done"));
  assert.equal(trailing?.code, "SANDBOX_WRITE_DENIED");
  assert.equal(trailing?.path, "/opt/b");

  // `-O --output-dir` after the URL resolves the destination the same way as
  // before it (curl accepts options after the URL).
  const ordered = shellFailureDiagnostic(23, curl, "seatbelt", context("curl -sS https://example.test/file -O --output-dir /opt"));
  assert.equal(ordered?.code, "SANDBOX_WRITE_DENIED");
  assert.equal(ordered?.path, "/opt/file");
  const orderedInside = shellFailureDiagnostic(23, curl, "seatbelt", context("curl -sS https://example.test/file -O --output-dir ./out"));
  assert.equal(orderedInside?.code, "CURL_WRITE_FAILED");
  assert.match(orderedInside?.instruction ?? "", /inside the sandbox's writable roots/);

  // `-O` without an output directory after the URL still writes into cwd.
  const cwdOnly = shellFailureDiagnostic(23, curl, "seatbelt", context("curl -sS https://example.test/file -O"));
  assert.equal(cwdOnly?.code, "CURL_WRITE_FAILED");
  assert.match(cwdOnly?.instruction ?? "", /inside the sandbox's writable roots/);
});

test("curl failures outside a sandbox, unrelated curl errors and successful commands get no write denial", () => {
  const curl = "curl: (56) Failure writing output to destination, passed 1369 returned 4294967295\n";
  assert.equal(shellFailureDiagnostic(56, curl, "none"), undefined);
  assert.equal(shellFailureDiagnostic(56, curl), undefined);
  assert.equal(shellFailureDiagnostic(56, "curl: (6) Could not resolve host: example.test\n", "seatbelt"), undefined);
  assert.equal(shellFailureDiagnostic(0, curl, "seatbelt"), undefined);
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

test("Bash unset-variable failures are classified as missing environment input", () => {
  for (const stderr of [
    "/usr/bin/bash: line 1: SCIENCEDISCOVERY_SKILLS_DIR: unbound variable\n",
    "bash: SCIENCEDISCOVERY_SKILL_EXTENSIONS_DIR: unbound variable\n",
    "line 3: SOME_INPUT: unbound variable\n",
  ]) {
    const diagnostic = shellFailureDiagnostic(1, stderr, "none");
    assert.equal(diagnostic?.code, "SHELL_UNBOUND_VARIABLE", stderr);
    assert.match(diagnostic?.instruction ?? "", /missing environment input/);
    assert.match(diagnostic?.instruction ?? "", /SCIENCEDISCOVERY_SKILLS_DIR/);
    assert.equal(diagnostic?.command, stderr.match(/([A-Za-z_][A-Za-z0-9_]*): unbound variable/u)?.[1]);
  }
  // A script's own log line mentioning the wording is not Bash's failure.
  assert.equal(shellFailureDiagnostic(1, "script logged: FOO: unbound variable\n", "none"), undefined);
  assert.equal(shellFailureDiagnostic(0, "/usr/bin/bash: line 1: FOO: unbound variable\n", "none"), undefined);
});

test("the Windows Store python alias is distinguished from a failing Python command", () => {
  const message = "Python was not found; run without arguments to install from the Microsoft Store, or disable this shortcut from Settings > Manage App Execution Aliases.\n";
  const fromMessage = shellFailureDiagnostic(9009, message, "none", { platform: "win32", command: "python3 -c 'print(1)'" });
  assert.equal(fromMessage?.code, "WINDOWS_STORE_PYTHON_ALIAS");
  assert.match(fromMessage?.instruction ?? "", /Microsoft Store App Execution Alias/);
  assert.match(fromMessage?.instruction ?? "", /run_shell/);
  assert.doesNotMatch(fromMessage?.instruction ?? "", /run_python/u);

  // The Store message is a Windows-only observation.
  assert.equal(shellFailureDiagnostic(9009, message, "none", { platform: "linux", command: "python3 -c 'print(1)'" }), undefined);

  // Git Bash/MSYS: the alias exits 49 with no stderr, but only for a Python
  // invocation in a direct Windows shell whose PATH resolves to the alias.
  const bare = shellFailureDiagnostic(49, "", "none", { platform: "win32", command: "python3 -c 'print(1)'", pythonAliasOnPath: true });
  assert.equal(bare?.code, "WINDOWS_STORE_PYTHON_ALIAS");
  assert.equal(shellFailureDiagnostic(49, "", "none", { platform: "win32", command: "false" }), undefined);
  assert.equal(shellFailureDiagnostic(49, "", "seatbelt", { platform: "win32", command: "python3 -c 'print(1)'", pythonAliasOnPath: true }), undefined);
  assert.equal(shellFailureDiagnostic(49, "", "none", { platform: "linux", command: "python3 -c 'print(1)'", pythonAliasOnPath: true }), undefined);
  // A real Python program can exit 49 without writing stderr: without PATH
  // evidence that the invoked interpreter is the Store alias, no diagnosis.
  assert.equal(shellFailureDiagnostic(49, "", "none", { platform: "win32", command: "python3 -c 'import sys; sys.exit(49)'" }), undefined);
  assert.equal(shellFailureDiagnostic(49, "", "none", { platform: "win32", command: "python3 -c 'import sys; sys.exit(49)'", pythonAliasOnPath: false }), undefined);
  // A real Python program failing with exit 49 and its own stderr is a
  // command failure, not the Store stub.
  assert.equal(shellFailureDiagnostic(49, "Traceback (most recent call last):\nValueError: bad input\n", "none", { platform: "win32", command: "python3 run.py", pythonAliasOnPath: true }), undefined);
});

test("direct-shell context resolves the invoked python on PATH to the Store alias", () => {
  const windowsApps = "C:\\Users\\analyst\\AppData\\Local\\Microsoft\\WindowsApps";
  const pathEnv = `C:\\env\\bin;${windowsApps};C:\\Windows\\System32`;
  const exists = (candidate: string) => candidate.toLowerCase() === `${windowsApps}\\python3.exe`.toLowerCase();
  const command = "python3 -c 'print(1)'";

  assert.equal(resolvesToWindowsStorePythonAlias(command, pathEnv, "win32", exists), true);
  assert.deepEqual(directShellFailureContext(command, "C:\\workspace", "win32", pathEnv, exists), {
    command,
    cwd: "C:\\workspace",
    platform: "win32",
    pythonAliasOnPath: true,
  });
  assert.equal(shellFailureDiagnostic(49, "", "none", directShellFailureContext(command, "C:\\workspace", "win32", pathEnv, exists))?.code,
    "WINDOWS_STORE_PYTHON_ALIAS");

  // A real interpreter earlier on PATH wins, and POSIX never attributes the alias.
  const realPython = (candidate: string) => candidate.toLowerCase() === "c:\\env\\bin\\python3.exe"
    || candidate.toLowerCase() === `${windowsApps}\\python3.exe`.toLowerCase();
  assert.equal(resolvesToWindowsStorePythonAlias(command, pathEnv, "win32", realPython), false);
  assert.equal(resolvesToWindowsStorePythonAlias(command, pathEnv, "linux", exists), false);
  assert.equal(directShellFailureContext(command, "/workspace", "linux", pathEnv, exists).pythonAliasOnPath, undefined);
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

// #1593: under `networkPolicy: "none"` the sandbox cuts egress at the seccomp
// and namespace layer, so an outbound attempt reaches the command as a DNS or
// unreachable error. The wording alone reads like a resolver outage; the
// diagnostic states that the policy, not DNS, refused the access.
const NETWORK_DISABLED_INSTRUCTION =
  "sandbox network access is disabled for this execution, so the DNS-style failure is the sandbox policy blocking outbound access, not a DNS problem. If the command needs network access, call request_sandbox_network with the exact hosts it requires and retry in a new run_shell call with the returned network_authorization_id.";

test("a none-mode execution whose command fails with a resolver error gets the policy diagnostic", () => {
  const curl = "curl: (6) Could not resolve host: arxiv.org\n";
  for (const sandbox of ["bubblewrap", "seatbelt"] as const) {
    assert.deepEqual(
      shellFailureDiagnostic(6, curl, sandbox, { networkPolicy: "none" }),
      { code: "SANDBOX_NETWORK_DISABLED", instruction: NETWORK_DISABLED_INSTRUCTION },
      `sandbox=${sandbox}`,
    );
  }
  // The policy diagnostic never turns the failure into a gateway denial: the
  // host list is owned by the allowlist path and is not inferred here.
  assert.equal("networkDeniedHosts" in (shellFailureDiagnostic(6, curl, "bubblewrap", { networkPolicy: "none" }) ?? {}), false);
});

test("every resolver and unreachable wording under none mode maps to the same policy diagnostic", () => {
  const shapes = [
    "curl: (6) Could not resolve host: arxiv.org\n",
    "curl: (7) Failed to connect to arxiv.org port 443 after 0 ms: Couldn't connect to server\npython: Temporary failure in name resolution\n",
    "socket.gaierror: [Errno -3] Temporary failure in name resolution\n",
    "requests.exceptions.ConnectionError: HTTPSConnectionPool(host='pypi.org'): Max retries exceeded (Caused by NameResolutionError: Name or service not known)\n",
    "urllib.error.URLError: <urlopen error [Errno 8] nodename nor servname provided, or not known>\n",
    "Error: getaddrinfo ENOTFOUND registry.npmjs.org\n",
    "Error: connect ENETUNREACH 140.82.112.3:443\n",
    "bash: connect: Network is unreachable\n",
    "ssh: connect to host github.com port 22: No route to host\n",
  ];
  for (const stderr of shapes) {
    assert.equal(
      shellFailureDiagnostic(6, stderr, "bubblewrap", { networkPolicy: "none" })?.code,
      "SANDBOX_NETWORK_DISABLED",
      stderr.trim(),
    );
  }
});

test("the policy diagnostic is not attached when the network policy allows egress, is unknown, or the command failed for another reason", () => {
  const curl = "curl: (6) Could not resolve host: arxiv.org\n";
  for (const policy of ["domain-allowlist", "open", "host", undefined] as const) {
    assert.equal(
      shellFailureDiagnostic(6, curl, "bubblewrap", { networkPolicy: policy }),
      undefined,
      `policy=${String(policy)}`,
    );
  }
  // No policy context at all keeps the historical behavior for every caller.
  assert.equal(shellFailureDiagnostic(6, curl, "bubblewrap"), undefined);
  assert.equal(shellFailureDiagnostic(6, curl, "seatbelt"), undefined);
  // A successful command is not explained by the policy.
  assert.equal(shellFailureDiagnostic(0, curl, "bubblewrap", { networkPolicy: "none" }), undefined);
  // Under none mode an ordinary script failure stays undiagnosed.
  assert.equal(shellFailureDiagnostic(1, "ModuleNotFoundError: No module named 'PIL'\n", "bubblewrap", { networkPolicy: "none" }), undefined);
  // Under none mode a specific, host-independent diagnosis outside the network
  // class still wins: an unset variable or a missing command is not a network
  // policy symptom.
  assert.equal(
    shellFailureDiagnostic(1, "bash: FOO: unbound variable\n", "bubblewrap", { networkPolicy: "none" })?.code,
    "SHELL_UNBOUND_VARIABLE",
  );
  assert.equal(
    shellFailureDiagnostic(127, "bash: missing: command not found\n", "bubblewrap", { networkPolicy: "none" })?.code,
    "COMMAND_NOT_FOUND",
  );
});

// #2817: an NPU scoring program that calls a local HTTP service by IP under
// `networkPolicy: "none"` gets a plain TCP refusal (the npu seccomp profile
// permits sockets; the empty namespace has nothing listening on loopback).
// The wording reads like the service is down; the diagnostic names the policy
// and the loopback allowlist entry that authorizes the service.
test("a none-mode execution refused on loopback gets the loopback policy diagnostic", () => {
  const stderr = "urllib.error.URLError: <urlopen error [Errno 111] Connection refused>\n";
  const diagnostic = shellFailureDiagnostic(1, stderr, "bubblewrap", { networkPolicy: "none" });
  assert.equal(diagnostic?.code, "SANDBOX_LOOPBACK_REFUSED");
  assert.match(diagnostic?.instruction ?? "", /sandbox network access is disabled/i);
  assert.match(diagnostic?.instruction ?? "", /127\.0\.0\.1/);
  assert.match(diagnostic?.instruction ?? "", /allowed domains/i);
});

test("the loopback diagnostic requires a loopback-shaped refusal under none mode", () => {
  // Without the loopback wording it is an ordinary failure.
  assert.equal(
    shellFailureDiagnostic(1, "ModuleNotFoundError: No module named 'PIL'\n", "bubblewrap", { networkPolicy: "none" }),
    undefined,
  );
  // A loopback refusal under an egress-granting policy is the service or the
  // gateway answering, not the sandbox policy: no diagnostic.
  for (const policy of ["domain-allowlist", "open"] as const) {
    assert.equal(
      shellFailureDiagnostic(1, "urllib.error.URLError: <urlopen error [Errno 111] Connection refused>\n", "bubblewrap", { networkPolicy: policy }),
      undefined,
      `policy=${policy}`,
    );
  }
  // Success is not a refusal.
  assert.equal(
    shellFailureDiagnostic(0, "urllib.error.URLError: <urlopen error [Errno 111] Connection refused>\n", "bubblewrap", { networkPolicy: "none" }),
    undefined,
  );
});

test("gh auth failures guide toward run_direct_shell or host HOME accurately (#3160)", () => {
  const notLoggedIn = "To get started with GitHub CLI, please run:  gh auth login\n";
  const noHosts = "You are not logged into any GitHub hosts. To log in, run: gh auth login\n";

  const sandboxed = shellFailureDiagnostic(4, notLoggedIn, "seatbelt");
  assert.equal(sandboxed?.code, "GITHUB_AUTH_REQUIRED");
  assert.equal(sandboxed?.command, "gh");
  assert.match(sandboxed?.instruction ?? "", /run_direct_shell/);
  assert.match(sandboxed?.instruction ?? "", /GH_TOKEN/);

  const bwrap = shellFailureDiagnostic(1, noHosts, "bubblewrap");
  assert.equal(bwrap?.code, "GITHUB_AUTH_REQUIRED");
  assert.match(bwrap?.instruction ?? "", /run_direct_shell/);

  const isolatedHome = shellFailureDiagnostic(4, notLoggedIn, "none", { hostHome: false });
  assert.equal(isolatedHome?.code, "GITHUB_AUTH_REQUIRED");
  assert.match(isolatedHome?.instruction ?? "", /HOME is isolated/);
  assert.match(isolatedHome?.instruction ?? "", /run_direct_shell/);

  const realHome = shellFailureDiagnostic(4, notLoggedIn, "none", { hostHome: true });
  assert.equal(realHome?.code, "GITHUB_AUTH_REQUIRED");
  assert.match(realHome?.instruction ?? "", /using the host HOME/);
  assert.match(realHome?.instruction ?? "", /gh auth login/);

  assert.equal(shellFailureDiagnostic(0, notLoggedIn, "seatbelt"), undefined);
  assert.equal(shellFailureDiagnostic(1, "fatal: repository not found\n", "seatbelt"), undefined);
});

test("gh recovery respects the Runner platform, workspace and credential scope", () => {
  const stderr = "You are not logged into any GitHub hosts. To log in, run: gh auth login";
  const external = shellFailureDiagnostic(1, stderr, "seatbelt", { platform: "darwin", externalWorkspace: true });
  const windows = shellFailureDiagnostic(1, stderr, "none", { platform: "win32" });
  for (const diagnostic of [external, windows]) {
    assert.equal(diagnostic?.code, "GITHUB_AUTH_REQUIRED");
    assert.match(diagnostic.instruction, /GH_TOKEN/);
    assert.doesNotMatch(diagnostic.instruction, /request_direct_execution|run_direct_shell|unsandboxed host mode/);
  }

  const remote = shellFailureDiagnostic(1, stderr, "bubblewrap", { platform: "linux", remoteRunner: true });
  assert.equal(remote?.code, "GITHUB_AUTH_REQUIRED");
  assert.match(remote.instruction, /remote Runner/);
  assert.doesNotMatch(remote.instruction, /GH_TOKEN|Settings ->/);

  const mac = shellFailureDiagnostic(1, stderr, "seatbelt", { platform: "darwin" });
  assert.equal(mac?.code, "GITHUB_AUTH_REQUIRED");
  assert.match(mac.instruction, /request_direct_execution.*exact command and cwd.*after approval.*run_direct_shell/);
  assert.doesNotMatch(mac.instruction, /\/usr\/bin:\/bin|Homebrew|absolute path to gh/i);
});

test("generic OAuth errors do not suggest GitHub credentials or host execution", () => {
  assert.equal(shellFailureDiagnostic(1, "my-calendar: no oauth token found for calendar", "seatbelt"), undefined);
});
