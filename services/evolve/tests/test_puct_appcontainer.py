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

"""The AppContainer backend, checked against the kernel when there is one.

The command-shape cases run on any Windows host and need nothing but this
interpreter. The confinement cases run a candidate through the real launcher
and assert the operating system refused what the backend claims to refuse —
the same standard `test_puct_sandbox.py` holds Bubblewrap and Seatbelt to — so
each of them skips, with the reason, on a Windows host where no ``sdbox.exe``
is built. Point ``SCIENCE_AGENT_SDBOX_PATH`` at one to run them there.

(The skip is decided inside each test rather than in its decorator: the tag
audit reads decorators statically and only accepts literal arguments.)
"""

from __future__ import annotations

import json
import os
import shutil
import subprocess
import sys
import time
from pathlib import Path

import pytest

from sciencediscovery_evolve.vendor.puct.sandbox import (
    SandboxCapability,
    SandboxUnavailable,
    _appcontainer_read_roots,
    sandbox_command,
)

pytestmark = pytest.mark.science_tags(category="ut", os="windows", arch=("amd64", "arm64"))
# The cases below that start a real candidate mark what they need, so the plan
# is refused on a runner whose launcher cannot be shown to work instead of the
# cases skipping themselves there. The pure cases need no sandbox and say so.
needs_appcontainer = pytest.mark.science_tags(sandbox="appcontainer")


def _launcher() -> str:
    """The launcher to confine with, or "" when this host has none."""
    configured = os.environ.get("SCIENCE_AGENT_SDBOX_PATH", "").strip()
    if configured:
        return configured if Path(configured).is_file() else ""
    found = shutil.which("sdbox.exe")
    return found or ""


def _confining_capability() -> SandboxCapability:
    launcher = _launcher()
    if not launcher:
        pytest.skip("needs the Windows AppContainer launcher (build sdbox.exe and set SCIENCE_AGENT_SDBOX_PATH)")
    return SandboxCapability(backend="appcontainer", sdbox_path=launcher)


def _run(scratch: Path, inner, timeout: float):
    command, env = sandbox_command(scratch, list(inner), capability=_confining_capability(), timeout=timeout)
    completed = subprocess.run(command, capture_output=True, text=True, timeout=240, env=env, cwd=str(scratch))
    assert completed.returncode == 0, (completed.stdout or "")[-400:] + (completed.stderr or "")[-600:]
    return completed


def _command(tmp_path, capability, inner=("-c", "pass"), extra_env=None):
    return sandbox_command(tmp_path, list(inner), capability=capability, timeout=12.5, extra_env=extra_env)


def test_appcontainer_is_an_available_backend():
    assert SandboxCapability(backend="appcontainer", sdbox_path=r"C:\sd\sdbox.exe").available


def test_appcontainer_names_the_launcher_that_was_probed(tmp_path):
    command, _ = _command(tmp_path, SandboxCapability(backend="appcontainer", sdbox_path=r"C:\tools\sdbox.exe"))
    assert command[0] == r"C:\tools\sdbox.exe"


def test_appcontainer_grants_the_interpreter_tree_read_only_and_the_scratch_read_write(tmp_path, monkeypatch):
    # A frozen layout: the launcher beside its `_internal` directory, itself
    # inside a payload directory that must NOT be granted. Built for real
    # because a grant is only offered for a directory that exists.
    payload = tmp_path / "payload"
    interpreter = payload / "frozen" / "sd-services"
    (interpreter / "_internal").mkdir(parents=True)
    launcher = interpreter / "sd-services.exe"
    launcher.write_bytes(b"MZ")
    monkeypatch.setattr(sys, "executable", str(launcher))
    command, _ = _command(tmp_path, SandboxCapability(backend="appcontainer"))

    def values_of(flag):
        return [command[i + 1] for i, arg in enumerate(command) if arg == flag]

    # The interpreter's own directory and nothing wider: a parent would be the
    # whole payload on this layout, and the drive root on a system install.
    assert values_of("--ro") == [str(interpreter.resolve())]
    assert values_of("--rw") == [str(tmp_path.resolve())]
    granted = {Path(value) for value in values_of("--ro") + values_of("--rw")}
    assert payload.resolve() not in granted


def test_appcontainer_follows_a_venv_to_its_base_installation(tmp_path, monkeypatch):
    venv_scripts = tmp_path / "venv" / "Scripts"
    venv_scripts.mkdir(parents=True)
    base = tmp_path / "base"
    base.mkdir()
    (venv_scripts.parent / "pyvenv.cfg").write_text(f"home = {base}\ninclude-system-site-packages = false\n", encoding="utf-8")
    monkeypatch.setattr(sys, "executable", str(venv_scripts / "python.exe"))

    command, _ = _command(tmp_path, SandboxCapability(backend="appcontainer"))

    granted = [command[i + 1] for i, arg in enumerate(command) if arg == "--ro"]
    # Three roots: the launcher's own directory, the venv's root — read at
    # startup to find the venv's packages — and the base installation the
    # standard library lives in.
    assert sorted(Path(p) for p in granted) == sorted(
        [venv_scripts.resolve(), venv_scripts.parent.resolve(), base.resolve()]
    )


def test_appcontainer_grants_the_inner_script_directory_when_it_sits_outside_the_interpreter_roots(tmp_path, monkeypatch):
    # Source mode (review F25): the script the interpreter launches lives in a
    # checkout beside this module, not inside the interpreter tree the backend
    # already grants. On Linux the ERA profile binds the whole host filesystem
    # read-only, so the script's host path is reachable as-is; the AppContainer
    # grants nothing by default, so without this grant the candidate never
    # starts and the search reports every individual as broken.
    payload = tmp_path / "payload"
    interpreter = payload / "frozen" / "sd-services"
    (interpreter / "_internal").mkdir(parents=True)
    (interpreter / "sd-services.exe").write_bytes(b"MZ")
    monkeypatch.setattr(sys, "executable", str(interpreter / "sd-services.exe"))
    checkout = tmp_path / "checkout"
    checkout.mkdir()
    runner = checkout / "runner.py"
    runner.write_text("pass\n", encoding="utf-8")

    command, _ = _command(
        tmp_path, SandboxCapability(backend="appcontainer"), inner=[str(runner), "--flag", "value"],
    )

    def values_of(flag):
        return [command[i + 1] for i, arg in enumerate(command) if arg == flag]

    # The interpreter's tree plus the runner script's own directory, and
    # nothing wider: a parent of the checkout would reach beside it.
    assert sorted(Path(p) for p in values_of("--ro")) == sorted(
        [interpreter.resolve(), checkout.resolve()]
    )
    granted = {Path(value) for value in values_of("--ro") + values_of("--rw")}
    assert payload.resolve() not in granted
    assert command.count("--rw") == 1


def test_appcontainer_grants_no_new_root_when_the_inner_script_is_already_covered_or_relative(tmp_path, monkeypatch):
    # A frozen install carries the runner inside the interpreter tree the
    # backend already grants, and a bare script name resolves against the
    # launch's cwd — the scratch, already read-write. Neither widens anything.
    payload = tmp_path / "payload"
    interpreter = payload / "frozen" / "sd-services"
    (interpreter / "_internal").mkdir(parents=True)
    (interpreter / "sd-services.exe").write_bytes(b"MZ")
    runner = interpreter / "_internal" / "runner.py"
    runner.write_text("pass\n", encoding="utf-8")
    monkeypatch.setattr(sys, "executable", str(interpreter / "sd-services.exe"))

    covered, _ = _command(
        tmp_path, SandboxCapability(backend="appcontainer"), inner=[str(runner)],
    )
    relative, _ = _command(
        tmp_path, SandboxCapability(backend="appcontainer"), inner=["runner.py"],
    )

    def values_of(command, flag):
        return [command[i + 1] for i, arg in enumerate(command) if arg == flag]

    for command in (covered, relative):
        assert values_of(command, "--ro") == [str(interpreter.resolve())]
        assert command.count("--rw") == 1


@needs_appcontainer
def test_the_appcontainer_imports_the_venv_packages_a_candidate_needs(tmp_path):
    """A candidate on a venv interpreter finds the venv's own packages.

    Python locates a venv's ``site-packages`` by reading ``pyvenv.cfg`` from the
    venv's root at startup. Denied that file, the interpreter comes up as the
    bare base installation and every third-party import fails with
    ``ModuleNotFoundError`` — which reads as a bad candidate, not as a missing
    grant. This candidate imports a package that exists only in the venv.
    """
    import importlib.util

    # A package that is in the venv and not in the base installation: whichever
    # third-party package this test's own environment happens to carry.
    installed = [
        name for name in ("numpy", "pandas", "scipy", "pytest", "httpx")
        if importlib.util.find_spec(name) is not None
    ]
    if not installed:
        pytest.skip("no third-party package in this environment to look for")
    name = installed[0]
    scratch = tmp_path / "scratch"
    scratch.mkdir()
    candidate = scratch / "candidate.py"
    candidate.write_text(f"import {name}\nprint({name}.__name__)\n", encoding="utf-8")
    completed = _run(scratch, [str(candidate)], timeout=60.0)
    assert completed.stdout.strip().splitlines()[-1] == name


def test_appcontainer_passes_the_environment_through_the_launcher_not_the_parent(tmp_path, monkeypatch):
    monkeypatch.setenv("SCIENCE_AGENT_EVOLVE_INTERNAL_TOKEN", "sidecar-secret")
    monkeypatch.setenv("OPENAI_API_KEY", "sk-secret")
    command, launcher_env = _command(
        tmp_path, SandboxCapability(backend="appcontainer"), extra_env={"SCIENCE_AGENT_SHARDS": "1,2"},
    )
    end = command.index("--")
    passed = dict(entry.split("=", 1) for entry in command[:end] if "=" in entry and not entry.startswith("--"))

    # What the run staged for the candidate arrives, and so do the thread caps.
    assert passed["SCIENCE_AGENT_SHARDS"] == "1,2"
    assert passed["OMP_NUM_THREADS"] == "1"
    # Every spelling of the temp directory is the scratch.
    for key in ("TMPDIR", "TEMP", "TMP"):
        assert passed[key] == str(tmp_path.resolve())
    # The sidecar's own secrets never enter the block the candidate reads,
    # neither through `--env` nor through the environment the launcher runs in.
    assert "SCIENCE_AGENT_EVOLVE_INTERNAL_TOKEN" not in passed
    assert "OPENAI_API_KEY" not in passed
    assert "SCIENCE_AGENT_EVOLVE_INTERNAL_TOKEN" not in launcher_env
    assert "OPENAI_API_KEY" not in launcher_env


def test_appcontainer_denies_the_network_and_bounds_the_run(tmp_path):
    command, _ = _command(tmp_path, SandboxCapability(backend="appcontainer"))
    assert "--no-network" in command
    # 12.5s rounded up to whole milliseconds: never a shorter budget than asked.
    assert command[command.index("--timeout-ms") + 1] == "13000"


def test_appcontainer_starts_the_interpreter_isolated_with_I(tmp_path, monkeypatch):
    launcher = str(tmp_path / "backend" / "sdbox.exe")
    monkeypatch.setattr(sys, "executable", r"D:\app\python\python.exe")
    command, _ = _command(tmp_path, SandboxCapability(backend="appcontainer", sdbox_path=launcher), inner=["_entry.py"])
    assert command[0] == launcher
    assert command[command.index("--") + 1:] == [sys.executable, "-I", "_entry.py"]


def test_appcontainer_uses_a_fresh_profile_for_every_launch(tmp_path):
    first, _ = _command(tmp_path, SandboxCapability(backend="appcontainer"))
    second, _ = _command(tmp_path, SandboxCapability(backend="appcontainer"))
    # The launcher revokes what a launch granted when it exits; a shared name
    # would let a later run inherit an earlier one's grants.
    assert first[first.index("--profile") + 1] != second[second.index("--profile") + 1]


def test_no_backend_still_refuses_rather_than_falling_back(tmp_path):
    with pytest.raises(SandboxUnavailable, match="no candidate isolation"):
        sandbox_command(tmp_path, ["x.py"], capability=SandboxCapability(), timeout=10.0)


@needs_appcontainer
def test_the_appcontainer_blocks_the_writes_and_network_it_claims_to_block(tmp_path):
    """Run a candidate through the real launcher and assert the OS agreed."""
    scratch = tmp_path / "scratch"
    scratch.mkdir()
    outside = tmp_path / "outside.txt"
    candidate = scratch / "candidate.py"
    candidate.write_text(
        "import json, os, socket\n"
        "result = {}\n"
        "def attempt(key, fn):\n"
        "    try:\n"
        "        result[key] = fn()\n"
        "    except Exception as exc:\n"
        "        result[key] = type(exc).__name__\n"
        "def write_then_report(path, mode):\n"
        "    def run():\n"
        "        with open(path, mode) as handle:\n"
        "            handle.write('x')\n"
        "        return 'allowed'\n"
        "    return run\n"
        "def read_then_report(path):\n"
        "    def run():\n"
        "        with open(path, 'rb') as handle:\n"
        "            handle.read(1)\n"
        "        return 'read'\n"
        "    return run\n"
        f"attempt('outside_write', write_then_report({str(outside)!r}, 'w'))\n"
        "attempt('profile_read', read_then_report(os.path.join(os.environ['USERPROFILE'], 'NTUSER.DAT')))\n"
        f"attempt('inside_write', write_then_report({str(scratch / 'inside.txt')!r}, 'w'))\n"
        "def connect():\n"
        "    socket.create_connection(('1.1.1.1', 53), timeout=3).close()\n"
        "    return 'allowed'\n"
        "attempt('network', connect)\n"
        "print(json.dumps(result))\n",
        encoding="utf-8",
    )
    completed = _run(scratch, [str(candidate)], timeout=60.0)
    payload = json.loads(completed.stdout.strip().splitlines()[-1])

    assert payload["outside_write"] != "allowed"
    assert payload["profile_read"] != "read"
    assert payload["inside_write"] == "allowed", "a candidate must be able to use its scratch"
    assert payload["network"] != "allowed"
    assert not outside.exists(), "and the write really did not land"


@needs_appcontainer
def test_the_appcontainer_loads_the_extensions_a_candidate_needs(tmp_path):
    """`ssl`, `ctypes` and `hashlib` must initialise inside the container.

    A regression guard. The launcher once enabled a process-creation policy
    that made every extension linking a library with its own initialiser fail
    with STATUS_DLL_INIT_FAILED while pure extensions loaded normally, so a
    candidate needing `ssl` died on import and nothing here noticed. This
    candidate imports exactly those.
    """
    scratch = tmp_path / "scratch"
    scratch.mkdir()
    candidate = scratch / "candidate.py"
    candidate.write_text(
        "import ctypes, hashlib, json, ssl\n"
        # `WinDLL` goes through libffi to bind a function out of a system
        # library, so a bound function is the proof that libffi initialised.
        "libffi = bool(ctypes.WinDLL('kernel32', use_last_error=True).GetCurrentProcess)\n"
        "print(json.dumps({'openssl': ssl.OPENSSL_VERSION, 'sha256': hashlib.sha256(b'x').hexdigest()[:8],\n"
        "                  'libffi': libffi}))\n",
        encoding="utf-8",
    )
    completed = _run(scratch, [str(candidate)], timeout=60.0)
    payload = json.loads(completed.stdout.strip().splitlines()[-1])
    assert payload["openssl"].startswith("OpenSSL")
    assert payload["sha256"] == "2d711642"
    assert payload["libffi"] is True


@needs_appcontainer
def test_the_appcontainer_ends_a_candidate_that_ignores_its_deadline(tmp_path):
    scratch = tmp_path / "scratch"
    scratch.mkdir()
    # The launcher's own timeout is the one under test, so the budget is the
    # launcher's: one second, and this process waits far longer than that.
    command, env = sandbox_command(
        scratch, ["-c", "import time; time.sleep(60)"], capability=_confining_capability(), timeout=1.0,
    )
    completed = subprocess.run(command, capture_output=True, text=True, timeout=120, env=env, cwd=str(scratch))
    assert completed.returncode == 124, "the launcher's timeout must end the candidate"


@needs_appcontainer
def test_a_stopped_run_leaves_no_appcontainer_profile_or_grant_behind(tmp_path):
    """A stop must let the launcher revoke what it granted.

    The launcher revokes its access grants and deletes its AppContainer
    profile only once the candidate it started has ended. A stop that killed
    the launcher together with the candidate skipped both, so every stopped
    or timed-out run left a registered profile and an access entry on every
    directory it had granted. This stops a run the way the service does and
    asserts nothing of that launch is left.
    """
    from sciencediscovery_evolve.sandbox_run import RunStopped, run_killable

    scratch = tmp_path / "scratch"
    scratch.mkdir()
    started = scratch / "started"
    command, env = sandbox_command(
        scratch,
        ["-c", f"open(r'{started}', 'w').close(); import time; time.sleep(600)"],
        capability=_confining_capability(),
        timeout=600.0,
    )
    profile = command[command.index("--profile") + 1]
    # The SID is what an access entry names, and it is derivable from the
    # profile's name alone, before and after the launch alike.
    sid = _profile_sid(profile)

    def should_stop():
        # True once the candidate is running inside the container, so the stop
        # lands on a launch that has already granted what it will grant.
        return started.exists()

    try:
        with pytest.raises(RunStopped):
            run_killable(command, cwd=str(scratch), env=env, timeout=600.0, should_stop=should_stop)
        assert started.exists(), "the stop must have found the candidate running, not an empty launch"
        # Checked before anything is cleaned up: a stop that left the launch
        # behind must fail here, and must not be tidied away first.
        assert profile not in _registered_profile_names(), f"the profile {profile} outlived the run"
        for root in _appcontainer_read_roots():
            assert sid.encode("ascii") not in _access_list(root), f"the access entry for {profile} is still on {root}"
    finally:
        # A failed run leaves its launch behind; take it away so that a failing
        # test costs the next one nothing. Only the launch this test started.
        _delete_profile_and_grants(profile, sid, _appcontainer_read_roots())


def _profile_sid(name):
    """The SID an AppContainer profile with this name has, whether or not it exists."""
    import ctypes
    from ctypes import wintypes

    userenv = ctypes.WinDLL("userenv", use_last_error=True)
    userenv.DeriveAppContainerSidFromAppContainerName.argtypes = [wintypes.LPCWSTR, ctypes.POINTER(ctypes.c_void_p)]
    userenv.DeriveAppContainerSidFromAppContainerName.restype = wintypes.LONG
    advapi32 = ctypes.WinDLL("advapi32", use_last_error=True)
    advapi32.ConvertSidToStringSidW.argtypes = [ctypes.c_void_p, ctypes.POINTER(wintypes.LPWSTR)]
    advapi32.ConvertSidToStringSidW.restype = wintypes.BOOL
    kernel32 = ctypes.WinDLL("kernel32")
    kernel32.LocalFree.argtypes = [ctypes.c_void_p]
    kernel32.LocalFree.restype = ctypes.c_void_p

    sid = ctypes.c_void_p()
    if userenv.DeriveAppContainerSidFromAppContainerName(name, ctypes.byref(sid)) != 0 or not sid.value:
        pytest.fail(f"cannot derive the SID of profile {name}")
    try:
        text = wintypes.LPWSTR()
        if not advapi32.ConvertSidToStringSidW(sid, ctypes.byref(text)):
            pytest.fail(f"cannot render the SID of profile {name}")
        try:
            return text.value
        finally:
            kernel32.LocalFree(ctypes.cast(text, ctypes.c_void_p))
    finally:
        kernel32.LocalFree(sid)


def _access_list(path):
    """The access control list of ``path`` as ``icacls`` prints it.

    Read as bytes: ``icacls`` writes in the console code page, and only ASCII
    SIDs and account names are ever looked for in it.
    """
    return subprocess.run(["icacls", str(path)], capture_output=True, check=False).stdout


def _delete_profile_and_grants(profile, sid, roots):
    """Undo a launch that was left behind, so a failing test leaves nothing.

    Best effort, and only for the launch this test started.
    """
    import ctypes

    ctypes.WinDLL("userenv").DeleteAppContainerProfile(profile)
    for root in roots:
        # The SID is ASCII, so passing it as an argument needs no encoding care;
        # `icacls` only reads it.
        subprocess.run(["icacls", str(root), "/remove", f"*{sid}"], capture_output=True, check=False)


def _registered_profile_names():
    """The names of every AppContainer profile registered for this user."""
    import winreg

    names = set()
    path = r"Software\Classes\Local Settings\Software\Microsoft\Windows\CurrentVersion\AppContainer\Mappings"
    with winreg.OpenKey(winreg.HKEY_CURRENT_USER, path) as root:
        for index in range(winreg.QueryInfoKey(root)[0]):
            try:
                names.add(winreg.QueryValueEx(winreg.OpenKey(root, winreg.EnumKey(root, index)), "Moniker")[0])
            except OSError:
                continue
    return names


def test_the_launcher_is_resolved_on_this_process_path_when_given_as_a_name(tmp_path, monkeypatch):
    seen = []

    def which(name, *args, **kwargs):
        seen.append(name)
        return r"C:\tools\sdbox.exe" if name == "sdbox.exe" else shutil.which(name)

    monkeypatch.setattr(shutil, "which", which)
    command, _ = _command(tmp_path, SandboxCapability(backend="appcontainer", sdbox_path="sdbox.exe"))
    assert command[0] == r"C:\tools\sdbox.exe"


def test_temporary_files_stay_in_the_scratch_by_default(tmp_path):
    # Nothing in the backend may widen the write grants: the scratch is the one
    # writable root, whichever spelling of the temp directory a library asks for.
    command, _ = _command(tmp_path, SandboxCapability(backend="appcontainer"))
    assert command.count("--rw") == 1


@needs_appcontainer
def test_named_pipe_creation_is_blocked_so_multiprocessing_pool_fails(tmp_path):
    """W23: the known constraint, pinned so a behavior change cannot pass silently.

    The AppContainer profile denies named-pipe creation (the same root cause
    class as the shell broker decision). ``multiprocessing.Pool`` needs a
    listener pipe before any worker starts, so a candidate that uses Pool
    fails with ``OSError`` WinError 5 (access denied) inside the container,
    while thread-based concurrency is unaffected.

    If this test ever FAILS with a successful Pool, the container boundary
    changed: raise the finding with the maintainers (the shipped copy and
    the docs both state the constraint, W23 is the open item deciding
    whether to document or relax it). If it fails with a DIFFERENT error
    than pipe denial, something else moved — investigate before touching
    the assertion.
    """
    inner = (
        "-c",
        "import multiprocessing\n"
        "try:\n"
        "    with multiprocessing.Pool(1) as pool:\n"
        "        pool.map(abs, [-1])\n"
        "    print('POOL-OK')\n"
        "except OSError as err:\n"
        "    print('PIPE-DENIED', err.winerror)\n"
        "except Exception as err:  # noqa: BLE001 - report whatever shape\n"
        "    print('OTHER-FAILURE', type(err).__name__)\n",
    )
    command, env = sandbox_command(tmp_path, list(inner), capability=_confining_capability(), timeout=240)
    completed = subprocess.run(command, capture_output=True, text=True, timeout=240, env=env, cwd=str(tmp_path))
    # The candidate itself runs to completion either way: the constraint is
    # about what Pool can do inside, not about the run failing.
    assert completed.returncode == 0, (completed.stdout or "")[-400:] + (completed.stderr or "")[-600:]
    if "POOL-OK" in (completed.stdout or ""):
        pytest.fail(
            "multiprocessing.Pool succeeded inside the AppContainer — the "
            "named-pipe constraint moved. Update the shipped docs and W23 "
            "with the maintainers before adjusting this pin."
        )
    # The documented failure shape: access denied on the listener pipe.
    assert "PIPE-DENIED 5" in (completed.stdout or ""), (
        f"Pool failed with an unexpected shape: {(completed.stdout or '')[-300:]}"
    )
