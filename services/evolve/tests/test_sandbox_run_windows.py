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

"""On Windows a run that is not confined by the AppContainer launcher is ended at once.

A stop or a timeout ends a confined run by letting the launcher clean up
(``end_confined_run``), which waits for the launcher to exit. Only the launcher
itself is waited for: a run executed directly — the candidate interpreter with
no launcher around it — must be ended with the whole tree immediately, or every
stop keeps the candidate running for the launcher's cleanup window and logs a
warning about a launcher that is not there.

This file is Windows-only because that is where the two ways of ending a run
exist; on other platforms ``run_killable`` signals the process group. It does
not need ``sdbox.exe``: the run it ends is never confined.
"""

from __future__ import annotations

import logging
import os
import subprocess
import sys
import threading
import time
from pathlib import Path

import pytest

pytestmark = pytest.mark.science_tags(category="ut", os="windows", arch=("amd64", "arm64"))

from sciencediscovery_evolve.sandbox_run import RunStopped, run_killable  # noqa: E402
from sciencediscovery_evolve.vendor.puct.sandbox import SandboxCapability, sandbox_command  # noqa: E402

#: Well inside the launcher's cleanup window, and loose enough for a slow host.
_SECONDS = 3.0
_LOGGER = "sciencediscovery.evolve.sandbox_run"


def _sleeping_interpreter() -> list:
    """An interpreter with no child of its own.

    The interpreter of a ``uv`` virtual environment is a trampoline that
    starts the real one as its child, and ending "the direct children" happens
    to reach that one — which hid this defect on such a host. The base
    interpreter runs the code itself, as the frozen one the installer ships
    does, so it is the case that must not wait.
    """
    base = Path(sys.base_prefix) / "python.exe"
    interpreter = str(base) if base.is_file() else sys.executable
    return [interpreter, "-I", "-c", "import time; time.sleep(600)"]


@pytest.fixture(name="warnings_logged")
def _warnings_logged_fixture():
    """Every warning ``sandbox_run`` logs while the test runs."""
    logger = logging.getLogger(_LOGGER)
    previous_level = logger.level

    class Collector(logging.Handler):
        def __init__(self) -> None:
            super().__init__()
            self.messages: list = []

        def emit(self, record: logging.LogRecord) -> None:
            self.messages.append(record.getMessage())

    collector = Collector()
    logger.addHandler(collector)
    logger.setLevel(logging.WARNING)
    try:
        yield collector.messages
    finally:
        logger.removeHandler(collector)
        logger.setLevel(previous_level)


def _direct_command(scratch: Path):
    """The command ``sandbox_command`` builds for a direct run, on the base interpreter.

    Built by ``sandbox_command`` so that what is ended is the command the
    product really starts, with one substitution: its interpreter is the one
    this process runs under, which in a ``uv`` virtual environment is a
    trampoline with a child of its own (see ``_sleeping_interpreter``). The
    base interpreter is swapped in for the same reason as there.
    """
    command, env = sandbox_command(
        scratch, ["-c", "import time; time.sleep(600)"],
        capability=SandboxCapability(backend="direct"), timeout=600.0,
    )
    sleeping = _sleeping_interpreter()
    assert command[:2] == [sys.executable, "-I"], command
    return [sleeping[0], *command[1:]], env


def test_a_stopped_direct_run_ends_at_once(tmp_path: Path, warnings_logged: list) -> None:
    stop = threading.Event()
    threading.Timer(0.5, stop.set).start()
    command, env = _direct_command(tmp_path)
    started = time.monotonic()
    with pytest.raises(RunStopped):
        run_killable(command, cwd=tmp_path, env=env, timeout=600.0, should_stop=stop.is_set)
    # 0.5s until the stop, one poll to notice it. The launcher's cleanup window,
    # which this run must never wait for, is 10s.
    assert time.monotonic() - started < _SECONDS
    assert not [message for message in warnings_logged if "launcher" in message], warnings_logged


def test_a_direct_run_that_times_out_ends_at_once(tmp_path: Path, warnings_logged: list) -> None:
    command, env = _direct_command(tmp_path)
    started = time.monotonic()
    with pytest.raises(subprocess.TimeoutExpired):
        run_killable(command, cwd=tmp_path, env=env, timeout=0.5, should_stop=lambda: False)
    assert time.monotonic() - started < _SECONDS
    assert not [message for message in warnings_logged if "launcher" in message], warnings_logged


def test_an_interpreter_with_no_child_is_ended_at_once(tmp_path: Path, warnings_logged: list) -> None:
    """The case the virtual environment's trampoline hides: nothing to end but the process itself."""
    command = _sleeping_interpreter()
    started = time.monotonic()
    with pytest.raises(subprocess.TimeoutExpired):
        run_killable(command, cwd=tmp_path, env=dict(os.environ), timeout=0.5, should_stop=lambda: False)
    assert time.monotonic() - started < _SECONDS
    assert not [message for message in warnings_logged if "launcher" in message], warnings_logged
