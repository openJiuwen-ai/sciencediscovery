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

"""Read handwriting, a sketch or an image once, with the `stevin_ink` library.

One model call (`stevin_ink.read_items`, 1.2 or later): the model reads the
picture and writes the reading and its items together, as Stevin's own page
reads a selection of ink. The items are passed on only when the request asks.
With a ``language``, the interface's, the model describes a drawing and writes
the items in it; what is written is never translated.

Not an MCP server: the API runs this module once per reading, the way it runs
the paper worker, and reads one JSON object from its stdout.

    python -m sciencediscovery_gateway.ink_read --profiles   # is the library here, and which profiles
    python -m sciencediscovery_gateway.ink_read < request.json

The request on stdin::

    {"source": {"kind": "strokes", "strokes": [...]} | {"kind": "image", "path": "/abs/file.png"},
     "profile": "mathematics", "items": false, "language": "zh-CN" | "en" | null,
     "out_dir": "/abs/staging"}

The model is never chosen here and its key is never seen here. The API issues a
grant pinned to one model and passes it in the environment, not in argv:
``SCIENCE_AGENT_INK_MODEL_URL`` (a loopback base ending in ``/v1``),
``SCIENCE_AGENT_INK_MODEL_TOKEN`` and ``SCIENCE_AGENT_INK_MODEL``.

The answer on stdout is one JSON object::

    {"ok": true|false, "why": str|null, "kind": "expression"|"group"|"diagram"|null,
     "text": str|null, "description": str|null, "png_path": str|null,
     "items": [{"kind": str, "text": str}] | null}

Exit status: 0 with that object, also when the model's answer could not be
read (``ok`` false, ``why`` a sentence); 2 for a request this module refuses;
3 where the library is not installed. In the last two the object is
``{"error": sentence}``, and the sentence is what the person sees.

Everything this repository assumes of `stevin_ink` is in this file and in
`ink_profiles.py`, and nowhere else.
"""

from __future__ import annotations

import asyncio
import importlib
import json
import os
import sys
from pathlib import Path
from types import ModuleType
from typing import Any
from urllib.parse import urlsplit

from sciencediscovery_gateway import ink_profiles

EXIT_REFUSED = 2
EXIT_NOT_INSTALLED = 3
NOT_INSTALLED = "Handwriting reading is not installed in this build: the stevin_ink library is missing from the gateway's Python environment."
KINDS = ("expression", "group", "diagram")
# The interface languages, by the name stevin-ink is told (its `language`).
LANGUAGES = {"zh-CN": "Simplified Chinese", "en": "English"}
MAX_IMAGE_BYTES = 5 * 1024 * 1024
# The API stops the worker at 120 seconds; the worker gives up first, so that
# the person reads why rather than a killed process.
TIMEOUT_SECONDS = 110
PNG_MAGIC = b"\x89PNG\r\n\x1a\n"
JPEG_MAGIC = b"\xff\xd8\xff"


class Refused(Exception):
    """A request this module will not pass on; the message is the sentence shown."""


def load_library() -> ModuleType | None:
    try:
        return importlib.import_module("stevin_ink")
    except ImportError:
        return None


def _model(ink: ModuleType, environ: dict[str, str]) -> Any:
    url = environ.get("SCIENCE_AGENT_INK_MODEL_URL", "")
    key = environ.get("SCIENCE_AGENT_INK_MODEL_TOKEN", "")
    name = environ.get("SCIENCE_AGENT_INK_MODEL", "")
    parts = urlsplit(url)
    # Only the API's own loopback grant: a provider's address here would mean a
    # provider key had been handed to this process, which the design never does.
    if parts.scheme != "http" or parts.hostname not in ("127.0.0.1", "localhost", "::1") or not parts.path.endswith("/v1"):
        raise Refused("The reading model's address must be the API's loopback grant ending in /v1.")
    if not key or not name:
        raise Refused("The reading model's grant and name are missing.")
    # The library's own limit per call is 30 seconds; a reading may take the
    # whole of this module's budget.
    return ink.Model(url=url, key=key, model=name, timeout=TIMEOUT_SECONDS)


def _image(path: str) -> bytes:
    file = Path(path)
    if not file.is_absolute() or not file.is_file():
        raise Refused("The image to read does not exist.")
    if file.stat().st_size > MAX_IMAGE_BYTES:
        raise Refused("The image is larger than 5 MB; only smaller images can be read.")
    data = file.read_bytes()
    if not (data.startswith(PNG_MAGIC) or data.startswith(JPEG_MAGIC)):
        raise Refused("Only PNG and JPEG images can be read.")
    return data


def _strokes(value: Any) -> list[dict[str, Any]]:
    if not isinstance(value, list) or not value:
        raise Refused("There is nothing drawn to read.")
    for stroke in value:
        if not isinstance(stroke, dict) or not isinstance(stroke.get("points"), list) or not stroke["points"]:
            raise Refused("Every stroke has points.")
    return value


def _field(value: Any, name: str) -> Any:
    return value.get(name) if isinstance(value, dict) else getattr(value, name, None)


def _items(result: Any) -> list[dict[str, str]]:
    listed = _field(result, "items")
    listed = listed if listed is not None else result
    out = []
    for item in listed or []:
        kind, text = _field(item, "kind"), _field(item, "text")
        if isinstance(kind, str) and isinstance(text, str) and text.strip():
            out.append({"kind": kind, "text": text})
    return out


def _text(value: Any) -> str | None:
    return value if isinstance(value, str) and value.strip() else None


async def read(request: dict[str, Any], ink: ModuleType, environ: dict[str, str]) -> dict[str, Any]:
    """One reading, as the JSON object this module prints."""
    if not isinstance(request, dict):
        raise Refused("The request must be a JSON object.")
    try:
        profile = ink_profiles.resolve(ink, request.get("profile") or ink_profiles.DEFAULT)
    except KeyError as error:
        raise Refused(error.args[0]) from None
    out_dir = Path(str(request.get("out_dir") or ""))
    if not out_dir.is_absolute() or not out_dir.is_dir():
        raise Refused("The staging directory is missing.")
    source = request.get("source")
    kind = _field(source, "kind")
    if kind == "strokes":
        material = {"strokes": _strokes(_field(source, "strokes"))}
    elif kind == "image":
        material = {"image": _image(str(_field(source, "path") or ""))}
    else:
        raise Refused("The source is either strokes or an image.")
    language = request.get("language")
    if language is not None and language not in LANGUAGES:
        raise Refused(f"The language is one of {', '.join(LANGUAGES)}.")
    if language is not None:
        material["language"] = LANGUAGES[language]
    model = _model(ink, environ)

    found = await ink.read_items(model, profile=profile, **material)
    ok = bool(_field(found, "ok"))
    # What was sent: the picture and the kind of ink settled from the items;
    # absent when no call was made.
    sent = _field(found, "ink")
    png = _field(sent, "png")
    png_path = None
    if isinstance(png, (bytes, bytearray)) and png:
        target = out_dir / "reading.png"
        target.write_bytes(bytes(png))
        png_path = str(target)
    answer: dict[str, Any] = {
        "ok": ok,
        "why": _text(_field(found, "why") or _field(found, "error")),
        "kind": _field(sent, "kind") if _field(sent, "kind") in KINDS else None,
        # The model's reading holds the writing and any drawing described, together.
        "text": _text(_field(found, "reading")),
        "description": None,
        "png_path": png_path,
        "items": _items(found) if ok and request.get("items") is True else None,
    }
    return answer


def _redact(message: str, environ: dict[str, str]) -> str:
    token = environ.get("SCIENCE_AGENT_INK_MODEL_TOKEN")
    return message.replace(token, "[redacted]") if token else message


def _emit(payload: dict[str, Any]) -> None:
    sys.stdout.write(json.dumps(payload, ensure_ascii=False) + "\n")
    sys.stdout.flush()


def main(argv: list[str] | None = None, environ: dict[str, str] | None = None) -> int:
    argv = sys.argv[1:] if argv is None else argv
    environ = dict(os.environ) if environ is None else environ
    ink = load_library()
    if argv == ["--profiles"]:
        _emit({"available": ink is not None, "why": None if ink else NOT_INSTALLED, "profiles": ink_profiles.summaries()})
        return 0
    if argv:
        _emit({"error": "The ink worker takes --profiles or a request on stdin."})
        return EXIT_REFUSED
    if ink is None:
        _emit({"error": NOT_INSTALLED})
        return EXIT_NOT_INSTALLED
    try:
        request = json.loads(sys.stdin.read() or "null")
    except json.JSONDecodeError:
        _emit({"error": "The request is not valid JSON."})
        return EXIT_REFUSED
    try:
        answer = asyncio.run(asyncio.wait_for(read(request, ink, environ), TIMEOUT_SECONDS))
    except Refused as error:
        _emit({"error": str(error)})
        return EXIT_REFUSED
    except TimeoutError:
        answer = {"ok": False, "why": f"The model did not answer within {TIMEOUT_SECONDS} seconds."}
    except Exception as error:  # the library's or the model's failure is the person's to read, not a crash
        reason = _redact(str(error) or type(error).__name__, environ)
        answer = {"ok": False, "why": f"The model could not read it: {reason}"}
    for key in ("why", "kind", "text", "description", "png_path", "items"):
        answer.setdefault(key, None)
    _emit(answer)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
