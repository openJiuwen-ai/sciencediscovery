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
"""The seam must be one the policy layer sees, and only ordinary structure may cross it (#1692).

The engine binds ``parse_shell_for_permission`` into ``tool_policy`` when that
module is imported, so rebinding the function afterwards changes nothing. These
cases build a stand-in engine with the same shape - a module-level
``_collect_tree_sitter_flags`` that the parse resolves on every call, and a
``tool_policy`` that bound the parse before the patch ran - and pin both the
working seam and the band of structures the patch relaxes.
"""

import dataclasses
import importlib
import sys
import types

import pytest

pytestmark = pytest.mark.science_tags(category='ut', os='linux', arch=('amd64', 'arm64'))

PACKAGE = "openjiuwen.harness.security.permission_engine.toolguard"
SHELL_AST = f"{PACKAGE}.shell_ast"
TOOL_POLICY = f"{PACKAGE}.tool_policy"

#: What the engine's parse treats as too complex before it collects stages.
EARLY_COMPLEX = (
    "has_command_substitution",
    "has_process_substitution",
    "has_parameter_expansion",
    "has_heredoc",
    "has_subshell",
    "has_command_group",
)


@dataclasses.dataclass(frozen=True)
class Flags:
    has_compound_operators: bool = False
    has_pipeline: bool = False
    has_subshell: bool = False
    has_command_group: bool = False
    has_command_substitution: bool = False
    has_process_substitution: bool = False
    has_parameter_expansion: bool = False
    has_heredoc: bool = False
    has_input_redirection: bool = False
    has_output_redirection: bool = False
    operators: tuple[str, ...] = ()


@dataclasses.dataclass(frozen=True)
class Result:
    kind: str
    subcommands: tuple[str, ...] = ()
    flags: Flags = dataclasses.field(default_factory=Flags)
    reason: str | None = None


def _build_engine(flags: Flags) -> types.ModuleType:
    """Register a stand-in engine modules on the engine's import path."""
    for name in ("openjiuwen", "openjiuwen.harness", "openjiuwen.harness.security",
                 "openjiuwen.harness.security.permission_engine", PACKAGE):
        module = types.ModuleType(name)
        module.__path__ = []
        sys.modules[name] = module
    sys.modules["openjiuwen"].harness = sys.modules["openjiuwen.harness"]
    sys.modules["openjiuwen.harness"].security = sys.modules["openjiuwen.harness.security"]
    sys.modules["openjiuwen.harness.security"].permission_engine = sys.modules[
        "openjiuwen.harness.security.permission_engine"]
    sys.modules["openjiuwen.harness.security.permission_engine"].toolguard = sys.modules[PACKAGE]

    shell_ast = types.ModuleType(SHELL_AST)
    shell_ast.collected = flags

    def collect(root):
        return root

    def parse(command):
        # The engine's own parse resolves the collector on the module every call.
        seen = sys.modules[SHELL_AST]._collect_tree_sitter_flags(sys.modules[SHELL_AST].collected)
        if any(getattr(seen, name, False) for name in EARLY_COMPLEX):
            return Result("too_complex", (), seen, "unsupported complex shell structure")
        return Result("simple", ("stage-a", "stage-b"), seen)

    shell_ast._collect_tree_sitter_flags = collect
    shell_ast.parse_shell_for_permission = parse

    tool_policy = types.ModuleType(TOOL_POLICY)
    # What the engine does at import time: bind the function, not the module.
    tool_policy.parse_shell_for_permission = parse

    sys.modules[SHELL_AST] = shell_ast
    sys.modules[TOOL_POLICY] = tool_policy
    sys.modules[PACKAGE].shell_ast = shell_ast
    sys.modules[PACKAGE].tool_policy = tool_policy
    return shell_ast


@pytest.fixture()
def patch_module():
    """A fresh copy of the patch module, with its one-shot latch reset."""
    for name in list(sys.modules):
        if name in ("shell_structure_patch", "sciencediscovery_adapter.shell_structure_patch"):
            del sys.modules[name]
    module = importlib.import_module("sciencediscovery_adapter.shell_structure_patch")
    return module


def test_the_bound_function_sees_the_relaxation_and_gets_the_stages(patch_module):
    shell_ast = _build_engine(Flags(has_pipeline=True, has_parameter_expansion=True, operators=("|",)))
    patch_module.apply_shell_structure_patch()

    result = sys.modules[TOOL_POLICY].parse_shell_for_permission("Get-Process | Select-Object")
    assert result.kind == "simple"
    # The success path ran, so the policy layer has stages to evaluate; a
    # fabricated verdict would leave this empty and the policy would still ask.
    assert result.subcommands == ("stage-a", "stage-b")
    assert shell_ast.collected.has_parameter_expansion is True  # the collected flags were not mutated


def test_every_genuinely_complex_structure_is_left_alone(patch_module):
    cases = {
        "command substitution": Flags(has_pipeline=True, has_command_substitution=True, operators=("|",)),
        "process substitution": Flags(has_process_substitution=True),
        "subshell": Flags(has_pipeline=True, has_subshell=True, operators=("|",)),
        "command group": Flags(has_pipeline=True, has_command_group=True, operators=("|",)),
        "heredoc": Flags(has_heredoc=True),
    }
    for label, flags in cases.items():
        shell_ast = _build_engine(flags)
        patch_module._PATCHED = False
        patch_module.apply_shell_structure_patch()
        assert shell_ast.parse_shell_for_permission("cmd").kind == "too_complex", label


def test_only_an_expansion_can_carry_a_downgrade(patch_module):
    assert patch_module._only_ordinary_structure(
        Flags(has_pipeline=True, has_parameter_expansion=True, operators=("|",))
    )
    # A bare pipe and a `;`-only compound are already `simple` in the engine, so
    # neither qualifies — relaxing them would log a downgrade that never happened.
    assert not patch_module._only_ordinary_structure(Flags(has_pipeline=True, operators=("|",)))
    assert not patch_module._only_ordinary_structure(Flags(has_compound_operators=True, operators=(";",)))
    for operators in (("&&",), ("||",), ("&",), ("|&",)):
        assert not patch_module._only_ordinary_structure(
            Flags(has_parameter_expansion=True, operators=("|",) + operators)
        ), operators


def test_a_pipeline_alone_is_not_relaxed(patch_module):
    # The engine is already simple for a bare pipeline, so relaxing it would
    # only hide its structure and log a downgrade that did not happen.
    assert not patch_module._only_ordinary_structure(Flags(has_pipeline=True, operators=("|",)))
    assert patch_module._only_ordinary_structure(Flags(has_pipeline=True, has_parameter_expansion=True, operators=("|",)))


def test_a_shape_change_leaves_the_verdict_alone(patch_module):
    class Plain:
        has_pipeline = True
        has_parameter_expansion = False
        has_compound_operators = False
        operators = ("|",)

    plain = Plain()
    assert patch_module._relaxed(plain) is plain


def test_the_patch_is_idempotent_and_a_missing_engine_is_a_no_op(patch_module, monkeypatch):
    shell_ast = _build_engine(Flags(has_pipeline=True, operators=("|",)))
    patch_module.apply_shell_structure_patch()
    first = shell_ast._collect_tree_sitter_flags
    patch_module.apply_shell_structure_patch()
    assert shell_ast._collect_tree_sitter_flags is first

    monkeypatch.setitem(sys.modules, SHELL_AST, None)
    patch_module._PATCHED = False
    patch_module.apply_shell_structure_patch()
