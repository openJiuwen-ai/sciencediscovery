#!/usr/bin/env bash
# perf-6-uninstall-residue-mac.sh — uninstall-leftover check (D7, six-metric CI
# guard, metric 6).
#
# WHAT THIS MEASURES (S6.1-S6.3): after the app is quit and (in the full
# flow) removed, three residue classes must be GONE:
#   S6.1  processes — the shell and every backend it spawned (stack runs
#         detached; a quit that leaves the backend alive is exactly the
#         residue the real uninstaller guards against, F22)
#   S6.2  ports      — the stack's listeners (4410 api / 4310 ui and the
#         sidecars' dynamic ports; the check scans lsof for listeners whose
#         owning process points into the .app or data dir — it does NOT
#         blind-match port numbers, which another process may own)
#   S6.3  data-dir footprint — the seeded dataDir the smoke run unpacked
#         into must not have leaked files into the REAL home
#         (~/Library/Application Support/{sd-shell,ScienceDiscovery}):
#         the wizard-state seeding/restore is the smoke's rail 1, and this
#         check re-proves it after the run.
#
# The check is parameterized for CI (throwaway paths) and does not need the
# real uninstaller: it sweeps whatever is there and reports.
#
# OUTPUT: the D3 JSON row shape (kind "uninstall"), one row per residue
# class: verdict ok (no residue) / hang (residue found — this gate's hard
# fail; leftover processes ARE the incident).
#
# Exit codes: 0 clean, 1 residue found, 2 usage error.
#
# Usage:
#   application/scripts/perf-6-uninstall-residue-mac.sh --app <path-to-.app> [--data-dir <dir>] [--json]
#   application/scripts/perf-6-uninstall-residue-mac.sh --paths-from <perf-6-residue-scan-targets-mac.json> [--json]
# CI invokes it after the smoke rounds with the throwaway .app and dataDir —
# the smoke writes those into perf-6-residue-scan-targets-mac.json
# (SD_PERF_JSON_DIR) because
# its EXIT trap wipes $SMOKE_DIR before this check runs; residue is judged
# BY REFERENCE: a leaked process keeps the deleted path in its argv, and a
# seeded wizard-state keeps it on disk. --paths-from feeds --app/--data-dir
# from that file so the sweep targets the paths the smoke actually used.
#
# Environment: SD_PERF_MACHINE (machine tag).
set -euo pipefail

readonly SCRIPT_NAME="perf-6-uninstall-residue-mac"
say() { echo "[$SCRIPT_NAME] $*"; }
die() { echo "[$SCRIPT_NAME] FAIL: $*" >&2; exit 2; }

JSON=0
APP=""
DATA_DIR=""
PATHS_FROM=""
while [ $# -gt 0 ]; do
  case "$1" in
    --app) APP="${2:-}"; shift 2 ;;
    --data-dir) DATA_DIR="${2:-}"; shift 2 ;;
    --paths-from) PATHS_FROM="${2:-}"; shift 2 ;;
    --json) JSON=1; shift ;;
    *) die "unknown argument: $1" ;;
  esac
done

if [ -n "$PATHS_FROM" ]; then
  # the smoke's D7 hand-off: {appCopy, dataDir} (the scan-targets file). The
  # throwaway dirs are GONE by now (the smoke's EXIT trap wiped them) —
  # that is fine and expected: the sweeps below match by reference.
  [ -f "$PATHS_FROM" ] || die "paths file not found: $PATHS_FROM"
  # node for JSON safety (no jq on runners; node is on PATH in CI)
  PATHS="$(node -e "
    const p = JSON.parse(require('fs').readFileSync(process.argv[1], 'utf8'));
    console.log((p.appCopy || '') + '\t' + (p.dataDir || ''));
  " "$PATHS_FROM" 2>/dev/null)" || die "cannot parse $PATHS_FROM"
  APP="${PATHS%%$'\t'*}"
  DATA_DIR="${PATHS#*$'\t'}"
  say "paths from $PATHS_FROM: app=$APP dataDir=$DATA_DIR"
fi

[ -n "$APP" ] || die "missing --app <path-to-.app> (or --paths-from with appCopy)"
# The .app need NOT exist anymore: the smoke wiped its throwaway copy, and
# residue is judged by reference (process argv / wizard-state content).
# Only a path that was never plausible is a usage error — let the empty
# string case (die above) and the sweeps handle the rest.

REAL_HOME="$(/usr/bin/python3 -c 'import os,pwd,sys; sys.stdout.write(pwd.getpwuid(os.getuid()).pw_dir)')"
# Both spellings matter: a process's argv carries the path AS LAUNCHED
# ($TMPDIR is the /var/folders spelling on macOS runners) while realpath
# normalizes to /private/var/folders — pgrep -f matches the literal argv
# string, so a single spelling misses processes launched under the other.
# Sweep both (they are identical when the path has no symlink component).
APP_GIVEN="$APP"
APP_REAL="$(/usr/bin/python3 -c 'import os,sys; sys.stdout.write(os.path.realpath(sys.argv[1]))' "$APP")"
MACHINE="${SD_PERF_MACHINE:-unknown}"
ISO="$(date -u +%Y-%m-%dT%H:%M:%S.000Z)"

rows=()
CODE=0

# --- S6.1 process sweep --------------------------------------------------------
# Match the REAL uninstaller's evidence rule (F22): a process whose argv
# references the .app bundle's Contents (shell, start-stack, packaged python
# workers) — plus, when the data dir passes the safety gate, python/
# jiuwenswarm/start-stack processes pointing into it. Never blind-match
# names (would kill -9 a dev's unrelated python on shared machines — the
# same reasoning as the real uninstaller).
proc_residue() {
  local pids=""
  pids="$(pgrep -f "${APP_REAL}/Contents" 2>/dev/null || true)"
  if [ "$APP_GIVEN" != "$APP_REAL" ]; then
    pids="$(printf '%s\n%s' "$pids" "$(pgrep -f "${APP_GIVEN}/Contents" 2>/dev/null || true)")"
  fi
  if [ -n "$DATA_DIR" ] && [ "$DATA_DIR" != "/" ] && [ "$DATA_DIR" != "$REAL_HOME" ]; then
    local extra
    # the dataDir may be gone (smoke wiped it); ps still shows a leaked
    # process referencing it in argv — reference is the evidence
    extra="$(ps axo pid=,command= 2>/dev/null | grep -F -- "$DATA_DIR" \
      | grep -E "python|jiuwenswarm|start-stack" | grep -v grep | awk '{print $1}' || true)"
    pids="$(printf '%s\n%s' "$pids" "$extra" | grep -v '^$' | sort -u || true)"
  fi
  [ -n "$pids" ]
}

say "S6.1 process sweep (${APP_REAL})"
if proc_residue; then
  echo "[$SCRIPT_NAME] RESIDUE: processes still reference the .app/data-dir"
  pgrep -af "${APP_REAL}/Contents" 2>/dev/null || true
  [ "$APP_GIVEN" != "$APP_REAL" ] && pgrep -af "${APP_GIVEN}/Contents" 2>/dev/null || true
  rows+=("processes|hang")
  CODE=1
else
  rows+=("processes|ok")
fi

# --- S6.2 port sweep -----------------------------------------------------------
# lsof listeners whose COMMAND points into the .app or data dir. Port
# numbers alone are meaningless (4410 could be anyone's); the OWNER of the
# listening socket is the evidence. Both path spellings (given + realpath)
# are matched — lsof prints the command as launched.
say "S6.2 port sweep (listeners owned by app/data-dir processes)"
PORT_HITS=""
if command -v lsof >/dev/null 2>&1; then
  PORT_HITS="$(lsof -nP -iTCP -sTCP:LISTEN 2>/dev/null | grep -F -- "$APP_REAL" || true)"
  if [ "$APP_GIVEN" != "$APP_REAL" ]; then
    PORT_HITS="$(printf '%s\n%s' "$PORT_HITS" "$(lsof -nP -iTCP -sTCP:LISTEN 2>/dev/null | grep -F -- "$APP_GIVEN" || true)")"
  fi
  if [ -n "$DATA_DIR" ] && [ "$DATA_DIR" != "/" ] && [ "$DATA_DIR" != "$REAL_HOME" ]; then
    PORT_HITS="$(printf '%s\n%s' "$PORT_HITS" "$(lsof -nP -iTCP -sTCP:LISTEN 2>/dev/null | grep -F -- "$DATA_DIR" || true)")"
  fi
  PORT_HITS="$(printf '%s' "$PORT_HITS" | grep -v '^$' || true)"
fi
if [ -n "$PORT_HITS" ]; then
  echo "[$SCRIPT_NAME] RESIDUE: listening sockets owned by app processes:"
  echo "$PORT_HITS"
  rows+=("ports|hang")
  CODE=1
else
  rows+=("ports|ok")
fi

# --- S6.3 data-dir footprint ----------------------------------------------------
# The smoke seeds wizard-state (step=done, throwaway dataDir) and restores
# it on exit. Residue shape: the real userData's wizard-state.json still
# pointing at the THROWAWAY dir after the smoke restored — i.e. the restore
# failed and the user's next real launch would open an empty workspace.
say "S6.3 data-dir footprint (real userData wizard state)"
WIZARD="$REAL_HOME/Library/Application Support/sd-shell/wizard-state.json"
FOOTPRINT=""
if [ -n "$DATA_DIR" ] && [ -f "$WIZARD" ]; then
  if grep -Fq -- "$DATA_DIR" "$WIZARD"; then
    FOOTPRINT="wizard-state still points at the throwaway dataDir"
  fi
fi
if [ -n "$FOOTPRINT" ]; then
  echo "[$SCRIPT_NAME] RESIDUE: $FOOTPRINT"
  rows+=("data-footprint|hang")
  CODE=1
else
  rows+=("data-footprint|ok")
fi

# --- report -----------------------------------------------------------------------
emit_json() {
  echo "{"
  echo "  \"machine\": \"${MACHINE}\","
  echo "  \"generatedAt\": \"${ISO}\","
  echo "  \"kind\": \"uninstall\","
  echo "  \"app\": \"${APP_REAL}\","
  echo "  \"rows\": ["
  local i=0
  for row in "${rows[@]}"; do
    local comp="${row%%|*}" verdict="${row#*|}"
    [ "$i" -gt 0 ] && echo ","
    printf '    {"component": "%s", "durationMs": null, "verdict": "%s", "sessionKind": "uninstall"}' "$comp" "$verdict"
    i=$((i + 1))
  done
  echo ""
  echo "  ],"
  echo "  \"exitCode\": ${CODE}"
  echo "}"
}

if [ "$JSON" = "1" ]; then
  emit_json
else
  echo "[$SCRIPT_NAME] verdicts: ${rows[*]}"
  [ "$CODE" = "0" ] && echo "[$SCRIPT_NAME] clean — no residue" || echo "[$SCRIPT_NAME] RESIDUE FOUND"
fi

# SD_PERF_JSON_DIR: file the same D3 JSON for CI artifact collection.
# Best-effort — never fails the check (stdout above is the evidence of record).
if [ -n "${SD_PERF_JSON_DIR:-}" ]; then
  emit_json > "${SD_PERF_JSON_DIR}/perf-6-uninstall-residue-mac.json" 2>/dev/null \
    || echo "[$SCRIPT_NAME] SD_PERF_JSON_DIR write failed (continuing)" >&2
fi

exit $CODE
