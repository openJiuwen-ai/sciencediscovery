# Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
# Licensed under the Apache License, Version 2.0 (the "License");
"""Probe: the handwriting reader's library is importable where its worker runs.

The API spawns `<gateway python> -m sciencediscovery_gateway.ink_read` once
per reading. The worker loads `stevin_ink` by name at run time
(`importlib.import_module`), so nothing but an explicit collection in
sd-services.spec carries the library, aiohttp and Pillow into the frozen
onedir. A miss does not crash anything: the worker answers "not installed"
and the sketchpad reads nothing, which is why it is asserted here.
"""

from __future__ import annotations


def run() -> None:
    from sciencediscovery_gateway import ink_profiles, ink_read

    ink = ink_read.load_library()
    assert ink is not None, "stevin_ink is not importable: the handwriting reader would report itself as not installed"

    # The names the worker and its profiles use from the library.
    for name in ("Model", "read_items", "MATHEMATICS"):
        assert hasattr(ink, name), f"stevin_ink has no {name!r}: the installed library is older than the worker needs"

    # find_spec is not enough: a collection that ships the pure-Python part
    # and drops a compiled extension passes it and dies at import.
    import aiohttp
    import multidict
    import yarl
    from PIL import Image, ImageDraw

    assert hasattr(aiohttp, "ClientSession"), "aiohttp import returned a hollow module"
    assert multidict.CIMultiDict is not None and yarl.URL("http://127.0.0.1/").host == "127.0.0.1"
    image = Image.new("RGB", (2, 2), "white")
    ImageDraw.Draw(image).point((0, 0), fill="black")
    assert image.getpixel((0, 0)) == (0, 0, 0), "Pillow's compiled core did not draw"

    assert ink_profiles.PROFILES, "the worker lists no profile"
    print(f"[verify] handwriting reader: stevin_ink importable, {len(ink_profiles.PROFILES)} profile(s)")
