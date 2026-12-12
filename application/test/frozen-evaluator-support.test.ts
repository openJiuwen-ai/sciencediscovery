// Packaging-time signal for the frozen dispatcher's data-only
// `evaluator-support` entry (issue #2469). Like freeze-stdio-utf8.test.ts this
// file runs in the application suite, i.e. the windows-desktop job
// (`pnpm --dir application test`) and the macOS packaging build
// (`build-mac.sh` step 1) -- not in the PR-time UT/ST slices.
//
// WHY IT EXISTS: skills/evolve-design tells the agent to stage
// evaluator_support.py next to its evaluator before rehearsing the per-call
// deadline. In the packaged app the module only exists inside the frozen
// sd-services exe, whose PYZ copy is not a file on disk, so the old
// `shutil.copy(sciencediscovery_evolve.evaluator_support.__file__, '.')`
// instruction can never work there. The fix is a data-only dispatcher entry
// plus a `datas` copy of the source in sd-services.spec. Nothing else in the
// repo watches either half: delete the `datas` line and py_compile still
// passes, every CI job stays green, and the failure reappears only in a real
// installer run (the existing `freeze-*.test.ts` files are here for exactly
// that reason).
//
// The frozen case is simulated, not built: a payload directory plays the role
// of _MEIPASS, `sys._MEIPASS` is set in a child python, and the dispatcher is
// executed with runpy -- the same entry point the bootloader uses, minus the
// bootloader. That is enough to prove the entry reads the staged data file
// rather than `evaluator_support.__file__`, which is the one property a real
// build would add.
import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join } from "node:path";
import { fileURLToPath } from "node:url";

const APP = join(dirname(fileURLToPath(import.meta.url)), "..");
const ENTRY = join(APP, "scripts", "freeze", "sd_exec_entry.py");
const SPEC = join(APP, "scripts", "freeze", "sd-services.spec");
const REPO = join(APP, "..");
const SOURCE = join(REPO, "services", "evolve", "src", "sciencediscovery_evolve", "evaluator_support.py");

const src = readFileSync(ENTRY, "utf8");

/** Interpreter probe, same order every python-spawning test in this repo uses:
 * SCIENCE_TEST_PYTHON (the tagged runner's pin) -> python3 -> python. A bare
 * `python` alone is the spelling macOS commonly lacks. */
const PY = [process.env.SCIENCE_TEST_PYTHON, "python3", "python"]
  .filter((c): c is string => Boolean(c))
  .find((c) => spawnSync(c, ["-c", "pass"], { encoding: "utf8" }).status === 0);

const NO_PY = "no interpreter on PATH (SCIENCE_TEST_PYTHON / python3 / python)";

/** sha256 of a file's bytes -- the comparison the issue's acceptance is about. */
function sha256(path: string): string {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

/** Run the dispatcher unfrozen: a bare checkout must be enough (that is the
 * whole point of dispatching this entry above the static import surface). */
function runEntry(args: string[]) {
  return spawnSync(PY as string, [ENTRY, ...args], { encoding: "utf8" });
}

/** A scratch directory outside the checkout, removed even when an assert throws. */
function scratch(t: { after: (fn: () => void) => void }, name: string): string {
  const dir = mkdtempSync(join(tmpdir(), `sd-es-${name}.`));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

// ---------------------------------------------------------------------------
// 1. the entry is wired into the dispatcher
// ---------------------------------------------------------------------------

test("the services entry table lists evaluator-support, and the usage names both flags", () => {
  // Parsed from the literal rather than imported: importing sd_exec_entry.py
  // executes the tree-specific static import surface, which needs the whole
  // frozen tree. The table is stdlib data, so a source read is sound.
  const start = src.indexOf("_SERVICES_ENTRIES = {");
  assert.ok(start > 0, "the services entry table must exist");
  const end = src.indexOf("\n}", start);
  assert.ok(end > start, "the services entry table must be a brace-delimited literal");
  assert.match(
    src.slice(start, end),
    /"evaluator-support":/,
    "evaluator-support must be a services entry -- the exe cannot dispatch a name it does not list",
  );

  const usageStart = src.indexOf("_EVALUATOR_SUPPORT_USAGE = (");
  assert.ok(usageStart > 0, "the entry must carry a usage string");
  const usage = src.slice(usageStart, src.indexOf(")\n", usageStart));
  assert.match(usage, /evaluator-support --copy-to <dir>/, "--copy-to must be documented");
  assert.match(usage, /--print-path/, "--print-path must be documented");

  // Placement: the handler has to precede the static import surface, or the
  // contract's own verification command dies on a checkout with no sd packages.
  const handlerIdx = src.indexOf('if __name__ == "__main__" and sys.argv[1:2] == [_EVALUATOR_SUPPORT_ENTRY]');
  const importIdx = src.indexOf("from sciencediscovery_evolve.server import main as _e_evolve");
  assert.ok(handlerIdx > 0, "the entry must dispatch itself at module level");
  assert.ok(importIdx > 0, "the services static import surface must still exist");
  assert.ok(
    handlerIdx < importIdx,
    "the data-only entry must dispatch BEFORE the static import surface, or it cannot run on a bare checkout",
  );
});

test("the unknown-entry exit code is still 3 and no-args is still 2", () => {
  // Criterion 4 of the issue is "existing behavior unchanged": the dispatcher
  // has always exited 3 for an unknown entry (the issue text says 2 -- it is
  // describing intent, not the shipped code) and 2 for a usage error.
  assert.match(src, /_die\(3, f"unknown entry \{entry!r\}/, "unknown entry must keep exit 3");
  assert.match(src, /_die\(2, f"usage: \{sys\.argv\[0\]\} <entry>/, "no args must keep exit 2");
});

// ---------------------------------------------------------------------------
// 2. unfrozen: the copy is byte-identical to the repo source
// ---------------------------------------------------------------------------

test("--copy-to writes evaluator_support.py with the source's exact bytes", (t) => {
  if (!PY) { t.skip(NO_PY); return; }
  const out = scratch(t, "copy");
  const res = runEntry(["evaluator-support", "--copy-to", out]);
  assert.equal(res.status, 0, `--copy-to must succeed (stderr: ${res.stderr})`);

  const copy = join(out, "evaluator_support.py");
  assert.equal(
    readFileSync(copy).toString("hex"),
    readFileSync(SOURCE).toString("hex"),
    "the copied file must be the source itself, not a re-rendered or truncated version",
  );
  assert.equal(sha256(copy), sha256(SOURCE), "sha256(copy) must equal sha256(source)");
});

test("--copy-to replaces an existing file instead of failing or appending", (t) => {
  if (!PY) { t.skip(NO_PY); return; }
  const out = scratch(t, "overwrite");
  const copy = join(out, "evaluator_support.py");
  writeFileSync(copy, "raise SystemExit('stale copy from an earlier rehearsal')\n", "utf8");

  const res = runEntry(["evaluator-support", "--copy-to", out]);
  assert.equal(res.status, 0, `overwriting must succeed (stderr: ${res.stderr})`);
  assert.equal(sha256(copy), sha256(SOURCE), "a pre-existing destination must be replaced by the source bytes");
});

test("--copy-to creates a missing destination directory", (t) => {
  if (!PY) { t.skip(NO_PY); return; }
  const out = join(scratch(t, "mkdir"), "nested", "deeper");
  const res = runEntry(["evaluator-support", "--copy-to", out]);
  assert.equal(res.status, 0, `parents must be created (stderr: ${res.stderr})`);
  assert.equal(sha256(join(out, "evaluator_support.py")), sha256(SOURCE));
});

test("--print-path prints the absolute source path it would copy", (t) => {
  if (!PY) { t.skip(NO_PY); return; }
  const res = runEntry(["evaluator-support", "--print-path"]);
  assert.equal(res.status, 0, `--print-path must succeed (stderr: ${res.stderr})`);
  const lines = res.stdout.trim().split(/\r?\n/);
  assert.equal(lines.length, 1, `exactly one line of output (got ${JSON.stringify(res.stdout)})`);
  assert.ok(isAbsolute(lines[0]), `the printed path must be absolute (got ${lines[0]})`);
  assert.equal(sha256(lines[0]), sha256(SOURCE), "it must name the file --copy-to would hand over");
});

// ---------------------------------------------------------------------------
// 3. errors are one `sd-entry:` line, never a traceback
// ---------------------------------------------------------------------------

test("no flag and an unknown flag exit with usage, `sd-entry:` and no traceback", (t) => {
  if (!PY) { t.skip(NO_PY); return; }
  for (const args of [
    ["evaluator-support"],
    ["evaluator-support", "--nope"],
    ["evaluator-support", "--copy-to"],
    ["evaluator-support", "--copy-to", "a", "--print-path"],
  ]) {
    const res = runEntry(args);
    assert.notEqual(res.status, 0, `${JSON.stringify(args)} must fail`);
    assert.equal(res.status, 2, `${JSON.stringify(args)} is a caller mistake: usage exit 2`);
    assert.match(res.stderr, /sd-entry: usage: /, `${JSON.stringify(args)} must name the usage`);
    assert.match(res.stderr, /evaluator-support --copy-to <dir>/, `${JSON.stringify(args)} must show the entry's usage`);
    assert.ok(
      !/Traceback/.test(res.stderr),
      `${JSON.stringify(args)} must not leak a traceback: ${res.stderr}`,
    );
  }
});

test("an unwritable destination exits non-zero with `sd-entry:` and no traceback", (t) => {
  if (!PY) { t.skip(NO_PY); return; }
  // A regular file where a directory is expected: deterministic as root, where
  // a chmod-based "unwritable directory" check would not be.
  const dir = scratch(t, "baddest");
  const notADir = join(dir, "not-a-dir");
  writeFileSync(notADir, "occupied\n", "utf8");
  const res = runEntry(["evaluator-support", "--copy-to", notADir]);
  assert.notEqual(res.status, 0, "writing into a regular file must fail");
  assert.match(res.stderr, /sd-entry: evaluator-support: cannot create /, "the error must name the entry and the target");
  assert.ok(!/Traceback/.test(res.stderr), `no traceback: ${res.stderr}`);
});

// ---------------------------------------------------------------------------
// 4. frozen: the source comes from sys._MEIPASS, not from the PYZ
// ---------------------------------------------------------------------------

test("frozen (_MEIPASS) serves the staged data file, not evaluator_support.__file__", (t) => {
  if (!PY) { t.skip(NO_PY); return; }
  // A real build cannot be produced here (it needs the sd-services venv and a
  // PyInstaller pass), so the one property that matters is simulated: a payload
  // directory holds a SENTINEL evaluator_support.py, sys._MEIPASS points at it,
  // and the dispatcher is run through runpy exactly like the bootloader runs
  // its entry script. Sentinel bytes prove the frozen branch reads the data
  // copy; a lookup through the module would find nothing on disk at all.
  const dir = scratch(t, "frozen");
  const payload = join(dir, "payload");
  mkdirSync(join(payload, "sciencediscovery_evolve"), { recursive: true });
  const staged = join(payload, "sciencediscovery_evolve", "evaluator_support.py");
  const sentinel = "# frozen payload copy (test sentinel)\nSENTINEL = 'from-_MEIPASS'\n";
  writeFileSync(staged, sentinel, "utf8");

  const out = join(dir, "out");
  const wrapper = join(dir, "run_frozen.py");
  writeFileSync(
    wrapper,
    [
      "import runpy, sys",
      `sys._MEIPASS = ${JSON.stringify(payload)}`,
      `sys.argv = [${JSON.stringify(ENTRY)}, "evaluator-support", "--copy-to", ${JSON.stringify(out)}]`,
      `runpy.run_path(${JSON.stringify(ENTRY)}, run_name="__main__")`,
      "",
    ].join("\n"),
    "utf8",
  );
  const res = spawnSync(PY as string, [wrapper], { encoding: "utf8" });
  assert.equal(res.status, 0, `the frozen-shaped run must succeed (stderr: ${res.stderr})`);
  assert.equal(
    readFileSync(join(out, "evaluator_support.py"), "utf8"),
    sentinel,
    "the frozen entry must copy the _MEIPASS data file, not the repo source or a PYZ path",
  );

  // --print-path must name the same payload file, so a caller can inspect what
  // the exe carries without writing anything.
  const pathWrapper = join(dir, "print_frozen.py");
  writeFileSync(
    pathWrapper,
    [
      "import runpy, sys",
      `sys._MEIPASS = ${JSON.stringify(payload)}`,
      `sys.argv = [${JSON.stringify(ENTRY)}, "evaluator-support", "--print-path"]`,
      `runpy.run_path(${JSON.stringify(ENTRY)}, run_name="__main__")`,
      "",
    ].join("\n"),
    "utf8",
  );
  const printed = spawnSync(PY as string, [pathWrapper], { encoding: "utf8" });
  assert.equal(printed.status, 0, `the frozen --print-path must succeed (stderr: ${printed.stderr})`);
  assert.equal(
    printed.stdout.trim(),
    staged,
    "the printed path must be the staged data file under _MEIPASS",
  );
});

test("a frozen payload without the staged file fails with `sd-entry:`, not a traceback", (t) => {
  if (!PY) { t.skip(NO_PY); return; }
  // The spec entry is what puts the file there; if it ever stops doing that,
  // the exe must say so instead of failing deep inside an agent's rehearsal.
  const dir = scratch(t, "frozen-missing");
  const payload = join(dir, "payload");
  mkdirSync(payload, { recursive: true });
  const wrapper = join(dir, "run_frozen.py");
  writeFileSync(
    wrapper,
    [
      "import runpy, sys",
      `sys._MEIPASS = ${JSON.stringify(payload)}`,
      `sys.argv = [${JSON.stringify(ENTRY)}, "evaluator-support", "--copy-to", ${JSON.stringify(join(dir, "out"))}]`,
      `runpy.run_path(${JSON.stringify(ENTRY)}, run_name="__main__")`,
      "",
    ].join("\n"),
    "utf8",
  );
  const res = spawnSync(PY as string, [wrapper], { encoding: "utf8" });
  assert.notEqual(res.status, 0, "a missing payload file must fail");
  assert.match(res.stderr, /sd-entry: evaluator-support: no readable source at /, "the error must name the entry and the missing path");
  assert.match(res.stderr, /evaluator_support\.py/, "the error must name the missing file");
  assert.ok(!/Traceback/.test(res.stderr), `no traceback: ${res.stderr}`);
});

// ---------------------------------------------------------------------------
// 5. the spec ships that file as data, and nothing was widened
// ---------------------------------------------------------------------------

test("sd-services.spec stages evaluator_support.py under sciencediscovery_evolve", () => {
  const spec = readFileSync(SPEC, "utf8");
  assert.match(
    spec,
    /"services",\s*"evolve",\s*"src",\s*"sciencediscovery_evolve",\s*"evaluator_support\.py"/,
    "the spec must name the evolve source file (frozen, nothing else can supply it)",
  );
  assert.match(
    spec,
    /datas \+= \[\(_evaluator_support, "sciencediscovery_evolve"\)\]/,
    'the destination must be the sciencediscovery_evolve DIRECTORY -- that is the _MEIPASS path the entry and script_domain.py read',
  );
  // The module was already collected into the PYZ; this change is about the
  // readable source only, so the sweep must stay exactly as it was.
  assert.match(
    spec,
    /for pkg in \(\s*"sciencediscovery_evolve",/,
    'the first-party sweep must still name sciencediscovery_evolve -- the change is about the readable source, not the collected modules',
  );
  assert.match(
    spec,
    /mods = collect_submodules\(pkg\)/,
    "the collect_submodules sweep itself must not be narrowed or removed",
  );
});
