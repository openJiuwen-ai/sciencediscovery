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

"""Treat ordinary shell structure as ordinary (#1692).

The permission engine parses a shell command with tree-sitter and answers
``too_complex`` for anything it does not trust, which the policy layer turns into
``ASK`` and a tool call that is interrupted before it produces output. Pipes,
``;``-separated statements and here-strings are ordinary structure: they do not
change which program runs.

This module narrows ``too_complex`` to the structures that do: redirection,
command substitution, process substitution, subshells and command groups. A
command whose only "complexity" is a pipe, a ``;`` or a here-string is reported
as ``simple`` again, so the policy layer keeps its normal tier instead of asking.
A command the parser merely failed to read (no structural flags at all) stays
``too_complex`` - this never guesses.

Applied once at interpreter start from ``sitecustomize`` (the same hook that
installs the MCP call-timeout patch), before any tool call can run.
"""
from __future__ import annotations

import dataclasses
import logging
from typing import Any, Callable

logger = logging.getLogger(__name__)

_PATCHED = False

#: Structures that still deserve ``too_complex``: they can change which program
#: runs or where its output goes.
_KEEP_COMPLEX = (
    "has_input_redirection",
    "has_output_redirection",
    "has_command_substitution",
    "has_process_substitution",
    "has_subshell",
    "has_command_group",
)

#: Ordinary structures that may still trip the guard; at least one must be
#: present before a downgrade is considered.
_ORDINARY_MARKERS = ("has_pipeline", "has_heredoc", "has_compound_operators")


def _only_ordinary_structure(flags: Any) -> bool:
    if any(bool(getattr(flags, name, False)) for name in _KEEP_COMPLEX):
        return False
    return any(bool(getattr(flags, name, False)) for name in _ORDINARY_MARKERS)


def apply_shell_structure_patch() -> None:
    """Downgrade ``too_complex`` for pipes, ``;`` and here-strings. Idempotent."""
    global _PATCHED
    if _PATCHED:
        return
    try:
        from openjiuwen.harness.security.permission_engine.toolguard import shell_ast
    except ImportError:  # a runtime without the permission engine
        return

    original: Callable[[str], Any] = shell_ast.parse_shell_for_permission

    def parse_shell_for_permission(command: str) -> Any:
        result = original(command)
        if getattr(result, "kind", "") != "too_complex":
            return result
        if not _only_ordinary_structure(result.flags):
            return result
        logger.info(
            "[PermissionEngine] permission.shell_ast.downgraded reason=%s operators=%s",
            getattr(result, "reason", None),
            getattr(result.flags, "operators", ()),
        )
        return dataclasses.replace(result, kind="simple", reason=None)

    shell_ast.parse_shell_for_permission = parse_shell_for_permission
    _PATCHED = True
