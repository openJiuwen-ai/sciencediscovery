// Freeze-build guards (2026-12-08 Windows packaging from a deep checkout).
//
// Two defects, both reproduced on real runs before the fix existed:
//
// 1. The deepest jw file needs <checkout> + 57 + 155 + 1 chars of path. A
//    47-char checkout ran the whole 40-minute dist stage and then died in
//    PyInstaller's COLLECT with FileNotFoundError on a file that existed.
//    Nothing checked this up front; the A5 gate budgets the INSTALLED tree.
//    git's core.longpaths is irrelevant because PyInstaller writes via
//    Python's open().
//
// 2. The failure was invisible: assemble kept the FIRST 4000 chars of the
//    child's output, which were all jw INFO lines ("Registered parser ...").
//    The Python traceback is the LAST thing printed.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import {
  FREEZE_JW_DEEPEST_REL, FREEZE_JW_PREFIX, MAX_PATH_USABLE,
  checkoutPathVerdict, failureDetail, maxCheckoutRootLength,
} from "../scripts/lib/freeze-build-guards.mjs";

const SCRIPTS = join(dirname(fileURLToPath(import.meta.url)), "..", "scripts");

// ---------------------------------------------------------------------------
// 1. Checkout path budget
// ---------------------------------------------------------------------------

test("the budget is derived from the measured pieces, not a saved constant", () => {
  // 259 usable, then "<root>\<prefix>\<deepest>": two separators.
  assert.equal(maxCheckoutRootLength(), MAX_PATH_USABLE - 1 - FREEZE_JW_PREFIX.length - 1 - FREEZE_JW_DEEPEST_REL);
  assert.equal(maxCheckoutRootLength(), 45);
});

test("the measured numbers reproduce the two real 2026-12-08 packaging runs", () => {
  // Each is a checkout that was actually packaged from; the expected outcome
  // is what happened.
  const runs = [
    // D:\sdpkg\sciencediscovery — the dist stage succeeded.
    { root: "D:\\sdpkg\\sciencediscovery", ok: true },
    // D:\CodeFile\sd-pyinstaller-pkg\sciencediscovery — failed in COLLECT
    // with FileNotFoundError on a 261-char path.
    { root: "D:\\CodeFile\\sd-pyinstaller-pkg\\sciencediscovery", ok: false },
  ];
  for (const { root, ok } of runs) {
    const verdict = checkoutPathVerdict(root.length);
    assert.equal(!verdict.blocking, ok, `${root} (${root.length} chars)`);
  }
});

test("the checkouts people are likely to use fit the budget", () => {
  // These were not packaged from for this change. Each is a path a user or CI
  // lands on by default, and the budget has to let it through.
  const roots = [
    // D:\a\sciencediscovery\sciencediscovery — the GitHub windows-latest default.
    "D:\\a\\sciencediscovery\\sciencediscovery",
    // E:\package\sd-0.4.0 — the example in package-sd-windows.sh's header.
    "E:\\package\\sd-0.4.0",
  ];
  for (const root of roots) {
    const verdict = checkoutPathVerdict(root.length);
    assert.equal(verdict.blocking, false, `${root} (${root.length} chars)`);
    assert.ok(verdict.headroom > 0, `${root} should have headroom`);
  }
});

test("the failing checkout is over by exactly the observed amount", () => {
  // The real failure message named a 261-char path; 259 is the last usable one.
  const root = "D:\\CodeFile\\sd-pyinstaller-pkg\\sciencediscovery";
  const absolute = root.length + 1 + FREEZE_JW_PREFIX.length + 1 + FREEZE_JW_DEEPEST_REL;
  assert.equal(absolute, 261);
  assert.equal(MAX_PATH_USABLE, 259);
});

test("the boundary is inclusive: 45 passes, 46 blocks", () => {
  assert.equal(checkoutPathVerdict(45).blocking, false);
  assert.equal(checkoutPathVerdict(45).over, false);
  assert.equal(checkoutPathVerdict(46).over, true);
  assert.equal(checkoutPathVerdict(46).blocking, true);
});

test("headroom is reported so the preflight can show how close a checkout is", () => {
  assert.equal(checkoutPathVerdict(38).headroom, 7);   // the CI default
  assert.equal(checkoutPathVerdict(45).headroom, 0);
  assert.equal(checkoutPathVerdict(47).headroom, -2);  // the checkout that failed
});

test("LongPathsEnabled turns a blocking verdict into an advisory one", () => {
  // With the switch on Python is not bound to 260, so the same checkout that
  // blocked before must not block now — but it is still reported as over.
  const capped = checkoutPathVerdict(48);
  const lifted = checkoutPathVerdict(48, { longPathsEnabled: true });
  assert.equal(capped.blocking, true);
  assert.equal(lifted.blocking, false);
  assert.equal(lifted.over, true);
});

// ---------------------------------------------------------------------------
// 2. Failure excerpt keeps the tail
// ---------------------------------------------------------------------------

/** A child that printed `info` INFO lines and then died with `tail`. */
function failedChild(infoLines, tail) {
  const stdout = Array.from({ length: infoLines }, (_, i) => `2026-12-08 16:12:11 | common | INFO | Registered parser ${i} for .png\n`).join("");
  return { stdout: Buffer.from(stdout, "utf8"), stderr: Buffer.from(tail, "utf8"), message: "Command failed" };
}

test("a short output is kept whole", () => {
  const error = { stdout: Buffer.from("a\n"), stderr: Buffer.from("b\n") };
  assert.equal(failureDetail(error), "a\nb\n");
});

test("the traceback at the end survives when INFO lines fill the stream", () => {
  // The real failure: jw INFO lines, then "Traceback ... FileNotFoundError"
  // naming a 261-char path. With a head-only excerpt the last visible line
  // was a truncated "Regist" and the error was nowhere in the log.
  const traceback = "Traceback (most recent call last):\n"
    + "  File \"...\\shutil.py\", line 262, in copyfile\n"
    + "FileNotFoundError: [Errno 2] No such file or directory: 'D:\\\\...\\\\basic-information.aet.md'";
  const detail = failureDetail(failedChild(400, traceback));
  assert.ok(detail.endsWith(traceback), "excerpt must end with the traceback");
  assert.ok(detail.includes("FileNotFoundError"));
  assert.ok(detail.includes("[... ") && detail.includes(" chars omitted ...]"));
  assert.ok(detail.length <= 4000 + 80, `excerpt stays near the budget (got ${detail.length})`);
});

test("the old head-only excerpt would have hidden the traceback", () => {
  // Guards the guard: proves the fixture really reproduces the original
  // symptom, so the test above cannot pass on a fixture that never had the
  // problem. This is the exact expression assemble used before.
  const traceback = "FileNotFoundError: [Errno 2] No such file or directory";
  const error = failedChild(400, traceback);
  const old = ((error.stdout.toString()) + (error.stderr.toString())).slice(0, 4000);
  assert.equal(old.includes(traceback), false);
});

test("a short head is kept so the reader can tell which run it was", () => {
  const detail = failureDetail(failedChild(400, "boom"));
  assert.ok(detail.startsWith("2026-12-08 16:12:11 | common | INFO | Registered parser 0"), "head is present");
});

test("stderr-only failures (no stdout) are reported", () => {
  const error = { stdout: undefined, stderr: Buffer.from("No module named PyInstaller"), message: "x" };
  assert.equal(failureDetail(error), "No module named PyInstaller");
});

test("an empty stderr does not hide the error message", () => {
  // execFileSync fails with stderr as an EMPTY Buffer when the child dies
  // before printing; the exit code and command live in error.message. The
  // old `stderr ?? message` fell through to "" here and lost that text.
  const error = { stdout: Buffer.from(""), stderr: Buffer.from(""), message: "Command failed: python -m PyInstaller" };
  assert.equal(failureDetail(error), "Command failed: python -m PyInstaller");
});

test("a child with neither stream falls back to the error message", () => {
  assert.equal(failureDetail({ message: "spawn ENOENT" }), "spawn ENOENT");
  // Nothing at all: must not throw, and must still produce a non-empty line.
  assert.ok(failureDetail({}).length > 0);
});

// ---------------------------------------------------------------------------
// 3. Wiring: assemble must use the shared helpers, not a private copy
// ---------------------------------------------------------------------------

test("assemble imports failureDetail from the shared module and no longer slices the head", () => {
  const source = readFileSync(join(SCRIPTS, "assemble-backend.mjs"), "utf8");
  assert.match(source, /import \{ failureDetail \} from "\.\/lib\/freeze-build-guards\.mjs";/);
  // W10: the bytecode precompile joined the two freeze builds. It runs with
  // stdio: "pipe", so execFileSync's message is a bare "Command failed: ..."
  // and the Python traceback — which names the file and the reason — was never
  // printed. The 2026-12-14 run died this way after 40 minutes of dist with
  // only "Command failed" in the output.
  assert.equal((source.match(/failureDetail\(error\)/g) ?? []).length, 4);
  // The defect itself: a head-only slice of the child's output.
  assert.doesNotMatch(source, /detail\.slice\(0, 4000\)/);
});

test("W10: the bytecode precompile reports the child's output, not just error.message", () => {
  const source = readFileSync(join(SCRIPTS, "assemble-backend.mjs"), "utf8");
  // The precompile's catch block must not fall back to error.message alone.
  const block = source.slice(source.indexOf("bytecode precompile FAILED"));
  const catchRegion = block.slice(0, block.indexOf("Belt and suspenders"));
  assert.doesNotMatch(catchRegion, /FAILED for \$\{label\}: \$\{error\.message\}/,
    "error.message is only the execFileSync wrapper line — the traceback lives in the piped streams");
  assert.match(catchRegion, /failureDetail\(error\)/,
    "both the jw hard failure and the soft warning must show the child's output");
});

test("the Windows packaging preflight reads the budget from this module instead of hard-coding it", async () => {
  const repoRoot = join(SCRIPTS, "..", "..");
  const script = readFileSync(join(repoRoot, "scripts", "package-sd-windows.sh"), "utf8");
  // The preflight must ask this module for the limit, so a deeper jw tree
  // (a larger FREEZE_JW_DEEPEST_REL) moves the limit in both places at once.
  // It used to build the specifier from a bare `cygpath -m` path (D:/...),
  // which Node's ESM loader rejects on Windows with
  // ERR_UNSUPPORTED_ESM_URL_SCHEME: the leading `D:` reads as a URL scheme.
  // The failure was then swallowed by `|| echo 45`, so the preflight ran on
  // the literal and never on this module.
  assert.match(script, /pathToFileURL\(process\.argv\[1\]\)\.href/);
  assert.doesNotMatch(script, /from '\$\(cygpath -m "\$REPO"\)/);
  // Reading the limit must not fall back to a written-down number.
  assert.doesNotMatch(script, /\|\| echo 45/);
  // The old preflight line read `pass "core.longpaths" "true"`, which suggested
  // long paths were handled; git's switch does not govern Python's open().
  assert.doesNotMatch(script, /pass "core\.longpaths" "true"\n/);
  // A blocking verdict must be reachable: the preflight has a `bad` branch.
  assert.match(script, /bad "仓库路径长度"/);
  // Prove the lookup works the way the preflight does it: a child Node process
  // importing this file through a file:// URL, on any platform.
  const modulePath = join(SCRIPTS, "lib", "freeze-build-guards.mjs");
  const program = [
    "import { pathToFileURL } from 'node:url';",
    "const { maxCheckoutRootLength } = await import(pathToFileURL(process.argv[1]).href);",
    "process.stdout.write(String(maxCheckoutRootLength()));",
  ].join(" ");
  const { execFileSync } = await import("node:child_process");
  const out = execFileSync(
    process.execPath, ["--input-type=module", "-e", program, "--", modulePath],
    { encoding: "utf8" },
  ).trim();
  assert.equal(Number(out), maxCheckoutRootLength());
});
