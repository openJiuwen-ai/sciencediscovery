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
``;``-separated statements and variable expansions are ordinary structure: they do
not change which program runs.

This module narrows that verdict at the seam the engine resolves *at call time*:
``_collect_tree_sitter_flags``, which ``_parse_with_tree_sitter`` looks up on the
module for every command. Clearing the ordinary flags there lets the engine's own
success path run, so the result carries the stage list the policy layer needs.
Rebinding ``parse_shell_for_permission`` instead would be invisible to
``tool_policy``, which binds that function when it is imported (#1692 review F2);
fabricating a ``simple`` verdict would carry no subcommands and still ask
(#1692 review F3).

Variable expansion is treated as ordinary here by the owner's decision of
2026-12-04: the reported PowerShell pipelines read ``$_``, and a bash grammar
cannot tell that apart from a program chosen by a variable. The wider allowance
is recorded in the reference pages and in ``jiuwen_swarm/README.md``.

Applied once at interpreter start from ``sitecustomize`` (the same hook that
installs the MCP call-timeout patch), before any tool call can run.
"""
from __future__ import annotations

import dataclasses
import logging
from typing import Any

logger = logging.getLogger(__name__)

_PATCHED = False

#: Structures that still deserve ``too_complex``: they can change which program
#: runs or where its output goes. Real heredocs are here too: a PowerShell
#: here-string is already ``simple`` on the pinned engine, so nothing needs to be
#: relaxed for it.
_KEEP_COMPLEX = (
    "has_input_redirection",
    "has_output_redirection",
    "has_command_substitution",
    "has_process_substitution",
    "has_heredoc",
    "has_subshell",
    "has_command_group",
)

#: Operators that keep a command complex even next to an expansion: ``&&``,
#: ``||``, ``&`` and ``|&`` short-circuit, run in the background or merge stderr,
#: so they block the relaxation (#1692 review F5). ``;`` is not special and
#: never produces ``too_complex`` on its own.
_EXTRA_COMPOUND_OPERATORS = frozenset({"&&", "||", "&", "|&"})


def _only_ordinary_structure(flags: Any) -> bool:
    """Whether this command's only complexity is the one flag a downgrade clears.

    The engine's ``too_complex`` set is command substitution, process
    substitution, parameter expansion, heredoc, subshell and command group; of
    those this module keeps all but the expansion, and the compound operators
    above block it. Pipes and ``;`` never reach that verdict, so qualifying on
    them would only under-report structure and log a downgrade that never
    happened (#1692 reviews F10, F12).
    """
    if any(bool(getattr(flags, name, False)) for name in _KEEP_COMPLEX):
        return False
    operators = tuple(getattr(flags, "operators", ()) or ())
    if any(operator in _EXTRA_COMPOUND_OPERATORS for operator in operators):
        return False
    return bool(getattr(flags, "has_parameter_expansion", False))


def _relaxed(flags: Any) -> Any:
    """Clear the one flag that made the command complex, and nothing else.

    The other flags describe the command and are left as the engine reported
    them; a shape change (a plain object instead of the engine's dataclass)
    leaves the verdict alone rather than raising out of the parse.
    """
    try:
        return dataclasses.replace(flags, has_parameter_expansion=False)
    except TypeError:
        logger.warning("[PermissionEngine] permission.shell_ast.patch_shape_changed")
        return flags


def apply_shell_structure_patch() -> None:
    """Downgrade ``too_complex`` for ordinary structure. Idempotent."""
    global _PATCHED
    if _PATCHED:
        return
    try:
        from openjiuwen.harness.security.permission_engine.toolguard import shell_ast
    except ImportError:  # a runtime without the permission engine
        return

    original = getattr(shell_ast, "_collect_tree_sitter_flags", None)
    if original is None:
        # The engine changed shape. Never guess: leave its verdicts alone and
        # say so, so the missing narrowing is visible in the log.
        logger.warning("[PermissionEngine] permission.shell_ast.patch_seam_missing")
        _PATCHED = True
        return

    def _collect_tree_sitter_flags(root: Any) -> Any:
        flags = original(root)
        if not _only_ordinary_structure(flags):
            return flags
        logger.info(
            "[PermissionEngine] permission.shell_ast.downgraded operators=%s",
            getattr(flags, "operators", ()),
        )
        return _relaxed(flags)

    shell_ast._collect_tree_sitter_flags = _collect_tree_sitter_flags
    _PATCHED = True
