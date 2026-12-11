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

"""Answer a missing memory file with one structured error (#2135).

The two memory tools disagree about a file that does not exist. ``read_memory``
reaches ``read_result.data.content`` on a ``None`` payload and hands the caller
the Python message ``'NoneType' object has no attribute 'content'``;
``memory_get`` returns ``success=True`` with an empty body. Neither says "this
file is not there", so an agent cannot tell a missing file from a broken tool
(#2135).

Both tools resolve ``memory_tool_ops.read_memory_with_context`` and
``memory_get_with_context`` on the module for every call, so wrapping those two
functions is the seam both of them see. The existence check resolves the path
through the engine's own ``validate_memory_path`` first, so a path outside the
memory directory still takes the engine's refusal, and then asks the filesystem
about the resolved memory file.

``memory_get``'s tool wrapper derives its success from ``disabled`` rather than
the payload, so its ``invoke`` is wrapped as well: when the payload carries the
missing-file answer, the tool reports ``success=False`` and keeps the same
structured error. Nothing else about either tool changes.

Installed at interpreter start from ``sitecustomize`` (the hook that also
installs the MCP timeout and shell-structure patches), before any tool call can
run.
"""
from __future__ import annotations

import functools
import logging
import os
from typing import Any

logger = logging.getLogger(__name__)

_MISSING = "file_not_found"

_PATCHED = False


def _resolved_memory_path(ctx: Any, path: str) -> str | None:
    """The engine's own resolution of ``path``, or ``None`` when it refuses it."""
    workspace = getattr(ctx, "workspace", None)
    if workspace is None:
        return None
    from openjiuwen.core.memory.lite import memory_tool_ops

    validate = getattr(memory_tool_ops, "validate_memory_path", None)
    if validate is None:
        return None
    try:
        ok, resolved = validate(path, workspace)
    except Exception:  # noqa: BLE001 - a resolution error is the engine's to report
        return None
    return str(resolved) if ok else None


def _missing_stat(ctx: Any, path: str) -> bool:
    """Whether ``path`` resolves into the memory directory and its file is gone.

    Only ``ENOENT``/``ENOTDIR`` mean "not there": any other ``stat`` failure (a
    permission error, an unreadable mount, an I/O error) is not evidence that the
    file does not exist, and a directory is not a missing file either (review F2).
    """
    resolved = _resolved_memory_path(ctx, path)
    if resolved is None:
        return False
    try:
        os.stat(resolved)
    except FileNotFoundError:
        return True
    except NotADirectoryError:
        return True
    except OSError:
        return False
    return False


def _missing_read(path: str) -> dict[str, Any]:
    """The ``read_memory`` answer: same keys as the engine's own success shape."""
    return {"success": False, "path": path, "content": "", "error": _MISSING}


def _missing_get(path: str) -> dict[str, Any]:
    """The ``memory_get`` answer, carrying the explicit success flag as well."""
    return {
        "path": path,
        "text": "",
        "totalLines": 0,
        "fromLine": 1,
        "toLine": 0,
        "disabled": False,
        "success": False,
        "error": _MISSING,
    }


def _patch_tool_classes(tools_module: Any) -> None:
    """Make ``memory_get``'s tool report the structured answer as a failure.

    ``MemoryGetTool.invoke`` computes ``success = not disabled`` from the payload
    instead of reading a ``success`` key, so the ops-level answer alone would
    still surface as ``success=True``. Only the missing-file payload is touched;
    every other result keeps the engine's own mapping.
    """
    cls = getattr(tools_module, "MemoryGetTool", None)
    original = getattr(cls, "invoke", None) if cls is not None else None
    if original is None:
        logger.warning("[MemoryTools] memory.tools.patch_seam_missing")
        return
    if getattr(original, "_memory_file_not_found", False):
        return

    @functools.wraps(original)
    async def invoke(self: Any, inputs: dict[str, Any], **kwargs: Any) -> Any:
        output = await original(self, inputs, **kwargs)
        data = getattr(output, "data", None)
        if isinstance(data, dict) and data.get("error") == _MISSING:
            output.success = False
        return output

    invoke._memory_file_not_found = True  # type: ignore[attr-defined]
    cls.invoke = invoke


def apply_memory_tools_patch() -> None:
    """Report a missing memory file the same way from both tools. Idempotent."""
    global _PATCHED
    if _PATCHED:
        return
    try:
        from openjiuwen.core.memory.lite import memory_tool_ops
        from openjiuwen.harness.tools import memory as memory_tools
    except ImportError:  # a runtime without the memory tools
        return

    original_read = getattr(memory_tool_ops, "read_memory_with_context", None)
    original_get = getattr(memory_tool_ops, "memory_get_with_context", None)
    if original_read is None or original_get is None:
        # The engine changed shape. Never guess: leave both tools alone and say
        # so, so the missing structure is visible in the log.
        logger.warning("[MemoryTools] memory.tools.patch_seam_missing")
        _PATCHED = True
        return

    @functools.wraps(original_read)
    async def read_memory_with_context(ctx: Any, path: str, offset: Any = None, limit: Any = None) -> dict[str, Any]:
        # The engine answers first: its own refusals (no sys_operation, a path it
        # will not serve) must keep their exact message, so the missing-file
        # answer is only substituted for the engine's unusable result (review F1).
        try:
            result = await original_read(ctx, path, offset=offset, limit=limit)
        except Exception:  # noqa: BLE001 - the engine's crash on a missing file
            if hasattr(ctx, "sys_operation") and ctx.sys_operation is not None and _missing_stat(ctx, path):
                logger.info("[MemoryTools] memory.read.file_not_found")
                return _missing_read(path)
            raise
        if hasattr(ctx, "sys_operation") and ctx.sys_operation is None:
            return result
        if not _missing_stat(ctx, path):
            return result
        # The engine's own refusals (path, workspace, sys_operation) have already
        # returned above or made `_missing_stat` false; what is left is the broken
        # payload this patch replaces.
        logger.info("[MemoryTools] memory.read.file_not_found")
        return _missing_read(path)

    @functools.wraps(original_get)
    async def memory_get_with_context(
        ctx: Any, path: str, from_line: Any = None, lines: Any = None
    ) -> dict[str, Any]:
        result = await original_get(ctx, path, from_line=from_line, lines=lines)
        # ``disabled`` carries the engine's "memory manager not available" refusal.
        if isinstance(result, dict) and result.get("disabled"):
            return result
        if not _missing_stat(ctx, path):
            return result
        logger.info("[MemoryTools] memory.get.file_not_found")
        return _missing_get(path)

    memory_tool_ops.read_memory_with_context = read_memory_with_context
    memory_tool_ops.memory_get_with_context = memory_get_with_context
    _rebind_agent_teams_toolkit(read_memory_with_context, memory_get_with_context)
    _patch_tool_classes(memory_tools)
    _PATCHED = True


def _rebind_agent_teams_toolkit(read_fn: Any, get_fn: Any) -> None:
    """The agent-teams toolkit imports both names at module import time.

    Rebinding the module attributes after the fact does not reach names that were
    already bound, so the toolkit is imported here (before it can be used) and its
    two references are pointed at the wrappers (review F5). A runtime without the
    toolkit, or an import that fails, is left alone.
    """
    try:
        from openjiuwen.agent_teams.memory import member_memory_toolkit as toolkit
    except Exception:  # noqa: BLE001 - an optional surface
        return
    if getattr(toolkit, "read_memory_with_context", None) is not None:
        toolkit.read_memory_with_context = read_fn
    if getattr(toolkit, "memory_get_with_context", None) is not None:
        toolkit.memory_get_with_context = get_fn
