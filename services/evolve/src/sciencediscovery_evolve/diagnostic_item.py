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

"""One ordinary diagnostic string for a continue item.

The control plane passes verified input text on stdin. This process joins it
and writes the raw bytes. It does not call a model or open a caller path.
"""

from __future__ import annotations

import json
import os
import sys

_DIAGNOSTIC_ENV = "SCIENCEDISCOVERY_STUB_DIAGNOSTIC"
_LOG_ENV = "SCIENCEDISCOVERY_STUB_DIAGNOSTIC_LOG"
_LIMIT = 4096


def ordinary(value: object) -> str | None:
    if not isinstance(value, str) or not value or len(value) > _LIMIT:
        return None
    if any(ord(character) < 32 or character in "/\\" for character in value):
        return None
    return value


def render(item_id: str, input_digest: str, contents: list[str]) -> str:
    payload = "|".join(contents)
    text = f"{item_id}:{input_digest}:{payload}" if payload else f"{item_id}:{input_digest}"
    if ordinary(text) is None:
        raise ValueError("diagnostic item is not an ordinary string")
    return text


def main() -> int:
    if os.environ.get(_DIAGNOSTIC_ENV) != "1":
        print("diagnostic item execution is disabled", file=sys.stderr)
        return 2
    try:
        request = json.loads(sys.stdin.buffer.read().decode("utf-8") or "{}")
    except (UnicodeError, json.JSONDecodeError):
        print("diagnostic item request is not json", file=sys.stderr)
        return 2
    if not isinstance(request, dict):
        print("diagnostic item request is incomplete", file=sys.stderr)
        return 2
    item_id = ordinary(request.get("itemId"))
    digest = ordinary(request.get("inputDigest"))
    raw_inputs = request.get("inputs")
    if item_id is None or digest is None or not isinstance(raw_inputs, list):
        print("diagnostic item request is incomplete", file=sys.stderr)
        return 2
    contents: list[str] = []
    for item in raw_inputs:
        if not isinstance(item, dict):
            print("diagnostic item input is incomplete", file=sys.stderr)
            return 2
        content = ordinary(item.get("content"))
        if content is None:
            print("diagnostic item input is not ordinary text", file=sys.stderr)
            return 2
        contents.append(content)
    try:
        text = render(item_id, digest, contents)
    except ValueError as error:
        print(str(error), file=sys.stderr)
        return 2
    log_path = os.environ.get(_LOG_ENV, "").strip()
    if log_path:
        with open(log_path, "a", encoding="utf-8") as handle:
            handle.write(f"{item_id}\n")
    sys.stdout.buffer.write(text.encode("utf-8"))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
