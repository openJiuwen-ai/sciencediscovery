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
#   SD_SMOKE_DIAG_DIR=dir copy the diagnostics a failed launch names — the jw
#                         logs under data/ (or round 0's data-w0/),
#                         app-stdout.log (or app-stdout-wizard.log) and an
#                         lsof/ps snapshot — into <dir> BEFORE the throwaway
#                         dirs are wiped (#1673 F2). CI
#                         sets this to a workspace path the failure upload
#                         reads; unlike SD_SMOKE_KEEP it leaves nothing behind
#                         in $TMPDIR. Without it, only SD_SMOKE_KEEP=1 keeps
#                         anything.
#   SD_SMOKE_NO_CHAT=1    skip the first-chat send (mock/validation runs
#                         against an .app that cannot serve the chain; the
#                         ⑤ rows then report the no-chat exemption)
#   SD_SMOKE_NO_LATER_CHAT=1  send the first chat only — no second message,
#                         so the ⑤b later-chat rows report "not measured"
#   SD_SMOKE_SKIP_LOCK=1  bypass the single-instance preflight (mock/
#                         validation runs against a developer's live
#                         instance only; CI runners never need it)
#   SD_SMOKE_REAL_HOME=dir use <dir> instead of getpwuid's home. For mock/
#                         validation runs only (pair it with
#                         SD_SMOKE_SKIP_LOCK=1): a real smoke against a real
#                         .app must leave it unset, because Electron resolves
#                         the home itself and the seeding must agree with it.
#   SD_SMOKE_LOG_OUT=path ALSO copy the judged delta to <path> (parent
#                         dirs created). CI sets this to a fixed path so
#                         first-run measurements upload as the P3-2
#                         baseline-collection artifact.
#   SD_SMOKE_NO_WIZARD_ROUND=1  skip round 0, the no-user-data cold start
#                         (the wizard launch; mock/validation runs against
#                         an .app that cannot paint the wizard page)
#   SD_SMOKE_HYPERBOT=0   do not start the Hyperbot stub fixture even when
#                         the package would want one (validation runs)
#   SCIENCE_AGENT_HYPERBOT_URL  when set by the operator, the smoke treats
#                         it as an EXTERNAL Hyperbot service: the stub is
#                         not started and the four SCIENCE_AGENT_HYPERBOT_*
#                         values are passed through to the app's launch env
#                         (env -i would otherwise strip them).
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

# read_budget <component> <first|warm>: a hang budget out of perf-budget.json,
# with the same 20s floor discipline the settle windows use. Prints the number
# (ms) or the floor, and never fails the smoke — a broken budget file degrades
# the WAIT length, not the verdict (the gate still judges by the file).
read_budget() {
  local component="$1" kind="$2" raw budget
  raw="$(node "$SCRIPT_DIR/read-perf-budget.cjs" sidecar-ready "$kind" "$component" "$SCRIPT_DIR/perf-budget.json" 2>/dev/null || true)"
  budget="${raw:-0}"
  case "$budget" in (*[!0-9]*|"") budget=0;; esac
  [ "$budget" -ge 20000 ] || budget=20000
  printf '%s' "$budget"
}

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
# SD_SMOKE_REAL_HOME exists for mock/validation runs only (see the header):
# a mock .app reads the home it is given, so the seeding can be pointed at a
# fixture without touching the real one. A real smoke must leave it unset.
if [ -n "${SD_SMOKE_REAL_HOME:-}" ]; then
  REAL_HOME="$SD_SMOKE_REAL_HOME"
else
  REAL_HOME="$(/usr/bin/python3 -c 'import os,pwd,sys; sys.stdout.write(pwd.getpwuid(os.getuid()).pw_dir)')"
fi
[ -d "$REAL_HOME" ] || die "cannot resolve the real home (getpwuid or SD_SMOKE_REAL_HOME)" 2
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
# / none), with the win Start-HyperbotFixture branch order: SD_SMOKE_HYPERBOT=0
# skips the whole fixture story first, then an operator's
# SCIENCE_AGENT_HYPERBOT_URL wins (external — the stub must not shadow a real
# service), then a hyperbot package with its bundled runtime is
# bundled-runtime (start-stack starts it itself on darwin, start-stack.mjs:792),
# then a hyperbot package WITHOUT a runtime gets the sd-mock-hyperbot.mjs stub
# (started after the .app copy; four SCIENCE_AGENT_HYPERBOT_* values injected
# into the app's launch env — env -i would otherwise strip them), and anything
# else is none. The fixture label is PRINTED after the stub decision so the
# log always carries the final value; the scan-targets hand-off records it too.
HYPERBOT_FIXTURE="none"
HYPERBOT_STUB_PID=""
HYPERBOT_WANTS_STUB=0
# Defaults so the launch_env fallbacks never expand an unset variable under
# `set -u`: the stub branch assigns these in start_hyperbot_stub, but the
# external branch (operator set only SCIENCE_AGENT_HYPERBOT_URL) never runs
# that function, and launch_env must not die with "unbound variable" there.
HYPERBOT_STUB_URL=""
HYPERBOT_STUB_TOKEN=""
HYPERBOT_STUB_MODEL_ROUTE=""
HYPERBOT_STUB_MODEL=""
if [ "${SD_SMOKE_HYPERBOT:-1}" != "0" ]; then
  if [ -n "${SCIENCE_AGENT_HYPERBOT_URL:-}" ]; then
    HYPERBOT_FIXTURE="external"
  elif [ "$AGENT_BACKEND" = "hyperbot" ]; then
    if [ -e "$APP/Contents/Resources/backend/hyperbot/bin/node" ]; then
      HYPERBOT_FIXTURE="bundled-runtime"
    else
      HYPERBOT_WANTS_STUB=1
    fi
  fi
fi
if [ -n "$AGENT_BACKEND" ]; then
  step "backend: $AGENT_BACKEND (fixture decided after the .app copy)"
else
  step "backend: not recorded in $APP/Contents/Resources/version.json (no agentBackend field)"
fi

# start_hyperbot_stub: the third fixture branch — the package IS hyperbot but
# carries no bundled runtime, so the ⑤ chain would fail with no backend at all
# (win's argument, #2155: the API stays up but a run fails immediately). The
# stub serves enough of POST /v1/host-executions + SSE for a fixed-route run
# to succeed. Runs only under SD_SMOKE_HYPERBOT != 0; the failure to start it
# is exit 7 (a fixture fault wearing its own name — the exact code the win
# smoke uses for it).
start_hyperbot_stub() {
  if [ "${SD_SMOKE_HYPERBOT:-1}" = "0" ]; then
    step "SD_SMOKE_HYPERBOT=0 — skipping the Hyperbot stub"
    return 0
  fi
  local hb_log="$SMOKE_DIR/mock-hyperbot.log" hb_port hb_waits=0
  [ -f "$SCRIPT_DIR/sd-mock-hyperbot.mjs" ] \
    || die "sd-mock-hyperbot.mjs missing at $SCRIPT_DIR/sd-mock-hyperbot.mjs" 7
  node "$SCRIPT_DIR/sd-mock-hyperbot.mjs" 0 > "$hb_log" 2>&1 &
  HYPERBOT_STUB_PID=$!
  hb_port=""
  while [ "$hb_waits" -lt 50 ]; do
    hb_port="$(grep -o 'listening on 127.0.0.1:[0-9]*' "$hb_log" 2>/dev/null | tail -1 | sed 's/.*://')"
    [ -n "$hb_port" ] && kill -0 "$HYPERBOT_STUB_PID" 2>/dev/null && break
    kill -0 "$HYPERBOT_STUB_PID" 2>/dev/null || break
    hb_waits=$(( hb_waits + 1 ))
    sleep 0.2
  done
  if ! { [ -n "$hb_port" ] && kill -0 "$HYPERBOT_STUB_PID" 2>/dev/null; }; then
    kill "$HYPERBOT_STUB_PID" 2>/dev/null || true
    die "Hyperbot stub failed to start (see $hb_log)" 7
  fi
  HYPERBOT_STUB_URL="http://127.0.0.1:$hb_port"
  # Token must be 24+ printable ASCII (hyperbotConfigFromEnv).
  HYPERBOT_STUB_TOKEN="sd-smoke-hyperbot-fixture-token"
  HYPERBOT_STUB_MODEL_ROUTE="science-text"
  HYPERBOT_STUB_MODEL="sd-mock"
  step "Hyperbot stub ready at $HYPERBOT_STUB_URL (SCIENCE_AGENT_HYPERBOT_* injected into the app's launch env)"
}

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
  # The exit code the script was about to leave with (the gate's verdict, or
  # die's code, or 130 from on_signal). Remembered FIRST: exit inside an EXIT
  # trap replaces that code, so the idle-wait decision below must compare
  # against the original and only override when it was green (F1).
  local cleanup_rc=$?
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
  # the Hyperbot stub is a smoke-owned fixture too — same rule. The win
  # smoke's Cleanup kills the stub BEFORE the idle wait (so the wait never
  # sees the smoke's own fixture as residue it has to stop).
  if [ -n "${HYPERBOT_STUB_PID:-}" ] && kill -0 "$HYPERBOT_STUB_PID" 2>/dev/null; then
    kill "$HYPERBOT_STUB_PID" 2>/dev/null || true
  fi
  # F4: the detached jw group is spawned by start-stack and the tree kill
  # does not reach it (W20, jiuwenswarm.mjs spawnDetached). A surviving jw
  # references $SMOKE_DIR, so the idle wait would treat it as a straggling
  # worker and burn the full WAIT window before TERM/KILL. Stop it by
  # reference first — the win twin calls Stop-JwApp before its idle wait.
  if command -v w0_stop_detached_jw >/dev/null 2>&1; then
    w0_stop_detached_jw 2>/dev/null || true
  fi
  # [SD-PERF] P-009 (mac twin): the app starts detached background workers —
  # micromamba creating the Python environment — that are children of neither
  # the Electron process nor anything the tree kill above names (observed
  # live: ppid=1 survivor 30s+ after the SIGKILL). A worker that outlives this
  # smoke keeps executing out of $SMOKE_DIR, and the residue check that runs
  # NEXT (CI D7) reports residue the smoke itself created. So: bounded WAIT,
  # then STOP, then CONFIRM — the perf-wait-install-idle-mac.sh contract. The
  # failure is remembered, NOT fatal here (the win twin's finally-shape: a
  # throw inside cleanup would skip the wizard restore and the wipe and
  # overwrite the smoke's verdict); the exit code is decided after cleanup
  # (F1: at the bottom of this function, against cleanup_rc).
  IDLE_CLEANUP_FAILURE=0
  if [ -f "$SCRIPT_DIR/perf-wait-install-idle-mac.sh" ]; then
    SD_INSTALL_DIR_RESIDUE="$SMOKE_DIR" \
      bash "$SCRIPT_DIR/perf-wait-install-idle-mac.sh" \
      || { IDLE_CLEANUP_FAILURE=$?; printf '[perf-smoke] WARN: perf-wait-install-idle-mac exited %s — a process would not stop; the rest of cleanup still runs and the exit code is decided after it\n' "$IDLE_CLEANUP_FAILURE" >&2; }
  else
    IDLE_CLEANUP_FAILURE=2
    printf '[perf-smoke] WARN: %s/perf-wait-install-idle-mac.sh is missing — cannot wait out the background workers (P-009)\n' "$SCRIPT_DIR" >&2
  fi
  cleanup_wizard
  # #1673 F2: the jw diagnostics the failure line names live under the
  # throwaway dataDir this function is about to delete, so an upload step can
  # never see them. When the caller named a stable diagnostics dir, copy them
  # out (plus the listener/process snapshot) first. Best effort — a copy
  # failure must not change the smoke's verdict or skip the wipe below.
  if [ -n "${SD_SMOKE_DIAG_DIR:-}" ]; then
    bash "$SCRIPT_DIR/perf-smoke-diagnostics.sh" "$SMOKE_DIR" "$SD_SMOKE_DIAG_DIR" \
      || printf '[perf-smoke] WARNING: could not copy diagnostics to %s\n' "$SD_SMOKE_DIAG_DIR" >&2
  fi
  if [ "$KEEP" = "1" ]; then
    printf '[perf-smoke] KEEP=1 — kept for debugging: %s\n' "$SMOKE_DIR" >&2
  else
    rm -rf "$SMOKE_DIR"
  fi
  # F1 (the win twin's exit-code rule): a green gate must not hide a worker
  # that would not stop — D7 would fail on that residue. A non-zero verdict
  # (hang 3, gate 1, die/signal codes) keeps its own code.
  if [ "$IDLE_CLEANUP_FAILURE" != "0" ] && [ "$cleanup_rc" = "0" ]; then
    printf '[perf-smoke] FAIL: a process was still running out of the install dir when the smoke ended (wait exit %s) — D7 would fail on that residue\n' "$IDLE_CLEANUP_FAILURE" >&2
    exit "$IDLE_CLEANUP_FAILURE"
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
# The backup/restore rail 1 stays intact for BOTH round shapes: round 0 needs
# the REAL wizard-state.json ABSENT (so the wizard opens at all), which is
# exactly the restore's "no backup existed -> rm" branch; round 1 needs it
# present with step=done. So: take the backups ONCE here, then each round
# arranges the real userData the way IT needs (round 0 removes the state,
# round 1 seeds it), and the EXIT trap restores whatever the user had. A
# hard kill -9 mid-round-0 still leaves the recovery by hand noted in the
# header (the backup file lives on).
for NAME in "${NAME_CANDIDATES[@]}"; do
  UD="$AS_DIR/$NAME"
  mkdir -p "$UD"
  BAK="$SMOKE_DIR/wizard-state-backup-$NAME.json"
  if [ -f "$UD/wizard-state.json" ]; then cp "$UD/wizard-state.json" "$BAK"; fi
  BACKUPS+=("$UD|$BAK")
done
step "wizard state backups taken (real userData, restore on exit)"

# seed_wizard_done <dataDir>: round 1+ arrangement — step=done routes past the
# interactive data-dir wizard (an interactive UI flow never reaches the
# packaged bootstrap, never emits the kind flag — the gate would exit 3, F1
# shape); dataDir pins the throwaway so first-run provisioning
# (unpack/venv/jw) cannot touch the real data. The win twin is Seed-WizardDone.
seed_wizard_done() {
  local dir="$1"
  for NAME in "${NAME_CANDIDATES[@]}"; do
    printf '{"step":"done","dataDir":"%s","completedAt":"%s"}\n' \
      "$dir" "$(date -u +%Y-%m-%dT%H:%M:%S.000Z)" > "$AS_DIR/$NAME/wizard-state.json"
  done
}

# seed_catalog <dataDir>: the with-data cold start's other half — a data dir
# that already lists a model, so the SPA's resolveCatalog finds profiles[0]
# and boots "ready" (apps/desktop/src/app/bootstrap.ts:39 returns
# { boot: "setup" } only when the catalog is EMPTY). Without it round 1 lands
# on the setup screen and ui-ready reads notApplicable — CI would report
# NEITHER cold start. Written as the legacy catalog.json the store imports
# when its sqlite catalog_state row is absent (services/api/src/store.ts:
# 1132-1138): that is the one shape reachable without an API call. The win
# twin is Seed-Catalog (#2584); hasApiToken is false on purpose (the first
# chat registers its own mock model).
seed_catalog() {
  local dir="$1" now
  mkdir -p "$dir"
  now="$(date -u +%Y-%m-%dT%H:%M:%S.000Z)"
  /usr/bin/python3 - "$dir/catalog.json" "$now" <<'PYEOF'
import json, sys
path, now = sys.argv[1], sys.argv[2]
catalog = {
    "models": [{
        "id": "sd-smoke-seeded", "name": "sd-smoke-seeded", "model": "sd-smoke-seeded",
        "baseUrl": "http://127.0.0.1:1/v1", "apiProtocol": "openai-chat-completions",
        "apiVariant": "openai", "thinkingMode": "auto", "thinkingEffort": "high",
        "vision": False, "createdAt": now, "updatedAt": now,
    }],
    "providers": [],
}
with open(path, "w") as f:
    json.dump(catalog, f, separators=(",", ":"))
PYEOF
}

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

# launch_env <stdout-log> [extra KEY=VALUE...]: the one launch shape every
# round shares — env -i (minimal env, strips the harness's ELECTRON_* vars)
# plus the SCIENCE_AGENT_HYPERBOT_* values this run's fixture chose (env -i
# would otherwise strip an operator's external URL too — the win twin injects
# them via the process environment; here they ride the launch line). Extra
# pairs (round 0's SCIENCE_DISCOVERY_DATA_DIR) append after them. Binary argv
# (round 0's --remote-debugging-port) comes from LAUNCH_APP_ARGS, which the
# caller sets before calling (empty for rounds 1/2).
LAUNCH_APP_ARGS=()
launch_env() {
  local stdout_log="$1"; shift
  local -a args=()
  args+=(HOME="$REAL_HOME" PATH="/usr/bin:/bin:/usr/sbin:/sbin" LANG="en_US.UTF-8" ELECTRON_NO_ATTACH_CONSOLE=1)
  if [ "$HYPERBOT_FIXTURE" = "stub" ]; then
    # The stub branch: every value is one the smoke started itself, so the
    # operator's fallback never fires (they are either unset or point at the
    # same external service they chose to override with).
    args+=("SCIENCE_AGENT_HYPERBOT_URL=${SCIENCE_AGENT_HYPERBOT_URL:-$HYPERBOT_STUB_URL}")
    args+=("SCIENCE_AGENT_HYPERBOT_TOKEN=${SCIENCE_AGENT_HYPERBOT_TOKEN:-$HYPERBOT_STUB_TOKEN}")
    args+=("SCIENCE_AGENT_HYPERBOT_MODEL_ROUTE=${SCIENCE_AGENT_HYPERBOT_MODEL_ROUTE:-$HYPERBOT_STUB_MODEL_ROUTE}")
    args+=("SCIENCE_AGENT_HYPERBOT_MODEL=${SCIENCE_AGENT_HYPERBOT_MODEL:-$HYPERBOT_STUB_MODEL}")
  elif [ "$HYPERBOT_FIXTURE" = "external" ]; then
    # External: the operator chose the service, so pass through ONLY the
    # SCIENCE_AGENT_HYPERBOT_* values they actually set (env -i stripped the
    # rest). An unset one stays unset — the app validates what it needs and
    # the smoke must not invent an empty token or a stub URL it never started
    # (F2: this branch died on an unset HYPERBOT_STUB_* before the defaults).
    [ -n "${SCIENCE_AGENT_HYPERBOT_URL:-}" ]         && args+=("SCIENCE_AGENT_HYPERBOT_URL=${SCIENCE_AGENT_HYPERBOT_URL}")
    [ -n "${SCIENCE_AGENT_HYPERBOT_TOKEN:-}" ]       && args+=("SCIENCE_AGENT_HYPERBOT_TOKEN=${SCIENCE_AGENT_HYPERBOT_TOKEN}")
    [ -n "${SCIENCE_AGENT_HYPERBOT_MODEL_ROUTE:-}" ] && args+=("SCIENCE_AGENT_HYPERBOT_MODEL_ROUTE=${SCIENCE_AGENT_HYPERBOT_MODEL_ROUTE}")
    [ -n "${SCIENCE_AGENT_HYPERBOT_MODEL:-}" ]       && args+=("SCIENCE_AGENT_HYPERBOT_MODEL=${SCIENCE_AGENT_HYPERBOT_MODEL}")
  fi
  args+=("$@")
  env -i "${args[@]}" "$BIN" ${LAUNCH_APP_ARGS[@]+"${LAUNCH_APP_ARGS[@]}"} > "$stdout_log" 2>&1 &
  APP_PID=$!
}

# --- the Hyperbot stub (third fixture branch), after the .app copy --------------
if [ "$HYPERBOT_WANTS_STUB" = "1" ]; then
  start_hyperbot_stub
  HYPERBOT_FIXTURE="stub"
fi
step "backend fixture: $HYPERBOT_FIXTURE"

# TIMEOUT_MS: the AGENT-READY wait budget shared by every round. Defined
# before round 0 (which uses it for its own UI-PAINTED wait).
TIMEOUT_MS="${SD_SMOKE_TIMEOUT_MS:-300000}"

# --- round 0 helpers (used only inside the round block; defined before it) ------
# w0_delta_grep <grep-args...>: grep round 0's OWN delta (all name candidates,
# grown past W0_OFFSETS) — the evidence every round-0 wait reads. Same
# delta-anchor shape as log_delta_ready minus the AGENT-READY requirement.
# Takes raw grep args so both literal ('jw IS-UP') and alternation
# (-E 'stack (a|b)') patterns work.
w0_delta_grep() {
  local i L size off
  for i in "${!LOG_PATHS[@]}"; do
    L="${LOG_PATHS[$i]}"
    [ -f "$L" ] || continue
    size=$(stat -f%z "$L" 2>/dev/null || printf 0)
    # F5: rotation — a fresh shell.log smaller than the offset taken before
    # the launch IS this round's delta (the app rotated the file at launch,
    # exactly the branch log_delta_ready takes for round 1, F15).
    if [ "$size" -lt "${W0_OFFSETS[$i]}" ]; then
      if grep -q "$@" "$L" 2>/dev/null; then
        return 0
      fi
      continue
    fi
    [ "$size" -gt "${W0_OFFSETS[$i]}" ] || continue
    if tail -c +"$(( ${W0_OFFSETS[$i]} + 1 ))" "$L" 2>/dev/null | grep -q "$@"; then
      return 0
    fi
  done
  return 1
}

# w0_stop_detached_jw: the jw app is spawned DETACHED (jiuwenswarm.mjs
# spawnDetached, W20: without jw's official --stop the whole 4-process group
# survives a darwin teardown — measured), so no tree kill reaches it. A
# surviving jw holds its instance ports and the NEXT round's stack cannot
# write its auth token (the win twin measured three consecutive
# "no auth token" runs from exactly this). Stop it BY REFERENCE: jw-shaped
# processes whose argv points into THIS smoke's throwaway .app or data dir.
# Never by bare name (F22): a developer's real running instance must not be
# touched — the win twin uses process names because its smoke owns the whole
# box; this mac smoke runs on developer machines too, so the reference is
# the evidence (sd-jw / jiuwenswarm / python under $SMOKE_DIR).
w0_stop_detached_jw() {
  local pids
  pids="$(ps axo pid=,command= 2>/dev/null | grep -F -- "$SMOKE_DIR" \
    | grep -E "sd-jw|jiuwenswarm|python" | grep -v grep | awk '{print $1}' || true)"
  if [ -n "$pids" ]; then
    printf '[perf-smoke] round 0: stopping the detached jw group by reference (pids %s)\n' "$(printf '%s' "$pids" | tr '\n' ' ' | sed 's/ *$//')" >&2
    # shellcheck disable=SC2086 # pids are newline-separated integers from ps
    kill $pids 2>/dev/null || true
    sleep 2
    # shellcheck disable=SC2086
    kill -9 $pids 2>/dev/null || true
  fi
}

# --- round 0: the no-user-data cold start (the wizard launch) -------------------
# SD-PERF-③. Measured from the click on the wizard's 「下一步」 to the
# model-configuration page appearing — the owner's own 18s hand timing on the
# 2026-12-14 install (main.ts stamps wizard-next-click at the top of the
# sd-shell:wizard-confirm-dir handler, main.ts:1576).
#
# This round exists because the other two cannot produce that span at all:
# with wizard-state seeded the wizard never opens, so there is no click to
# time; and with a seeded catalog the launch lands on the workspace, which is
# the OTHER cold start's end point. Both halves are absent here: no
# wizard-state.json and no catalog, which is exactly a machine's first run.
#
# The click itself is produced by scripts/click-wizard-next.mjs over CDP. See
# that file for why keyboard Enter, osascript GUI scripting and a direct IPC
# call were each refused — every one of them would measure a span a person
# could not have timed (the wizard.html button is `<button id="next"
# type="button">` with no form and no keydown listener, so Enter fires
# nothing; AppleScript coordinate clicks depend on window size and
# accessibility permissions a CI runner does not have; calling the IPC
# directly would skip the renderer's own `if (!lastCheckOk) return` guard —
# the smoke could "click" a button a user could not have clicked).
W0_DELTA=""
if [ "${SD_SMOKE_NO_WIZARD_ROUND:-0}" != "1" ]; then
  step "round 0: no-user-data cold start (full wizard, click Next -> model-config page)"
  # precondition 1: no wizard-state.json, so the wizard opens at all. The
  # backups are already taken; removing the state (not moving it) is the
  # arrangement this round needs, and the EXIT trap's restore puts back
  # whatever the user had.
  for NAME in "${NAME_CANDIDATES[@]}"; do
    rm -f "$AS_DIR/$NAME/wizard-state.json"
  done
  # precondition 2: a data dir of its own with an EMPTY catalog — that is
  # what makes the SPA land on the model-config page. Round 1's dir is
  # seeded (seed_catalog below); sharing one dir would make the two rounds
  # disagree about which screen they are supposed to reach. The win twin's
  # name is `s<guid6>w`; a child of SMOKE_DIR, never the real user dir.
  # realpath for the /private spelling — same reason as DATA_DIR (the venv
  # symlink hop depends on it).
  W0_DATA_DIR="$SMOKE_DIR/data-w0"
  mkdir -p "$W0_DATA_DIR"
  W0_DATA_DIR="$(/usr/bin/python3 -c 'import os,sys; sys.stdout.write(os.path.realpath(sys.argv[1]))' "$W0_DATA_DIR")"
  # The data dir rides the environment, the same way a user picks it in the
  # wizard: `defaultDataDir` (wizard-data-dir.ts:25-33) reads
  # SCIENCE_DISCOVERY_DATA_DIR first, so the page PREFILLS this path and the
  # click confirms it. Without it the page would prefill
  # ~/Library/Application Support/ScienceDiscovery — the REAL user's dir —
  # and this run's click would point a first-run launch at it, provisioning
  # the user's own data dir from a throwaway smoke. Same damage class as the
  # win F11 registry guard.
  #
  # The env seed belongs to THIS launch only (win's rule): rounds 1/2 must
  # resolve their data dir from the seeded wizard-state.json
  # (effectiveDataDir prefers state, so the env would lose anyway) — but
  # leaving a throwaway path in the rest of the run's environment would make
  # any later code that reads it directly see a dir that is about to be
  # deleted. So it is set per-launch on the launch line and never exported.
  W0_PORT=39471
  LAUNCH_APP_ARGS=(--remote-debugging-port="$W0_PORT")
  launch_env "$SMOKE_DIR/app-stdout-wizard.log" "SCIENCE_DISCOVERY_DATA_DIR=$W0_DATA_DIR"
  LAUNCH_APP_ARGS=()
  printf '[perf-smoke] round-0 app pid %s (cdp port %s)\n' "$APP_PID" "$W0_PORT" >&2
  # Round 0 writes to the SAME shell.log candidates as every round; its
  # delta must be read from offsets taken BEFORE this launch. The rail-2
  # offsets (LOG_OFFSETS) were taken before ANY launch — but round 0 runs
  # BEFORE round 1's re-seed, and the win twin's lesson (measured, three
  # consecutive runs) applies here too: round 1 must not see round 0's
  # AGENT-READY in its own delta, so round 1 re-seeds its own offsets after
  # this round ends. Round 0's OWN read starts from the rail-2 offsets.
  W0_OFFSETS=("${LOG_OFFSETS[@]}")

  # The click. A failure here is NOT fatal: the wizard row would then read
  # "the wizard opened and no click was recorded", which is a true statement
  # about this run and is reported as skipped rather than as a hang. Dying
  # would throw away the two launches that do measure.
  W0_CLICKED=0
  if node "$SCRIPT_DIR/click-wizard-next.mjs" "$W0_PORT" "$TIMEOUT_MS"; then
    W0_CLICKED=1
  else
    printf '[perf-smoke] round 0: the Next click was not delivered — this row will read skipped, not hang\n' >&2
  fi

  # Wait for the far end: UI-PAINTED. The click handler returns immediately
  # and startupFlow runs in the background, so this can take a full cold
  # start (measured 18.4s on the owner's box) plus first-run provisioning on
  # a slower machine. Read from W0_OFFSETS across ALL name candidates — the
  # same evidence-driven lock as log_delta_ready, minus its AGENT-READY
  # requirement (this round's far end is UI-PAINTED, not AGENT-READY).
  W0_STATE="timeout"
  W0_DEADLINE=$(( $(date +%s) * 1000 + TIMEOUT_MS ))
  while :; do
    W0_FOUND=""
    for i in "${!LOG_PATHS[@]}"; do
      L="${LOG_PATHS[$i]}"
      [ -f "$L" ] || continue
      size=$(stat -f%z "$L" 2>/dev/null || printf 0)
      # F5: rotation — a fresh shell.log smaller than the offset is this
      # round's whole delta (the app rotated it at launch; log_delta_ready's
      # branch for round 1).
      if [ "$size" -lt "${W0_OFFSETS[$i]}" ]; then
        if grep -q 'UI-PAINTED' "$L" 2>/dev/null; then
          W0_FOUND="$L"
          break
        fi
        continue
      fi
      if [ "$size" -gt "${W0_OFFSETS[$i]}" ]; then
        if tail -c +"$(( ${W0_OFFSETS[$i]} + 1 ))" "$L" 2>/dev/null | grep -q 'UI-PAINTED'; then
          W0_FOUND="$L"
          break
        fi
      fi
    done
    if [ -n "$W0_FOUND" ]; then
      W0_STATE="painted"
      break
    fi
    if ! kill -0 "$APP_PID" 2>/dev/null; then
      W0_STATE="exited"
      break
    fi
    [ "$(date +%s)" -lt $((W0_DEADLINE / 1000)) ] || break
    sleep 2
  done
  step "round 0: $W0_STATE"

  # Round 0 ends on UI-PAINTED, but the gate also judges jw-ready, and the jw
  # IS-UP pair lands AFTER the paint (measured on the win twin: 4.4s/4.1s
  # after it). Killing at the paint cuts the pair off and the row reads HANG
  # — a timeout this script created, not one the product hit. Wait for the
  # pair, bounded by jw-ready's own hang budget; nothing spawned means
  # nothing to wait for (a package with no jw runtime must not burn the
  # window).
  W0_JW_BUDGET="$(read_budget jw-ready first)"
  step "round 0: settling (jw-ready window ${W0_JW_BUDGET}ms)"
  W0_JW_SEEN=0
  W0_JW_CYCLES=$(( W0_JW_BUDGET / 1000 ))
  while [ "$W0_JW_CYCLES" -gt 0 ]; do
    w0_delta_grep 'jw IS-UP' && { W0_JW_SEEN=1; break; }
    w0_delta_grep 'jw spawn-jw-app' || break   # nothing spawned: nothing to wait for
    kill -0 "$APP_PID" 2>/dev/null || break
    W0_JW_CYCLES=$(( W0_JW_CYCLES - 1 ))
    sleep 1
  done
  # WHY the exit is named (win's lesson, fork package run 49762948616): on a
  # package with no jw runtime at all a bare "no IS-UP" sentence sent the
  # reader after a jw-ready hang the gate had not reported (the row was
  # `skipped`). Only a session that SPAWNED jw and lost it reads hang.
  if [ "$W0_JW_SEEN" = "1" ]; then
    step "round 0: jw IS-UP seen"
  elif w0_delta_grep 'jw spawn-jw-app'; then
    printf '[perf-smoke] round 0: jw wait ended without IS-UP (spawned, no IS-UP within %sms — the jw-ready row will read what the log holds)\n' "$W0_JW_BUDGET" >&2
  else
    step "round 0: this package spawned no jw app — nothing to wait for"
  fi

  # The warmup pair the gate judges for THIS round (warmup-done: AGENT-READY
  # -> "[warmup] first-chat ... -> 200") is still in flight at the paint
  # (win's measured lesson: killed ~5s after the request went out, the row
  # read a 60s hang the script created). Same wait, same budget discipline
  # as settle_warmup (the budget lives in sessions.warm['warmup-done']),
  # read from this round's own offsets.
  W0_WARM_BUDGET="$(node -p "require('$SCRIPT_DIR/../scripts/perf-budget.json').sessions.warm['warmup-done'].hangMs" 2>/dev/null || printf 0)"
  case "$W0_WARM_BUDGET" in (*[!0-9]*|"") W0_WARM_BUDGET=0;; esac
  [ "$W0_WARM_BUDGET" -ge 20000 ] || W0_WARM_BUDGET=20000
  W0_WARM_CYCLES=$(( W0_WARM_BUDGET / 1000 ))
  while [ "$W0_WARM_CYCLES" -gt 0 ]; do
    w0_delta_grep '\[warmup\] first-chat .*-> 200' && break
    kill -0 "$APP_PID" 2>/dev/null || break
    W0_WARM_CYCLES=$(( W0_WARM_CYCLES - 1 ))
    sleep 1
  done
  # Optional sidecars (memory-graph / evolve) can still be probing after the
  # warmup answered; kill at that instant and their *-healthy markers never
  # reach the delta, which the gate reads as a HANG. Settle them too — same
  # budget discipline, each sidecar its own window (win's Settle-Sidecars).
  W0_SC_MG_BUDGET="$(read_budget memory-graph-ready first)"
  W0_SC_EV_BUDGET="$(read_budget evolve-ready first)"
  W0_SC_MG_CYCLES=$(( W0_SC_MG_BUDGET / 1000 ))
  while [ "$W0_SC_MG_CYCLES" -gt 0 ]; do
    w0_delta_grep -E 'stack (memory-graph-healthy|memory-graph-skipped)' && break
    kill -0 "$APP_PID" 2>/dev/null || break
    W0_SC_MG_CYCLES=$(( W0_SC_MG_CYCLES - 1 ))
    sleep 1
  done
  W0_SC_EV_CYCLES=$(( W0_SC_EV_BUDGET / 1000 ))
  while [ "$W0_SC_EV_CYCLES" -gt 0 ]; do
    w0_delta_grep -E 'stack (evolve-healthy|evolve-skipped)' && break
    kill -0 "$APP_PID" 2>/dev/null || break
    W0_SC_EV_CYCLES=$(( W0_SC_EV_CYCLES - 1 ))
    sleep 1
  done

  # capture round 0's delta NOW (before any later round re-seeds offsets):
  # it is the ONLY record of the no-user-data cold start, and without
  # capturing it here the whole round vanishes from the judged log (win's
  # measured lesson: both runs' logs held only screen=ready paints and
  # wizard-ui-ready was gone). Assembled across all name candidates into
  # W0_DELTA, prepended to the judged log at extract time.
  W0_DELTA=""
  for i in "${!LOG_PATHS[@]}"; do
    L="${LOG_PATHS[$i]}"
    [ -f "$L" ] || continue
    size=$(stat -f%z "$L" 2>/dev/null || printf 0)
    # F5: rotation — a fresh shell.log smaller than the offset is this
    # round's whole delta; read it from byte 0 (log_delta_ready's branch).
    if [ "$size" -lt "${W0_OFFSETS[$i]}" ]; then
      W0_DELTA="$(printf '%s\n%s' "$W0_DELTA" "$(cat "$L" 2>/dev/null || true)")"
      continue
    fi
    if [ "$size" -gt "${W0_OFFSETS[$i]}" ]; then
      W0_DELTA="$(printf '%s\n%s' "$W0_DELTA" "$(tail -c +"$(( ${W0_OFFSETS[$i]} + 1 ))" "$L" 2>/dev/null || true)")"
    fi
  done
  kill_app_tree "$APP_PID"
  wait "$APP_PID" 2>/dev/null || true
  # The jw app is spawned DETACHED (jiuwenswarm.mjs spawnDetached, W20:
  # start-stack teardown without jw --stop leaks the whole 4-process group —
  # measured on darwin), so the tree kill above does NOT take it with it. A
  # surviving jw holds its instance ports and round 1's stack cannot write
  # its auth token — the win twin measured exactly that. Stop it by
  # reference: a jw-shaped process whose argv points into THIS smoke's
  # throwaway .app or data dir (never by bare name — F22: a developer's
  # real running instance must not be killed).
  w0_stop_detached_jw
fi


# --- round 1: the with-data cold start -------------------------------------------
# Rounds 1+ measure the WITH-data cold start and the warm start, so they need
# the wizard skipped and a catalog that already lists a model. Seeding the
# catalog is what makes round 1 land on the workspace (the `ready` screen —
# ui-ready's end point): without it a fresh data dir boots to the setup page
# and round 1's ui-ready row reads "not applicable" — i.e. CI would report
# NEITHER cold start (the win twin's Seed-Catalog lesson, #2584).
seed_wizard_done "$DATA_DIR"
seed_catalog "$DATA_DIR"
step "wizard state seeded (step=done, dataDir=$DATA_DIR, catalog seeded so round 1 lands on the workspace)"

# Round 1 must judge ONLY what ITS launch appended. The rail-2 offsets were
# taken before round 0, and round 0 emits AGENT-READY itself (it waits for
# jw IS-UP), so a delta read from the old offsets contains round 0's
# AGENT-READY and round 1 reports "AGENT-READY seen" the instant it
# launches — while its own backend has not started at all. That is the win
# twin's measured failure (three consecutive "no auth token" runs); the
# re-seed below is its fix, translated. Round 2 already re-seeds its own
# offset (see its launch site).
for i in "${!LOG_PATHS[@]}"; do
  L="${LOG_PATHS[$i]}"
  if [ -f "$L" ]; then
    LOG_OFFSETS[$i]="$(stat -f%z "$L")"
  else
    LOG_OFFSETS[$i]=0
  fi
done
step "round 1: log offsets re-seeded (this round judges only its own delta)"

step "round 1: launching (${TIMEOUT_MS}ms budget for AGENT-READY)"

# launch_env: env -i (minimal env, strips the harness's ELECTRON_* vars) plus
# this run's Hyperbot fixture env. The stack runs on Electron's own binary
# (ELECTRON_RUN_AS_NODE) and the payload carries its own python — nothing
# from PATH is needed beyond system tools.
launch_env "$SMOKE_DIR/app-stdout.log"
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
# Round 0's delta is PREPENDED: the extract below starts at round 1's offset
# (round 1 re-seeded it so it cannot mistake round 0's AGENT-READY for its
# own), which means round 0's no-user-data cold start is no longer inside
# that read. The win twin measured what happens without the prepend: both
# runs' logs held only screen=ready paints and wizard-ui-ready was gone.
# Prepended here, nothing is lost and nothing is read twice.
if [ -n "${W0_DELTA:-}" ]; then
  printf '%s\n' "$W0_DELTA" > "$JUDGE_LOG"
fi
if [ -n "$LOG_PATH" ] && [ -f "$LOG_PATH" ]; then
  SIZE=$(stat -f%z "$LOG_PATH")
  if [ "$SIZE" -lt "$LOG_OFFSET" ]; then
    # rotation happened mid-smoke: the whole file is this run's
    cat "$LOG_PATH" >> "$JUDGE_LOG"
  else
    tail -c +"$((LOG_OFFSET + 1))" "$LOG_PATH" >> "$JUDGE_LOG"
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
  # round 1's chat is done: stop the detached jw too, or round 2 measures a
  # relaunch against a jw that never stopped (win's Stop-JwApp rule; the mac
  # reference-kill twin is w0_stop_detached_jw).
  w0_stop_detached_jw
  launch_env "$SMOKE_DIR/app-stdout-round2.log"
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
