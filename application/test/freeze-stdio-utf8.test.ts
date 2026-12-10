// PR-time signal for the frozen entry's UTF-8 stdio block (bot finding F5).
//
// WHY THIS FILE EXISTS: the block in scripts/freeze/sd_exec_entry.py ships
// inside BOTH frozen exes (sd-jw.spec / sd-services.spec), so it changes what a
// Windows user gets on first launch. Nothing in the repo's automated checks
// referenced it: delete the block and `py_compile` still passes and every
// PR-time job stays green. The only watchdog was the new Windows smoke, which
// runs on the daily/release profile and is SKIPPED for a PR — so a regression
// would cost 300 s of startup budget in a nightly before anyone saw why.
//
// WHY AST EXTRACTION: importing sd_exec_entry.py for real is not an option. Its
// static import surface pulls the whole jw/services tree
// (`from jiuwenswarm.start_services import main as _e_start`, ...), which does
// not exist on a dev box or a PR runner. The block itself is pure stdlib and
// sits ABOVE that surface, so it is extracted by source position and executed
// in a child process — which is the same thing the frozen bootloader does with
// it, minus the tree.
//
// The cases below are the ones that were verified by hand on the original head;
// this file makes them repeatable.
import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const SCRIPTS = join(dirname(fileURLToPath(import.meta.url)), "..", "scripts");
const ENTRY = join(SCRIPTS, "freeze", "sd_exec_entry.py");
const src = readFileSync(ENTRY, "utf8");

/** The block's source, from its marker comment to the end of its loop.
 *
 * Located by MARKER, not by line number, so an unrelated edit above it does not
 * silently re-point the extraction at different code. The block ends where the
 * next column-0 statement begins (`import os as _os`), which is the boundary
 * that matters: everything from the marker to there is the block plus its own
 * comment, and nothing after it belongs.
 */
function blockSource(): string {
  const start = src.indexOf("# [SD-D3 4b] Frozen stdio encoding.");
  assert.ok(start > 0, "the [SD-D3 4b] marker must exist — it is how this test finds the block");
  const end = src.indexOf("\nimport os as _os", start);
  assert.ok(end > start, "the block must be followed by the SD_EXEC_TREE lookup — its end anchor");
  return src.slice(start, end);
}

/** Run a child python that executes the real block, then the given probe body. */
function runChild(body: string, env: Record<string, string> = {}) {
  const dir = mkdtempSync(join(tmpdir(), "sd-stdio."));
  try {
    const file = join(dir, "child.py");
    // `import sys` first: the block reconfigures sys.stdout/sys.stderr and the
    // extracted text does not carry its own imports.
    writeFileSync(file, `import sys\n${body}\n`, "utf8");
    const res = spawnSync("python", [file], {
      encoding: "utf8",
      env: { ...process.env, ...env },
    });
    return res;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const PRINT_CJK = 'print("\\u5c06\\u4f7f\\u7528\\u8bed\\u8a00")';
const PRINT_ASCII = 'print(\'{"jsonrpc":"2.0","id":1,"result":{}}\')';

// ---------------------------------------------------------------------------
// 1. the block is where it has to be
// ---------------------------------------------------------------------------

test("the UTF-8 stdio block runs BEFORE the static import surface", () => {
  const blockIdx = src.indexOf("# [SD-D3 4b] Frozen stdio encoding.");
  const importIdx = src.indexOf("from jiuwenswarm.start_services import main as _e_start");
  assert.ok(blockIdx > 0, "the block exists");
  assert.ok(importIdx > 0, "the static import surface exists");
  // Those imports execute third-party module bodies, and a module-level print
  // must not be what decides whether the exe starts.
  assert.ok(
    blockIdx < importIdx,
    "the reconfigure must precede the static imports — a module-level print in a third-party body would otherwise pre-empt it",
  );
});

test("the block still reconfigures BOTH streams to utf-8", () => {
  const block = blockSource();
  assert.match(block, /for _stream in \(sys\.stdout, sys\.stderr\)/, "both streams, not just stdout");
  assert.match(block, /encoding="utf-8"/, "utf-8, the superset of every code page we would otherwise get");
  assert.match(block, /errors="backslashreplace"/, "a lone surrogate must not be fatal");
});

// ---------------------------------------------------------------------------
// 2. it actually fixes the crash it exists for
// ---------------------------------------------------------------------------

test("the block makes a non-ASCII print survive a cp1252 stdout", () => {
  const dir = mkdtempSync(join(tmpdir(), "sd-stdio-probe."));
  try {
    const file = join(dir, "child.py");
    writeFileSync(file, `import sys\n${blockSource()}\n${PRINT_CJK}\n`, "utf8");
    // PYTHONIOENCODING is what a NON-frozen interpreter obeys; a frozen exe
    // ignores PYTHON* entirely, which is why the block is the only fix. Forcing
    // cp1252 here reproduces the packaged app's default stdout encoding.
    const res = spawnSync("python", [file], {
      encoding: "utf8",
      env: { ...process.env, PYTHONIOENCODING: "cp1252" },
    });
    assert.equal(res.status, 0, `the child must not crash (stderr: ${res.stderr})`);
    assert.ok(
      !/UnicodeEncodeError/.test(res.stderr),
      `the cp1252 crash this block exists for must be gone (stderr: ${res.stderr})`,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("without the block the same print DOES crash — the test can tell the two apart", () => {
  // Guards the case above against passing for the wrong reason: if a future
  // python defaulted stdout to utf-8 everywhere, the assertion above would be
  // vacuous and this block would look tested while testing nothing.
  const dir = mkdtempSync(join(tmpdir(), "sd-stdio-neg."));
  try {
    const file = join(dir, "child.py");
    writeFileSync(file, `import sys\n${PRINT_CJK}\n`, "utf8");
    const res = spawnSync("python", [file], {
      encoding: "utf8",
      env: { ...process.env, PYTHONIOENCODING: "cp1252" },
    });
    assert.notEqual(res.status, 0, "the unpatched child must fail under cp1252");
    assert.match(res.stderr, /UnicodeEncodeError/, "and it must fail the way the packaged app did");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 3. it changes nothing for the ASCII streams the product depends on
// ---------------------------------------------------------------------------

test("an ASCII JSON-RPC line is byte-identical with and without the block", () => {
  // stdio MCP servers speak JSON-RPC on stdout; if the block altered an ASCII
  // line the MCP channel would break in a way no smoke would name.
  const withBlock = runChild(`${blockSource()}\n${PRINT_ASCII}`, { PYTHONIOENCODING: "cp1252" });
  const without = runChild(`${PRINT_ASCII}`, { PYTHONIOENCODING: "cp1252" });
  assert.equal(withBlock.status, 0, `with-block child runs (stderr: ${withBlock.stderr})`);
  assert.equal(without.status, 0, `baseline child runs (stderr: ${without.stderr})`);
  assert.equal(
    withBlock.stdout,
    without.stdout,
    "UTF-8 is a superset of ASCII, so an ASCII-only stream must not change by a single byte",
  );
});

// ---------------------------------------------------------------------------
// 4. fail-open: a stream that refuses reconfiguration must never kill the exe
// ---------------------------------------------------------------------------

test("fail-open: a stream without reconfigure, one that raises, a closed one, and the same object twice", () => {
  // Each shape is something the frozen runtime can hand back. None of them may
  // be the reason the exe fails to start.
  const cases = [
    ["no reconfigure attribute", "class S:\n    def write(self, s): pass\n    def flush(self): pass\nsys.stdout = S()\nsys.stderr = S()"],
    ["reconfigure raises", "class S:\n    def write(self, s): pass\n    def flush(self): pass\n    def reconfigure(self, **kw): raise RuntimeError('nope')\nsys.stdout = S()\nsys.stderr = S()"],
    ["closed stream", "sys.stdout.close()\nsys.stderr.close()"],
    ["both streams the same object", "class S:\n    def write(self, s): pass\n    def flush(self): pass\n    def reconfigure(self, **kw): pass\n_s = S()\nsys.stdout = _s\nsys.stderr = _s"],
  ];
  for (const [label, setup] of cases) {
    const dir = mkdtempSync(join(tmpdir(), "sd-stdio-open."));
    try {
      const file = join(dir, "child.py");
      writeFileSync(file, `import sys\n${setup}\n${blockSource()}\nimport os\nos.write(2, b"SURVIVED\\n")\n`, "utf8");
      const res = spawnSync("python", [file], { encoding: "utf8" });
      assert.equal(res.status, 0, `${label}: the exe must still start (stderr: ${res.stderr})`);
      assert.match(res.stderr, /SURVIVED/, `${label}: execution must continue past the block`);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

// ---------------------------------------------------------------------------
// 5. the file itself stays importable/compilable
// ---------------------------------------------------------------------------

test("sd_exec_entry.py compiles clean", () => {
  const res = spawnSync("python", ["-m", "py_compile", ENTRY], { encoding: "utf8" });
  assert.equal(res.status, 0, `py_compile must pass (stderr: ${res.stderr})`);
});
