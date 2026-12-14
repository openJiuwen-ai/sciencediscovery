#!/usr/bin/env bash
# Copyright (C) 2026 Huawei Technologies Co., Ltd
# SPDX-License-Identifier: Apache-2.0
#
# Select SCIENCE_AGENT_PYPI_INDEX for CI jobs based on runner locality:
# - Respect an already-set SCIENCE_AGENT_PYPI_INDEX (e.g. from host runner env).
# - On GitHub-hosted runners (CI_SELF_HOSTED != true), use official PyPI directly.
# - On self-hosted runners (CI_SELF_HOSTED == true), probe domestic mirrors first
#   (tsinghua -> ustc -> huawei) and fall back to official PyPI.
set -euo pipefail

repository_root="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)"
urls_file="$repository_root/config/external-urls.json"

trim() {
  local s="$1"
  s="${s#"${s%%[![:space:]]*}"}"
  s="${s%"${s##*[![:space:]]}"}"
  printf '%s' "$s"
}

export_choice() {
  local chosen="$1"
  if [[ -n "${GITHUB_ENV:-}" ]]; then
    printf 'SCIENCE_AGENT_PYPI_INDEX=%s\n' "$chosen" >> "$GITHUB_ENV"
  fi
  printf '%s\n' "$chosen"
}

existing="$(trim "${SCIENCE_AGENT_PYPI_INDEX:-}")"
if [[ -n "$existing" ]]; then
  echo "[select-pypi-index] using preset SCIENCE_AGENT_PYPI_INDEX=$existing" >&2
  export_choice "$existing"
  exit 0
fi

official_index="$(node -e 'const u=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")); process.stdout.write(u.package_indexes.pypi_simple);' "$urls_file")"

if [[ "${CI_SELF_HOSTED:-false}" != "true" ]]; then
  echo "[select-pypi-index] hosted runner -> using official PyPI index $official_index" >&2
  export_choice "$official_index"
  exit 0
fi

timeout_s="${CI_PYPI_PROBE_TIMEOUT_SECONDS:-10}"
probe_path="${CI_PYPI_PROBE_PATH:-uv/}"
probe_path="${probe_path#/}"

candidates=()
while IFS= read -r line; do
  [[ -n "$line" ]] && candidates+=("$line")
done < <(node -e '
const u = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"));
for (const id of ["tsinghua", "ustc", "huawei"]) {
  const url = u.package_source_presets?.[id]?.pip_index;
  if (url) console.log(url);
}
console.log(u.package_indexes.pypi_simple);
' "$urls_file")

for candidate in "${candidates[@]}"; do
  probe_url="${candidate%/}/${probe_path}"
  if curl --silent --fail --location --max-time "$timeout_s" --output /dev/null "$probe_url"; then
    echo "[select-pypi-index] self-hosted runner -> selected reachable PyPI index $candidate" >&2
    export_choice "$candidate"
    exit 0
  fi
  echo "[select-pypi-index] probe failed for $probe_url" >&2
done

echo "[select-pypi-index] warning: all PyPI probes failed on self-hosted runner; falling back to $official_index" >&2
export_choice "$official_index"
