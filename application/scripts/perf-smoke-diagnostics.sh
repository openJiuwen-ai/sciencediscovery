#!/usr/bin/env bash
# perf-smoke-diagnostics.sh — copy the first-launch diagnostics a failed
# macOS perf smoke names into a stable directory BEFORE the smoke's EXIT
# handler wipes its throwaway dir.
#
# [mac-desktop] #1673 F2 —— perf-smoke-mac.sh deletes $SMOKE_DIR on exit unless
# SD_SMOKE_KEEP=1. The failure line names `data/jiuwenswarm/startup-
# diagnostics.log` and `data/jiuwenswarm-home/jiuwenswarm-sciencediscovery.log`
# (both under the throwaway dataDir; application/src/bootstrap.ts sets
# JIUWENSWARM_ROOT / JIUWENSWARM_HOME), so the upload step could never read
# them: the evidence was gone before the artifact step ran, and
# build-mac.sh's "kept via SD_SMOKE_KEEP=1" claim was false. This script runs
# from the smoke's own cleanup (before the wipe), when SD_SMOKE_DIAG_DIR names
# a stable path, and copies those files out plus what held the ports at
# failure time (a listener snapshot and the process table — an orphaned jw
# group and a squatter are only distinguishable from the live machine).
# The smoke's round 0 (wizard cold start) uses data-w0/ and app-stdout-wizard.log
# while round 1 uses data/ and app-stdout.log, so each target prefers the
# round-1 file and falls back to round 0's when only that round ran.
#
# Usage: perf-smoke-diagnostics.sh <smoke-dir> <diagnostics-dir>
#
# Best effort on purpose: it runs from an EXIT trap and must never replace the
# smoke's own exit status with a copy error. Known file names are overwritten,
# so the target dir always describes the run that just finished (a path that
# existed in an earlier run but not this one is only stale if the caller
# reuses a dirty directory; CI starts from a fresh workspace).
#
# Exit codes: 0 diagnostics copied (missing jw logs are not an error: a launch
#             that died early has nothing to copy yet), 2 unusable arguments.
set -uo pipefail

SMOKE_DIR="${1:-}"
DIAG_DIR="${2:-}"
if [ -z "$SMOKE_DIR" ] || [ -z "$DIAG_DIR" ] || [ ! -d "$SMOKE_DIR" ]; then
  printf '[perf-smoke] diagnostics: need an existing smoke dir and a target dir (got "%s" "%s")\n' \
    "$SMOKE_DIR" "$DIAG_DIR" >&2
  exit 2
fi
mkdir -p "$DIAG_DIR" || exit 1

copy_first_present() {   # <target-name> <source>...
  local target="$1"; shift
  local source
  for source in "$@"; do
    [ -f "$source" ] || continue
    if cp "$source" "$DIAG_DIR/$target" 2>/dev/null; then
      return 0
    fi
    printf '[perf-smoke] diagnostics: could not copy %s\n' "$source" >&2
  done
  return 1
}

copied=0
# The two files the jw failure line names, under the throwaway dataDir. Round 0
# (the wizard cold start) writes its dataDir to data-w0; round 1/2 use data.
copy_first_present startup-diagnostics.log \
  "$SMOKE_DIR/data/jiuwenswarm/startup-diagnostics.log" \
  "$SMOKE_DIR/data-w0/jiuwenswarm/startup-diagnostics.log" && copied=$((copied + 1))
copy_first_present jiuwenswarm-sciencediscovery.log \
  "$SMOKE_DIR/data/jiuwenswarm-home/jiuwenswarm-sciencediscovery.log" \
  "$SMOKE_DIR/data-w0/jiuwenswarm-home/jiuwenswarm-sciencediscovery.log" && copied=$((copied + 1))
# The app's own stdout — the smoke's "see $SMOKE_DIR/app-stdout.log" pointer
# (app-stdout-wizard.log during round 0), and the only place a crash before
# any log line shows up.
copy_first_present app-stdout.log \
  "$SMOKE_DIR/app-stdout.log" \
  "$SMOKE_DIR/app-stdout-wizard.log" && copied=$((copied + 1))

# What was listening at failure time. Always written (a note when the tool is
# missing) so the artifact upload never has to guess whether the snapshot was
# taken and came back empty.
if command -v lsof >/dev/null 2>&1; then
  { lsof -iTCP -sTCP:LISTEN 2>&1 || true; } > "$DIAG_DIR/listen-lsof.txt"
else
  printf 'lsof is not available on this host\n' > "$DIAG_DIR/listen-lsof.txt"
fi
{ ps -axo pid,ppid,pgid,stat,etime,command 2>&1 || true; } > "$DIAG_DIR/processes-ps.txt"

printf '[perf-smoke] diagnostics copied to %s (%s file(s) from the smoke dir)\n' "$DIAG_DIR" "$copied" >&2
exit 0
