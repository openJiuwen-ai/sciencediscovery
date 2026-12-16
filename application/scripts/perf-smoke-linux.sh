#!/usr/bin/env bash
# perf-smoke-linux.sh — drive one real first chat through the packaged Linux
# binary so the ⑤ api segments can be measured.
#
# WHY THIS IS NOT perf-smoke-mac.sh / perf-smoke-win.ps1
#   Those drive an Electron desktop shell and judge a shell.log whose
#   `[perf] module-load` line starts each session. Linux ships a single
#   executable with no GUI shell: there is no shell.log, no module-load, and
#   no `[perf] HEALTH-200` line to read the API origin off. What Linux DOES
#   What Linux DOES
#   have is the api domain — services/api writes the eight segments plus the
#   run-end marker to <dataDir>/logs/api.log at the default `info` level,
#   platform-agnostically. So this smoke drives one chat and hands api.log to
#   perf-api-gate.mjs.
#
#   ⑤ ALSO NEEDS serve.log, which is a second file for one metric: the model
#   records are a console.info, so they inherit the launcher's inherited stdio
#   rather than the operational logger. `--model-log` is how they arrive.
#
# WHAT IS DELIBERATELY NOT HERE
#   No launch-budget judging (③ first init / ④ warm start). The launcher
#   emits no timing events at all, and inventing them is out of this batch's
#   scope. The gate reports kind "first" because that is the budget table it
#   reads; the ③ card it also feeds renders unmeasured, never green.
#
# Usage:
#   application/scripts/perf-smoke-linux.sh <path-to-binary> [gate-args...]
#
#   gate-args pass through (--hang-only on CI machines with no baseline).
#
# Exit codes (gate codes pass through; smoke-specific ones beyond them):
#   0  smoke ran AND the gate passed
#   1  gate: hang found, or a window whose parts do not reconcile
#   2  usage error (bad binary path, not executable)
#   3  gate: windows exist but none produced a verdict row
#   6  serve never became ready (no banner, or /health never answered)
#   7  the first-chat chain broke before the ⑤ pairs could be measured: a
#      failed/cancelled/interrupted/stalled run, a settings PUT that did not
#      take, a mock that died at startup — a fixture fault wearing its own
#      name, never a ⑤ hang
#
# Environment:
#   SD_SMOKE_TIMEOUT_MS   readiness wait budget, default 600000 (10min — the
#                         first launch unpacks the payload and provisions the
#                         gateway environment; the smoke must outlive that)
#   SD_SMOKE_KEEP=1       keep the throwaway dirs for debugging (paths printed
#                         on exit; default: wiped)
#   SD_SMOKE_NO_CHAT=1    skip the first-chat send (launch-only smoke)
#   SD_SMOKE_NO_LATER_CHAT=1  send the first chat only — no second message,
#                         so the ⑤b later-chat rows report "not measured"
#   SD_PERF_MACHINE       machine tag handed to the gate (default from the
#                         binary's architecture)
#   SD_PERF_JSON_DIR      the gate files perf-5-first-chat-linux.json here
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
BINARY="${1:-}"
[ -n "$BINARY" ] || { printf 'usage: %s <path-to-binary> [gate-args...]\n' "$0" >&2; exit 2; }
shift || true
GATE_ARGS=("$@")

[ -f "$BINARY" ] || { printf '[perf-smoke] no such binary: %s\n' "$BINARY" >&2; exit 2; }
[ -x "$BINARY" ] || { printf '[perf-smoke] not executable: %s\n' "$BINARY" >&2; exit 2; }
BINARY="$(cd "$(dirname "$BINARY")" && pwd)/$(basename "$BINARY")"

TIMEOUT_MS="${SD_SMOKE_TIMEOUT_MS:-600000}"
case "$TIMEOUT_MS" in (*[!0-9]*|"") TIMEOUT_MS=600000;; esac

step() { printf '[perf-smoke] %s\n' "$*" >&2; }

# --- throwaway dirs ----------------------------------------------------------
SMOKE_DIR="$(mktemp -d -t sd-perf-smoke-linux.XXXXXX)"
DATA_DIR="$SMOKE_DIR/data"
SERVE_LOG="$SMOKE_DIR/serve.log"
SSE_LOG="$SMOKE_DIR/first-chat-sse.log"
CURL_LOG="$SMOKE_DIR/first-chat-curl.log"
MOCK_LOG="$SMOKE_DIR/mock-model.log"
mkdir -p "$DATA_DIR"

APP_PID=""
MOCK_PID=""
cleanup() {
  [ -n "$MOCK_PID" ] && kill "$MOCK_PID" 2>/dev/null || true
  if [ -n "$APP_PID" ]; then
    kill -TERM "$APP_PID" 2>/dev/null || true
    # Give the stack its own graceful window, then stop waiting.
    for _ in $(seq 1 40); do
      kill -0 "$APP_PID" 2>/dev/null || break
      sleep 0.5
    done
    kill -KILL "$APP_PID" 2>/dev/null || true
  fi
  if [ "${SD_SMOKE_KEEP:-0}" = "1" ]; then
    step "kept for debugging: $SMOKE_DIR"
  else
    rm -rf "$SMOKE_DIR" 2>/dev/null || true
  fi
}
trap cleanup EXIT

# --- machine tag -------------------------------------------------------------
# perf-linux-binary-metrics.mjs's own convention, so one artifact carries one
# tag whichever collector wrote it.
case "$BINARY" in
  *aarch64*|*arm64*) MACHINE_DEFAULT="linux-arm64" ;;
  *) MACHINE_DEFAULT="linux-x64" ;;
esac
MACHINE="${SD_PERF_MACHINE:-$MACHINE_DEFAULT}"

# --- ports -------------------------------------------------------------------
# Three loopback ports for the stack. The API itself moves to port+100 when
# the launcher runs JiuwenSwarm (the default executor — and the one whose
# agent path carries the six nested segments), but the adapter fronts it on
# the public port, so the smoke only ever addresses --port.
#
# All three come from ONE node process holding all three listeners open at
# once. Asking three separate times is a bind→close→listen race on every
# port: the kernel is free to hand the SAME number back once the first
# listener closes, and an unrelated process can take any of them in the gap.
# Holding them open until all three exist makes the three numbers provably
# distinct; closing them together narrows the window to a single syscall
# point instead of three, and the launcher's own retry on EADDRINUSE is the
# remaining backstop.
PORTS="$(node -e '
  const { createServer } = require("node:net");
  const servers = [];
  let left = 3;
  const done = () => {
    const ports = servers.map((s) => s.address().port);
    let pending = servers.length;
    servers.forEach((s) => s.close(() => { if (--pending === 0) console.log(ports.join(" ")); }));
  };
  for (let i = 0; i < 3; i += 1) {
    const s = createServer();
    s.once("error", () => process.exit(1));
    servers.push(s);
    s.listen(0, "127.0.0.1", () => { if (--left === 0) done(); });
  }
' 2>/dev/null)" || { step "could not allocate ports"; exit 2; }
read -r PORT RUNNER_PORT GATEWAY_PORT <<EOF
$PORTS
EOF
[ -n "$PORT" ] && [ -n "$RUNNER_PORT" ] && [ -n "$GATEWAY_PORT" ] \
  || { step "port allocation returned an incomplete set: [$PORTS]"; exit 2; }

# --- launch ------------------------------------------------------------------
# --no-scientific-envs: the managed scientific environments are not on this
# path and provisioning them is not what ⑤ measures.
# --skip-sandbox-check: the CI runner's bubblewrap probe is a separate gate's
# subject; a failed probe must not stop the chat from being measured.
step "serving $BINARY (port $PORT, machine $MACHINE)"
"$BINARY" serve \
  --data-dir "$DATA_DIR" \
  --port "$PORT" \
  --runner-port "$RUNNER_PORT" \
  --gateway-port "$GATEWAY_PORT" \
  --no-scientific-envs \
  --skip-sandbox-check \
  > "$SERVE_LOG" 2>&1 &
APP_PID=$!

# --- readiness ---------------------------------------------------------------
# The banner is the launcher's own signal; /health on the public port is the
# proof the socket answers. Both, because the banner and the socket can
# become visible a few milliseconds apart (smoke-binary.mjs's own note).
API_ORIGIN="http://127.0.0.1:$PORT"
ready=0
deadline=$(( $(date +%s) + TIMEOUT_MS / 1000 ))
while [ "$(date +%s)" -lt "$deadline" ]; do
  if ! kill -0 "$APP_PID" 2>/dev/null; then
    step "serve exited before readiness — log follows"
    cat "$SERVE_LOG" >&2 || true
    exit 6
  fi
  if grep -q 'ScienceDiscovery Desktop client is available at' "$SERVE_LOG" 2>/dev/null; then
    if curl -sS --max-time 2 -o /dev/null "$API_ORIGIN/health" 2>/dev/null; then
      ready=1
      break
    fi
  fi
  sleep 1
done
if [ "$ready" -ne 1 ]; then
  step "serve did not become ready within $(( TIMEOUT_MS / 1000 ))s — log follows"
  cat "$SERVE_LOG" >&2 || true
  exit 6
fi
step "ready at $API_ORIGIN"

if [ "${SD_SMOKE_NO_CHAT:-0}" = "1" ]; then
  step "SD_SMOKE_NO_CHAT=1 — launch-only smoke, nothing to judge"
  exit 0
fi

# --- the first-chat chain ----------------------------------------------------
# The Bearer token the launcher itself issued for this data dir. Same path the
# desktop smokes read; the file is created by bootstrap-tokens.ts.
TOKEN_FILE="$DATA_DIR/secrets/auth-token"
[ -f "$TOKEN_FILE" ] || { step "no auth token at $TOKEN_FILE"; exit 7; }
TOKEN="$(tr -d '[:space:]' < "$TOKEN_FILE")"
[ -n "$TOKEN" ] || { step "auth token is empty"; exit 7; }

# [SD-PERF] G9: which backend the binary runs. The authorized /health detail
# reports agentExecutor (api http/index.ts: `agentExecutor`), the same
# backend the desktop packages stamp as agentBackend in version.json; the
# api gate writes it into perf-5-first-chat-linux.json so the report names it
# even when no size doc sits beside the artifact. Best-effort: empty when
# /health does not answer the detail, never a guess.
AGENT_BACKEND="$(curl -sS --max-time 5 "$API_ORIGIN/health" -H "Authorization: Bearer $TOKEN" 2>/dev/null \
  | python3 -c 'import json,sys
try:
    v = json.load(sys.stdin).get("agentExecutor", "")
    print(v.strip().lower() if isinstance(v, str) and v.strip() else "")
except Exception:
    print("")' 2>/dev/null || true)"
if [ -n "$AGENT_BACKEND" ]; then
  step "backend: $AGENT_BACKEND (from /health agentExecutor)"
else
  step "backend: not reported by /health (agentBackend stays unrecorded)"
fi
BACKEND_ARGS=()
[ -n "$AGENT_BACKEND" ] && BACKEND_ARGS=(--agent-backend "$AGENT_BACKEND")

# The mock model: port 0 lets the kernel assign AND bind atomically, and the
# mock prints the port it actually bound. A bind→close→listen probe would
# leave a TOCTOU window where another process takes the port and the
# registered endpoint is dead.
node "$SCRIPT_DIR/sd-mock-model.mjs" 0 > "$MOCK_LOG" 2>&1 &
MOCK_PID=$!
MOCK_PORT=""
for _ in $(seq 1 50); do
  MOCK_PORT="$(grep -o 'listening on 127.0.0.1:[0-9]*' "$MOCK_LOG" 2>/dev/null | tail -1 | sed 's/.*://' || true)"
  [ -n "$MOCK_PORT" ] && kill -0 "$MOCK_PID" 2>/dev/null && break
  kill -0 "$MOCK_PID" 2>/dev/null || break
  sleep 0.1
done
if [ -z "$MOCK_PORT" ] || ! kill -0 "$MOCK_PID" 2>/dev/null; then
  step "mock model failed to start (see $MOCK_LOG)"
  exit 7
fi

# The `|| true` MUST sit at the END of the pipeline, not inside json_field.
# Under `set -euo pipefail` the substitution's status is the pipeline's, and
# pipefail takes the rightmost non-zero — so a curl that could not reach the
# API aborts the whole script BEFORE the `[ -n ... ]` guard below can name the
# step that broke, and the exit code becomes curl's own (2/3/6/7/28), which
# collide with this script's meanings. A guard inside the function only
# silences python; it does not rescue the pipeline.
json_field() { python3 -c 'import json,sys; print(json.load(sys.stdin).get("'"$1"'",""))' 2>/dev/null; }

MODEL_ID="$(curl -sS --max-time 10 -X POST "$API_ORIGIN/api/models" \
  -H "Authorization: Bearer $TOKEN" -H 'content-type: application/json' \
  -d '{"name":"sd-smoke-mock","baseUrl":"http://127.0.0.1:'"$MOCK_PORT"'/v1","model":"sd-mock","apiProtocol":"openai-chat-completions","apiToken":"sd-smoke-mock-token"}' \
  | json_field id || true)"
[ -n "$MODEL_ID" ] || { step "mock model registration failed"; exit 7; }

PROJECT_ID="$(curl -sS --max-time 10 -X POST "$API_ORIGIN/api/inbox" \
  -H "Authorization: Bearer $TOKEN" -H 'content-type: application/json' -d '{}' \
  | json_field id || true)"
[ -n "$PROJECT_ID" ] || { step "inbox project creation failed"; exit 7; }

# The inbox endpoint returns the Project, not a session — sessions come from
# GET /api/projects/:id/sessions, and POST creates one when there is none.
SESSION_ID="$(curl -sS --max-time 10 "$API_ORIGIN/api/projects/$PROJECT_ID/sessions?state=all" \
  -H "Authorization: Bearer $TOKEN" \
  | python3 -c 'import json,sys; d=json.load(sys.stdin); print(d[0].get("id","") if isinstance(d,list) and d else "")' 2>/dev/null || true)"
if [ -z "$SESSION_ID" ]; then
  SESSION_ID="$(curl -sS --max-time 10 -X POST "$API_ORIGIN/api/projects/$PROJECT_ID/sessions" \
    -H "Authorization: Bearer $TOKEN" -H 'content-type: application/json' -d '{}' \
    | json_field id || true)"
fi
[ -n "$SESSION_ID" ] || { step "inbox session lookup failed"; exit 7; }

# Point the session at the mock — and CHECK the write took. The PUT's response
# body IS the settings doc, so the effective model id must round-trip. A
# silently-ignored write leaves the session on its default model, the run
# fails at dispatch with no credentials, and the later pairs read as ⑤ hangs:
# a fixture fault wearing a product verdict.
SETTINGS_DOC="$(curl -sS --max-time 10 -X PUT "$API_ORIGIN/api/sessions/$SESSION_ID/settings" \
  -H "Authorization: Bearer $TOKEN" -H 'content-type: application/json' \
  -d '{"modelId":"'"$MODEL_ID"'"}' 2>/dev/null || true)"
EFFECTIVE="$(printf '%s' "$SETTINGS_DOC" | python3 -c 'import json,sys; print(json.load(sys.stdin).get("effective",{}).get("modelId",""))' 2>/dev/null || true)"
if [ "$EFFECTIVE" != "$MODEL_ID" ]; then
  step "session settings PUT did not take effect (effective modelId=${EFFECTIVE:-<none>}, expected $MODEL_ID) — a settings-write failure is a fixture fault, not a ⑤ hang"
  exit 7
fi

# The wait, the curl cut, and the drain all read ONE number: the end-to-end
# window budget the gate judges ⑤ by. Summing the eight segment budgets would
# be wrong arithmetic — they are nested (agent-build wraps skills-list and
# skills-import, first-byte contains model-dispatch, recording-done sits in
# the tail), so a sum counts the same milliseconds several times and is not a
# duration of anything.
CHAT_BUDGET_MS="$(node -p "const b=require('$SCRIPT_DIR/perf-budget.json').sessions.first; ((b['first-chat-e2e']||{}).hangMs) || 180000" 2>/dev/null || printf 180000)"
case "$CHAT_BUDGET_MS" in (*[!0-9]*|"") CHAT_BUDGET_MS=180000;; esac
CHAT_BUDGET_S=$(( CHAT_BUDGET_MS / 1000 ))
CHAT_ROUNDS=$(( CHAT_BUDGET_MS / 2000 ))

step "first chat: session=$SESSION_ID model=$MODEL_ID mock=127.0.0.1:$MOCK_PORT (budget ${CHAT_BUDGET_S}s)"

# The run's terminal status is the strongest done signal. Key order in the
# serialised frame is an implementation detail, so both orders are accepted as
# alternatives ON ONE LINE (each SSE event is one `data: {json}` line); two
# independent greps over the whole file would let a tool frame carrying
# "status":"completed" plus a run.status frame carrying "running" satisfy both
# on different lines — the exact false green this shape removes. The bare
# event-type forms are anchored to the serialised key so a frame merely
# quoting the name cannot match.
DONE_RE='"type":"run\.status".*"status":"completed"\|"status":"completed".*"type":"run\.status"\|"type":"run\.completed"'
DEAD_RE='"type":"run\.status".*"status":"\(failed\|cancelled\|interrupted\)"\|"status":"\(failed\|cancelled\|interrupted\)".*"type":"run\.status"\|"type":"run\.\(failed\|cancelled\|interrupted\)"'

# A failed chat dumps the evidence into the JOB LOG. The smoke dir is wiped on
# exit unless SD_SMOKE_KEEP=1, so a message naming only the path would leave
# nothing to read — and this exact branch is the one a reader needs most: the
# run reached a terminal status in a few hundred milliseconds, which is never
# a hang and always needs the frames to say why.
dump_chat_evidence() {
  # `>&2` BEFORE `2>/dev/null`, not after. Redirections apply left to right:
  # written the other way round, `>&2` points stdout at a stderr that has
  # ALREADY been sent to /dev/null, so every line lands in the void and the
  # dump prints its four headers with nothing under them. The headers then
  # make the gap look like empty files rather than a redirection bug.
  step "--- sse frames (last 40) ---"
  tail -40 "$SSE_LOG" >&2 2>/dev/null || true
  step "--- serve log tail (last 60) ---"
  tail -60 "$SERVE_LOG" >&2 2>/dev/null || true
  step "--- mock model log ---"
  cat "$MOCK_LOG" >&2 2>/dev/null || true
  step "--- curl diagnostics ---"
  cat "$CURL_LOG" >&2 2>/dev/null || true
}

# send_chat_message <label> <text>
# Send ONE chat message on the already-prepared session and wait for the run
# to reach a terminal status. Shared by the first chat and the later chat so
# the two can never differ in how they wait or in how they read the outcome.
# Sets SSE_LOG (the per-label stream file, which dump_chat_evidence reads) and
# CURL_LOG. Returns non-zero unless the run reached a terminal COMPLETED status.
send_chat_message() {
  local label="$1" text="$2"
  SSE_LOG="$SMOKE_DIR/$label-sse.log"
  CURL_LOG="$SMOKE_DIR/$label-curl.log"
  # curl's stderr goes to its OWN file, not into the SSE stream. The handler
  # ends the response itself once the run reaches a terminal state
  # (streamStoredRunEvents is called with closeOnTerminal true at
  # services/api/src/runs/index.ts), so a healthy run returns well inside
  # --max-time: on run 48532828012 the first-chat window measured 4503ms on
  # x64 and 6038ms on arm64, against a 180000ms ceiling. --max-time is the
  # BACKSTOP for a run that never terminates, not the normal way this
  # returns. Either way curl's "Operation timed out" text must not be mixed
  # into the very log the terminal-status patterns below read, nor land on
  # the job log as if something broke. Splitting them keeps the stream pure
  # for the greps while the diagnostic text stays available for debugging.
  curl -sN --max-time "$CHAT_BUDGET_S" -X POST "$API_ORIGIN/api/sessions/$SESSION_ID/messages" \
    -H "Authorization: Bearer $TOKEN" -H 'content-type: application/json' \
    -d "{\"content\":\"$text\"}" > "$SSE_LOG" 2> "$CURL_LOG" || true
  local _
  for _ in $(seq 1 "$CHAT_ROUNDS"); do
    grep -q "$DONE_RE" "$SSE_LOG" 2>/dev/null && break
    grep -q "$DEAD_RE" "$SSE_LOG" 2>/dev/null && break
    kill -0 "$APP_PID" 2>/dev/null || break
    sleep 2
  done
  if grep -q "$DEAD_RE" "$SSE_LOG" 2>/dev/null; then
    step "$label chat reached a FAILED/CANCELLED/INTERRUPTED terminal status — the ⑤ chain broke mid-run, not a segment hang"
    dump_chat_evidence
    return 1
  fi
  if ! grep -q "$DONE_RE" "$SSE_LOG" 2>/dev/null; then
    step "$label chat never reached a terminal status within the chat budget (${CHAT_BUDGET_S}s) — the run stalled"
    dump_chat_evidence
    return 1
  fi
  step "$label chat drained (budget ${CHAT_BUDGET_S}s)"
}

if ! send_chat_message first 'smoke first chat'; then
  exit 7
fi

# --- the LATER chat (SD-PERF-⑤b) ----------------------------------------------
# The owner asked for a duration case for a later chat next to the first one
# (12-16: 「首对话加个后续对话的时长用例？」). Same session, same mock, sent only
# after the first chat has COMPLETED — never concurrently, or the two runs
# would interleave in api.log and neither window could be cut cleanly.
#
# Its failure does NOT fail the smoke: the first chat is the measurement the
# gate has always judged, and a later-chat fault must not take it down. The
# gate judges the later chat from whatever reached the log; a missing window
# reports "not measured", never a number.
if [ "${SD_SMOKE_NO_LATER_CHAT:-0}" != "1" ]; then
  step "later chat: same session $SESSION_ID (the data dir's 2nd chat)"
  if ! send_chat_message later 'smoke later chat'; then
    step "WARN: the later chat did not complete — ⑤b will report not measured (the first chat above is unaffected)"
  fi
fi
kill "$MOCK_PID" 2>/dev/null || true
MOCK_PID=""

# --- judge -------------------------------------------------------------------
# api.log is written under the data dir the launcher was given. The gate reads
# it on its own; a missing file is the gate's exit 2, which names the chat
# rather than claiming a tool failure.
API_LOG="$DATA_DIR/logs/api.log"
[ -f "$API_LOG" ] || { step "no api log at $API_LOG — the run wrote no segments"; exit 6; }

# ⑤'s model records are NOT in api.log. `[model-sse-summary]` is a console.info
# (jiuwenswarm-model-gateway.ts:476, native-agent/index.ts:184), and `serve`
# starts the API through Supervisor with `stdio: "inherit"`
# (services/launcher/src/supervisor.ts:92), so it lands in SERVE_LOG — with no
# ISO line prefix, which the parser accepts for this one domain because the
# record carries its own startedAt/completedAt. Feeding only api.log would make
# ⑤ permanently unmeasurable on Linux and the gate would fail every run as
# `no-model-record`.
MODEL_LOG_ARGS=()
[ -f "$SERVE_LOG" ] && MODEL_LOG_ARGS=(--model-log "$SERVE_LOG")

step "judging $API_LOG (model log: ${SERVE_LOG}; gate args: ${GATE_ARGS[*]:-none})"
# The gate's own exit code is the verdict and must pass through untouched
# (0/1/3 are its meanings, not this script's). `set -e` would kill the script
# on a non-zero gate BEFORE the capture below, so run it with +e.
# ${arr[@]+...} guard: stock bash 3.2 (macOS, and any self-hosted runner on
# it) treats "${GATE_ARGS[@]}" on an EMPTY array as unbound under `set -u`,
# which would kill the documented no-args path on its very last line, after
# all the work. Same shape as perf-smoke-mac.sh.
set +e
SD_PERF_MACHINE="$MACHINE" node "$SCRIPT_DIR/perf-api-gate.mjs" "$API_LOG" \
  ${MODEL_LOG_ARGS[@]+"${MODEL_LOG_ARGS[@]}"} ${BACKEND_ARGS[@]+"${BACKEND_ARGS[@]}"} ${GATE_ARGS[@]+"${GATE_ARGS[@]}"}
GATE_RC=$?
set -e
step "gate exit $GATE_RC"
exit "$GATE_RC"
