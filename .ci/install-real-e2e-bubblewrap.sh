#!/usr/bin/env bash
# Copyright (C) 2026 Huawei Technologies Co., Ltd
# SPDX-License-Identifier: Apache-2.0
set -euo pipefail

# Hosted Ubuntu images include third-party APT sources that this package does
# not need. Use the image's signed Ubuntu sources for both operations.
apt_sources=()
if [[ -s /etc/apt/sources.list.d/ubuntu.sources ]]; then
  apt_sources=(-o Dir::Etc::sourcelist=/etc/apt/sources.list.d/ubuntu.sources -o Dir::Etc::sourceparts=-)
fi

sudo apt-get "${apt_sources[@]}" -o APT::Get::List-Cleanup=false update
sudo apt-get "${apt_sources[@]}" install --yes --no-install-recommends bubblewrap
