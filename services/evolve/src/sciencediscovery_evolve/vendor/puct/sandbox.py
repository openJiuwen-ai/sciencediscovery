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

"""What actually confines a candidate.

Lifted from `examples/era/_era_support.py` (see `__init__.py` for the upstream
commit), with one deliberate change: **the backend is supplied by the caller
rather than probed here.**

Upstream asks `shutil.which("bwrap")` and assumes the answer means it works.
This repository has already paid for the knowledge that it does not: inside a
container, bwrap may need `--disable-userns`, and a fresh procfs mount can be
refused so the profile has to fall back to a bind. That knowledge lives in the
Node-side probe (`packages/sandbox-capability`), which runs once and hands the
result down with the run request. Asking twice, in two languages, is how the two
answers start to disagree.

.. danger:: The AST gate is not the boundary here, and must not be read as one.

   This workload needs pandas, numpy and scikit-learn — a stack that can read
   files and spawn processes — so admitting it admits most of what a gate would
   otherwise stop. What confines a candidate is this file: **Bubblewrap** on
   Linux, **Seatbelt** on macOS, both denying network access and confining
   writes to a scratch directory, with CPU / address-space / file-size / fd /
   process limits applied by the runner inside.

   The Bubblewrap profile binds the root **read-only** rather than a handful of
   directories: a candidate's imports live wherever the interpreter was
   installed, and enumerating those would be a guess that fails differently on
   every host. Reads are therefore open on both platforms; writes and the
   network are not. That is a weaker boundary than a per-directory allowlist and
   it is stated rather than glossed.

   Windows confines candidates the same way through **AppContainer**, the
   OS's own application-isolation mechanism, driven by the ``sdbox.exe``
   launcher the desktop ships (``backend="appcontainer"``). AppContainer is
   ACL-based rather than mount-based: the candidate sees host paths, and every
   path it may open has to be granted to the container explicitly. So this
   backend grants exactly two things — the interpreter's own tree, read-only,
   and the scratch directory, read-write — and passes the environment through
   the launcher's ``--env`` because the container never inherits one. The
   network is denied by giving the container no capabilities at all.

   ``direct`` is not a sandbox: the candidate runs with the user's own file,
   network and environment access. The control plane only hands it down for an
   installation that opted in *and* a goal that carries the user's own
   confirmation, so the refusal lives there rather than here. What this file
   still does for direct runs is pass a scrubbed environment instead of this
   process's, so the candidate is not handed the sidecar's internal token.

   It is checked against the kernel rather than by reading the profile back —
   see `tests/test_puct_sandbox.py` and `tests/test_puct_appcontainer.py`.
"""

from __future__ import annotations

import math
import os
import shutil
import subprocess
import sys
import sysconfig
import uuid
from dataclasses import dataclass
from functools import lru_cache
from pathlib import Path
from typing import Mapping, Dict, List, Optional, Sequence, Tuple

_SEATBELT_PROFILE = """(version 1)
(allow default)
(deny network*)
(deny file-write*)
(allow file-write-data (literal "/dev/null") (literal "/dev/urandom") (literal "/dev/zero"))
(allow file-write* (subpath "{scratch}"))
"""

#: Threads are capped at one because ``RLIMIT_CPU`` counts CPU seconds across
#: all of them: an OpenBLAS that helpfully starts eight threads burns a
#: 60-second budget in eight wall-clock seconds, and the candidate is then
#: killed for being fast. Upstream sets no thread policy and has no CPU limit to
#: protect.
_THREAD_ENV = {
    "OMP_NUM_THREADS": "1",
    "OPENBLAS_NUM_THREADS": "1",
    "MKL_NUM_THREADS": "1",
    "NUMEXPR_NUM_THREADS": "1",
    "VECLIB_MAXIMUM_THREADS": "1",
    "JOBLIB_MULTIPROCESSING": "0",
    "PYTHONDONTWRITEBYTECODE": "1",
}


class SandboxUnavailable(RuntimeError):
    """Raised instead of running model-written code unconfined."""


@dataclass(frozen=True)
class SandboxCapability:
    """What the control plane's probe found, handed down with the run.

    ``backend`` is ``"bwrap"``, ``"seatbelt"``, ``"appcontainer"``, ``"direct"``
    or ``None``. The two flags are the container-specific corrections this
    repository learned the hard way and that a bare ``which bwrap`` cannot see.

    ``"appcontainer"`` is Windows. ``sdbox_path`` names the launcher the control
    plane probed, absolute, for the same reason ``bwrap_path`` is: a bare name
    would be resolved again here, against a different PATH, and the launcher
    that confines the candidate would not be the one that was tested.

    ``"direct"`` is not isolation: the candidate runs with the sidecar's own
    interpreter and the user's own file, network and environment access. The
    control plane only sends it for an installation that opted in, and it
    refuses a run whose goal does not carry the user's confirmation — so this
    side can trust the backend it is told, the same way it trusts the bwrap
    path.
    """

    backend: Optional[str] = None
    bwrap_path: str = "bwrap"
    #: Some container runtimes refuse the user namespace unshare.
    disable_userns: bool = False
    #: ``"proc"`` mounts a fresh procfs; ``"bind"`` is the fallback for hosts
    #: that refuse it.
    proc_mode: str = "proc"
    #: The Windows AppContainer launcher (``sdbox.exe``), used by
    #: ``backend="appcontainer"``.
    sdbox_path: str = "sdbox.exe"

    @property
    def available(self) -> bool:
        return self.backend in ("bwrap", "seatbelt", "appcontainer", "direct")


@lru_cache(maxsize=1)
def _bwrap_can_start(bwrap_path: str) -> bool:
    """Whether this bwrap can actually build a namespace, not merely exist.

    A container can carry the binary and still refuse the unshare -- a seccomp
    filter or a missing CAP_SYS_ADMIN is enough -- and then every caller that
    trusted ``which`` fails deep inside a candidate run with a message about
    namespaces. Asking once here costs one process and turns that into an
    honest "no sandbox".
    """
    try:
        return subprocess.run(
            [bwrap_path, "--ro-bind", "/", "/", "--dev", "/dev", "true"],
            stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=30,
        ).returncode == 0
    except (OSError, subprocess.SubprocessError):
        return False


def detect_local_capability() -> SandboxCapability:
    """A local fallback for tests and for a sidecar started without a probe.

    Deliberately not used on the run path: the control plane's probe is the
    authority, because it knows about the container corrections.
    """
    bwrap_path = shutil.which("bwrap")
    if bwrap_path and _bwrap_can_start(bwrap_path):
        return SandboxCapability(backend="bwrap", bwrap_path=bwrap_path)
    if sys.platform == "darwin" and Path("/usr/bin/sandbox-exec").exists():
        return SandboxCapability(backend="seatbelt")
    return SandboxCapability()


def _python_roots() -> List[str]:
    """Directories a candidate's ``import sklearn`` has to be able to read.

    The interpreter here is this process's own — a virtualenv, a conda prefix, a
    Homebrew cellar — and its packages live wherever the installer put them.
    """
    roots = {sys.prefix, sys.base_prefix, str(Path(sys.executable).resolve().parent)}
    for key in ("purelib", "platlib", "stdlib", "platstdlib"):
        path = sysconfig.get_paths().get(key)
        if path:
            roots.add(path)
    return sorted(root for root in roots if root and Path(root).exists())


#: What a direct-execution candidate inherits from this process's environment.
#:
#: An allowlist, not ``os.environ``. The sidecar holds the control plane's
#: internal token, and a candidate is model-written code; handing it the whole
#: environment would hand it that credential. These entries are what a Python
#: interpreter and the common scientific stack need in order to start and
#: import on Windows, and none of them names a secret.
_DIRECT_ENV_KEYS = (
    "SYSTEMDRIVE", "SYSTEMROOT", "WINDIR", "COMSPEC", "PATHEXT", "OS",
    "USERPROFILE", "APPDATA", "LOCALAPPDATA", "PROGRAMDATA", "PUBLIC",
    "NUMBER_OF_PROCESSORS", "PROCESSOR_ARCHITECTURE", "PROCESSOR_IDENTIFIER",
)


def _direct_env(scratch: Path) -> Dict[str, str]:
    """The environment for a run with no sandbox (Windows).

    ``PATH`` is kept because candidates and their evaluators legitimately call
    out to the interpreter and to command-line tools; the thread caps are kept
    because they are still what stops an OpenBLAS import from multiplying the
    CPU a timeout measures. Everything else is either allowlisted above or
    pointed at the scratch directory, so the candidate's temporaries stay with
    the rest of its run.
    """
    env = dict(_THREAD_ENV)
    env["PATH"] = os.environ.get("PATH", "")
    for key in _DIRECT_ENV_KEYS:
        value = os.environ.get(key)
        if value:
            env[key] = value
    # `tempfile` checks TMPDIR first and falls back to TEMP/TMP; all three point
    # at the scratch directory so the three cannot disagree.
    for key in ("TMPDIR", "TEMP", "TMP"):
        env[key] = str(scratch)
    return env


def sandbox_command(
    scratch: Path,
    inner: Sequence[str],
    *,
    capability: SandboxCapability,
    timeout: float,
    extra_env: Optional[Mapping[str, str]] = None,
) -> Tuple[List[str], Dict[str, str]]:
    """Wrap ``inner`` (a python argv tail) in this platform's isolation.

    Raises :class:`SandboxUnavailable` when there is no backend. That refusal is
    the point: a candidate is model-written Python that gets executed, and
    running it unconfined because the sandbox is missing would be the wrong way
    to make anything portable. Upstream ships ``Sandbox.run`` as a
    ``NotImplementedError`` reading "Must provide a sandbox for executing
    untrusted code" — this is that.
    """
    if not capability.available:
        raise SandboxUnavailable(
            "no candidate isolation available: install Bubblewrap (bwrap) on Linux, "
            "run on macOS where sandbox-exec ships with the system, or on Windows "
            "repair the bundled AppContainer launcher (sdbox.exe) or confirm direct "
            "execution for this run"
        )

    scratch = scratch.resolve()

    if capability.backend == "direct":
        # Windows only, and only for a goal that carries the user's
        # confirmation — the control plane checks that before a run reaches
        # this point. There is nothing to confine with: the interpreter starts
        # as this process's own user, so the only work left here is to avoid
        # handing the candidate the sidecar's secrets through the environment
        # and to keep its temporaries in the scratch directory with the rest of
        # its files.
        direct_env = _direct_env(scratch)
        if extra_env:
            direct_env.update(extra_env)
        return [sys.executable, "-I", *inner], direct_env

    if capability.backend == "appcontainer":
        return _appcontainer_command(scratch, inner, capability=capability, timeout=timeout,
                                     extra_env=extra_env)

    env = dict(_THREAD_ENV)
    env["TMPDIR"] = str(scratch)
    env["PATH"] = "/usr/bin:/bin"
    # Folded in *before* the per-backend plumbing, because the two backends
    # deliver the environment through different holes and only one of them
    # forgives the caller. Seatbelt inherits the subprocess env, so extras
    # merged into `subprocess.run(env=...)` arrive; bubblewrap runs with
    # `--clearenv` and re-adds exactly what is `--setenv`-ed — extras passed
    # any other way are silently absent. That asymmetry shipped: on Linux the
    # scripted evaluator saw no SCIENCE_AGENT_SHARDS and no result path, so it
    # graded every shard identically (the held-out gate was a re-read of the
    # rollout) and only survived at all via the stdout fallback. Tested on
    # macOS, where none of that reproduces.
    if extra_env:
        env.update(extra_env)

    if capability.backend == "bwrap":
        command = [
            _resolve_backend(capability.bwrap_path),
            # A read-only root rather than a handful of binds: the candidate's
            # imports are spread across the interpreter prefix and site-packages,
            # and enumerating those would be a guess that fails differently on
            # every host. Writes are still denied everywhere but the scratch
            # bind, and the network is still unshared.
            "--ro-bind", "/", "/",
        ]
        command.extend(("--proc", "/proc") if capability.proc_mode == "proc"
                       else ("--bind", "/proc", "/proc"))
        command.extend([
            "--dev", "/dev",
            # No `--tmpfs /tmp` here, deliberately. A tmpfs over `/tmp` is a
            # *writable* filesystem outside the scratch bind, so it breaks the
            # only two promises this profile makes, in both directions at once.
            # Writes: anything under `/tmp` succeeded, landing in a throwaway
            # mount the host never sees — `tests/test_puct_sandbox.py` caught
            # exactly that, because pytest's `tmp_path` lives under `/tmp`.
            # Reads: it also hid every host path under `/tmp`, so a dataset
            # staged there — again the default for anything temporary —
            # vanished, and a candidate failed with `FileNotFoundError` on its
            # own training data rather than on its own logic. The read-only
            # root above already supplies `/tmp`; leaving it alone keeps reads
            # uniformly open and writes uniformly denied. `TMPDIR` points at
            # the scratch bind, so `tempfile` still has somewhere to go.
            "--bind", str(scratch), str(scratch),
            "--unshare-net",
            "--die-with-parent",
            "--clearenv",
        ])
        if capability.disable_userns:
            # The two travel together: bubblewrap refuses `--disable-userns`
            # without `--unshare-user`, because "the sandbox may not create
            # further user namespaces" is only enforceable from inside one. The
            # control plane's probe pairs them too — that pairing is what it
            # verified works on this host, and sending half of it here means
            # running a profile nobody probed.
            command.extend(("--unshare-user", "--disable-userns"))
        for name, value in env.items():
            command.extend(("--setenv", name, value))
        for root in _python_roots():
            command.extend(("--ro-bind-try", root, root))
        command.extend((sys.executable, "-I", *inner))
        return command, env

    profile = scratch / "sandbox.sb"
    # `.resolve()` above matters: `tempfile` hands back `/var/folders/...`,
    # `/var` is a symlink to `/private/var`, and Seatbelt matches the resolved
    # path.
    profile.write_text(_SEATBELT_PROFILE.format(scratch=str(scratch)), encoding="utf-8")
    command = ["/usr/bin/sandbox-exec", "-f", str(profile), sys.executable, "-I", *inner]
    return command, {**os.environ, **env}


def _resolve_backend(path: str) -> str:
    """The sandbox binary, resolved against *this process's* PATH.

    Not the candidate's. `sandbox_command` hands the child a minimal
    ``PATH=/usr/bin:/bin`` to constrain what a candidate can exec — and
    ``subprocess.run(env=...)`` resolves the executable against that same PATH,
    so a bare ``bwrap`` would be looked up there too. On a host with two
    bubblewraps (a new one in ``/usr/local/bin``, the distro's in ``/usr/bin``)
    the control plane probes one and the candidate is confined by the other.
    That was not hypothetical: the older binary has no ``--clearenv``, and the
    run failed reporting that the *baseline program* would not run.

    Using the candidate's PATH to find the sandbox is a category error. This
    resolves it before the environment is narrowed, and leaves an absolute path
    alone.
    """
    if "/" in path:
        return path
    return shutil.which(path) or path


#: Where the Windows AppContainer launcher looks for the interpreter it starts.
#: Only the system directories: the host PATH may name private directories that
#: have not been granted, and a candidate has no reason to exec anything else.
_APPCONTAINER_PATH = os.pathsep.join(
    [os.path.join(os.environ.get("SystemRoot", r"C:\Windows"), "System32"),
     os.environ.get("SystemRoot", r"C:\Windows")]
)


def _appcontainer_read_roots() -> List[str]:
    """The directories the interpreter needs to read in order to start.

    AppContainer is ACL-based: nothing is readable that was not granted, so
    this has to cover every file the interpreter opens before and while it runs
    a candidate: the executable, its DLLs and its packages.

    The list is derived from ``sys.executable`` and not from ``sys.prefix`` /
    ``sysconfig``. Those describe *this* process, which is the right answer
    only when the candidate runs on this process's own interpreter, and a read
    grant is not something to hand out on an assumption. What the loader opens
    first is the executable, so its directory is always granted. A frozen
    PyInstaller launcher keeps everything it loads beside it in ``_internal``,
    so that one directory is the whole interpreter. A plain ``python.exe`` on
    Windows finds its standard library and its packages in that same directory
    tree, unless it is a venv, whose ``pyvenv.cfg`` ``home`` names the base
    installation the standard library and the DLLs actually live in. That is
    read here rather than guessed, and granted too.

    Each root is the directory itself and never a parent of it. A parent would
    be a wider grant than the interpreter needs, and on Windows the parent of
    ``C:\\Python312\\python.exe`` is the drive root.
    """
    executable = Path(sys.executable).resolve()
    roots = {str(executable.parent)}
    # `pyvenv.cfg` sits in the venv's root, one level above `Scripts`.
    venv = executable.parent.parent
    base = venv / "pyvenv.cfg"
    if base.exists():
        # The venv's root is granted too, and not only read here. Python finds
        # its packages by reading this file at startup; denied it, the
        # interpreter inside the container comes up as the bare base
        # installation, with the venv's site-packages missing from sys.path,
        # and a candidate that imports numpy fails with ModuleNotFoundError
        # rather than a permission error. The root holds that file, `Scripts`
        # and `Lib` alone — a project's own source lives outside it — so
        # granting it widens nothing but the packages the candidate is meant
        # to have.
        roots.add(str(venv))
        for line in base.read_text(encoding="utf-8").splitlines():
            key, separator, value = line.partition("=")
            if separator and key.strip().lower() == "home" and value.strip():
                roots.add(str(Path(value.strip()).resolve()))
                break
    return sorted(root for root in roots if Path(root).is_dir())


def _appcontainer_read_roots_of_inner(
    inner: Sequence[str],
    granted: Sequence[str],
) -> List[str]:
    """Read roots for the first ``inner`` script, when it is not covered yet.

    The interpreter launch is ``sys.executable -I *inner`` and ``inner[0]`` is
    the script Python executes. On Linux the ERA profile binds the whole host
    filesystem read-only into the sandbox, so a runner script that lives next
    to this module is reachable as its host path. The AppContainer grants
    nothing by default (review F25): a source checkout's runner script sits
    outside the interpreter roots, and without a grant the container cannot
    read it — the candidate never starts, and the search reports every
    individual as broken.

    The grant is the script's own directory, read-only, and only when the
    script is a real file the host can read. A bare name or a file that is
    already inside a granted root widens nothing and is skipped. Frozen
    installs carry the runner inside the executable's ``_internal`` tree, so
    those are covered by the interpreter roots and this adds nothing.
    """
    if not inner:
        return []
    script = Path(inner[0])
    if not script.is_absolute():
        return []
    try:
        resolved = script.resolve(strict=True)
    except OSError:
        return []
    if not resolved.is_file():
        return []
    try:
        for root in granted:
            if resolved.is_relative_to(Path(root).resolve(strict=True)):
                return []
    except OSError:
        pass
    return [str(resolved.parent)]


def _appcontainer_command(
    scratch: Path,
    inner: Sequence[str],
    *,
    capability: SandboxCapability,
    timeout: float,
    extra_env: Optional[Mapping[str, str]] = None,
) -> Tuple[List[str], Dict[str, str]]:
    """Wrap ``inner`` in a Windows AppContainer through ``sdbox.exe``.

    The launcher never inherits an environment — it starts the command with a
    block built from the Windows variables a process needs plus whatever
    ``--env`` entries it was given — so the candidate's environment is passed
    here explicitly rather than through ``subprocess.run(env=...)``. The
    returned ``env`` is for the launcher itself (it needs ``SystemRoot`` to
    resolve its own imports); the candidate never sees it.

    A fresh profile name per launch: the launcher deletes the profile it
    created and revokes the grants it made when the launch exits, and a unique
    name keeps one run's grants from ever being another run's.

    ``--timeout-ms`` is passed as well as the caller's own deadline. The
    caller ends the candidate and waits for the launcher when its deadline
    arrives (``sandbox_run.end_confined_run``), which lets the launcher revoke
    its grants and delete its profile; the launcher's own timeout covers the
    case where the caller itself was killed and never gets that far.
    """
    env = dict(_THREAD_ENV)
    # `tempfile` checks TMPDIR first and falls back to TEMP/TMP; all three point
    # at the scratch directory so the three cannot disagree, and so the
    # candidate's temporaries stay with the rest of its run.
    for key in ("TMPDIR", "TEMP", "TMP"):
        env[key] = str(scratch)
    env["HOME"] = str(scratch)
    env["PATH"] = _APPCONTAINER_PATH
    env["PYTHONDONTWRITEBYTECODE"] = "1"
    if extra_env:
        env.update(extra_env)

    command = [
        _appcontainer_launcher(capability.sdbox_path),
        "--profile", f"sciencediscovery-evolve-{os.getpid()}-{uuid.uuid4().hex[:16]}",
        "--cwd", str(scratch),
    ]
    read_roots = _appcontainer_read_roots()
    for root in _appcontainer_read_roots_of_inner(inner, read_roots):
        read_roots.append(root)
    for root in read_roots:
        command.extend(("--ro", root))
    command.extend(("--rw", str(scratch)))
    for name, value in env.items():
        command.extend(("--env", f"{name}={value}"))
    command.extend((
        "--no-network",
        "--timeout-ms", str(int(math.ceil(timeout)) * 1000),
        "--",
        sys.executable, "-I", *inner,
    ))
    # The launcher is the only thing that reads this environment, and it reads
    # it for the handful of Windows variables it keeps by default.
    launcher_env = {
        key: os.environ[key] for key in _DIRECT_ENV_KEYS if os.environ.get(key)
    }
    return command, launcher_env


def _appcontainer_launcher(path: str) -> str:
    """``sdbox.exe``, resolved against this process's PATH when given as a name.

    The same reasoning as :func:`_resolve_backend`: the control plane probed a
    specific launcher, and that is the one that should confine the candidate.
    """
    if os.path.isabs(path) or "/" in path or "\\" in path:
        return path
    return shutil.which(path) or path


def cpu_seconds_for(timeout: float) -> int:
    """The runner's ``--cpu-seconds``. At least 2: a one-second budget is spent
    before an interpreter has finished importing pandas."""
    return max(2, int(math.ceil(timeout)))
