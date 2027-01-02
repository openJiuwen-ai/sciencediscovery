#!/usr/bin/env bash
# perf-6-uninstall-residue-mac.sh — uninstall-leftover check (D7, six-metric CI
# guard, metric 6).
#
# WHAT THIS MEASURES (S6.1-S6.3): after the app is quit and (in the full
# flow) removed, three residue classes must be GONE:
#   S6.1  processes — the shell and every backend it spawned (stack runs
#         detached; a quit that leaves the backend alive is exactly the
#         residue the real uninstaller guards against, F22). A hang prints
#         WHAT is still alive — arm, pid, ppid, stat, etime and command line
#         — after a bounded re-check; a bare `hang` row is not evidence.
#         Each round of the re-check prints the pids it still sees, and only
#         the last round decides (see the S6.1 block below).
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
#
# The scan keeps each arm's pid list (S61_APP_PIDS / S61_DATA_PIDS /
# S61_HB_PIDS) instead of returning a bare boolean: a `processes: hang` row
# that names no pid is unreportable (#2396 — nightly 48590419368 failed
# this way and never printed the leaked process). Scan and report are
# written for macOS's bash 3.2: no associative arrays, no `local -n`.
# --- [SD-PERF] G8: the embedded Hyperbot runtime shapes (mac twin) -------------
# Substring matching on the swept refs is not enough for the embedded
# runtime, and a bare-name sweep would be a false-positive machine (a dev
# box with a REAL ScienceDiscovery installed owns hyperbot/bin/node too —
# F22: never blind-match names, the reference is the evidence). So the
# explicit shapes are ANCHORED on a swept ref, with one exception:
#   (a) anchored: a command line under a swept ref that is any of
#       backend/hyperbot/bin/node / hyperbot/server/dist/headless.js /
#       hyperbot/worker/worker.py / hyperbot/server/dist/main.js
#       (scripts/lib/hyperbot-desktop.mjs spawns the first two; the service
#       spawns the Worker under HYPERBOT_PYTHON) — the win twin's exact
#       shape list, separators ported to '/'
#   (b) reference-free, smoke-owned: the SMOKE's throwaway stub
#       sd-mock-hyperbot.mjs (perf-smoke-mac.sh starts it as
#       `node .../sd-mock-hyperbot.mjs 0`). It lives in the repo scripts
#       dir, so its command line names NO swept path at all — a leaked stub
#       was invisible to the old sweep. It is smoke-only (the packaged app
#       never runs it), so matching it by file name cannot hit a real
#       installation.
# Hits join the S6.1 pid set (so the S6.2 port sweep covers their listeners
# too), with a hyperbot tag for the report line.
hyperbot_shape_hit() { # $1 = full command line; $2 = pipe-separated swept refs
  local cmd="$1" refs="$2" ref OLDIFS
  case "$cmd" in
    *sd-mock-hyperbot.mjs*) return 0 ;;
  esac
  # anchored shapes: only under a swept ref (both path spellings, given +
  # realpath, are in refs — the caller passes APP_GIVEN|APP_REAL|DATA_DIR)
  OLDIFS="$IFS"
  IFS='|'
  for ref in $refs; do
    [ -n "$ref" ] || continue
    case "$cmd" in
      *"$ref"*)
        case "$cmd" in
          *hyperbot/bin/node*|*hyperbot/server/dist/headless.js*|*hyperbot/worker/worker.py*|*hyperbot/server/dist/main.js*)
            IFS="$OLDIFS"
            return 0 ;;
        esac
        ;;
    esac
  done
  IFS="$OLDIFS"
  return 1
}
S61_APP_PIDS=""
S61_DATA_PIDS=""
S61_HB_PIDS=""

s61_scan() {
  S61_APP_PIDS="$(pgrep -f "${APP_REAL}/Contents" 2>/dev/null || true)"
  if [ "$APP_GIVEN" != "$APP_REAL" ]; then
    S61_APP_PIDS="$(printf '%s\n%s' "$S61_APP_PIDS" "$(pgrep -f "${APP_GIVEN}/Contents" 2>/dev/null || true)")"
  fi
  S61_DATA_PIDS=""
  if [ -n "$DATA_DIR" ] && [ "$DATA_DIR" != "/" ] && [ "$DATA_DIR" != "$REAL_HOME" ]; then
    # the dataDir may be gone (smoke wiped it); ps still shows a leaked
    # process referencing it in argv — reference is the evidence
    S61_DATA_PIDS="$(ps axo pid=,command= 2>/dev/null | grep -F -- "$DATA_DIR" \
      | grep -E "python|jiuwenswarm|start-stack" | grep -v grep | awk '{print $1}' || true)"
  fi
  # [SD-PERF] G8: hyperbot runtime shapes, anchored on the swept refs +
  # the smoke's own stub (free of anchors). The refs are the same paths the
  # arms above sweep (both spellings).
  local hb_refs="${APP_GIVEN}|${APP_REAL}"
  [ -n "$DATA_DIR" ] && [ "$DATA_DIR" != "/" ] && [ "$DATA_DIR" != "$REAL_HOME" ] \
    && hb_refs="${hb_refs}|${DATA_DIR}"
  S61_HB_PIDS=""
  local line pid cmd
  while IFS= read -r line; do
    [ -n "$line" ] || continue
    # strip the pid column's leading spaces: ps right-aligns `pid=` to its
    # column width, so a 4-digit pid's line starts with whitespace and the
    # naive `%% *` / `#* ` parses an EMPTY pid (the row then dies in the
    # grep -v '^$' dedupe — the HB arm went blind for every pid < 10000,
    # measured on the stub test).
    line="${line#"${line%%[![:space:]]*}"}"
    pid="${line%% *}"
    cmd="${line#* }"
    if hyperbot_shape_hit "$cmd" "$hb_refs"; then
      S61_HB_PIDS="$(printf '%s\n%s' "$S61_HB_PIDS" "$pid")"
    fi
  done <<SWEEP_EOF
$(ps axo pid=,command= 2>/dev/null || true)
SWEEP_EOF
  # Self-exclusion (F16): this script's own bash host carries the --app path
  # in its argv on manual runs, and the anchored arm above would match THIS
  # process's own command line when the app path is a hyperbot tree. Walk
  # the self-parent chain once and drop those pids from the HB set.
  local self_tree walk parent filtered pid2
  self_tree=" $$ "
  walk="$$"
  while :; do
    parent="$(ps -o ppid= -p "$walk" 2>/dev/null | tr -d '[:space:]')"
    case "$parent" in ""|0|1|*[!0-9]*) break ;; esac
    case "$self_tree" in *" $parent "*) break ;; esac
    self_tree="$self_tree $parent "
    walk="$parent"
  done
  if [ -n "$S61_HB_PIDS" ]; then
    filtered=""
    while IFS= read -r pid2; do
      [ -n "$pid2" ] || continue
      case "$self_tree" in *" $pid2 "*) continue ;; esac
      filtered="$(printf '%s\n%s' "$filtered" "$pid2")"
    done <<HB_EOF
$S61_HB_PIDS
HB_EOF
    S61_HB_PIDS="$filtered"
  fi
  S61_APP_PIDS="$(printf '%s' "$S61_APP_PIDS" | grep -v '^$' | sort -u || true)"
  S61_DATA_PIDS="$(printf '%s' "$S61_DATA_PIDS" | grep -v '^$' | sort -u || true)"
  S61_HB_PIDS="$(printf '%s' "$S61_HB_PIDS" | grep -v '^$' | sort -u || true)"
  [ -n "$S61_APP_PIDS" ] || [ -n "$S61_DATA_PIDS" ] || [ -n "$S61_HB_PIDS" ]
}

# One log line for a pid list that is newline-separated.
s61_flat() { printf '%s' "$1" | tr '\n' ' ' | sed 's/ *$//'; }

# The evidence for one reference arm. `ps -p` takes ONE comma-separated list:
# GNU procps rejects the space-separated form macOS accepts, and this log is
# read from both hosts. The `field=` forms drop ps's header, so every printed
# line is the process itself.
s61_report_arm() {
  local arm="$1" pids="$2" list=""
  [ -n "$pids" ] || return 0
  # "1 2 3" -> "1,2,3": a trailing comma makes GNU ps reject the list.
  list="$(s61_flat "$pids" | tr -s ' ' ',')"
  echo "[$SCRIPT_NAME] RESIDUE $arm pids: $(s61_flat "$pids")"
  ps -o pid=,ppid=,stat=,etime=,command= -p "$list" 2>/dev/null || true
}

say "S6.1 process sweep (${APP_REAL})"
# Bounded re-check (#2396): the residue in nightly 48590419368 stayed alive for
# ~35 s after the smoke's shutdown, so a single scan can race a slow teardown.
# 6 x 5 s gives that window a chance to close, but it is NOT what repairs that
# run — the load-bearing fix is the evidence below, which the next occurrence
# needs in order to be diagnosed at all.
S61_ROUNDS=6
S61_INTERVAL=5
S61_ROUND=1
S61_RESIDUE=0
while [ "$S61_ROUND" -le "$S61_ROUNDS" ]; do
  if s61_scan; then
    echo "[$SCRIPT_NAME] S6.1 round ${S61_ROUND}/${S61_ROUNDS}: still referenced — app-argv [$(s61_flat "$S61_APP_PIDS")] data-dir-argv [$(s61_flat "$S61_DATA_PIDS")] hyperbot-shape [$(s61_flat "$S61_HB_PIDS")]"
    # the last round's verdict is the one that counts
    S61_RESIDUE=1
    if [ "$S61_ROUND" -lt "$S61_ROUNDS" ]; then
      sleep "$S61_INTERVAL"
    fi
  else
    echo "[$SCRIPT_NAME] S6.1 round ${S61_ROUND}/${S61_ROUNDS}: clean"
    S61_RESIDUE=0
    break
  fi
  S61_ROUND=$((S61_ROUND + 1))
done

# No rescan here: S61_RESIDUE and the pid lists are the final round's own
# reading, and the pids printed below are the ones the verdict was based on.
if [ "$S61_RESIDUE" = "1" ]; then
  echo "[$SCRIPT_NAME] RESIDUE: processes still reference the .app/data-dir"
  s61_report_arm "app-argv" "$S61_APP_PIDS"
  s61_report_arm "data-dir-argv" "$S61_DATA_PIDS"
  s61_report_arm "hyperbot-shape" "$S61_HB_PIDS"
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
# [SD-PERF] G8: listeners owned by the hyperbot-shape pid set are swept too
# (the stub's and the runtime's ports — a leaked headless server holds its
# port exactly like the jw group does).
say "S6.2 port sweep (listeners owned by app/data-dir/hyperbot processes)"
PORT_HITS=""
if command -v lsof >/dev/null 2>&1; then
  PORT_HITS="$(lsof -nP -iTCP -sTCP:LISTEN 2>/dev/null | grep -F -- "$APP_REAL" || true)"
  if [ "$APP_GIVEN" != "$APP_REAL" ]; then
    PORT_HITS="$(printf '%s\n%s' "$PORT_HITS" "$(lsof -nP -iTCP -sTCP:LISTEN 2>/dev/null | grep -F -- "$APP_GIVEN" || true)")"
  fi
  if [ -n "$DATA_DIR" ] && [ "$DATA_DIR" != "/" ] && [ "$DATA_DIR" != "$REAL_HOME" ]; then
    PORT_HITS="$(printf '%s\n%s' "$PORT_HITS" "$(lsof -nP -iTCP -sTCP:LISTEN 2>/dev/null | grep -F -- "$DATA_DIR" || true)")"
  fi
  # hyperbot pid set: lsof's -p takes a comma-separated list
  if [ -n "$S61_HB_PIDS" ]; then
    HB_CSV="$(s61_flat "$S61_HB_PIDS" | tr -s ' ' ',')"
    PORT_HITS="$(printf '%s\n%s' "$PORT_HITS" "$(lsof -nP -iTCP -sTCP:LISTEN -p "$HB_CSV" 2>/dev/null || true)")"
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
