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
"""The frozen runtime hook must reach the adapter patch, and say so when it cannot (#2135).

The packaged desktop (`sd-jw`) does not run `sitecustomize` and does not receive
`PYTHONPATH`: the runtime hook is its only install point, and a PyInstaller exe
starts with `_internal` on `sys.path`. These cases pin the hook's own behaviour
(install the patch when the module is importable, warn when it is not) and the
spec's build-time guard that puts the module into the archive, because the
stand-in tests in `test_memory_tools_patch.py` cannot see either layer.
"""

import importlib
import importlib.util
import io
import sys
import types
from contextlib import redirect_stderr
from pathlib import Path

import pytest

pytestmark = pytest.mark.science_tags(category='ut', os='linux', arch=('amd64', 'arm64'))

REPO_ROOT = Path(__file__).resolve().parents[3]
HOOK = REPO_ROOT / "application" / "scripts" / "freeze" / "sd_runtime_hook.py"
SPEC = REPO_ROOT / "application" / "scripts" / "freeze" / "sd-jw.spec"


class _Loader:
    """The wrapped loader's only contract here: execute, then let the hook run."""

    def exec_module(self, module) -> None:
        module.ran = True


def _load_hook() -> types.ModuleType:
    """Load the hook file itself, with the adapter package absent from sys.path."""
    for name in list(sys.modules):
        if name.startswith(("openjiuwen", "sciencediscovery_adapter")) or name == "memory_tools_patch":
            sys.modules.pop(name, None)
    spec = importlib.util.spec_from_file_location("sd_runtime_hook_under_test", HOOK)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def test_the_hook_applies_the_patch_when_the_adapter_is_importable(monkeypatch):
    hook = _load_hook()
    calls = []
    adapter = types.ModuleType("sciencediscovery_adapter")
    adapter.__path__ = []
    patch = types.ModuleType("sciencediscovery_adapter.memory_tools_patch")
    patch.apply_memory_tools_patch = lambda: calls.append(True)
    adapter.memory_tools_patch = patch
    monkeypatch.setitem(sys.modules, "sciencediscovery_adapter", adapter)
    monkeypatch.setitem(sys.modules, "sciencediscovery_adapter.memory_tools_patch", patch)

    module = types.ModuleType("openjiuwen.harness.tools.memory")
    hook._PatchMemoryToolsAfterImportLoader(_Loader()).exec_module(module)

    assert module.ran is True
    assert calls == [True], "the wrapped import must install the memory-tools patch"


def test_the_hook_warns_instead_of_failing_silently_when_the_adapter_is_missing(monkeypatch):
    hook = _load_hook()
    monkeypatch.setitem(sys.modules, "sciencediscovery_adapter.memory_tools_patch", None)
    monkeypatch.setitem(sys.modules, "memory_tools_patch", None)

    stderr = io.StringIO()
    with redirect_stderr(stderr):
        hook._PatchMemoryToolsAfterImportLoader(_Loader()).exec_module(types.ModuleType("openjiuwen.harness.tools.memory"))

    message = stderr.getvalue()
    assert "memory tools patch unavailable" in message, message
    assert "Error" in message, message  # ImportError, or its ModuleNotFoundError subclass


def test_the_spec_collects_the_adapter_and_probes_the_archive():
    text = SPEC.read_text(encoding="utf-8")

    # The module the runtime hook imports has to be an explicit collect: a
    # PyInstaller app does not put PYTHONPATH on sys.path (zz's blocking case).
    assert "adapter_hiddenimports" in text
    assert "sciencediscovery_adapter.memory_tools_patch" in text
    assert "sciencediscovery_adapter\"" in text or "sciencediscovery_adapter'," in text
    # ... from the adapter source tree, not from an installed copy.
    assert "services\", \"adapter\", \"src\"" in text
    assert "pathex=[project_root, symphony_root, adapter_src]" in text
    # ... and a build-time probe that refuses an archive without them. The probe
    # reads the TOC through getattr so a PyInstaller API change fails the build
    # instead of raising AttributeError, so the guard matches that spelling.
    assert 'getattr(pyz, "toc"' in text
    assert "_pyz_toc" in text
    assert "_pyz_names" in text
    assert "_missing_adapter" in text
