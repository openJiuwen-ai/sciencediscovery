#!/usr/bin/env python3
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

# science-tags: ["category:st", "os:linux", "arch:amd64", "npu:required"]

"""Fixed Ascend MindSpore smoke test for the Runner NPU Broker.

The opt-in `st-npu` layer runs this entry through the shared plan, so the
assertion lives here: the process exits non-zero unless MindSpore really ran on
an Ascend device and produced the expected value. A CPU build or a misconfigured
runtime must not be able to leave a passing JSON line behind for the layer to
read.
"""

from __future__ import annotations

import json
import sys

import mindspore as ms


ms.set_context(device_target="Ascend")
value = ms.Tensor([1, 2, 3], ms.float32) + ms.Tensor([3, 2, 1], ms.float32)
device_target = ms.get_context("device_target")
result = value.asnumpy().tolist()
ok = device_target == "Ascend" and result == [4, 4, 4]
print(json.dumps({
    "ok": ok,
    "device_target": device_target,
    "result": result,
}, sort_keys=True))
if not ok:
    print(f"NPU smoke assertion failed: expected device_target=Ascend and result [4, 4, 4], "
          f"got device_target={device_target!r} and result={result!r}", file=sys.stderr)
    sys.exit(1)
