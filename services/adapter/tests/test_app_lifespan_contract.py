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

"""[W39-L1'①] Contract: the stale-alias cleanup must stay OFF the lifespan's
critical path.

r21 field account (2026-12-01): on a fresh first boot the gateway is down, and
the awaited `forget_stale_aliases` RPC blocked uvicorn's lifespan for ~2.1s
before the port even bound — the shell's UI-origin probe stalled behind it.
The fix is fire-and-forget (asyncio.create_task) with the same try/except
best-effort semantics inside the coroutine. These assertions lock the FORM
(not the existence): the await must never come back on the pre-bind path.

Reads the source text like the TS contract tests in this repo do (e.g.
installer-nsh.test.ts): a sibling-module regression that reintroduces the
blocking await fails here even if every behavioral test still passes, because
the 2.1s stall only manifests against a dead gateway in the field.
"""

from pathlib import Path

import pytest

pytestmark = pytest.mark.science_tags(category='ut', os='linux', arch=('amd64', 'arm64'))

APP_SOURCE = Path(__file__).resolve().parents[1] / "src" / "sciencediscovery_adapter" / "app.py"


def _source() -> str:
    return APP_SOURCE.read_text(encoding="utf-8")


def test_stale_alias_cleanup_is_fire_and_forget():
    src = _source()
    assert "asyncio.create_task(forget_stale_aliases(" in src, (
        "app.py must spawn the stale-alias cleanup as a background task "
        "(asyncio.create_task), not run it inline in the lifespan"
    )


def test_stale_alias_cleanup_is_not_awaited_pre_bind():
    src = _source()
    assert "await forget_stale_aliases(" not in src, (
        "app.py must not `await forget_stale_aliases(...)` anywhere: the "
        "pre-bind await is exactly the ~2.1s fresh-boot stall [W39-L1'①] removed"
    )


def test_background_cleanup_is_cancelled_on_shutdown():
    src = _source()
    assert "stale_alias_task.cancel()" in src and "suppress(asyncio.CancelledError)" in src, (
        "the background cleanup task must be cancelled (and awaited with "
        "CancelledError suppressed) when the lifespan exits, so a hanging RPC "
        "cannot outlive shutdown"
    )
