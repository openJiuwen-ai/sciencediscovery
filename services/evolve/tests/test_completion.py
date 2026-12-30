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

"""`completion_for`'s wire format: what actually lands in the request body.

A gateway seen in production rejects every ``temperature`` value except the
one it is configured with (``HTTP 400 invalid temperature: only 0.6 is
allowed for this model``), and both engines used to send one unconditionally
— PUCT through `completion_for`'s own default of 0.7, OpenEvolve through its
own `spec.options.get("temperature", 0.7)`. Every mutation call failed as a
result. These tests pin the fix at the one place both engines share: no
caller-supplied value means the field is left out of the request entirely,
the same treatment `thinking` already gets.
"""

from __future__ import annotations

import json
import threading
from http.server import BaseHTTPRequestHandler, HTTPServer
from typing import Any, Dict, Iterator, List

import pytest

pytestmark = pytest.mark.science_tags(category='ut', os='linux', arch=('amd64', 'arm64'))

from sciencediscovery_evolve.completion import completion_for, dispatched


class _RecordingModel(BaseHTTPRequestHandler):
    bodies: List[Dict[str, Any]] = []

    def do_POST(self) -> None:  # noqa: N802 - BaseHTTPRequestHandler's name
        length = int(self.headers.get("content-length", "0"))
        _RecordingModel.bodies.append(json.loads(self.rfile.read(length) or b"{}"))
        payload = json.dumps({
            "choices": [{"message": {"content": "ok"}}],
            "usage": {"completion_tokens": 1, "prompt_tokens": 1, "total_tokens": 2},
        }).encode("utf-8")
        self.send_response(200)
        self.send_header("content-type", "application/json")
        self.send_header("content-length", str(len(payload)))
        self.end_headers()
        self.wfile.write(payload)

    def log_message(self, *_: Any) -> None:
        return


@pytest.fixture
def model_server() -> Iterator[str]:
    _RecordingModel.bodies = []
    server = HTTPServer(("127.0.0.1", 0), _RecordingModel)
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    try:
        yield f"http://127.0.0.1:{server.server_port}/v1/chat/completions"
    finally:
        server.shutdown()
        server.server_close()


def test_omits_temperature_by_default(model_server: str):
    complete = completion_for(model_server, "token")
    complete("hello")
    assert "temperature" not in _RecordingModel.bodies[0]


def test_sends_temperature_when_given(model_server: str):
    complete = completion_for(model_server, "token", temperature=0.6)
    complete("hello")
    assert _RecordingModel.bodies[0]["temperature"] == 0.6


@pytest.mark.parametrize("usage", [None, [], ["malformed"], "malformed", {},
                                  "nan-count",
                                  {"total_tokens": -1, "completion_tokens": 1},
                                  {"total_tokens": True, "completion_tokens": 0},
                                  {"total_tokens": 2}, {"total_tokens": 1, "completion_tokens": 2}, {"total_tokens": 2.5, "completion_tokens": 1}, {"total_tokens": 2, "completion_tokens": 0.5}])
def test_malformed_usage_does_not_discard_valid_text(usage, monkeypatch):
    import io
    if usage == "nan-count":
        usage = {"total_tokens": float("nan"), "completion_tokens": 1}
    recorded = []
    payload = dict(choices=[dict(message=dict(content="valid result"))], usage=usage)
    monkeypatch.setattr("urllib.request.urlopen", lambda *args, **kwargs: io.BytesIO(json.dumps(payload).encode()))
    assert completion_for("http://synthetic.test", "synthetic", on_usage=recorded.append)("synthetic") == "valid result"
    assert recorded == []


def test_accounting_failure_does_not_discard_valid_text(model_server):
    def fail(_usage):
        raise RuntimeError("accounting unavailable")
    assert completion_for(model_server, "synthetic", on_usage=fail)("synthetic") == "ok"


def test_forwards_frozen_low_effort(model_server):
    completion_for(model_server, "token", thinking="enabled", thinking_effort="low")("hello")
    assert _RecordingModel.bodies[0]["thinking"] == {"type": "enabled"}
    assert _RecordingModel.bodies[0]["reasoning_effort"] == "low"


def test_auto_omits_thinking_wire_controls_even_with_snapshot_effort(model_server):
    completion_for(model_server, "token", thinking="auto", thinking_effort="high")("hello")
    assert "thinking" not in _RecordingModel.bodies[0]
    assert "reasoning_effort" not in _RecordingModel.bodies[0]


@pytest.mark.parametrize("status", [429, 502, 503, 504, 524])
def test_transient_http_failure_retries_then_succeeds(status, monkeypatch):
    import io
    import urllib.error
    calls = []

    def respond(*args, **kwargs):
        calls.append(kwargs["timeout"])
        if len(calls) == 1:
            raise urllib.error.HTTPError("http://synthetic.test", status, "transient", {}, io.BytesIO(b"retry"))
        return io.BytesIO(b'{"choices":[{"message":{"content":"recovered"}}]}')

    monkeypatch.setattr("urllib.request.urlopen", respond)
    assert completion_for("http://synthetic.test", "token", retry_backoff=0)("hello") == "recovered"
    assert len(calls) == 2
    assert 0 < calls[1] < calls[0], "retries share the original deadline"


# A 422 whose body does not name the truncated-stream class is structural
# (malformed JSON, invalid envelope, byte limit): documented single-shot.
@pytest.mark.parametrize("status,expected", [(429, 3), (524, 3), (400, 1), (401, 1), (422, 1)])
def test_http_retry_limit_and_nonretryable_errors(status, expected, monkeypatch):
    import io
    import urllib.error
    calls, failures = [], []

    def respond(*args, **kwargs):
        calls.append(1)
        raise urllib.error.HTTPError("http://synthetic.test", status, "failure", {}, io.BytesIO(b"failed"))

    monkeypatch.setattr("urllib.request.urlopen", respond)
    assert completion_for("http://synthetic.test", "token", max_retries=99, retry_backoff=0,
                          broken_stream_backoff=0)("hello", on_failure=failures.append) == ""
    assert len(calls) == expected
    assert len(failures) == 1 and f"HTTP {status}" in failures[0]


def test_a_broken_stream_is_retried_once_and_can_succeed(monkeypatch):
    # #1669: the provider dropped the stream mid-answer (HTTP 422). The request was
    # fine — the same goal produced valid candidates on the same run just before —
    # so one retry is worth more than the expansion slot it costs to give up.
    import io
    import urllib.error
    calls, failures = [], []

    def respond(*args, **kwargs):
        calls.append(1)
        if len(calls) == 1:
            raise urllib.error.HTTPError("http://synthetic.test", 422, "broken stream", {},
                                         io.BytesIO(b'{"code":"model_stream_truncated","error":"Model stream did not produce a valid completed response"}'))
        return io.BytesIO(b'{"choices":[{"message":{"content":"recovered"}}]}')

    monkeypatch.setattr("urllib.request.urlopen", respond)
    complete = completion_for("http://synthetic.test", "token", broken_stream_backoff=0)
    assert complete("hello", on_failure=failures.append) == "recovered"
    assert len(calls) == 2
    assert failures == []


def test_a_broken_stream_retry_is_not_paid_for_by_the_transient_budget(monkeypatch):
    # One 422 and then a 502: the 422 uses its own single retry, and the 5xx
    # budget stays intact, so the run does not lose the second chance it has.
    import io
    import urllib.error
    statuses, calls = [], []

    def respond(*args, **kwargs):
        calls.append(1)
        status = 422 if len(calls) == 1 else 502 if len(calls) == 2 else None
        statuses.append(status)
        if status == 422:
            raise urllib.error.HTTPError("http://synthetic.test", 422, "broken stream", {},
                                         io.BytesIO(b'{"code":"model_stream_truncated"}'))
        if status is not None:
            raise urllib.error.HTTPError("http://synthetic.test", status, "failure", {}, io.BytesIO(b"failed"))
        return io.BytesIO(b'{"choices":[{"message":{"content":"recovered"}}]}')

    monkeypatch.setattr("urllib.request.urlopen", respond)
    complete = completion_for("http://synthetic.test", "token", retry_backoff=0, broken_stream_backoff=0)
    assert complete("hello") == "recovered"
    assert statuses == [422, 502, None]


def test_two_broken_streams_drop_the_expansion_and_keep_the_http_reason(monkeypatch):
    # Both attempts 422: the expansion is lost, and the reason the card must show
    # is the provider sentence, not "the model returned nothing".
    import io
    import urllib.error
    calls, failures = [], []

    def respond(*args, **kwargs):
        calls.append(1)
        raise urllib.error.HTTPError("http://synthetic.test", 422, "broken stream", {},
                                     io.BytesIO(b'{"code":"model_stream_truncated","error":"Model stream did not produce a valid completed response"}'))

    monkeypatch.setattr("urllib.request.urlopen", respond)
    complete = completion_for("http://synthetic.test", "token", broken_stream_backoff=0)
    assert complete("hello", on_failure=failures.append) == ""
    assert len(calls) == 2
    assert len(failures) == 1
    assert "HTTP 422" in failures[0] and "Model stream did not produce a valid completed response" in failures[0]


def test_the_reason_is_the_status_that_ended_the_call_not_the_one_that_was_retried(monkeypatch):
    # Review F6 on #1733: the 422 body is read to decide whether to re-send, and
    # the call can still end on a different error. The record must name the body
    # of the failure that ended it, not the truncated-stream one from before.
    import io
    import urllib.error
    calls, failures = [], []

    def respond(*args, **kwargs):
        calls.append(1)
        if len(calls) == 1:
            raise urllib.error.HTTPError("http://synthetic.test", 422, "broken stream", {},
                                         io.BytesIO(b'{"code":"model_stream_truncated"}'))
        raise urllib.error.HTTPError("http://synthetic.test", 502, "upstream", {},
                                     io.BytesIO(b"gateway said no"))

    monkeypatch.setattr("urllib.request.urlopen", respond)
    complete = completion_for("http://synthetic.test", "token", retry_backoff=0, broken_stream_backoff=0)
    assert complete("hello", on_failure=failures.append) == ""
    assert len(calls) == 4, "one stream retry, then the 5xx budget"
    assert len(failures) == 1
    assert "HTTP 502" in failures[0] and "gateway said no" in failures[0]
    assert "model_stream_truncated" not in failures[0], "the retried 422 body is not reused"


def test_structural_422_after_truncation_reports_the_second_body(monkeypatch):
    import io
    import urllib.error
    calls, failures = [], []

    def respond(*args, **kwargs):
        calls.append(1)
        if len(calls) == 1:
            detail = b'{"code":"model_stream_truncated"}'
        else:
            detail = b'{"code":"model_response_invalid","error":"invalid envelope"}'
        raise urllib.error.HTTPError("http://synthetic.test", 422, "failure", {}, io.BytesIO(detail))

    monkeypatch.setattr("urllib.request.urlopen", respond)
    complete = completion_for("http://synthetic.test", "token", broken_stream_backoff=0)
    assert complete("hello", on_failure=failures.append) == ""
    assert len(calls) == 2
    assert len(failures) == 1
    assert "model_response_invalid" in failures[0] and "invalid envelope" in failures[0]
    assert "model_stream_truncated" not in failures[0]


@pytest.mark.parametrize("reported_reasoning", [None, 15999])
def test_capped_empty_completion_is_charged_once_without_retry(monkeypatch, reported_reasoning):
    import io
    calls, usage = [], []

    def respond(*args, **kwargs):
        calls.append(1)
        response_usage = dict(completion_tokens=16000, total_tokens=16010)
        if reported_reasoning is not None:
            response_usage["completion_tokens_details"] = dict(reasoning_tokens=reported_reasoning)
        return io.BytesIO(json.dumps(dict(
            choices=[dict(message=dict(content=None), finish_reason="length")], usage=response_usage,
        )).encode())

    monkeypatch.setattr("urllib.request.urlopen", respond)
    assert completion_for("http://synthetic.test", "token", on_usage=usage.append)("hello") == ""
    assert len(calls) == 1
    assert len(usage) == 1 and usage[0].capped and usage[0].total == 16010
    assert usage[0].reasoning == reported_reasoning


def test_stop_after_failure_prevents_retry(monkeypatch):
    import io
    import urllib.error
    stopped = threading.Event()
    calls = []

    def respond(*args, **kwargs):
        calls.append(1)
        stopped.set()
        raise urllib.error.HTTPError("http://synthetic.test", 524, "timeout", {}, io.BytesIO())

    monkeypatch.setattr("urllib.request.urlopen", respond)
    assert completion_for("http://synthetic.test", "token", should_stop=stopped.is_set)("hello") == ""
    assert calls == [1]


def test_deadline_expires_during_retry_backoff(monkeypatch):
    import io
    import time
    import urllib.error
    calls, failures = [], []

    def respond(*args, **kwargs):
        calls.append(1)
        raise urllib.error.HTTPError("http://synthetic.test", 524, "timeout", {}, io.BytesIO())

    monkeypatch.setattr("urllib.request.urlopen", respond)
    began = time.monotonic()
    assert completion_for("http://synthetic.test", "token", timeout=0.1, retry_backoff=10)("hello", on_failure=failures.append) == ""
    assert time.monotonic() - began < 1
    assert calls == [1] and len(failures) == 1
    assert "deadline" in failures[0]


def test_socket_that_keeps_reading_cannot_extend_wall_deadline(monkeypatch):
    import io
    import time
    finished = threading.Event()

    def respond(*args, **kwargs):
        finished.wait(2)
        return io.BytesIO(b'{"choices":[{"message":{"content":"too late"}}]}')

    monkeypatch.setattr("urllib.request.urlopen", respond)
    failures = []
    try:
        began = time.monotonic()
        assert completion_for("http://synthetic.test", "token", timeout=0.1)("hello", on_failure=failures.append) == ""
        assert time.monotonic() - began < 1
        assert failures == ["completion call deadline exceeded"]
    finally:
        finished.set()


# --- Cancellation is not an empty reply ---------------------------------------
#
# The reported run ended with `{'reply': '', 'failure_callbacks': [], 'stopped':
# True}` for every call still in flight. The frame above that saw one empty
# string and reported "the model returned an empty reply", which points at the
# prompt or the token ceiling; the budget is what had run out. The two are now
# separate sinks, and a genuine empty answer keeps the old one.


def test_a_call_abandoned_by_a_stop_reports_cancellation_not_a_failure(monkeypatch):
    import io

    from sciencediscovery_evolve.cancellation import StopGate

    gate = StopGate()
    started, release = threading.Event(), threading.Event()

    def respond(*args, **kwargs):
        started.set()
        release.wait(5)
        return io.BytesIO(json.dumps({"choices": [{"message": {"content": "too late"}}]}).encode())

    monkeypatch.setattr("urllib.request.urlopen", respond)
    failures: List[str] = []
    cancellations: List[str] = []
    complete = completion_for("http://synthetic.test", "token", should_stop=gate, timeout=5)
    timer = threading.Timer(
        0.2, lambda: gate.stop(reason="token budget reached (600000)", cause="budget"),
    )
    timer.start()
    try:
        reply = complete("hello", on_failure=failures.append,
                         on_cancelled=cancellations.append)
        assert reply == ""
        assert dispatched(reply) is True, "the request was in flight, so it may have been billed"
    finally:
        release.set()
        timer.cancel()
    assert failures == [], "an abandoned call did not fail"
    assert cancellations == ["token budget reached (600000)"]
    assert started.is_set(), "the request really was in flight, not skipped"


def test_a_call_never_sent_because_the_run_was_stopped_is_cancelled(monkeypatch):
    from sciencediscovery_evolve.cancellation import StopGate

    gate = StopGate()
    gate.stop(reason="token budget reached (600000)", cause="budget")
    calls: List[int] = []
    cancellations: List[str] = []
    monkeypatch.setattr("urllib.request.urlopen", lambda *args, **kwargs: calls.append(1))
    complete = completion_for("http://synthetic.test", "token", should_stop=gate)
    reply = complete("hello", on_cancelled=cancellations.append)
    assert reply == ""
    assert calls == [], "a stopped run does not start another paid call"
    assert cancellations == ["token budget reached (600000)"]
    # Nothing was sent, so nothing can have been billed. The engines read this
    # to keep a fully reported total from being relabelled "unknown".
    assert dispatched(reply) is False


def test_a_genuine_empty_reply_is_not_reported_as_a_cancellation(monkeypatch):
    import io

    from sciencediscovery_evolve.cancellation import StopGate

    monkeypatch.setattr(
        "urllib.request.urlopen",
        lambda *args, **kwargs: io.BytesIO(b'{"choices":[{"message":{"content":""}}]}'),
    )
    failures: List[str] = []
    cancellations: List[str] = []
    complete = completion_for("http://synthetic.test", "token", should_stop=StopGate())
    assert complete("hello", on_failure=failures.append,
                    on_cancelled=cancellations.append) == ""
    assert cancellations == [], "the model answered; the run was not stopped"
    assert failures == [], "and the answer was not a failed call either"


@pytest.mark.parametrize("retry_after, timeout, expected_delay", [
    ("3.5", 10, 3.5),
    ("Thu, 01 Jan 1970 00:01:44 GMT", 10, 4),
    ("120", 1, None),
])
def test_http_429_honors_retry_after_when_it_fits_the_deadline(monkeypatch, retry_after, timeout, expected_delay):
    import email.message
    import io
    import urllib.error

    from sciencediscovery_evolve import completion as completion_module

    clock = 0.0
    calls = 0

    def sleep(seconds):
        nonlocal clock
        clock += seconds

    def respond(*args, **kwargs):
        nonlocal calls
        calls += 1
        if calls == 1:
            headers = email.message.Message()
            headers["Retry-After"] = retry_after
            raise urllib.error.HTTPError("http://synthetic.test", 429, "rate limited", headers, io.BytesIO(b"slow down"))
        return io.BytesIO(b'{"choices":[{"message":{"content":"ok"}}]}')

    monkeypatch.setattr("urllib.request.urlopen", respond)
    monkeypatch.setattr(completion_module.time, "sleep", sleep)
    monkeypatch.setattr(completion_module.time, "monotonic", lambda: clock)
    monkeypatch.setattr(completion_module.time, "time", lambda: 100.0)
    failures: List[str] = []
    complete = completion_for("http://synthetic.test", "token", timeout=timeout, retry_backoff=0)
    if expected_delay is None:
        assert complete("hello", on_failure=failures.append) == ""
        assert calls == 1 and clock == 0
        assert "429" in failures[0]
    else:
        assert complete("hello", on_failure=failures.append) == "ok"
        assert calls == 2 and clock == pytest.approx(expected_delay)
        assert failures == []
