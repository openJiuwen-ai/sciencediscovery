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

copy_if_present() {   # <source> <target-name>
  [ -f "$1" ] || return 1
  if cp "$1" "$DIAG_DIR/$2" 2>/dev/null; then
    return 0
  fi
  printf '[perf-smoke] diagnostics: could not copy %s\n' "$1" >&2
  return 1
}

copied=0
# The two files the jw failure line names, under the throwaway dataDir.
copy_if_present "$SMOKE_DIR/data/jiuwenswarm/startup-diagnostics.log" startup-diagnostics.log && copied=$((copied + 1))
copy_if_present "$SMOKE_DIR/data/jiuwenswarm-home/jiuwenswarm-sciencediscovery.log" jiuwenswarm-sciencediscovery.log && copied=$((copied + 1))
# The app's own stdout — the smoke's other "see $SMOKE_DIR/app-stdout.log"
# pointer, and the only place a crash before any log line shows up.
copy_if_present "$SMOKE_DIR/app-stdout.log" app-stdout.log && copied=$((copied + 1))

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
