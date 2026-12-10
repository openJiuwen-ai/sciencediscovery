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
"""Run the missing-memory-file shim against the real pinned engine (#2135).

The unit cases use a stand-in memory module; this one proves the seam on the
``openjiuwen`` the product ships. It runs in the JiuwenSwarm virtualenv - the
interpreter that has the pinned engine - with ``SCIENCE_AGENT_JIUWENSWARM_BOOTSTRAP=1``
and the adapter package directory on ``PYTHONPATH``, exactly as
``scripts/jiuwenswarm.sh`` / ``scripts/jiuwenswarm.mjs`` do. ``sitecustomize``
and the wrapped ``interface_deep`` import below are the production trigger;
only JiuwenSwarm itself is a stand-in, because the memory behaviour under test
is entirely on the ``openjiuwen`` side.

Both tools are exercised end to end: the real ``ReadMemoryTool`` /
``MemoryGetTool`` from ``openjiuwen.harness.tools.memory`` against a real
``Workspace``, real ``SysOperation`` and real ``MemoryToolContext``.
"""

import os
import subprocess
from pathlib import Path

import pytest

pytestmark = pytest.mark.science_tags(category='ut', os='linux', arch=('amd64', 'arm64'), swarm='required')

REPO_ROOT = Path(__file__).resolve().parents[3]
ADAPTER_PACKAGE = REPO_ROOT / "services" / "adapter" / "src" / "sciencediscovery_adapter"

SWARM_STUB = {
    "jiuwenswarm/__init__.py": "",
    "jiuwenswarm/server/__init__.py": "",
    "jiuwenswarm/server/runtime/__init__.py": "",
    "jiuwenswarm/server/runtime/agent_adapter/__init__.py": "",
    "jiuwenswarm/server/runtime/agent_adapter/interface_deep.py": "VALUE = 'deep'\n",
    "jiuwenswarm/server/runtime/mcp/__init__.py": "",
    "jiuwenswarm/server/runtime/mcp/call_timeout_patch.py": (
        "applied = []\n\n\ndef apply_mcp_call_timeout_patch():\n    applied.append(True)\n"
    ),
}

SCRIPT = r'''
import asyncio
import os
import pathlib
import tempfile

import sitecustomize  # noqa: F401 - the hook under test, on PYTHONPATH
import jiuwenswarm.server.runtime.agent_adapter.interface_deep  # noqa: F401 - triggers the hook
from jiuwenswarm.server.runtime.mcp import call_timeout_patch
from openjiuwen.core.memory.lite import memory_tool_ops
from openjiuwen.core.memory.lite.memory_tool_context import MemoryToolContext
from openjiuwen.core.sys_operation.config import LocalWorkConfig
from openjiuwen.core.sys_operation.sys_operation import SysOperation, SysOperationCard
from openjiuwen.harness.tools.memory import MemoryGetTool, ReadMemoryTool
from openjiuwen.harness.workspace.workspace import Workspace

MARKER = "_sciencediscovery_memory_file_not_found_patch"
assert call_timeout_patch.applied, "the existing MCP hook no longer runs"
assert getattr(memory_tool_ops.read_memory_with_context, MARKER, False), (
    "sitecustomize did not install the read_memory shim"
)
assert getattr(memory_tool_ops.memory_get_with_context, MARKER, False), (
    "sitecustomize did not install the memory_get shim"
)

MISSING = "file_not_found"


def context(root):
    sysop = SysOperation(SysOperationCard(id="t", work_config=LocalWorkConfig(sandbox_root=[str(root)])))
    return MemoryToolContext(workspace=Workspace(root_path=root), sys_operation=sysop, manager=None)


def assert_missing(output):
    assert output.success is False, output
    assert output.error == MISSING, output.error
    data = output.data or {}
    assert data.get("success") is False, data
    assert data.get("error") == MISSING, data
    assert "NoneType" not in str(data), data


def assert_read(output, expected):
    assert output.success is True, output
    assert output.error is None, output.error
    assert output.data["success"] is True, output.data
    assert output.data["content"] == expected, output.data


def assert_get(output, expected):
    assert output.success is True, output
    assert output.error is None, output.error
    assert output.data["disabled"] is False, output.data
    assert output.data["text"] == expected, output.data


async def main():
    # 1. A workspace whose memory files exist: normal reads must not change.
    existing_root = pathlib.Path(tempfile.mkdtemp())
    memory = existing_root / "memory"
    (memory / "daily_memory").mkdir(parents=True)
    (memory / "MEMORY.md").write_text("long term memory\n", encoding="utf-8")
    (existing_root / "USER.md").write_text("user profile\n", encoding="utf-8")
    (memory / "daily_memory" / "2026-12-10.md").write_text("daily note\n", encoding="utf-8")
    (memory / "note.md").write_text("hello\nworld\n", encoding="utf-8")
    (memory / "empty.md").write_text("", encoding="utf-8")

    existing = context(existing_root)
    read_existing = ReadMemoryTool(existing)
    get_existing = MemoryGetTool(existing)

    for path, expected in (
        ("note.md", "hello\nworld\n"),
        ("MEMORY.md", "long term memory\n"),
        ("USER.md", "user profile\n"),
        ("2026-12-10.md", "daily note\n"),
    ):
        assert_read(await read_existing.invoke({"path": path}), expected)
        assert_get(await get_existing.invoke({"path": path}), expected)

    # An existing empty file is a successful empty read, not "not found".
    assert_read(await read_existing.invoke({"path": "empty.md"}), "")
    assert_get(await get_existing.invoke({"path": "empty.md"}), "")

    # 2. A workspace with no memory files: both tools answer the same error.
    missing_root = pathlib.Path(tempfile.mkdtemp())
    (missing_root / "memory").mkdir()
    missing = context(missing_root)
    read_missing = ReadMemoryTool(missing)
    get_missing = MemoryGetTool(missing)

    for path in ("missing.md", "MEMORY.md", "USER.md", "2026-12-10.md"):
        read_output = await read_missing.invoke({"path": path})
        get_output = await get_missing.invoke({"path": path})
        assert_missing(read_output)
        assert_missing(get_output)
        assert read_output.error == get_output.error == MISSING, (read_output, get_output)

    # The raw operation layer answers the same thing the tools do.
    raw_read = await memory_tool_ops.read_memory_with_context(missing, "missing.md")
    raw_get = await memory_tool_ops.memory_get_with_context(missing, "missing.md")
    assert raw_read["success"] is False and raw_read["error"] == MISSING, raw_read
    assert raw_get["success"] is False and raw_get["error"] == MISSING, raw_get
    assert raw_get["disabled"] is True, raw_get

    # 3. A non-FileNotFoundError stat failure (permission) stays upstream.
    real_stat = os.stat

    def denied(path, *args, **kwargs):
        if str(path).endswith("denied.md"):
            raise PermissionError(13, "Permission denied", str(path))
        return real_stat(path, *args, **kwargs)

    os.stat = denied
    denied_read = await read_missing.invoke({"path": "denied.md"})
    assert denied_read.success is False, denied_read
    assert denied_read.error != MISSING, denied_read.error
    assert "NoneType" in denied_read.error, denied_read.error
    denied_get = await get_missing.invoke({"path": "denied.md"})
    assert denied_get.success is True, denied_get
    assert denied_get.data["disabled"] is False, denied_get.data
    assert denied_get.data["text"] == "", denied_get.data

    # 4. Readiness failures keep their upstream answers, not file_not_found.
    not_ready = context(missing_root)

    async def _manager_not_ready():
        return False

    not_ready.ensure_manager = _manager_not_ready
    not_ready_get = await MemoryGetTool(not_ready).invoke({"path": "missing.md"})
    assert not_ready_get.success is False, not_ready_get
    assert not_ready_get.error == "Memory manager not available", not_ready_get.error

    no_sysop = MemoryToolContext(workspace=Workspace(root_path=missing_root), sys_operation=None)
    no_sysop_read = await ReadMemoryTool(no_sysop).invoke({"path": "missing.md"})
    assert no_sysop_read.success is False, no_sysop_read
    assert no_sysop_read.error == "Read failed, no available sys_operation.", no_sysop_read.error

    for ctx in (existing, missing, not_ready):
        if ctx.manager is not None:
            await ctx.manager.close()


asyncio.run(main())
print("memory-file-not-found-engine-ok")
'''


def _swarm_python() -> Path | None:
    src = os.environ.get("JIUWENSWARM_SRC")
    candidates = ([Path(src)] if src else []) + [
        REPO_ROOT / ".sciencediscovery-data" / "jiuwenswarm" / "src",
        Path.home() / ".sciencediscovery" / "jiuwenswarm" / "src",
    ]
    for candidate in candidates:
        exe = candidate / ".venv" / ("Scripts/python.exe" if os.name == "nt" else "bin/python")
        if exe.exists():
            return exe
    return None


def _stub_tree(root: Path) -> Path:
    for name, body in SWARM_STUB.items():
        path = root / name
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(body, encoding="utf-8")
    return root


def test_the_real_pinned_engine_returns_the_same_missing_file_error(tmp_path):
    python = _swarm_python()
    assert python is not None, (
        "the JiuwenSwarm virtualenv is missing; the swarm:required harness provisions it"
    )
    stubs = _stub_tree(tmp_path / "stubs")
    env = {
        **os.environ,
        "SCIENCE_AGENT_JIUWENSWARM_BOOTSTRAP": "1",
        "PYTHONPATH": os.pathsep.join(
            [str(ADAPTER_PACKAGE), str(stubs), os.environ.get("PYTHONPATH", "")]
        ).rstrip(os.pathsep),
    }
    completed = subprocess.run(
        [str(python), "-c", SCRIPT], capture_output=True, text=True, env=env, timeout=600
    )
    assert completed.returncode == 0, completed.stderr[-6000:]
    assert "memory-file-not-found-engine-ok" in completed.stdout
