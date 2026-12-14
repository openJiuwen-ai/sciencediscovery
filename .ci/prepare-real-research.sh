#!/usr/bin/env bash
# Copyright (C) 2026 Huawei Technologies Co., Ltd
# SPDX-License-Identifier: Apache-2.0
set -euo pipefail
required=(E2E_LLM_BASE_URL E2E_LLM_MODEL E2E_LLM_TOKEN E2E_JUDGE_BASE_URL E2E_JUDGE_MODEL E2E_JUDGE_TOKEN HF_TOKEN)
# Hyperbot Real E2E (including Biomni shards) searches via env JINA_API_KEY.
# JiuwenSwarm research workers still need it for the DRB reader; Biomni-only
# Jiuwen shards do not.
if [[ "${CI_E2E_BACKEND:-jiuwenswarm}" == "hyperbot" || -z "${CI_BIOMNI_CASE_ID:-}" ]]; then
  required+=(JINA_API_KEY)
fi
for name in "${required[@]}"; do
  if [[ -z "${!name:-}" ]]; then echo "BLOCKED: missing $name" >&2; exit 2; fi
done
[[ "${CI_ALLOW_REAL:-}" == 1 ]] || { echo 'BLOCKED: CI_ALLOW_REAL=1 required' >&2; exit 2; }
runtime="${CI_RUNTIME_DIR:?CI_RUNTIME_DIR required}"
mkdir -p "$runtime"
uv venv --python "${SCIENCE_RESEARCH_PYTHON:-3.14}" "$runtime/benchmark-venv"
python="$runtime/benchmark-venv/bin/python"
# Fail at resolution if wheels are unavailable, before any native build or model call.
[[ -n "${SCIENCE_AGENT_PYPI_INDEX:-}" ]] && export UV_DEFAULT_INDEX="$SCIENCE_AGENT_PYPI_INDEX"
uv pip install --python "$python" --only-binary :all: -r .ci/research-requirements.txt
upstream="$runtime/DeepResearchBench"
if [[ -n "${CI_BIOMNI_CASE_ID:-}" ]]; then
  "$python" test/benchmarks/biomnibench-da/prepare.py download \
    --root "$runtime/biomnibench-da" --case "$CI_BIOMNI_CASE_ID"
else
  git clone --no-checkout https://github.com/Ayanami0730/deep_research_bench.git "$upstream"
  git -C "$upstream" checkout --detach 852f4022d1f98fb707222e395405136e8f0e8d52
fi
# Paths, not credentials. The workflow already supplies credentials only to this job.
{
  echo "DRB_PYTHON=$python"
  echo "BIOMNI_PYTHON=$python"
  echo "DRB_UPSTREAM_DIR=$upstream"
  echo "BIOMNI_DATA_ROOT=$runtime/biomnibench-da"
} >> "${GITHUB_ENV:?GitHub environment file required}"
