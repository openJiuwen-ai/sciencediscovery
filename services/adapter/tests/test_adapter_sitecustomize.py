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
"""The hook must load with the path shape the spawn scripts really use (#1692 review F9).

``sitecustomize`` is importable only because the adapter package *directory* is on
``PYTHONPATH``; the package name ``sciencediscovery_adapter`` is not on that path.
These cases build that shape with stand-ins for JiuwenSwarm and the engine, then
assert the hook applied the narrowing instead of dying on an import.
"""

import os
import subprocess
import sys
from pathlib import Path

import pytest

pytestmark = pytest.mark.science_tags(category='ut', os='linux', arch=('amd64', 'arm64'))

REPO_ROOT = Path(__file__).resolve().parents[3]
ADAPTER_PACKAGE = REPO_ROOT / "services" / "adapter" / "src" / "sciencediscovery_adapter"

ENGINE = '''\
from dataclasses import dataclass, field


@dataclass(frozen=True)
class Flags:
    has_compound_operators: bool = False
    has_pipeline: bool = False
    has_parameter_expansion: bool = False
    has_heredoc: bool = False
    has_subshell: bool = False
    has_command_group: bool = False
    has_command_substitution: bool = False
    has_process_substitution: bool = False
    has_input_redirection: bool = False
    has_output_redirection: bool = False
    operators: tuple[str, ...] = ()


@dataclass(frozen=True)
class Result:
    kind: str
    subcommands: tuple[str, ...] = ()
    flags: Flags = field(default_factory=Flags)


def _collect_tree_sitter_flags(root):
    return root


def parse_shell_for_permission(command):
    # The shape of the pinned engine for the #1692 pipeline: the expansion is
    # what makes it complex, and the early return skips stage collection.
    flags = _collect_tree_sitter_flags(
        Flags(has_pipeline=True, has_parameter_expansion=True, operators=("|",))
    )
    if flags.has_parameter_expansion:
        return Result("too_complex", (), flags)
    return Result("simple", ("Get-Process", "Select-Object"), flags)
'''


MEMORY_OPS = '''\
import os


def validate_memory_path(path, workspace):
    return (True, os.path.join(str(workspace.get_node_path("memory")), os.path.basename(path)))


async def read_memory_with_context(ctx, path, offset=None, limit=None):
    return {"success": True, "path": path, "content": ""}


async def memory_get_with_context(ctx, path, from_line=None, lines=None):
    return {"path": path, "text": "", "disabled": False}
'''

MEMORY_TOOLS = '''\
class ToolOutput:
    def __init__(self, success, data=None, error=None):
        self.success = success
        self.data = data
        self.error = error


class MemoryGetTool:
    def __init__(self, ctx):
        self._ctx = ctx

    async def invoke(self, inputs, **kwargs):
        from openjiuwen.core.memory.lite import memory_tool_ops

        result = await memory_tool_ops.memory_get_with_context(self._ctx, str(inputs.get("path")))
        return ToolOutput(success=not bool(result.get("disabled", False)), data=result, error=result.get("error"))


class ReadMemoryTool:
    def __init__(self, ctx):
        self._ctx = ctx

    async def invoke(self, inputs, **kwargs):
        from openjiuwen.core.memory.lite import memory_tool_ops

        result = await memory_tool_ops.read_memory_with_context(self._ctx, str(inputs.get("path")))
        return ToolOutput(success=bool(result.get("success", False)), data=result, error=result.get("error"))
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
    "openjiuwen/harness/__init__.py": "",
    "openjiuwen/harness/security/__init__.py": "",
    "openjiuwen/harness/security/permission_engine/__init__.py": "",
    "openjiuwen/harness/security/permission_engine/toolguard/__init__.py": "",
    "openjiuwen/harness/security/permission_engine/toolguard/shell_ast.py": ENGINE,
    "openjiuwen/core/__init__.py": "",
    "openjiuwen/core/memory/__init__.py": "",
    "openjiuwen/core/memory/lite/__init__.py": "",
    "openjiuwen/core/memory/lite/memory_tool_ops.py": MEMORY_OPS,
    "openjiuwen/harness/tools/__init__.py": "",
    "openjiuwen/harness/tools/memory.py": MEMORY_TOOLS,
}

SCRIPT = '''\
# What the interpreter does at startup; `-S` only keeps an installed adapter
# package off the path, it does not change the hook's own import.
import sitecustomize
import jiuwenswarm.server.runtime.agent_adapter.interface_deep as deep
from jiuwenswarm.server.runtime.mcp import call_timeout_patch
from openjiuwen.harness.security.permission_engine.toolguard import shell_ast

assert call_timeout_patch.applied, "the MCP timeout hook did not run"
result = shell_ast.parse_shell_for_permission("Get-Process | Select-Object")
assert result.kind == "simple", result.kind
assert result.subcommands == ("Get-Process", "Select-Object"), result.subcommands
from openjiuwen.core.memory.lite import memory_tool_ops

# The same startup hook must have wrapped both memory tools (#2135).
assert getattr(memory_tool_ops.read_memory_with_context, "__wrapped__", None) is not None, "memory hook did not run"
assert getattr(memory_tool_ops.memory_get_with_context, "__wrapped__", None) is not None, "memory hook did not run"
import memory_tools_patch

assert memory_tools_patch._PATCHED, "the memory patch module was not the one applied"
print("hook-applied")
'''


def _stub_tree(root: Path) -> Path:
    for name, body in STUB_FILES.items():
        path = root / name
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(body, encoding="utf-8")
    return root


def test_sitecustomize_loads_with_the_adapter_directory_on_the_path(tmp_path):
    stubs = _stub_tree(tmp_path / "stubs")
    env = {
        **os.environ,
        "SCIENCE_AGENT_JIUWENSWARM_BOOTSTRAP": "1",
        # The spawn scripts put the package directory itself on the path, not
        # its parent: that is the shape this case pins.
        "PYTHONPATH": os.pathsep.join([str(ADAPTER_PACKAGE), str(stubs)]),
    }
    # `-S` keeps the installed adapter package off the path: the product's
    # JiuwenSwarm process only has the package directory, and that is the shape
    # this case exists to hold. The run also starts outside the repository so
    # the working directory cannot supply the package either.
    completed = subprocess.run(
        [sys.executable, "-S", "-c", SCRIPT],
        capture_output=True,
        text=True,
        env=env,
        cwd=tmp_path,
        timeout=120,
    )
    assert completed.returncode == 0, completed.stderr[-2000:]
    assert "hook-applied" in completed.stdout
