#!/usr/bin/env bash
# Copyright (C) 2026 Huawei Technologies Co., Ltd
# SPDX-License-Identifier: Apache-2.0
set -euo pipefail
script_dir="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
wheel_dir="${1:?wheel output directory required}"
tag="${2:?pinned tag required}"
build_dir="$(mktemp -d)"
trap 'rm -rf -- "$build_dir"' EXIT
git_url="${JIUWENSWARM_GIT_URL:-https://gitcode.com/openJiuwen/jiuwenswarm.git}"
cloned=0
for attempt in 1 2 3; do
  rm -rf -- "$build_dir/source"
  if git clone --quiet --depth 1 --branch "$tag" "$git_url" "$build_dir/source"; then
    cloned=1
    break
  fi
  if [ "$attempt" -eq 3 ]; then break; fi
  echo "build-swarm-wheel: git clone attempt $attempt failed for $git_url, retrying in $((attempt * 10))s" >&2
  sleep $((attempt * 10))
done
if [ "$cloned" -ne 1 ]; then
  echo "build-swarm-wheel: git clone from $git_url failed after 3 attempts" >&2
  exit 1
fi
python3 "$script_dir/swarm-patches.py" apply "$build_dir/source" "$tag"
uv build --wheel --out-dir "$wheel_dir" "$build_dir/source"
# The wheel already carries the patched tree, but a wheel only packages the
# Python package — the apply receipt (.sciencediscovery-patches.json) stays
# in the repo root and is NOT inside the wheel. Without it, the payload-side
# apply step sees an unmanifested, already-patched tree and falls back to
# per-patch reverse checks, which later patches break (0015 rewrites hunks
# 0001 added): git apply fails, the build dies. Ship the receipt next to the
# wheel so the installer can drop it into site-packages, where the digest
# short-circuit recognizes the already-patched state as a verified no-op.
# The recorded file digests include tests/ paths the wheel form legitimately
# omits — swarm-patches.py tolerates absent optional paths in the receipt,
# mirroring how it records them.
cp "$build_dir/source/.sciencediscovery-patches.json" "$wheel_dir/jiuwenswarm-patches-manifest.json"
