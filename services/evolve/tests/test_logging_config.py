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

"""The sidecar's logger: what it redacts and where it writes.

The process is handed a one-shot run token for the API's model proxy, so a
stack trace that echoes a request header must not reach the shared log file.
The file handler is also the operator's only record of a run, so it has to be
created beneath the configured directory rather than wherever the process was
started from.
"""

from __future__ import annotations

import logging
from logging.handlers import RotatingFileHandler

import pytest

from sciencediscovery_evolve import logging_config

pytestmark = pytest.mark.science_tags(category='ut', os='linux', arch=('amd64', 'arm64'))


def _format(message: str) -> str:
    formatter = logging_config._RedactingFormatter("%(message)s")
    record = logging.LogRecord("test", logging.INFO, __file__, 1, message, None, None)
    return formatter.format(record)


def test_credentials_are_redacted_from_log_messages() -> None:
    line = _format(
        'run start token=abc123 api_key: "sk-live-xyz" '
        'Authorization: Bearer sk-db.secret-value'
    )

    assert "abc123" not in line
    assert "sk-live-xyz" not in line
    assert "sk-db.secret-value" not in line
    assert line.count("[REDACTED]") == 3


def test_a_bare_bearer_header_is_redacted_too() -> None:
    """A header echoed by a stack trace has no ``Authorization=`` in front of
    it, so the assignment rule alone would leave the token in the file."""
    line = _format("upstream replied with header Bearer abc.def-ghi_jkl")

    assert "abc.def-ghi_jkl" not in line
    assert "Bearer [REDACTED]" in line


def test_ordinary_text_is_left_alone() -> None:
    message = "run run-1 finished: 4 candidates, best 0.87"

    assert _format(message) == message


def test_the_rotating_handler_writes_beneath_the_configured_directory(
    tmp_path, monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Point the logger at a temporary directory: this asserts the configured
    path is honoured and that the file is actually created and written."""
    logs_dir = tmp_path / "logs"
    monkeypatch.setenv("SCIENCE_AGENT_LOG_DIR", str(logs_dir))
    monkeypatch.setenv("SCIENCE_AGENT_LOG_MAX_BYTES", "1024")
    monkeypatch.setenv("SCIENCE_AGENT_LOG_BACKUP_COUNT", "2")

    logger = logging_config.get_logger("rotation-file")
    try:
        assert len(logger.handlers) == 1
        handler = logger.handlers[0]
        assert isinstance(handler, RotatingFileHandler)
        assert handler.maxBytes == 1024
        assert handler.backupCount == 2

        logger.info("run rotation-check finished token=topsecret")
        handler.flush()

        log_path = logs_dir / "evolve.log"
        assert log_path.exists()
        written = log_path.read_text(encoding="utf-8")
        assert "rotation-check finished" in written
        assert "topsecret" not in written
        assert "[REDACTED]" in written
    finally:
        for handler in list(logger.handlers):
            handler.close()
            logger.removeHandler(handler)
