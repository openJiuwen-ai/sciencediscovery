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

"""The frozen dispatcher accepts the Python argv shapes the evolve sidecar uses.

In a packaged desktop build the evolve sidecar's interpreter *is* the frozen
dispatcher (``sd-services`` / ``sd-services.exe``), so ``sys.executable`` is
that exe. Two spawn sites hand it plain Python argv shapes:

* ``sandbox_command()`` (vendor/puct/sandbox.py) on all three backends:
  ``[sys.executable, "-I", *inner]`` — the evaluator shim ``_entry.py`` (a
  relative name in the scratch cwd), and the vendored puct/openevolve runners
  (absolute paths);
* ``evaluator_support.call_with_deadline()``:
  ``[sys.executable, <abs>/evaluator_support.py, job, result, pid]``.

Issue #2472: the dispatcher only knew ``-m``/entries, so both died with exit 3
``unknown entry``. These tests need no PyInstaller build: a wrapper child python
installs stub modules for the static import surface, sets ``sys._MEIPASS`` and
``sys.executable`` like a frozen exe, and runs ``sd_exec_entry.py`` through
``runpy`` — the same entry point the bootloader uses. Both launcher spellings
(the Windows ``.exe`` and the extension-less macOS bundle launcher) are driven.
"""

from __future__ import annotations

import importlib
import json
import os
import re
import subprocess
import sys
from pathlib import Path
from typing import Any, Dict, List

import pytest

pytestmark = pytest.mark.science_tags(
    category='ut', os=('linux', 'windows'), arch=('amd64', 'arm64'),
)

from sciencediscovery_evolve import evaluator_support
from sciencediscovery_evolve.script_domain import script_domain
from sciencediscovery_evolve.vendor.puct.sandbox import SandboxCapability, sandbox_command

REPO = Path(__file__).resolve().parents[3]
ENTRY = REPO / "application" / "scripts" / "freeze" / "sd_exec_entry.py"

CARD: Dict[str, Any] = {
    "aggregate": "weighted_sum",
    "constraints": [],
    "criteria": [{
        "direction": "maximize", "id": "exact_match", "name": "fraction of cases summed correctly",
        "measure": {
            "kind": "custom_script",
            "scriptCas": "sha256:script",
            "split": {"gateShards": 4, "rolloutShards": 4, "seed": 0, "shardRows": 0, "testShards": 2},
            "timeoutSeconds": 60,
        },
        "normalize": {"kind": "identity"}, "weight": 1.0,
    }],
    "hash": "sha256:script", "schemaVersion": 1, "solvedThreshold": 0.999,
}

#: An evaluator shaped like the real ones: imports the candidate under the
#: promised name, scores only its shards, and calls the per-call helper so the
#: subprocess boundary crosses the dispatcher a second time.
EVALUATOR = '''
import json, os
import candidate
import evaluator_support

shards = [int(part) for part in os.environ["SCIENCE_AGENT_SHARDS"].split(",") if part != ""]
hits = 0.0
for index in shards:
    values = [float(index + 1), 2.0]
    answer = evaluator_support.call_with_deadline(
        candidate.solve, evaluator_support.candidate_copy(values), timeout=30.0)
    hits += 1.0 if answer == sum(values) else 0.0
with open(os.environ["SCIENCE_AGENT_RESULT"], "w") as handle:
    json.dump({"valid": True, "metrics": {"exact_match": hits / max(len(shards), 1)}}, handle)
'''

HONEST = "def solve(values):\n    return sum(values)\n"

WRAPPER_SOURCE = '''import importlib.abc, importlib.machinery, os, runpy, sys, types

class _Stub(importlib.abc.MetaPathFinder, importlib.abc.Loader):
    """Satisfies sd_exec_entry.py's static import surface with no sd install."""

    def find_spec(self, fullname, path=None, target=None):
        if fullname.split(".")[0] in (
            "sciencediscovery_evolve", "sciencediscovery_gateway", "jiuwenswarm", "jiuwenbox",
        ):
            return importlib.machinery.ModuleSpec(fullname, self)
        return None

    def create_module(self, spec):
        module = types.ModuleType(spec.name)
        module.__path__ = []
        name = spec.name

        def _main(*args, **kwargs):
            print("stub-main:" + name + ":" + repr(sys.argv[1:]))

        module.main = _main
        return module

    def exec_module(self, module):
        pass

sys.meta_path.insert(0, _Stub())
# The spec's runtime hook pins the tree in the exe's process env before the
# entry script runs; the child then inherits it everywhere.
os.environ["SD_EXEC_TREE"] = __TREE__
sys._MEIPASS = __PAYLOAD__
sys.executable = __LAUNCHER__
sys.argv = [__LAUNCHER__] + sys.argv[1:]
runpy.run_path(__ENTRY__, run_name="__main__")
'''


def write_wrapper(directory: Path, launcher: str, payload: Path, tree: str) -> Path:
    """A child that plays a frozen sd-services exe launching this dispatcher."""
    wrapper = directory / "run_frozen.py"
    wrapper.write_text(
        WRAPPER_SOURCE
        .replace("__TREE__", repr(tree))
        .replace("__PAYLOAD__", repr(str(payload)))
        .replace("__LAUNCHER__", repr(launcher))
        .replace("__ENTRY__", repr(str(ENTRY))),
        encoding="utf-8",
    )
    return wrapper


def dispatch(
    tmp_path: Path,
    launcher_name: str,
    args: List[str],
    *,
    cwd: Path | None = None,
    tree: str = "services",
) -> subprocess.CompletedProcess:
    """Run sd_exec_entry.py as a frozen exe of tree `tree` would run it."""
    root = tmp_path / "frozen"
    payload = root / "payload"
    payload.mkdir(parents=True, exist_ok=True)
    launcher = str(root / "backend" / "services" / launcher_name)
    wrapper = write_wrapper(root, launcher, payload, tree)
    env = {key: value for key, value in os.environ.items() if key != "SD_EXEC_TREE"}
    return subprocess.run(
        [sys.executable, str(wrapper), *args],
        cwd=str(cwd if cwd is not None else tmp_path),
        env=env,
        capture_output=True,
        text=True,
        timeout=60,
    )


def write_script(directory: Path, body: str, name: str = "probe.py") -> Path:
    path = directory / name
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(body, encoding="utf-8")
    return path


PRINT_CONTEXT = (
    "import json, os, sys\n"
    "print(json.dumps({\n"
    "    'argv': list(sys.argv), 'name': __name__, 'file': __file__,\n"
    "    'cwd': os.getcwd(), 'exe': sys.executable,\n"
    "}))\n"
)


# --- the CPython-compatible script channels ----------------------------------


@pytest.mark.parametrize("launcher_name", ["sd-services.exe", "sd-services"])
def test_dash_I_runs_the_script_with_the_cpythonesque_argv(tmp_path, launcher_name):
    """`python -I <script> [args...]`: how sandbox_command launches the
    evaluator shim and the vendored runners once sys.executable is the exe."""
    work = tmp_path / "work"
    write_script(work, PRINT_CONTEXT)
    result = dispatch(
        tmp_path, launcher_name,
        ["-I", "probe.py", "arg one", "--flag", "value"], cwd=work,
    )
    assert result.returncode == 0, result.stderr
    payload = json.loads(result.stdout)
    assert payload["argv"] == ["probe.py", "arg one", "--flag", "value"]
    assert payload["name"] == "__main__"
    # The caller's spelling is kept (the shim is the relative name _entry.py).
    assert payload["file"] == "probe.py"
    assert Path(payload["cwd"]).resolve() == work.resolve()
    # A relative __file__ resolves against the child's cwd, like CPython.
    assert (Path(payload["cwd"]) / payload["file"]).resolve() == (work / "probe.py").resolve()
    assert (work / "probe.py").is_file()
    # The script sees the launcher as sys.executable, like a frozen child.
    assert payload["exe"].endswith(launcher_name)


def test_dash_I_keeps_the_script_directory_off_sys_path(tmp_path):
    """`-I` implies `-P` since 3.11: no script-dir import; the evaluator shim
    adds cwd itself, so the dispatcher must not silently add it either."""
    work = tmp_path / "work"
    write_script(work, "VALUE = 1\n", name="sub/helper.py")
    write_script(
        work,
        "import json, os, sys\n"
        "try:\n"
        "    import helper\n"
        "    imported = True\n"
        "except ImportError:\n"
        "    imported = False\n"
        "sub = os.path.abspath('sub')\n"
        "print(json.dumps({'imported': imported, 'on_path': any(os.path.abspath(p) == sub for p in sys.path if p)}))\n",
        name="sub/probe.py",
    )
    result = dispatch(tmp_path, "sd-services", ["-I", "sub/probe.py"], cwd=work)
    assert result.returncode == 0, result.stderr
    payload = json.loads(result.stdout)
    assert payload == {"imported": False, "on_path": False}


def test_dash_I_relative_shim_runs_the_evaluator_next_to_it(tmp_path):
    """The exact script_domain shape: `_entry.py` in cwd inserts cwd and runs
    evaluate.py beside it."""
    work = tmp_path / "work"
    write_script(
        work,
        "import os, runpy, sys\n"
        "sys.path.insert(0, os.getcwd())\n"
        "runpy.run_path('evaluate.py', run_name='__main__')\n",
        name="_entry.py",
    )
    write_script(work, "print('EVALUATED')\n", name="evaluate.py")
    result = dispatch(tmp_path, "sd-services", ["-I", "_entry.py"], cwd=work)
    assert result.returncode == 0, result.stderr
    assert result.stdout.strip() == "EVALUATED"


@pytest.mark.parametrize("launcher_name", ["sd-services.exe", "sd-services"])
def test_a_bare_absolute_script_path_runs_as_main(tmp_path, launcher_name):
    """`python <abs>/evaluator_support.py job result pid`: what
    call_with_deadline spawns once the evaluator's sys.executable is the exe."""
    work = tmp_path / "script dir"
    script = write_script(work, PRINT_CONTEXT, name="evaluator_support.py")
    result = dispatch(
        tmp_path, launcher_name,
        [str(script), "job path", "result path", "1234"], cwd=work,
    )
    assert result.returncode == 0, result.stderr
    payload = json.loads(result.stdout)
    assert payload["argv"] == [str(script), "job path", "result path", "1234"]
    assert payload["name"] == "__main__"
    assert Path(payload["file"]).resolve() == script.resolve()
    assert payload["exe"].endswith(launcher_name)


def test_a_non_python_bare_path_is_still_an_unknown_entry(tmp_path):
    """Only `<abs>/<path>.py` is a script: an absolute data path must not be
    executed as Python."""
    data = tmp_path / "notes.txt"
    data.write_text("hello\n", encoding="utf-8")
    result = dispatch(tmp_path, "sd-services", [str(data)])
    assert result.returncode == 3
    assert f"sd-entry: unknown entry {str(data)!r}" in result.stderr
    assert "Traceback" not in result.stderr


# --- script channels run BEFORE the services static import surface (F1) -----

#: A wrapper with NO module stubs: it plays a frozen exe whose static import
#: surface is the real sd tree on PYTHONPATH (here a poison tree whose packages
#: raise external_url()'s RuntimeError at import time).
PLAIN_WRAPPER_SOURCE = '''import os, runpy, sys

os.environ["SD_EXEC_TREE"] = "services"
sys._MEIPASS = __PAYLOAD__
sys.executable = __LAUNCHER__
sys.argv = [__LAUNCHER__] + sys.argv[1:]
runpy.run_path(__ENTRY__, run_name="__main__")
'''


def test_script_channels_run_before_the_services_static_import_surface(tmp_path):
    """PR #2735 review F1: a frozen services exe executes the module-level
    static import surface on import, and uniprot_mcp calls external_url() at
    import time. In the packaged layout the config cannot be found and the
    evolve spawns clear SCIENCE_AGENT_EXTERNAL_URLS_PATH and run from a
    scratch cwd, so a script spawn must never execute that surface."""
    work = tmp_path / "scratch"
    write_script(work, PRINT_CONTEXT)

    # A stand-in sd tree that fails exactly like the packaged exe: importing
    # either first-party package raises external_url()'s RuntimeError.
    poison = tmp_path / "poison"
    for package in ("sciencediscovery_gateway", "sciencediscovery_evolve"):
        (poison / package).mkdir(parents=True)
        (poison / package / "__init__.py").write_text(
            "raise RuntimeError('External URL configuration not found; set SCIENCE_AGENT_EXTERNAL_URLS_PATH')\n",
            encoding="utf-8",
        )
    root = tmp_path / "frozen"
    launcher = str(root / "backend" / "services" / "sd-services")
    payload = root / "payload"
    payload.mkdir(parents=True)
    wrapper = root / "run_plain.py"
    wrapper.write_text(
        PLAIN_WRAPPER_SOURCE
        .replace("__PAYLOAD__", repr(str(payload)))
        .replace("__LAUNCHER__", repr(launcher))
        .replace("__ENTRY__", repr(str(ENTRY))),
        encoding="utf-8",
    )
    env = {
        key: value for key, value in os.environ.items()
        if key not in ("SD_EXEC_TREE", "SCIENCE_AGENT_EXTERNAL_URLS_PATH", "PYTHONPATH")
    }
    env["PYTHONPATH"] = str(poison)

    script = subprocess.run(
        [sys.executable, str(wrapper), "-I", "probe.py", "arg"],
        cwd=str(work), env=env, capture_output=True, text=True, timeout=60,
    )
    assert script.returncode == 0, script.stderr
    assert json.loads(script.stdout)["argv"] == ["probe.py", "arg"]

    # The same child DOES die in the import surface for a real entry, proving
    # the poison is real and only the script channel avoided it.
    entry = subprocess.run(
        [sys.executable, str(wrapper), "evolve"],
        cwd=str(work), env=env, capture_output=True, text=True, timeout=60,
    )
    assert entry.returncode != 0
    assert "External URL configuration not found" in entry.stderr


def test_the_script_channels_dispatch_above_the_services_static_import_surface():
    """Source-level guard for the same rule: the module-level script dispatch
    must sit above the services static import surface."""
    source = ENTRY.read_text(encoding="utf-8")
    dispatch_idx = source.index('if __name__ == "__main__" and _script_channel(sys.argv[1:]):')
    assert source.index("def _script_channel(args: list[str]) -> bool:") < dispatch_idx
    assert dispatch_idx < source.index(
        "from sciencediscovery_evolve.server import main as _e_evolve"
    ), "script dispatch must precede the evolve static import"
    assert dispatch_idx < source.index(
        "from sciencediscovery_gateway import uniprot_mcp as _g_uniprot"
    ), "script dispatch must precede the gateway static import (import-time external_url())"
    # main() keeps the same handler for callers that import the module.
    assert "_script_channel(args)" in source


def test_dash_m_ink_read_profiles_runs_before_the_services_static_import_surface(tmp_path):
    """Issue #2874: the handwriting worker is a `-m` spawn. In a frozen
    services exe the static import surface imports uniprot_mcp, whose
    import-time external_url() dies without config/external-urls.json, so the
    `-m` channel must dispatch above that surface and still emit the real
    availability JSON."""
    # Stand-in sd tree: the real ink_read/ink_profiles plus a library stub,
    # with uniprot_mcp (and evolve) poisoned exactly like the packaged layout.
    poison = tmp_path / "poison"
    gateway = poison / "sciencediscovery_gateway"
    gateway.mkdir(parents=True)
    real_gateway = REPO / "services" / "gateway" / "src" / "sciencediscovery_gateway"
    for name in ("__init__.py", "ink_profiles.py", "ink_read.py"):
        (gateway / name).write_text(
            (real_gateway / name).read_text(encoding="utf-8"), encoding="utf-8",
        )
    external_url_error = (
        "raise RuntimeError('External URL configuration not found; "
        "set SCIENCE_AGENT_EXTERNAL_URLS_PATH')\n"
    )
    for name in ("uniprot_mcp.py", "public_biomed_mcp.py", "llm_wiki_mcp.py"):
        (gateway / name).write_text(external_url_error, encoding="utf-8")
    evolve = poison / "sciencediscovery_evolve"
    evolve.mkdir()
    (evolve / "__init__.py").write_text(external_url_error, encoding="utf-8")
    ink = poison / "stevin_ink"
    ink.mkdir()
    (ink / "__init__.py").write_text("", encoding="utf-8")

    root = tmp_path / "frozen"
    launcher = str(root / "backend" / "services" / "sd-services")
    payload = root / "payload"
    payload.mkdir(parents=True)
    wrapper = root / "run_plain.py"
    wrapper.write_text(
        PLAIN_WRAPPER_SOURCE
        .replace("__PAYLOAD__", repr(str(payload)))
        .replace("__LAUNCHER__", repr(launcher))
        .replace("__ENTRY__", repr(str(ENTRY))),
        encoding="utf-8",
    )
    env = {
        key: value for key, value in os.environ.items()
        if key not in ("SD_EXEC_TREE", "SCIENCE_AGENT_EXTERNAL_URLS_PATH", "PYTHONPATH")
    }
    env["PYTHONPATH"] = str(poison)

    profiles = subprocess.run(
        [sys.executable, str(wrapper), "-m", "sciencediscovery_gateway.ink_read", "--profiles"],
        cwd=str(tmp_path), env=env, capture_output=True, text=True, timeout=60,
    )
    assert profiles.returncode == 0, profiles.stderr
    answer = json.loads(profiles.stdout)
    assert answer["available"] is True
    assert answer["why"] is None
    assert [profile["id"] for profile in answer["profiles"]] == ["mathematics"]

    # The same poisoned tree really dies in the static surface for an entry.
    entry = subprocess.run(
        [sys.executable, str(wrapper), "evolve"],
        cwd=str(tmp_path), env=env, capture_output=True, text=True, timeout=60,
    )
    assert entry.returncode != 0
    assert "External URL configuration not found" in entry.stderr


def test_the_dash_m_channel_dispatches_above_the_services_static_import_surface():
    """Source-level guard for the same rule: the module-level `-m` dispatch
    must sit above the services static import surface, and main() keeps the
    helper as its fallback."""
    source = ENTRY.read_text(encoding="utf-8")
    dispatch_idx = source.index('if __name__ == "__main__" and _module_channel(sys.argv[1:]):')
    assert source.index("def _module_channel(args: list[str]) -> bool:") < dispatch_idx
    assert dispatch_idx < source.index(
        "from sciencediscovery_evolve.server import main as _e_evolve"
    ), "-m dispatch must precede the evolve static import"
    assert dispatch_idx < source.index(
        "from sciencediscovery_gateway import uniprot_mcp as _g_uniprot"
    ), "-m dispatch must precede the gateway static import (import-time external_url())"
    assert "_module_channel(args)" in source
    # The static surface stays for PyInstaller's analysis.
    assert "from sciencediscovery_evolve.server import main as _e_evolve" in source
    assert "from sciencediscovery_gateway import uniprot_mcp as _g_uniprot" in source


# --- exit-code discipline ----------------------------------------------------


def test_script_exit_code_and_crash_propagate_like_cpython(tmp_path):
    work = tmp_path / "work"
    write_script(work, "import sys\nsys.exit(7)\n", name="exits.py")
    write_script(work, "raise RuntimeError('boom')\n", name="crashes.py")

    exited = dispatch(tmp_path, "sd-services", ["-I", "exits.py"], cwd=work)
    assert exited.returncode == 7
    assert "sd-entry:" not in exited.stderr

    crashed = dispatch(tmp_path, "sd-services", ["-I", "crashes.py"], cwd=work)
    assert crashed.returncode == 1
    assert "RuntimeError: boom" in crashed.stderr
    assert "Traceback" in crashed.stderr

    abs_crash = dispatch(tmp_path, "sd-services", [str(work / "crashes.py")], cwd=work)
    assert abs_crash.returncode == 1
    assert "RuntimeError: boom" in abs_crash.stderr


@pytest.mark.parametrize("shape", ["empty", "dash_I_no_path", "dash_I_missing", "abs_missing"])
def test_usage_errors_exit_2_with_sd_entry_and_no_traceback(tmp_path, shape):
    missing = str(tmp_path / "missing.py")  # absolute on every platform
    if shape == "empty":
        args = []
    elif shape == "dash_I_no_path":
        args = ["-I"]
    elif shape == "dash_I_missing":
        args = ["-I", "missing.py"]
    else:
        args = [missing]
    result = dispatch(tmp_path, "sd-services", args)
    assert result.returncode == 2, (args, result.stderr)
    assert "sd-entry:" in result.stderr
    assert "Traceback" not in result.stderr


def test_an_unknown_entry_still_exits_3_and_candidate_is_gone(tmp_path):
    """`candidate` was a dangling table entry (no such module); with the
    table cleaned it is refused like any unknown name, and the usage list no
    longer advertises it."""
    for name in ("no-such-entry", "candidate"):
        result = dispatch(tmp_path, "sd-services", [name])
        assert result.returncode == 3, result.stderr
        assert f"sd-entry: unknown entry {name!r}" in result.stderr
        assert "Traceback" not in result.stderr
        known = result.stderr.split("known:", 1)[1]
        assert "'candidate'" not in known


def test_the_existing_entries_still_dispatch_to_their_static_targets(tmp_path):
    result = dispatch(tmp_path, "sd-services", ["evolve", "--port", "1234"])
    assert result.returncode == 0, result.stderr
    assert "stub-main:sciencediscovery_evolve.server:['--port', '1234']" in result.stdout

    gateway = dispatch(tmp_path, "sd-services", ["gateway", "--x"])
    assert gateway.returncode == 0, gateway.stderr
    assert "stub-main:sciencediscovery_gateway.uniprot_mcp:['--x']" in gateway.stdout


def test_the_services_entry_table_has_no_dangling_targets():
    """Source-level guard (importing the module needs the whole frozen tree):
    every module named in _SERVICES_ENTRIES must be a real module in the repo."""
    source = ENTRY.read_text(encoding="utf-8")
    start = source.index("_SERVICES_ENTRIES = {")
    table = source[start:source.index("\n}", start)]
    assert '"candidate"' not in table, "candidate.py has never existed; keep the table honest"
    modules = [
        module for module in re.findall(r'"([a-zA-Z_][\w.]*)",\s*"main"', table)
    ]
    assert "sciencediscovery_evolve.server" in modules
    assert "sciencediscovery_gateway.uniprot_mcp" in modules
    for dotted in modules:
        package, _, rest = dotted.rpartition(".")
        rel = Path(*rest.split("."))
        hits = list((REPO / "services").glob(f"*/src/{package}/" + str(rel) + ".py"))
        hits += list((REPO / "services").glob(f"*/src/{package}/" + str(rel) + "/__init__.py"))
        assert hits, f"_SERVICES_ENTRIES names {dotted!r}, which is not a module in this repo"


# --- the call sites still produce the shape the dispatcher maps ---------------


def test_all_three_sandbox_backends_pass_I_before_the_inner_argv(tmp_path):
    scratch = tmp_path / "scratch"
    scratch.mkdir()

    direct, _ = sandbox_command(
        scratch, ["_entry.py"], capability=SandboxCapability(backend="direct"), timeout=10.0,
    )
    assert direct == [sys.executable, "-I", "_entry.py"]

    bwrap, _ = sandbox_command(
        scratch, ["/opt/runner.py", "candidate.py", "--trials", "1"],
        capability=SandboxCapability(backend="bwrap", bwrap_path="/usr/bin/bwrap"), timeout=10.0,
    )
    assert bwrap[0] == "/usr/bin/bwrap"
    assert bwrap[bwrap.index(sys.executable):] == [
        sys.executable, "-I", "/opt/runner.py", "candidate.py", "--trials", "1",
    ]

    seatbelt, _ = sandbox_command(
        scratch, ["/opt/runner.py", "candidate.py"],
        capability=SandboxCapability(backend="seatbelt"), timeout=10.0,
    )
    assert seatbelt[:2] == ["/usr/bin/sandbox-exec", "-f"]
    assert seatbelt[3:] == [sys.executable, "-I", "/opt/runner.py", "candidate.py"]
    assert Path(seatbelt[2]).resolve() == (scratch.resolve() / "sandbox.sb")


@pytest.mark.parametrize("launcher_name", ["sd-services.exe", "sd-services"])
def test_sandbox_command_uses_sys_executable_verbatim_as_the_launcher(tmp_path, monkeypatch, launcher_name):
    launcher = str(tmp_path / "backend" / "services" / launcher_name)
    monkeypatch.setattr(sys, "executable", launcher)
    command, _ = sandbox_command(
        tmp_path, ["_entry.py"], capability=SandboxCapability(backend="direct"), timeout=10.0,
    )
    assert command == [launcher, "-I", "_entry.py"]


def test_call_with_deadline_spawns_the_helper_as_a_bare_absolute_script(tmp_path, monkeypatch):
    """Frozen or not, argv is [sys.executable, abs(evaluator_support.py), ...]:
    the second channel the dispatcher must accept."""
    (tmp_path / "candidate.py").write_text(
        "def solve(values):\n    return sum(values)\n", encoding="utf-8",
    )
    monkeypatch.chdir(tmp_path)
    monkeypatch.syspath_prepend(str(tmp_path))
    sys.modules.pop("candidate", None)
    seen: List[List[str]] = []
    original = subprocess.Popen

    def recording(argv, *args, **kwargs):
        seen.append(list(argv))
        return original(argv, *args, **kwargs)

    monkeypatch.setattr(evaluator_support.subprocess, "Popen", recording)
    try:
        module = importlib.import_module("candidate")
        assert evaluator_support.call_with_deadline(module.solve, [1, 2, 3], timeout=30) == 6
    finally:
        sys.modules.pop("candidate", None)

    assert len(seen) == 1
    argv = seen[0]
    assert argv[0] == sys.executable
    assert argv[1] == evaluator_support._HELPER
    assert os.path.isabs(argv[1]) and Path(argv[1]).name == "evaluator_support.py"
    assert Path(argv[1]).is_file()
    assert len(argv) == 5 and argv[4] == str(os.getpid())
    assert Path(argv[2]).name == "job.pkl" and Path(argv[3]).name == "result.pkl"


def test_script_domain_shim_and_vendored_runners_are_staged_as_files():
    """The three inner[0] values the dispatcher is handed are all files a
    frozen exe must be able to open by path."""
    from sciencediscovery_evolve import script_domain as script_module
    from sciencediscovery_evolve.vendor.openevolve import evaluator as openevolve_evaluator
    from sciencediscovery_evolve import measurement

    assert script_module._SHIM_FILE == "_entry.py"
    assert Path(script_module.__file__).with_name(script_module.SUPPORT_FILE).is_file()
    assert openevolve_evaluator.RUNNER.name == "runner.py"
    assert Path(openevolve_evaluator.RUNNER).is_file()
    runner = measurement.default_runner_argv()[0]
    assert os.path.isabs(runner) and Path(runner).name == "runner.py" and Path(runner).is_file()


def test_the_services_spec_stages_the_openevolve_runner_beside_puct():
    """The openevolve evaluator stages `runner.py` the same way as puct; the
    frozen payload must carry that directory as loose files too, or its
    `Path(__file__).with_name("runner.py")` points into the PYZ."""
    spec = (REPO / "application" / "scripts" / "freeze" / "sd-services.spec").read_text(
        encoding="utf-8",
    )
    assert re.search(r'"vendor",\s*"puct"', spec), "the puct vendored runner must stay staged as loose files"
    assert re.search(
        r'_vendor_dir_oe = os\.path\.join\([^)]*"vendor"[^)]*"openevolve"', spec,
    ), "vendor/openevolve must be staged as a datas directory beside puct"
    assert (
        'datas += [(_vendor_dir_oe, "sciencediscovery_evolve/vendor/openevolve")]' in spec
    ), "the openevolve directory must land under _MEIPASS beside puct"


def test_a_frozen_sidecar_runs_a_custom_script_evaluator_end_to_end(tmp_path):
    """The whole chain Issue #2472 is about, with sys.executable = the exe.

    A shell launcher plays the frozen sd-services exe: it runs the same wrapper
    the dispatcher tests use. Then script_domain launches the evaluator shim
    through sandbox_command (direct backend) and the evaluator launches
    call_with_deadline — both subprocesses go back through the dispatcher.
    """
    if os.name == "nt":
        pytest.skip("the launcher is a POSIX shell script; Windows has no equivalent shim")
    root = tmp_path / "app"
    payload = root / "payload"
    payload.mkdir(parents=True)
    launcher = root / "backend" / "services" / "sd-services"
    launcher.parent.mkdir(parents=True)
    wrapper = write_wrapper(root, str(launcher), payload, "services")
    launcher.write_text(
        f'#!/bin/sh\nexec "{sys.executable}" "{wrapper}" "$@"\n', encoding="utf-8",
    )
    launcher.chmod(0o755)

    domain = script_domain(
        scorecard=CARD, script=EVALUATOR, capability=SandboxCapability(backend="direct"),
        statement="Sum the numbers", baseline_code=HONEST, candidate_timeout=60.0,
    )
    with pytest.MonkeyPatch.context() as mp:
        mp.setattr(sys, "executable", str(launcher))
        valid, metrics, error = domain.evaluate(HONEST, [0, 1])

    assert valid, error
    assert metrics["exact_match"] == 1.0
