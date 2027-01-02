#!/usr/bin/env bash
# Copyright (C) 2026 Huawei Technologies Co., Ltd
# SPDX-License-Identifier: Apache-2.0
set -euo pipefail
export OPENBLAS_NUM_THREADS=1 OMP_NUM_THREADS=1
# Keep benchmark coverage on the real worker's Python, independent of service venvs.
research_python="${SCIENCE_RESEARCH_PYTHON:-3.14}"
printf 'research test Python: %s\n' "$research_python"
prepare_upstream() {
  if [[ -z "${DRB_UPSTREAM_DIR:-}" ]]; then
    export DRB_UPSTREAM_DIR="${CI_RUNTIME_DIR:-$PWD/.test-runs}/drb-evaluator"
    if [[ ! -d "$DRB_UPSTREAM_DIR/.git" ]]; then
      git clone --no-checkout https://github.com/Ayanami0730/deep_research_bench.git "$DRB_UPSTREAM_DIR"
      git -C "$DRB_UPSTREAM_DIR" checkout --detach 852f4022d1f98fb707222e395405136e8f0e8d52
    fi
  fi
}
research_run() {
  # Large CPython 3.14 wheels can stall longer than uv's default read timeout.
  # Keep the caller's override and uv's bounded transport retries.
  UV_HTTP_TIMEOUT="${UV_HTTP_TIMEOUT:-300}" uv run --no-project --python "$research_python" \
    --no-build --with-requirements .ci/research-requirements.txt "$@"
}
case "${1:-}" in
  prepare|unit|race)
    if [[ -n "${SCIENCE_AGENT_PYPI_INDEX:-}" ]]; then
      export UV_DEFAULT_INDEX="$SCIENCE_AGENT_PYPI_INDEX"
    fi
    prepare_upstream
    if [[ "$1" == prepare ]]; then
      # Fetch what `unit` and `race` would otherwise download inside a test's time budget: the
      # evaluator checkout above, the interpreter and the pinned wheels. The shared runner runs
      # this before the UT slice, so those checks start from a warm cache.
      research_run python -c pass
      exit 0
    fi
    if [[ "$1" == unit ]]; then
      research_run python .ci/research-unittest.py test/benchmarks/biomnibench-da
    fi
    research_run python .ci/research-unittest.py test/benchmarks/deepresearchbench
    ;;
  contract)
    export SCIENCE_AGENT_JIUWENSWARM_OVERRIDES=1
    export JIUWENSWARM_HOME="${JIUWENSWARM_HOME:-${CI_RUNTIME_DIR:-$PWD/.test-runs}/swarm-contract}"
    [[ "$JIUWENSWARM_HOME" == /* ]] || export JIUWENSWARM_HOME="$PWD/$JIUWENSWARM_HOME"
    bash scripts/jiuwenswarm.sh setup
    swarm_python="${JIUWENSWARM_SRC:-${JIUWENSWARM_ROOT:-$PWD/.sciencediscovery-data/jiuwenswarm}/src}/.venv/bin/python"
    # setup syncs slim (jiuwenswarm.sh passes --no-default-groups) so the
    # shipped venv carries no pytest or lint tooling. The contract suite below
    # runs against that same venv, so put the test runner back here. This
    # script is CI-only and never runs on an installed product, so the payload
    # keeps the slim venv while the check gets what it needs.
    uv pip install --python "$swarm_python" "pytest>=8.3.5"
    report_dir="${CI_RESULTS_DIR:-$PWD/.test-runs}/swarm-contract"
    mkdir -p "$report_dir"
    PYTHONPATH="$PWD/services/adapter/src" "$swarm_python" -m pytest -q --tb=short jiuwen_swarm/tests --junitxml="$report_dir/results.xml"
    "$swarm_python" - "$report_dir/results.xml" <<'PY'
import sys
import xml.etree.ElementTree as ET
cases = ET.parse(sys.argv[1]).findall('.//testcase')
assert cases and not any(c.find('skipped') is not None for c in cases), 'empty/skipped contract suite'
PY
    ;;
  *) echo 'Usage: run-research-python.sh prepare|unit|race|contract' >&2; exit 2;;
esac
