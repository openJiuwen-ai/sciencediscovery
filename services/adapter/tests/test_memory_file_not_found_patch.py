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
``interface_deep`` loads.

The second half pins the decision boundary: the wrapper calls the original
first and normalises only the upstream defect symptom, after ``os.stat`` proves
the path absent. Permission failures, an unready manager, an invalid path, an
existing empty file and a non-missing success stay exactly as upstream answered.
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
NONE_TYPE = "'NoneType' object has no attribute 'content'"

MEMORY_OPS = '''\
import pathlib

NONE_TYPE = "'NoneType' object has no attribute 'content'"


def validate_memory_path(path, workspace):
    if path == "invalid.md":
        return (False, "Invalid path: directory traversal not allowed")
    return (True, str(pathlib.Path(workspace.root_path) / "memory" / path))


async def read_memory_with_context(ctx, path, offset=None, limit=None):
    if path in ("missing.md", "denied.md"):
        return {"success": False, "path": path, "content": "", "error": NONE_TYPE}
    if path == "manager-down.md":
        return {
            "success": False,
            "path": path,
            "content": "",
            "error": "Read failed, no available sys_operation.",
        }
    return {"success": True, "path": path, "content": "ORIGINAL-READ"}


async def memory_get_with_context(ctx, path, from_line=None, lines=None):
    if path in ("missing.md", "denied.md", "empty.md"):
        return {"path": path, "text": "", "totalLines": 0, "disabled": False}
    if path == "manager-down.md":
        return {
            "path": path,
            "text": "",
            "disabled": True,
            "error": "Memory manager not available",
        }
    return {"path": path, "text": "ORIGINAL-GET", "totalLines": 1, "disabled": False}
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
NONE_TYPE = "'NoneType' object has no attribute 'content'"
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
(root / "memory" / "empty.md").write_text("", encoding="utf-8")
ctx = type("Ctx", (), {"workspace": type("Ws", (), {"root_path": str(root)})()})()

# A stat failure that is not FileNotFoundError: the original answer must stay.
_real_stat = os.stat


def _stat(path, *args, **kwargs):
    if str(path).endswith("denied.md"):
        raise PermissionError(13, "Permission denied", str(path))
    return _real_stat(path, *args, **kwargs)


os.stat = _stat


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

        # An existing file, an existing empty file and an invalid path keep the
        # upstream answer; only the missing path above is normalised.
        assert (await memory_tool_ops.read_memory_with_context(ctx, "exists.md"))["content"] == "ORIGINAL-READ"
        assert (await memory_tool_ops.memory_get_with_context(ctx, "exists.md"))["text"] == "ORIGINAL-GET"
        empty_get = await memory_tool_ops.memory_get_with_context(ctx, "empty.md")
        assert empty_get == {
            "path": "empty.md",
            "text": "",
            "totalLines": 0,
            "disabled": False,
        }, empty_get
        assert (await memory_tool_ops.read_memory_with_context(ctx, "invalid.md"))["content"] == "ORIGINAL-READ"
        assert (await memory_tool_ops.memory_get_with_context(ctx, "invalid.md"))["text"] == "ORIGINAL-GET"

        # A non-FileNotFoundError stat failure (permission) is forwarded.
        denied_read = await memory_tool_ops.read_memory_with_context(ctx, "denied.md")
        assert denied_read["error"] == NONE_TYPE, denied_read
        denied_get = await memory_tool_ops.memory_get_with_context(ctx, "denied.md")
        assert denied_get["disabled"] is False and denied_get["text"] == "", denied_get

        # An unready manager/sys_operation is forwarded, not reclassified.
        assert (
            await memory_tool_ops.read_memory_with_context(ctx, "manager-down.md")
        )["error"] == "Read failed, no available sys_operation."
        down_get = await memory_tool_ops.memory_get_with_context(ctx, "manager-down.md")
        assert down_get["disabled"] is True, down_get
        assert down_get["error"] == "Memory manager not available", down_get
    else:
        assert missing["error"] == NONE_TYPE, missing
        assert get_missing["text"] == "" and get_missing["disabled"] is False, get_missing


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


def _stand_in_module():
    module = types.ModuleType(TARGET)

    def validate(path, workspace):
        if path == "invalid.md":
            return (False, "Invalid path")
        return (True, str(workspace.root_path / path))

    async def read_memory_with_context(ctx, path, offset=None, limit=None):
        if path in ("missing.md", "denied.md", "folder"):
            return {"success": False, "path": path, "content": "", "error": NONE_TYPE}
        if path == "manager-down.md":
            return {
                "success": False,
                "path": path,
                "content": "",
                "error": "Read failed, no available sys_operation.",
            }
        if path == "sandbox.md":
            return {"success": True, "path": path, "content": "REMOTE-READ"}
        return {"success": True, "path": path, "content": "ORIGINAL-READ"}

    async def memory_get_with_context(ctx, path, from_line=None, lines=None):
        if path in ("missing.md", "denied.md", "folder", "empty.md"):
            return {"path": path, "text": "", "totalLines": 0, "disabled": False}
        if path == "manager-down.md":
            return {
                "path": path,
                "text": "",
                "disabled": True,
                "error": "Memory manager not available",
            }
        if path == "sandbox.md":
            return {"path": path, "text": "REMOTE-GET", "totalLines": 1, "disabled": False}
        return {"path": path, "text": "ORIGINAL-GET", "totalLines": 1, "disabled": False}

    module.validate_memory_path = validate
    module.read_memory_with_context = read_memory_with_context
    module.memory_get_with_context = memory_get_with_context
    return module


def _call(module, name, ctx, path):
    loop = asyncio.new_event_loop()
    try:
        return loop.run_until_complete(getattr(module, name)(ctx, path))
    finally:
        loop.close()


def test_missing_file_is_normalised_only_after_the_original_and_a_stat(tmp_path, monkeypatch):
    patch_module = _fresh_patch_module()
    (tmp_path / "exists.md").write_text("hello\n", encoding="utf-8")
    (tmp_path / "empty.md").write_text("", encoding="utf-8")
    (tmp_path / "folder").mkdir()

    module = _stand_in_module()
    sys.modules[TARGET] = module
    try:
        patch_module.apply_memory_file_not_found_patch()
        assert getattr(module.read_memory_with_context, MARKER, False)
        assert getattr(module.memory_get_with_context, MARKER, False)
        ctx = SimpleNamespace(workspace=SimpleNamespace(root_path=tmp_path))

        # Missing: both tools get the same structured error.
        read_missing = _call(module, "read_memory_with_context", ctx, "missing.md")
        get_missing = _call(module, "memory_get_with_context", ctx, "missing.md")
        assert read_missing == {
            "success": False,
            "path": str(tmp_path / "missing.md"),
            "content": "",
            "error": "file_not_found",
        }
        assert get_missing["success"] is False
        assert get_missing["disabled"] is True
        assert get_missing["error"] == read_missing["error"] == "file_not_found"

        # A directory is not a readable memory file.
        assert _call(module, "read_memory_with_context", ctx, "folder")["error"] == "file_not_found"
        assert _call(module, "memory_get_with_context", ctx, "folder")["error"] == "file_not_found"

        # Existing regular files, including an empty one, keep the original.
        assert _call(module, "read_memory_with_context", ctx, "exists.md")["content"] == "ORIGINAL-READ"
        assert _call(module, "memory_get_with_context", ctx, "exists.md")["text"] == "ORIGINAL-GET"
        assert _call(module, "memory_get_with_context", ctx, "empty.md")["disabled"] is False

        # A sandbox/fs view that read the file outranks the host stat (which
        # sees no file here): the non-symptom success is forwarded unread.
        assert _call(module, "read_memory_with_context", ctx, "sandbox.md")["content"] == "REMOTE-READ"
        assert _call(module, "memory_get_with_context", ctx, "sandbox.md")["text"] == "REMOTE-GET"

        # Invalid path and unready manager/sys_operation keep upstream.
        assert _call(module, "read_memory_with_context", ctx, "invalid.md")["content"] == "ORIGINAL-READ"
        assert _call(module, "memory_get_with_context", ctx, "invalid.md")["text"] == "ORIGINAL-GET"
        down_read = _call(module, "read_memory_with_context", ctx, "manager-down.md")
        assert down_read["error"] == "Read failed, no available sys_operation."
        down_get = _call(module, "memory_get_with_context", ctx, "manager-down.md")
        assert down_get["disabled"] is True and down_get["error"] == "Memory manager not available"

        # A permission/stat failure is not FileNotFoundError: forward it.
        real_stat = patch_module.os.stat

        def denied(path, *args, **kwargs):
            if str(path).endswith("denied.md"):
                raise PermissionError(13, "Permission denied", str(path))
            return real_stat(path, *args, **kwargs)

        monkeypatch.setattr(patch_module.os, "stat", denied)
        denied_read = _call(module, "read_memory_with_context", ctx, "denied.md")
        assert denied_read["error"] == NONE_TYPE
        denied_get = _call(module, "memory_get_with_context", ctx, "denied.md")
        assert denied_get["disabled"] is False and denied_get["text"] == ""
    finally:
        sys.modules.pop(TARGET, None)
        for finder in list(sys.meta_path):
            if type(finder).__name__ == "_MemoryToolOpsFinder":
                sys.meta_path.remove(finder)


def test_apply_is_idempotent_and_a_missing_seam_is_a_no_op():
    patch_module = _fresh_patch_module()
    module = _stand_in_module()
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
