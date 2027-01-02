// Build-time path budget and failure-output excerpts for the freeze builds.
//
// Two gaps found on 2026-12-08 while packaging Windows from a deeper checkout:
//
// 1. PyInstaller's COLLECT step copies the deepest jw file to
//    <repo>/application/build/resources/backend/jw/frozen/sd-jw/sd-jw/<rel>.
//    Windows caps a path at 260 chars (259 usable) and the checkout itself was
//    47 chars long, so the copy died with FileNotFoundError on a file that
//    plainly existed — after the whole 40-minute dist stage had run. Nothing
//    checked this up front. (The A5 gate in assemble-backend.mjs budgets the
//    INSTALLED tree, not the build tree; git's core.longpaths does not help
//    because PyInstaller writes through Python's open().)
//
// 2. The failure was invisible: assemble kept the first 4000 chars of the
//    child's output, and those were all jw INFO lines. The Python traceback is
//    at the END of the stream.
//
// Both numbers below are MEASUREMENTS, not derivations. Re-measure them when
// the payload layout or the jw tree changes (see freezePathBudget).

/** Where the frozen jw onedir is staged, relative to the checkout root. */
export const FREEZE_JW_PREFIX = "application\\build\\resources\\backend\\jw\\frozen\\sd-jw\\sd-jw";

/**
 * Longest path inside the frozen jw onedir, relative to its root. Measured by
 * walking a real onedir on 2026-12-08 (main @ 7c24831c): the deepest entry is
 * jiuwenswarm/agents/harness/code/rails/sdd/design_rail/skills/aet-req-analysis/
 * scripts/_templates/req-analysis/components/basic-information.aet.md.
 */
export const FREEZE_JW_DEEPEST_REL = 155;

/** Windows: a path may be at most 259 chars for the classic Win32 API. */
export const MAX_PATH_USABLE = 259;

/**
 * The longest checkout root that still leaves room for the deepest freeze
 * file. Checked against two real packaging runs: a 25-char checkout succeeded
 * and a 47-char one failed with FileNotFoundError. The GitHub windows-latest
 * default (38 chars) fits with 7 to spare, by arithmetic.
 */
export function maxCheckoutRootLength() {
  return MAX_PATH_USABLE - 1 - FREEZE_JW_PREFIX.length - 1 - FREEZE_JW_DEEPEST_REL;
}

/**
 * Verdict for a checkout root. `longPathsEnabled` means the Windows
 * LongPathsEnabled switch is on, which lifts the cap for Python and makes the
 * budget advisory rather than blocking.
 */
export function checkoutPathVerdict(rootLength, { longPathsEnabled = false } = {}) {
  const max = maxCheckoutRootLength();
  const over = rootLength > max;
  return {
    max,
    over,
    // Only a blocking failure when the cap is actually in force.
    blocking: over && !longPathsEnabled,
    headroom: max - rootLength,
  };
}

/**
 * Excerpt of a failed child process's output, biased to the TAIL. The freeze
 * builds log thousands of jw INFO lines while modules are imported for
 * dependency analysis; the Python traceback is the last thing printed. A
 * head-only excerpt showed none of it, so keep most of the budget for the end
 * and a short head so the reader can tell which run it came from.
 */
export function failureDetail(error, budget = 4000) {
  // Each stream contributes when it is present AND non-empty, so an empty
  // stderr (the usual case when a child dies before printing) does not hide
  // the error message — execFileSync puts the exit code and command there.
  const parts = [error.stdout, error.stderr]
    .map((stream) => stream?.toString?.() ?? "")
    .filter((text) => text.length > 0);
  const detail = parts.length > 0 ? parts.join("") : (error.message ?? String(error));
  if (detail.length <= budget) return detail;
  const head = Math.floor(budget * 0.2);
  const tail = budget - head;
  return `${detail.slice(0, head)}\n[... ${detail.length - budget} chars omitted ...]\n${detail.slice(-tail)}`;
}
