// Bytecode path limits for the assemble precompile step.
//
// Same layering convention as lib/assemble-platform.mjs: the arithmetic lives
// ONLY here (pure) and assemble-backend.mjs consumes it at one call site, so
// it can be tested without running a 40-minute build.
//
// Why this exists: `compileall` exits 1 if ANY file fails, and one over-long
// path is enough to fail the whole precompile. The files that cannot be
// written have to be left out of the request, which means the predicate has
// to measure exactly what the interpreter will write.

/** Windows' limit on a full path, in UTF-16 code units. Other platforms have
 *  no path limit of this kind (POSIX allows thousands of bytes). */
export const WINDOWS_PATH_LIMIT = 260;

/** The limit every platform shares: one NAME (the last path component) may
 *  not exceed this many bytes. It is a file-system rule rather than an OS
 *  one; the temporary name py_compile writes is a single component and is
 *  what comes closest to it. */
export const NAME_LIMIT_BYTES = 255;

/** Upper bound on the temporary suffix `py_compile` appends.
 *
 *  py_compile writes through `importlib._bootstrap_external._write_atomic`,
 *  which creates `f"{path}.{id(path)}"` and renames it afterwards. `id()` is
 *  a pointer, so on 64-bit CPython it prints at most 20 decimal digits; add
 *  the separator dot. */
export const PYC_TEMP_SUFFIX_MAX = 1 + 20;

/** The bytecode suffix a normal CPython build uses, derived from the version.
 *
 *  A free-threaded build appends "t" (`cpython-313t`) and a debug build "d",
 *  so this is a FALLBACK. The suffix to trust is the one the interpreter
 *  reports; see pycSuffixFrom. */
export function pycSuffixForVersion(majorMinor) {
  return `.cpython-${String(majorMinor).replace(".", "")}.pyc`;
}

/** Ask the interpreter what it names a compiled file.
 *
 *  Returns the suffix (".cpython-312.pyc") or null when the interpreter
 *  cannot be run or answers something unexpected. Null means "fall back to
 *  the version-derived suffix", never "guess".
 *
 *  `cache_from_source` is the function py_compile itself uses, so a synthetic
 *  source path yields the interpreter's real naming, whatever build it is. */
export function pycSuffixFrom(pythonExe, execFileSyncImpl) {
  let raw;
  try {
    raw = execFileSyncImpl(pythonExe,
      ["-c", "import importlib.util,sys;sys.stdout.write(importlib.util.cache_from_source('/x/y.py'))"],
      { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], windowsHide: true, timeout: 30_000 });
  } catch {
    return null;
  }
  const written = String(raw).trim();
  // Expected: <dir>/__pycache__/<name>.<suffix>. The separator is the host's
  // ("\\" on Windows, "/" elsewhere), so the answer is read from its end: the
  // file name is what follows the last separator, and it has to sit inside a
  // __pycache__ directory next to the synthetic source. Anything else is not
  // an answer to trust.
  const lastSeparator = Math.max(written.lastIndexOf("/"), written.lastIndexOf("\\"));
  const fileName = written.slice(lastSeparator + 1);
  const before = written.slice(0, lastSeparator);
  const cacheSeparator = Math.max(before.lastIndexOf("/"), before.lastIndexOf("\\"));
  if (before.slice(cacheSeparator + 1) !== "__pycache__") return null;
  if (!fileName.startsWith("y.")) return null;
  const suffix = fileName.slice("y".length);
  return /^\.cpython-[0-9a-z]+\.pyc$/.test(suffix) ? suffix : null;
}

/** Byte cost of turning a source path into its `__pycache__` pyc path.
 *
 *  `<dir>/<stem>.py` becomes `<dir>/__pycache__/<stem><suffix>`. The
 *  directory part is shared, so the cost is fixed and independent of depth
 *  and of how the name splits between directory and stem. */
export function pycPathDelta(suffix) {
  return "__pycache__/".length + suffix.length - ".py".length;
}

/** Index just past the last path separator, for either separator. */
function nameStartOf(path) {
  return Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\")) + 1;
}

/** Whether compiling `sourcePath` would write a file that a limit refuses.
 *
 *  Two independent limits, and each platform has its own:
 *   - a full-path limit, which only Windows imposes, in UTF-16 code units
 *     (what the Win32 API counts);
 *   - a name limit, in BYTES, which every file system imposes on the last
 *     component alone. On POSIX this is the one that can bite, because the
 *     temporary name py_compile writes is longer than the final one.
 *
 *  `family` is the dialect family ("win32" | "darwin"); `suffix` is the
 *  interpreter's bytecode suffix. */
export function pycWriteExceedsLimit(sourcePath, { family, suffix }) {
  if (!sourcePath.endsWith(".py")) return false;
  const stem = sourcePath.slice(nameStartOf(sourcePath), -".py".length);
  const fileName = `${stem}${suffix}`;
  const tempName = `${fileName}.${"9".repeat(PYC_TEMP_SUFFIX_MAX - 1)}`;

  if (family === "win32") {
    const directory = sourcePath.slice(0, nameStartOf(sourcePath));
    const finalPath = `${directory}__pycache__\\${fileName}`;
    if (finalPath.length >= WINDOWS_PATH_LIMIT) return true;
    if (finalPath.length + PYC_TEMP_SUFFIX_MAX >= WINDOWS_PATH_LIMIT) return true;
  }

  // The name limits apply everywhere. The final file sits under __pycache__,
  // which is a directory of its own, so only the file's own name counts.
  if (Buffer.byteLength(fileName) > NAME_LIMIT_BYTES) return true;
  return Buffer.byteLength(tempName) > NAME_LIMIT_BYTES;
}

/** The .py files under `target` that cannot be compiled, by walking the tree.
 *
 *  Pure with respect to the file system only through `list`, which takes a
 *  directory and returns its entries ({ name, isDirectory() }); a directory
 *  that cannot be read is treated as empty, as the walk always has. */
export function uncompilablePycFiles(target, { family, suffix, list }) {
  const overlong = [];
  const walk = (current) => {
    let entries;
    try { entries = list(current); } catch { return; }
    for (const entry of entries) {
      const full = `${current}/${entry.name}`;
      if (entry.isDirectory()) { walk(full); continue; }
      if (!entry.name.endsWith(".py")) continue;
      if (pycWriteExceedsLimit(full, { family, suffix })) overlong.push(full);
    }
  };
  walk(target);
  return overlong;
}
