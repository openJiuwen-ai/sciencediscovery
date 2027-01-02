#!/usr/bin/env bash
# Copyright (C) 2026 Huawei Technologies Co., Ltd
# SPDX-License-Identifier: Apache-2.0
# Provision the product's full source stack; Playwright serves only the Desktop UI.
set -euo pipefail
cd -- "$(dirname -- "$0")/.."

mocked=0
if [[ "${1:-}" == --mocked ]]; then
  mocked=1
  shift
fi
if [[ $# -eq 0 ]] || { [[ "$mocked" == 0 ]] && [[ "${CI_ALLOW_REAL:-}" != 1 || ! -f "${SCIENCE_TAG_PLAN:-}" ]]; }; then
  echo 'BLOCKED: a real Desktop worker requires opt-in and a frozen shard plan' >&2
  exit 2
fi

results="${CI_RESULTS_DIR:-.ci-results}"
mkdir -p "$results"
root="$(mktemp -d "${RUNNER_TEMP:-/tmp}/sd-desktop-research.XXXXXXXX")"
stack_pid=""
stack_pid_file=""
hyperbot_pid=""
swarm_setup=0
cleanup() {
  local active_stack_pid="$stack_pid"
  if [[ -n "$stack_pid_file" && -f "$stack_pid_file" ]]; then
    active_stack_pid="$(cat "$stack_pid_file" 2>/dev/null || true)"
  fi
  if [[ -n "$active_stack_pid" ]]; then
    kill -TERM -- "-$active_stack_pid" 2>/dev/null || true
    if [[ "$active_stack_pid" == "$stack_pid" ]]; then
      wait "$stack_pid" 2>/dev/null || true
    else
      for _ in $(seq 1 50); do
        kill -0 "-$active_stack_pid" 2>/dev/null || break
        sleep 0.1
      done
      kill -KILL -- "-$active_stack_pid" 2>/dev/null || true
    fi
  fi
  if [[ -n "$stack_pid" && "$active_stack_pid" != "$stack_pid" ]]; then
    kill -TERM -- "-$stack_pid" 2>/dev/null || true
    wait "$stack_pid" 2>/dev/null || true
  fi
  if [[ -n "$hyperbot_pid" ]]; then
    kill -TERM "$hyperbot_pid" 2>/dev/null || true
    wait "$hyperbot_pid" 2>/dev/null || true
  fi
  if [[ "$swarm_setup" == 1 ]]; then
    bash scripts/jiuwenswarm.sh stop >> "$results/stack.log" 2>&1 || true
  fi
  rm -rf -- "$root"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

export SCIENCE_DISCOVERY_DATA_DIR="$root/data"
export SCIENCE_DISCOVERY_IGNORE_DOTENV=1
export JIUWENSWARM_HOME="$root/swarm-home"
export JIUWENSWARM_ROOT="$root/swarm-install"
export JIUWENSWARM_SRC="${JIUWENSWARM_SRC:-$JIUWENSWARM_ROOT/src}"
export JIUWENSWARM_INSTANCE=sd-desktop-research
export SCIENCE_AGENT_JIUWENSWARM_OVERRIDES=1 SCIENCE_AGENT_JIUWENSWARM_SUBAGENTS=task
export SCIENCE_AGENT_HOST=127.0.0.1 SCIENCE_AGENT_PORT=4410 SCIENCE_AGENT_LEGACY_PORT=4510
export SCIENCE_AGENT_RUNNER_HOST=127.0.0.1 SCIENCE_AGENT_RUNNER_PORT=4411
export SCIENCE_AGENT_RUNNER_URL=http://127.0.0.1:4411
export SCIENCE_AGENT_MEMORY_GRAPH_PORT=17774 SCIENCE_AGENT_MEMORY_GRAPH_URL=http://127.0.0.1:17774
export SCIENCE_AGENT_MEMORY_GRAPH_DATA_DIR="$SCIENCE_DISCOVERY_DATA_DIR/memory-graph"
export SCIENCE_AGENT_MEMORY_GRAPH_BACKEND=local SCIENCE_AGENT_MODEL_CATALOG_PATH="$PWD/test/fixtures/model-catalog.json"
export SCIENCE_AGENT_SAMPLE_SESSION=0 SCIENCE_AGENT_NPU_BROKER=0 SCIENTIFIC_ENVS="${E2E_SCIENTIFIC_ENVS:-0}"
export SCIENCE_AGENT_AUTH_TOKEN="$(node -p 'require("node:crypto").randomBytes(24).toString("hex")')"
export SCIENCE_AGENT_RUNNER_TOKEN="$(node -p 'require("node:crypto").randomBytes(24).toString("hex")')"
export E2E_API_TOKEN="$SCIENCE_AGENT_AUTH_TOKEN" E2E_BASE_URL=http://127.0.0.1:4410 E2E_MODEL_ID=
export E2E_API_URL="$E2E_BASE_URL"
if [[ -n "${CI_BIOMNI_CASE_ID:-}" ]]; then
  # The sampler and the session fixture must see the same root as API/Runner.
  export E2E_BIOMNI_FIXTURE_ROOT="$SCIENCE_DISCOVERY_DATA_DIR"
fi

for port in 4410 4411 4510 17774 4176; do
  if [[ -n "$(ss -H -ltn "sport = :$port")" ]]; then
    echo "BLOCKED: port $port is already in use" >&2
    exit 2
  fi
done
stack=(./scripts/start-stack.sh --mode local --no-node-build)
: > "$results/stack.log"
unset E2E_SWARM_TASK E2E_TASK_DELEGATION
case "${CI_E2E_BACKEND:-hyperbot}" in
  jiuwenswarm)
    swarm_setup=1
    bash scripts/jiuwenswarm.sh setup >> "$results/stack.log" 2>&1
    export E2E_SWARM_TASK=1 E2E_TASK_DELEGATION=1
    stack+=(--jiuwenswarm)
    ;;
  hyperbot)
    export HYPERBOT_WORKER_CONTROL_TIMEOUT_SECONDS="${HYPERBOT_WORKER_CONTROL_TIMEOUT_SECONDS:-240}"
    if [[ "$mocked" == 0 ]]; then
      export SCIENCE_E2E_HYPERBOT_WEB_SEARCH=1
    fi
    export DEEPSEEK_API_KEY="${DEEPSEEK_API_KEY:-${E2E_LLM_TOKEN:-}}"
    hyperbot_runtime="$root/hyperbot"
    node .ci/hyperbot-e2e.mjs "$hyperbot_runtime" "$E2E_BASE_URL" > "$results/hyperbot.log" 2>&1 &
    hyperbot_pid=$!
    startup="$hyperbot_runtime/startup.env"
    for ((seconds=0; seconds<155; seconds++)); do
      if [[ -f "$startup" ]] || ! kill -0 "$hyperbot_pid" 2>/dev/null; then break; fi
      sleep 1
    done
    if [[ ! -f "$startup" ]] || ! kill -0 "$hyperbot_pid" 2>/dev/null; then
      echo 'BLOCKED: Hyperbot did not pass startup checks. See hyperbot.log.' >&2
      exit 2
    fi
    while IFS='=' read -r key value; do
      case "$key" in
        SCIENCE_AGENT_EXECUTOR|SCIENCE_AGENT_HYPERBOT_URL|SCIENCE_AGENT_HYPERBOT_TOKEN|SCIENCE_AGENT_HYPERBOT_OWNER_TOKEN|SCIENCE_AGENT_HYPERBOT_GATEWAY_TOKEN|SCIENCE_AGENT_HYPERBOT_MODEL_ROUTE|SCIENCE_AGENT_HYPERBOT_BOT_ID|SCIENCE_AGENT_HYPERBOT_TOOL_CATALOG|SCIENCE_AGENT_HYPERBOT_TOOL_CATALOG_VERSION)
          export "$key=$value" ;;
        *) echo 'BLOCKED: unexpected Hyperbot startup setting.' >&2; exit 2 ;;
      esac
    done < "$startup"
    rm -- "$startup"
    export E2E_TASK_DELEGATION=1
    stack+=(--hyperbot)
    ;;
  legacy)
    stack+=(--no-jiuwenswarm)
    ;;
  *)
    echo 'BLOCKED: unsupported CI_E2E_BACKEND.' >&2
    exit 2
    ;;
esac
printf -v E2E_STARTUP_COMMAND '%q ' "${stack[@]}"
export E2E_STARTUP_COMMAND="${E2E_STARTUP_COMMAND% }"
setsid "${stack[@]}" >> "$results/stack.log" 2>&1 &
stack_pid=$!
stack_pid_file="$results/stack.pid"
printf '%s\n' "$stack_pid" > "$stack_pid_file"
export E2E_STACK_PID_FILE="$stack_pid_file"
export E2E_STACK_LOG="$results/stack.log"
for ((seconds=0; seconds<900; seconds++)); do
  if curl --noproxy 127.0.0.1 --max-time 2 --silent --fail "$E2E_BASE_URL/health" >/dev/null; then
    if [[ "$mocked" == 0 ]]; then
      node .ci/configure-real-e2e.mjs >> "$results/stack.log" 2>&1
    fi
    # The Hyperbot branch above checked the Worker contract and wired that
    # same instance into this healthy stack. Don't infer this from the plan.
    if [[ "${CI_E2E_BACKEND:-}" == hyperbot ]]; then export SCIENCE_TAG_OBSERVED_BACKEND=hyperbot; fi
    "$@"
    exit
  fi
  kill -0 "$stack_pid" 2>/dev/null || break
  sleep 1
done
echo "BLOCKED: Desktop research stack did not become healthy; see $results/stack.log" >&2
exit 2
