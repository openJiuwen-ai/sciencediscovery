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
"""The missing-memory-file shim, through the real sitecustomize seam (#2135).

``sitecustomize`` is importable only because the adapter package *directory* is
on ``PYTHONPATH``; the package name ``sciencediscovery_adapter`` is not on that
path. These cases build that shape with stand-ins for JiuwenSwarm and the
memory module, then assert the bootstrap gate arms the patch after
``interface_deep`` loads and that the patch normalises only the missing-file
case.
"""

import asyncio
import importlib
import os
import subprocess
import sys
import types
from pathlib import Path
from types import SimpleNamespace

import pytest

pytestmark = pytest.mark.science_tags(category='ut', os='linux', arch=('amd64', 'arm64'))

REPO_ROOT = Path(__file__).resolve().parents[3]
ADAPTER_PACKAGE = REPO_ROOT / "services" / "adapter" / "src" / "sciencediscovery_adapter"
TARGET = "openjiuwen.core.memory.lite.memory_tool_ops"
MARKER = "_sciencediscovery_memory_file_not_found_patch"

MEMORY_OPS = '''\
import pathlib


def validate_memory_path(path, workspace):
    if path == "invalid.md":
        return (False, "Invalid path: directory traversal not allowed")
    return (True, str(pathlib.Path(workspace.root_path) / "memory" / path))


async def read_memory_with_context(ctx, path, offset=None, limit=None):
    return {"success": True, "path": path, "content": "ORIGINAL-READ"}


async def memory_get_with_context(ctx, path, from_line=None, lines=None):
    return {"path": path, "text": "ORIGINAL-GET", "disabled": False}
'''

STUB_FILES = {
    "jiuwenswarm/__init__.py": "",
    "jiuwenswarm/server/__init__.py": "",
    "jiuwenswarm/server/runtime/__init__.py": "",
    "jiuwenswarm/server/runtime/agent_adapter/__init__.py": "",
    "jiuwenswarm/server/runtime/agent_adapter/interface_deep.py": "VALUE = 'deep'\n",
    "jiuwenswarm/server/runtime/mcp/__init__.py": "",
    "jiuwenswarm/server/runtime/mcp/call_timeout_patch.py": (
        "applied = []\n\n\ndef apply_mcp_call_timeout_patch():\n    applied.append(True)\n"
    ),
    "openjiuwen/__init__.py": "",
    "openjiuwen/core/__init__.py": "",
    "openjiuwen/core/memory/__init__.py": "",
    "openjiuwen/core/memory/lite/__init__.py": "",
    f"openjiuwen/core/memory/lite/memory_tool_ops.py": MEMORY_OPS,
}

SCRIPT = '''\
import asyncio
import os
import pathlib
import tempfile

import sitecustomize  # noqa: F401 - the hook under test, on PYTHONPATH
import jiuwenswarm.server.runtime.agent_adapter.interface_deep  # noqa: F401 - triggers the hook
from jiuwenswarm.server.runtime.mcp import call_timeout_patch
from openjiuwen.core.memory.lite import memory_tool_ops

MARKER = "_sciencediscovery_memory_file_not_found_patch"
if os.environ.get("EXPECT_PATCH") == "1":
    assert call_timeout_patch.applied, "the existing MCP hook no longer runs"
patched = getattr(memory_tool_ops.read_memory_with_context, MARKER, False)
if os.environ.get("EXPECT_PATCH") == "1":
    assert patched, "sitecustomize did not patch the memory module"
else:
    assert not patched, "the shim ran without the bootstrap gate"

root = pathlib.Path(tempfile.mkdtemp())
(root / "memory").mkdir()
(root / "memory" / "exists.md").write_text("hello\\n", encoding="utf-8")
ctx = type("Ctx", (), {"workspace": type("Ws", (), {"root_path": str(root)})()})()


async def check():
    missing = await memory_tool_ops.read_memory_with_context(ctx, "missing.md")
    get_missing = await memory_tool_ops.memory_get_with_context(ctx, "missing.md")
    if os.environ.get("EXPECT_PATCH") == "1":
        assert missing == {
            "success": False,
            "path": str(root / "memory" / "missing.md"),
            "content": "",
            "error": "file_not_found",
        }, missing
        assert get_missing["error"] == "file_not_found", get_missing
        assert get_missing["success"] is False, get_missing
        assert get_missing["disabled"] is True, get_missing
        # An existing file and an invalid path still take the upstream path.
        assert (await memory_tool_ops.read_memory_with_context(ctx, "exists.md"))["content"] == "ORIGINAL-READ"
        assert (await memory_tool_ops.memory_get_with_context(ctx, "exists.md"))["text"] == "ORIGINAL-GET"
        assert (await memory_tool_ops.read_memory_with_context(ctx, "invalid.md"))["content"] == "ORIGINAL-READ"
        assert (await memory_tool_ops.memory_get_with_context(ctx, "invalid.md"))["text"] == "ORIGINAL-GET"
    else:
        assert missing["content"] == "ORIGINAL-READ", missing
        assert get_missing["text"] == "ORIGINAL-GET", get_missing


asyncio.run(check())
print("hook-ok")
'''


def _stub_tree(root: Path) -> Path:
    for name, body in STUB_FILES.items():
        path = root / name
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(body, encoding="utf-8")
    return root


def _run_hook(tmp_path: Path, *, bootstrap: bool) -> subprocess.CompletedProcess:
    stubs = _stub_tree(tmp_path / "stubs")
    env = {
        **os.environ,
        "PYTHONPATH": os.pathsep.join([str(ADAPTER_PACKAGE), str(stubs)]),
        "EXPECT_PATCH": "1" if bootstrap else "0",
    }
    if bootstrap:
        env["SCIENCE_AGENT_JIUWENSWARM_BOOTSTRAP"] = "1"
    else:
        env.pop("SCIENCE_AGENT_JIUWENSWARM_BOOTSTRAP", None)
    return subprocess.run(
        [sys.executable, "-S", "-c", SCRIPT],
        capture_output=True,
        text=True,
        env=env,
        cwd=tmp_path,
        timeout=120,
    )


def test_sitecustomize_arms_the_patch_with_the_adapter_directory_on_the_path(tmp_path):
    completed = _run_hook(tmp_path, bootstrap=True)
    assert completed.returncode == 0, completed.stderr[-4000:]
    assert "hook-ok" in completed.stdout


def test_the_shim_does_not_run_without_the_bootstrap_gate(tmp_path):
    completed = _run_hook(tmp_path, bootstrap=False)
    assert completed.returncode == 0, completed.stderr[-4000:]
    assert "hook-ok" in completed.stdout


def _fresh_patch_module():
    for name in list(sys.modules):
        if name in ("memory_file_not_found_patch", "sciencediscovery_adapter.memory_file_not_found_patch"):
            del sys.modules[name]
    for finder in list(sys.meta_path):
        if type(finder).__name__ == "_MemoryToolOpsFinder":
            sys.meta_path.remove(finder)
    return importlib.import_module("sciencediscovery_adapter.memory_file_not_found_patch")


def _stand_in_module(validate):
    module = types.ModuleType(TARGET)
    calls = {"read": 0, "get": 0}

    async def read_memory_with_context(ctx, path, offset=None, limit=None):
        calls["read"] += 1
        return {"success": True, "path": path, "content": "ORIGINAL-READ"}

    async def memory_get_with_context(ctx, path, from_line=None, lines=None):
        calls["get"] += 1
        return {"path": path, "text": "ORIGINAL-GET", "disabled": False}

    module.validate_memory_path = validate
    module.read_memory_with_context = read_memory_with_context
    module.memory_get_with_context = memory_get_with_context
    return module, calls


def test_missing_file_is_normalised_and_everything_else_is_forwarded(tmp_path):
    patch_module = _fresh_patch_module()
    (tmp_path / "exists.md").write_text("hello\n", encoding="utf-8")

    def validate(path, workspace):
        if path == "invalid.md":
            return (False, "Invalid path")
        return (True, str(tmp_path / path))

    module, calls = _stand_in_module(validate)
    sys.modules[TARGET] = module
    try:
        patch_module.apply_memory_file_not_found_patch()
        assert getattr(module.read_memory_with_context, MARKER, False)
        assert getattr(module.memory_get_with_context, MARKER, False)
        loop = asyncio.new_event_loop()
        try:
            ctx = SimpleNamespace(workspace=SimpleNamespace(root_path=str(tmp_path)))
            read_missing = loop.run_until_complete(
                module.read_memory_with_context(ctx, "missing.md")
            )
            get_missing = loop.run_until_complete(
                module.memory_get_with_context(ctx, "missing.md")
            )
        finally:
            loop.close()
        assert read_missing == {
            "success": False,
            "path": str(tmp_path / "missing.md"),
            "content": "",
            "error": "file_not_found",
        }
        assert get_missing["success"] is False
        assert get_missing["disabled"] is True
        assert get_missing["error"] == read_missing["error"] == "file_not_found"

        # Existing file, invalid path and workspace-less context forward.
        assert patch_module._missing_file_path(module, ctx, "exists.md") is None
        assert patch_module._missing_file_path(module, ctx, "invalid.md") is None
        assert patch_module._missing_file_path(module, SimpleNamespace(workspace=None), "x") is None
    finally:
        sys.modules.pop(TARGET, None)
        for finder in list(sys.meta_path):
            if type(finder).__name__ == "_MemoryToolOpsFinder":
                sys.meta_path.remove(finder)


def test_apply_is_idempotent_and_a_missing_seam_is_a_no_op():
    patch_module = _fresh_patch_module()
    module, calls = _stand_in_module(lambda path, workspace: (True, "/tmp/x"))
    sys.modules[TARGET] = module
    try:
        patch_module.apply_memory_file_not_found_patch()
        first_read = module.read_memory_with_context
        first_get = module.memory_get_with_context
        # Reset the module latch to exercise the per-function marker: a second
        # call must not wrap the wrappers again.
        patch_module._PATCHED = False
        patch_module.apply_memory_file_not_found_patch()
        assert module.read_memory_with_context is first_read
        assert module.memory_get_with_context is first_get
    finally:
        sys.modules.pop(TARGET, None)

    patch_module = _fresh_patch_module()
    broken = types.ModuleType(TARGET)
    sys.modules[TARGET] = broken
    try:
        patch_module.apply_memory_file_not_found_patch()  # no functions: no raise
        assert getattr(broken, "read_memory_with_context", None) is None
    finally:
        sys.modules.pop(TARGET, None)
        for finder in list(sys.meta_path):
            if type(finder).__name__ == "_MemoryToolOpsFinder":
                sys.meta_path.remove(finder)
