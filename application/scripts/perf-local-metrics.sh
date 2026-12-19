#!/usr/bin/env bash
# perf-local-metrics.sh — local one-click six-metric run (macOS).
#
# WHAT THIS RUNS (the same gates CI runs, against a DMG you already have —
# no build needed):
#   1. install gate   perf-2-install-duration-mac.sh  (ditto the .app out of the
#                                              mounted DMG, wall-clock)
#   2. size gate      perf-1-installer-size.mjs        (DMG bytes + version.json
#                                              piecesMB, judged against the
#                                              calibrated 0.4.0 budget)
#   3. smoke          perf-smoke-mac.sh         (first + warm sessions, full
#                                              judgment — the LOCAL machine
#                                              is the baseline machine, so
#                                              no --hang-only here)
#   4. residue check  perf-6-uninstall-residue-mac.sh (sweeps the smoke's
#                                              throwaway paths, by reference)
#   5. reports        perf-report-plan.mjs       (the six-metric report:
#                                              big-metric cards + ledger)
#                     perf-report-html.mjs      (detailed version: log
#                                              evidence + CI chain overview)
#
# OUTPUT: application/release/perf-local/<timestamp>/ holding the D3 JSONs
# (perf-1-installer-size-mac.json / perf-2-install-duration-mac.json /
# perf-3-cold-start-mac.json / perf-4-warm-start-mac.json /
# perf-5-first-chat-mac.json / perf-6-uninstall-residue-mac.json /
# perf-6-residue-scan-targets-mac.json), every gate's captured log (*.log),
# and TWO single-file HTML reports: win安装包性能报告.html (the one to open)
# and win安装包性能报告-详细版.html (evidence).
# Open the report; everything else is evidence.
#
# A gate FAILING does not abort the chain (each step's rc is recorded and
# the rest still run) — the point of the report is the full picture, and a
# hang in metric 3 must not hide metric 6's verdict. The script's own exit
# code is the WORST gate code seen (0 all pass / 1 any hang / 2 usage / 3
# nothing judged).
#
# DMG DISCOVERY (first hit wins):
#   --dmg <path>                  explicit
#   application/release/*-mac*.dmg  newest build output (build-mac.sh step 5)
#   $SD_PERF_DMG_DIR/*.dmg        newest in a dir you point at (the
#                                 downloaded-installer flow: set it to your
#                                 download folder and the one-click works
#                                 with no args)
#
# Usage:
#   bash application/scripts/perf-local-metrics.sh [--dmg <path>] [--skip-smoke]
#
# Environment:
#   SD_PERF_DMG_DIR     extra DMG search dir (see discovery above)
#   SD_PERF_MACHINE     machine tag written into every D3 JSON
#                       (default: local-<arch>)
#   SD_SMOKE_TIMEOUT_MS / SD_SMOKE_KEEP / SD_SMOKE_SKIP_LOCK
#                       forwarded to perf-smoke-mac.sh unchanged (see its
#                       header; SKIP_LOCK is for mock .app runs ONLY)
#
# NOTE (smoke rails): the smoke seeds the REAL userData wizard-state
# (backed up + restored on exit — see perf-smoke-mac.sh rail 1) and
# refuses to run while a ScienceDiscovery instance is up (single-instance
# lock). Quit the app before running. A full run takes ~5 minutes (ditto
# ~45s + two launch rounds).
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
APP_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"
RELEASE_DIR="$APP_ROOT/release"

# --- argv -----------------------------------------------------------------------
DMG=""
SKIP_SMOKE=0
while [ $# -gt 0 ]; do
  case "$1" in
    --dmg) DMG="${2:-}"; [ -n "$DMG" ] || { echo "perf-local: --dmg needs <path>" >&2; exit 2; }; shift 2 ;;
    --dmg=*) DMG="${1#*=}"; shift ;;
    --skip-smoke) SKIP_SMOKE=1; shift ;;
    -h|--help) sed -n '2,60p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) echo "perf-local: unknown argument: $1 (see --help)" >&2; exit 2 ;;
  esac
done

# --- DMG discovery ----------------------------------------------------------------
if [ -z "$DMG" ]; then
  DMG="$(ls -t "$RELEASE_DIR"/*-mac*.dmg 2>/dev/null | head -1 || true)"
fi
if [ -z "$DMG" ] && [ -n "${SD_PERF_DMG_DIR:-}" ]; then
  DMG="$(ls -t "$SD_PERF_DMG_DIR"/*.dmg 2>/dev/null | head -1 || true)"
fi
if [ -z "$DMG" ]; then
  echo "perf-local: no DMG found — pass --dmg <path>, build one, or set SD_PERF_DMG_DIR" >&2
  echo "  searched: $RELEASE_DIR/*-mac*.dmg, ${SD_PERF_DMG_DIR:-<unset>}/*.dmg" >&2
  exit 2
fi
if [ ! -f "$DMG" ]; then
  echo "perf-local: DMG not found: $DMG" >&2
  exit 2
fi

command -v node >/dev/null 2>&1 || { echo "perf-local: node is required (gates are node CLIs)" >&2; exit 2; }
command -v hdiutil >/dev/null 2>&1 || { echo "perf-local: hdiutil not available (macOS only)" >&2; exit 2; }

MACHINE="${SD_PERF_MACHINE:-local-$(uname -m)}"
STAMP="$(date +%Y%m%d-%H%M%S)"
OUT="$RELEASE_DIR/perf-local/$STAMP"
mkdir -p "$OUT"
export SD_PERF_JSON_DIR="$OUT"
export SD_PERF_MACHINE="$MACHINE"

step()  { printf '\n\033[1;36m[perf-local] %s\033[0m\n' "$*"; }
worst=0
note_rc() { # note_rc <name> <rc>
  if [ "$2" -gt "$worst" ]; then worst="$2"; fi
  if [ "$2" -ne 0 ]; then
    # 7 = the first-chat chain broke (F33/F34 rails: failed/cancelled/
    # interrupted/stalled run, settings PUT rejected, mock dead at start)
    printf '\033[1;33m[perf-local] %s exited %s — recorded, chain continues (7 = the chat chain broke, see the smoke output above)\033[0m\n' "$1" "$2" >&2
  fi
}

step "output: $OUT (machine $MACHINE)"
step "DMG: $DMG ($(du -h "$DMG" | cut -f1))"

# --- mount once: the size gate reads version.json, the smoke reads the .app ------
# (AFTER the install gate — hdiutil refuses a SECOND custom-mountpoint attach
# of the same image while one is up: our mount + the install gate's own
# internal mount would collide. The install gate mounts and detaches all by
# itself, so it runs BEFORE we hold the image open.)
MOUNT="$(mktemp -d /tmp/sd-perf-local.XXXXXX)"
cleanup() {
  hdiutil detach "$MOUNT" -force >/dev/null 2>&1 || true
  # the mktemp mount point itself: detach leaves the empty dir behind —
  # every run leaked one /tmp/sd-perf-local.* (F25)
  rmdir "$MOUNT" 2>/dev/null || true
}
trap cleanup EXIT

# --- 1. install gate ------------------------------------------------------------------
step "1/5 install gate (ditto timing — the user's copy step; self-contained mount)"
INSTALL_RC=0
bash "$SCRIPT_DIR/perf-2-install-duration-mac.sh" "$DMG" 2>&1 | tee "$OUT/install-gate.log" || INSTALL_RC=$?
note_rc "install-gate" "$INSTALL_RC"

step "mounting DMG (readonly)..."
hdiutil attach "$DMG" -mountpoint "$MOUNT" -readonly -nobrowse -quiet \
  || { echo "perf-local: hdiutil attach failed (is the image already custom-mounted twice?)" >&2; exit 2; }
# -print -quit instead of `| head -1` (F25): under set -o pipefail, find
# dying of SIGPIPE after head exits returns 141 and set -e aborts the run
# with no diagnostic — silent on any image whose top level holds thousands
# of *.app entries. -quit asks find itself to stop; no pipe, no SIGPIPE.
APP_PATH="$(find "$MOUNT" -maxdepth 1 -name '*.app' -print -quit)"
MANIFEST="$APP_PATH/Contents/Resources/version.json"
if [ -z "$APP_PATH" ] || [ ! -f "$MANIFEST" ]; then
  echo "perf-local: mounted DMG has no .app/version.json at the expected path" >&2
  exit 2
fi
step "app: $APP_PATH"
step "manifest: $MANIFEST"

# --- 2. size gate -------------------------------------------------------------------
step "2/5 size gate (installer + payload composition)"
SIZE_RC=0
node "$SCRIPT_DIR/perf-1-installer-size.mjs" "$DMG" "$MANIFEST" --json 2>&1 | tee "$OUT/size-gate.log" || SIZE_RC=$?
note_rc "size-gate" "$SIZE_RC"

# --- 3+4. smoke (first + warm sessions) then residue sweep -----------------------------
if [ "$SKIP_SMOKE" = "1" ]; then
  step "3/5 smoke SKIPPED (--skip-smoke) — residue check skipped too (nothing was launched)"
else
  step "3/5 smoke (first + warm sessions, full judgment — this machine holds the baseline)"
  # the judged log delta lands in the report as evidence
  export SD_SMOKE_LOG_OUT="$OUT/judge-shell.log"
  SMOKE_RC=0
  bash "$SCRIPT_DIR/perf-smoke-mac.sh" "$APP_PATH" 2>&1 | tee "$OUT/smoke.log" || SMOKE_RC=$?
  note_rc "smoke" "$SMOKE_RC"

  if [ -f "$OUT/perf-6-residue-scan-targets-mac.json" ]; then
    step "4/5 uninstall residue check (by reference, from the scan-targets hand-off)"
    UNINSTALL_RC=0
    bash "$SCRIPT_DIR/perf-6-uninstall-residue-mac.sh" --paths-from "$OUT/perf-6-residue-scan-targets-mac.json" --json 2>&1 \
      | tee "$OUT/uninstall-check.log" || UNINSTALL_RC=$?
    note_rc "uninstall-check" "$UNINSTALL_RC"
  else
    step "4/5 residue check skipped — the smoke wrote no scan-targets hand-off (see smoke.log)"
  fi
fi

# --- 5. HTML reports --------------------------------------------------------------------
# Two reports from the same JSONs: the plan report (six-metric layout, the
# one to read) and the detailed report (log evidence + CI chain overview).
step "5/5 HTML reports"
REPORT_RC=0
node "$SCRIPT_DIR/perf-report-plan.mjs" "$OUT" 2>&1 | tee "$OUT/report-build.log" || REPORT_RC=$?
note_rc "report" "$REPORT_RC"
DETAIL_RC=0
node "$SCRIPT_DIR/perf-report-html.mjs" "$OUT" --out "$OUT/win安装包性能报告-详细版.html" 2>&1 | tee "$OUT/report-build-detail.log" || DETAIL_RC=$?
note_rc "report (detailed)" "$DETAIL_RC"

step "done — report: $OUT/win安装包性能报告.html (detailed: $OUT/win安装包性能报告-详细版.html; worst gate code: $worst)"
exit "$worst"
