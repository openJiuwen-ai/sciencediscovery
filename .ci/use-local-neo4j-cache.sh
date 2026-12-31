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

# Provision the pinned Neo4j community distribution for the external ST fixtures.
#
# dist.neo4j.org sits behind a CloudFront distribution that blocks some
# regions, so a self-hosted runner cannot always download the pinned tarball.
# Reuse what the persistent local cache volume (SD_CI_CACHE_DIR, default
# /ci-cache) already holds -- a pre-extracted distribution the runner image
# baked in, or a tarball whose SHA256 matches the pin -- and fall back to the
# download otherwise. The pinned SHA256 is enforced on every path that consumes
# the tarball; the pre-extracted tree is used as the image built it.
set -euo pipefail

version="${SCIENCE_ST_NEO4J_VERSION:-5.26.18}"
tarball="neo4j-community-${version}-unix.tar.gz"
sha256="${SCIENCE_ST_NEO4J_SHA256:-c8231e90dfd1bfe04a943bc51df9493f96cdccdc8702e9eccaeb16c3495dedc0}"
base_url="${NEO4J_DOWNLOAD_BASE_URL:-https://dist.neo4j.org}"
cache_dir="${SD_CI_CACHE_DIR:-/ci-cache}/neo4j"
destination="${RUNNER_TEMP}/st-neo4j.tar.gz"
home="${RUNNER_TEMP}/neo4j-community-${version}"
extracted="$cache_dir/neo4j-community-${version}"

# A hosted runner has no /ci-cache, and an unwritable volume must not fail the
# job: skip the cache and provision from the download instead.
if ! mkdir -p "$cache_dir" 2>/dev/null; then
  echo "Local Neo4j cache $cache_dir is unavailable; provisioning from $base_url." >&2
  cache_dir=""
  extracted=""
fi

if [[ -n "$cache_dir" && -x "$extracted/bin/neo4j" ]]; then
  rm -rf "$home"
  cp -a "$extracted" "$home"
  echo "Using the local Neo4j distribution at $extracted." >&2
else
  if [[ -n "$cache_dir" && -f "$cache_dir/$tarball" ]] && echo "$sha256  $cache_dir/$tarball" | sha256sum --check --status; then
    cp -f "$cache_dir/$tarball" "$destination"
    echo "Using the local Neo4j cache at $cache_dir/$tarball." >&2
  else
    echo "Populating Neo4j from $base_url/$tarball ..." >&2
    curl --fail --location --retry 4 --max-time 180 "$base_url/$tarball" -o "$destination"
  fi

  # The pin is enforced whichever path produced the archive.
  echo "$sha256  $destination" | sha256sum --check
  tar -xzf "$destination" -C "$RUNNER_TEMP"
fi

if [[ -n "${GITHUB_ENV:-}" ]]; then
  printf 'SCIENCE_ST_NEO4J_HOME=%s\n' "$home" >> "$GITHUB_ENV"
else
  printf 'SCIENCE_ST_NEO4J_HOME=%s\n' "$home"
fi