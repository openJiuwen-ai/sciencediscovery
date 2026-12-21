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

"""The diagnostic item process returns ordinary bytes and stays off by default."""

from __future__ import annotations

import json
import os
import subprocess
import sys

import pytest

pytestmark = pytest.mark.science_tags(category="ut", os="linux", arch=("amd64", "arm64"))


def run_item(payload: dict, enabled: bool) -> subprocess.CompletedProcess[bytes]:
    env = os.environ.copy()
    if enabled:
        env["SCIENCEDISCOVERY_STUB_DIAGNOSTIC"] = "1"
    else:
        env.pop("SCIENCEDISCOVERY_STUB_DIAGNOSTIC", None)
    return subprocess.run(
        [sys.executable, "-m", "sciencediscovery_evolve.diagnostic_item"],
        input=json.dumps(payload).encode("utf-8"),
        capture_output=True,
        env=env,
        check=False,
    )


def test_diagnostic_item_is_disabled_without_the_environment() -> None:
    result = run_item({"itemId": "n3", "inputDigest": "digest-n3", "inputs": []}, False)
    assert result.returncode == 2
    assert result.stdout == b""


def test_diagnostic_item_writes_the_joined_ordinary_string() -> None:
    result = run_item(
        {
            "itemId": "n3",
            "inputDigest": "digest-n3",
            "inputs": [{"itemId": "A", "content": "A:run"}, {"itemId": "B", "content": "B:run"}],
        },
        True,
    )
    assert result.returncode == 0
    assert result.stdout == b"n3:digest-n3:A:run|B:run"
