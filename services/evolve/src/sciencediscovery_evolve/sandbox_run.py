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

"""Run a sandboxed process that a stop can end.

Scoring a candidate launches a confined process, and one of those can take a
couple of minutes. ``subprocess.run`` gives the caller nothing to interrupt it
with, so pressing stop meant waiting out every evaluation already in flight and
then every one the workers started after the flag was set: two minutes of
"stopping…" with the process still burning CPU on the box.

This is the one place those processes are launched from. It polls the search's
stop predicate while the process runs, ends the whole process group when it
turns true, and refuses to start one at all once the search is stopped.
"""

from __future__ import annotations

import logging
import os
import signal
import subprocess
import time
from pathlib import Path
from typing import Callable, Mapping, Optional, Sequence

log = logging.getLogger("sciencediscovery.evolve.sandbox_run")

#: How often a running process is checked against the stop flag. Short enough
#: that a stop feels immediate, long enough that the loop costs nothing.
_POLL_SECONDS = 0.25

#: How long a killed process gets to be reaped before we stop waiting for it.
_REAP_SECONDS = 5.0

#: How long the AppContainer launcher gets to revoke its grants and delete its
#: profile before the tree kill below stops waiting for it. Cleanup takes well
#: under a second on a healthy host; the wait is bounded so a wedged launcher
#: cannot hold a stop hostage.
_LAUNCHER_CLEANUP_SECONDS = 10.0

#: The image name of the Windows AppContainer launcher. A process running this
#: image is the one that must outlive its candidate; see `_is_appcontainer_launcher`.
_APPCONTAINER_LAUNCHER = "sdbox.exe"

StopCheck = Optional[Callable[[], bool]]


class RunStopped(RuntimeError):
    """The search was stopped while this process ran, or before it could start."""


def run_killable(
    argv: Sequence[str],
    *,
    cwd: "str | Path",
    env: Optional[Mapping[str, str]],
    timeout: float,
    should_stop: StopCheck = None,
) -> "subprocess.CompletedProcess[str]":
    """``subprocess.run(capture_output=True, text=True)`` that a stop can cut short.

    Raises ``subprocess.TimeoutExpired`` after ``timeout`` seconds, as
    ``subprocess.run`` does, and ``RunStopped`` when ``should_stop()`` turns
    true. Either way the whole process group is killed before the exception
    leaves, so nothing the candidate spawned outlives the call.
    """
    if should_stop is not None and should_stop():
        raise RunStopped("the search was stopped")

    process = subprocess.Popen(
        list(argv), cwd=str(cwd), env=dict(env) if env is not None else None,
        stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True,
        # Its own group, so a kill reaches the sandbox and everything under it
        # without touching this service. Windows has no process groups to
        # signal; a run confined by the AppContainer launcher there lets the
        # launcher clean up (`end_confined_run`), forcing the tree only if it
        # will not exit.
        start_new_session=True,
    )
    deadline = time.monotonic() + timeout
    while True:
        remaining = deadline - time.monotonic()
        try:
            stdout, stderr = process.communicate(timeout=max(0.0, min(_POLL_SECONDS, remaining)))
        except subprocess.TimeoutExpired:
            if should_stop is not None and should_stop():
                _end_run(process)
                raise RunStopped("the search was stopped") from None
            if time.monotonic() >= deadline:
                _end_run(process)
                raise subprocess.TimeoutExpired(list(argv), timeout) from None
            continue
        return subprocess.CompletedProcess(list(argv), process.returncode, stdout, stderr)


def _kill(process: "subprocess.Popen[str]") -> None:
    """End the process group and reap it. Never raises: the caller is already leaving."""
    try:
        # Windows first: `start_new_session` is a no-op there, so there is no
        # group to signal even if `os.killpg` happens to exist.
        if os.name == "nt":
            _kill_tree_windows(process)
        elif hasattr(os, "killpg"):
            os.killpg(process.pid, signal.SIGKILL)
        else:  # pragma: no cover - neither POSIX process groups nor Windows
            process.kill()
    except (ProcessLookupError, PermissionError, OSError):
        pass
    try:
        process.communicate(timeout=_REAP_SECONDS)
    except Exception:  # noqa: BLE001 - reaping is best effort
        log.warning("a killed sandbox process did not exit within %.0fs", _REAP_SECONDS)


def _kill_tree_windows(process: "subprocess.Popen[str]") -> None:
    """End the child **and everything it started** on Windows.

    ``Popen.kill`` only reaches the direct child, and a stopped search that
    leaves a candidate's own subprocesses running is the failure this module
    exists to prevent. ``start_new_session`` has no meaning here — Windows has
    no process groups to signal — so the tree is walked by ``taskkill /T``,
    which is what the Runner uses for the same reason.
    """
    try:
        subprocess.run(
            ["taskkill", "/PID", str(process.pid), "/T", "/F"],
            stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
            timeout=10, check=False,
        )
    except (OSError, subprocess.SubprocessError):
        # taskkill itself failed (missing from PATH, or wedged). Ending the
        # direct child is still better than leaving it running.
        process.kill()


def end_run(process: "subprocess.Popen[str]") -> None:
    """End a run started outside ``run_killable``.

    The same decision ``run_killable`` makes, for an engine that manages its
    own process: a run the AppContainer launcher confines lets the launcher
    clean up, and every other run is ended with the whole tree.
    """
    _end_run(process)


def _end_run(process: "subprocess.Popen[str]") -> None:
    """End a run on any platform.

    A run the AppContainer launcher confines is ended so the launcher still
    cleans up after itself. Every other run — a direct one on Windows
    included — is ended with the whole tree at once: waiting for a launcher
    that is not there would keep a stopped candidate running for the whole
    cleanup window and log a launcher warning that is not true.
    """
    if _is_appcontainer_launcher(process):
        end_confined_run(process)
        return
    _kill(process)


def _is_appcontainer_launcher(process: "subprocess.Popen[str]") -> bool:
    """Whether ``process`` is the Windows AppContainer launcher itself.

    Known from the image the process runs, not from the platform: on Windows a
    run may be confined by the launcher or executed directly, and the two are
    ended differently. Anything that keeps the answer from being read — another
    platform, a process that could not be opened — is "no", which ends the
    tree at once: the launcher's cleanup is worth having, but a candidate that
    outlives its call is the failure this module exists to prevent.
    """
    if os.name != "nt":
        return False
    import ctypes
    from ctypes import wintypes

    kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
    kernel32.OpenProcess.restype = wintypes.HANDLE
    kernel32.OpenProcess.argtypes = [wintypes.DWORD, wintypes.BOOL, wintypes.DWORD]
    kernel32.QueryFullProcessImageNameW.restype = wintypes.BOOL
    kernel32.QueryFullProcessImageNameW.argtypes = [
        wintypes.HANDLE, wintypes.DWORD, wintypes.LPWSTR, ctypes.POINTER(wintypes.DWORD),
    ]
    kernel32.CloseHandle.argtypes = [wintypes.HANDLE]

    handle = kernel32.OpenProcess(0x1000, False, process.pid)  # PROCESS_QUERY_LIMITED_INFORMATION
    if not handle:
        return False
    try:
        size = wintypes.DWORD(1024)
        image = ctypes.create_unicode_buffer(size.value)
        if not kernel32.QueryFullProcessImageNameW(handle, 0, image, ctypes.byref(size)):
            return False
    finally:
        kernel32.CloseHandle(handle)
    # The last path component, so a launcher found through PATH, a relative
    # path or an installed copy is recognised the same way.
    return os.path.basename(image.value).casefold() == _APPCONTAINER_LAUNCHER.casefold()


def end_confined_run(process: "subprocess.Popen[str]") -> None:
    """End a confined run on Windows so the launcher still cleans up after itself.

    ``sdbox.exe`` revokes the access it granted and deletes the AppContainer
    profile it created only once the candidate it started has ended — that
    cleanup is what keeps one run's grants from outliving it. A tree kill
    (``taskkill /T /F``) takes the launcher with the candidate, so neither
    happens: every stop and every timeout would leave a profile behind.

    So the candidate is ended alone first. It is the launcher's direct child
    and runs in the launcher's job object, so ending it is all the launcher
    waits for; it then revokes, deletes and exits. Only if it does not exit in
    time is the tree killed after all — a confined process must never outlive
    the call that started it, cleanup or not.
    """
    if os.name != "nt" or process.poll() is not None:
        return
    _end_direct_children(process.pid)
    try:
        process.wait(timeout=_LAUNCHER_CLEANUP_SECONDS)
    except subprocess.TimeoutExpired:
        log.warning(
            "the AppContainer launcher did not exit within %.0fs of its candidate; "
            "forcing the tree, which may leave its profile behind",
            _LAUNCHER_CLEANUP_SECONDS,
        )
        _kill_tree_windows(process)
        try:
            process.communicate(timeout=_REAP_SECONDS)
        except Exception:  # noqa: BLE001 - reaping is best effort
            pass


def _end_direct_children(pid: int) -> None:
    """End the direct children of ``pid`` and nothing else.

    The children of the launcher are the candidates it confined, and they are
    found through the toolhelp snapshot rather than ``taskkill /T`` because the
    latter takes the parent as well.
    """
    import ctypes
    from ctypes import wintypes

    class ProcessEntry32W(ctypes.Structure):
        _fields_ = [
            ("dwSize", wintypes.DWORD),
            ("cntUsage", wintypes.DWORD),
            ("th32ProcessID", wintypes.DWORD),
            ("th32DefaultHeapID", ctypes.c_void_p),
            ("th32ModuleID", wintypes.DWORD),
            ("cntThreads", wintypes.DWORD),
            ("th32ParentProcessID", wintypes.DWORD),
            ("pcPriClassBase", ctypes.c_long),
            ("dwFlags", wintypes.DWORD),
            ("szExeFile", wintypes.WCHAR * 260),
        ]

    kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
    kernel32.CreateToolhelp32Snapshot.restype = wintypes.HANDLE
    kernel32.CreateToolhelp32Snapshot.argtypes = [wintypes.DWORD, wintypes.DWORD]
    kernel32.Process32FirstW.argtypes = [wintypes.HANDLE, ctypes.POINTER(ProcessEntry32W)]
    kernel32.Process32NextW.argtypes = [wintypes.HANDLE, ctypes.POINTER(ProcessEntry32W)]
    kernel32.OpenProcess.restype = wintypes.HANDLE
    kernel32.OpenProcess.argtypes = [wintypes.DWORD, wintypes.BOOL, wintypes.DWORD]
    kernel32.TerminateProcess.argtypes = [wintypes.HANDLE, wintypes.UINT]
    kernel32.CloseHandle.argtypes = [wintypes.HANDLE]

    snapshot = kernel32.CreateToolhelp32Snapshot(0x2, 0)  # TH32CS_SNAPPROCESS
    if snapshot == wintypes.HANDLE(-1).value:
        return
    children: list = []
    try:
        entry = ProcessEntry32W()
        entry.dwSize = ctypes.sizeof(entry)
        more = kernel32.Process32FirstW(snapshot, ctypes.byref(entry))
        while more:
            if entry.th32ParentProcessID == pid:
                children.append(entry.th32ProcessID)
            more = kernel32.Process32NextW(snapshot, ctypes.byref(entry))
    finally:
        kernel32.CloseHandle(snapshot)
    for child in children:
        handle = kernel32.OpenProcess(0x0001, False, child)  # PROCESS_TERMINATE
        if not handle:
            continue
        kernel32.TerminateProcess(handle, 1)
        kernel32.CloseHandle(handle)
