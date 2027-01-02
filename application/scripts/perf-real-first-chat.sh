#!/usr/bin/env bash
# perf-real-first-chat.sh — measure the first chat against a REAL model.
#
# WHY THIS IS A SEPARATE SCRIPT FROM perf-smoke-mac.sh
#   perf-smoke-mac.sh is a CI gate. It must be deterministic, offline and free,
#   so it drives a loopback mock (sd-mock-model.mjs) whose round trip is ~3ms.
#   That makes the gate good at one thing — deciding whether the window
#   reconciles — and structurally unable to answer a different question:
#
#       how long does a first chat take when the model is a real one?
#
#   With the mock, ~99.9% of the measured window is app-side assembly
#   (agent-build, scheduler hand-off, tail) and the model contributes 3ms.
#   Reporting that number as "first chat takes 3.6s" would be true about the
#   window and misleading about the product. This script exists so the real
#   number can be produced without weakening the gate: same launch, same
#   endpoints, same session flow — only the model endpoint differs.
#
# WHAT IS IDENTICAL TO THE SMOKE (deliberately)
#   - ditto --noqtn copy out of the DMG, env -i launch, shell.log delta anchor
#   - AGENT-READY wait, HEALTH-200 port discovery, secrets/auth-token Bearer
#   - POST /api/models -> POST /api/inbox -> sessions -> PUT settings (with
#     the effective.modelId read-back; a settings write that silently fails
#     is a fixture fault and is named as one, never reported as a hang)
#   - POST /api/sessions/:id/messages, drained on a terminal status
#   - the same judge: perf-gate.mjs over the folded shell+api log
#
# WHAT DIFFERS
#   - the model is registered from model.config instead of a spawned mock
#   - no 60s warmup settle: that wait exists so the MOCK's warmup probe
#     finishes. With a real model it just adds 60s of unrelated time.
#   - a model-only timing probe runs BEFORE the chat, so a bad key or a
#     wrong model name is reported as a credential/fixture problem instead
#     of surfacing later as a mysterious segment value.
#
# Usage:
#   SD_MODEL_KEY=sk-... SD_MODEL_NAME=<id> SD_MODEL_BASE_URL=https://host/v1 \
#     bash application/scripts/perf-real-first-chat.sh [--dmg <path>] [--env <file>]
#
#   Credentials come from the environment first, so a key never has to exist on
#   disk. Optional fallbacks: --env <file>, then application/scripts/model.config.local
#   (git-ignored), then application/scripts/model.config.
#   DMG default: newest in application/release/.
#
# Exit code: 0 measured and judged, 1 gate said hang, 2 usage/fixture problem.
set -uo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
APP_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"
REPO_ROOT="$(cd "$APP_ROOT/.." && pwd)"

die() { printf '\033[1;31m[real-chat] FAIL: %s\033[0m\n' "$*" >&2; exit 2; }
step() { printf '\033[1;36m[real-chat] %s\033[0m\n' "$*"; }
say() { printf '[real-chat] %s\n' "$*"; }

# --- argv ------------------------------------------------------------------------
DMG=""
ENV_FILE=""
while [ $# -gt 0 ]; do
  case "$1" in
    --dmg) DMG="${2:-}"; shift 2 ;;
    --env) ENV_FILE="${2:-}"; shift 2 ;;
    -h|--help) sed -n '2,45p' "$0"; exit 0 ;;
    *) die "unknown argument $1" ;;
  esac
done

# --- credential resolution, in precedence order -----------------------------------
# 1. SD_MODEL_* already in the environment (exported, or a one-shot `SD_MODEL_KEY=... bash ...`).
# 2. --env <file>.
# 3. application/scripts/model.config.local, then model.config — both optional now.
#
# Reading the environment first is the point: it lets a key be supplied per-run
# without ever existing on disk in the worktree, which is the simplest thing that
# both works and cannot be committed by accident.
#
# The file load is a LINE PARSER, not `. file`. Sourcing ran the file as shell,
# so a key containing a backtick or `$(...)` was executed as a command — a provider
# key is arbitrary text and had no business being evaluated. Only bare KEY=value
# lines are honoured; comments and blanks are skipped, and quotes are stripped.
load_config() {
  local file="$1" line key val
  while IFS= read -r line || [ -n "$line" ]; do
    case "$line" in ''|'#'*) continue ;; esac
    case "$line" in *=*) ;; *) continue ;; esac
    key="${line%%=*}"
    val="${line#*=}"
    # Trim surrounding whitespace on the key; strip one layer of matching quotes.
    key="$(printf '%s' "$key" | tr -d '[:space:]')"
    case "$key" in SD_MODEL_*) ;; *) continue ;; esac
    val="${val#"${val%%[![:space:]]*}"}"
    val="${val%"${val##*[![:space:]]}"}"
    case "$val" in
      \"*\") val="${val#\"}"; val="${val%\"}" ;;
      \'*\') val="${val#\'}"; val="${val%\'}" ;;
    esac
    # Environment wins: only fill in what is still unset or empty.
    eval "current=\${$key:-}"
    [ -n "$current" ] || export "$key=$val"
  done < "$file"
}

if [ -z "${SD_MODEL_KEY:-}" ] || [ -z "${SD_MODEL_NAME:-}" ] || [ -z "${SD_MODEL_BASE_URL:-}" ]; then
  if [ -n "$ENV_FILE" ]; then
    [ -f "$ENV_FILE" ] || die "--env file not found: $ENV_FILE"
    load_config "$ENV_FILE"
  else
    for cand in "$SCRIPT_DIR/model.config.local" "$SCRIPT_DIR/model.config"; do
      [ -f "$cand" ] || continue
      load_config "$cand"
      break
    done
  fi
fi

SD_MODEL_PROTOCOL="${SD_MODEL_PROTOCOL:-openai-chat-completions}"
SD_PERF_MACHINE="${SD_PERF_MACHINE:-local-mac-real-model}"

if [ -z "${SD_MODEL_KEY:-}" ] || [ -z "${SD_MODEL_NAME:-}" ] || [ -z "${SD_MODEL_BASE_URL:-}" ]; then
  missing=""
  [ -n "${SD_MODEL_KEY:-}" ]      || missing="$missing SD_MODEL_KEY"
  [ -n "${SD_MODEL_NAME:-}" ]     || missing="$missing SD_MODEL_NAME"
  [ -n "${SD_MODEL_BASE_URL:-}" ] || missing="$missing SD_MODEL_BASE_URL"
  die "missing model settings:$missing
       Either export them, pass --env <file>, or fill them into
       application/scripts/model.config.local (git-ignored).
       Simplest one-shot form:
         SD_MODEL_KEY=sk-... SD_MODEL_NAME=... SD_MODEL_BASE_URL=https://.../v1 \\
           bash application/scripts/perf-real-first-chat.sh"
fi

# --- step 0: probe the credential before touching the app ------------------------
# A wrong key or model name must fail HERE, in one line, with the provider's own
# message. Discovering it after a 200s launch+boot would waste the run and — far
# worse — a model-side rejection would still let the run reach a terminal state,
# so the window would reconcile perfectly while measuring a request that never
# received a token. That is a green number about nothing.
#
# URL SHAPE: SD does not ask the user for "/chat/completions". It asks for a
# BASE url and appends the path itself (packages/model/src/client.ts:
# `endpointRoot(baseUrl)` strips any trailing /chat/completions|/responses|
# /messages the user pasted, then the protocol branch appends its own path).
# So `http://host:8080/v1` is the expected shape and `.../v1/chat/completions`
# also works. This probe mirrors that: strip what endpointRoot strips, then
# append once. Doing it naively (`$base/chat/completions`) would double the
# path for anyone who pasted the full endpoint.
step "0. probing the model endpoint (no app involved)"
probe_base="${SD_MODEL_BASE_URL%/}"
probe_base="${probe_base%/chat/completions}"
probe_base="${probe_base%/responses}"
probe_base="${probe_base%/messages}"
probe_url="$probe_base/chat/completions"
probe_body="$(printf '{"model":"%s","messages":[{"role":"user","content":"ping"}],"max_tokens":8,"stream":false}' "$SD_MODEL_NAME")"
# The KEY never appears on a command line. 'ps' and /proc expose argv to every
# local user for as long as the call runs, which is longer-lived than the shell
# variable — and this script otherwise takes care that the key touches no disk
# file, so putting it in argv would undo that. curl reads the Authorization
# header from stdin (-H @-).
#
# The body stays an argv element on purpose: it is a fixed ping with no
# credential in it, and moving it would buy nothing that the header above has
# not already bought.
probe_out="$(printf 'Authorization: Bearer %s\n' "$SD_MODEL_KEY" \
  | curl -sS --max-time 45 -w '\n__STATUS__%{http_code}\n__TIME__%{time_total}\n' \
    -X POST "$probe_url" \
    -H @- \
    -H 'content-type: application/json' \
    --data-binary "$probe_body" 2>&1)" || die "probe request failed to reach $probe_url (network/DNS)
       Is the host reachable from THIS machine? For a LAN-only endpoint,
       check that you are on that network and that the server is up, e.g.
       curl -sS -m 5 $probe_base/models"

probe_status="$(printf '%s' "$probe_out" | sed -n 's/^__STATUS__//p' | tail -1)"
probe_time="$(printf '%s' "$probe_out" | sed -n 's/^__TIME__//p' | tail -1)"
probe_json="$(printf '%s' "$probe_out" | sed '/^__STATUS__/d; /^__TIME__/d')"

case "$probe_status" in
  2*) ;;
  401|403) die "the provider rejected the key (HTTP $probe_status). Check SD_MODEL_KEY for stray spaces/quotes.
       provider said: $(printf '%s' "$probe_json" | head -c 400)" ;;
  404) die "HTTP 404 from $probe_url — SD_MODEL_NAME '$SD_MODEL_NAME' probably does not exist, or SD_MODEL_BASE_URL is wrong for this provider.
       Tried: $probe_url
       provider said: $(printf '%s' "$probe_json" | head -c 400)" ;;
  429) die "HTTP 429 — rate limited or out of quota. Try again later." ;;
  *) die "probe returned HTTP $probe_status from $probe_url
       provider said: $(printf '%s' "$probe_json" | head -c 400)" ;;
esac

say "model reachable: $SD_MODEL_NAME @ $probe_url (probe ${probe_time}s, HTTP $probe_status)"
say "NOTE: this probe is a plain non-streaming completion. Its cost is NOT part of the"
say "      first-chat window — it only proves the credential works."

# --- step 1: locate the DMG ------------------------------------------------------
if [ -z "$DMG" ]; then
  DMG="$(ls -t "$APP_ROOT"/release/*.dmg 2>/dev/null | head -1)"
fi
[ -n "$DMG" ] && [ -f "$DMG" ] || die "no DMG found (pass --dmg <path>)"
step "1. DMG: $DMG"

# --- step 2: throwaway workspace --------------------------------------------------
# The BACKUP lives OUTSIDE $WORK on purpose. An earlier version kept it under
# $WORK and cleanup's `rm -rf "$WORK"` deleted the backup along with the
# workspace — so a failed run could not be undone, which is the exact failure a
# backup exists to prevent. Backups go to their own sibling directory that
# cleanup never touches.
STAMP="$(date +%Y%m%d-%H%M%S)"
OUT_DIR="$APP_ROOT/release/perf-real/$STAMP"
WORK="$(mktemp -d "${TMPDIR:-/tmp}/sd-real-chat.XXXXXX")"
BK_DIR="$(mktemp -d "${TMPDIR:-/tmp}/sd-real-backup.XXXXXX")"
MOUNT="$WORK/mnt"
APPSRC="$WORK/Applications"
DATA_DIR="$WORK/data"
mkdir -p "$MOUNT" "$APPSRC" "$DATA_DIR" "$OUT_DIR"

# What we touched in the REAL trees, so cleanup can put it all back. These are
# absolute paths under the user's home; nothing here is under $WORK.
UD_NAMES=(sd-shell ScienceDiscovery)
AS_DIR="$HOME/Library/Application Support"
LOGS_ROOT="$HOME/Library/Logs"
TOUCHED=()   # "path|backup-or-ABSENT"

backup_path() {   # $1 = absolute path
  local p="$1" slot
  slot="$BK_DIR/$(printf '%s' "$p" | /usr/bin/python3 -c 'import sys,hashlib;print(hashlib.sha1(sys.stdin.read().encode()).hexdigest())')"
  if [ -e "$p" ]; then
    mkdir -p "$slot"
    cp -R "$p" "$slot/" 2>/dev/null && TOUCHED+=("$p|$slot/$(basename "$p")")
  else
    TOUCHED+=("$p|__ABSENT__")
  fi
}

restore_touched() {
  local spec p bak
  for spec in ${TOUCHED[@]+"${TOUCHED[@]}"}; do
    p="${spec%%|*}"; bak="${spec#*|}"
    if [ "$bak" = "__ABSENT__" ]; then
      rm -rf "$p" 2>/dev/null || true
    elif [ -e "$bak" ]; then
      rm -rf "$p" 2>/dev/null || true
      cp -R "$bak" "$p" 2>/dev/null || true
    fi
  done
}

cleanup() {
  local rc=$?
  # Terminate the packaged app FIRST, before anything is restored or deleted.
  #
  # Restoring the user's wizard-state and data-dir underneath a still-running
  # app is worse than not restoring: the app keeps its single-instance lock and
  # its API port, so the NEXT run of this script cannot launch, and meanwhile
  # its dataDir has been deleted out from under it. Every die() between the
  # launch (step 3) and the normal-path kill (step 8) used to exit through this
  # trap with the app still up — exactly the failures this trap exists for.
  #
  # Two signals with a grace period: Electron flushes its logs on SIGTERM, so
  # -9 first would lose the evidence a failed run is being diagnosed from.
  if [ -n "${APP_PID:-}" ] && kill -0 "$APP_PID" 2>/dev/null; then
    kill "$APP_PID" 2>/dev/null || true
    for _ in 1 2 3 4 5 6 7 8 9 10; do
      kill -0 "$APP_PID" 2>/dev/null || break
      sleep 0.5
    done
    kill -9 "$APP_PID" 2>/dev/null || true
    # Reap it so the next step's `kill -0` and any pid reuse cannot see it.
    wait "$APP_PID" 2>/dev/null || true
    say "app $APP_PID terminated by the cleanup trap"
  fi
  restore_touched
  hdiutil detach "$MOUNT" -quiet -force >/dev/null 2>&1 || true
  if [ "${SD_KEEP:-0}" = "1" ]; then
    say "SD_KEEP=1 — workspace kept at $WORK, backups at $BK_DIR"
  else
    rm -rf "$WORK" 2>/dev/null || true
    # keep the backup dir only if something was actually restored from it
    rm -rf "$BK_DIR" 2>/dev/null || true
  fi
  exit $rc
}
trap cleanup EXIT INT TERM

step "2. mounting and copying the .app"
hdiutil attach "$DMG" -mountpoint "$MOUNT" -nobrowse -quiet -readonly || die "cannot attach $DMG"
APP_NAME="$(ls "$MOUNT" | grep -E '\.app$' | head -1)"
[ -n "$APP_NAME" ] || die "no .app inside the DMG"
# ditto --noqtn, not cp -R: a quarantined bundle stalls in _dyld_start on
# macOS 26/27 and reads exactly like a product hang (see perf-smoke-mac.sh).
ditto --noqtn "$MOUNT/$APP_NAME" "$APPSRC/$APP_NAME" || die "ditto failed"
hdiutil detach "$MOUNT" -quiet -force >/dev/null 2>&1 || true
EXE="$APPSRC/$APP_NAME/Contents/MacOS/$(basename "$APP_NAME" .app)"
[ -x "$EXE" ] || die "copied .app lost its executable at $EXE"

# --- step 3: seed the wizard so the app boots straight into the UI ---------------
# Resolve the throwaway dataDir to its REAL spelling before seeding it.
#
# On macOS /var is a symlink to /private/var, and mktemp hands back the /var
# spelling. The app then spells the same directory /private/var when it fixes
# the bundled venv's launchers, and posix.relative between the two spellings
# walks to the root and lands one component short — the venv links end up
# pointing at /private/private/... and start-stack fail-fasts. perf-smoke-mac.sh
# hit this live and pins the same realpath for the same reason.
#
# The second effect is what actually bit this script: the API's operational
# logger writes <dataDir>/logs/api.log, so a dataDir the app never uses leaves
# that file empty, the judge fold gets no [api] lines at all, and every sd-perf
# marker silently disappears from a run that otherwise looks healthy.
DATA_DIR="$(/usr/bin/python3 -c 'import os,sys
sys.stdout.write(os.path.realpath(sys.argv[1]))' "$DATA_DIR")"

# TWO userData names must be handled, exactly as perf-smoke-mac.sh does:
# `sd-shell` is the package name in dev/packaged builds, `ScienceDiscovery` is
# the product name. The app writes shell.log under whichever its own
# package.json says, and a stale tree under the other name can steal the run.
# Handling only one of them cost a real run: the throwaway dataDir was seeded
# into ScienceDiscovery while the live tree was sd-shell, so the app used the
# OLD state (pointing at the real data dir) and the throwaway never applied.
for NAME in "${UD_NAMES[@]}"; do
  UD="$AS_DIR/$NAME"
  mkdir -p "$UD"
  backup_path "$UD/wizard-state.json"
  backup_path "$UD/data-dir.txt"
done
for NAME in "${UD_NAMES[@]}"; do
  UD="$AS_DIR/$NAME"
  # Seed the shape saveWizardState itself writes: `completedAt` included. A
  # state file that omits it is not a shape the product ever produces, and
  # seeding a fiction would make this harness measure a fiction.
  python3 - "$UD" "$DATA_DIR" <<'PY'
import json,sys,os,datetime
ud, data_dir = sys.argv[1], sys.argv[2]
state = {"step":"done","dataDir":data_dir,
         "completedAt":datetime.datetime.now(datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%S.000Z")}
open(os.path.join(ud,"wizard-state.json"),"w").write(json.dumps(state)+"\n")
open(os.path.join(ud,"data-dir.txt"),"w").write(data_dir+"\n")
PY
done
say "wizard state seeded into ${UD_NAMES[*]}: dataDir=$DATA_DIR"

mkdir -p "$DATA_DIR/logs" "$DATA_DIR/secrets"
# Record the pre-launch offset of EVERY log name candidate, then lock onto
# whichever one the app actually appends to.
#
# This is not defensive coding: it was a live bug here. The packaged app writes
# its log dir from its own package.json name, which for this build is `sd-shell`,
# while this script had hard-coded `ScienceDiscovery`. The app then started
# perfectly — `AGENT-READY elapsed=6869ms` and a healthy 4410 — but the wait was
# reading an empty file that never grew, so it burned the full 180s and reported
# "no AGENT-READY", turning a good run into a fixture fault. perf-smoke-mac.sh
# already used the candidate-list shape for exactly this reason.
SHELL_LOG_DIR=""
SHELL_LOG=""
SHELL_OFFSET=0
LOG_CANDS=(); LOG_OFFS=()
for NAME in "${UD_NAMES[@]}"; do
  L="$LOGS_ROOT/$NAME/shell.log"
  mkdir -p "$LOGS_ROOT/$NAME"
  LOG_CANDS+=("$L")
  if [ -f "$L" ]; then
    LOG_OFFS+=("$(stat -f%z "$L")")
  else
    LOG_OFFS+=("0")
  fi
done
say "log candidates: ${LOG_CANDS[*]} (offsets ${LOG_OFFS[*]}; judging only the appended delta)"

API_LOG="$DATA_DIR/logs/api.log"
: >> "$API_LOG"
API_OFFSET=$(stat -f%z "$API_LOG")

# lock_shell_log <index> — pin the candidate that actually grew.
lock_shell_log() {
  SHELL_LOG="${LOG_CANDS[$1]}"
  SHELL_OFFSET="${LOG_OFFS[$1]}"
  SHELL_LOG_DIR="$(dirname "$SHELL_LOG")"
}
shell_delta() {
  tail -c +"$((SHELL_OFFSET + 1))" "$SHELL_LOG" 2>/dev/null || true
}

# --- step 4: launch -----------------------------------------------------------------
step "3. launching (180s budget for AGENT-READY)"
# env -i with a MINIMAL environment, matching perf-smoke-mac.sh. Deliberately
# NOT setting SCIENCE_DISCOVERY_DATA_DIR: the wizard state already carries the
# dataDir and takes precedence (wizard-state.ts effectiveDataDir checks state
# first), so passing the env var adds nothing — and on the real run it came
# back as the app provisioning into the developer's Application Support tree
# instead of the throwaway, which then never reached AGENT-READY. One source
# of truth for the data dir, and it is the one the product itself reads.
env -i \
  HOME="$HOME" \
  PATH="/usr/bin:/bin:/usr/sbin:/sbin" \
  LANG="en_US.UTF-8" \
  "$EXE" > "$OUT_DIR/app-stdout.log" 2>&1 &
APP_PID=$!
say "app pid $APP_PID"

# Wait for AGENT-READY, locking the shell.log candidate as soon as one grows.
# The lock happens on the FIRST candidate that shows new bytes, so a stale log
# under the other name can never steal the read.
ready=0
for _ in $(seq 1 180); do
  kill -0 "$APP_PID" 2>/dev/null || break
  for i in "${!LOG_CANDS[@]}"; do
    cand="${LOG_CANDS[$i]}"
    [ -f "$cand" ] || continue
    sz=$(stat -f%z "$cand" 2>/dev/null || echo 0)
    [ "$sz" -gt "${LOG_OFFS[$i]}" ] || continue
    if [ -z "$SHELL_LOG" ]; then
      lock_shell_log "$i"
      say "shell.log locked: $SHELL_LOG (offset ${SHELL_OFFSET})"
    fi
    [ "$SHELL_LOG" = "$cand" ] || continue
    if shell_delta | grep -q 'AGENT-READY'; then
      ready=1
    fi
    [ "$ready" = "1" ] && break
  done
  [ "$ready" = "1" ] && break
  sleep 1
done

if [ "$ready" != "1" ]; then
  # Reach into the app's own stdout too: it carries the same [sd-shell] lines,
  # so the failure message can state what the app last reported instead of only
  # where to look. The distinction matters — "never started" and "started but
  # the log we read was the wrong file" need different fixes.
  last="$(grep -o 'AGENT-READY elapsed=[0-9]*ms' "$OUT_DIR/app-stdout.log" 2>/dev/null | tail -1)"
  if [ -n "$last" ]; then
    die "app reached $last (see app-stdout.log) but it never appeared in the shell.log delta
       tried: ${LOG_CANDS[*]}
       the app is writing its log somewhere these candidates miss"
  fi
  die "no AGENT-READY within 180s — see $OUT_DIR/app-stdout.log and ${LOG_CANDS[*]}"
fi

delta="$(shell_delta)"
health_url="$(printf '%s\n' "$delta" | grep -o 'url=http://127.0.0.1:[0-9]*/api/health' | tail -1 | sed 's/^url=//')"
[ -n "$health_url" ] || die "no HEALTH-200 line in the shell.log delta — cannot address the API"
API_ORIGIN="${health_url%/api/health}"
say "api origin: $API_ORIGIN"

TOKEN_FILE="$DATA_DIR/secrets/auth-token"
[ -f "$TOKEN_FILE" ] || die "no auth token at $TOKEN_FILE"
TOKEN="$(tr -d '[:space:]' < "$TOKEN_FILE")"
[ -n "$TOKEN" ] || die "auth token is empty"

# --- step 5: register the REAL model ------------------------------------------------
step "4. registering the real model"
# The key is passed through the ENVIRONMENT (visible to this user's own process
# table only as an env var of a short-lived child), never as an argv element:
# argv is world-readable via ps and /proc for the life of the call, and the JSON
# would otherwise carry the key onto `curl`'s command line a second time.
model_json="$(SD_MODEL_KEY="$SD_MODEL_KEY" python3 - "$SD_MODEL_NAME" "$SD_MODEL_BASE_URL" "$SD_MODEL_PROTOCOL" <<'PY'
import json,os,sys
name, base, proto = sys.argv[1:4]
key = os.environ["SD_MODEL_KEY"]
print(json.dumps({
  "name": f"real-{name}",
  "baseUrl": base,
  "model": name,
  "apiProtocol": proto,
  "apiToken": key,
}))
PY
)"
model_id="$(printf '%s' "$model_json" \
  | curl -sS --max-time 20 -X POST "$API_ORIGIN/api/models" \
    -H "Authorization: Bearer $TOKEN" -H 'content-type: application/json' \
    --data-binary @- \
  | python3 -c 'import json,sys; print(json.load(sys.stdin).get("id",""))' 2>/dev/null || true)"
[ -n "$model_id" ] || die "model registration failed"

project_id="$(curl -sS --max-time 20 -X POST "$API_ORIGIN/api/inbox" \
  -H "Authorization: Bearer $TOKEN" -H 'content-type: application/json' -d '{}' \
  | python3 -c 'import json,sys; print(json.load(sys.stdin).get("id",""))' 2>/dev/null || true)"
[ -n "$project_id" ] || die "inbox project creation failed"

session_id="$(curl -sS --max-time 20 "$API_ORIGIN/api/projects/$project_id/sessions?state=all" \
  -H "Authorization: Bearer $TOKEN" \
  | python3 -c 'import json,sys; d=json.load(sys.stdin); print(d[0].get("id","") if isinstance(d,list) and d else "")' 2>/dev/null || true)"
if [ -z "$session_id" ]; then
  session_id="$(curl -sS --max-time 20 -X POST "$API_ORIGIN/api/projects/$project_id/sessions" \
    -H "Authorization: Bearer $TOKEN" -H 'content-type: application/json' -d '{}' \
    | python3 -c 'import json,sys; print(json.load(sys.stdin).get("id",""))' 2>/dev/null || true)"
fi
[ -n "$session_id" ] || die "inbox session lookup failed"

# the PUT's body IS the settings doc — verify the write took, or a session left
# on its default model would fail at dispatch and read as a segment problem.
settings_doc="$(curl -sS --max-time 20 -X PUT "$API_ORIGIN/api/sessions/$session_id/settings" \
  -H "Authorization: Bearer $TOKEN" -H 'content-type: application/json' \
  -d "$(printf '{"modelId":"%s"}' "$model_id")" 2>/dev/null || true)"
effective_model="$(printf '%s' "$settings_doc" | python3 -c 'import json,sys; print(json.load(sys.stdin).get("effective",{}).get("modelId",""))' 2>/dev/null || true)"
[ "$effective_model" = "$model_id" ] \
  || die "settings PUT did not take effect (effective=$effective_model, expected=$model_id) — fixture fault, not a product hang"

say "session=$session_id model=$model_id ($SD_MODEL_NAME)"

# --- step 6: the real first chat ----------------------------------------------------
# Budget derives from the window budget, the same number the gate enforces.
budget_ms="$(node -p "const b=require('$SCRIPT_DIR/../scripts/perf-budget.json').sessions.first; ((b['first-chat-e2e']||{}).hangMs) || 180000" 2>/dev/null || printf 180000)"
case "$budget_ms" in (*[!0-9]*|"") budget_ms=180000;; esac
budget_s=$(( budget_ms / 1000 ))
step "5. first chat against the real model (budget ${budget_s}s)"
curl -sN --max-time "$budget_s" -X POST "$API_ORIGIN/api/sessions/$session_id/messages" \
  -H "Authorization: Bearer $TOKEN" -H 'content-type: application/json' \
  -d '{"content":"hello, please reply with one short sentence"}' \
  > "$OUT_DIR/first-chat-sse.log" 2>&1 || true

done_re='"type":"run\.status".*"status":"completed"\|"status":"completed".*"type":"run\.status"\|"type":"run\.completed"'
dead_re='"type":"run\.status".*"status":"\(failed\|cancelled\|interrupted\)"\|"status":"\(failed\|cancelled\|interrupted\)".*"type":"run\.status"\|"type":"run\.\(failed\|cancelled\|interrupted\)"'
chat_verdict="unknown"
if grep -q "$done_re" "$OUT_DIR/first-chat-sse.log" 2>/dev/null; then
  chat_verdict="completed"
elif grep -q "$dead_re" "$OUT_DIR/first-chat-sse.log" 2>/dev/null; then
  chat_verdict="failed"
  say "WARNING: the run FAILED. The window will still reconcile (the terminal mark is"
  say "         emitted for every terminal status), but read the segments as a failed"
  say "         run, not as a latency sample. See $OUT_DIR/first-chat-sse.log"
fi
say "run terminal status: $chat_verdict"

# --- step 7: fold + judge ------------------------------------------------------------
step "6. folding logs and judging"
JUDGE_LOG="$OUT_DIR/judge-shell.log"
{
  shell_delta
  tail -c +"$((API_OFFSET + 1))" "$API_LOG" 2>/dev/null
} > "$JUDGE_LOG"

# Copy the two raw logs next to the fold. The fold is a convenience view; these
# are the evidence. Without them a reader cannot re-derive a number this run
# printed, and cannot tell an empty [api] section from a broken fold.
cp "$SHELL_LOG" "$OUT_DIR/shell.log" 2>/dev/null || true
cp "$API_LOG" "$OUT_DIR/api.log" 2>/dev/null || true

# Say plainly which instrument this run produced, because "the gate printed
# nothing" and "the app never emitted markers" look identical in a summary and
# mean very different things.
if grep -q "event=sd-perf" "$JUDGE_LOG" 2>/dev/null; then
  say "sd-perf markers: present ($(grep -c 'event=sd-perf' "$JUDGE_LOG") lines) — marker-mode ledger available"
else
  say "sd-perf markers: ABSENT — the API's operational logger wrote nothing to"
  say "                 $API_LOG. The run is still measurable from the access log:"
  say "                 node scripts/first-chat-timeline.mjs $JUDGE_LOG"
fi

# The app is terminated by the cleanup trap (it owns the kill so that a die()
# in the middle of the run cannot leave it behind); this line only makes the
# intent explicit at the point in the happy path where the measurement ends.
kill "$APP_PID" 2>/dev/null || true
sleep 2
kill -9 "$APP_PID" 2>/dev/null || true
wait "$APP_PID" 2>/dev/null || true
# userData restoration happens in cleanup's trap (restore_touched), which runs
# on every exit path including a die() mid-run — an explicit restore here
# would be skipped on those paths, which is exactly when it matters most.

SD_PERF_MACHINE="$SD_PERF_MACHINE" SD_PERF_JSON_DIR="$OUT_DIR" \
  node "$SCRIPT_DIR/perf-gate.mjs" "$JUDGE_LOG" > "$OUT_DIR/gate.log" 2>&1
gate_rc=$?
cat "$OUT_DIR/gate.log"

# --- step 8: model-side truth --------------------------------------------------------
# The window says how long the app took. This block says how much of it was the
# model actually talking — the two together are what "first chat takes N seconds"
# actually means. Without it, a 3.6s window looks like a 3.6s chat.
step "7. model-side summary (from the gateway's own sse summary line)"
python3 - "$JUDGE_LOG" "$OUT_DIR/model-summary.txt" <<'PY'
import json,re,sys
judge, outp = sys.argv[1], sys.argv[2]
best=None
for line in open(judge, encoding="utf8", errors="replace"):
    if "model-sse-summary" not in line: continue
    m=re.search(r'(\{.*\})', line)
    if not m: continue
    try: d=json.loads(m.group(1))
    except Exception: continue
    if d.get("httpStatus")==200 and (best is None or d.get("elapsedMs",0)>best.get("elapsedMs",0)):
        best=d
lines=[]
if best is None:
    lines.append("  no successful model round trip found in the judged log")
else:
    lines.append(f"  model                {best.get('model')}")
    lines.append(f"  httpStatus           {best.get('httpStatus')}")
    lines.append(f"  timeToFirstByteMs    {best.get('timeToFirstByteMs')}   <- 首字延迟（模型侧）")
    lines.append(f"  elapsedMs            {best.get('elapsedMs')}   <- 模型完整往返（模型侧）")
    lines.append(f"  sseRecords           {best.get('sseRecords')}  bytes {best.get('bytes')}")
text="\n".join(lines)
print(text)
open(outp,"w").write(text+"\n")
PY

# --- step 9: the ledger of THIS run ------------------------------------------------
step "8. this run's ledger"
# This step used to run `reconcile-report.mjs "$JUDGE_LOG" "$JUDGE_LOG"` — the
# same file in both slots — so its "VERDICT agree" was a tautology: comparing a
# log with itself can never disagree, and printing it as a verdict invited the
# reader to believe two independent measurements had been checked. Reconciliation
# against a REFERENCE run is a different tool with a different input (a reference
# log the user may not have); what this script can honestly report is the ledger
# it just measured. When a reference exists, reconcile-report.mjs is the tool to
# point at it, and the line below says so.
node "$SCRIPT_DIR/perf-gate.mjs" "$JUDGE_LOG" --json > "$OUT_DIR/ledger.json" 2>/dev/null || true
python3 - "$OUT_DIR/ledger.json" <<'PY'
import json, sys
try:
    d = json.load(open(sys.argv[1]))
except Exception:
    print("  (no JSON ledger — see gate.log)")
    raise SystemExit
for i, s in enumerate(d.get("sessions", [])):
    a = s.get("firstChat")
    if not a:
        print("  session %d: no first-chat window (no chat in this log)" % i)
        continue
    if not a.get("complete"):
        print("  session %d: window INCOMPLETE — %s" % (i, "; ".join(a.get("missing") or [])))
        continue
    print("  session %d: window %dms = parts %dms (residual %dms)"
          % (i, a["windowMs"], a["sumMs"], a["residualMs"]))
    for p in a.get("parts") or []:
        kind = "gap" if p["kind"] == "gap" else "seg"
        print("    %s %-28s %8dms" % (kind, p["key"], p["ms"]))
for f in (d.get("accounting") or {}).get("failed") or []:
    print("  FAIL session %d: %s" % (f["session"], f["reason"]))
PY
say "to compare against a reference run, pass ITS log:"
say "  node $SCRIPT_DIR/reconcile-report.mjs <reference.log> $JUDGE_LOG"

# extract the window and the model time for the headline.
# The gate now files ⑤ under its own name (perf-5-first-chat-mac.json); the
# legacy sessions.json fallback is kept for a dir written before the rename.
win="$(python3 - "$OUT_DIR" <<'PY'
import json,os,sys
d0=sys.argv[1]
for name in ("perf-5-first-chat-mac.json","perf-5-first-chat-win.json","sessions.json"):
    p=os.path.join(d0,name)
    if not os.path.exists(p): continue
    try:
        d=json.load(open(p))
    except Exception:
        continue
    # new layout: flat rows[]; legacy: rows nested under sessions[]
    rows = d.get("rows") or [r for s in d.get("sessions",[]) for r in s.get("rows",[])]
    for r in rows:
        if r.get("component")=="first-chat-e2e":
            print(r.get("durationMs") or ""); raise SystemExit
print("")
PY
)"
model_ms="$(grep -o 'elapsedMs *[0-9]*' "$OUT_DIR/model-summary.txt" 2>/dev/null | grep -o '[0-9]*' | head -1)"

echo ""
step "RESULT"
echo "  first-chat window      ${win:-?}ms   (run-enqueue enter -> run terminal)"
echo "  model round trip       ${model_ms:-?}ms   (gateway sse summary)"
if [ -n "$win" ] && [ -n "$model_ms" ]; then
  other=$(( win - model_ms ))
  echo "  app-side               ${other}ms   (window minus model)"
fi
echo ""
echo "  artifacts: $OUT_DIR"
echo "  note: the window is what the gate judges; the model round trip is what a"
echo "        user waits on. Reporting either alone answers a different question."

exit $gate_rc
