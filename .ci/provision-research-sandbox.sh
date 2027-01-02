#!/usr/bin/env bash
# Copyright (C) 2026 Huawei Technologies Co., Ltd
# SPDX-License-Identifier: Apache-2.0
set -euo pipefail
if ! bwrap --unshare-user --ro-bind / / --dev /dev true 2>/dev/null; then
  sudo apt-get update
  sudo apt-get install --yes --no-install-recommends bubblewrap
  sudo sysctl --write kernel.apparmor_restrict_unprivileged_userns=0
fi
bwrap --unshare-user --ro-bind / / --dev /dev true
