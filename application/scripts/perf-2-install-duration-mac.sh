#!/usr/bin/env bash
# perf-2-install-duration-mac.sh — macOS installer-duration proxy measurement (D5,
# six-metric CI guard, metric 2).
#
# WHAT THIS MEASURES (S2.1): the "install" phase a user experiences on mac is
# mounting the DMG and copying the .app out of it. The signed-DMG user flow
# (hdiutil attach + Finder copy) is proxied here with the same primitives
# minus the GUI: attach read-only, ditto the .app into a throwaway target,
# detach. The wall clock of the ditto is the install-duration number.
# S2.2 (first launch after install) is NOT this script's job: the timing
# gate's first-session budgets already guard it (S3.x components).
#
# OUTPUT (the gate consumes this): a single [perf] line on stdout in the
# timeline contract (ISO wall clock, the only cross-process truth):
#   <ISO8601> [perf] install-dit elapsed=<N>ms
# plus a summary JSON via the runner wrapper (CI concatenates into the
# perf-metrics artifact):
#   { kind: "install", rows: [ { component: "install-dit", durationMs,
#     verdict, budget, sessionKind: "install" } ], exitCode }
#
# VERDICT LAYERS (L-C3, mirrors perf-verdict):
#   hang       over the absolute hang line — fail now. Measured 43s on the
#              reference mac (issue #1165); hang line 180s (absorbs runner
#              disk variance; a copy that takes minutes IS the incident).
#   regression over baseline x 1.4 — warn (first) / fail (two-strike in CI).
#
# Exit codes: 0 pass, 1 hang, 2 usage/environment error.
#
# Usage:
#   application/scripts/perf-2-install-duration-mac.sh [path-to-DMG]
#   DMG path defaults to the release dir's newest *-arm64*.dmg (build-mac
#   step 5 output). CI passes the artifact path explicitly.
#
# Environment:
#   SD_PERF_MACHINE     forwarded into the JSON (machine tag, D3)
#   SD_INSTALL_BUDGET   optional: hang line in ms (default 180000)
set -euo pipefail

readonly SCRIPT_NAME="perf-2-install-duration-mac"
say() { echo "[$SCRIPT_NAME] $*"; }
die() { echo "[$SCRIPT_NAME] FAIL: $*" >&2; exit 2; }

# --- locate the DMG -----------------------------------------------------------
DMG="${1:-}"
if [[ -z "$DMG" ]]; then
  DMG="$(ls -t application/release/*-arm64*.dmg 2>/dev/null | head -1 || true)"
  [[ -n "$DMG" ]] || die "no DMG argument and none found in application/release/"
fi
[[ -f "$DMG" ]] || die "DMG not found: $DMG"
say "installer: $DMG ($(du -h "$DMG" | cut -f1))"

command -v hdiutil >/dev/null || die "hdiutil not available (macOS runners only)"
command -v ditto >/dev/null || die "ditto not available (macOS runners only)"

readonly HANG_MS="${SD_INSTALL_BUDGET:-180000}"
readonly BASELINE_MS=43000
# baseline x 1.4, pre-multiplied to integer ms (bash arithmetic is integer
# only; 43000 * 1.4 = 60200).
readonly REGRESSION_MS=60200

# --- attach, copy, detach -----------------------------------------------------
MOUNT="$(mktemp -d /tmp/sd-install-gate.XXXXXX)"
TARGET="$(mktemp -d /tmp/sd-install-gate-target.XXXXXX)"
cleanup() {
  hdiutil detach "$MOUNT" -force >/dev/null 2>&1 || true
  rm -rf "$MOUNT" "$TARGET"
}
trap cleanup EXIT

say "mounting DMG..."
# -readonly -nobrowse: mount exactly as the user's double-click does, no
# Finder side effects; quiet on stdout so the log stays parseable.
hdiutil attach "$DMG" -mountpoint "$MOUNT" -readonly -nobrowse -quiet \
  || die "hdiutil attach failed"

APP_PATH="$(find "$MOUNT" -maxdepth 1 -name "*.app" | head -1)"
[[ -n "$APP_PATH" ]] || die "no .app found in mounted DMG"

say "copying $(basename "$APP_PATH") (the user's install step)..."
# Ditto under a deadline: a hung copy would otherwise block the job until
# timeout-minutes kills it and the hang verdict could never fire — the
# exact shape the hang line exists for. Background + poll + kill.
# The EXIT STATUS is captured (not swallowed): a copy that dies of
# ENOSPC/EIO after writing the bundle skeleton would pass the payload
# check below and read as ok with a sub-second elapsed — the gate would
# report a measurement it did not make. F17.
START_MS=$(( $(date +%s) * 1000 ))
ditto "$APP_PATH" "$TARGET/$(basename "$APP_PATH")" &
DITTO_PID=$!
TIMED_OUT=0
while kill -0 "$DITTO_PID" 2>/dev/null; do
  NOW_MS=$(( $(date +%s) * 1000 ))
  if (( NOW_MS - START_MS > HANG_MS )); then
    TIMED_OUT=1
    kill -TERM "$DITTO_PID" 2>/dev/null || true
    sleep 1
    kill -KILL "$DITTO_PID" 2>/dev/null || true
    break
  fi
  sleep 1
done
DITTO_RC=0
wait "$DITTO_PID" 2>/dev/null || DITTO_RC=$?
ELAPSED_MS=$(( $(date +%s) * 1000 - START_MS ))
PAYLOAD_OK=0
if [ -d "$TARGET/$(basename "$APP_PATH")/Contents/MacOS" ]; then
  PAYLOAD_OK=1
fi
if (( TIMED_OUT )); then
  say "ditto still running after ${HANG_MS}ms — killed; judging hang"
  VERDICT="hang"; CODE=1
elif (( DITTO_RC != 0 )); then
  # our own kill shows as 143/137 but only on the TIMED_OUT path (handled
  # above); anything else is a real copy failure — partial or no payload,
  # either way the gate measured nothing valid
  say "ditto exited rc=${DITTO_RC} — the copy failed; judging hang"
  VERDICT="hang"; CODE=1
elif (( ! PAYLOAD_OK )); then
  say "target holds no .app payload — the copy did nothing; judging hang"
  VERDICT="hang"; CODE=1
else
  say "ditto complete: ${ELAPSED_MS}ms"
fi

# --- emit the timeline line + judge -------------------------------------------
ISO="$(date -u +%Y-%m-%dT%H:%M:%S.000Z)"
echo "${ISO} [perf] install-dit elapsed=${ELAPSED_MS}ms"

if [ "${VERDICT:-}" != "hang" ]; then
  VERDICT="ok"; CODE=0
  if (( ELAPSED_MS > HANG_MS )); then
    VERDICT="hang"; CODE=1
  elif (( ELAPSED_MS > REGRESSION_MS )); then
    VERDICT="regression"
  fi
fi

MACHINE="${SD_PERF_MACHINE:-unknown}"
JSON_DOC="{\"machine\":\"${MACHINE}\",\"generatedAt\":\"${ISO}\",\"kind\":\"install\",\"installer\":\"${DMG}\",\"rows\":[{\"component\":\"install-dit\",\"durationMs\":${ELAPSED_MS},\"verdict\":\"${VERDICT}\",\"budget\":${HANG_MS},\"sessionKind\":\"install\"}],\"exitCode\":${CODE}}"
printf '%s\n' "$JSON_DOC"

# SD_PERF_JSON_DIR: file the same D3 JSON for CI artifact collection.
# Best-effort — never fails the gate (stdout above is the evidence of record).
if [ -n "${SD_PERF_JSON_DIR:-}" ]; then
  mkdir -p "$SD_PERF_JSON_DIR" 2>/dev/null || true
  printf '%s\n' "$JSON_DOC" > "$SD_PERF_JSON_DIR/perf-2-install-duration-mac.json" 2>/dev/null \
    || echo "perf-2-install-duration-mac: SD_PERF_JSON_DIR write failed (continuing)" >&2
fi

exit $CODE
