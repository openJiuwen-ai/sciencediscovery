#!/usr/bin/env bash
# collect-perf-logs.sh — pull the two logs a real install writes, into one folder.
#
# WHY THIS EXISTS
#   Answering "does my real install measure up the same way the reference run
#   did" needs TWO files, not one:
#
#     ~/Library/Logs/ScienceDiscovery/shell.log     (the shell timeline)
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
#
# Discovery order for the data dir (first hit wins):
#   1. --data-dir
#   2. $SCIENCE_DISCOVERY_DATA_DIR
#   3. the wizard's recorded choice: ~/Library/Application Support/<product>/data-dir.txt
#   4. a logs/api.log found under the usual defaults
#
# Reads only. Copies out; never truncates, rotates or edits a source log.
set -uo pipefail

PRODUCT="ScienceDiscovery"
SHELL_LOG_DIR="$HOME/Library/Logs/$PRODUCT"
WIZARD_STATE_DIR="$HOME/Library/Application Support/$PRODUCT"

OUT=""
DATA_DIR_ARG=""
while [ $# -gt 0 ]; do
  case "$1" in
    --out) OUT="${2:-}"; shift 2 ;;
    --data-dir) DATA_DIR_ARG="${2:-}"; shift 2 ;;
    -h|--help) sed -n '2,30p' "$0"; exit 0 ;;
    *) echo "collect-perf-logs: unknown argument $1" >&2; exit 2 ;;
  esac
done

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
  for cand in "$HOME/$PRODUCT" "$HOME/Documents/$PRODUCT" "$HOME/Desktop/$PRODUCT" \
              "$HOME/Library/Application Support/$PRODUCT"; do
    if [ -f "$cand/logs/api.log" ]; then DATA_DIR="$cand"; break; fi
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
