# Copyright (C) 2026 Huawei Technologies Co., Ltd.
# SPDX-License-Identifier: Apache-2.0

from contextlib import contextmanager
import gzip
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import os
from pathlib import Path
import socket
import subprocess
import sys
from threading import Event, Thread
import time
from urllib.parse import parse_qsl, urlsplit

import httpx
import pytest


pytestmark = pytest.mark.science_tags(category="st", os="linux", arch=("amd64", "arm64"))
SOURCE = Path(__file__).resolve().parents[1] / "src"
CAPABILITIES = "/agent/configuration/capabilities"
CONTROL = "owned-adapter-control"
ADAPTER_START_ATTEMPTS = 3
BIND_CONFLICT_MARKERS = ("address already in use", "[errno 98]", "eaddrinuse")


def unused_port():
    with socket.socket() as reservation:
        reservation.bind(("127.0.0.1", 0))
        return reservation.getsockname()[1]


class Upstream(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, *_args):
        pass

    def route(self):
        self.server.requests.append(self)
        self.server.answer(self)

    do_GET = do_HEAD = do_POST = do_PUT = do_PATCH = do_DELETE = route

    def reply(self, body=b"", status=200, headers=()):
        self.send_response(status)
        for name, value in headers:
            self.send_header(name, value)
        self.send_header("content-length", str(len(body)))
        self.end_headers()
        if self.command != "HEAD":
            self.wfile.write(body)
            self.wfile.flush()

    def disconnect(self):
        self.close_connection = True
        self.connection.shutdown(socket.SHUT_RDWR)

    def stream(self):
        if self.headers.get("transfer-encoding") == "chunked":
            while (size := int(self.rfile.readline().strip(), 16)) != 0:
                yield self.rfile.read(size)
                self.rfile.read(2)
            self.rfile.read(2)
        else:
            yield self.rfile.read(int(self.headers.get("content-length", "0")))


def _is_bind_conflict(log_text):
    lowered = log_text.lower()
    return any(marker in lowered for marker in BIND_CONFLICT_MARKERS)


@contextmanager
def proxy(tmp_path, answer, **overrides):
    upstream = ThreadingHTTPServer(("127.0.0.1", 0), Upstream)
    upstream.answer = answer
    upstream.requests = []
    owner = Thread(target=upstream.serve_forever, daemon=True)
    owner.start()
    try:
        for attempt in range(1, ADAPTER_START_ATTEMPTS + 1):
            endpoint = unused_port()
            env = {name: value for name, value in os.environ.items()
                   if name.lower() not in {"http_proxy", "https_proxy", "all_proxy", "no_proxy"}}
            env.update(PYTHONPATH=str(SOURCE), SCIENCE_AGENT_HOST="127.0.0.1", SCIENCE_AGENT_PORT=str(endpoint),
                       SCIENCE_AGENT_LEGACY_URL=f"http://127.0.0.1:{upstream.server_port}",
                       SCIENCE_AGENT_ADAPTER_TOKEN=CONTROL, SCIENCE_AGENT_EXECUTOR="jiuwenswarm",
                       SCIENCE_AGENT_JIUWENSWARM_OVERRIDES="1",
                       JIUWENSWARM_GATEWAY_URL="ws://127.0.0.1:1/tui", JIUWENSWARM_MGMT_URL="ws://127.0.0.1:1/ws",
                       **overrides)
            log = tmp_path / ("adapter.log" if attempt == 1 else f"adapter-{attempt}.log")
            with log.open("wb") as output, httpx.Client(base_url=f"http://127.0.0.1:{endpoint}", trust_env=False, timeout=8) as client:
                child = subprocess.Popen([sys.executable, "-m", "sciencediscovery_adapter.server"], env=env,
                                         stdout=output, stderr=subprocess.STDOUT)
                try:
                    ready = False
                    deadline = time.monotonic() + 15
                    while time.monotonic() < deadline:
                        if child.poll() is not None:
                            break
                        try:
                            # This route is owned by the adapter, so readiness needs
                            # no legacy traffic and consumes no input fixture reply.
                            response = client.get(CAPABILITIES, headers={"authorization": f"Bearer {CONTROL}"})
                        except httpx.TransportError:
                            time.sleep(0.05)
                            if child.poll() is not None:
                                break
                            continue
                        if child.poll() is not None:
                            break
                        if response.status_code == 200:
                            ready = True
                            break
                    if ready:
                        yield client, upstream.requests, log
                        return
                    log_text = log.read_text(encoding="utf-8")
                    if child.poll() is not None and _is_bind_conflict(log_text) and attempt < ADAPTER_START_ATTEMPTS:
                        continue
                    raise AssertionError(log_text)
                finally:
                    if child.poll() is None:
                        child.terminate()
                        try:
                            child.wait(timeout=12)
                        except subprocess.TimeoutExpired:
                            child.kill()
                            child.wait(timeout=5)
    finally:
        upstream.shutdown()
        upstream.server_close()
        owner.join(timeout=5)


def test_proxy_retries_with_a_fresh_endpoint_when_the_first_port_binds_elsewhere(tmp_path, monkeypatch):
    occupied = socket.socket()
    occupied.bind(("127.0.0.1", 0))
    occupied_port = occupied.getsockname()[1]
    real_unused_port = unused_port
    calls = []

    def allocate_port():
        port = occupied_port if not calls else real_unused_port()
        calls.append(port)
        return port

    monkeypatch.setattr(sys.modules[__name__], "unused_port", allocate_port)
    try:
        with proxy(tmp_path, lambda request: request.reply(b"owned after retry")) as (client, requests, log):
            assert client.get("/api/owned/retry").content == b"owned after retry"
            assert [request.path for request in requests] == ["/api/owned/retry"]
    finally:
        occupied.close()

    assert len(calls) >= 2 and len(calls) <= ADAPTER_START_ATTEMPTS
    assert calls[0] == occupied_port and calls[1] != occupied_port
    assert log != tmp_path / "adapter.log"
    assert "address already in use" in (tmp_path / "adapter.log").read_text(encoding="utf-8")


def test_proxy_exhausts_retries_on_persistent_bind_conflicts_and_raises_the_last_log(tmp_path, monkeypatch):
    occupied = socket.socket()
    occupied.bind(("127.0.0.1", 0))
    occupied_port = occupied.getsockname()[1]
    calls = []

    def allocate_port():
        calls.append(None)
        return occupied_port

    monkeypatch.setattr(sys.modules[__name__], "unused_port", allocate_port)
    try:
        with pytest.raises(AssertionError) as failure:
            with proxy(tmp_path, lambda request: request.reply()):
                pass
    finally:
        occupied.close()

    assert len(calls) == ADAPTER_START_ATTEMPTS
    last_log = tmp_path / f"adapter-{ADAPTER_START_ATTEMPTS}.log"
    assert str(failure.value) == last_log.read_text(encoding="utf-8")
    assert "address already in use" in str(failure.value)


def test_proxy_does_not_retry_a_non_bind_startup_failure_and_preserves_its_log(tmp_path, monkeypatch):
    real_unused_port = unused_port
    calls = []

    def allocate_port():
        calls.append(None)
        return real_unused_port()

    monkeypatch.setattr(sys.modules[__name__], "unused_port", allocate_port)
    with pytest.raises(AssertionError, match="invalid literal for int"):
        with proxy(tmp_path, lambda request: request.reply(), SCIENCE_AGENT_ADAPTER_TOOL_TIMEOUT_S="not-an-integer"):
            pass

    assert len(calls) == 1
    assert "invalid literal for int" in (tmp_path / "adapter.log").read_text(encoding="utf-8")


def test_safe_read_reconnects_after_two_real_socket_closures(tmp_path):
    def answer(request):
        if len(request.server.requests) < 3:
            request.disconnect()
        else:
            request.reply(b"owned report")

    with proxy(tmp_path, answer) as (client, requests, _):
        result = client.get("/api/projects/owned/report?version=2")
        assert result.status_code == 200 and result.content == b"owned report"
        assert [(item.command, item.path) for item in requests] == [("GET", "/api/projects/owned/report?version=2")] * 3


def test_head_retries_and_preserves_metadata_without_delivering_payload_bytes(tmp_path):
    def answer(request):
        if len(request.server.requests) == 1:
            request.disconnect()
        else:
            request.reply(b"owned artifact", headers=[("etag", '"owned-v3"')])

    with proxy(tmp_path, answer) as (client, requests, _):
        result = client.head("/api/owned/artifact")
        assert result.status_code == 200 and result.content == b""
        assert result.headers["etag"] == '"owned-v3"' and result.headers["content-length"] == str(len(b"owned artifact"))
        assert [request.command for request in requests] == ["HEAD", "HEAD"]


def test_exhausted_transport_reads_return_correlated_gateway_error_and_allow_a_fresh_request(tmp_path):
    def answer(request):
        if request.path.startswith("/api/owned/down"):
            request.disconnect()
        else:
            request.reply(b"reachable again")

    with proxy(tmp_path, answer) as (client, requests, log):
        result = client.get("/api/owned/down?correlation=owned-query-value")
        failure = result.json()
        assert result.status_code == 502 and failure["error"] == "legacy_unavailable"
        assert len(failure["requestId"]) == 32
        assert len(requests) == 3
        diagnostics, = [line for line in log.read_text(encoding="utf-8").splitlines() if "legacy_proxy_failure" in line]
        assert f"request_id={failure['requestId']}" in diagnostics and "phase=headers" in diagnostics
        assert "owned-query-value" not in diagnostics
        assert client.get("/api/owned/recovered").content == b"reachable again"


def test_a_write_lost_after_the_legacy_server_reads_the_payload_is_not_replayed(tmp_path):
    payloads = []

    def answer(request):
        payloads.append(b"".join(request.stream()))
        request.disconnect()

    with proxy(tmp_path, answer) as (client, requests, _):
        result = client.post("/api/owned/commit", content=b"binary\x00owned transaction")
        assert result.status_code == 502
        assert [request.command for request in requests] == ["POST"]
        assert payloads == [b"binary\x00owned transaction"]


def test_a_chunked_upload_reaches_the_legacy_server_before_the_client_finishes_producing_bytes(tmp_path):
    received = Event()
    first, last = b"\x00owned first", b"\xffowned final"
    payloads = []

    def answer(request):
        for chunk in request.stream():
            payloads.append(chunk)
            if b"".join(payloads) == first:
                received.set()
        request.reply(b"persistence accepted", status=201)

    def contents():
        yield first
        assert received.wait(5), "the adapter buffered the entire request before opening the legacy connection"
        yield last

    with proxy(tmp_path, answer) as (client, requests, _):
        result = client.put("/api/owned/content", content=contents(), headers={"content-type": "application/octet-stream"})
        assert result.status_code == 201 and result.content == b"persistence accepted"
        assert b"".join(payloads) == first + last
        assert requests[0].headers.get("content-type") == "application/octet-stream"


def test_sse_first_event_arrives_before_the_last_is_generated_and_keeps_the_wire_bytes(tmp_path):
    release = Event()
    frames = [b"id: 1\ndata: initial\n\n", "id: 2\ndata: calibration α\n\n".encode()]

    def answer(request):
        request.send_response(200)
        request.send_header("content-type", "text/event-stream")
        request.send_header("content-length", str(sum(map(len, frames))))
        request.end_headers()
        request.wfile.write(frames[0])
        request.wfile.flush()
        assert release.wait(6)
        request.wfile.write(frames[1])
        request.wfile.flush()

    with proxy(tmp_path, answer) as (client, requests, _):
        try:
            with client.stream("GET", "/api/owned/events", headers={"last-event-id": "0"}) as response:
                assert response.headers["content-type"] == "text/event-stream"
                chunks = response.iter_raw()
                beginning = next(chunks)
                assert beginning == frames[0]
                release.set()
                assert beginning + b"".join(chunks) == b"".join(frames)
            assert requests[0].headers.get("last-event-id") == "0"
        finally:
            release.set()


def test_a_truncated_stream_is_closed_and_never_replayed_after_response_headers(tmp_path):
    def answer(request):
        request.send_response(200)
        request.send_header("content-length", "50")
        request.end_headers()
        request.wfile.write(b"owned partial")
        request.wfile.flush()
        request.disconnect()

    with proxy(tmp_path, answer) as (client, requests, log):
        with client.stream("GET", "/api/owned/events") as response:
            assert response.status_code == 200
            identifier = response.headers["x-sciencediscovery-request-id"]
            with pytest.raises(httpx.RemoteProtocolError):
                list(response.iter_raw())
        assert len(requests) == 1
        assert any(f"request_id={identifier}" in line and "phase=body" in line for line in log.read_text(encoding="utf-8").splitlines())


def test_compressed_representation_and_conditional_cache_metadata_survive_the_reverse_proxy(tmp_path):
    body = gzip.compress("Owned artifact α\n".encode(), mtime=0)

    def answer(request):
        headers = [("etag", '"owned-v3"'), ("cache-control", "private, max-age=0")]
        if request.headers.get("if-none-match") == '"owned-v3"':
            request.reply(status=304, headers=headers)
        else:
            request.reply(body, headers=[*headers, ("content-encoding", "gzip")])

    with proxy(tmp_path, answer) as (client, requests, _):
        with client.stream("GET", "/api/owned/artifact") as result:
            assert result.status_code == 200 and result.headers["content-encoding"] == "gzip"
            assert b"".join(result.iter_raw()) == body
            tag = result.headers["etag"]
        receipt = client.get("/api/owned/artifact", headers={"if-none-match": tag})
        assert receipt.status_code == 304 and receipt.content == b""
        assert receipt.headers["cache-control"] == "private, max-age=0" and receipt.headers["etag"] == tag
        assert len(requests) == 2


def test_forwarding_preserves_repeatable_http_headers_and_drops_fields_named_by_each_connection(tmp_path):
    def answer(request):
        request.reply(b"owned framed response", headers=[("set-cookie", "first=1"), ("set-cookie", "second=2"),
                                                        ("Connection", "X-Temporary"), ("X-Temporary", "legacy-only")])

    with proxy(tmp_path, answer) as (client, requests, _):
        response = client.get("/api/owned/headers", headers=[("connection", "x-request-temporary"),
            ("x-request-temporary", "client-only"), ("x-owned", "first"), ("x-owned", "second")])
        assert requests[0].headers.get_all("x-owned") == ["first", "second"]
        assert requests[0].headers.get("x-request-temporary") is None
        assert response.headers.get_list("set-cookie") == ["first=1", "second=2"]
        assert "x-temporary" not in response.headers


def test_an_upstream_business_conflict_streams_its_original_body_without_retry(tmp_path):
    with proxy(tmp_path, lambda request: request.reply(b'{"code":"STALE"}', 409,
                                                       [("content-type", "application/json")])) as (client, requests, _):
        response = client.get("/api/owned/snapshot")
        assert response.status_code == 409 and response.json() == {"code": "STALE"}
        assert response.headers["content-type"] == "application/json"
        assert len(requests) == 1


def test_repeated_query_parameters_keep_their_order_and_decoded_values_at_the_legacy_endpoint(tmp_path):
    with proxy(tmp_path, lambda request: request.reply()) as (client, requests, _):
        result = client.get("/api/owned/query", params=[("term", "α + β"), ("term", "nested/path"), ("empty", "")],
                            headers={"host": "desktop.example.test"})
        assert result.status_code == 200
        assert parse_qsl(urlsplit(requests[0].path).query, keep_blank_values=True) == [
            ("term", "α + β"), ("term", "nested/path"), ("empty", ""),
        ]
        assert requests[0].headers.get("host") == "desktop.example.test"


def test_the_adapter_serves_its_own_capabilities_and_loopback_legacy_traffic_bypasses_environment_proxy(tmp_path):
    with proxy(tmp_path, lambda request: request.reply(b"owned static file"), ALL_PROXY="http://127.0.0.1:1",
               HTTP_PROXY="http://127.0.0.1:1") as (client, requests, _):
        capability = client.get(CAPABILITIES, headers={"authorization": f"Bearer {CONTROL}"})
        assert capability.status_code == 200 and isinstance(capability.json(), dict)
        assert requests == []
        assert client.get("/assets/owned.css").content == b"owned static file"
        assert [request.path for request in requests] == ["/assets/owned.css"]
