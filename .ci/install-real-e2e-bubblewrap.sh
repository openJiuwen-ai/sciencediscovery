#!/usr/bin/env bash
# Copyright (C) 2026 Huawei Technologies Co., Ltd
# SPDX-License-Identifier: Apache-2.0
set -euo pipefail

# Hosted Ubuntu images include third-party APT sources that this package does
# not need. Use the image's signed Ubuntu sources for both operations.
source_file="${SCIENCE_APT_UBUNTU_SOURCES:-/etc/apt/sources.list.d/ubuntu.sources}"
if [[ "$source_file" != /* || ! -f "$source_file" || ! -s "$source_file" || ! -r "$source_file" ]]; then
  printf 'BLOCKED: no readable Ubuntu APT sources at %s. Set SCIENCE_APT_UBUNTU_SOURCES to an absolute Ubuntu-only source file.\n' "$source_file" >&2
  exit 2
fi
apt_sources=(-o "Dir::Etc::sourcelist=$source_file" -o Dir::Etc::sourceparts=-)

sudo apt-get "${apt_sources[@]}" -o APT::Get::List-Cleanup=false update
sudo apt-get "${apt_sources[@]}" install --yes --no-install-recommends bubblewrap
