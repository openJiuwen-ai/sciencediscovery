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
"""A missing memory file must answer the same way from both memory tools (#2135).

On the pinned engine ``read_memory`` reaches ``read_result.data.content`` on a
``None`` payload and returns the Python message, while ``memory_get`` returns an
empty body with no error at all. These cases build stand-ins with that exact
shape - both tools resolving ``memory_tool_ops`` on the module for every call -
and pin the contract: the same ``file_not_found`` from both, a working read when
the file exists, and nothing invented when the engine changes shape.
"""

import asyncio
import importlib
import logging
import os
import sys
import types
from pathlib import Path

import pytest

pytestmark = pytest.mark.science_tags(category='ut', os='linux', arch=('amd64', 'arm64'))

CORE = "openjiuwen.core"
LITE = f"{CORE}.memory.lite"
OPS = f"{LITE}.memory_tool_ops"
TOOLS = "openjiuwen.harness.tools.memory"

PATCH_MODULES = (
    "memory_tools_patch",
    "sciencediscovery_adapter.memory_tools_patch",
)


class _ReadData:
    def __init__(self, content: str) -> None:
        self.content = content


class _ReadResult:
    """The engine's read result: ``data`` is ``None`` when the file is not there."""

    def __init__(self, data) -> None:
        self.data = data


class Workspace:
    """Just enough workspace for the engine's own path resolution."""

    def __init__(self, memory_dir: Path) -> None:
        self._memory_dir = memory_dir

    def get_node_path(self, name: str) -> str:
        return str(self._memory_dir)

    def get_directory(self, name: str) -> str:
        return ""


class Ctx:
    def __init__(self, memory_dir: Path) -> None:
        self.workspace = Workspace(memory_dir)


class ToolOutput:
    """The pinned harness model: mutable, with ``success`` as its own field."""

    def __init__(self, success: bool, data=None, error=None) -> None:
        self.success = success
        self.data = data
        self.error = error


def _link_packages() -> None:
    """Give every stand-in package its children, the way an import would."""
    for name in ("openjiuwen", CORE, f"{CORE}.memory", LITE, "openjiuwen.harness", "openjiuwen.harness.tools"):
        module = types.ModuleType(name)
        module.__path__ = []
        sys.modules[name] = module
    sys.modules["openjiuwen"].core = sys.modules[CORE]
    sys.modules[CORE].memory = sys.modules[f"{CORE}.memory"]
    sys.modules[f"{CORE}.memory"].lite = sys.modules[LITE]
    sys.modules["openjiuwen"].harness = sys.modules["openjiuwen.harness"]
    sys.modules["openjiuwen.harness"].tools = sys.modules["openjiuwen.harness.tools"]


def _build_engine() -> tuple[types.ModuleType, types.ModuleType]:
    """Register the two modules the tools resolve on, with the pinned behaviour."""
    _link_packages()

    ops = types.ModuleType(OPS)

    def validate_memory_path(path: str, workspace):
        if workspace is None:
            return (False, "Workspace not initialized")
        if ".." in path or path.startswith("/"):
            return (False, "Invalid path: directory traversal not allowed")
        return (True, os.path.join(str(workspace.get_node_path("memory")), os.path.basename(path)))

    async def read_memory_with_context(ctx, path, offset=None, limit=None):
        workspace = ctx.workspace if ctx else None
        if workspace is None:
            return {"success": False, "path": path, "content": "", "error": "Workspace not initialized"}
        ok, resolved = validate_memory_path(path, workspace)
        if not ok:
            return {"success": False, "path": path, "content": "", "error": resolved}
        try:
            # The pinned engine reads `data.content` without a None check, so a
            # missing file surfaces as an AttributeError string (#2135).
            payload = _ReadData(Path(resolved).read_text(encoding="utf-8")) if os.path.isfile(resolved) else None
            line_list = (_ReadResult(payload).data.content or "").split("\n")
            return {"success": True, "path": resolved, "content": "\n".join(line_list), "totalLines": len(line_list)}
        except Exception as error:  # noqa: BLE001 - the shape being replaced
            return {"success": False, "path": path, "content": "", "error": str(error)}

    async def memory_get_with_context(ctx, path, from_line=None, lines=None):
        workspace = ctx.workspace if ctx else None
        if workspace is None:
            return {"path": path, "text": "", "disabled": True, "error": "Workspace not initialized"}
        ok, resolved = validate_memory_path(path, workspace)
        if not ok:
            return {"path": path, "text": "", "disabled": True, "error": resolved}
        if not os.path.isfile(resolved):
            # The pinned engine returns the empty frame with no error and no
            # `success` key, which the tool maps to `success=True`.
            return {"path": resolved, "text": "", "totalLines": 0, "fromLine": 1, "toLine": 0, "disabled": False}
        text = Path(resolved).read_text(encoding="utf-8")
        count = len(text.split("\n"))
        return {"path": resolved, "text": text, "totalLines": count, "fromLine": 1, "toLine": count, "disabled": False}

    ops.validate_memory_path = validate_memory_path
    ops.read_memory_with_context = read_memory_with_context
    ops.memory_get_with_context = memory_get_with_context
    sys.modules[OPS] = ops
    sys.modules[LITE].memory_tool_ops = ops

    tools = types.ModuleType(TOOLS)

    class MemoryGetTool:
        def __init__(self, ctx) -> None:
            self._ctx = ctx

        async def invoke(self, inputs, **kwargs):
            result = await sys.modules[OPS].memory_get_with_context(self._ctx, str(inputs.get("path")))
            disabled = bool(result.get("disabled", False))
            return ToolOutput(success=not disabled, data=result, error=result.get("error"))

    class ReadMemoryTool:
        def __init__(self, ctx) -> None:
            self._ctx = ctx

        async def invoke(self, inputs, **kwargs):
            result = await sys.modules[OPS].read_memory_with_context(self._ctx, str(inputs.get("path")))
            return ToolOutput(success=bool(result.get("success", False)), data=result, error=result.get("error"))

    tools.ToolOutput = ToolOutput
    tools.MemoryGetTool = MemoryGetTool
    tools.ReadMemoryTool = ReadMemoryTool
    sys.modules[TOOLS] = tools
    sys.modules["openjiuwen.harness.tools"].memory = tools
    return ops, tools


@pytest.fixture()
def patch_module():
    """A fresh copy of the patch module, with its one-shot latch reset."""
    for name in list(sys.modules):
        if name in PATCH_MODULES:
            sys.modules.pop(name, None)
    _build_engine()
    for name in PATCH_MODULES:
        sys.modules.pop(name, None)
    return importlib.import_module("sciencediscovery_adapter.memory_tools_patch")


def test_the_pinned_engine_really_disagrees_about_a_missing_file(patch_module, tmp_path):
    """The defect this patch answers, reproduced without the patch."""
    memory_dir = tmp_path / "memory"
    memory_dir.mkdir()
    ctx = Ctx(memory_dir)
    ops = sys.modules[OPS]
    tools = sys.modules[TOOLS]

    read = asyncio.run(ops.read_memory_with_context(ctx, "__nonexistent_probe__.md"))
    get = asyncio.run(ops.memory_get_with_context(ctx, "__nonexistent_probe__.md"))
    get_tool = asyncio.run(tools.MemoryGetTool(ctx).invoke({"path": "__nonexistent_probe__.md"}))

    # The engine's own answer: a Python message on one side, an empty success on
    # the other. Nothing names the file as missing.
    assert "NoneType" in str(read.get("error")), read
    assert "file_not_found" not in str(read.get("error"))
    assert get.get("error") is None
    assert get_tool.success is True, get_tool.data


def test_both_tools_answer_a_missing_file_with_one_structured_error(patch_module, tmp_path):
    memory_dir = tmp_path / "memory"
    memory_dir.mkdir()
    ctx = Ctx(memory_dir)
    patch_module.apply_memory_tools_patch()

    ops = sys.modules[OPS]
    tools = sys.modules[TOOLS]

    read = asyncio.run(ops.read_memory_with_context(ctx, "__nonexistent_probe__.md"))
    get = asyncio.run(ops.memory_get_with_context(ctx, "__nonexistent_probe__.md"))
    assert read.get("success") is False and read.get("error") == "file_not_found", read
    assert get.get("success") is False and get.get("error") == "file_not_found", get
    assert read.get("path") == "__nonexistent_probe__.md"
    assert get.get("path") == "__nonexistent_probe__.md"

    read_tool = asyncio.run(tools.ReadMemoryTool(ctx).invoke({"path": "__nonexistent_probe__.md"}))
    get_tool = asyncio.run(tools.MemoryGetTool(ctx).invoke({"path": "__nonexistent_probe__.md"}))
    assert read_tool.success is False and read_tool.error == "file_not_found", read_tool.data
    assert get_tool.success is False and get_tool.error == "file_not_found", get_tool.data
    # The payload still names the path the agent asked about.
    assert get_tool.data.get("path") == "__nonexistent_probe__.md"


def test_an_existing_file_still_reads_from_both_tools(patch_module, tmp_path):
    memory_dir = tmp_path / "memory"
    memory_dir.mkdir()
    (memory_dir / "MEMORY.md").write_text("第一行\nsecond line\n", encoding="utf-8")
    ctx = Ctx(memory_dir)
    patch_module.apply_memory_tools_patch()

    ops = sys.modules[OPS]
    tools = sys.modules[TOOLS]

    read = asyncio.run(ops.read_memory_with_context(ctx, "MEMORY.md"))
    get = asyncio.run(ops.memory_get_with_context(ctx, "MEMORY.md"))
    assert read.get("success") is True and read.get("content") == "第一行\nsecond line\n", read
    assert get.get("text") == "第一行\nsecond line\n" and get.get("error") is None, get

    read_tool = asyncio.run(tools.ReadMemoryTool(ctx).invoke({"path": "MEMORY.md"}))
    get_tool = asyncio.run(tools.MemoryGetTool(ctx).invoke({"path": "MEMORY.md"}))
    assert read_tool.success is True and read_tool.error is None, read_tool.data
    assert get_tool.success is True and get_tool.error is None, get_tool.data


def test_a_path_outside_the_memory_directory_keeps_the_engines_refusal(patch_module, tmp_path):
    memory_dir = tmp_path / "memory"
    memory_dir.mkdir()
    ctx = Ctx(memory_dir)
    patch_module.apply_memory_tools_patch()

    read = asyncio.run(sys.modules[OPS].read_memory_with_context(ctx, "../escape.md"))
    # Not "missing": the engine refuses the path itself, and that message stays.
    assert read.get("success") is False
    assert read.get("error") != "file_not_found", read


def test_the_patch_is_idempotent_and_a_missing_seam_is_a_no_op(patch_module, monkeypatch, caplog):
    patch_module.apply_memory_tools_patch()
    first = sys.modules[OPS].read_memory_with_context
    patch_module.apply_memory_tools_patch()
    assert sys.modules[OPS].read_memory_with_context is first

    # The fixture also binds the module on the package, so a None entry in
    # sys.modules does not make the import fail; remove the two functions the
    # seam is made of instead (review F4).
    ops = sys.modules[OPS]
    monkeypatch.setattr(ops, "read_memory_with_context", None, raising=False)
    monkeypatch.setattr(ops, "memory_get_with_context", None, raising=False)
    patch_module._PATCHED = False
    with caplog.at_level(logging.WARNING):
        patch_module.apply_memory_tools_patch()
    assert patch_module._PATCHED is True
    assert ops.read_memory_with_context is None, "a missing seam must not be replaced"
    assert "patch_seam_missing" in caplog.text, caplog.text


def test_a_stat_failure_that_is_not_enoent_is_not_a_missing_file(patch_module, tmp_path, monkeypatch):
    memory_dir = tmp_path / "memory"
    memory_dir.mkdir()
    (memory_dir / "MEMORY.md").write_text("x", encoding="utf-8")
    ctx = Ctx(memory_dir)
    patch_module.apply_memory_tools_patch()

    def deny(path, *args, **kwargs):
        raise PermissionError(13, "Permission denied", str(path))

    monkeypatch.setattr(os, "stat", deny)
    read = asyncio.run(sys.modules[OPS].read_memory_with_context(ctx, "MEMORY.md"))
    assert read.get("error") != "file_not_found", read


def test_an_engine_refusal_wins_over_the_missing_file_answer(patch_module, tmp_path):
    memory_dir = tmp_path / "memory"
    memory_dir.mkdir()
    ctx = Ctx(memory_dir)
    # The pinned engine refuses before it reads when the context has no
    # sys_operation; that message must survive even though the file is absent.
    ctx.sys_operation = None
    patch_module.apply_memory_tools_patch()
    read = asyncio.run(sys.modules[OPS].read_memory_with_context(ctx, "GONE.md"))
    assert read.get("error") != "file_not_found", read
