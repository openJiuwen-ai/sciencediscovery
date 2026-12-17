#!/usr/bin/env bash
# collect-perf-logs.sh — pull the two logs a real install writes, into one folder.
#
# WHY THIS EXISTS
#   Answering "does my real install measure up the same way the reference run
#   did" needs TWO files, not one:
#
#     ~/Library/Logs/<name>/shell.log               (the shell timeline;
#                                                    <name> is sd-shell on a
#                                                    packaged build — both
#                                                    candidates are probed)
#     <dataDir>/logs/api.log                        (the first-chat segments)
#
#   They are written by different processes into different trees, and the
#   dataDir is whatever the user picked in the setup wizard — so "send me your
#   logs" is not actionable without a script that finds both and says which
#   dataDir it used.
#
#   The gate's judge log is these two CONCATENATED. Its parser pairs api-domain
#   events by wall clock, and every line carries an ISO timestamp, so plain
#   concatenation is already wall-clock ordered enough for pairing. This script
#   does that fold for you, so the artifact you hand back is one file the
#   reconcile tool can read directly.
#
# Usage:
#   bash collect-perf-logs.sh                # auto-discover, copy into ./perf-logs-<ts>/
#   bash collect-perf-logs.sh --out <dir>    # explicit destination
#   bash collect-perf-logs.sh --data-dir <d> # skip dataDir discovery
#   bash collect-perf-logs.sh --logs-dir <d> # skip shell.log discovery
#
# Discovery order for the data dir (first hit wins):
#   1. --data-dir
#   2. $SCIENCE_DISCOVERY_DATA_DIR
#   3. the wizard's recorded choice: ~/Library/Application Support/<name>/data-dir.txt
#   4. a logs/api.log found under the usual defaults
#
# Reads only. Copies out; never truncates, rotates or edits a source log.
set -uo pipefail

# Electron's app.name — and therefore BOTH ~/Library/{Logs,Application
# Support}/<name> — comes from package.json's `name` inside the asar, which is
# "sd-shell". Observed on a real machine (2026-11-25) and recorded in
# application/src/uninstall-data.ts: the packaged app writes sd-shell, NOT the
# productName. This script used to probe only ScienceDiscovery, so on a normal
# install it reported both logs MISSING and collected nothing at all.
# Whichever way the naming lands, probing both keeps the script correct without
# it caring — the same approach perf-smoke-mac.sh takes (NAME_CANDIDATES).
NAME_CANDIDATES=("sd-shell" "ScienceDiscovery")

SHELL_LOG_DIR=""
for cand in "${NAME_CANDIDATES[@]}"; do
  if [ -f "$HOME/Library/Logs/$cand/shell.log" ]; then SHELL_LOG_DIR="$HOME/Library/Logs/$cand"; break; fi
done
# Nothing found: name the first candidate in the diagnostic, since that is what
# a current packaged build writes.
[ -n "$SHELL_LOG_DIR" ] || SHELL_LOG_DIR="$HOME/Library/Logs/${NAME_CANDIDATES[0]}"

WIZARD_STATE_DIR=""
for cand in "${NAME_CANDIDATES[@]}"; do
  if [ -f "$HOME/Library/Application Support/$cand/data-dir.txt" ]; then
    WIZARD_STATE_DIR="$HOME/Library/Application Support/$cand"; break
  fi
done
[ -n "$WIZARD_STATE_DIR" ] || WIZARD_STATE_DIR="$HOME/Library/Application Support/${NAME_CANDIDATES[0]}"

OUT=""
DATA_DIR_ARG=""
LOGS_DIR_ARG=""
while [ $# -gt 0 ]; do
  case "$1" in
    --out) OUT="${2:-}"; shift 2 ;;
    --data-dir) DATA_DIR_ARG="${2:-}"; shift 2 ;;
    # An explicit shell.log directory, for a build whose name is neither
    # candidate or for a log copied off another machine. The twin of
    # --data-dir: both ends of the pair are overridable.
    --logs-dir) LOGS_DIR_ARG="${2:-}"; shift 2 ;;
    -h|--help) sed -n '2,30p' "$0"; exit 0 ;;
    *) echo "collect-perf-logs: unknown argument $1" >&2; exit 2 ;;
  esac
done
[ -n "$LOGS_DIR_ARG" ] && SHELL_LOG_DIR="$LOGS_DIR_ARG"

STAMP="$(date +%Y%m%d-%H%M%S)"
[ -n "$OUT" ] || OUT="./perf-logs-$STAMP"
mkdir -p "$OUT" || { echo "collect-perf-logs: cannot create $OUT" >&2; exit 2; }

found_any=0

# --- shell.log -------------------------------------------------------------------
if [ -f "$SHELL_LOG_DIR/shell.log" ]; then
  cp "$SHELL_LOG_DIR/shell.log" "$OUT/shell.log"
  echo "shell.log   <- $SHELL_LOG_DIR/shell.log ($(wc -c < "$OUT/shell.log" | tr -d ' ') bytes)"
  found_any=1
  # rotation can leave one backup; it holds the earlier half of a long run
  if [ -f "$SHELL_LOG_DIR/shell.log.1" ]; then
    cp "$SHELL_LOG_DIR/shell.log.1" "$OUT/shell.log.1"
    echo "shell.log.1 <- $SHELL_LOG_DIR/shell.log.1 ($(wc -c < "$OUT/shell.log.1" | tr -d ' ') bytes)  [rotated: older half]"
  fi
else
  echo "shell.log   MISSING at $SHELL_LOG_DIR/shell.log" >&2
  echo "            (a packaged build writes here; a dev run writes under userData instead)" >&2
fi

# --- data dir discovery ----------------------------------------------------------
DATA_DIR=""
if [ -n "$DATA_DIR_ARG" ]; then
  DATA_DIR="$DATA_DIR_ARG"
elif [ -n "${SCIENCE_DISCOVERY_DATA_DIR:-}" ]; then
  DATA_DIR="$SCIENCE_DISCOVERY_DATA_DIR"
elif [ -f "$WIZARD_STATE_DIR/data-dir.txt" ]; then
  DATA_DIR="$(head -1 "$WIZARD_STATE_DIR/data-dir.txt" | tr -d '\r\n')"
fi

if [ -z "$DATA_DIR" ] || [ ! -f "$DATA_DIR/logs/api.log" ]; then
  # Fall back to the first plausible default that actually has an api.log.
  # Every candidate name is probed in every location, so a build that writes
  # sd-shell under Application Support is found the same way as one that
  # writes ScienceDiscovery under the home directory.
  for base in "$HOME" "$HOME/Documents" "$HOME/Desktop" "$HOME/Library/Application Support"; do
    for cand in "${NAME_CANDIDATES[@]}"; do
      if [ -f "$base/$cand/logs/api.log" ]; then DATA_DIR="$base/$cand"; break 2; fi
    done
  done
fi

if [ -n "$DATA_DIR" ] && [ -f "$DATA_DIR/logs/api.log" ]; then
  cp "$DATA_DIR/logs/api.log" "$OUT/api.log"
  echo "api.log     <- $DATA_DIR/logs/api.log ($(wc -c < "$OUT/api.log" | tr -d ' ') bytes)"
  echo "dataDir     =  $DATA_DIR"
  printf '%s\n' "$DATA_DIR" > "$OUT/data-dir.txt"
  found_any=1
else
  echo "api.log     MISSING — looked in: ${DATA_DIR:-<not discovered>}/logs/api.log and the usual defaults" >&2
  echo "            (api.log only exists once the backend has served a chat)" >&2
fi

# --- the folded judge log --------------------------------------------------------
# Concatenate in wall-clock order. shell.log starts at app launch; api.log lines
# written after that are chronologically later, so shell-then-api is the common
# case. A run whose api.log predates the current shell.log (rotation) would need
# a real merge — this script says so instead of pretending.
if [ -f "$OUT/shell.log" ] && [ -f "$OUT/api.log" ]; then
  first_shell="$(head -1 "$OUT/shell.log" | grep -oE '^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9:.]+Z' || true)"
  first_api="$(head -1 "$OUT/api.log" | grep -oE '^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9:.]+Z' || true)"
  if [ -n "$first_shell" ] && [ -n "$first_api" ] && [[ "$first_api" < "$first_shell" ]]; then
    echo "WARN: api.log starts BEFORE shell.log ($first_api < $first_shell) — plain concatenation would" >&2
    echo "      not be wall-clock ordered. Passing the two files separately to reconcile-report.mjs is" >&2
    echo "      also wrong for the same reason: the fold needs a real time-ordered merge." >&2
    echo "      judge.log written anyway, but treat a 'not in log' result as this, not as a product fault." >&2
  fi
  cat "$OUT/shell.log" "$OUT/api.log" > "$OUT/judge.log"
  echo "judge.log   =  shell.log + api.log ($(wc -c < "$OUT/judge.log" | tr -d ' ') bytes)  <- pass THIS to reconcile-report.mjs"
fi

echo ""
if [ "$found_any" = "1" ]; then
  echo "collected into: $OUT"
  ls -la "$OUT"
else
  echo "nothing collected — is the app installed and has it run a chat?" >&2
  exit 1
fi
