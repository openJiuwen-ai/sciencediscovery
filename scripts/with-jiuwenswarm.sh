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

# Run a command with agent turns on a real JiuwenSwarm, behind a real adapter:
#
#   scripts/with-jiuwenswarm.sh pnpm --filter @sciencediscovery/api test
#
# It installs the pinned JiuwenSwarm when missing, starts an instance of its own
# (JIUWENSWARM_INSTANCE, default sd-test) and one adapter,
# exports SCIENCE_AGENT_EXECUTOR=jiuwenswarm and SCIENCE_AGENT_ADAPTER_URL for the
# command, and stops what it started afterwards. The command's exit code is kept.
#
# Linux drives the instance through scripts/jiuwenswarm.sh, which needs python3
# on PATH. Windows (Git Bash) and macOS drive the Node twin instead, the one
# their packaged launchers and installer jobs use, so neither host needs it.
#
# One instance and one adapter serve every process the command starts. JiuwenSwarm
# has one tool server per instance, so two adapters on one instance would take it
# from each other. Concurrency therefore means several wrappers, each with an
# instance of its own: CI_RUNTIME_DIR (or JIUWENSWARM_HOME) must differ between
# them, and CI_SWARM_START_LOCK, when set, serializes their provisioning and
# start-up on the one pinned installation they share.
#
# The shared test runner starts it this way for the tests that declare
# `swarm:required`, and only for them (test/support/tagged/swarm.mjs): the command
# it runs here hands these exports back and holds the instance, and the runner
# gives them to those tests one at a time per instance, across as many instances
# as it started. No CI layer wraps a whole run in it.
set -uo pipefail

repository_root="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)"
[[ $# -gt 0 ]] || { echo "Usage: scripts/with-jiuwenswarm.sh <command> [arguments...]" >&2; exit 2; }

export JIUWENSWARM_INSTANCE="${JIUWENSWARM_INSTANCE:-sd-test}"
export SCIENCE_AGENT_JIUWENSWARM_OVERRIDES=1
state_dir="${CI_RUNTIME_DIR:-$repository_root/.sciencediscovery-data}/with-jiuwenswarm"
mkdir -p "$state_dir"
# Canonicalize: a relative CI_RUNTIME_DIR (CONTRIBUTING.md's own local-repro example passes one)
# would otherwise be re-resolved against services/adapter's cwd by the uv sync below, putting the
# adapter's venv somewhere this script never looks for it again.
state_dir="$(cd -- "$state_dir" && pwd)"
export JIUWENSWARM_HOME="${JIUWENSWARM_HOME:-$state_dir/home}"
[[ "$JIUWENSWARM_HOME" == /* ]] || export JIUWENSWARM_HOME="$repository_root/$JIUWENSWARM_HOME"
log="$state_dir/jiuwenswarm-test.log"
: > "$log"

jw=("$repository_root/scripts/jiuwenswarm.sh")
[[ "$(uname -s)" == Linux* ]] || jw=(node "$repository_root/scripts/jiuwenswarm.mjs")
adapter_pid=""
jiuwenswarm_started=0
swarm_lock_fd=""
release_swarm_lock() {
  if [[ -n "$swarm_lock_fd" ]]; then
    flock -u "$swarm_lock_fd" 2>/dev/null || true
    exec 8>&-
    swarm_lock_fd=""
  fi
}
cleanup() {
  release_swarm_lock
  if [[ -n "$adapter_pid" ]]; then kill "$adapter_pid" 2>/dev/null; wait "$adapter_pid" 2>/dev/null; fi
  if [[ "$jiuwenswarm_started" -eq 1 ]]; then "${jw[@]}" stop 8>&- >> "$log" 2>&1; fi
  return 0
}
trap cleanup EXIT
trap 'exit 130' INT TERM

blocked() {
  printf 'BLOCKED: %s (log: %s)\n' "$1" "$log" >&2
  tail -20 "$log" >&2
  exit 2
}

load_endpoints() {
  local exports
  exports="$("${jw[@]}" env 8>&- 2>>"$log")" || return 1
  unset JIUWENSWARM_GATEWAY_URL JIUWENSWARM_MGMT_URL
  eval "$exports" || return 1
  [[ -n "${JIUWENSWARM_GATEWAY_URL:-}" && -n "${JIUWENSWARM_MGMT_URL:-}" ]]
}

# Several wrappers may run at once, each for an instance of its own: the
# pinned installation is shared and the host is one, so provisioning and
# start-up take turns and each instance finishes binding its auto-allocated
# ports before the next one looks for its own. Every child command closes fd 8
# (`8>&-`) so a daemonized JiuwenSwarm never inherits the lock descriptor.
if [[ -n "${CI_SWARM_START_LOCK:-}" ]] && command -v flock >/dev/null 2>&1; then
  mkdir -p "$(dirname -- "$CI_SWARM_START_LOCK")"
  exec 8>"$CI_SWARM_START_LOCK"
  flock 8
  swarm_lock_fd=8
fi

"${jw[@]}" setup 8>&- >> "$log" 2>&1 || blocked "JiuwenSwarm could not be installed"
if ! "${jw[@]}" status 8>&- >/dev/null 2>&1; then
  jiuwenswarm_started=1
  if ! "${jw[@]}" start 8>&- >> "$log" 2>&1; then
    instance_log="$JIUWENSWARM_HOME/jiuwenswarm-$JIUWENSWARM_INSTANCE.log"
    if [[ -f "$instance_log" ]]; then
      { printf -- '--- tail of %s ---\n' "$instance_log"; tail -18 "$instance_log"; } >> "$log" 2>&1
    fi
    blocked "SWARM_UNAVAILABLE: JiuwenSwarm did not start"
  fi
fi
# Runtime ports are only required once the instance is running.
load_endpoints || blocked "the started instance has no endpoints"
release_swarm_lock

# The adapter's own environment, next to the state directory, so a test run never touches the one a stack uses.
adapter_env="$state_dir/adapter-env"
# A Windows venv keeps its interpreter in Scripts/python.exe, a POSIX one in bin/python.
adapter_python() {
  if [[ -f "$adapter_env/Scripts/python.exe" ]]; then echo "$adapter_env/Scripts/python.exe"
  else echo "$adapter_env/bin/python"; fi
}
if [[ ! -x "$(adapter_python)" ]]; then
  (cd "$repository_root/services/adapter" && UV_PROJECT_ENVIRONMENT="$adapter_env" uv sync --quiet) >> "$log" 2>&1 \
    || blocked "the adapter environment could not be provisioned"
fi
[[ -x "$(adapter_python)" ]] || blocked "the adapter environment has no interpreter"

# Keep the listener bound from OS port allocation through Uvicorn startup.
# A probe-and-release port can be taken by another lane before the adapter binds.
SCIENCE_AGENT_EXECUTOR=jiuwenswarm SCIENCE_AGENT_ADAPTER_TOKEN="" \
JIUWENSWARM_GATEWAY_URL="$JIUWENSWARM_GATEWAY_URL" JIUWENSWARM_MGMT_URL="$JIUWENSWARM_MGMT_URL" \
  "$(adapter_python)" - >> "$log" 2>&1 <<'PYTHON' &
import os
import socket

import uvicorn
from sciencediscovery_adapter.app import create_app
from sciencediscovery_adapter.config import Settings

with socket.socket() as listener, socket.socket() as unused_legacy:
    listener.bind(("127.0.0.1", int(os.environ.get("SCIENCE_AGENT_TEST_ADAPTER_PORT") or "0")))
    # Reserve the deliberately non-listening legacy port for this adapter's lifetime.
    unused_legacy.bind(("127.0.0.1", 0))
    port = listener.getsockname()[1]
    os.environ["SCIENCE_AGENT_PORT"] = str(port)
    os.environ["SCIENCE_AGENT_HOST"] = "127.0.0.1"
    os.environ["SCIENCE_AGENT_LEGACY_PORT"] = str(unused_legacy.getsockname()[1])
    settings = Settings.from_env()
    server = uvicorn.Server(uvicorn.Config(create_app(settings), host=settings.host, port=port))
    print(f"SD_BOUND_ADAPTER_PORT={port}", flush=True)
    server.run(sockets=[listener])
PYTHON
adapter_pid=$!
adapter_port=""
adapter_ready=0
for _ in $(seq 1 60); do
  kill -0 "$adapter_pid" 2>/dev/null || blocked "the adapter exited"
  if [[ -z "$adapter_port" ]]; then
    adapter_port="$(sed -n 's/^SD_BOUND_ADAPTER_PORT=\([0-9][0-9]*\)$/\1/p' "$log" | tail -1)"
  fi
  if [[ -n "$adapter_port" ]] && curl --noproxy 127.0.0.1 --silent --fail "http://127.0.0.1:$adapter_port/agent/info" 2>/dev/null | grep -q '"reachable": *true'; then
    adapter_ready=1
    break
  fi
  sleep 0.5
done
[[ "$adapter_ready" -eq 1 ]] || blocked "the adapter does not reach JiuwenSwarm"

export SCIENCE_AGENT_EXECUTOR=jiuwenswarm
export SCIENCE_AGENT_ADAPTER_URL="http://127.0.0.1:$adapter_port"
unset SCIENCE_AGENT_ADAPTER_TOKEN
# API fixtures exercise ScienceDiscovery's task lifecycle while Swarm executes
# the agent turns. Keep this test choice explicit; production still supports
# both routes. Callers can select the native route with SUBAGENTS=jiuwenswarm.
export SCIENCE_AGENT_JIUWENSWARM_SUBAGENTS="${SCIENCE_AGENT_JIUWENSWARM_SUBAGENTS:-task}"
echo "Agent turns run on JiuwenSwarm (instance $JIUWENSWARM_INSTANCE) through the adapter at $SCIENCE_AGENT_ADAPTER_URL." >&2
"$@"
