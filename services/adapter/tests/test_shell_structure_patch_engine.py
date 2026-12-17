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
"""Run the narrowing against the real pinned engine, through its own entry point.

The unit cases use a stand-in; this one proves the seam on the engine the
product ships (#1692 review F7). It runs in the JiuwenSwarm virtualenv, which is
the only interpreter here that has ``openjiuwen``, and checks both sides: the
engine's parse after the patch, and the policy verdict a tool call actually gets
through ``tool_policy`` - the function the engine bound before the patch ran.
"""

import os
import subprocess
from pathlib import Path

import pytest

pytestmark = pytest.mark.science_tags(category='ut', os='linux', arch=('amd64', 'arm64'), swarm='required')

REPO_ROOT = Path(__file__).resolve().parents[3]

SCRIPT = r'''
import dataclasses
from openjiuwen.harness.security.permission_engine.toolguard import shell_ast as sa
from openjiuwen.harness.security.permission_engine.toolguard import tool_policy as tp
from sciencediscovery_adapter.shell_structure_patch import apply_shell_structure_patch

PIPELINE = "Get-Process | Where-Object { $_.CPU -gt 100 } | Select-Object -First 5"
CASES_SIMPLE = [
    "cat /tmp/a | grep x",
    "Get-ChildItem; Get-Date",
    "@'abc'@ | Out-String",
]
CASES_COMPLEX = [
    "cat $(ls) | wc -l",          # command substitution
    "diff <(ls a) <(ls b)",       # process substitution
    "(cd /tmp && ls) | wc -l",    # subshell
    "{ ls; } | wc -l",            # command group
    "echo `",                      # parse errors
]
# Redirection alone does not make the engine ask, and the patch does not touch
# it; next to an expansion it keeps the command complex because the patch's own
# keep-complex set includes it.
CASES_SIMPLE.extend(["cat /tmp/a > /tmp/out", "echo hi > /tmp/out", "cat < /tmp/in"])
CASES_COMPLEX.extend(["cat ${HOME} > /tmp/out", "cat ${HOME} | grep x > /tmp/out"])

def kind(command):
    return sa.parse_shell_for_permission(command).kind

# Before: the reported pipeline is complex, and the plain structures already pass.
assert kind(PIPELINE) == "too_complex", kind(PIPELINE)
for command in CASES_SIMPLE:
    assert kind(command) == "simple", (command, kind(command))
for command in CASES_COMPLEX:
    assert kind(command) == "too_complex", (command, kind(command))

apply_shell_structure_patch()

after = sa.parse_shell_for_permission(PIPELINE)
assert after.kind == "simple", after.kind
stages = [stage.text for stage in after.subcommands]
assert stages == [
    "Get-Process",
    "Where-Object { $_.CPU -gt 100 }",
    "Select-Object -First 5",
], stages
assert kind("cat ${HOME} | wc -l") == "simple"

for command in CASES_COMPLEX:
    assert kind(command) == "too_complex", (command, kind(command))

# The verdict the product actually gets, through the function tool_policy bound
# before the patch ran.
level, rule = tp.evaluate_tiered_policy(
    {"shell_guard": {}, "tools": {"bash": "allow"}, "defaults": {"*": "allow"}},
    "bash",
    {"command": PIPELINE},
)
assert level.value == "allow", (level, rule)
assert rule.count("=>") == 3, rule

print("engine-entry-ok")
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


def test_the_real_engine_entry_relaxes_the_reported_pipeline(tmp_path):
    python = _swarm_python()
    assert python is not None, (
        "the JiuwenSwarm virtualenv is missing; the swarm:required harness provisions it"
    )
    env = {
        **os.environ,
        "PYTHONPATH": os.pathsep.join(
            [str(REPO_ROOT / "services" / "adapter" / "src"), os.environ.get("PYTHONPATH", "")]
        ).rstrip(os.pathsep),
    }
    completed = subprocess.run(
        [str(python), "-c", SCRIPT], capture_output=True, text=True, env=env, timeout=300
    )
    assert completed.returncode == 0, completed.stderr[-4000:]
    assert "engine-entry-ok" in completed.stdout
