#!/usr/bin/env bash
# Copyright (C) 2026 Huawei Technologies Co., Ltd
# SPDX-License-Identifier: Apache-2.0
#
# Build the pinned Hyperbot checkout into SCIENCE_E2E_HYPERBOT_HOME for CI E2E.
# Expects the Hyperbot source at HYPERBOT_CHECKOUT (default: $GITHUB_WORKSPACE/hyperbot
# or ./hyperbot) and SCIENCE_E2E_HYPERBOT_HOME / SCIENCE_E2E_HYPERBOT_PYTHON set.
set -euo pipefail

repository_root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
checkout="${HYPERBOT_CHECKOUT:-${GITHUB_WORKSPACE:+$GITHUB_WORKSPACE/hyperbot}}"
checkout="${checkout:-$repository_root/hyperbot}"
home="${SCIENCE_E2E_HYPERBOT_HOME:?Set SCIENCE_E2E_HYPERBOT_HOME to the Hyperbot deployment directory}"
python="${SCIENCE_E2E_HYPERBOT_PYTHON:?Set SCIENCE_E2E_HYPERBOT_PYTHON to the Worker interpreter}"

if [[ ! -f "$checkout/package.json" ]]; then
  printf 'BLOCKED: Hyperbot checkout missing at %s\n' "$checkout" >&2
  exit 2
fi

mkdir -p "$home"
rm -f "$home/server" "$home/packages"
ln -s "$checkout/apps/server" "$home/server"
ln -s "$checkout/packages" "$home/packages"

(
  cd "$checkout"
  npx --yes pnpm@11.25.0 install --frozen-lockfile
  npx --yes pnpm@11.25.0 run build
)

venv_dir="$home/.venv"
uv venv --python 3.12 "$venv_dir"
[[ -n "${SCIENCE_AGENT_PYPI_INDEX:-}" ]] && export UV_DEFAULT_INDEX="$SCIENCE_AGENT_PYPI_INDEX"
uv pip install --python "$python" -r "$checkout/packages/agent-core/worker/requirements.txt"
printf 'Hyperbot E2E deployment ready at %s\n' "$home"
