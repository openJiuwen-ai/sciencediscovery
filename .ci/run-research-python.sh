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
  uv run --no-project --python "$research_python" --no-build --with-requirements .ci/research-requirements.txt "$@"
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
    swarm_src="${JIUWENSWARM_SRC:-${JIUWENSWARM_ROOT:-$PWD/.sciencediscovery-data/jiuwenswarm}/src}"
    swarm_python="$swarm_src/.venv/bin/python"
    # setup syncs slim (jiuwenswarm.sh passes --no-default-groups) so the
    # shipped venv carries no pytest or lint tooling. Only install pytest when
    # missing so a pre-warmed shared self-hosted cache venv is never mutated.
    if ! "$swarm_python" -c "import pytest" >/dev/null 2>&1; then
      uv pip install --python "$swarm_python" "pytest>=8.3.5"
    fi
    # Read-only caches (such as .ci/use-local-swarm-cache.sh) intentionally
    # strip .git from JIUWENSWARM_SRC. test_patch_installation.py builds its
    # fixtures via `git archive` at the pinned tag, so provide a run-local git
    # checkout patched with the exact shipped patches while keeping the cached
    # interpreter.
    contract_src="$swarm_src"
    if [[ ! -d "$contract_src/.git" ]]; then
      jw_tag="${JIUWENSWARM_TAG:-workswarm0.2.6}"
      jw_git_url="${JIUWENSWARM_GIT_URL:-https://gitcode.com/openJiuwen/jiuwenswarm.git}"
      contract_src="${CI_RUNTIME_DIR:-$PWD/.test-runs}/swarm-contract-src"
      [[ "$contract_src" == /* ]] || contract_src="$PWD/$contract_src"
      if [[ ! -d "$contract_src/.git" ]]; then
        rm -rf "$contract_src"
        mkdir -p "$(dirname -- "$contract_src")"
        git clone --quiet --depth 1 --branch "$jw_tag" "$jw_git_url" "$contract_src"
      fi
      python3 scripts/swarm-patches.py apply "$contract_src" "$jw_tag"
    fi
    report_dir="${CI_RESULTS_DIR:-$PWD/.test-runs}/swarm-contract"
    mkdir -p "$report_dir"
    JIUWENSWARM_SRC="$contract_src" PYTHONPATH="$PWD/services/adapter/src" "$swarm_python" -m pytest -q --tb=short jiuwen_swarm/tests --junitxml="$report_dir/results.xml"
    "$swarm_python" - "$report_dir/results.xml" <<'PY'
import sys
import xml.etree.ElementTree as ET
cases = ET.parse(sys.argv[1]).findall('.//testcase')
assert cases and not any(c.find('skipped') is not None for c in cases), 'empty/skipped contract suite'
PY
    ;;
  *) echo 'Usage: run-research-python.sh prepare|unit|race|contract' >&2; exit 2;;
esac
