#!/usr/bin/env bash
# perf-smoke-mac.sh — packaged .app first-launch smoke run for the timing
# gate (P3-1: build-mac.sh's missing "step 6").
#
# macOS FACTS this design is built on (learned the hard way, live run
# 2026-11-25): Electron resolves ~ via getpwuid, NOT $HOME — so a throwaway
# HOME does NOT relocate app.getPath("userData") or ("logs"). The smoke
# therefore works in the REAL home with three containment rails instead:
#
#   rail 1 — the data dir: the wizard state is (backed up,) seeded with
#     step=done + a throwaway dataDir, and restored on exit. Every heavy
#     first-run write (unpack 14k files, venv symlink rewrite, jw home)
#     lands in the dataDir — the throwaway keeps the real one untouched.
#     (The live run that taught this lesson rewrote the real venv python
#     symlinks to the smoke's .app copy because the seeded state was never
#     read and the real dataDir was used. Never again: seed the REAL
#     userData, restore it after.)
#   rail 2 — the log: shell.log is appended in the real
#     ~/Library/Logs/<name>/; the smoke records the byte offset before
#     launch and judges only the appended delta (rotation-safe: if the
#     file shrank past the offset, the whole file is the delta).
#   rail 3 — the single-instance lock: if a ScienceDiscovery is already
#     running the smoke instance would exit instantly (Electron lock) —
#     detect it up front and die with a clear message instead.
#
# The .app itself IS copied to a throwaway dir (first-launch shape, away
# from release/), and the launch env is minimal (env -i: strips the CI
# harness's ELECTRON_* vars; the stack runs on Electron's own binary so
# clean-machine needs nothing from PATH).
#
# Usage:
#   application/scripts/perf-smoke-mac.sh [path-to-.app] [gate-args...]
#
#   .app defaults to application/release/mac-arm64/ScienceDiscovery.app
#   (where build-mac.sh step 5 leaves it). Gate args pass through
#   (--hang-only on CI machines with no local baseline, P3-2).
#
# Exit codes (gate codes pass through; smoke-specific ones beyond them):
#   0  smoke ran AND the gate passed
#   1  gate: hang found (or --fail-on-regression escalated)
#   2  usage error (bad .app path / copy failed / instance already running)
#   3  gate: sessions exist but none judged (F1)
#   6  the app produced no judgable log delta at all
#   7  the first-chat chain broke before the ⑤ pairs could be measured:
#      a failed/cancelled/interrupted/stalled run, a settings PUT that did
#      not take, a mock that died at startup — a fixture fault wearing its
#      own name, never a ⑤ hang (F33/F34 rails; SD_SMOKE_NO_CHAT=1 opts
#      the whole chat out)
# (Timeout and mid-window crashes do NOT get their own codes: the partial
# log is handed to the gate so the HANG is judged from the log with full
# attribution — that is the smoke's whole point.)
#
# Environment:
#   SD_SMOKE_APP          override the .app path (same as argv[1])
#   SD_SMOKE_TIMEOUT_MS   AGENT-READY wait budget, default 300000 (5min —
#                         the agent-ready hang line is 180s, so the smoke
#                         outlives it and the gate gets to JUDGE the hang)
#   SD_SMOKE_KEEP=1       keep the throwaway dirs for debugging (paths
#                         printed on exit; default: wiped)
#   SD_SMOKE_NO_CHAT=1    skip the first-chat send (mock/validation runs
#                         against an .app that cannot serve the chain; the
#                         ⑤ rows then report the no-chat exemption)
#   SD_SMOKE_NO_LATER_CHAT=1  send the first chat only — no second message,
#                         so the ⑤b later-chat rows report "not measured"
#   SD_SMOKE_SKIP_LOCK=1  bypass the single-instance preflight (mock/
#                         validation runs against a developer's live
#                         instance only; CI runners never need it)
#   SD_SMOKE_LOG_OUT=path ALSO copy the judged delta to <path> (parent
#                         dirs created). CI sets this to a fixed path so
#                         first-run measurements upload as the P3-2
#                         baseline-collection artifact.
#
# SIGKILL honesty note: INT/TERM/HUP are trapped (restore + wipe via the
# EXIT handler), but a hard kill -9 leaves the real wizard-state.json
# seeded pointing at $SMOKE_DIR/data. Recovery is by hand: the backup taken
# before seeding lives at $SMOKE_DIR/wizard-state-backup-<name>.json, and
# $SMOKE_DIR's name is printed by the "wizard state seeded" step line —
# copy the backup back and delete $SMOKE_DIR.
set -euo pipefail

# --- locate everything from this script's own location ------------------------
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SHELL_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"
GATE="$SHELL_ROOT/scripts/perf-gate.mjs"

step() { printf '\n\033[1;36m[perf-smoke] %s\033[0m\n' "$*"; }
die()  { printf '\033[1;31m[perf-smoke] FAIL: %s\033[0m\n' "$*" >&2; exit "$2"; }

# settle_warmup: wait for the `[warmup] first-chat ... -> 200` line that
# completes the warmup-done pair, bounded by the SAME budget the gate judges
# by (sessions.*.warm['warmup-done'].hangMs), with a floor so a broken budget
# file never shortens the wait.
#
# Why this must run in BOTH rounds: warmup is fire-and-forget, kicked off in
# the very branch that emits AGENT-READY (application/src/main.ts). Killing
# the app the instant AGENT-READY appears therefore chops the pair off and the
# gate reports it missing — for the warm round that meant a guaranteed HANG on
# warmup-done, because round 2 had no settle window at all (round 1 did, F14).
# A fast machine sometimes wins the race (measured 614-863ms warmup-done in
# real runs); a cold catalog (~48s per first-chat-warmup.ts) never does, so the
# bug looked like "warmup never fires" instead of "the harness cuts it short".
#
# $1 = round label (for the step line)
# Returns 0 when the pair completed, 1 when the window elapsed or the app died.
settle_warmup() {
  local label="$1"
  local budget_ms cycles budget_src
  budget_ms="$(node -p "require('$SCRIPT_DIR/../scripts/perf-budget.json').sessions.warm['warmup-done'].hangMs" 2>/dev/null || printf 0)"
  case "$budget_ms" in (*[!0-9]*|"") budget_ms=0;; esac
  # F61: the message used to claim "from perf-budget.json" unconditionally,
  # so when the 20s floor supplied the number (missing file, unreadable
  # json, or a budget below the floor) the line named a source that did not
  # produce it. Track which one actually won and say that.
  if [ "$budget_ms" -ge 20000 ]; then
    budget_src="from perf-budget.json"
  elif [ "$budget_ms" -gt 0 ]; then
    budget_src="perf-budget.json said ${budget_ms}ms, raised to the 20s floor"
    budget_ms=20000
  else
    budget_src="20s floor (perf-budget.json unreadable)"
    budget_ms=20000
  fi
  cycles=$(( budget_ms / 1000 ))
  step "$label: settling (warmup window ${budget_ms}ms, ${budget_src})"
  local i
  for i in $(seq 1 "$cycles"); do
    tail -c +"$((LOG_OFFSET + 1))" "$LOG_PATH" 2>/dev/null | grep -q '\[warmup\] first-chat .*-> 200' && return 0
    kill -0 "$APP_PID" 2>/dev/null || return 1
    sleep 1
  done
  return 1
}

# Electron's app.name — and therefore BOTH ~/Library/{Logs,Application
# Support}/<name> — comes from package.json inside the asar. Observed live
# (2026-11-25 real-machine run): the packaged app writes
# ~/Library/Application Support/sd-shell/ and ~/Library/Logs/sd-shell/.
# The design doc's W1 leftover expects the productName (ScienceDiscovery);
# whichever way W1 lands, seeding/reading BOTH candidates keeps the smoke
# correct without it caring.
NAME_CANDIDATES=(sd-shell ScienceDiscovery)

# REAL_HOME via getpwuid, NOT expanduser: Electron resolves ~ through
# getpwuid and ignores $HOME on macOS, so a harness that sets $HOME would
# otherwise make the smoke seed/read a DIFFERENT home than the app's —
# reintroducing the wrong-directory bug the rails were built to avoid.
# getpwuid is the one resolver both sides agree on (F18).
REAL_HOME="$(/usr/bin/python3 -c 'import os,pwd,sys; sys.stdout.write(pwd.getpwuid(os.getuid()).pw_dir)')"
[ -d "$REAL_HOME" ] || die "cannot resolve the real home via getpwuid" 2
AS_DIR="$REAL_HOME/Library/Application Support"
LOGS_ROOT="$REAL_HOME/Library/Logs"

# --- argv ---------------------------------------------------------------------
APP="${1:-${SD_SMOKE_APP:-$SHELL_ROOT/release/mac-arm64/ScienceDiscovery.app}}"
[ $# -gt 0 ] && shift
GATE_ARGS=("$@")

[ -d "$APP" ] || die "no .app at $APP (pass the path or set SD_SMOKE_APP; \
build-mac.sh step 5 packs it at application/release/mac-arm64/)" 2
EXE_NAME="$(/usr/libexec/PlistBuddy -c 'Print :CFBundleExecutable' "$APP/Contents/Info.plist" 2>/dev/null || true)"
EXE_NAME="${EXE_NAME:-ScienceDiscovery}"
[ -x "$APP/Contents/MacOS/$EXE_NAME" ] || die "no executable in .app at $APP/Contents/MacOS/$EXE_NAME" 2
step "smoke target: $APP"

# [SD-PERF] G9: which backend this package carries, read from the .app's build
# manifest (Contents/Resources/version.json — the win smoke's
# resources\version.json is the same file; assemble-backend stamps
# agentBackend into it). Recorded on the scan-targets hand-off so the report
# can name the backend this run measured even when a size doc is absent.
# Empty when the manifest or field is missing: "not recorded", never a guess.
AGENT_BACKEND="$(/usr/bin/python3 -c 'import json,sys
try:
    v = json.load(open(sys.argv[1]))
    b = v.get("agentBackend")
    print(b.strip().lower() if isinstance(b, str) and b.strip() else "")
except Exception:
    print("")' "$APP/Contents/Resources/version.json" 2>/dev/null || true)"
AGENT_BACKEND="$(printf '%s' "$AGENT_BACKEND" | tr -cd 'a-z-')"
# The fixture vocabulary is the win smoke's (bundled-runtime / stub / external
# / none). This smoke never starts a mock Hyperbot stub and launches with
# env -i (no operator URL reaches the app), so a Hyperbot package that ships
# its bundled runtime is bundled-runtime and anything else is none.
HYPERBOT_FIXTURE="none"
if [ "$AGENT_BACKEND" = "hyperbot" ] && [ -e "$APP/Contents/Resources/backend/hyperbot/bin/node" ]; then
  HYPERBOT_FIXTURE="bundled-runtime"
fi
if [ -n "$AGENT_BACKEND" ]; then
  step "backend: $AGENT_BACKEND (fixture: $HYPERBOT_FIXTURE)"
else
  step "backend: not recorded in $APP/Contents/Resources/version.json (no agentBackend field)"
fi

# --- rail 3: single-instance lock preflight -----------------------------------
# SD_SMOKE_SKIP_LOCK=1 bypasses this preflight for mock/validation runs
# only (a mock .app is a plain script and holds no Electron lock, but the
# pgrep below would still see the developer's real running instance and
# block the test). CI runners are clean and never need it; a real smoke
# against a real .app must leave it unset.
if [ "${SD_SMOKE_SKIP_LOCK:-0}" != "1" ]; then
  if pgrep -f "ScienceDiscovery.app/Contents/MacOS" >/dev/null 2>&1; then
    die "a ScienceDiscovery instance is already running — the smoke instance would lose the Electron single-instance lock and exit instantly. Quit it first." 2
  fi
fi

# --- throwaway dirs ------------------------------------------------------------
KEEP="${SD_SMOKE_KEEP:-0}"
SMOKE_DIR="$(mktemp -d "${TMPDIR:-/tmp}/sd-perf-smoke.XXXXXX")"
DATA_DIR="$SMOKE_DIR/data"
APP_DIR="$SMOKE_DIR/Applications"
mkdir -p "$DATA_DIR" "$APP_DIR"

# ONE EXIT handler, both jobs, right order (F9: bash keeps exactly one trap
# per signal — a second `trap … EXIT` SILENTLY REPLACES the first, so the
# v2 script's separate wipe and restore traps never both ran; the wipe was
# dead code and every run leaked the copied .app + unpacked envs, hundreds
# of MB per run). The restore must run BEFORE the wipe: the wizard backups
# live inside $SMOKE_DIR.
# F18: the traps are installed BELOW, after cleanup_wizard/BACKUPS are
# defined — a failure between the old install point and the definitions
# would have hit "cleanup_wizard: command not found" and skipped BOTH the
# restore and the wipe.
# tree-kill the app (F26): the app's TERM/QUIT path reaps its children
# USUALLY, but anything it does not — the stack's detached provisioners
# (micromama env creation, observed live: ppid=1 survivor 30s+ after the
# SIGKILL) — survives as an orphan whose argv still references the
# throwaway .app/dataDir, and the residue check then reports residue the
# SMOKE created, not a shipping defect. Collect the app's descendant tree
# BEFORE the first TERM (children vanish from the table once reaped, so
# walk first, then signal). Let Electron quit and stop its stack before
# sweeping survivors, so its recovery handler cannot start a second stack. The
# survivors of a REAL quit-flow gap still surface: whatever the sweep
# above cannot kill (an unknown launcher) stays for the residue check —
# the F22-shape finding the gate exists to report.
tree_descendants() { # $1 = root pid -> prints the descendant pids, BFS
  # arrays, not string-splitting: the first cut of this walk built
  # queue/seen as space-joined strings and the very first iteration
  # parsed an empty head out of "100 " — the walk collected NOTHING.
  local root="$1" pid kids k s dup
  local -a queue=( "$root" ) seen=( "$root" )
  while [ "${#queue[@]}" -gt 0 ]; do
    pid="${queue[0]}"; queue=( ${queue[@]+"${queue[@]:1}"} )
    kids="$(pgrep -P "$pid" 2>/dev/null || true)"
    for k in $kids; do
      dup=0
      for s in ${seen[@]+"${seen[@]}"}; do [ "$s" = "$k" ] && { dup=1; break; }; done
      [ "$dup" = "1" ] && continue
      seen=( ${seen[@]+"${seen[@]}"} "$k" )
      queue=( ${queue[@]+"${queue[@]}"} "$k" )
      printf '%s\n' "$k"
    done
  done
}
kill_app_tree() { # $1 = the app's main pid
  local root="$1" pid deadline
  local tree
  local -a survivors=()
  tree="$(tree_descendants "$root")"
  kill -TERM "$root" 2>/dev/null || true
  # The desktop's stack stop allows up to 15 seconds, including forced cleanup.
  deadline=$((SECONDS + 18))
  while kill -0 "$root" 2>/dev/null && [ "$SECONDS" -lt "$deadline" ]; do
    sleep 0.2
  done
  if kill -0 "$root" 2>/dev/null; then
    kill -KILL "$root" 2>/dev/null || true
    wait "$root" 2>/dev/null || true
  fi
  for pid in $tree; do
    if kill -0 "$pid" 2>/dev/null; then survivors+=("$pid"); fi
  done
  if [ "${#survivors[@]}" -gt 0 ]; then
    kill -TERM "${survivors[@]}" 2>/dev/null || true
    sleep 3
    kill -KILL "${survivors[@]}" 2>/dev/null || true
  fi
}

cleanup() {
  # kill the app first on signal paths: a live Electron child would re-write
  # wizard-state.json AFTER the restore below and re-point the real install
  # at the throwaway dir the next line deletes (HongyeZhou's blocking case).
  if [ -n "${APP_PID:-}" ] && kill -0 "$APP_PID" 2>/dev/null; then
    kill_app_tree "$APP_PID"
  fi
  # the mock model server is a smoke-owned loopback fixture — never let it
  # outlive the script (the residue check would otherwise report it).
  if [ -n "${MOCK_PID:-}" ] && kill -0 "$MOCK_PID" 2>/dev/null; then
    kill "$MOCK_PID" 2>/dev/null || true
  fi
  cleanup_wizard
  if [ "$KEEP" = "1" ]; then
    printf '[perf-smoke] KEEP=1 — kept for debugging: %s\n' "$SMOKE_DIR" >&2
  else
    rm -rf "$SMOKE_DIR"
  fi
}
# INT/TERM/HUP: Ctrl-C out of a five-minute wait, CI cancellation, a lost
# terminal — without these traps NONE of the cleanup ran on the signal path
# (cleanup_wizard was EXIT-only), leaving the real wizard-state.json pointed
# at the throwaway data dir: the user's next real launch opens on an empty
# workspace with nothing telling them why (HongyeZhou, blocking). The signal
# handler kills the app and exits nonzero — the EXIT trap then restores and
# wipes, so the order and the single-handler rule both hold.
on_signal() {
  printf '\n[perf-smoke] caught signal — killing app, restoring, wiping\n' >&2
  exit 130
}

# REALPATH FORM for the data dir: on macOS $TMPDIR is the /var/folders/...
# spelling while Electron's process.resourcesPath is realpath'd to
# /private/var/folders/... . bootstrap's fixVenvLaunchers computes the venv
# python symlink as posixRelative(<venvBinDir>, <resourcesPath python>) —
# with MISMATCHED spellings relpath finds no common prefix and emits
# "hop-to-root + absolute" links that resolve to /private/private/... and
# DIE (observed live, run 2: start-stack fail-fasted on the broken venv).
# Seeding the dataDir in the SAME /private spelling the app sees makes the
# relative hop correct. (App-side latent bug worth an issue — trigger,
# precisely: fixVenvLaunchers only breaks when the symlink's PARENT dir is
# later resolved under the other spelling (/private added), because
# posix.relative walks to the root and lands one component short; a dataDir
# that merely differs from the .app spelling is not enough by itself.)
DATA_DIR="$(/usr/bin/python3 -c 'import os,sys; sys.stdout.write(os.path.realpath(sys.argv[1]))' "$DATA_DIR")"

# --- rail 1: wizard state — backup, seed, restore-on-exit -----------------------
# The REAL userData is used (Electron ignores $HOME on macOS): back up any
# existing wizard-state.json under BOTH name candidates, seed ours, and
# restore on exit via the cleanup trap installed below (F9: one handler,
# restore first, wipe second — the backups live inside $SMOKE_DIR; the
# install sits HERE, after every handler it calls is defined — F18).
BACKUPS=()
cleanup_wizard() {
  # ${arr[@]+...} guard: macOS still ships bash 3.2, where "${arr[@]}" on an
  # EMPTY array is an unbound-variable error under set -u (F10 shape).
  for spec in ${BACKUPS[@]+"${BACKUPS[@]}"}; do
    UD="${spec%%|*}"; BAK="${spec#*|}"
    if [ -f "$BAK" ]; then mv "$BAK" "$UD/wizard-state.json"; else rm -f "$UD/wizard-state.json"; fi
  done
}
trap cleanup EXIT
trap on_signal INT TERM HUP
for NAME in "${NAME_CANDIDATES[@]}"; do
  UD="$AS_DIR/$NAME"
  mkdir -p "$UD"
  BAK="$SMOKE_DIR/wizard-state-backup-$NAME.json"
  if [ -f "$UD/wizard-state.json" ]; then cp "$UD/wizard-state.json" "$BAK"; fi
  BACKUPS+=("$UD|$BAK")
  # step=done routes past the interactive data-dir wizard (an interactive UI
  # flow never reaches the packaged bootstrap, never emits the kind flag —
  # the gate would exit 3, F1 shape); dataDir pins the throwaway so first-run
  # provisioning (unpack/venv/jw) cannot touch the real data.
  printf '{"step":"done","dataDir":"%s","completedAt":"%s"}\n' \
    "$DATA_DIR" "$(date -u +%Y-%m-%dT%H:%M:%S.000Z)" > "$UD/wizard-state.json"
done
step "wizard state seeded (step=done, dataDir=$DATA_DIR, real userData, backups taken)"

# --- rail 2: log offset BEFORE launch (rotation-safe delta) --------------------
# Record the pre-launch offset of EVERY name candidate, not just the first
# one that exists: the app writes the log dir its packaged package.json
# name says, and a stale shell.log under the OTHER name (old install, other
# build) must not steal the run with an empty delta and exit 6 (HongyeZhou
# rail finding). Evidence-driven: whichever candidate the app actually
# appends to is the one the delta wait locks onto — same shape as the
# verdict layer's copyPathSkipped (key on evidence, not on a guess).
LOG_PATHS=(); LOG_OFFSETS=()
for NAME in "${NAME_CANDIDATES[@]}"; do
  L="$LOGS_ROOT/$NAME/shell.log"
  LOG_PATHS+=("$L")
  if [ -f "$L" ]; then
    LOG_OFFSETS+=("$(stat -f%z "$L")")
  else
    LOG_OFFSETS+=(0)
  fi
done
LOG_PATH=""; LOG_OFFSET=0   # locked by log_delta_ready once a delta appears
step "log candidates: ${LOG_PATHS[*]} (offsets ${LOG_OFFSETS[*]}; judging only the appended delta)"

# --- rail 2b: api.log offset BEFORE launch ----------------------------------------
# The [api] sd-perf lines (first-chat S5.x segments) land in the payload's
# OWN dataDir: <dataDir>/logs/api.log — a separate file from shell.log. The
# judge needs BOTH timelines in one document (the parser pairs api-domain
# events by wall clock): fold the api.log delta into JUDGE_LOG the same way
# the shell.log delta is. Record the pre-launch offset here so the fold is
# rotation-safe in the same delta-anchor shape as rail 2.
API_LOG="$DATA_DIR/logs/api.log"
if [ -f "$API_LOG" ]; then
  API_LOG_OFFSET=$(stat -f%z "$API_LOG")
else
  API_LOG_OFFSET=0
fi

# append_api_log_delta: fold api.log's growth since the last fold into the
# judged log. $1 = offset to fold FROM. Prints nothing; best-effort (an
# unreadable api.log degrades to the shell-only timeline, the same evidence
# the pre-D8 gate had — never fails the smoke).
append_api_log_delta() {
  local from="$1" size
  [ -f "$API_LOG" ] || return 0
  size=$(stat -f%z "$API_LOG" 2>/dev/null || printf 0)
  if [ "$size" -lt "$from" ]; then
    # rotated mid-smoke: the whole fresh file is this run's delta
    cat "$API_LOG" >> "$JUDGE_LOG" 2>/dev/null || true
  elif [ "$size" -gt "$from" ]; then
    tail -c +"$((from + 1))" "$API_LOG" >> "$JUDGE_LOG" 2>/dev/null || true
  fi
}

# --- fresh copy of the .app (first-launch shape) --------------------------------
step "copying .app -> $APP_DIR"
BIN="$APP_DIR/$(basename "$APP")/Contents/MacOS/$EXE_NAME"
# realpath the source too: keep the /private spelling everywhere so the
# app's resourcesPath and the seeded dataDir share one prefix (see the
# DATA_DIR realpath note above — the venv symlink hop depends on it).
APP_SRC="$(/usr/bin/python3 -c 'import os,sys; sys.stdout.write(os.path.realpath(sys.argv[1]))' "$APP")"
# ditto --noqtn, NOT cp -R (F58). A .app copied out of a quarantined DMG
# inherits com.apple.quarantine, and on macOS 26/27 a quarantined bundle
# launched from anywhere but /Applications stalls in dyld's first-launch
# policy check: the process sits in _dyld_start at ~32KB RSS producing
# ZERO stdout and ZERO log delta until the smoke's full AGENT-READY budget
# burns out, then exits 6 ("no log delta") — a harness artifact that reads
# exactly like a product hang. Measured on this box: same bundle, same
# env -i, /Applications = AGENT-READY in 2.3s; copied with cp -R to /tmp,
# ~/Desktop or an /Applications subdir = stalled; copied with --noqtn to
# /tmp = AGENT-READY in 5.7s. --noqtn strips the mark at copy time, which
# is what the throwaway copy means (it is our bytes, not a download), so
# the smoke measures the app instead of the quarantine gate.
ditto --noqtn "$APP_SRC" "$APP_DIR/$(basename "$APP")" || die "failed to copy .app into $APP_DIR" 2
[ -x "$BIN" ] || die "copied .app lost its executable at $BIN" 2

# --- launch + wait for AGENT-READY ------------------------------------------------
TIMEOUT_MS="${SD_SMOKE_TIMEOUT_MS:-300000}"
step "launching (${TIMEOUT_MS}ms budget for AGENT-READY)"

# env -i: minimal env, strips the harness's ELECTRON_* vars. The stack runs
# on Electron's own binary (ELECTRON_RUN_AS_NODE) and the payload carries
# its own python — nothing from PATH is needed beyond system tools.
env -i \
  HOME="$REAL_HOME" \
  PATH="/usr/bin:/bin:/usr/sbin:/sbin" \
  LANG="en_US.UTF-8" \
  ELECTRON_NO_ATTACH_CONSOLE=1 \
  "$BIN" > "$SMOKE_DIR/app-stdout.log" 2>&1 &
APP_PID=$!
printf '[perf-smoke] app pid %s\n' "$APP_PID" >&2

# log_delta_ready scans ALL candidates and locks onto the one that BOTH grew
# past its pre-launch offset AND carries the smoke app's own evidence
# (AGENT-READY in the delta) — the stale-file race dies here: a stale
# sd-shell/shell.log that never grows is never picked, and a file growing
# for unrelated reasons (only possible with the lock preflight bypassed)
# has no AGENT-READY to offer. LOG_PATH/LOG_OFFSET are locked together so
# the rest of the script (delta extract, gate, artifact copy) works on the
# one true file. Evidence-driven, the same shape as the verdict layer's
# copyPathSkipped: key on evidence, not on a guess.
# F15: size < offset on a candidate means the app ROTATED the log at launch
# (5MB cap, renameSync to .1) — the fresh file IS this run's delta: lock it
# with offset 0. Requiring growth past an offset that no longer exists
# burns the full wait and exits 6 on a healthy launch.
log_delta_ready() {
  local i L size
  for i in "${!LOG_PATHS[@]}"; do
    L="${LOG_PATHS[$i]}"
    [ -f "$L" ] || continue
    size=$(stat -f%z "$L" 2>/dev/null || printf 0)
    if [ "$size" -lt "${LOG_OFFSETS[$i]}" ]; then
      # rotation: the fresh file IS the delta. Grep the WHOLE file, no byte
      # cap (F19): this file is small by construction — it only started
      # existing at this smoke's launch — and it is the one candidate that
      # can ever lock (size < offset stays true for the rest of the run);
      # a cap would just re-create the F15 false-timeout behind a byte limit.
      if grep -q 'AGENT-READY' "$L" 2>/dev/null; then
        LOG_PATH="$L"; LOG_OFFSET=0
        return 0
      fi
      continue
    fi
    [ "$size" -gt "${LOG_OFFSETS[$i]}" ] || continue
    if tail -c +"$((${LOG_OFFSETS[$i]} + 1))" "$L" 2>/dev/null | grep -q 'AGENT-READY'; then
      LOG_PATH="$L"; LOG_OFFSET="${LOG_OFFSETS[$i]}"
      return 0
    fi
  done
  return 1
}

# lock_grown_delta: the app DIED before AGENT-READY (exited path) — pick the
# candidate whose delta still smells like the smoke app ([perf] lines), else
# the only one that grew (or was rotated: F15, fresh file = whole delta).
# Nothing grew anywhere -> LOG_PATH stays empty and the extract step fails
# with exit 6, which is the honest verdict there.
lock_grown_delta() {
  local i L size
  for i in "${!LOG_PATHS[@]}"; do
    L="${LOG_PATHS[$i]}"
    [ -f "$L" ] || continue
    size=$(stat -f%z "$L" 2>/dev/null || printf 0)
    if [ "$size" -lt "${LOG_OFFSETS[$i]}" ]; then
      # rotation: the fresh file IS the delta — whole file, no cap (F19)
      if grep -q '\[perf\]' "$L" 2>/dev/null; then
        LOG_PATH="$L"; LOG_OFFSET=0
        return 0
      fi
      continue
    fi
    [ "$size" -gt "${LOG_OFFSETS[$i]}" ] || continue
    if tail -c +"$((${LOG_OFFSETS[$i]} + 1))" "$L" 2>/dev/null | grep -q '\[perf\]'; then
      LOG_PATH="$L"; LOG_OFFSET="${LOG_OFFSETS[$i]}"
      return 0
    fi
  done
  for i in "${!LOG_PATHS[@]}"; do
    L="${LOG_PATHS[$i]}"
    [ -f "$L" ] || continue
    size=$(stat -f%z "$L" 2>/dev/null || printf 0)
    if [ "$size" -lt "${LOG_OFFSETS[$i]}" ]; then
      # rotation: the fresh file IS the delta
      LOG_PATH="$L"; LOG_OFFSET=0
      return 0
    fi
    if [ "$size" -gt "${LOG_OFFSETS[$i]}" ]; then
      LOG_PATH="$L"; LOG_OFFSET="${LOG_OFFSETS[$i]}"
      return 0
    fi
  done
  return 1
}

DEADLINE=$(( $(date +%s) * 1000 + TIMEOUT_MS ))
STATE="timeout"    # ready | exited | timeout

# send_first_chat: drive one real chat through the packaged app's API so the
# ⑤ first-chat segments are measured, not exempted. Steps (each best-effort,
# any failure returns nonzero and the caller logs it):
#   1. the control API origin comes from the log's own HEALTH-200 line (the
#      epoch-shifted port is only knowable from evidence the app emitted)
#   2. the Bearer token lives at $DATA_DIR/secrets/auth-token
#   3. sd-mock-model.mjs serves /v1/chat/completions on a loopback port;
#      POST /api/models registers it as the session's model
#   4. POST /api/inbox creates (or returns) the inbox project + first
#      session; PUT its settings onto the mock model
#   5. POST /api/sessions/<id>/messages opens the SSE run — read the stream
#      with a bounded timeout; the run reaching a terminal status (or the
#      api.log going quiet) is the done signal
# The chat must finish BEFORE the smoke kills the app (the api segments'
# done events are the whole point), so the wait is bounded by the ⑤
# budgets the gate will judge by — same derive-from-budget discipline as
# the settle window above.
send_first_chat() {
  # 1. API origin from the run's own HEALTH-200 evidence
  local delta health_url api_origin
  delta="$(tail -c +"$((LOG_OFFSET + 1))" "$LOG_PATH" 2>/dev/null || true)"
  # the line's shape: "[perf] HEALTH-200 elapsed=6443ms url=http://127.0.0.1:4410/api/health"
  # (elapsed rides between the event name and the url — grep the bare URL)
  health_url="$(printf '%s\n' "$delta" | grep -o 'url=http://127.0.0.1:[0-9]*/api/health' | tail -1 | sed 's/^url=//')"
  [ -n "$health_url" ] || { printf '[perf-smoke] no HEALTH-200 in the delta — cannot address the API\n' >&2; return 1; }
  api_origin="${health_url%/api/health}"
  # 2. the Bearer token the app itself issued for this data dir
  local token_file="$DATA_DIR/secrets/auth-token" token
  [ -f "$token_file" ] || { printf '[perf-smoke] no auth token at %s\n' "$token_file" >&2; return 1; }
  token="$(tail -c +1 "$token_file" | tr -d '[:space:]')"
  [ -n "$token" ] || { printf '[perf-smoke] auth token is empty\n' >&2; return 1; }
  # 3. the mock model endpoint (loopback; the smoke owns both ends).
  #    Port 0 lets the kernel assign AND bind atomically — the old
  #    bind→close→listen probe had a TOCTOU window where another process
  #    could take the port between the probe and the mock's listen, leaving
  #    a registered endpoint that is dead (F34). The mock prints the port
  #    it actually bound; read it from the log with a bounded wait.
  node "$SCRIPT_DIR/sd-mock-model.mjs" 0 > "$SMOKE_DIR/mock-model.log" 2>&1 &
  MOCK_PID=$!
  local mock_port mock_waits=0
  mock_port=""
  while [ $mock_waits -lt 50 ]; do
    mock_port="$(grep -o 'listening on 127.0.0.1:[0-9]*' "$SMOKE_DIR/mock-model.log" 2>/dev/null | tail -1 | sed 's/.*://')"
    [ -n "$mock_port" ] && kill -0 "$MOCK_PID" 2>/dev/null && break
    kill -0 "$MOCK_PID" 2>/dev/null || break
    mock_waits=$(( mock_waits + 1 ))
    sleep 0.1
  done
  [ -n "$mock_port" ] && kill -0 "$MOCK_PID" 2>/dev/null \
    || { printf '[perf-smoke] mock model failed to start (see %s)\n' "$SMOKE_DIR/mock-model.log" >&2; kill "$MOCK_PID" 2>/dev/null || true; return 1; }
  MOCK_PORT="$mock_port"
  # 4. register the mock model; find the inbox session; point the session at
  #    it. All requests share the Bearer token. apiProtocol is the wire family
  #    ("openai-chat-completions" — "openai" alone is a variant, rejected),
  #    and the apiToken satisfies dispatch (runs/index.ts gates on it; the
  #    mock ignores auth). The inbox endpoint returns the Project, not a
  #    session — sessions come from GET /api/projects/:id/sessions.
  local model_id project_id session_id
  model_id="$(curl -sS --max-time 10 -X POST "$api_origin/api/models" \
    -H "Authorization: Bearer $token" -H 'content-type: application/json' \
    -d '{"name":"sd-smoke-mock","baseUrl":"http://127.0.0.1:'"$MOCK_PORT"'/v1","model":"sd-mock","apiProtocol":"openai-chat-completions","apiToken":"sd-smoke-mock-token"}' \
    | python3 -c 'import json,sys; print(json.load(sys.stdin).get("id",""))' 2>/dev/null || true)"
  [ -n "$model_id" ] || { printf '[perf-smoke] mock model registration failed\n' >&2; kill "$MOCK_PID" 2>/dev/null || true; return 1; }
  project_id="$(curl -sS --max-time 10 -X POST "$api_origin/api/inbox" \
    -H "Authorization: Bearer $token" -H 'content-type: application/json' -d '{}' \
    | python3 -c 'import json,sys; print(json.load(sys.stdin).get("id",""))' 2>/dev/null || true)"
  [ -n "$project_id" ] || { printf '[perf-smoke] inbox project creation failed\n' >&2; kill "$MOCK_PID" 2>/dev/null || true; return 1; }
  session_id="$(curl -sS --max-time 10 "$api_origin/api/projects/$project_id/sessions?state=all" \
    -H "Authorization: Bearer $token" \
    | python3 -c 'import json,sys; d=json.load(sys.stdin); print(d[0].get("id","") if isinstance(d,list) and d else "")' 2>/dev/null || true)"
  if [ -z "$session_id" ]; then
    session_id="$(curl -sS --max-time 10 -X POST "$api_origin/api/projects/$project_id/sessions" \
      -H "Authorization: Bearer $token" -H 'content-type: application/json' -d '{}' \
      | python3 -c 'import json,sys; print(json.load(sys.stdin).get("id",""))' 2>/dev/null || true)"
  fi
  [ -n "$session_id" ] || { printf '[perf-smoke] inbox session lookup failed\n' >&2; kill "$MOCK_PID" 2>/dev/null || true; return 1; }
  # point the session at the mock model — and CHECK the write took (F34:
  # the PUT used to discard status and body; a rejected or silently-ignored
  # settings write left the session on its default model, the run failed at
  # dispatch with no credentials, and the seven later pairs read as ⑤ hangs
  # — a fixture fault wearing a product verdict). The PUT's response body
  # IS the settings doc (replaceSessionSettings returns the same shape as
  # GET .../settings), so verify effective.modelId round-trips.
  local settings_doc effective_model
  settings_doc="$(curl -sS --max-time 10 -X PUT "$api_origin/api/sessions/$session_id/settings" \
    -H "Authorization: Bearer $token" -H 'content-type: application/json' \
    -d '{"modelId":"'"$model_id"'"}' 2>/dev/null || true)"
  effective_model="$(printf '%s' "$settings_doc" | python3 -c 'import json,sys; print(json.load(sys.stdin).get("effective",{}).get("modelId",""))' 2>/dev/null || true)"
  [ "$effective_model" = "$model_id" ] \
    || { printf '[perf-smoke] session settings PUT did not take effect (effective modelId=%s, expected %s) — a settings-write failure is a fixture fault, not a ⑤ hang\n' "${effective_model:-<none>}" "$model_id" >&2; kill "$MOCK_PID" 2>/dev/null || true; return 1; }
  # 5. open the SSE run and drain it (bounded — the run writes its api
  #    segments regardless of how long the model stream stays open; the
  #    mock closes it immediately).
  # F39: the wait, the curl cut, and the drain all read ONE number — the
  # end-to-end first-chat window budget the gate judges ⑤ by. The wait must
  # be at least as long as the window the gate holds the run to: cutting
  # earlier would kill a run the gate would have judged on time, and the
  # missing terminal mark would then read as a harness stall.
  #
  # This used to SUM the eight segment hang budgets (325 s). That arithmetic
  # was wrong in the same way the old "components do not add up" reading
  # was: the segments are nested (agent-build wraps skills-list and
  # skills-import, first-byte contains model-dispatch, recording-done sits
  # in the tail), so summing them counts the same milliseconds several
  # times and produces a number that is not a duration of anything. The
  # window budget is the coherent bound — it is the total the gate actually
  # enforces (see parse-perf-timeline.mjs firstChatAccounting).
  local chat_budget_ms chat_budget_s chat_rounds
  chat_budget_ms="$(node -p "const b=require('$SCRIPT_DIR/../scripts/perf-budget.json').sessions.first; ((b['first-chat-e2e']||{}).hangMs) || 180000" 2>/dev/null || printf 180000)"
  case "$chat_budget_ms" in (*[!0-9]*|"") chat_budget_ms=180000;; esac
  chat_budget_s=$(( chat_budget_ms / 1000 ))
  chat_rounds=$(( chat_budget_ms / 2000 ))
  step "first chat: session=$session_id model=$model_id mock=127.0.0.1:$MOCK_PORT (budget ${chat_budget_s}s)"
  if ! send_chat_message first-chat 'smoke first chat' "$api_origin" "$token" "$session_id" "$chat_budget_s" "$chat_rounds"; then
    kill "$MOCK_PID" 2>/dev/null || true
    return 1
  fi
  # --- the LATER chat (SD-PERF-⑤b) --------------------------------------------
  # The owner asked for a duration case for a later chat next to the first one
  # (12-16: 「首对话加个后续对话的时长用例？」). Same session, same mock, sent
  # only after the first chat has COMPLETED — never concurrently, or the two
  # runs would interleave in api.log and neither window could be cut cleanly.
  #
  # Its failure does NOT fail the smoke: the first chat is the measurement the
  # gate has always judged, and a later-chat fault must not take it down. The
  # gate judges the later chat from whatever reached the log; a missing window
  # reports "not measured", never a number.
  if [ "${SD_SMOKE_NO_LATER_CHAT:-0}" != "1" ]; then
    step "later chat: same session $session_id (the data dir's 2nd chat)"
    if ! send_chat_message later-chat 'smoke later chat' "$api_origin" "$token" "$session_id" "$chat_budget_s" "$chat_rounds"; then
      printf '[perf-smoke] WARN: the later chat did not complete — ⑤b will report not measured (the first chat above is unaffected)\n' >&2
    fi
  fi
  kill "$MOCK_PID" 2>/dev/null || true
  return 0
}

# send_chat_message <label> <text> <api_origin> <token> <session_id> <budget_s> <rounds>
# Send ONE chat message on an already-prepared session and wait for the run to
# reach a terminal status. Shared by the first chat and the later chat so the
# two can never differ in how they wait or in how they read the outcome. The
# SSE stream lands in <SMOKE_DIR>/<label>-sse.log. Returns non-zero unless the
# run reached a terminal COMPLETED status (F34/F40: the drain's exit is not a
# verdict).
send_chat_message() {
  local label="$1" text="$2" api_origin="$3" token="$4" session_id="$5" chat_budget_s="$6" chat_rounds="$7"
  local sse_log="$SMOKE_DIR/$label-sse.log"
  curl -sN --max-time "$chat_budget_s" -X POST "$api_origin/api/sessions/$session_id/messages" \
    -H "Authorization: Bearer $token" -H 'content-type: application/json' \
    -d "{\"content\":\"$text\"}" > "$sse_log" 2>&1 || true
  # The run's terminal status is the strongest done signal. Key order in the
  # serialised frame is an implementation detail, so both orders are accepted
  # as alternatives ON ONE LINE (each SSE event is one `data: {json}` line);
  # two independent greps over the whole file would let a tool frame carrying
  # "status":"completed" plus a run.status frame carrying "running" satisfy
  # both on different lines — the exact false green this shape removes. The
  # bare event-type forms are anchored to the serialised key so a frame
  # merely quoting the name cannot match (F12 / F40 / R-C19).
  #
  # The names `chat_done_re` / `chat_dead_re` / `chat_is_done` / `chat_is_dead`
  # are load-bearing: test/perf-smoke-terminal.test.mjs reads the patterns out
  # of this file by name so its assertions follow the implementation rather
  # than a copy that could drift.
  #
  # F40: the terminal set matches the schema's own RunStatus terminal values
  # (packages/schema/src/session.ts: interrupted is a real terminal status),
  # and both the JSON shape ("status":"failed") and the bare event name
  # (run.failed) are accepted.
  chat_done_re='"type":"run\.status".*"status":"completed"\|"status":"completed".*"type":"run\.status"\|"type":"run\.completed"'
  chat_dead_re='"type":"run\.status".*"status":"\(failed\|cancelled\|interrupted\)"\|"status":"\(failed\|cancelled\|interrupted\)".*"type":"run\.status"\|"type":"run\.\(failed\|cancelled\|interrupted\)"'
  # $1 = the SSE log to read. A local variable cannot be seen by a shell
  # function, so the stream file is passed in rather than closed over.
  chat_is_done() { grep -q "$chat_done_re" "$1" 2>/dev/null; }
  chat_is_dead() { grep -q "$chat_dead_re" "$1" 2>/dev/null; }
  local i
  for i in $(seq 1 "$chat_rounds"); do
    chat_is_done "$sse_log" && break
    chat_is_dead "$sse_log" && break
    kill -0 "$APP_PID" 2>/dev/null || break
    sleep 2
  done
  # F34: the drain loop's exit is NOT a verdict — a chat whose run failed,
  # was cancelled, or never reached a terminal status within the budget is
  # a fixture-side (or product) failure the ⑤ pairs would misread as hangs.
  # Consult the terminal status and name the failure explicitly.
  if chat_is_dead "$sse_log"; then
    printf '[perf-smoke] %s run reached a FAILED/CANCELLED/INTERRUPTED terminal status (sse log: %s) — the ⑤ chain broke mid-run, not a segment hang\n' "$label" "$sse_log" >&2
    return 1
  fi
  if ! chat_is_done "$sse_log"; then
    printf '[perf-smoke] %s run never reached a terminal status within the chat budget (%ss, sse log: %s) — the run stalled\n' "$label" "$chat_budget_s" "$sse_log" >&2
    return 1
  fi
  printf '[perf-smoke] %s drained (budget %ss, sse log: %s)\n' "$label" "$chat_budget_s" "$sse_log" >&2
  return 0
}

while :; do
  if log_delta_ready && tail -c +"$((LOG_OFFSET + 1))" "$LOG_PATH" 2>/dev/null | grep -q 'AGENT-READY'; then
    STATE="ready"
    break
  fi
  if ! kill -0 "$APP_PID" 2>/dev/null; then
    STATE="exited"
    break
  fi
  [ "$(date +%s)" -lt $((DEADLINE / 1000)) ] || break
  sleep 2
done

# warmup-done pairs AGENT-READY with the first-chat 200 several seconds
# later; judging the instant AGENT-READY appears would chop that pair off
# and misreport it missing. Settle first (or drain what there is if the
# app died).
case "$STATE" in
  ready)
    # F14: the settle window must COVER the warmup the gate is about to
    # judge — a literal 20s truncates a healthy 20-60s warmup (cold catalog
    # ~48s per first-chat-warmup.ts) and the gate reads the missing pair
    # as a HANG. settle_warmup derives the window from the SAME budget the
    # gate judges by (warmup-done hangMs), with a floor so a broken budget
    # file never shortens the wait.
    settle_warmup "round 1" || true
    # --- send a real first chat (the ⑤ metric's own measurement) ---------------
    # A launch-only smoke leaves the api-domain 8 segments skipped (the
    # no-chat exemption) — every local run and every scheduled smoke then
    # reports ⑤ as unmeasured (F27). Send one message so the full first
    # chat chain (run-enqueue → recording-done) actually runs and ⑤ gets
    # judged. The smoke machine has no real model credentials, so a
    # one-file OpenAI-compatible mock (sd-mock-model.mjs) answers the
    # dispatch — the timing under measurement is the SCHEDULING chain, not
    # the model.
    # F33: the chat is MANDATORY unless SD_SMOKE_NO_CHAT=1 opts out. The
    # chat is the ONLY source of the eight api pairs; a best-effort
    # failure would leave the session with shell rows + eight skipped api
    # rows, the gate would exit 0 (rows exist), and the job would read
    # green while ⑤ was never measured — the exact W25/F1 shape this
    # smoke exists to end. Die instead: a broken chat chain is a real
    # defect to fix, not weather to wait out.
    # SD_SMOKE_NO_CHAT=1 keeps the no-chat behaviour (mock/validation
    # runs against an .app that cannot serve the chain; the ⑤ rows then
    # carry the no-chat exemption).
    if [ "${SD_SMOKE_NO_CHAT:-0}" != "1" ]; then
      send_first_chat || die "first chat failed — the ⑤ api segments cannot be measured (fix the chain or set SD_SMOKE_NO_CHAT=1 for a launch-only smoke)" 7
    fi
    kill_app_tree "$APP_PID"
    ;;
  exited)
    step "app exited during the smoke window — judging whatever it logged"
    ;;
  timeout)
    step "no AGENT-READY within ${TIMEOUT_MS}ms — judging the log (a hang the gate should name)"
    kill_app_tree "$APP_PID"
    ;;
esac
wait "$APP_PID" 2>/dev/null || true

# state branches that ended without a locked candidate (app died or timed
# out before AGENT-READY): lock whatever the app DID write so the partial
# log still reaches the gate — that is the smoke's whole point. Ready runs
# are already locked by log_delta_ready's AGENT-READY evidence check.
if [ -z "$LOG_PATH" ]; then
  lock_grown_delta || true
fi

# --- extract the delta and judge --------------------------------------------------
JUDGE_LOG="$SMOKE_DIR/smoke-shell.log"
if [ -n "$LOG_PATH" ] && [ -f "$LOG_PATH" ]; then
  SIZE=$(stat -f%z "$LOG_PATH")
  if [ "$SIZE" -lt "$LOG_OFFSET" ]; then
    # rotation happened mid-smoke: the whole file is this run's
    cp "$LOG_PATH" "$JUDGE_LOG"
  else
    tail -c +"$((LOG_OFFSET + 1))" "$LOG_PATH" > "$JUDGE_LOG"
  fi
fi
[ -s "$JUDGE_LOG" ] || die "app produced no log delta under any of: ${LOG_PATHS[*]} (see $SMOKE_DIR/app-stdout.log)" 6

# fold the round-1 api.log delta (the first-chat segments, if any landed)
# into the judged log — see the rail 2b comment — then re-seed the offset
# so round 2's fold below starts from HERE (no double-fold of round 1).
append_api_log_delta "$API_LOG_OFFSET"
API_LOG_OFFSET=$(stat -f%z "$API_LOG" 2>/dev/null || printf 0)
# F33, second rail: the chat succeeded but did its pairs LAND? A sent chat
# whose api.log lines never reached the judged log (a fold bug, a log path
# change, an app that writes the pairs elsewhere) would judge ⑤ as skipped
# while the gate exits 0 on the shell rows — the same silent-unmeasured as
# the fail-soft branch above. Assert the evidence directly: the first chat
# chain's opening pair must be present in the log the gate is about to
# read. NO_CHAT runs (opt-out) and non-ready states (exited/timeout — no
# chat was attempted, the launch verdicts stand) are exempt.
if [ "${SD_SMOKE_NO_CHAT:-0}" != "1" ] && [ "$STATE" = "ready" ]; then
  grep -q 'event=sd-perf component=run-enqueue phase=done' "$JUDGE_LOG" 2>/dev/null \
    || die "first chat sent but no run-enqueue done pair reached the judged log — the ⑤ api segments were not collected" 7
fi

# --- D6: round 2 — kill, relaunch, wait for AGENT-READY (warm session) -----------
# The warm-start budget table exists (perf-budget.json sessions.warm) but
# round 1 is ALWAYS a first session (fresh copy + fresh dataDir). Round 2
# relaunches the SAME copied .app on the SAME dataDir: bootstrap
# short-circuits (unpackNeeded=false) and the session the warm table
# judges appears in the SAME log delta (module-load starts a fresh session
# in the parser's splitSessions). Round 1 sends ONE real chat (see
# send_first_chat — the ⑤ api segments are judged from it; the session's
# own rows keep their own verdicts). Round 2 sends none: a warm-launch
# measurement is the point of the round, and its first-chat rows report
# the no-chat exemption (F27 relay) — splitSessions slices per
# module-load, so both sessions keep their own rows.
# SD_SMOKE_ROUNDS=1 keeps the old single-round behaviour (release-run
# first sessions on a runner with a baseline).
ROUNDS="${SD_SMOKE_ROUNDS:-2}"
if [ "$ROUNDS" -ge 2 ] && [ "$STATE" = "ready" ]; then
  step "round 2: relaunching the same .app on the same dataDir (warm session)"
  # re-seed the offset from where round 1's judging left the log (the file
  # only grew): round 2's delta appends after round 1's.
  LOG_OFFSET="$(stat -f%z "$LOG_PATH")"
  env -i \
    HOME="$REAL_HOME" \
    PATH="/usr/bin:/bin:/usr/sbin:/sbin" \
    LANG="en_US.UTF-8" \
    ELECTRON_NO_ATTACH_CONSOLE=1 \
    "$BIN" > "$SMOKE_DIR/app-stdout-round2.log" 2>&1 &
  APP_PID=$!
  printf '[perf-smoke] round-2 app pid %s\n' "$APP_PID" >&2
  R2_DEADLINE=$(( $(date +%s) * 1000 + TIMEOUT_MS ))
  R2_STATE="timeout"
  while :; do
    size=$(stat -f%z "$LOG_PATH" 2>/dev/null || printf 0)
    if [ "$size" -gt "$LOG_OFFSET" ] && tail -c +"$((LOG_OFFSET + 1))" "$LOG_PATH" 2>/dev/null | grep -q 'AGENT-READY'; then
      R2_STATE="ready"
      break
    fi
    if ! kill -0 "$APP_PID" 2>/dev/null; then
      R2_STATE="exited"
      break
    fi
    [ "$(date +%s)" -lt $((R2_DEADLINE / 1000)) ] || break
    sleep 2
  done
  case "$R2_STATE" in
    ready)
      # The same settle as round 1 (see settle_warmup). Round 2 relaunches the
      # same .app on the same dataDir, so the warm session ALSO emits
      # AGENT-READY and then starts its own fire-and-forget warmup; killing on
      # the first AGENT-READY truncated that pair, and the gate judged the warm
      # round's warmup-done as missing -> HANG. EOF on the delta means the
      # warmup line already landed, so a completed pair returns immediately.
      settle_warmup "round 2" || true
      step "round 2: AGENT-READY seen — terminating"
      ;;
    exited)
      step "round 2: app exited early — the delta still reaches the gate"
      ;;
    timeout)
      step "round 2: no AGENT-READY within ${TIMEOUT_MS}ms — judging the log"
      ;;
  esac
  kill_app_tree "$APP_PID"
  wait "$APP_PID" 2>/dev/null || true
  # fold round 2's delta into the judged log: both sessions judge together
  # (splitSessions slices at module-load; round 2's module-load starts the
  # warm session). LOG_OFFSET here is round 1's end size (re-seeded above).
  SIZE=$(stat -f%z "$LOG_PATH" 2>/dev/null || printf 0)
  if [ "$SIZE" -gt "$LOG_OFFSET" ]; then
    tail -c +"$((LOG_OFFSET + 1))" "$LOG_PATH" >> "$JUDGE_LOG"
  fi
  # round 2's api.log delta folds the same way (warm-session first-chat
  # segments, if a chat was sent — the no-chat exemption keeps the smoke
  # itself clean of api rows when it sends none). The offset was re-seeded
  # after round 1's fold, so this appends only round 2's growth.
  append_api_log_delta "$API_LOG_OFFSET"
fi

if [ -n "${SD_SMOKE_LOG_OUT:-}" ]; then
  mkdir -p "$(dirname "$SD_SMOKE_LOG_OUT")"
  cp "$JUDGE_LOG" "$SD_SMOKE_LOG_OUT" || true   # best effort, never fails the smoke
  printf '[perf-smoke] log copied for collection: %s\n' "$SD_SMOKE_LOG_OUT" >&2
fi

# D7 hand-off: persist the throwaway paths the residue check must sweep.
# The smoke's EXIT trap wipes $SMOKE_DIR (by design — residue is judged by
# REFERENCE: a leaked process keeps the path in its argv after the files
# are gone), so the check runs in a LATER CI step and needs the paths from
# this file: the copied .app and the seeded dataDir. Best-effort.
if [ -n "${SD_PERF_JSON_DIR:-}" ]; then
  mkdir -p "$SD_PERF_JSON_DIR" 2>/dev/null || true
  # [SD-PERF] G9: agentBackend + fixture ride the same hand-off the win smoke
  # writes (its G7 keys) — the report reads them to name the backend and the
  # fixture a run measured (stub vs bundled runtime must not share a trend).
  # agentBackend is a JSON null when the manifest recorded none.
  if [ -n "$AGENT_BACKEND" ]; then
    AGENT_BACKEND_JSON="\"$AGENT_BACKEND\""
  else
    AGENT_BACKEND_JSON="null"
  fi
  printf '{"appCopy":"%s","dataDir":"%s","smokeDir":"%s","agentBackend":%s,"fixture":"%s"}\n' \
    "$APP_DIR/$(basename "$APP")" "$DATA_DIR" "$SMOKE_DIR" "$AGENT_BACKEND_JSON" "$HYPERBOT_FIXTURE" \
    > "$SD_PERF_JSON_DIR/perf-6-residue-scan-targets-mac.json" 2>/dev/null \
    || printf '[perf-smoke] residue scan targets write failed (residue check will use the release .app)\n' >&2
fi

step "judging $JUDGE_LOG (gate args: ${GATE_ARGS[*]:-none})"
# The gate's own exit code passes through untouched (0/1/3 are its verdicts).
# set -e must not eat it: run the gate with +e and forward the code.
# ${arr[@]+...} guard (F10): stock macOS bash 3.2 treats "${GATE_ARGS[@]}"
# on an empty array as unbound under set -u — the documented no-args local
# release path would die on the very last line after doing all the work.
set +e
node "$GATE" "$JUDGE_LOG" ${GATE_ARGS[@]+"${GATE_ARGS[@]}"}
GATE_RC=$?
set -e
exit "$GATE_RC"
