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

# Install and run the JiuwenSwarm instance the adapter drives
# (SCIENCE_AGENT_EXECUTOR=jiuwenswarm). Everything the migration measured against
# JiuwenSwarm 0.2.6 lives here so a fresh host reproduces it:
#
#   scripts/jiuwenswarm.sh setup     clone the pinned tag, install it, create the instance, apply the config
#   scripts/jiuwenswarm.sh start     start the instance and wait for its gateway
#   scripts/jiuwenswarm.sh stop
#   scripts/jiuwenswarm.sh status
#   scripts/jiuwenswarm.sh env       print the exports the adapter needs (eval "$(scripts/jiuwenswarm.sh env)")
#
# JIUWENSWARM_CONTEXT_WINDOW_TOKENS=<n> (optional) sets the window JiuwenSwarm compresses conversations against.
#
# SCIENCE_DISCOVERY_JIUWENSWARM_PORT_TIMEOUT_SECONDS=<n> (optional, default 180)
#   bounds how long `start` waits for BOTH published ports to accept TCP
#   connections, once --status has reported the instance running and published
#   their numbers. Positive whole seconds; anything else is rejected with an
#   error before anything is spawned. This is the same variable the packaged
#   launcher reads, and both sides accept exactly the same values.
#
# JiuwenSwarm is installed into its own directory and virtualenv; it is never
# installed into the ScienceDiscovery environments. Its instance workspace is
# created under $JIUWENSWARM_HOME/.jiuwenswarm-instances/<name>.
# JIUWENSWARM_HOME also relocates the instance registry without changing HOME.
set -euo pipefail

script_dir="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
repository_root="$(cd -- "$script_dir/.." && pwd)"
source "$script_dir/swarm-env.sh"
configure_swarm_environment

# The baseline the migration is measured against (issue 84).
jw_tag="${JIUWENSWARM_TAG:-workswarm0.2.6}"
jw_git_url="${JIUWENSWARM_GIT_URL:-https://gitcode.com/openJiuwen/jiuwenswarm.git}"
jw_root="${JIUWENSWARM_ROOT:-$repository_root/.sciencediscovery-data/jiuwenswarm}"
jw_instance="${JIUWENSWARM_INSTANCE:-sciencediscovery}"
# Independent of jw_root: the Docker image bakes the install under /opt at
# build time (read-only, no git clone at container start) while jw_root still
# points at the bind-mounted data directory, so the instance's own state
# (created below by cmd_setup, same as local mode) lands on the persisted
# volume instead of inside the image.
jw_src="${JIUWENSWARM_SRC:-$jw_root/src}"
# Windows venvs put launchers in Scripts/, POSIX in bin/ — pick whichever
# exists (Git Bash on Windows runs setup natively; Docker/WSL uses bin/).
jw_bin="$jw_src/.venv/bin"
[[ -d "$jw_src/.venv/Scripts" ]] && jw_bin="$jw_src/.venv/Scripts"
# Keep the embedded registry separate even when a standalone instance has the
# same name. Explicit alternate roots must also belong exclusively to SD.
export JIUWENSWARM_HOME="${JIUWENSWARM_HOME:-$HOME/.sciencediscovery/jiuwenswarm}"
# Early bootstrap and later path getters must agree after a child changes cwd.
[[ "$JIUWENSWARM_HOME" == /* ]] || export JIUWENSWARM_HOME="$repository_root/$JIUWENSWARM_HOME"
jw_data_dir="$JIUWENSWARM_HOME/.jiuwenswarm"
jw_log="$JIUWENSWARM_HOME/jiuwenswarm-$jw_instance.log"
apply_compatibility_patches() {
  python3 "$script_dir/swarm-patches.py" apply "$jw_src" "$jw_tag"
}

verify_compatibility_patches() {
  local package_root
  package_root="$(swarm_runtime "$jw_bin/python" -c 'import importlib.util,pathlib; print(pathlib.Path(importlib.util.find_spec("jiuwenswarm").origin).parent.parent)')"
  "$jw_bin/python" "$script_dir/swarm-patches.py" verify "$package_root" "$jw_tag"
}

usage() {
  sed -n '15,24p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'
  cat <<'EOT'

Environment:
  SCIENCE_AGENT_JIUWENSWARM_OVERRIDES=1
                         explicitly enable the SD-owned overrides below;
                         without it inherited JIUWENSWARM_* values are ignored
  JIUWENSWARM_TAG        git tag to install (default workswarm0.2.6)
  JIUWENSWARM_GIT_URL    where to clone it from
  JIUWENSWARM_ROOT       install directory (default .sciencediscovery-data/jiuwenswarm)
  JIUWENSWARM_SRC        where the .venv lives (default <root>/src); set apart
                         from JIUWENSWARM_ROOT when the venv is pre-baked
                         read-only (the Docker image does this) and only the
                         instance's own state should live under the root
  JIUWENSWARM_INSTANCE   instance name (default sciencediscovery)
  JIUWENSWARM_HOME       isolated runtime root for registry, named workspaces and logs
                         (relative paths resolve from the repository root;
                         default $HOME/.sciencediscovery/jiuwenswarm)
  SCIENCE_AGENT_PYPI_INDEX  PyPI mirror for uv, as start-stack.sh uses it
  UV_HTTP_TIMEOUT        seconds uv waits on a download (default 300; the default 30 fails on slow links)
EOT
}

require() {
  command -v "$1" >/dev/null 2>&1 || { echo "$1 is required: $2" >&2; exit 1; }
}

# JIUWENSWARM_HOME locates the registry; the named bootstrap then sets
# JIUWENSWARM_DATA_DIR to that instance's workspace for its child services.
jw() {
  swarm_runtime JIUWENSWARM_DATA_DIR="$jw_data_dir" \
    "$jw_bin/$1" "${@:2}"
}

instance_workspace() { echo "$JIUWENSWARM_HOME/.jiuwenswarm-instances/$jw_instance"; }

# The known SD default predates ownership markers. An explicit alternate root
# may only reuse state previously created by SD, never adopt an existing SDK root.
if [[ "$JIUWENSWARM_HOME" != "$HOME/.sciencediscovery/jiuwenswarm" &&
      ! -f "$JIUWENSWARM_HOME/.sciencediscovery-owned" &&
      ( -e "$JIUWENSWARM_HOME/.jiuwenswarm/instances.yaml" ||
        -d "$JIUWENSWARM_HOME/.jiuwenswarm-instances" ) ]]; then
  echo "Refusing unowned JiuwenSwarm runtime $JIUWENSWARM_HOME; choose a fresh SD-only directory. Existing data was not changed." >&2
  exit 1
fi

port_of() { # agent_server | web | gateway
  jw jiuwenswarm-start --status "$jw_instance" 2>/dev/null \
    | sed -n "s/^  $1: *//p" | head -n1
}

# The three settings the adapter depends on, applied idempotently to the instance config.
apply_config() {
  local config
  config="$(instance_workspace)/config/config.yaml"
  [[ -f "$config" ]] || { echo "$config not found; run setup first." >&2; exit 1; }
  python3 - "$config" "${JIUWENSWARM_CONTEXT_WINDOW_TOKENS:-}" <<'PY'
import re, sys
path = sys.argv[1]
window = sys.argv[2].strip()
text = open(path, encoding="utf-8").read()
# Keep SDK ProgressiveToolRail disabled: ScienceDiscovery's model gateway owns
# run-scoped tool_search and visible-schema promotion while executor registration stays fixed.
# Enabling both creates independent catalogs/promotion states. This intentionally rewrites
# hand-edited instance config on setup/start; it does not disable gateway discovery.
text, count = re.subn(r"^progressive_tool_enabled:.*$", "progressive_tool_enabled: false", text, flags=re.M)
if count == 0:
    text = "progressive_tool_enabled: false\n" + text
# The size JiuwenSwarm compresses a conversation against (at 80% of it). JiuwenSwarm 0.2.6 has no per-model or
# per-run setting that takes effect (a model entry's window is ignored for a non-built-in model), only this
# global one; unset it keeps JiuwenSwarm's own default (200000 tokens).
marker = "  # set by scripts/jiuwenswarm.sh"
text = re.sub(r"^    context_window_tokens:.*" + re.escape(marker) + r"\n", "", text, flags=re.M)
if window:
    if not window.isdigit() or int(window) <= 0:
        sys.exit("JIUWENSWARM_CONTEXT_WINDOW_TOKENS must be a positive integer")
    text, count = re.subn(r"^(  context_engine_config:\n)", r"\1    context_window_tokens: " + window + marker + "\n", text, count=1, flags=re.M)
    if count == 0:
        sys.exit("context_engine_config not found in " + path)
open(path, "w", encoding="utf-8").write(text)
print("config: progressive_tool_enabled: false" + (f", context_window_tokens: {window}" if window else ""))
# JiuwenSwarm registers its free search only at start-up, from these two switches. ScienceDiscovery's web settings
# set them (config.set) and default to on; until the API has applied them once, start with that default.
import os
env_path = os.path.join(os.path.dirname(path), ".env")
env = open(env_path, encoding="utf-8").read() if os.path.exists(env_path) else ""
missing = [name for name in ("FREE_SEARCH_DDG_ENABLED", "FREE_SEARCH_BING_ENABLED")
           if not re.search(r"^" + name + r"=", env, flags=re.M)]
if missing:
    with open(env_path, "a", encoding="utf-8") as handle:
        handle.write(("" if not env or env.endswith("\n") else "\n") + "".join(f'{name}="true"\n' for name in missing))
PY
  local bootstrap_env registry_yaml force_reprobe="${1:-0}"
  bootstrap_env="$(instance_workspace)/.env"
  registry_yaml="$JIUWENSWARM_HOME/.jiuwenswarm/instances.yaml"
  if [[ ( "${CI_SWARM_AUTO_PORTS:-0}" == "1" || -n "${CI_SWARM_AGENT_SERVER_PORT:-}${CI_SWARM_WEB_PORT:-}${CI_SWARM_GATEWAY_PORT:-}${CI_SWARM_FRONTEND_PORT:-}" ) && -f "$bootstrap_env" ]] && { [[ "$force_reprobe" == "1" ]] || ! is_up; }; then
    "$jw_bin/python" - "$bootstrap_env" "$registry_yaml" "$jw_instance" \
      "${CI_SWARM_AUTO_PORTS:-0}" \
      "AGENT_SERVER_PORT=${CI_SWARM_AGENT_SERVER_PORT:-}" \
      "WEB_PORT=${CI_SWARM_WEB_PORT:-}" \
      "GATEWAY_PORT=${CI_SWARM_GATEWAY_PORT:-}" \
      "FRONTEND_PORT=${CI_SWARM_FRONTEND_PORT:-}" <<'PY'
import os, re, socket, sys, yaml
env_path, registry_path, instance_name = sys.argv[1], sys.argv[2], sys.argv[3]
auto = sys.argv[4] == "1"
key_map = {
    "AGENT_SERVER_PORT": "agent_server",
    "WEB_PORT": "web",
    "GATEWAY_PORT": "gateway",
    "FRONTEND_PORT": "frontend",
}
requested = {}
for pair in sys.argv[5:]:
    key, value = pair.split("=", 1)
    if value:
        if not value.isdigit() or int(value) <= 0:
            sys.exit(f"Invalid port for {key}: {value}")
        requested[key] = value
if auto:
    # Probe free ephemeral ports while the caller holds CI_SWARM_START_LOCK,
    # right before starting the instance, to avoid colliding with sibling
    # instances or concurrent jobs on the same host.
    keys = [k for k in key_map if k not in requested]
    held = []
    try:
        for key in keys:
            sock = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
            sock.bind(("127.0.0.1", 0))
            held.append(sock)
            requested[key] = str(sock.getsockname()[1])
    finally:
        for sock in held:
            sock.close()
if not requested:
    sys.exit(0)
# Update instances.yaml first: jiuwenswarm-start regenerates bootstrap .env from it.
if os.path.exists(registry_path):
    registry = yaml.safe_load(open(registry_path, encoding="utf-8").read()) or {}
    entry = (registry.get("instances") or {}).get(instance_name)
    if isinstance(entry, dict):
        ports = entry.setdefault("ports", {})
        for env_key, value in requested.items():
            ports[key_map[env_key]] = int(value)
        open(registry_path, "w", encoding="utf-8").write(yaml.safe_dump(registry))
text = open(env_path, encoding="utf-8").read()
updates = []
for key in key_map:
    value = requested.get(key)
    if not value:
        continue
    text, count = re.subn(rf"^{key}=.*$", f"{key}={value}", text, flags=re.M)
    if count == 0:
        text = (text if not text or text.endswith("\n") else text + "\n") + f"{key}={value}\n"
    updates.append(f"{key}={value}")
open(env_path, "w", encoding="utf-8").write(text)
print("ports: " + ", ".join(updates))
PY
  fi
}

clone_pinned_sdk() {
  (
    # Keep cleanup traps local to provisioning, including when this file is sourced.
    # SIGKILL cannot be trapped; never prune other stages that may still be in use.
    set -euo pipefail
    local clone_stage="" attempt downloaded_tag
    trap '[[ -z "$clone_stage" ]] || rm -rf -- "$clone_stage"' EXIT
    trap 'exit 130' INT
    trap 'exit 143' TERM
    if [[ -e "$jw_src" || -L "$jw_src" ]]; then
      # rmdir accepts only a real empty directory, including hidden-file checks.
      # Never follow symlinks or remove foreign/partial source contents.
      if [[ -L "$jw_src" || ! -d "$jw_src" ]] || ! rmdir -- "$jw_src"; then
        echo "$jw_src is not an empty source directory; refusing to overwrite it." >&2
        exit 1
      fi
    fi
    mkdir -p "$jw_root" "$(dirname "$jw_src")"
    echo "Cloning JiuwenSwarm $jw_tag..." >&2
    for attempt in 1 2 3; do
      clone_stage="$(mktemp -d "$jw_root/.sdk-clone.XXXXXX")"
      if git clone --quiet --depth 1 --branch "$jw_tag" "$jw_git_url" "$clone_stage/src"; then
        downloaded_tag="$(git -C "$clone_stage/src" describe --tags --exact-match 2>/dev/null || true)"
        if [[ "$downloaded_tag" != "$jw_tag" ]]; then
          echo "Downloaded SDK does not match pinned tag $jw_tag; refusing it." >&2
          exit 1
        fi
        mv -- "$clone_stage/src" "$jw_src"
        rmdir -- "$clone_stage"
        clone_stage=""
        exit 0
      fi
      rm -rf -- "$clone_stage"
      clone_stage=""
      echo "SDK clone attempt $attempt/3 failed." >&2
    done
    echo "Could not download pinned SDK $jw_tag after 3 attempts." >&2
    exit 1
  )
}

# uv sync fetches openjiuwen from gitcode; a single transient fetch failure used
# to abort setup. Retry only this bounded provisioning step, logging every
# attempt so the next failure still distinguishes external fetch errors from
# repository errors.
run_uv_step() {
  local label="$1"; shift
  local max_attempts=3 attempt delay=1
  for (( attempt = 1; attempt <= max_attempts; attempt++ )); do
    echo "JiuwenSwarm: $label attempt $attempt/$max_attempts..." >&2
    if "$@"; then
      return 0
    fi
    if (( attempt < max_attempts )); then
      echo "JiuwenSwarm: $label attempt $attempt/$max_attempts failed; retrying in ${delay}s..." >&2
      sleep "$delay"
      delay=$(( delay * 2 ))
    else
      echo "JiuwenSwarm: $label attempt $attempt/$max_attempts failed; giving up (SWARM_UNAVAILABLE)." >&2
    fi
  done
  return 1
}

cmd_setup() {
  if [[ -x "$jw_bin/jiuwenswarm-start" && ! -d "$jw_src/.git" ]]; then
    # Pre-baked, not git-managed (the Docker image installs it this way at
    # build time, from a patched wheel — see Dockerfile). Nothing to clone or
    # sync; only the instance below is this container's own state to create.
    echo "Using the pre-installed JiuwenSwarm at $jw_src." >&2
    verify_compatibility_patches
  else
    require git "install git"
    require uv "https://docs.astral.sh/uv/"
    mkdir -p "$jw_root"
    if [[ ! -d "$jw_src/.git" ]]; then
      # A failed transfer must never become the SDK checkout. Retry only this
      # provisioning operation, in a fresh private directory on each attempt.
      clone_pinned_sdk
    else
      local have
      have="$(git -C "$jw_src" describe --tags --exact-match 2>/dev/null || true)"
      [[ "$have" == "$jw_tag" ]] || {
        echo "$jw_src is at '${have:-an untagged commit}', not $jw_tag. Remove it or set JIUWENSWARM_ROOT." >&2
        exit 1
      }
    fi
    # Apply source compatibility fixes before syncing the editable installation.
    apply_compatibility_patches
    echo "Installing JiuwenSwarm (Python 3.12, its own virtualenv)..." >&2
    (
      cd "$jw_src"
      export UV_HTTP_TIMEOUT="${UV_HTTP_TIMEOUT:-300}"
      [[ -n "${SCIENCE_AGENT_PYPI_INDEX:-}" ]] && export UV_DEFAULT_INDEX="$SCIENCE_AGENT_PYPI_INDEX"
      # SIZEOPT 1A-1: --no-default-groups keeps the dev/lint groups (mypy,
      # ruff, pylint, pytest, ...) out of the shipped venv — they are build-time
      # tooling the runtime never imports (size scan 2026-11-02: ~40 MB).
      if ! run_uv_step "uv sync" uv sync --python 3.12 --no-default-groups
      then
        echo "JiuwenSwarm: uv sync failed after 3 attempts; refusing to continue (SWARM_UNAVAILABLE)." >&2
        exit 1
      fi
      # [W39] assemble-backend's freeze build runs PyInstaller FROM THIS venv
      # ("Build contract: PyInstaller runs from the staged tree's OWN venv
      # python"), but PyInstaller lives in the jw pyproject's `dev` extra —
      # which --no-default-groups just excluded. The r22 fresh tree exposed
      # the gap: assemble failed with "No module named PyInstaller" (the
      # pre-r22 trees only worked because their venvs predated the SIZEOPT
      # split). Install the build tool exactly as the jw uv.lock pins BOTH
      # halves (pyinstaller 6.20.0 + hooks-contrib 2026.4 — the assemble
      # preflight compares the staged venv against that lock; a >= range or
      # an unpinned dependency resolves to a newer release and fails the
      # preflight); the dev group stays out.
      if ! run_uv_step "uv pip install" uv pip install "pyinstaller==6.20.0" "pyinstaller-hooks-contrib==2026.4"; then
        echo "JiuwenSwarm: uv pip install failed after 3 attempts (pinned PyInstaller); refusing to continue (SWARM_UNAVAILABLE)." >&2
        exit 1
      fi
    )
  fi
  mkdir -p "$jw_data_dir"
  printf 'sciencediscovery\n' > "$JIUWENSWARM_HOME/.sciencediscovery-owned"
  if [[ ! -d "$(instance_workspace)" ]]; then
    echo "Creating instance $jw_instance..." >&2
    jw jiuwenswarm-init --name "$jw_instance" >/dev/null
  fi
  apply_config
  echo "Done. Start it with: scripts/jiuwenswarm.sh start" >&2
}

is_up() {
  local details gateway
  details="$(jw jiuwenswarm-start --status "$jw_instance" 2>/dev/null)" || return 1
  # A listening port may belong to a different root with the same instance
  # name. Require this workspace's live PID record before checking readiness.
  [[ "$details" =~ (^|$'\n')Status:[[:blank:]]+running($|$'\n') ]] || return 1
  gateway="$(printf '%s\n' "$details" | sed -n 's/^  gateway: *//p' | head -n1)"
  [[ -n "$gateway" ]] && (exec 3<>"/dev/tcp/127.0.0.1/$gateway") 2>/dev/null
}

# Read --status once and report which of the three states the instance is in,
# so a caller can tell "the ports are not bound YET" from "the instance is no
# longer running". Without that distinction a crash after the fork waits out
# the whole budget and is then reported as a port problem, which is false: the
# real cause is only in $jw_log.
#
#   0  running, and both port numbers are published
#   1  not ready yet, or unreadable — keep waiting
#   2  --status answered and the instance is NOT running — stop waiting
#
# The ports are echoed on stdout as "<gateway> <web>" for state 0.
#
# The port numbers are read ONCE here rather than on every poll: --status
# spawns the Python CLI through swarm_runtime, which costs 0.1-0.4s per call on
# a warm machine and far more on the cold machine this wait exists for. The
# ports are chosen when the instance starts and do not move afterwards, so the
# wait after this read probes TCP only — which is what the packaged launcher
# does, and what makes its 180s a real wall-clock bound.
#
# Deliberately NOT what is_up asks: is_up answers "is this instance already
# running" and must stay cheap and narrow, because cmd_start uses it to decide
# whether to spawn a second copy. This one answers "may a caller start talking
# to it", which is a different question — the pid file is written when
# JiuwenSwarm forks its children, BEFORE it waits for its own services, so
# `--status` reports running while the web channel is still unbound.
#
# The web port is the one that matters: every management call the adapter makes
# (`models.list`, and the whole `rpc()` surface behind it) goes to
# JIUWENSWARM_MGMT_URL, and the adapter opens that connection once with no
# retry. Returning before the web channel binds turns a slow-but-working start
# into the first message failing with a 502 — the packaged launcher's
# `waitForGateway` probes both ports for exactly this reason.
#
# An unreadable --status (the command failed, or printed nothing) is state 1,
# not state 2: a status call that fails is not evidence that the instance died,
# and treating it as death would turn a transient failure into a false
# "exited before its ports came up".
status_state() {
  local details gateway web
  details="$(jw jiuwenswarm-start --status "$jw_instance" 2>/dev/null)" || return 1
  [[ -n "$details" ]] || return 1
  [[ "$details" =~ (^|$'\n')Status:[[:blank:]]+running($|$'\n') ]] || return 2
  gateway="$(printf '%s\n' "$details" | sed -n 's/^  gateway: *//p' | head -n1)"
  web="$(printf '%s\n' "$details" | sed -n 's/^  web: *//p' | head -n1)"
  [[ -n "$gateway" && -n "$web" ]] || return 1
  printf '%s %s\n' "$gateway" "$web"
}

# Can a TCP connection be opened to a loopback port? Readiness only, never
# traffic. Mirrors the launcher's portAccepts: the kernel answers a refused
# loopback connection immediately, so this does not sit on a timeout.
tcp_accepts() {
  (exec 3<>"/dev/tcp/127.0.0.1/$1") 2>/dev/null
}

# The port-wait budget in seconds. Parsed by the SAME rules as the packaged
# launcher's resolvePortReadyTimeoutMs, so one environment value cannot be
# accepted on one path and rejected on the other:
#
#   - trimmed first, so `X= 180` in a .env or a CI variable means 180 on both
#     paths instead of a hard failure on one of them;
#   - blank (unset, empty, or only whitespace) falls back to the default, which
#     is what the launcher's `?.trim() || default` does;
#   - the accepted grammar is a run of decimal digits and nothing else;
#   - positive, and small enough that seconds x 1000 is still a safe integer;
#   - the rejection message is the launcher's, verbatim.
#
# The grammar is decimal digits on BOTH paths, deliberately narrower than the
# Number() parse the launcher used until this commit. Emulating Number() in
# shell would mean re-implementing its exponent, hex and float handling — a new
# place for the two paths to disagree, which is the defect this function exists
# to remove. Narrowing both sides also makes the behaviour match the message:
# "1e9" and "0x10" are not written as positive whole seconds, and a 31-year
# budget read out of an exponent is not a configuration anyone meant. Nothing
# that worked before is lost: every value a caller would reasonably write is
# plain digits.
#
# Echoes the seconds on stdout; returns 1 with the message on stderr otherwise.
port_budget_seconds() {
  local raw="${SCIENCE_DISCOVERY_JIUWENSWARM_PORT_TIMEOUT_SECONDS:-}"
  local message="SCIENCE_DISCOVERY_JIUWENSWARM_PORT_TIMEOUT_SECONDS must be positive whole seconds"
  local digits
  if [[ "$raw" =~ ^[[:space:]]*([0-9]+)[[:space:]]*$ ]]; then
    digits="${BASH_REMATCH[1]}"
  elif [[ -z "${raw//[[:space:]]/}" ]]; then
    echo 180
    return 0
  else
    echo "$message" >&2
    return 1
  fi
  # Drop leading zeros so "0180" reads as 180 (Number() reads it that way) and
  # so a long run of them cannot overflow the compare below.
  digits="${digits#"${digits%%[!0]*}"}"
  # All zeros is zero, which is not positive.
  if [[ -z "$digits" ]]; then echo "$message" >&2; return 1; fi
  # 9007199254740991 ms is the largest safe integer, so 9007199254740 is the
  # largest whole-second budget whose millisecond form still fits. Anything
  # longer than 13 digits is above that without needing the compare.
  if (( ${#digits} > 13 )); then echo "$message" >&2; return 1; fi
  if (( 10#$digits > 9007199254740 )); then echo "$message" >&2; return 1; fi
  echo "$(( 10#$digits ))"
}

# A JiuwenSwarm service that loses the probe-close race logs this bind error
# when it starts. apply_config releases its auto-port probe sockets before the
# app binds them, so another process on a shared host can claim a port in
# between. Retry only these bind collisions, with freshly probed ports; other
# startup failures fail immediately with the instance log.
log_has_bind_conflict() {
  local log="${1:-$jw_log}"
  [[ -f "$log" ]] && grep -Eqi 'address already in use|\[errno 98\]|eaddrinuse|error while attempting to bind' "$log" 2>/dev/null
}

# Check that every published port is listened on by a process belonging to this
# start: a descendant of the launcher pid, or a process in its own session and
# process group. Returns 0 when both ports are owned, 2 when a listener belongs
# to a foreign process (a probe-close collision), and 1 when the host exposes
# no listener-ownership introspection.
listener_ownership() {
  local root_pid="$1" gateway="$2" web="$3"
  python3 - "$root_pid" "$gateway" "$web" <<'PY'
import os
import subprocess
import sys

root = int(sys.argv[1])
ports = {int(sys.argv[2]), int(sys.argv[3])}

def proc_tree():
    try:
        entries = os.listdir("/proc")
    except OSError:
        return None
    info = {}
    for name in entries:
        if not name.isdigit():
            continue
        try:
            text = open(f"/proc/{name}/stat", encoding="utf-8").read()
        except OSError:
            continue
        end = text.rfind(")")
        if end < 0:
            continue
        fields = text[end + 2:].split()
        if len(fields) < 4 or fields[0] == "Z":
            continue
        info[int(name)] = (int(fields[1]), int(fields[2]), int(fields[3]))
    return info

def owned_processes(info):
    tree = {
        pid for pid, (ppid, pgrp, sid) in info.items()
        if pid == root or pgrp == root or (root in info and info[root][2] == root and sid == root)
    }
    changed = True
    while changed:
        changed = False
        for pid, (ppid, pgrp, sid) in info.items():
            if pid not in tree and ppid in tree:
                tree.add(pid)
                changed = True
    return tree

info = proc_tree()
if info is not None:
    tree = owned_processes(info)
    by_port = {port: set() for port in ports}
    for table in ("/proc/net/tcp", "/proc/net/tcp6"):
        try:
            lines = open(table, encoding="utf-8").read().splitlines()[1:]
        except OSError:
            continue
        for line in lines:
            parts = line.split()
            if len(parts) < 10 or parts[3] != "0A":
                continue
            try:
                port = int(parts[1].rsplit(":", 1)[1], 16)
            except (IndexError, ValueError):
                continue
            if port in by_port:
                by_port[port].add(parts[9])
    owned_inodes = set()
    for pid in tree:
        fd_dir = f"/proc/{pid}/fd"
        try:
            names = os.listdir(fd_dir)
        except OSError:
            continue
        for name in names:
            try:
                target = os.readlink(f"{fd_dir}/{name}")
            except OSError:
                continue
            if target.startswith("socket:[") and target.endswith("]"):
                owned_inodes.add(target[8:-1])
    found_all = True
    for port, inodes in by_port.items():
        if not inodes:
            found_all = False
            continue
        if not (inodes & owned_inodes):
            sys.exit(2)
    sys.exit(0 if found_all else 1)

# macOS/BSD: ps for the instance tree/group, lsof for TCP listeners.
try:
    ps_out = subprocess.check_output(
        ["ps", "-e", "-o", "pid=,ppid=,pgid=,stat="], text=True, stderr=subprocess.DEVNULL
    )
except Exception:
    sys.exit(1)
info = {}
for line in ps_out.splitlines():
    parts = line.split()
    if len(parts) < 4 or not all(p.isdigit() for p in parts[:3]) or parts[3].startswith("Z"):
        continue
    info[int(parts[0])] = (int(parts[1]), int(parts[2]))
tree = {root}
changed = True
while changed:
    changed = False
    for pid, (ppid, pgid) in info.items():
        if pid not in tree and (ppid in tree or pgid == root):
            tree.add(pid)
            changed = True
try:
    for port in ports:
        out = subprocess.check_output(
            ["lsof", "-nP", f"-iTCP:{port}", "-sTCP:LISTEN", "-t"],
            text=True, stderr=subprocess.DEVNULL,
        )
        listeners = {int(x) for x in out.split() if x.isdigit()}
        if not listeners:
            sys.exit(1)
        if not (listeners & tree):
            sys.exit(2)
except (FileNotFoundError, subprocess.CalledProcessError):
    sys.exit(1)
sys.exit(0)
PY
}

# The launcher is started as its own session/process-group leader, so every
# child it spawns shares pgid == root_pid, even after being reparented. List
# the live (non-zombie) processes in that group or descending from it.
instance_pids() {
  local root_pid="$1"
  ps -e -o pid=,ppid=,pgid=,stat= 2>/dev/null | awk -v root="$root_pid" '
    $4 !~ /^Z/ {
      pid=$1; ppid=$2; pgid=$3;
      parent[pid]=ppid; order[++n]=pid;
      if (pid == root || pgid == root) tree[pid]=1;
    }
    END {
      changed=1;
      while (changed) {
        changed=0;
        for (i=1; i<=n; i++) {
          pid=order[i];
          if (!(pid in tree) && (parent[pid] in tree)) { tree[pid]=1; changed=1; }
        }
      }
      for (pid in tree) print pid;
    }'
}

# Stop a failed instance and wait until its live process group/tree is gone.
terminate_instance() {
  local root_pid="$1" pids pid deadline
  [[ -n "$root_pid" ]] || return 0
  kill -TERM -- "-$root_pid" 2>/dev/null || true
  pids="$(instance_pids "$root_pid")"
  for pid in $pids; do kill -TERM "$pid" 2>/dev/null || true; done
  deadline=$(( SECONDS + 5 ))
  while :; do
    pids="$(instance_pids "$root_pid")"
    [[ -z "$pids" ]] && return 0
    (( SECONDS >= deadline )) && break
    sleep 0.1
  done
  kill -KILL -- "-$root_pid" 2>/dev/null || true
  pids="$(instance_pids "$root_pid")"
  for pid in $pids; do kill -KILL "$pid" 2>/dev/null || true; done
  sleep 0.1
  [[ -z "$(instance_pids "$root_pid")" ]]
}

# The packaged launcher also requires the web channel to answer HTTP before it
# is reported up. Any HTTP response (including 404) proves the listener is the
# web server rather than a bare TCP socket that merely accepted the connection.
web_http_accepts() {
  local port="$1"
  command -v curl >/dev/null 2>&1 || return 0
  curl --noproxy 127.0.0.1 --silent --max-time 2 --output /dev/null "http://127.0.0.1:$port/" 2>/dev/null
}

cmd_start() {
  [[ -x "$jw_bin/jiuwenswarm-start" ]] || { echo "Not installed; run: scripts/jiuwenswarm.sh setup" >&2; exit 1; }
  # Validated BEFORE anything is spawned: a typo in the override must fail
  # without leaving a detached instance behind, and must fail the same way
  # whether or not the instance ever reports running.
  local ready_budget_s
  ready_budget_s="$(port_budget_seconds)" || exit 1
  if is_up; then echo "JiuwenSwarm instance $jw_instance is already up." >&2; return; fi
  # Detach completely (stdin, stdout, stderr): a background job that keeps the caller's stdout open
  # makes `scripts/jiuwenswarm.sh start | tee ...`, or any script capturing its output, wait forever.
  # Setup normally creates this root; mkdir keeps a fresh explicit root startable before setup
  # finishes writing the instance workspace (failures remain loud if the binary is missing).
  mkdir -p "$JIUWENSWARM_HOME"
  cd "$JIUWENSWARM_HOME"
  # Web search is configured from ScienceDiscovery's web settings, which the API applies with config.set.
  # Put our guarded sitecustomize hook in every JiuwenSwarm Python process. It applies JiuwenSwarm's
  # own MCP call-timeout patch before startup prewarming can create a client with the 30-second fallback.
  local bootstrap_path="$repository_root/services/adapter/src/sciencediscovery_adapter"
  # Give each launch its own session/process group so a failed instance and all
  # of its children can be terminated together before a fresh-port retry.
  local launcher_prefix=()
  if command -v setsid >/dev/null 2>&1; then
    launcher_prefix=(setsid)
  elif command -v python3 >/dev/null 2>&1; then
    launcher_prefix=(python3 -c 'import os,sys; os.getpgrp()==os.getpid() or os.setsid(); os.execvp(sys.argv[1], sys.argv[1:])')
  fi
  # The auto-port probe cannot hold its sockets across spawn, so a transient
  # foreign listener can win a probed port before the instance binds it. Retry
  # only that bind collision, with fresh ports, bounded to three attempts.
  local max_attempts=3 attempt=0 force_ports=0
  local ports gateway web state ready_attempt deadline next_recheck instance_pid bind_conflict unknown_since owner_state
  while (( attempt < max_attempts )); do
    attempt=$(( attempt + 1 ))
    apply_config "$force_ports" >/dev/null
    verify_compatibility_patches
    bind_conflict=0
    unknown_since=""
    swarm_runtime_exec SCIENCE_AGENT_JIUWENSWARM_BOOTSTRAP=1 \
      PYTHONPATH="$bootstrap_path" JIUWENSWARM_DATA_DIR="$jw_data_dir" \
      "${launcher_prefix[@]}" nohup "$jw_bin/jiuwenswarm-start" --name "$jw_instance" app \
      >"$jw_log" 2>&1 </dev/null &
    instance_pid=$!
    disown
    # Phase 1 — until --status publishes both port numbers (90 x 2s = 180s).
    #
    # A not-running answer right after spawn is NOT treated as death by itself:
    # the pid file does not exist yet, so "stopped" is the normal first answer.
    # A bind error in the log or a launcher process that already exited is
    # different evidence: the start failed, so stop waiting at once.
    for ready_attempt in $(seq 1 90); do
      if log_has_bind_conflict; then bind_conflict=1; break; fi
      if ! kill -0 "$instance_pid" 2>/dev/null; then
        if log_has_bind_conflict; then bind_conflict=1; break; fi
        echo "JiuwenSwarm exited before its ports came up; see $jw_log" >&2
        exit 1
      fi
      if ports="$(status_state)"; then state=0; else state=$?; fi
      if (( state == 0 )); then
        read -r gateway web <<<"$ports" || { echo "could not read JiuwenSwarm's ports; see $jw_log" >&2; exit 1; }
        # Phase 2 — until BOTH ports accept. This used to sleep a fixed 6s and
        # return, which raced the web channel's bind; that race is the
        # first-message 502 this fixes on the shell path too.
        #
        # The bound is wall-clock, not a round count. Probing --status on every
        # tick would make the enforced bound 720 x (status cost + 0.25s) — 250s
        # to 450s at a 0.1-0.4s spawn, minutes on the cold machine this wait
        # exists for — while the message below claims ready_budget_s. The ports
        # do not move once published, so they are read once above and only TCP
        # is probed here, which is what the packaged launcher does.
        #
        # The budget is not shorter than the status budget above it for the same
        # reason the launcher's is not: the window between the fork and the web
        # channel's bind is not bounded by anything shorter on a cold machine,
        # and a smaller bound would turn a slow-but-working start into a hard
        # failure.
        #
        # SECONDS is bash's own clock, so the deadline costs no fork per tick.
        deadline=$(( SECONDS + ready_budget_s ))
        # --status is re-read every 5s, not every tick: that is what tells a
        # crash after the fork apart from a slow bind, and it keeps the python
        # spawn off the hot path. A crash is the case this phase would otherwise
        # misreport — it would wait out the whole budget and then blame the
        # ports, when the real cause is only in $jw_log.
        next_recheck=$(( SECONDS + 5 ))
        while :; do
          if log_has_bind_conflict; then bind_conflict=1; break; fi
          if ! kill -0 "$instance_pid" 2>/dev/null; then
            if log_has_bind_conflict; then bind_conflict=1; break; fi
            echo "JiuwenSwarm exited before its ports came up; see $jw_log" >&2
            exit 1
          fi
          if tcp_accepts "$gateway" && tcp_accepts "$web"; then
            # TCP accept alone is not enough: a foreign listener on a probed
            # port answers without being our instance. Verify the listeners
            # belong to this instance's process tree/group, and that the web
            # channel actually answers HTTP, before declaring the instance up.
            owner_state=0
            listener_ownership "$instance_pid" "$gateway" "$web" || owner_state=$?
            if (( owner_state == 2 )); then
              # A foreign listener answers a probed port; the instance cannot
              # own it, so retry immediately without waiting for its error log.
              bind_conflict=1
              break
            fi
            if (( owner_state == 0 )) && web_http_accepts "$web"; then
              unknown_since=""
              if log_has_bind_conflict; then bind_conflict=1; break; fi
              if ! kill -0 "$instance_pid" 2>/dev/null; then
                echo "JiuwenSwarm exited before its ports came up; see $jw_log" >&2
                exit 1
              fi
              if ports="$(status_state)"; then state=0; else state=$?; fi
              if (( state == 2 )); then
                if log_has_bind_conflict; then bind_conflict=1; break; fi
                echo "JiuwenSwarm exited before its ports came up; see $jw_log" >&2
                exit 1
              fi
              echo "JiuwenSwarm instance $jw_instance is up (gateway $gateway, web $web)." >&2
              return
            fi
            # Ownership could not be inspected (owner_state 1): fail safe by
            # requiring a continuous healthy window with log/process checks
            # instead of trusting a single TCP probe.
            if (( owner_state == 1 )); then
              [[ -n "$unknown_since" ]] || unknown_since=$SECONDS
              if (( SECONDS - unknown_since >= 5 )) && web_http_accepts "$web"; then
                if log_has_bind_conflict; then bind_conflict=1; break; fi
                if ! kill -0 "$instance_pid" 2>/dev/null; then
                  echo "JiuwenSwarm exited before its ports came up; see $jw_log" >&2
                  exit 1
                fi
                if ports="$(status_state)"; then state=0; else state=$?; fi
                if (( state == 2 )); then
                  if log_has_bind_conflict; then bind_conflict=1; break; fi
                  echo "JiuwenSwarm exited before its ports came up; see $jw_log" >&2
                  exit 1
                fi
                echo "JiuwenSwarm instance $jw_instance is up (gateway $gateway, web $web)." >&2
                return
              fi
            else
              unknown_since=""
            fi
          else
            unknown_since=""
          fi
          if (( SECONDS >= deadline )); then
            echo "JiuwenSwarm reported running but did not accept connections on both ports within ${ready_budget_s}s (gateway $gateway, web $web); see $jw_log" >&2
            exit 1
          fi
          if (( SECONDS >= next_recheck )); then
            next_recheck=$(( SECONDS + 5 ))
            if log_has_bind_conflict; then bind_conflict=1; break; fi
            if ! kill -0 "$instance_pid" 2>/dev/null; then
              if log_has_bind_conflict; then bind_conflict=1; break; fi
              echo "JiuwenSwarm exited before its ports came up; see $jw_log" >&2
              exit 1
            fi
            if ports="$(status_state)"; then state=0; else state=$?; fi
            if (( state == 2 )); then
              if log_has_bind_conflict; then bind_conflict=1; break; fi
              echo "JiuwenSwarm exited before its ports came up; see $jw_log" >&2
              exit 1
            fi
            # State 1 (unreadable) keeps waiting: a failed status call is not
            # evidence of death. State 0 may republish the same ports.
            if (( state == 0 )); then read -r gateway web <<<"$ports" || true; fi
          fi
          # 250ms, matching the launcher's PORT_READY_INTERVAL_MS: the web channel
          # usually binds within a second or two of the gateway, so a 2s poll would
          # add most of that interval to every start.
          sleep 0.25
        done
        if (( bind_conflict )); then break; fi
      fi
      if log_has_bind_conflict; then bind_conflict=1; break; fi
      sleep 2
    done
    if (( bind_conflict )); then
      # Ask JiuwenSwarm to stop its own children, then make sure the real
      # launcher process group/tree is gone before probing fresh ports.
      jw jiuwenswarm-start --stop "$jw_instance" >/dev/null 2>&1 || true
      if ! terminate_instance "$instance_pid"; then
        echo "SWARM_UNAVAILABLE: failed to stop JiuwenSwarm instance $jw_instance before retrying; see $jw_log" >&2
        exit 1
      fi
      if (( attempt < max_attempts )); then
        echo "JiuwenSwarm start attempt $attempt/$max_attempts hit a port bind conflict; retrying with freshly probed ports..." >&2
        force_ports=1
        continue
      fi
      echo "SWARM_UNAVAILABLE: JiuwenSwarm instance $jw_instance failed to start after $max_attempts attempts because a probed port was already in use (EADDRINUSE); see $jw_log" >&2
      exit 1
    fi
    echo "JiuwenSwarm did not come up within 180s; see $jw_log" >&2
    exit 1
  done
}

cmd_stop() {
  [[ -x "$jw_bin/jiuwenswarm-start" ]] || return 0
  jw jiuwenswarm-start --stop "$jw_instance" || true
}

cmd_status() {
  [[ -x "$jw_bin/jiuwenswarm-start" ]] || { echo "not installed"; return 1; }
  jw jiuwenswarm-start --status "$jw_instance"
  is_up && echo "gateway: reachable" || { echo "gateway: not reachable"; return 1; }
}

cmd_env() {
  [[ -x "$jw_bin/jiuwenswarm-start" ]] || { echo "Not installed; run: scripts/jiuwenswarm.sh setup" >&2; exit 1; }
  local gateway web
  gateway="$(port_of gateway)"
  web="$(port_of web)"
  [[ -n "$gateway" && -n "$web" ]] || { echo "Could not read the instance ports." >&2; exit 1; }
  # Chats use the gateway's /tui route; management calls (mcp.*, models.*) the web channel's /ws.
  echo "export JIUWENSWARM_GATEWAY_URL=ws://127.0.0.1:$gateway/tui"
  echo "export JIUWENSWARM_MGMT_URL=ws://127.0.0.1:$web/ws"
  # The adapter reports verified source/patch evidence without importing upstream code.
  printf 'export JIUWENSWARM_SRC=%q\n' "$jw_src"
}

case "${1:-}" in
  setup) cmd_setup ;;
  start) cmd_start ;;
  stop) cmd_stop ;;
  status) cmd_status ;;
  env) cmd_env ;;
  -h|--help|help|"") usage ;;
  *) usage >&2; exit 2 ;;
esac
