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

"""A stand-in for the stevin_ink library, for tests and journeys only.

It has the names the ink worker uses (Model, MATHEMATICS, read_items) and
makes one real chat-completions call per reading, with an image part, to the
model address it is given, so a test sees the whole path through the API's
loopback grant. It recognises nothing: the text it returns is the model's
answer. Standard library only.
"""

from __future__ import annotations

import asyncio
import base64
import json
import urllib.request
from types import SimpleNamespace

# A 1x1 white PNG: the stand-in does not render strokes.
PIXEL = base64.b64decode("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=")
MATHEMATICS = SimpleNamespace(name="mathematics")


class Model:
    def __init__(self, *, url: str, key: str, model: str, timeout: float = 30.0) -> None:
        self.url, self.key, self.model, self.timeout = url, key, model, timeout


def _complete(model: Model, prompt: str, image: bytes) -> str:
    body = json.dumps({
        "model": model.model,
        "messages": [{"role": "user", "content": [
            {"type": "text", "text": prompt},
            {"type": "image_url", "image_url": {"url": "data:image/png;base64," + base64.b64encode(image).decode()}},
        ]}],
        "temperature": 0,
    }).encode()
    request = urllib.request.Request(model.url + "/chat/completions", data=body, method="POST", headers={
        "authorization": "Bearer " + model.key, "content-type": "application/json"})
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
    with opener.open(request, timeout=model.timeout) as response:
        payload = json.loads(response.read())
    return payload["choices"][0]["message"]["content"]


async def read_items(model: Model, *, profile, strokes=None, image=None, language=None):
    shown = image if image is not None else PIXEL
    what = f"{len(strokes)} strokes" if strokes is not None else "an image"
    text = await asyncio.to_thread(_complete, model, f"Read {what} as {profile.name}.", shown)
    ok = bool(text.strip())
    return SimpleNamespace(ok=ok, why=None if ok else "Nothing legible was found.", reading=text,
                           items=[SimpleNamespace(kind="claim", text=text)] if ok else [],
                           ink=SimpleNamespace(kind="expression", png=shown))
