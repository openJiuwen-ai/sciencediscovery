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

"""Report a missing memory file as ``file_not_found`` instead of leaking (#2135).

On the pinned ``openjiuwen`` (0.1.17), a path that passes
``validate_memory_path`` but names no file produces two different wrong
answers:

* ``read_memory_with_context`` dereferences ``read_result.data.content`` while
  the failed filesystem read returned ``data=None``; its own ``except`` turns
  that into ``success=False, error="'NoneType' object has no attribute
  'content'"``.
* ``memory_get_with_context`` goes through ``manager.read_file``, which maps
  the same failed read to an empty string, so the tool answers
  ``success=true`` with empty text.

The harness tools (``openjiuwen.harness.tools.memory``) map ``success`` for
``ReadMemoryTool`` and ``disabled`` for ``MemoryGetTool``; both therefore emit
the two different wrong results.

This module wraps the two operations at the seam the tools resolve at call
time - the module attributes ``read_memory_with_context`` and
``memory_get_with_context`` - and returns one structured answer for a valid
path with no file: ``success=False, error="file_not_found"``. ``memory_get``
also carries ``disabled=True`` so the existing tool mapping reaches the same
answer.

The decision is deliberately made *after* the original function runs: the
wrapper only reacts to the upstream defect symptom (``read_memory``'s
exact ``'NoneType' object has no attribute 'content'`` error, or
``memory_get``'s empty-text success) and then confirms absence with
``os.stat``. Only ``FileNotFoundError`` (or an existing non-regular file)
counts as absent; any other stat failure - permissions, a missing parent, a
sandbox mount error - forwards the original answer. Readiness is therefore
upstream: a missing ``sys_operation`` or manager returns its own error before
the symptom can appear, and a sandbox filesystem that can read the file
returns its content instead of being overridden by a host-side check.

The wrapper is installed lazily. Importing ``openjiuwen.core.memory.lite`` at
interpreter start drags the whole memory/embedding stack onto the cold-start
path, so ``sitecustomize`` only arms a meta-path finder after
``interface_deep`` loads; the finder wraps the loader of the memory module when
(the first time) application code imports it. This is the same seam as
``shell_structure_patch`` and edits no wheel file.

Only processes started with ``SCIENCE_AGENT_JIUWENSWARM_BOOTSTRAP=1`` install
this hook. The frozen PyInstaller JiuwenSwarm entry does not run this
``sitecustomize``; it stays on the upstream behaviour until the upstream fix
is released. The rule and its measurements are in
``docs/en/reference/memory-file-not-found.md`` and
``docs/zh/reference/memory-file-not-found.md``.
"""
from __future__ import annotations

import functools
import importlib.abc
import importlib.machinery
import logging
import os
import stat
import sys
from types import ModuleType
from typing import Any

logger = logging.getLogger(__name__)

_TARGET = "openjiuwen.core.memory.lite.memory_tool_ops"
_ERROR = "file_not_found"
_MARKER = "_sciencediscovery_memory_file_not_found_patch"
_NONE_TYPE_CONTENT_ERROR = "'NoneType' object has no attribute 'content'"

_PATCHED = False


def _missing_file_path(module: ModuleType, ctx: Any, path: Any) -> str | None:
    """Return the resolved path when the stat proves it is not a regular file.

    Called only after the original function produced the upstream defect
    symptom. ``None`` means "do not normalise": an invalid path, an existing
    regular file, or any stat failure other than ``FileNotFoundError`` (for
    example a permission error) keeps the original answer.
    """
    workspace = getattr(ctx, "workspace", None)
    if workspace is None:
        return None
    try:
        candidate = str(path)
    except Exception:
        return None
    if not candidate:
        return None
    try:
        is_valid, resolved = module.validate_memory_path(candidate, workspace)
    except Exception:
        return None
    if not is_valid or not resolved:
        return None
    try:
        info = os.stat(resolved)
    except FileNotFoundError:
        return str(resolved)
    except (OSError, TypeError, ValueError):
        # Permission/transport/sandbox failure: the upstream function already
        # produced its answer, and that answer is not ours to rewrite.
        return None
    # A directory or other non-regular entry is not a readable memory file.
    return None if stat.S_ISREG(info.st_mode) else str(resolved)


def _read_has_the_none_type_defect(result: Any) -> bool:
    return (
        isinstance(result, dict)
        and result.get("success") is False
        and result.get("error") == _NONE_TYPE_CONTENT_ERROR
    )


def _get_has_the_empty_success_defect(result: Any) -> bool:
    return (
        isinstance(result, dict)
        and result.get("disabled") is False
        and "text" in result
        and "totalLines" in result
        and result.get("text") == ""
        and result.get("totalLines") == 0
    )


def _wrap_read_memory(module: ModuleType, original: Any) -> Any:
    @functools.wraps(original)
    async def read_memory_with_context(ctx, path, offset=None, limit=None):
        result = await original(ctx, path, offset=offset, limit=limit)
        if _read_has_the_none_type_defect(result):
            missing = _missing_file_path(module, ctx, path)
            if missing is not None:
                logger.info(
                    "[MemoryTools] memory.file_not_found tool=read_memory path=%s",
                    missing,
                )
                return {
                    "success": False,
                    "path": missing,
                    "content": "",
                    "error": _ERROR,
                }
        return result

    setattr(read_memory_with_context, _MARKER, True)
    return read_memory_with_context


def _wrap_memory_get(module: ModuleType, original: Any) -> Any:
    @functools.wraps(original)
    async def memory_get_with_context(ctx, path, from_line=None, lines=None):
        result = await original(ctx, path, from_line=from_line, lines=lines)
        if _get_has_the_empty_success_defect(result):
            missing = _missing_file_path(module, ctx, path)
            if missing is not None:
                logger.info(
                    "[MemoryTools] memory.file_not_found tool=memory_get path=%s",
                    missing,
                )
                return {
                    "success": False,
                    "path": missing,
                    "text": "",
                    "disabled": True,
                    "error": _ERROR,
                }
        return result

    setattr(memory_get_with_context, _MARKER, True)
    return memory_get_with_context


def _patch_module(module: ModuleType) -> None:
    validate = getattr(module, "validate_memory_path", None)
    read_memory = getattr(module, "read_memory_with_context", None)
    memory_get = getattr(module, "memory_get_with_context", None)
    if not callable(validate) or not callable(read_memory) or not callable(memory_get):
        # The upstream changed shape. Never guess: leave it alone and say so,
        # so the missing normalisation is visible in the log.
        logger.warning("[MemoryTools] memory.file_not_found.patch_seam_missing")
        return
    if not getattr(read_memory, _MARKER, False):
        # The harness module holds the module object and reads the attribute on
        # every call, so rebinding the module attribute is the seam that sees
        # the wrapper.
        module.read_memory_with_context = _wrap_read_memory(module, read_memory)
    if not getattr(memory_get, _MARKER, False):
        module.memory_get_with_context = _wrap_memory_get(module, memory_get)


class _PatchAfterImportLoader(importlib.abc.Loader):
    def __init__(self, wrapped: importlib.abc.Loader) -> None:
        self._wrapped = wrapped

    def create_module(self, spec: Any) -> ModuleType | None:
        create = getattr(self._wrapped, "create_module", None)
        return create(spec) if create else None

    def exec_module(self, module: ModuleType) -> None:
        self._wrapped.exec_module(module)
        _patch_module(module)


class _MemoryToolOpsFinder(importlib.abc.MetaPathFinder):
    """Wrap the memory module's loader the first time it is imported."""

    def find_spec(self, fullname: str, path: Any, target: ModuleType | None = None):
        if fullname != _TARGET:
            return None
        # PathFinder bypasses sys.meta_path, so resolving the real loader does
        # not recurse into this finder. Remove the one-shot hook once claimed.
        try:
            sys.meta_path.remove(self)
        except ValueError:
            pass
        spec = importlib.machinery.PathFinder.find_spec(fullname, path, target)
        if spec is None or spec.loader is None:
            logger.warning("[MemoryTools] memory.file_not_found.patch_seam_missing")
            return None
        spec.loader = _PatchAfterImportLoader(spec.loader)
        return spec


def apply_memory_file_not_found_patch() -> None:
    """Install the missing-file normalisation once. Idempotent."""
    global _PATCHED
    if _PATCHED:
        return
    module = sys.modules.get(_TARGET)
    if module is not None:
        _patch_module(module)
        _PATCHED = True
        return
    # Do not import the memory package here: that would move its cold-start
    # cost onto the JiuwenSwarm listen path. Arm a finder instead.
    sys.meta_path.insert(0, _MemoryToolOpsFinder())
    _PATCHED = True
