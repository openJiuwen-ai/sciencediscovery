#!/usr/bin/env bash
# perf-wait-install-idle-mac.sh — wait until no process still runs out of the
# install dir, stopping the stragglers (P-009, the mac twin of
# perf-wait-install-idle-win.ps1).
#
# WHY THIS EXISTS. The packaged app starts detached background workers —
# micromamba creating the Python environment is the shape seen live on this
# platform (the mac smoke's kill_app_tree observed ppid=1 survivors 30s+
# after a SIGKILL) — and they are NOT children of the Electron process, so
# neither the app's exit nor a tree kill reaches them. On Windows an
# uninstaller that runs while they are alive cannot delete the executable
# they are running (Windows holds the file open; Package #62 left
# micromamba.exe behind that way). On macOS the delete usually succeeds but
# the RUNNING executable keeps its vnode alive: the directory entries
# vanish while the process keeps executing deleted files, and the residue
# check that runs next reports processes referencing now-deleted paths —
# residue the SMOKE created, not a shipping defect. Either way the honest
# sequence is the same as the win twin's.
#
# WHAT IT DOES, for every process whose command line references the install
# dir (other than this script's own process tree):
#   1. WAIT: give the workers a bounded window to finish on their own, so a
#      normal run is not interrupted mid-way;
#   2. STOP: whatever is still alive after the window is stopped by force —
#      the caller is about to remove the whole tree, so a half-created
#      environment under it does not matter;
#   3. CONFIRM: wait until none is left. If one refuses to die, the script
#      says which and exits 1 — the caller must not go on treating the tree
#      as clean.
#
# The install dir arrives by environment variable (SD_INSTALL_DIR_RESIDUE),
# never by argument: the residue check sweeps command lines for the path,
# and a path in this script's own argv would make it match itself (the F16
# shape — the win twin's exact argument).
#
# PATH SPELLINGS: a process's argv carries the path AS LAUNCHED ($TMPDIR is
# the /var/folders spelling on macOS while realpath normalizes to
# /private/var/folders), so BOTH spellings are swept, the same dual-spelling
# rule the residue check uses.
#
# Usage: application/scripts/perf-wait-install-idle-mac.sh
#   env: SD_INSTALL_DIR_RESIDUE  the dir to wait out (required)
#        SD_IDLE_WAIT_SECONDS    WAIT window, default 60
#        SD_IDLE_CONFIRM_SECONDS CONFIRM window, default 30
#
# Exit codes: 0 idle, 1 a process would not stop, 2 usage error.
set -uo pipefail

say() { echo "[perf-wait-install-idle-mac] $*"; }
die() { echo "[perf-wait-install-idle-mac] FAIL: $*" >&2; exit 2; }

INSTALL_DIR="${SD_INSTALL_DIR_RESIDUE:-}"
[ -n "$INSTALL_DIR" ] || die "missing install dir: set SD_INSTALL_DIR_RESIDUE (the path must not ride argv)"
[ -d "$INSTALL_DIR" ] || say "note: $INSTALL_DIR does not exist (already removed — sweeping by reference)"

WAIT_SECONDS="${SD_IDLE_WAIT_SECONDS:-60}"
CONFIRM_SECONDS="${SD_IDLE_CONFIRM_SECONDS:-30}"

# Both spellings of the dir (given + realpath): ps shows the argv as
# launched, so a single spelling misses processes launched under the other.
INSTALL_GIVEN="$INSTALL_DIR"
INSTALL_REAL="$(/usr/bin/python3 -c 'import os,sys; sys.stdout.write(os.path.realpath(sys.argv[1]))' "$INSTALL_DIR" 2>/dev/null || printf '%s' "$INSTALL_DIR")"

# My own process tree, to exclude from every sweep: this script's bash host
# has the path in no argv, but its PARENT (the caller — the smoke, or CI)
# may reference it in its own argv, and stopping the caller would fail the
# job for no reason. Bash cannot walk parents without a full ps snapshot;
# walk it once via ps -o ppid (self-parent chain, guard against loops).
SELF_PID=$$
MY_TREE="$SELF_PID"
walk="$SELF_PID"
while :; do
  parent="$(ps -o ppid= -p "$walk" 2>/dev/null | tr -d '[:space:]')"
  case "$parent" in ""|0|1|*[!0-9]*) break ;; esac
  case "$MY_TREE" in *" $parent "*|"$parent "*|*" $parent") break ;; esac  # loop guard
  MY_TREE="$MY_TREE $parent"
  walk="$parent"
done

# install_processes: prints one line "pid<TAB>command" per referencing
# process (excluding my tree), for the given spelling. The mac residue
# check's S6.1 evidence shape. The pid column's leading spaces are
# stripped first: ps right-aligns `pid=`, so a 4-digit pid's line starts
# with whitespace and the naive `%% *` parses an EMPTY pid (the sweep then
# sees nothing — measured on the stub test).
install_processes() {
  local needle="$1" pid cmd line
  ps axo pid=,command= 2>/dev/null | while IFS= read -r line; do
    line="${line#"${line%%[![:space:]]*}"}"
    pid="${line%% *}"
    cmd="${line#* }"
    case "$MY_TREE" in *" $pid "*|"$pid "*|*" $pid") continue ;; esac
    case "$cmd" in *" $needle"*|"$needle"*) printf '%s\t%s\n' "$pid" "$cmd" ;; esac
  done
}

sweep_all() {
  install_processes "$INSTALL_GIVEN"
  if [ "$INSTALL_GIVEN" != "$INSTALL_REAL" ]; then
    install_processes "$INSTALL_REAL"
  fi
}

count_proclist() {
  local total=0
  while IFS= read -r one; do
    total=$(( total + 1 ))
  done < "$1"
  printf '%s' "$total"
}

PROCS_FILE="$(mktemp "${TMPDIR:-/tmp}/sd-idle-procs.XXXXXX")" \
  || { echo "[perf-wait-install-idle-mac] FAIL: cannot create the process-list temp file under ${TMPDIR:-/tmp} — refusing to run fail-open" >&2; exit 2; }
trap 'rm -f "$PROCS_FILE"' EXIT
sweep_all | sort -u > "$PROCS_FILE" || true
COUNT="$(count_proclist "$PROCS_FILE")"

if [ "$COUNT" -eq 0 ]; then
  say "no process references $INSTALL_DIR"
  exit 0
fi
say "$COUNT process(es) still reference $INSTALL_DIR — waiting up to ${WAIT_SECONDS}s for them to finish:"
while IFS=$'\t' read -r pid cmd; do
  say "  pid=$pid $(printf '%s' "$cmd" | cut -c1-120)"
done < "$PROCS_FILE"

# 1. WAIT: poll until the set is empty or the window closes.
deadline=$(( SECONDS + WAIT_SECONDS ))
while [ "$SECONDS" -lt "$deadline" ]; do
  sleep 2
  sweep_all | sort -u > "$PROCS_FILE" || true
  COUNT="$(count_proclist "$PROCS_FILE")"
  if [ "$COUNT" -eq 0 ]; then
    say "they finished on their own"
    exit 0
  fi
done

# 2. STOP: the window closed with processes still alive.
say "$COUNT still alive after ${WAIT_SECONDS}s — stopping them (the tree is about to be removed)"
PIDS=""
while IFS=$'\t' read -r pid cmd; do
  PIDS="$PIDS $pid"
  if kill "$pid" 2>/dev/null; then
    say "  TERM pid=$pid"
  else
    say "  could not TERM pid=$pid"
  fi
done < "$PROCS_FILE"

# 3. CONFIRM: a kill that returned is not proof the process is gone, and a
# newly spawned child can reappear — re-sweep, escalate to KILL.
sleep 2
deadline=$(( SECONDS + CONFIRM_SECONDS ))
while [ "$SECONDS" -lt "$deadline" ]; do
  sweep_all | sort -u > "$PROCS_FILE" || true
  COUNT="$(count_proclist "$PROCS_FILE")"
  if [ "$COUNT" -eq 0 ]; then
    say "no process references $INSTALL_DIR any more"
    exit 0
  fi
  while IFS=$'\t' read -r pid cmd; do
    kill -9 "$pid" 2>/dev/null || true
  done < "$PROCS_FILE"
  sleep 2
done

sweep_all | sort -u > "$PROCS_FILE" || true
COUNT="$(count_proclist "$PROCS_FILE")"
if [ "$COUNT" -eq 0 ]; then
  say "no process references $INSTALL_DIR any more"
  exit 0
fi
say "RESIDUE — $COUNT process(es) would not stop:"
while IFS=$'\t' read -r pid cmd; do
  say "  pid=$pid"
  say "    cmd=$cmd"
done < "$PROCS_FILE"
exit 1
