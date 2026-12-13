#!/usr/bin/env bash
# Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
#
# Licensed under the Apache License, Version 2.0 (the "License");
# you may not use this file except in compliance with the License.
# You may obtain a copy of the License at
#
# http://www.apache.org/licenses/LICENSE-2.0
#
# Unless required by applicable law or agreed to in writing, software
# distributed under the License is distributed on an "AS IS" BASIS,
# WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
# See the License for the specific language governing permissions and
# limitations under the License.

# Browser/stack orchestration is intentionally separate from pnpm commands:
# it owns service lifecycle, Chromium installation and report collection.
set -uo pipefail

repository_root="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)"
group="${1:-mocked}"
case "$group" in
  mocked) ;;
  real) ;;
  *)
    printf 'Usage: .ci/run-e2e.sh [mocked|real]\n' >&2
    exit 2
    ;;
esac

# A host that cannot start the stack itself still installs everything the run
# needs, so a guest can be handed a prepared workspace and only run the
# browser journeys. Both halves use this one entry point; there is no second
# E2E definition.
prepare_only=0
if [[ "${CI_E2E_PREPARE_ONLY:-}" == "1" ]]; then prepare_only=1; fi
prepared=0
if [[ "${CI_E2E_PREPARED:-}" == "1" ]]; then prepared=1; fi
if [[ "$prepare_only" -eq 1 && "$prepared" -eq 1 ]]; then
  printf 'BLOCKED: CI_E2E_PREPARE_ONLY and CI_E2E_PREPARED are mutually exclusive.\n' >&2
  exit 2
fi

# Every E2E backend uses the same selector, and each owns its process lifecycle.
backend="${CI_E2E_BACKEND:-jiuwenswarm}"
case "$backend" in
  legacy|jiuwenswarm|hyperbot) ;;
  *)
    printf 'BLOCKED: CI_E2E_BACKEND must be legacy, jiuwenswarm or hyperbot, got %s.\n' "$backend" >&2
    exit 2
    ;;
esac

results_suffix="e2e"
if [[ "$group" != "mocked" ]]; then results_suffix="e2e-$group"; fi
if [[ "$backend" != "jiuwenswarm" ]]; then results_suffix="$results_suffix-$backend"; fi
# npm runs Playwright from .e2e while the stack resolves paths from the
# repository root. Export absolute paths before either child changes cwd.
absolute_from_repository() {
  if [[ "$1" == /* ]]; then
    printf '%s\n' "$1"
  else
    printf '%s/%s\n' "$repository_root" "$1"
  fi
}
results_root="$(absolute_from_repository "${CI_RESULTS_DIR:-/ci-results}")/$results_suffix"
# A test run keeps its own data directory, separate from the one an instance a
# person runs for themselves uses (`.sciencediscovery-data`). The container path
# is what CI passes; the repository-local fallback is what a laptop gets, and it
# is gitignored.
runtime_root="$(absolute_from_repository "${CI_RUNTIME_DIR:-.e2e-data}")"
stack_log="$results_root/stack.log"
test_log="$results_root/run.log"
summary="$results_root/summary.txt"
stack_pid=""
stack_isolated_group=0
jiuwenswarm_started=0
fixture_pid=""
hyperbot_pid=""
hyperbot_root=""
fixture="${CI_E2E_FIXTURE:-standard}"
case "$fixture" in standard|research|literature|governed) ;; *) echo 'Unknown E2E fixture' >&2; exit 2;; esac
# Research and literature replace a JiuwenSwarm instance's own tool contracts,
# so they need that setup and its exclusive-instance guard. The governed
# download fixture only swaps the API's MCP transport and artifact fetch, which
# every backend supports, so it must stay off that path.
swarm_offline_fixture=0
case "$fixture" in research|literature) swarm_offline_fixture=1 ;; esac
if [[ "$fixture" != standard && "$group" != mocked ]]; then echo 'Offline fixtures must never reach real E2E' >&2; exit 2; fi
started_at="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
swarm_lock_fd=""

# The Conda sources this launcher may choose, in the order it prefers them.
# A domestic mirror first (the egress is usually in China), then the second
# domestic mirror, then the official channel as the last resort. Keep the official
# channel name for the operator whitelist and expand it only for HTTP probes.
conda_source_candidates() {
  node -e 'const p=require("./config/external-urls.json").package_source_presets;for(const id of ["tsinghua","ustc"])for(const c of p[id].conda_channels)console.log(c);console.log("conda-forge")'
}

# Require both linux-64 and noarch indexes, using a 1 KiB range so a
# probe costs nothing next to the 60 MiB index the real create would fetch.
# A mirror that refuses this egress (403) or is slow loses to the next one,
# which is the point: the choice is made by reachability, not by CI platform.
reachable_conda_channel() {
  local candidate probe_base
  while IFS= read -r candidate; do
    [[ -n "$candidate" ]] || continue
    probe_base="$candidate"
    if [[ "$candidate" == "conda-forge" ]]; then
      probe_base="https://conda.anaconda.org/conda-forge"
    fi
    if curl --silent --fail --location --max-time 20 --range 0-1023 \
        --output /dev/null "${probe_base%/}/linux-64/repodata.json.zst" &&
       curl --silent --fail --location --max-time 20 --range 0-1023 \
        --output /dev/null "${probe_base%/}/noarch/repodata.json.zst"; then
      printf '%s' "$candidate"
      return 0
    fi
  done < <(conda_source_candidates)
  printf 'BLOCKED: no configured Conda source answered; set SCIENCE_AGENT_SCIENTIFIC_CHANNELS explicitly.\n' >&2
  return 2
}

release_swarm_lock() {
  if [[ -n "${swarm_lock_fd:-}" ]]; then
    flock -u "$swarm_lock_fd" 2>/dev/null || true
    exec 8>&- 2>/dev/null || true
    swarm_lock_fd=""
  fi
}

mkdir -p "$results_root" "$runtime_root"
: > "$stack_log"
: > "$test_log"

finish() {
  local status=$?
  local result_status="failed"
  trap - EXIT INT TERM
  release_swarm_lock
  if [[ -n "$fixture_pid" ]]; then kill -TERM "$fixture_pid" 2>/dev/null || true; wait "$fixture_pid" 2>/dev/null || true; fi
  if [[ -n "$stack_pid" ]]; then
    # start-stack runs several children and keeps the API in the foreground.
    # On Linux, terminate its dedicated session as a group so its shell cannot
    # remain blocked waiting for pnpm. macOS has no built-in setsid; there the
    # owned start-stack process handles TERM by stopping and reaping its children.
    if [[ "$stack_isolated_group" -eq 1 ]]; then
      kill -TERM -- "-$stack_pid" 2>/dev/null || true
    else
      kill -TERM "$stack_pid" 2>/dev/null || true
      # On platforms without setsid, start-stack's TERM trap stops its children.
      # It may remain blocked in a foreground wait after that trap, so bound the
      # wait and reap the owned launcher if it does not exit on its own.
      for _ in 1 2 3 4 5; do
        kill -0 "$stack_pid" 2>/dev/null || break
        sleep 1
      done
      if kill -0 "$stack_pid" 2>/dev/null; then kill -KILL "$stack_pid" 2>/dev/null || true; fi
    fi
    wait "$stack_pid" 2>/dev/null || true
  fi
  if [[ -n "$hyperbot_pid" ]]; then
    kill -TERM "$hyperbot_pid" 2>/dev/null || true
    wait "$hyperbot_pid" 2>/dev/null || true
  fi
  if [[ -n "$hyperbot_root" ]]; then rm -rf -- "$hyperbot_root"; fi
  # The JiuwenSwarm instance this layer started goes with its stack; one that was
  # already running (a developer's) is left alone.
  if [[ "$jiuwenswarm_started" -eq 1 ]]; then
    "$repository_root/scripts/jiuwenswarm.sh" stop >> "$stack_log" 2>&1 || true
    # Transport diagnostics already omit URLs, credentials, arguments and
    # response bodies. stack.log only contains the adapter's side; the Swarm
    # log belongs to this run's isolated home and instance too.
    local swarm_log="$JIUWENSWARM_HOME/jiuwenswarm-$JIUWENSWARM_INSTANCE.log"
    if [[ -f "$swarm_log" ]]; then
      grep -E 'platform_mcp_(request_failed|transport_failed|transport_open|transport_close|connect_ready|disconnect_requested|request_cancel)' \
        "$swarm_log" > "$results_root/platform-mcp-transport.log" || true
    fi
  fi
  # Playwright writes both results and HTML directly into this worker's tree;
  # concurrent local shards must never copy another worker's shared report.
  if [[ "$status" -eq 0 ]]; then
    result_status="passed"
    # A preparation run installed dependencies and ran no journey; calling that
    # "passed" would report coverage nothing produced.
    if [[ "$prepare_only" -eq 1 ]]; then result_status="prepared"; fi
  elif [[ "$status" -eq 2 ]]; then
    result_status="blocked"
  fi
  {
    printf 'layer=e2e\n'
    printf 'group=%s\n' "$group"
    printf 'status=%s\n' "$result_status"
    printf 'exit_code=%s\n' "$status"
    printf 'started_at=%s\n' "$started_at"
    printf 'finished_at=%s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)"
  } > "$summary"
  exit "$status"
}
trap finish EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

if [[ "$backend" == "hyperbot" && "$prepare_only" -eq 0 ]]; then
  if [[ -z "${SCIENCE_E2E_HYPERBOT_HOME:-}" ]]; then
    printf 'BLOCKED: set SCIENCE_E2E_HYPERBOT_HOME to a compatible unpacked Hyperbot deployment.\n' | tee -a "$test_log" >&2
    exit 2
  fi
  # Research/literature used to hard-block here for Hyperbot. They now run with
  # E2E_TASK_DELEGATION (+ offline literature API entrypoint). JW-only fixture
  # prep (context-engine rewrite, MCP fault proxy) stays in the jiuwenswarm
  # branch below and is skipped for Hyperbot.
fi

if [[ "$group" == "real" ]]; then
  if [[ "${CI_ALLOW_REAL:-}" != "1" ]]; then
    printf 'BLOCKED: set CI_ALLOW_REAL=1 for explicit live-model opt-in.\n' | tee -a "$test_log" >&2
    exit 2
  fi
  for required_name in E2E_LLM_BASE_URL E2E_LLM_MODEL E2E_LLM_TOKEN; do
    if [[ -z "${!required_name:-}" ]]; then
      printf 'BLOCKED: missing %s.\n' "$required_name" | tee -a "$test_log" >&2
      exit 2
    fi
  done
fi

cd "$repository_root"

# Keeping the pinned browser inside the repository lets a prepared workspace
# carry it to a guest instead of downloading it again over emulated network.
if [[ -n "${CI_E2E_BROWSERS_DIR:-}" ]]; then
  case "${CI_E2E_BROWSERS_DIR}" in
    /*) PLAYWRIGHT_BROWSERS_PATH="$CI_E2E_BROWSERS_DIR" ;;
    *) PLAYWRIGHT_BROWSERS_PATH="$repository_root/$CI_E2E_BROWSERS_DIR" ;;
  esac
  export PLAYWRIGHT_BROWSERS_PATH
  mkdir -p "$PLAYWRIGHT_BROWSERS_PATH"
fi

if [[ "$prepared" -eq 1 ]]; then
  for required in .e2e/node_modules .e2e/package.json; do
    if [[ ! -e "$required" ]]; then
      printf 'BLOCKED: CI_E2E_PREPARED is set but %s is missing; its host did not prepare this workspace.\n' "$required" \
        | tee -a "$test_log" >&2
      exit 2
    fi
  done
  printf 'Using the workspace its host prepared: dependencies and the pinned Chromium are already installed.\n' \
    | tee -a "$test_log"
else
  pnpm install --frozen-lockfile 2>&1 | tee -a "$test_log" || exit $?
  node test/sync-e2e.mjs --write 2>&1 | tee -a "$test_log" || exit $?
  npm install --prefix .e2e 2>&1 | tee -a "$test_log" || exit $?
  .e2e/node_modules/.bin/playwright install chromium 2>&1 | tee -a "$test_log" || exit $?
fi
# The upstream postinstall uses $PWD and therefore creates a container-absolute
# link. Normalize it so the bind-mounted checkout — or an unpacked payload —
# remains usable wherever it landed. Skip the rewrite when already normalized
# so concurrent local stacks do not race on the symlink.
if [[ "$(readlink "$repository_root/test/node_modules" 2>/dev/null || true)" != "../.e2e/node_modules" ]]; then
  ln -sfn ../.e2e/node_modules "$repository_root/test/node_modules"
fi

if [[ "$prepare_only" -eq 1 ]]; then
  printf 'E2E preparation complete; the stack is deliberately not started here.\n' | tee -a "$test_log"
  exit 0
fi

auth_token_path="$runtime_root/auth-token"
node -e "process.stdout.write(require('node:crypto').randomBytes(32).toString('hex'))" > "$auth_token_path"
IFS= read -r auth_token < "$auth_token_path"

export SCIENCE_AGENT_AUTH_TOKEN="$auth_token"
export SCIENCE_DISCOVERY_DATA_DIR="$runtime_root/data"
if [[ "$group" == real ]]; then export E2E_BIOMNI_FIXTURE_ROOT="$SCIENCE_DISCOVERY_DATA_DIR"; fi
# The product's API/Runner/memory-graph default ports belong
# to the instance a person leaves running. A test stack that reuses them competes
# with that instance for the port and puts its own address in front of whoever the
# suite then talks to, so the layer keeps a block of its own. An explicit override
# still wins, which is how two runs share one machine.
# Linux release shards can share the host network across private /tmp mounts.
# Lease the API, runner, memory graph and Desktop preview together.
if [[ "${CI_E2E_LEASE_PORTS:-${SCIENCE_TAG_PLAN:+1}}" == 1 && "$backend" == hyperbot && "$(uname -s)" == Linux ]]; then
  lease_dir="${XDG_CACHE_HOME:-$HOME/.cache}/sciencediscovery/e2e-ports"
  mkdir -p -- "$lease_dir" || exit 2
  read -r ephemeral_low ephemeral_high < /proc/sys/net/ipv4/ip_local_port_range
  leased=0
  start_slot=$((RANDOM % 1024))
  for ((offset=0; offset<1024; offset++)); do
    base=$((18000 + ((start_slot + offset) % 1024) * 4))
    if ((base <= ephemeral_high && base + 3 >= ephemeral_low)); then continue; fi
    exec 8>"$lease_dir/$base.lock" || exit 2
    flock -n 8 || continue
    if python3 - "$base" <<'PYPORT'
import socket, sys
from contextlib import ExitStack
try:
    with ExitStack() as stack:
        for port in range(int(sys.argv[1]), int(sys.argv[1]) + 4):
            listener = stack.enter_context(socket.socket())
            listener.bind(("127.0.0.1", port))
except OSError:
    sys.exit(1)
PYPORT
    then
      SCIENCE_AGENT_PORT=$base
      SCIENCE_AGENT_RUNNER_PORT=$((base + 1))
      SCIENCE_AGENT_MEMORY_GRAPH_PORT=$((base + 2))
      export E2E_DESKTOP_PORT=$((base + 3))
      export E2E_DESKTOP_VITE_CACHE_DIR="$runtime_root/desktop-vite-cache"
      leased=1
      break
    fi
  done
  if (( ! leased )); then echo 'No free Hyperbot E2E port block' >&2; exit 2; fi
fi
export SCIENCE_AGENT_PORT="${SCIENCE_AGENT_PORT:-4410}"
export SCIENCE_AGENT_RUNNER_PORT="${SCIENCE_AGENT_RUNNER_PORT:-4411}"
export SCIENCE_AGENT_MEMORY_GRAPH_PORT="${SCIENCE_AGENT_MEMORY_GRAPH_PORT:-17774}"
# Moving a service is only half of it: the API dials each sidecar by URL, and
# Runner and memory-graph still have defaults in API configuration. Derive
# their URLs from the chosen test ports. Evolve uses private owned control.
export SCIENCE_AGENT_RUNNER_URL="http://127.0.0.1:${SCIENCE_AGENT_RUNNER_PORT}"
# Evolve is started by the source launcher on its owned socket. Do not invent
# an operator URL here: that explicitly opts out of owned service startup.
export SCIENCE_AGENT_MEMORY_GRAPH_URL="http://127.0.0.1:${SCIENCE_AGENT_MEMORY_GRAPH_PORT}"
export SCIENCE_AGENT_MEMORY_GRAPH_DATA_DIR="$SCIENCE_DISCOVERY_DATA_DIR/memory-graph"
if [[ "$group" == mocked ]]; then
  export SCIENCE_AGENT_MEMORY_GRAPH_BACKEND=local
fi
# The default mocked job must not turn J3 into a conda-channel provisioning
# job. A dedicated CI setup job may opt in after its network policy is reviewed.
export SCIENTIFIC_ENVS="${E2E_SCIENTIFIC_ENVS:-0}"
# The model catalog is downloaded when a release is packaged and refreshed on
# demand at run time. Neither belongs in a browser test, so the stack loads a
# small committed excerpt of the published document instead: the journeys can
# then assert exact context windows, prices and thinking capabilities without a
# network call and without depending on what the live catalog says today.
export SCIENCE_AGENT_MODEL_CATALOG_PATH="$repository_root/test/fixtures/model-catalog.json"
# The browser journeys under test/ drive apps/web: their selectors, locale key
# and page structure are that UI's. The API's own default static directory is
# now apps/desktop/dist (the Electron shell's renderer), so pin the stack these
# journeys run against to the web build. Remove this together with apps/web and
# its journeys when the desktop suite takes them over.
export SCIENCE_AGENT_WEB_DIR="apps/web/dist"
export E2E_API_TOKEN="$auth_token"
export E2E_BASE_URL="http://127.0.0.1:${SCIENCE_AGENT_PORT}"
export E2E_API_URL="$E2E_BASE_URL"
export E2E_JOURNEY_REPORTS="$results_root/journey-reports"
# Each test's traces, screenshots and metrics land in the results as that test
# ends, rather than being copied when the run exits: a cancelled job is killed
# within seconds, before any exit trap has finished.
export E2E_OUTPUT_DIR="$results_root/test-results"
export E2E_HTML_REPORT="$results_root/playwright-report"
# This layer started the stack above, on a data directory it owns, and will kill
# it again on the way out, so a journey may empty it to reach a first-run state.
# Nothing else grants that: a suite merely pointed at an address — someone's own
# instance, a colleague's machine — clears nothing and reports the journey as
# blocked instead.
export E2E_ALLOW_STACK_RESET=1

if [[ "$backend" == "jiuwenswarm" ]]; then
  export SCIENCE_AGENT_ADAPTER=1
  export SCIENCE_AGENT_EXECUTOR=jiuwenswarm
  # The journeys run on the tools the product ships: JiuwenSwarm's own (its todo planning, its skill_tool),
  # its host tools replaced by ScienceDiscovery's sandboxed ones. Sub-agents are the one exception: they
  # delegate with ScienceDiscovery's `task`, because a JiuwenSwarm `subagent_spawn` sub-agent has none of the
  # tools, sandbox, deliverables or sub-agent cards the delegation journeys are about (see Known gap 1a in
  # docs/en/reference/jiuwenswarm-migration-status.md).
  export SCIENCE_AGENT_JIUWENSWARM_SUBAGENTS=task
  export E2E_SWARM_TASK=1
  export E2E_TASK_DELEGATION=1
  if [[ "$swarm_offline_fixture" == 1 ]]; then
    # Research mocks script platform tool contracts; standard/real use product defaults.
    export SCIENCE_AGENT_JIUWENSWARM_PLANNING=update_plan
    export SCIENCE_AGENT_JIUWENSWARM_TOOLS=ours
  fi
  # Isolate the registry as well as workspaces: names alone collide across
  # concurrent worktrees. Only the pinned installation may be shared.
  export JIUWENSWARM_HOME="$(absolute_from_repository "${JIUWENSWARM_HOME:-$runtime_root/jiuwenswarm}")"
  export JIUWENSWARM_INSTANCE="${JIUWENSWARM_INSTANCE:-sd-e2e}"
  export SCIENCE_AGENT_JIUWENSWARM_OVERRIDES=1
  # Serialize JiuwenSwarm startup across concurrent local stacks so each
  # instance finishes binding its auto-allocated ports before the next probes.
  # Close fd 8 (`8>&-`) on child commands so daemonized JiuwenSwarm processes
  # never inherit the lock descriptor.
  if [[ -n "${CI_E2E_SWARM_START_LOCK:-}" ]] && command -v flock >/dev/null 2>&1; then
    mkdir -p "$(dirname -- "$CI_E2E_SWARM_START_LOCK")"
    exec 8>"$CI_E2E_SWARM_START_LOCK"
    flock 8
    swarm_lock_fd=8
  fi
  # Install the pinned release when missing and create this layer's instance. A
  # prepared workspace is one whose host installed the Node dependencies and the
  # pinned Chromium — the shared runner does that before it freezes the plan —
  # not JiuwenSwarm or its instance, so this runs either way; with the install
  # already present it only makes sure the instance exists.
  "$repository_root/scripts/jiuwenswarm.sh" setup 8>&- >> "$test_log" 2>&1 || {
    printf 'BLOCKED: JiuwenSwarm could not be installed (scripts/jiuwenswarm.sh setup); see %s.\n' "$test_log" | tee -a "$test_log" >&2
    exit 2
  }
  eval "$("$repository_root/scripts/jiuwenswarm.sh" env 8>&-)" || {
    printf 'BLOCKED: the JiuwenSwarm instance %s is not set up.\n' "$JIUWENSWARM_INSTANCE" | tee -a "$test_log" >&2
    exit 2
  }
  jiuwenswarm_gateway_port="${JIUWENSWARM_GATEWAY_URL##*:}"; jiuwenswarm_gateway_port="${jiuwenswarm_gateway_port%%/*}"
  if [[ "$swarm_offline_fixture" == 1 ]]; then
    if "$repository_root/scripts/jiuwenswarm.sh" status 8>&- >/dev/null 2>&1; then
      echo 'BLOCKED: research fixture refuses to modify a running Swarm instance' >&2; exit 2
    fi
    swarm_python="${JIUWENSWARM_SRC:-${JIUWENSWARM_ROOT:-$repository_root/.sciencediscovery-data/jiuwenswarm}/src}/.venv/bin/python"
    "$swarm_python" .ci/prepare-research-fixture.py 8>&- >> "$test_log" 2>&1 || exit 2
    export E2E_SWARM_EXCLUSIVE=1 E2E_SWARM_COMPACTION=1 E2E_MCP_FAULT_PROXY=1
    export E2E_MCP_PROXY_PORT="$((SCIENCE_AGENT_PORT + 5))"
    export E2E_MCP_PROXY_TARGET="http://127.0.0.1:${SCIENCE_AGENT_PORT}"
    export SCIENCE_AGENT_ADAPTER_PUBLIC_URL="http://127.0.0.1:${E2E_MCP_PROXY_PORT}"
    if ss -ltn "sport = :$E2E_MCP_PROXY_PORT" 2>/dev/null | grep -q LISTEN; then
      printf 'BLOCKED: MCP fault proxy port %s is already in use.\n' "$E2E_MCP_PROXY_PORT" >&2
      exit 2
    fi
    # Keep fixture startup diagnostics separate: start-stack redirects stack_log
    # with `>`, which otherwise erases any early proxy bind failure.
    node test/fixtures/swarm-mcp-fault-proxy.mjs 8>&- > "$results_root/mcp-proxy.log" 2>&1 &
    fixture_pid=$!
    proxy_ready=0
    for _ in $(seq 1 50); do
      if curl --silent --fail --max-time 1 --output /dev/null "http://127.0.0.1:${E2E_MCP_PROXY_PORT}/health"; then
        proxy_ready=1
        break
      fi
      if ! kill -0 "$fixture_pid" 2>/dev/null; then break; fi
      sleep 0.1
    done
    if [[ "$proxy_ready" -ne 1 ]]; then
      printf 'BLOCKED: MCP fault proxy did not listen on port %s; see %s.\n' "$E2E_MCP_PROXY_PORT" "$results_root/mcp-proxy.log" >&2
      exit 2
    fi
    if [[ "$fixture" == literature ]]; then
      export E2E_LITERATURE_FIXTURE=1
      export SCIENCE_AGENT_API_ENTRYPOINT="$repository_root/test/fixtures/literature-api.mjs"
    fi
  fi
  if ! "$repository_root/scripts/jiuwenswarm.sh" status 8>&- >/dev/null 2>&1; then
    jiuwenswarm_started=1
    "$repository_root/scripts/jiuwenswarm.sh" start 8>&- >> "$stack_log" 2>&1 || {
      printf 'BLOCKED: JiuwenSwarm did not start; see %s.\n' "$stack_log" | tee -a "$test_log" >&2
      exit 2
    }
  fi
  # Startup can reallocate occupied ports. Re-read this root's actual endpoints
  # instead of connecting to the sibling that held the originally planned port.
  eval "$("$repository_root/scripts/jiuwenswarm.sh" env 8>&-)" || exit 2
  export JIUWENSWARM_GATEWAY_URL JIUWENSWARM_MGMT_URL
  release_swarm_lock
fi

if [[ "$fixture" == governed ]]; then
  # The governed download journeys only need the API's MCP transport and
  # artifact fetch to stay on this machine, so they run on either backend.
  export E2E_GOVERNED_DOWNLOAD_FIXTURE=1
  export SCIENCE_AGENT_API_ENTRYPOINT="$repository_root/test/fixtures/governed-download-api.mjs"
fi

stack_arguments=(--mode local)
case "$backend" in
  jiuwenswarm) stack_arguments+=(--jiuwenswarm) ;;
  legacy) stack_arguments+=(--no-jiuwenswarm) ;;
  hyperbot) stack_arguments+=(--hyperbot) ;;
esac
# A prepared workspace already carries the installed dependencies and the
# build. Letting the stack redo them inside a guest makes pnpm try to purge a
# modules directory that came from another store, which it refuses to do
# without a TTY, and the stack dies before it can listen.
if [[ "$prepared" -eq 1 ]]; then stack_arguments+=(--no-node-build); fi
# A taken port is not refused anywhere below: the stack loses that bind, the
# journeys reach whoever already owns the address, and the run reports a wall of
# 401s that reads like a broken token. Say it here instead, while the port is
# still the answer.
busy_ports=("$SCIENCE_AGENT_PORT" "$SCIENCE_AGENT_RUNNER_PORT" "$SCIENCE_AGENT_MEMORY_GRAPH_PORT")
if [[ "$backend" == jiuwenswarm ]]; then
  busy_ports+=("${SCIENCE_AGENT_LEGACY_PORT:-$((SCIENCE_AGENT_PORT + 100))}")
fi
for busy_port in "${busy_ports[@]}"; do
  if ss -ltn "sport = :$busy_port" 2>/dev/null | grep -q LISTEN; then
    printf 'BLOCKED: port %s is already in use; another stack owns it. Choose free API (including its legacy port +100), runner and memory-graph ports. Evolve uses a launcher-owned ephemeral port.\n' \
      "$busy_port" | tee -a "$test_log" >&2
    exit 2
  fi
done

if [[ "$backend" == "hyperbot" ]]; then
  # Hyperbot owns task delegation through ScienceDiscovery's `task` tool; do not
  # pretend it is Jiuwen Swarm (E2E_SWARM_TASK stays unset).
  unset E2E_SWARM_TASK
  export E2E_TASK_DELEGATION=1
  # Offline literature fixture only swaps the API entrypoint and works on any
  # backend. Research exclusive/MCP-proxy setup stays Jiuwen-specific above.
  if [[ "$fixture" == literature ]]; then
    export E2E_LITERATURE_FIXTURE=1
    export SCIENCE_AGENT_API_ENTRYPOINT="$repository_root/test/fixtures/literature-api.mjs"
  fi
  if [[ "$group" == "real" && -n "${E2E_LLM_TOKEN:-}" ]]; then
    # Real Hyperbot search prefers env JINA_API_KEY in the SD gateway, then
    # DeepSeek's process key via the 409 relay. Keep DEEPSEEK_API_KEY for that
    # fallback and the DeepResearchBench citation reader; never print it.
    export HYPERBOT_WORKER_CONTROL_TIMEOUT_SECONDS="${HYPERBOT_WORKER_CONTROL_TIMEOUT_SECONDS:-240}"
    export SCIENCE_E2E_HYPERBOT_WEB_SEARCH=1
    export DEEPSEEK_API_KEY="${DEEPSEEK_API_KEY:-$E2E_LLM_TOKEN}"
  fi
  hyperbot_root="$(mktemp -d "$runtime_root/hyperbot.XXXXXX")" || exit 2
  node .ci/hyperbot-e2e.mjs "$hyperbot_root" "$E2E_BASE_URL" > "$results_root/hyperbot.log" 2>&1 &
  hyperbot_pid=$!
  for _ in $(seq 1 155); do
    if [[ -f "$hyperbot_root/startup.env" ]] || ! kill -0 "$hyperbot_pid" 2>/dev/null; then break; fi
    sleep 1
  done
  if [[ ! -f "$hyperbot_root/startup.env" ]] || ! kill -0 "$hyperbot_pid" 2>/dev/null; then
    printf 'BLOCKED: Hyperbot did not pass startup checks. See hyperbot.log.\n' | tee -a "$test_log" >&2
    exit 2
  fi
  while IFS='=' read -r key value; do
    case "$key" in
      SCIENCE_AGENT_EXECUTOR|SCIENCE_AGENT_HYPERBOT_URL|SCIENCE_AGENT_HYPERBOT_TOKEN|SCIENCE_AGENT_HYPERBOT_OWNER_TOKEN|SCIENCE_AGENT_HYPERBOT_GATEWAY_TOKEN|SCIENCE_AGENT_HYPERBOT_MODEL_ROUTE|SCIENCE_AGENT_HYPERBOT_BOT_ID|SCIENCE_AGENT_HYPERBOT_TOOL_CATALOG|SCIENCE_AGENT_HYPERBOT_TOOL_CATALOG_VERSION)
        export "$key=$value" ;;
      *) printf 'BLOCKED: unexpected Hyperbot startup setting.\n' >&2; exit 2 ;;
    esac
  done < "$hyperbot_root/startup.env"
  rm -- "$hyperbot_root/startup.env"
  export SCIENCE_DISCOVERY_IGNORE_DOTENV=1
fi

# Give journey provenance checks the exact invocation used by this launcher.
if [[ "$group" == real ]]; then
  # Runner provisions its Python base before the fixture can save API package
  # settings, so this launcher must pick a Conda channel up front. Which mirror
  # answers follows the runner's egress, not whether this is GitHub Actions: a
  # hosted runner is usually outside China and TUNA answers it with 403, while a
  # self-hosted one often wants a domestic mirror. Probing a 1 KiB range request
  # and taking the first source that answers turns a refusal into the next
  # source instead of a shard that dies before the first model call.
  if [[ "${GITHUB_ACTIONS:-}" == true && -z "${SCIENCE_AGENT_SCIENTIFIC_CHANNELS:-}" ]]; then
    SCIENCE_AGENT_SCIENTIFIC_CHANNELS=$(reachable_conda_channel) || exit 2
    export SCIENCE_AGENT_SCIENTIFIC_CHANNELS
  fi
  # Isolated real-test API only. Other Node children and normal product startup
  # do not enable the observers; no prompt, URL or credential is collected.
  export SD_CI_DIAGNOSTICS_DIR="$results_root/api-diagnostics"
  export NODE_OPTIONS="${NODE_OPTIONS:+$NODE_OPTIONS }--import=\"$repository_root/.ci/api-diagnostics.mjs\""
fi
# Real release shards start several Python services on the same host. Cold
# imports can exceed the interactive launcher's ten-second readiness budget.
if [[ "$group" == real ]]; then
  export SCIENCE_DISCOVERY_HEALTH_TIMEOUT_SECONDS="${SCIENCE_DISCOVERY_HEALTH_TIMEOUT_SECONDS:-120}"
fi
printf -v E2E_STARTUP_COMMAND '%q ' ./scripts/start-stack.sh "${stack_arguments[@]}"
export E2E_STARTUP_COMMAND="${E2E_STARTUP_COMMAND% }"
if command -v setsid >/dev/null 2>&1; then
  stack_isolated_group=1
  setsid ./scripts/start-stack.sh "${stack_arguments[@]}" > "$stack_log" 2>&1 &
else
  # There is no system setsid on macOS. start-stack owns its children and has a
  # TERM cleanup trap, so retain its PID and reap it directly below.
  ./scripts/start-stack.sh "${stack_arguments[@]}" > "$stack_log" 2>&1 &
fi
stack_pid=$!

# Under software emulation the services take far longer to provision their
# Python environments and listen, so the wait is a knob rather than a constant.
health_timeout="${CI_E2E_STACK_TIMEOUT_SECONDS:-180}"
if [[ "$group" == real ]]; then health_timeout="${CI_E2E_STACK_TIMEOUT_SECONDS:-600}"; fi
healthy=0
for _ in $(seq 1 "$health_timeout"); do
  if curl --silent --fail "$E2E_BASE_URL/health" >/dev/null; then
    healthy=1
    break
  fi
  if ! kill -0 "$stack_pid" 2>/dev/null; then break; fi
  sleep 1
done
if [[ "$healthy" -ne 1 ]]; then
  printf 'BLOCKED: isolated E2E stack did not become healthy; inspect stack.log.\n' | tee -a "$test_log" >&2
  exit 2
fi

if [[ "$group" == real ]]; then
  node .ci/configure-real-e2e.mjs >> "$test_log" 2>&1 || exit 2
fi

node test/check-e2e-meta.mjs 2>&1 | tee -a "$test_log"
metadata_status=${PIPESTATUS[0]}
if [[ "$metadata_status" -ne 0 ]]; then exit "$metadata_status"; fi
playwright_args=()
if [[ -n "${CI_E2E_REPEAT_EACH:-}" ]]; then
  if [[ ! "$CI_E2E_REPEAT_EACH" =~ ^[1-9][0-9]*$ ]]; then
    echo 'CI_E2E_REPEAT_EACH must be a positive integer' >&2
    exit 2
  fi
  playwright_args+=(--repeat-each "$CI_E2E_REPEAT_EACH")
fi
if [[ -n "${CI_E2E_SPEC:-}" ]]; then playwright_args+=("$CI_E2E_SPEC"); fi
if [[ -n "${CI_E2E_GREP:-}" ]]; then playwright_args+=(--grep "$CI_E2E_GREP"); fi
if [[ -n "${CI_E2E_GREP_INVERT:-}" ]]; then playwright_args+=(--grep-invert "$CI_E2E_GREP_INVERT"); fi
# Pass Playwright options directly to the binary. Forwarding them through the
# package script with `npm run ... --` inserts a literal `--` on some npm
# versions, so Playwright silently ignores filters and runs the entire suite.
node "$repository_root/test/sync-e2e.mjs" --check 2>&1 | tee -a "$test_log"
sync_status=${PIPESTATUS[0]}
if [[ "$sync_status" -ne 0 ]]; then exit "$sync_status"; fi
if [[ "$group" == real ]]; then export E2E_REAL=1; fi
(cd "$repository_root/.e2e" && ./node_modules/.bin/playwright test --project="$group" ${playwright_args[@]+"${playwright_args[@]}"}) 2>&1 | tee -a "$test_log"
journeys_status=${PIPESTATUS[0]}

# What only the JiuwenSwarm backend does, checked against the same stack: the
# approvals JiuwenSwarm's permission engine asks and the user answers, the host
# tools it must not reach, skills imported into it and switched there, the
# trajectory recorded from its model calls, its language. Each check builds and
# deletes its own project and scripted model. Left out here: todo-plan (the
# journeys plan with update_plan), web-search (the internet), compression and
# history-restart (a small context window, a JiuwenSwarm restart).
live_status=0
case "${CI_E2E_SWARM_CHECKS:-run}" in run|off) ;; *) echo 'Invalid CI_E2E_SWARM_CHECKS' >&2; exit 2;; esac
if [[ "$backend" == "jiuwenswarm" && "$group" == "mocked" && "$fixture" == standard && "${CI_E2E_SWARM_CHECKS:-run}" == run ]]; then
  live_checks="${CI_E2E_JIUWENSWARM_CHECKS:-history history-names run-shell host-tools approvals skills skill-switch trajectory language}"
  # shellcheck disable=SC2086 # the list is words on purpose
  CI_SWARM_CHECK_REPORT="$results_root/jiuwenswarm-checks.json" node test/contract/jw-only/live.mjs $live_checks 2>&1 | tee "$results_root/jiuwenswarm-checks.log" | tee -a "$test_log"
  live_status=${PIPESTATUS[0]}
  printf 'jiuwenswarm_checks=%s\n' "$([[ "$live_status" -eq 0 ]] && echo passed || echo failed)" >> "$results_root/jiuwenswarm-checks.log"
fi
if [[ "$journeys_status" -ne 0 ]]; then exit "$journeys_status"; fi
if [[ -n "$hyperbot_pid" ]] && ! kill -0 "$hyperbot_pid" 2>/dev/null; then
  printf 'FAILED: Hyperbot exited during E2E. See hyperbot.log.\n' | tee -a "$test_log" >&2
  exit 1
fi
exit "$live_status"
